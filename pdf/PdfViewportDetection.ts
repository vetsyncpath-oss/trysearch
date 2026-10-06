// ============================================================================
//  PdfViewportDetection.ts
//
//  Pure DOM-based utilities для определения текущей видимой страницы PDF
//  в Obsidian PDF viewer. Используется PdfTranslationHelper.getTranslationContext
//  для выбора translation-страницы, соответствующей тому, что видит пользователь.
//
//  Вынесены в отдельный модуль, потому что:
//    1. Чистые функции — не зависят от состояния PdfTranslationHelper.
//    2. DOM-traversal логика изолирована от extraction-алгоритмов.
//    3. Можно тестировать с mock-DOM без инстанса translation plugin.
// ============================================================================

/**
 * Get current visible page number from the PDF viewer's DOM.
 *
 * Strategy (in order):
 *   1. Check `.pdfViewer .page[data-page-number]` elements — find the one
 *      whose `getBoundingClientRect()` is most visible in the viewport.
 *   2. Check `.canvasWrapper` elements (PDF.js render layer).
 *   3. Check toolbar input (numeric page input).
 *   4. Walk the viewer's internal state (PDFViewerApplication.page).
 *
 * Returns null if no signal found.
 */
export function getCurrentVisiblePageFromDom(pdfView: any): number | null {
    const container = pdfView?.containerEl || pdfView?.contentEl;
    if (!container) return null;

    const viewerContainer = container.querySelector('.pdfViewer, #viewer') as HTMLElement | null;
    if (!viewerContainer) {
        // Fallback: try toolbar input.
        const toolbarPage = getPageFromToolbarInput(container);
        if (toolbarPage !== null) return toolbarPage;
        // Last resort: walk internal state.
        return findCurrentPageNumber(pdfView, 5);
    }

    // 1. Find the most visible .page element.
    const pageElements = viewerContainer.querySelectorAll('.page[data-page-number]');
    if (pageElements && pageElements.length > 0) {
        const containerRect = viewerContainer.getBoundingClientRect();
        let bestPage: number | null = null;
        let bestVisibility = 0;

        for (const pageEl of Array.from(pageElements) as HTMLElement[]) {
            const pageNum = parseInt(pageEl.getAttribute('data-page-number') || '0', 10);
            if (!pageNum) continue;

            const rect = pageEl.getBoundingClientRect();
            // Visible height in the container viewport.
            const visibleTop = Math.max(rect.top, containerRect.top);
            const visibleBottom = Math.min(rect.bottom, containerRect.bottom);
            const visibleHeight = Math.max(0, visibleBottom - visibleTop);
            const pageHeight = rect.height || 1;
            const visibilityRatio = visibleHeight / pageHeight;

            if (visibilityRatio > bestVisibility) {
                bestVisibility = visibilityRatio;
                bestPage = pageNum;
            }
        }

        if (bestPage !== null && bestVisibility > 0.1) {
            return bestPage;
        }
    }

    // 2. Try .canvasWrapper elements.
    const wrappers = viewerContainer.querySelectorAll('.canvasWrapper');
    if (wrappers && wrappers.length > 0) {
        // First canvasWrapper with non-empty children = current page.
        for (let i = 0; i < wrappers.length; i++) {
            const wrapper = wrappers[i] as HTMLElement;
            if (wrapper.children.length > 0) {
                // canvasWrapper doesn't have data-page-number, but its parent .page does.
                const parentPage = wrapper.closest('.page[data-page-number]') as HTMLElement | null;
                if (parentPage) {
                    const pageNum = parseInt(parentPage.getAttribute('data-page-number') || '0', 10);
                    if (pageNum) return pageNum;
                }
            }
        }
    }

    // 3. Fallback: toolbar input.
    const toolbarPage = getPageFromToolbarInput(container);
    if (toolbarPage !== null) return toolbarPage;

    // 4. Last resort: walk internal state.
    return findCurrentPageNumber(pdfView, 5);
}

/**
 * Try to read page number from the PDF viewer's toolbar input.
 * Returns null if not found or input is empty/invalid.
 */
export function getPageFromToolbarInput(container: HTMLElement): number | null {
    // Obsidian PDF viewer uses an input with class .toolbar-page-number
    const input = container.querySelector('.toolbar-page-number, input[type="number"][aria-label*="page" i]') as HTMLInputElement | null;
    if (!input) return null;
    const value = parseInt(input.value || '', 10);
    if (isNaN(value) || value < 1) return null;
    return value;
}

/**
 * Recursively walk the viewer's internal state to find a `page` or
 * `pageNumber` property. Used as a last-resort fallback.
 *
 * @param obj         The object to search.
 * @param maxDepth    Maximum recursion depth (default 5).
 * @param visited     Set of visited objects (cycle detection).
 */
export function findCurrentPageNumber(
    obj: any,
    maxDepth: number,
    visited?: Set<any>,
): number | null {
    if (!obj || typeof obj !== 'object' || maxDepth <= 0) return null;
    if (!visited) visited = new Set<any>();
    if (visited.has(obj)) return null;
    visited.add(obj);

    // Direct property check.
    if (typeof obj.page === 'number' && obj.page > 0) return obj.page;
    if (typeof obj.pageNumber === 'number' && obj.pageNumber > 0) return obj.pageNumber;
    if (typeof obj.currentPage === 'number' && obj.currentPage > 0) return obj.currentPage;
    if (typeof obj.currentPageNumber === 'number' && obj.currentPageNumber > 0) return obj.currentPageNumber;

    // Recurse into properties.
    try {
        for (const key of Object.keys(obj)) {
            // Skip obvious non-page-bearing properties.
            if (key === 'parent' || key === 'window' || key === 'document' || key === 'globalThis') continue;
            // Skip DOM elements (they're huge and won't have page info).
            if (obj[key] instanceof HTMLElement) continue;

            const result = findCurrentPageNumber(obj[key], maxDepth - 1, visited);
            if (result !== null) return result;
        }
    } catch {
        // Some properties may throw on access
    }

    return null;
}

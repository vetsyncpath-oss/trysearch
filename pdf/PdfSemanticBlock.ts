import { findSectionAnchor } from './PdfDocumentModel';
// ============================================================================
//  PdfSemanticBlock.ts
//
//  Pure function `extractSemanticBlock` — выделение семантического блока
//  (heading + body ниже) из списка overlay-items. Самая большая и сложная
//  функция PdfTranslationHelper (~412 строк).
//
//  Вынесена в отдельный файл, потому что:
//    1. Размер — отдельная логическая единица.
//    2. Сложность — много веток (library exact-match, adaptive K-means,
//       Levenshtein, multi-column classification).
//    3. Чистота — функция не имеет side effects, зависит только от items
//       и layoutOptions.
//
//  Все helper'ы (extractHeadingKeywords, detectColumnsForSemantic,
//  classifyHeadingPosition, collectSectionBody, renderBodyWithMarkersAndParagraphs,
//  detectHeadingFsByKmeans, detectHeadingByHeightHistogram, findHeadingByLevenshtein)
//  импортируются из PdfOverlayProcessing.
// ============================================================================

import { DebugLogger } from '../DebugLogger';
import type { NormalizedItem, LayoutOptions } from './PdfTranslationHelperTypes';
import {
    extractHeadingKeywords,
    orderForReading,
    detectHeadingFsByKmeans,
    detectHeadingByHeightHistogram,
    findHeadingByLevenshtein,
    renderBodyWithMarkersAndParagraphs,
    isSectionMarker,
    detectBodyFontSize,
    headingFsThreshold,
    singleLineMaxHThreshold,
} from './PdfOverlayProcessing';

// ============================================================================
//  Local helpers (used only by extractSemanticBlock)
// ============================================================================

/** Slice the shared page reading order between concrete boundary blocks. */
function collectSectionBodyLocal(
    heading: NormalizedItem,
    nextHeading: NormalizedItem | undefined,
    bodyItems: NormalizedItem[],
    ordered: NormalizedItem[],
): NormalizedItem[] {
    const start = ordered.indexOf(heading);
    const end = nextHeading ? ordered.indexOf(nextHeading) : ordered.length;
    const body = new Set(bodyItems);
    return ordered.slice(start + 1, end < start ? ordered.length : end)
        .filter(it => body.has(it) && it !== nextHeading);
}

// ============================================================================
//  Main: extractSemanticBlock
// ============================================================================

/**
 * [PDF-FIX-5/6] Semantic extraction — заголовок + контент ниже по bbox.
 *
 * Приоритет над table detection: большинство страниц — это структурированный
 * текст с заголовками (как Papich Handbook), а не таблицы.
 *
 * Стратегии определения заголовков (по приоритету):
 *   1. libraryHeading (exact-match) — передан из library search, ищем
 *      overlay-item с максимальным similarity ratio.
 *   2. Adaptive — K-means font size clustering + height histogram.
 *   3. Levenshtein — TOC cross-reference через Levenshtein distance.
 *
 * Если libraryHeading передан, но exact-match и Levenshtein не нашли —
 * функция возвращает '' (fallback к raw prose в caller). Это лучше, чем
 * adaptive-угадывание: raw prose сохраняет ВЕСЬ текст страницы (включая
 * хвост prev главы), но по крайней мере не назначает рандомный абзац как
 * heading.
 *
 * [PDF-FIX-6] libraryHeading: заголовок главы, найденный library search.
 * Если передан — semantic extraction ищет overlay-item, содержащий это
 * слово, и захватывает только контент НИЖЕ него (хвост предыдущей главы
 * над заголовком исключается).
 *
 * [PDF-ADAPTIVE-FS] Принимает опциональный `bodyFs` — body font size книги
 * (см. detectBodyFontSize). Используется для:
 *   - Замены хардкода `headingMinFs = 11` на адаптивный `bodyFs * 1.15`.
 *   - Замены хардкода `fs >= 10` (SIM-1 filter) на адаптивный `bodyFs * 1.05`.
 *   - Замены хардкода `SINGLE_LINE_MAX_H = 0.05` на адаптивный `bodyH * 3.0`.
 * Если `bodyFs === null` — fallback на старые константы (back-compat).
 *
 * @param items           Нормализованные overlay items (после chrome filter).
 * @param libraryHeading  Заголовок главы из library search (опционально).
 * @param layoutOptions   Настройки layout reverse-engineering.
 * @param bodyFs          Body font size книги (опционально, см. detectBodyFontSize).
 * @returns               HTML-like string с блоками `## Heading\n\nbody` или ''.
 */
export function extractSemanticBlock(
    items: NormalizedItem[],
    libraryHeading: string | undefined,
    layoutOptions: LayoutOptions,
    bodyFs: number | null = null,
): string {
    if (!items || items.length === 0) return '';

    // [PDF-ADAPTIVE-FS] Если bodyFs не передан — вычислить из items.
    // Это позволяет вызывать extractSemanticBlock без изменения callers,
    // но лучше передавать готовое значение (уже вычисленное в extractTextFromOverlays
    // для всей страницы — позволяет порогам chrome/references тоже использовать bodyFs).
    const effectiveBodyFs = bodyFs !== null ? bodyFs : detectBodyFontSize(items);

    // Порог крупного шрифта для heading detection (fallback).
    // [PDF-ADAPTIVE-FS] Адаптивно: bodyFs * 1.15 (заголовки на 15%+ крупнее body).
    // Для Papich: 9.47 * 1.15 = 10.89 — пропускает headings fs=10.96, не пропускает
    // body fs=9.47. Раньше был хардкод 11 (калибровка под Papich — для других книг
    // ломается: body fs=12 → всё становится heading, body fs=8 → ничего не heading).
    const headingMinFs = headingFsThreshold(effectiveBodyFs);

    // [PDF-ADAPTIVE-FS] Адаптивный SINGLE_LINE_MAX_H: bodyH * 3.0 (вычисляется
    // из фактического распределения h). Раньше хардкод 0.05 — для книг с крупным
    // body шрифтом multi-line headings могли превышать 5% высоты страницы.
    const SINGLE_LINE_MAX_H = singleLineMaxHThreshold(items);

    // 1. Найти заголовки.
    let headings: NormalizedItem[] = [];
    let headingSource: 'library' | 'fontsize' | 'adaptive' | 'levenshtein' = 'fontsize';

    if (libraryHeading?.trim()) {
        const anchor = findSectionAnchor(items, libraryHeading);
        if (!anchor) return '';
        headings = [anchor];
        headingSource = 'library';
    }

    // [PHASE 2.1 / boundary-fix] НЕ запускать adaptive fallback, если
    // libraryHeading был передан.
    const libraryHeadingProvided = libraryHeading && libraryHeading.trim().length > 0;

    if (headings.length === 0 && !libraryHeadingProvided) {
        // Adaptive ТОЛЬКО если libraryHeading НЕ передан.
        // [PDF-LAYOUT-A1] K-means font size clustering — адаптивный порог fs.
        const fsThreshold = layoutOptions.adaptiveHeadingDetection
            ? detectHeadingFsByKmeans(items)
            : headingMinFs;

        // [PDF-LAYOUT-A3] Height histogram — порог h для heading detection.
        const hThreshold = layoutOptions.heightHistogramHeading
            ? detectHeadingByHeightHistogram(items)
            : 0;

        // [PHASE 2.1.2] Исключить multi-line items из heading candidates.
        // [PDF-ADAPTIVE-FS] SINGLE_LINE_MAX_H теперь вычисляется в начале
        // функции через singleLineMaxHThreshold(items) — адаптивно (bodyH * 3.0),
        // не хардкод 0.05.

        headings = items
            .filter(it => {
                if (it.fs >= fsThreshold) return true;
                if (layoutOptions.fontFamilyHeadingSignal && /bold|black|heavy/i.test(it.ff ?? '') &&
                    it.text.length < 200 && it.h < 0.06) return true;
                if (hThreshold > 0 && it.h > hThreshold && it.h <= SINGLE_LINE_MAX_H) return true;
                return false;
            })
            .filter(it => {
                if (it.text.length > 200) {
                    DebugLogger.pdf.warn('extractSemanticBlock: rejecting long item as heading', {
                        textLen: it.text.length,
                        textPreview: it.text.slice(0, 80),
                        fs: it.fs,
                        h: it.h.toFixed(3),
                    });
                    return false;
                }
                return true;
            })
            .slice()
            .sort((a, b) => a.t - b.t);
        headingSource = 'adaptive';

        DebugLogger.pdf.debug('extractSemanticBlock: adaptive heading detection', {
            source: headingSource,
            fsThreshold: fsThreshold.toFixed(1),
            hThreshold: hThreshold.toFixed(3),
            found: headings.length,
        });
    }

    // [PDF-LAYOUT-D10] TOC cross-reference: если library heading передан,
    // но keyword search не нашёл — пробуем Levenshtein.
    if (headings.length === 0 && libraryHeading && layoutOptions.tocCrossReference) {
        const levenshteinMatch = findHeadingByLevenshtein(items, libraryHeading);
        if (levenshteinMatch) {
            headings = [levenshteinMatch];
            headingSource = 'levenshtein';
            DebugLogger.pdf.debug('extractSemanticBlock: Levenshtein match found', {
                text: levenshteinMatch.text.slice(0, 50),
            });
        }
    }

    // [PHASE 2.1 / boundary-fix] Если libraryHeading был передан, но ни
    // exact-match, ни Levenshtein не нашли heading — логируем warning.
    if (headings.length === 0 && libraryHeadingProvided) {
        DebugLogger.pdf.warn('extractSemanticBlock: libraryHeading provided but NO heading found — page will contain mixed chapters', {
            libraryHeading: libraryHeading.slice(0, 80),
            itemsCount: items.length,
            topItems: items.slice().sort((a, b) => a.t - b.t).slice(0, 5).map(it => ({
                text: it.text.slice(0, 60),
                t: it.t.toFixed(2),
                fs: it.fs,
                h: it.h.toFixed(3),
                ot: (it.ot || '').slice(0, 30),
            })),
        });
    }

    // Нет заголовков — semantic extraction неприменим.
    if (headings.length === 0) {
        DebugLogger.pdf.debug('extractSemanticBlock: no headings found, fallback to table/prose');
        return '';
    }

    DebugLogger.pdf.debug('extractSemanticBlock: headings found', {
        source: headingSource,
        count: headings.length,
        headings: headings.map(h => ({
            text: h.text.slice(0, 50),
            fs: h.fs,
            l: h.l.toFixed(2),
            t: h.t.toFixed(2),
            w: h.w.toFixed(2),
        })),
    });

    // Without a requested boundary, heading detection is formatting only.
    // Never discard continuation text above the first heading or an empty final title.
    if (!libraryHeadingProvided) {
        const detected = new Set(headings);
        return renderBodyWithMarkersAndParagraphs(orderForReading(items).map(it =>
            detected.has(it) ? { ...it, text: `## ${it.text}` } : it), layoutOptions);
    }

    const orderedItems = orderForReading(items);

    // 3. Body items = все items, не являющиеся заголовками.
    const headingSet = new Set(headings);
    const bodyItems = items.filter(it => !headingSet.has(it));
    headings = orderedItems.filter(it => headingSet.has(it));

    // 4. Для каждого заголовка захватить контент.
    const blocks: string[] = [];
    for (let i = 0; i < headings.length; i++) {
        const heading = headings[i];
        let nextHeading = headings[i + 1];
        if (libraryHeading) {
            const after = orderedItems.slice(orderedItems.indexOf(heading) + 1);
            // A following peer title terminates this section; smaller subheadings do not.
            const titleSize = heading.headingFs ?? heading.fs;
            const peer = after.find(it => {
                const size = it.headingFs ?? it.fs;
                const strongFont = layoutOptions.fontFamilyHeadingSignal &&
                    /bold|black|heavy/i.test(it.ff ?? '') && /bold|black|heavy/i.test(heading.ff ?? '');
                return !isSectionMarker(it.text) &&
                    ((size >= Math.max(titleSize, headingMinFs) && size > (effectiveBodyFs ?? 0)) ||
                     (strongFont && size >= titleSize && it.text.length < 200));
            });
            if (peer) nextHeading = peer;
        }

        // Пропускаем page chrome.
        const headingText = heading.text.trim();
        if (/^Page\s+\d+$/i.test(headingText)) continue;
        if (/^\d{1,4}$/.test(headingText)) continue;  // голый номер страницы

        const sectionBody = collectSectionBodyLocal(heading, nextHeading, bodyItems, orderedItems);

        if (libraryHeadingProvided && sectionBody.length === 0) {
            // A section may begin at the bottom of a page. Returning no text
            // would trigger whole-page fallback and leak the previous chapter.
            blocks.push(`## ${headingText}`);
            continue;
        }
        if (sectionBody.length === 0 && heading.text.length < 10) {
            continue;
        }

        // [BUGFIX] If sectionBody is empty (heading found but no body below it),
        // skip this heading — it's likely a cross-reference or bottom-of-page
        // item with no content below. Fall through to next heading or to
        // table/prose fallback.
        if (sectionBody.length === 0) {
            DebugLogger.pdf.debug('extractSemanticBlock: heading has empty body, skipping', {
                heading: headingText.slice(0, 50),
                t: heading.t.toFixed(2),
            });
            continue;
        }

        // Рендерим блок: заголовок + контент.
        const headingLine = `## ${headingText}`;
        const sortedBody = sectionBody;

        // [PDF-LAYOUT-B5/B6] Section markers + paragraph detection.
        let bodyText: string;
        if (layoutOptions.sectionMarkersDetection || layoutOptions.paragraphDetection) {
            bodyText = renderBodyWithMarkersAndParagraphs(sortedBody, layoutOptions);
        } else {
            bodyText = sortedBody
                .map(it => it.text)
                .filter(t => t.length > 0)
                .join('\n\n');
        }

        if (bodyText) {
            blocks.push(`${headingLine}\n\n${bodyText}`);
        } else if (headingText.length >= 10) {
            blocks.push(headingLine);
        }
    }

    if (blocks.length === 0) {
        DebugLogger.pdf.debug('extractSemanticBlock: no valid blocks, fallback to table/prose');
        return '';
    }

    DebugLogger.pdf.info('extractSemanticBlock: rendered blocks', {
        blockCount: blocks.length,
        totalChars: blocks.join('\n\n---\n\n').length,
        headingSource,
    });

    return blocks.join('\n\n---\n\n');
}

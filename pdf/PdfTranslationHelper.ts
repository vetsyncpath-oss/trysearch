// ============================================================================
//  PdfTranslationHelper.ts (refactored)
//
//  Главный класс-оркестратор для работы с translation plugin.
//  Делегирует чистые helper-функции в отдельные модули:
//    - PdfTranslationHelperTypes  — типы и интерфейсы
//    - PdfOverlayProcessing       — чистые функции для overlay items
//    - PdfSemanticBlock           — extractSemanticBlock (огромная функция)
//    - PdfViewportDetection       — DOM-based определение текущей страницы
//
//  Здесь остаются только методы класса, зависящие от состояния:
//    - constructor / setExtractionSettings / setLayoutOptions
//    - getPlugin / isValidPlugin / isAvailable / reconnect
//    - findTranslationFile
//    - getCurrentPdfPage (с DOM fallback)
//    - getAvailablePages / getAvailablePagesFromContent
//    - getTranslationForPage / getTranslationForPages
//    - getTranslationContext
//    - [PR-20] getHeadingPosition — vertical position (top, 0..1) heading'а
//                  на странице для tail detection в checkNextChapterStart.
//    - extractTextFromOverlays (оркестрирует helpers)
//    - [PR-20] buildNormalizedItems — выделенная items-building pipeline
//                  (chrome/references filter + bodyFs detection), переиспользу-
//                  ется extractTextFromOverlays и getHeadingPosition.
//    - resolvePdfFromFrontmatter
//    - logDebug
//
//  Оригинальный файл (2780 LOC) разбит на 4 модуля по ~700-800 LOC каждый.
//  Публичный API класса PdfTranslationHelper не изменился — все существующие
//  импорты `from './PdfTranslationHelper'` продолжают работать.
// ============================================================================

import { App, TFile } from 'obsidian';
import type { PdfExtractionSettings } from '../types';
import { DEFAULT_PDF_EXTRACTION_SETTINGS } from '../types';
import { DebugLogger } from '../DebugLogger';

// Реэкспорт типов для обратной совместимости — consumers, импортирующие
// типы из './PdfTranslationHelper', продолжат работать.
export type {
    OverlayRect,
    OverlayItem,
    ParsedOverlay,
    TranslationStorageLike,
    TranslationPluginLike,
    NormalizedItem,
    TableColumn,
    TranslationContextResult,
    LayoutOptions,
} from './PdfTranslationHelperTypes';

// [Э5.11 / R-8 — 2026-09-20] Канонический manifest.id translation-плагина и
// ЕДИНАЯ точка fast-discovery вынесены в PluginDiscovery.ts (этот модуль
// непарсим в Node strip-only режиме из-за parameter properties класса —
// тест-цепочка не может импортировать его как value). Реэкспорт для
// backward-compat потребителей.
export { TRANSLATION_PLUGIN_ID, findTranslationPluginFast } from '../PluginDiscovery';

import type {
    TranslationPluginLike,
    TranslationContextResult,
    OverlayItem,
    ParsedOverlay,
    NormalizedItem,
    LayoutOptions,
} from './PdfTranslationHelperTypes';
import {
    DEFAULT_LAYOUT_OPTIONS,
    PDF_CACHE_VERSION,
} from './PdfTranslationHelperTypes';

// Pure helpers.
import {
    buildChromeIndex,
    isPageChrome,
    isReferencesBlock,
    removeDanglingReferencesHeaders,
    cleanOverlayText,
    detectTable,
    renderFlatTable,
    endsMidSentence,
    renderProse,
    detectBodyFontSize,
    // [PR-20] extractHeadingKeywords — used by getHeadingPosition for heading
    // matching (same logic as extractSemanticBlock).
    extractHeadingKeywords,
} from './PdfOverlayProcessing';
import { extractSemanticBlock } from './PdfSemanticBlock';
import {
    getCurrentVisiblePageFromDom,
    getPageFromToolbarInput,
    findCurrentPageNumber,
} from './PdfViewportDetection';

// =========================================================================
//  PdfTranslationHelper — Main Class
// =========================================================================

export class PdfTranslationHelper {
    private translationPlugin: TranslationPluginLike | null = null;
    private pluginId: string;

    // [PR-6] Настройки extraction (chrome filter, table detection, <br> conversion).
    private extractionSettings: PdfExtractionSettings = { ...DEFAULT_PDF_EXTRACTION_SETTINGS };

    // [PDF-LAYOUT] Layout reverse-engineering options (из NoteAIAssistantSettings).
    private layoutOptions: LayoutOptions = { ...DEFAULT_LAYOUT_OPTIONS };

    // [PR-6] Кеш structured text: `${transFilePath}#${page}` -> { text, mtime, version }.
    // [S2-A / KM-9 — fix] text: string | null — негативные записи { text: null }:
    // страница, у которой легитимно нет текста (пустые/отсутствующие оверлеи,
    // пустое извлечение), кешируется как null, чтобы MB-файлы переводов не
    // перечитывались и не репарсились при каждом обращении (шторм I/O при
    // ±окнах/соседнем контексте/концентрационных партиях). Инвалидация —
    // существующий mtime/version-гвард: правка файла перевода сбрасывает
    // и негативы естественно.
    private structuredTextCache: Map<string, { text: string | null; mtime: number; version: number }> = new Map();

    // [S2-A / KM-9] Телеметрия негативного кеша (debug-лог, по образцу соседних счётчиков).
    private cacheNegativeWrites = 0;
    private cacheNegativeHits = 0;

    // [PHASE 2.2] Cross-page chrome index cache.
    private chromeIndexCache: Map<string, { chromeTexts: Set<string>; mtime: number }> = new Map();

    // [P0-B / translation-memo — 2026-09-11] Мемо-кэш findTranslationFile
    // по pdfFile.path. ПРОБЛЕМА: у PDF без перевода каждый вызов ходил в
    // slow path (await plugin.isReady + storage.findTranslationFileForPdf —
    // обход файлов хранилища), а вызовы повторялись ДЕСЯТКИ раз за один
    // запрос (см. лог «пропофол дозировка»: 40× WARN для одного и того же
    // Veterinary Surgical Oncology.pdf из collectDomainTranslationPaths —
    // один вызов на каждый chapter-wikilink в domain-outline). РЕШЕНИЕ:
    // положительный результат кешируется до reconnect() (переводы появляются
    // редко — при новом переводе пользователю достаточно переподключения/
    // перезапуска), отрицательный — с TTL 60s (мисс не «прилипает» навсегда,
    // если перевод появится/плагин доиндексирует pdfToMdMap).
    private translationFileMemo = new Map<string, { file: TFile | null; ts: number }>();
    private static readonly TRANSLATION_MEMO_NEGATIVE_TTL_MS = 60_000;

    /**
     * @param app       The Obsidian app instance.
     * @param pluginId  The Obsidian plugin ID for the translation plugin.
     *                  Defaults to `'openrouter-pdf-translator'`.
     *                  Can be overridden if the user's plugin has a different ID.
     */
    constructor(
        private app: App,
        pluginId: string = 'openrouter-pdf-translator'
    ) {
        this.pluginId = pluginId;
    }

    /** [PR-6] Переопределить настройки extraction (для per-book тюнинга). */
    setExtractionSettings(settings: Partial<PdfExtractionSettings>): void {
        this.extractionSettings = { ...this.extractionSettings, ...settings };
        this.structuredTextCache.clear();
        this.chromeIndexCache.clear();
    }

    /** [PDF-LAYOUT] Обновить layout reverse-engineering options. */
    setLayoutOptions(opts: Partial<LayoutOptions>): void {
        this.layoutOptions = { ...this.layoutOptions, ...opts };
        this.structuredTextCache.clear();
        this.chromeIndexCache.clear();
        this.logDebug('layoutOptions updated', this.layoutOptions);
    }

    /** Очистить кеш structured text (manual). */
    clearStructuredTextCache(): void {
        this.structuredTextCache.clear();
        this.chromeIndexCache.clear();
        this.logDebug('structuredTextCache cleared (manual)');
    }

    // =========================================================================
    //  PLUGIN RESOLUTION — Lazy, with duck-typing verification
    // =========================================================================

    /**
     * [PHASE-2-CHAPTER-MAP] Made public so LibraryRetriever.buildChapterMap
     * can access the translation plugin's storage.parseMarkdownOverlay.
     * Was private — only internal methods used it. Now LibraryRetriever
     * needs it to get raw OverlayItem[] with ofs[0] for font-size heading detection.
     */
    getPlugin(): TranslationPluginLike | null {
        if (this.translationPlugin) return this.translationPlugin;

        const plugins = (this.app as any).plugins?.plugins;
        if (!plugins) return null;

        // Strategy 1: Try the configured plugin ID
        const candidate = plugins[this.pluginId];
        if (this.isValidPlugin(candidate)) {
            this.translationPlugin = candidate;
            this.logDebug(`Connected to translation plugin: "${this.pluginId}"`);
            return this.translationPlugin;
        }

        // Strategy 2: Scan all loaded plugins for one with the right interface
        // [Э5.11 / R-8] — детерминированный порядок (sorted), не Object.keys.
        for (const [id, p] of Object.entries(plugins).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
            if (id === this.pluginId) continue;
            if (this.isValidPlugin(p)) {
                this.translationPlugin = p as unknown as TranslationPluginLike;
                this.logDebug(`Connected to translation plugin (auto-detected): "${id}"`);
                return this.translationPlugin;
            }
        }

        return null;
    }

    private isValidPlugin(p: any): boolean {
        return (
            p &&
            typeof p.getCurrentPageNumber === 'function' &&
            p.storage &&
            typeof p.storage.parseMarkdownOverlay === 'function' &&
            p.pdfToMdMap instanceof Map
        );
    }

    /** Force a re-scan for the translation plugin. */
    reconnect(): boolean {
        this.translationPlugin = null;
        // [P0-B] Переподключение могло дать новый pdfToMdMap — сбрасываем мемо,
        // чтобы положительные/отрицательные результаты пересчитались.
        this.translationFileMemo.clear();
        return this.getPlugin() !== null;
    }

    /** Check if the translation plugin is available. */
    isAvailable(): boolean {
        return this.getPlugin() !== null;
    }

    // =========================================================================
    //  FILE RESOLUTION — Delegated to translation plugin's pdfToMdMap
    // =========================================================================

    async findTranslationFile(pdfFile: TFile): Promise<TFile | null> {
        const plugin = this.getPlugin();
        if (!plugin) {
            DebugLogger.pdf.warn('findTranslationFile: translation plugin not available');
            return null;
        }

        // [P0-B / translation-memo] Мемо-кэш: положительный хит — до reconnect();
        // отрицательный — TTL 60s. Один и тот же PDF без перевода больше НЕ
        // гоняет slow path (isReady + storage-обход) при каждом вызове.
        const memoHit = this.translationFileMemo.get(pdfFile.path);
        if (memoHit) {
            if (memoHit.file) {
                DebugLogger.pdf.debug(`findTranslationFile: memo hit (positive)`, {
                    pdfPath: pdfFile.path, mdPath: memoHit.file.path,
                });
                return memoHit.file;
            }
            if (Date.now() - memoHit.ts < PdfTranslationHelper.TRANSLATION_MEMO_NEGATIVE_TTL_MS) {
                DebugLogger.pdf.debug(`findTranslationFile: memo hit (negative, TTL)`, {
                    pdfPath: pdfFile.path,
                    ageMs: Date.now() - memoHit.ts,
                });
                return null;
            }
            // Отрицательный мемо протух — идём в обычный путь и перезапишем.
            this.translationFileMemo.delete(pdfFile.path);
        }

        // Fast path: O(1) map lookup
        const mdPath = plugin.pdfToMdMap.get(pdfFile.path);
        if (mdPath) {
            const file = this.app.vault.getAbstractFileByPath(mdPath);
            if (file instanceof TFile) {
                DebugLogger.pdf.debug(`findTranslationFile: fast path hit`, {
                    pdfPath: pdfFile.path, mdPath,
                });
                this.translationFileMemo.set(pdfFile.path, { file, ts: Date.now() });
                return file;
            } else {
                DebugLogger.pdf.warn(`findTranslationFile: map has entry but file not found`, {
                    pdfPath: pdfFile.path, mdPath,
                });
            }
        } else {
            const allKeys = [...plugin.pdfToMdMap.keys()];
            const similarKeys = allKeys
                .filter(k => k.toLowerCase().replace(/\s+/g, '') === pdfFile.path.toLowerCase().replace(/\s+/g, ''))
                .slice(0, 3);
            DebugLogger.pdf.warn(`findTranslationFile: pdfToMdMap has no entry for path`, {
                pdfPath: pdfFile.path,
                mapSize: allKeys.length,
                similarKeys: similarKeys.length ? similarKeys : '(none — путь реально отсутствует)',
            });
        }

        // Slow path: storage resolution
        // [FIX-0.5] Add 5s timeout — if isReady never resolves, don't block library search.
        try {
            await Promise.race([
                plugin.isReady,
                new Promise<void>((_, reject) =>
                    setTimeout(() => reject(new Error('plugin.isReady timeout (5s)')), 5000)
                ),
            ]);
        } catch (e) {
            DebugLogger.pdf.warn('findTranslationFile: isReady timeout', {
                pdfPath: pdfFile.path,
                error: e instanceof Error ? e.message : String(e),
            });
            // [P0-B] Таймаут — не «нет перевода», а «не знаем»: НЕ мемоим null
            // (через минуту ретрай законен), но и сейчас возвращаем null.
            return null;
        }

        try {
            const found = await plugin.storage.findTranslationFileForPdf(pdfFile);
            if (found) {
                DebugLogger.pdf.debug(`findTranslationFile: slow path hit`, {
                    pdfPath: pdfFile.path, mdPath: found.path,
                });
                this.translationFileMemo.set(pdfFile.path, { file: found, ts: Date.now() });
                return found;
            } else {
                DebugLogger.pdf.warn(`findTranslationFile: slow path returned null`, {
                    pdfPath: pdfFile.path,
                });
                this.translationFileMemo.set(pdfFile.path, { file: null, ts: Date.now() });
                return null;
            }
        } catch (e) {
            DebugLogger.pdf.warn('findTranslationFile: slow path failed', { pdfPath: pdfFile.path, error: e });
            return null;
        }
    }

    // =========================================================================
    //  PAGE DETECTION — Delegated to translation plugin (with DOM fallback)
    // =========================================================================

    getCurrentPdfPage(pdfView: any): number | null {
        // [FIX PDF-6] Сначала DOM-based detection (view-specific).
        if (pdfView) {
            try {
                const domPage = getCurrentVisiblePageFromDom(pdfView);
                if (domPage !== null && domPage > 0) return domPage;

                const knownPaths: number | undefined =
                    pdfView?.viewer?.child?.pdfViewer?.currentPageNumber ??
                    pdfView?.viewer?.pdfViewer?.currentPageNumber ??
                    pdfView?.viewer?.child?.pdfViewer?._currentPageNumber ??
                    pdfView?.child?.pdfViewer?.currentPageNumber;
                if (knownPaths && knownPaths > 0) return knownPaths;
            } catch { /* ignore — fall through to plugin */ }
        }

        // Secondary: translation plugin's global page detection
        const plugin = this.getPlugin();
        if (plugin) {
            const page = plugin.getCurrentPageNumber();
            if (page !== null && page > 0) return page;
        }

        // Last resort: deep recursive scan
        if (pdfView) {
            try {
                const scanned = findCurrentPageNumber(pdfView, 5);
                if (scanned !== null) return scanned;
            } catch { /* ignore */ }
        }

        // Leaf / state-based
        try {
            const leafPage = (pdfView as any)?.leaf?.getState?.()?.page;
            if (typeof leafPage === 'number' && leafPage >= 0) {
                if (leafPage === 0) return 1;
                return leafPage;
            }
        } catch { /* ignore */ }

        // [FIX-1.5] Return null on total detection failure. Previously: returned 1,
        // silently injecting page-1 text when user on page 250. Now: caller
        // (ContextRouter.resolvePage) can distinguish "real page 1" from "failed".
        DebugLogger.pdf?.warn?.('getCurrentPdfPage: all detection strategies failed, returning null');
        return null;
    }

    // =========================================================================
    //  CONTENT EXTRACTION — Using parseMarkdownOverlay
    // =========================================================================

    /**
     * Get the list of page numbers that have translation data.
     * Uses metadataCache headings for fast synchronous result.
     */
    async getAvailablePages(translationFile: TFile): Promise<number[]> {
        const cache = this.app.metadataCache.getFileCache(translationFile);
        if (!cache?.headings) {
            // [FIX-0.4] getAvailablePagesFromContent is now async (cachedRead returns Promise).
            return await this.getAvailablePagesFromContent(translationFile);
        }

        const pages: number[] = [];
        const pageRegex = /^#{0,6}\s*Page\s+(\d+)/i;

        for (const h of cache.headings) {
            const match = h.heading.trim().match(pageRegex);
            if (match) {
                pages.push(parseInt(match[1]));
            }
        }

        // [V6 FIX] Если headings есть, но pages пустой — metadataCache может быть
        // stale (не все headings отрезолвились). Fallback на content regex.
        if (pages.length === 0) {
            // [FIX-0.4] await async content fallback (was sync — always returned []).
            const contentPages = await this.getAvailablePagesFromContent(translationFile);
            if (contentPages.length > 0) {
                this.logDebug('getAvailablePages: headings cache stale, used content fallback', {
                    headingsCount: cache.headings.length,
                    contentPagesCount: contentPages.length,
                });
                return contentPages;
            }
        }

        return pages.sort((a, b) => a - b);
    }

    /**
     * [STREAMLINE-8] Fallback: парсинг доступных страниц напрямую из содержимого.
     */
    private async getAvailablePagesFromContent(translationFile: TFile): Promise<number[]> {
        try {
            // [FIX-0.4] vault.cachedRead() returns Promise<string>. Previously:
            // typeof content !== 'string' (Promise is 'object') → always [].
            const content = await this.app.vault.cachedRead(translationFile);
            if (typeof content !== 'string') return [];
            const pages: number[] = [];
            const pageRegex = /^#{1,6}\s*Page\s+(\d+)/gim;
            let match;
            while ((match = pageRegex.exec(content)) !== null) {
                const p = parseInt(match[1]);
                if (!isNaN(p) && p > 0 && !pages.includes(p)) {
                    pages.push(p);
                }
            }
            return pages.sort((a, b) => a - b);
        } catch (e) {
            DebugLogger.pdf?.warn?.('getAvailablePagesFromContent failed', {
                path: translationFile.path,
                error: e instanceof Error ? e.message : String(e),
            });
            return [];
        }
    }

    /**
     * Extract translated text for a specific page using the translation
     * plugin's `parseMarkdownOverlay()` engine.
     */
    async getTranslationForPage(
        translationFile: TFile,
        pageNumber: number,
        pdfFile?: TFile,
        libraryHeading?: string,
        skipSemantic: boolean = false,
    ): Promise<string | null> {
        const plugin = this.getPlugin();
        if (!plugin) return null;

        try {
            // Cache lookup
            // [S2-A / KH-4 — fix] Полный заголовок в ключе (раньше — 50-симв. префикс:
            // вет-атласы дают длинные иерархические заголовки; два заголовка с общим
            // 50-симв. префиксом («…Лимфопролиферативные…» / «…Лимфомы…») получали
            // ОДИН ключ → текст семантик-блока чужой главы под цитатой текущей).
            // Длина ключа ограничена записями оглавления (сотни симв.); кеш сессионный.
            const headingSuffix = libraryHeading ? `#h=${libraryHeading}` : '';
            const semanticSuffix = skipSemantic ? '#ss' : '';
            const cacheKey = `${translationFile.path}#${pageNumber}${headingSuffix}${semanticSuffix}`;
            const fileMtime = translationFile.stat.mtime;
            const cached = this.structuredTextCache.get(cacheKey);
            if (cached && cached.mtime === fileMtime && cached.version === PDF_CACHE_VERSION) {
                // [S2-A / KM-9] Негативный хит (text === null) возвращает null БЕЗ
                // чтения файла — семантика возврата та же, что без кеша, минус I/O.
                if (cached.text === null) this.cacheNegativeHits++;
                return cached.text;
            }

            const content = await this.app.vault.read(translationFile);

            let resolvedPdfFile = pdfFile;
            if (!resolvedPdfFile) {
                resolvedPdfFile = await this.resolvePdfFromFrontmatter(translationFile);
            }

            if (!resolvedPdfFile) {
                this.logDebug(
                    'Cannot parse overlay: no pdfFile provided and ' +
                    'frontmatter pdf-source could not be resolved'
                );
                return null;
            }

            const parsedOverlay = plugin.storage.parseMarkdownOverlay(
                content, resolvedPdfFile
            );

            if (!parsedOverlay?.pageOverlays) return null;

            const pageOverlays = parsedOverlay.pageOverlays[pageNumber];
            if (!pageOverlays || !Array.isArray(pageOverlays) || pageOverlays.length === 0) {
                // [S2-A / KM-9 — fix] Негативная запись: у страницы легитимно нет
                // оверлеев → кешируем { text: null }, чтобы не перечитывать MB-файл
                // при каждом обращении (±окна, соседний контекст, партии).
                this.cacheNegativeWrites++;
                this.structuredTextCache.set(cacheKey, {
                    text: null, mtime: fileMtime,
                    version: PDF_CACHE_VERSION,
                });
                return null;
            }

            // Build chrome index (cached).
            const chromeIndex = this.buildChromeIndexCached(translationFile.path, parsedOverlay, fileMtime);
            const text = this.extractTextFromOverlays(pageOverlays, libraryHeading, chromeIndex, skipSemantic);

            if (text) {
                this.structuredTextCache.set(cacheKey, {
                    text, mtime: fileMtime,
                    version: PDF_CACHE_VERSION,
                });
            } else {
                // [S2-A / KM-9 — fix] Пустое извлечение — тоже негативная запись:
                // та же семантика возврата (null), минус шторм перечитываний.
                this.cacheNegativeWrites++;
                this.structuredTextCache.set(cacheKey, {
                    text: null, mtime: fileMtime,
                    version: PDF_CACHE_VERSION,
                });
            }
            return text;

        } catch (e) {
            this.logDebug('getTranslationForPage failed:', e);
            return null;
        }
    }

    /**
     * Bulk variant: extract translated text for MANY pages with a SINGLE parse.
     */
    async getTranslationForPages(
        translationFile: TFile,
        pages: number[],
        pdfFile?: TFile,
        libraryHeading?: string,
        skipSemantic: boolean = false,
    ): Promise<Map<number, string>> {
        const out = new Map<number, string>();
        const plugin = this.getPlugin();
        if (!plugin || !pages || pages.length === 0) return out;

        try {
            const fileMtime = translationFile.stat.mtime;
            let resolvedPdfFile = pdfFile;
            if (!resolvedPdfFile) {
                resolvedPdfFile = await this.resolvePdfFromFrontmatter(translationFile);
            }
            if (!resolvedPdfFile) return out;

            // [NOTE] Cache key использует headingSuffix + semanticSuffix — разные
            // heading/skipSemantic дают разный extraction. Ранее write-ключ в этой
            // функции НЕ включал semanticSuffix (P0-bug из аудита). Теперь
            // унифицировано: и lookup, и write используют один формат.
            // [S2-A / KH-4 — fix] Полный заголовок в ключе (см. getTranslationForPage).
            const headingSuffix = libraryHeading ? `#h=${libraryHeading}` : '';
            const semanticSuffix = skipSemantic ? '#ss' : '';
            const toParse: number[] = [];
            for (const p of pages) {
                const cacheKey = `${translationFile.path}#${p}${headingSuffix}${semanticSuffix}`;
                const cached = this.structuredTextCache.get(cacheKey);
                if (cached && cached.mtime === fileMtime
                    && cached.version === PDF_CACHE_VERSION) {
                    if (typeof cached.text === 'string' && cached.text) {
                        out.set(p, cached.text);
                    } else {
                        // [S2-A / KM-9 — fix] Негативный хит: страница легитимно
                        // пуста → исключаем из toParse БЕЗ перечитывания файла.
                        // cached.text === null при валидном mtime/version — иначе
                        // null неотличим от «не смотрели».
                        this.cacheNegativeHits++;
                    }
                } else {
                    toParse.push(p);
                }
            }

            if (toParse.length === 0) return out;

            const content = await this.app.vault.read(translationFile);
            const parsed = plugin.storage.parseMarkdownOverlay(content, resolvedPdfFile);
            if (!parsed?.pageOverlays) return out;

            const chromeIndex = this.buildChromeIndexCached(translationFile.path, parsed, fileMtime);

            for (const p of toParse) {
                const ov = parsed.pageOverlays[p];
                if (ov && Array.isArray(ov) && ov.length > 0) {
                    const text = this.extractTextFromOverlays(ov, libraryHeading, chromeIndex, skipSemantic);
                    if (text && text.trim()) {
                        out.set(p, text);
                        // [FIX] Унифицированный cache-key с semanticSuffix.
                        this.structuredTextCache.set(
                            `${translationFile.path}#${p}${headingSuffix}${semanticSuffix}`,
                            { text, mtime: fileMtime, version: PDF_CACHE_VERSION }
                        );
                    } else {
                        // [S2-A / KM-9 — fix] Пустое извлечение — негативная запись.
                        this.cacheNegativeWrites++;
                        this.structuredTextCache.set(
                            `${translationFile.path}#${p}${headingSuffix}${semanticSuffix}`,
                            { text: null, mtime: fileMtime, version: PDF_CACHE_VERSION }
                        );
                    }
                } else {
                    // [S2-A / KM-9 — fix] Страницы без оверлеев — негативная запись.
                    this.cacheNegativeWrites++;
                    this.structuredTextCache.set(
                        `${translationFile.path}#${p}${headingSuffix}${semanticSuffix}`,
                        { text: null, mtime: fileMtime, version: PDF_CACHE_VERSION }
                    );
                }
            }
            // [S2-A / KM-9] Телеметрия негативного кеша (по образцу соседних debug-строк).
            if (this.cacheNegativeHits > 0 || this.cacheNegativeWrites > 0) {
                this.logDebug('structuredTextCache negative entries (KM-9):', {
                    negativeHits: this.cacheNegativeHits,
                    negativeWrites: this.cacheNegativeWrites,
                });
            }
        } catch (e) {
            this.logDebug('getTranslationForPages failed:', e);
        }
        return out;
    }

    // =========================================================================
    //  [PR-20] HEADING POSITION — tail detection (overlay bbox)
    // =========================================================================

    /**
     * [PR-20] Get the vertical position (top, 0..1) of a heading on a page.
     * Used by `checkNextChapterStart` (LibraryPdfResolution.ts) for tail
     * detection — determine if next chapter heading is at top/middle/bottom
     * of the page.
     *
     * Overlay position is PRIORITY over text heuristic in checkNextChapterStart.
     * If this method returns `null` (overlay data unavailable, heading not
     * found on page), the caller falls back to the existing text heuristic
     * (`pageText.startsWith('## ')`).
     *
     * Algorithm:
     *   1. Load page overlays via translation plugin (same pattern as
     *      `getTranslationForPage`).
     *   2. Build chromeIndex (cached) for the translation file.
     *   3. Build `NormalizedItem[]` via `buildNormalizedItems` (chrome/references
     *      filtered) — reuses the same items-extraction logic as
     *      `extractTextFromOverlays`, so heading detection is consistent.
     *   4. Find heading item via `headingWords` matching (SAME logic as
     *      `extractSemanticBlock`'s exact-match branch):
     *      - Clean `headingText` from wikilinks/numeric prefixes/## markers.
     *      - Extract keywords (`>=3` char lowercase tokens).
     *      - For each item, compute `ratio = matchedKeywords / totalKeywords`
     *        (search both `text` (RU) and `ot` (EN) — bilingual support).
     *      - Filter: `matchedCount > 0` (any keyword match).
     *      - Sort by `ratio` (desc), then by `t` (asc) — same sort key as
     *        `extractSemanticBlock`.
     *      - Select `topItem` (highest ratio, topmost on ties) using the
     *        SAME acceptance logic as `extractSemanticBlock`:
     *        (a) `maxRatio >= 0.5` (SIMILARITY_THRESHOLD) → accept topItem.
     *        (b) `maxRatio < 0.5` BUT `gap >= 0.1` (GAP_THRESHOLD) over the
     *            2nd-best ratio → accept topItem (clear winner).
     *        (c) Single candidate (any ratio > 0) → accept topItem.
     *        (d) Otherwise (multi candidates, low ratio, small gap) →
     *            ambiguous → return `null` (caller falls back to text
     *            heuristic).
     *   5. Return `{ t: topItem.item.t }` (top position, 0..1).
     *
     * @param translationFile  Translation `.md` file (from translation plugin).
     * @param page             Page number (1-based, matching PDF page index).
     * @param pdfFile          PDF file (`TFile`) — needed by `parseMarkdownOverlay`.
     *                        If `undefined`, resolved from translation file's
     *                        frontmatter `pdf-source` field.
     * @param headingText      Library heading text (e.g.,
     *                        `"1. Acute Abdomen [[pdf-file.pdf|p.12]]"`).
     * @returns                `{ t: number }` where `t = top position (0..1)`, or `null`:
     *                        - heading not found on page (no item with any
     *                          keyword match, OR ambiguous multi-candidate
     *                          case — see step 4d above)
     *                        - overlay position data unavailable (no overlays,
     *                          no plugin, file unreadable)
     *                        - `headingText` empty / no keywords extractable
     */
    async getHeadingPosition(
        translationFile: TFile,
        page: number,
        pdfFile?: TFile,
        headingText: string = '',
    ): Promise<{ t: number } | null> {
        try {
            // Validate inputs.
            if (!headingText || typeof headingText !== 'string' || headingText.trim().length === 0) {
                return null;
            }

            const plugin = this.getPlugin();
            if (!plugin) return null;

            // 1. Clean headingText (same as extractSemanticBlock).
            //    Strip wikilinks, numeric prefixes, leading ## markers.
            const cleanHeading = headingText
                .replace(/\[\[[^\]]*\]\]/g, '')  // wikilink [[...|p.767]]
                .replace(/^\d+[\.\)]\s*/, '')     // «6. » or «6) »
                .replace(/^#+\s*/, '')             // «## »
                .replace(/\s+/g, ' ')
                .trim();
            if (!cleanHeading) return null;

            // 2. Extract heading keywords (>=3 char lowercase tokens).
            const headingWords = extractHeadingKeywords(cleanHeading);
            if (headingWords.length === 0) {
                DebugLogger.pdf.debug('getHeadingPosition: no keywords extracted from headingText', {
                    page,
                    headingText: headingText.slice(0, 80),
                    cleanHeading: cleanHeading.slice(0, 80),
                });
                return null;
            }

            // 3. Load translation file + parse overlays (same pattern as
            //    getTranslationForPage, but without structuredTextCache —
            //    getHeadingPosition is called rarely and the result depends
            //    on headingText which is per-call).
            const content = await this.app.vault.read(translationFile);

            // [PR-20] Explicit TFile | null | undefined widening — matches the
            // pattern in getTranslationForPage / getTranslationForPages but
            // avoids the `TFile | null not assignable to TFile | undefined`
            // strict-mode TS error (the same error exists pre-existing in
            // getTranslationForPage line 396 and getTranslationForPages line
            // 454, but is harmless in Obsidian's actual build environment).
            let resolvedPdfFile: TFile | null | undefined = pdfFile;
            if (!resolvedPdfFile) {
                resolvedPdfFile = await this.resolvePdfFromFrontmatter(translationFile);
            }
            if (!resolvedPdfFile) {
                DebugLogger.pdf.debug('getHeadingPosition: cannot resolve PDF file', {
                    page, transFile: translationFile.path,
                });
                return null;
            }

            const parsedOverlay = plugin.storage.parseMarkdownOverlay(content, resolvedPdfFile);
            if (!parsedOverlay?.pageOverlays) return null;

            const pageOverlays = parsedOverlay.pageOverlays[page];
            if (!pageOverlays || !Array.isArray(pageOverlays) || pageOverlays.length === 0) {
                DebugLogger.pdf.debug('getHeadingPosition: no overlays for page', {
                    page, transFile: translationFile.path,
                });
                return null;
            }

            // 4. Build chromeIndex (cached) + NormalizedItem[].
            //    Reuses buildNormalizedItems (extracted from extractTextFromOverlays)
            //    — same chrome/references/single-letter filtering as the main
            //    extraction pipeline. Ensures heading matching sees the same
            //    items that extractSemanticBlock would.
            const fileMtime = translationFile.stat.mtime;
            const chromeIndex = this.buildChromeIndexCached(translationFile.path, parsedOverlay, fileMtime);
            const { items } = this.buildNormalizedItems(pageOverlays, chromeIndex);
            if (items.length === 0) {
                DebugLogger.pdf.debug('getHeadingPosition: no normalized items after filter', {
                    page, overlaysCount: pageOverlays.length,
                });
                return null;
            }

            // 5. Find heading item via headingWords matching (same logic as
            //    extractSemanticBlock's exact-match branch).
            //    For each item, compute ratio = matchedCount / headingWords.length.
            //    Search both text (RU) and ot (EN) — bilingual heading support.
            const isLetter = (ch: string) => /[a-zа-яё0-9]/i.test(ch);
            const countHeadingWordsInItem = (textLow: string): number => {
                let count = 0;
                for (const kw of headingWords) {
                    const idx = textLow.indexOf(kw);
                    if (idx < 0) continue;
                    // Word-boundary check (avoids matching "cat" inside "category").
                    const before = idx > 0 ? textLow[idx - 1] : ' ';
                    const after = idx + kw.length < textLow.length ? textLow[idx + kw.length] : ' ';
                    if (!isLetter(before) && !isLetter(after)) count++;
                }
                return count;
            };

            // [PR-20] Same matching logic as extractSemanticBlock's exact-match
            // branch (PdfSemanticBlock.ts lines ~255-316):
            //   - filter:  matchedCount > 0  (any keyword match)
            //   - sort:    ratio desc, then t asc (topmost among equal ratios)
            //   - accept:  maxRatio >= 0.5 (SIMILARITY_THRESHOLD)
            //              OR maxRatio < 0.5 with gap >= 0.1 (GAP_THRESHOLD)
            //              over the 2nd-best ratio (clear winner)
            //              OR single candidate (any ratio > 0)
            //   - reject:  multi candidates, all low ratio, small gap → ambiguous
            //              → return null (caller falls back to text heuristic)
            //
            // This is identical to extractSemanticBlock — the spec says
            // "similarity ratio как в extractSemanticBlock". The previous
            // PHASE-3A attempt used `filter(ratio >= 0.5)` which was too
            // strict and returned null for clear low-ratio winners that
            // extractSemanticBlock would accept (false negatives caused
            // unnecessary text-heuristic fallbacks in checkNextChapterStart).
            const SIMILARITY_THRESHOLD = 0.5;
            const GAP_THRESHOLD = 0.1;

            const itemsWithSimilarity = items
                .map(it => {
                    const textLow = it.text.toLowerCase();
                    const otLow = (it.ot || '').toLowerCase();
                    const matchedInText = countHeadingWordsInItem(textLow);
                    const matchedInOt = otLow ? countHeadingWordsInItem(otLow) : 0;
                    const matchedCount = Math.max(matchedInText, matchedInOt);
                    const ratio = matchedCount / headingWords.length;
                    return { item: it, matchedCount, ratio };
                })
                .filter(x => x.matchedCount > 0);

            if (itemsWithSimilarity.length === 0) {
                DebugLogger.pdf.debug('getHeadingPosition: no items with any keyword match', {
                    page,
                    headingWords,
                    itemsCount: items.length,
                });
                return null;
            }

            // Sort by ratio (desc), then by t (asc) — pick topmost among equal ratios.
            // Same sort key as extractSemanticBlock.
            itemsWithSimilarity.sort((a, b) =>
                b.ratio - a.ratio || a.item.t - b.item.t
            );

            const maxRatio = itemsWithSimilarity[0].ratio;
            const topItem = itemsWithSimilarity[0];

            // Acceptance logic (mirrors extractSemanticBlock).
            let useMatch = false;
            if (maxRatio >= SIMILARITY_THRESHOLD) {
                useMatch = true;
            } else if (itemsWithSimilarity.length >= 2) {
                const secondRatio = itemsWithSimilarity[1].ratio;
                const gap = maxRatio - secondRatio;
                if (gap >= GAP_THRESHOLD) {
                    useMatch = true;
                    DebugLogger.pdf.debug('getHeadingPosition: matched via gap (low ratio but clear winner)', {
                        page,
                        maxRatio: maxRatio.toFixed(2),
                        secondRatio: secondRatio.toFixed(2),
                        gap: gap.toFixed(2),
                    });
                } else {
                    DebugLogger.pdf.debug('getHeadingPosition: ambiguous (low ratio, small gap), fallback to text heuristic', {
                        page,
                        maxRatio: maxRatio.toFixed(2),
                        secondRatio: secondRatio.toFixed(2),
                        gap: gap.toFixed(2),
                    });
                }
            } else {
                // Single candidate (any ratio > 0) — accept.
                useMatch = true;
                DebugLogger.pdf.debug('getHeadingPosition: single candidate (low ratio)', {
                    page,
                    maxRatio: maxRatio.toFixed(2),
                });
            }

            if (!useMatch) return null;

            DebugLogger.pdf.debug('getHeadingPosition: heading item found', {
                page,
                t: topItem.item.t.toFixed(3),
                maxRatio: maxRatio.toFixed(2),
                matchedCount: topItem.matchedCount,
                totalKeywords: headingWords.length,
                candidates: itemsWithSimilarity.length,
                textPreview: topItem.item.text.slice(0, 60),
            });

            return { t: topItem.item.t };
        } catch (e) {
            DebugLogger.pdf.debug('getHeadingPosition: failed', {
                page,
                headingText: headingText?.slice(0, 50),
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        }
    }

    // =========================================================================
    //  MAIN ENTRY POINT
    // =========================================================================

    async getTranslationContext(
        pdfView: any,
        pdfFile: TFile
    ): Promise<TranslationContextResult | null> {
        const plugin = this.getPlugin();
        if (!plugin) {
            console.warn(
                '[PdfTranslationHelper] Translation plugin not available. ' +
                'Install and enable the "OpenRouter PDF Translator" plugin ' +
                'to use PDF translation context in chat.'
            );
            return null;
        }

        try {
            await plugin.isReady;
        } catch (e) {
            DebugLogger.pdf.warn('translation plugin isReady rejected', {
                pdfPath: pdfFile.path,
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        }

        const translationFile = await this.findTranslationFile(pdfFile);
        if (!translationFile) {
            this.logDebug(
                `No translation file found for "${pdfFile.path}" ` +
                `in the translation plugin's map.`
            );
            return null;
        }

        const pageNumber = this.getCurrentPdfPage(pdfView);
        // [FIX-1.5] getCurrentPdfPage may now return null when all detection
        // strategies fail. Bail out so the caller (ContextRouter.resolvePage)
        // can distinguish "no page detected" from "page 1".
        if (pageNumber === null) {
            DebugLogger.pdf.warn('getTranslationContext: current PDF page could not be detected, aborting');
            return null;
        }

        const translationText = await this.getTranslationForPage(
            translationFile, pageNumber, pdfFile
        );

        // [PDF-FIX-3] Multi-page context для продолжающейся темы.
        // [PDF-FIX-9] Continuation detection: mid-sentence → захватить соседей.
        const minCharsForContextExpansion = 500;
        const maxNeighborPages = 2;
        let finalText = translationText || '';
        let finalPage = pageNumber;

        const endsMid = translationText && this.layoutOptions.continuationDetection
            ? endsMidSentence(translationText)
            : false;

        if (!translationText || translationText.length < minCharsForContextExpansion || endsMid) {
            // [FIX-0.4] getAvailablePages is now async (content fallback awaits cachedRead).
            const availablePages = await this.getAvailablePages(translationFile);
            if (availablePages.length > 0) {
                DebugLogger.pdf.info('getTranslationContext: expanding context to neighbor pages', {
                    currentPage: pageNumber,
                    currentTextLength: translationText?.length ?? 0,
                    availablePages: availablePages.length,
                    endsMidSentence: endsMid,
                });

                const neighborTexts: { page: number; text: string }[] = [];
                if (translationText) {
                    neighborTexts.push({ page: pageNumber, text: translationText });
                }

                // [S2-A / KC-1 — fix] Раньше: `continue` на unavailable-странице
                // перепрыгивал мёртвый `break` в хвосте forward-цикла → когда p
                // выходил за последнюю страницу книги, includes(p)=false →
                // continue → инкремент → снова continue… Цикл крутился без единого
                // await — синхронно и вечно (зависание главного потока, T9;
                // гарантированно при pageNumber = последняя доступная страница).
                // Фикс: граница p <= lastPage перенесена В УСЛОВИЕ цикла; мёртвый
                // break и произвольный фолбэк `?? pageNumber + 100` удалены;
                // лукапы — через Set (O(1) вместо O(N×M) includes в обоих циклах).
                const availableSet = new Set(availablePages);
                // reduce (а не Math.max(...spread)) — безопасно для больших массивов страниц.
                const lastPage = availablePages.reduce((m, p) => Math.max(m, p), pageNumber);

                let prevCount = 0;
                for (let p = pageNumber - 1; p >= 1 && prevCount < maxNeighborPages; p--) {
                    if (!availableSet.has(p)) continue;
                    const txt = await this.getTranslationForPage(translationFile, p, pdfFile);
                    if (txt && txt.trim()) {
                        neighborTexts.unshift({ page: p, text: txt });
                        prevCount++;
                    }
                }

                let nextCount = 0;
                for (let p = pageNumber + 1; nextCount < maxNeighborPages && p <= lastPage; p++) {
                    if (!availableSet.has(p)) continue;
                    const txt = await this.getTranslationForPage(translationFile, p, pdfFile);
                    if (txt && txt.trim()) {
                        neighborTexts.push({ page: p, text: txt });
                        nextCount++;
                    }
                }

                if (neighborTexts.length > 0) {
                    finalText = neighborTexts
                        .map(n => `--- стр. ${n.page} ---\n${n.text}`)
                        .join('\n\n');
                    DebugLogger.pdf.info('getTranslationContext: context expanded', {
                        pages: neighborTexts.map(n => n.page),
                        totalChars: finalText.length,
                    });
                }
            }
        }

        if (!finalText) return null;

        return {
            translationText: finalText,
            pageNumber: finalPage,
            translationFile,
        };
    }

    // =========================================================================
    //  PRIVATE HELPERS — orchestration methods
    // =========================================================================

    /**
     * [PHASE 2.2] Build chrome index with cache (instance method).
     * Pure `buildChromeIndex` lives in PdfOverlayProcessing; this wrapper
     * manages the cache.
     */
    private buildChromeIndexCached(
        transFilePath: string,
        parsedOverlay: ParsedOverlay,
        fileMtime: number,
    ): Set<string> {
        const cached = this.chromeIndexCache.get(transFilePath);
        if (cached && cached.mtime === fileMtime) return cached.chromeTexts;

        const chromeTexts = buildChromeIndex(transFilePath, parsedOverlay, fileMtime);
        this.chromeIndexCache.set(transFilePath, { chromeTexts, mtime: fileMtime });
        return chromeTexts;
    }

    /**
     * [PR-6] Table-aware extraction of human-readable text from overlay items.
     * Делегирует чистым helper-функциям из PdfOverlayProcessing / PdfSemanticBlock.
     *
     * [PDF-ADAPTIVE-FS] Перед фильтрацией вычисляет bodyFs (моду font size
     * среди всех overlay items страницы) и прокидывает его в isPageChrome,
     * isReferencesBlock, extractSemanticBlock и renderProse. Это позволяет
     * порогам chrome/references/heading быть ОТНОСИТЕЛЬНЫМИ к body fs, а не
     * захардкоженными под конкретную книгу. См. detectBodyFontSize.
     *
     * [PR-20] Items-building logic (pre-pass for bodyFs + chrome/references
     * filter + removeDanglingReferencesHeaders) extracted into a separate
     * `buildNormalizedItems` private method so `getHeadingPosition` can
     * reuse the same items-extraction pipeline without duplicating ~50 LOC.
     */
    private extractTextFromOverlays(
        overlays: OverlayItem[],
        libraryHeading?: string,
        chromeIndex?: Set<string>,
        skipSemantic: boolean = false,
    ): string {
        if (!overlays || overlays.length === 0) return '';

        const s = this.extractionSettings;
        const endGroup = DebugLogger.pdf.group(`extractTextFromOverlays — ${overlays.length} items${skipSemantic ? ' (skipSemantic)' : ''}`);
        try {
            // [PR-20] Reuse buildNormalizedItems — same items as getHeadingPosition sees.
            const { items, bodyFs, chromeFiltered, referencesFiltered } = this.buildNormalizedItems(overlays, chromeIndex);

            if (bodyFs !== null) {
                DebugLogger.pdf.debug('extractTextFromOverlays: bodyFs detected', {
                    bodyFs: bodyFs.toFixed(2),
                    chromeFsMin: (bodyFs * 1.05).toFixed(2),
                    smallFsMax: (bodyFs * 0.92).toFixed(2),
                    headingFsMin: (bodyFs * 1.15).toFixed(2),
                });
            }

            DebugLogger.pdf.debug('filter done', {
                total: overlays.length,
                kept: items.length,
                chromeFiltered,
                referencesFiltered,
            });
            if (items.length === 0) return '';

            // [PDF-FIX-5/6] Semantic extraction — заголовок + контент ниже по bbox.
            // [PDF-ADAPTIVE-FS] bodyFs прокидывается в extractSemanticBlock для
            // адаптивных порогов headingMinFs (bodyFs * 1.15), SIM-1 filter
            // (fs >= headingMinFs), SINGLE_LINE_MAX_H (bodyH * 3.0).
            let semanticText: string = '';
            if (!skipSemantic) {
                semanticText = extractSemanticBlock(items, libraryHeading, this.layoutOptions, bodyFs);
            } else {
                DebugLogger.pdf.info('extractSemanticBlock: SKIPPED (middle page of chapter)', {
                    itemCount: items.length,
                });
            }
            if (semanticText) {
                DebugLogger.pdf.info('rendered semantic block', { chars: semanticText.length });
                return semanticText;
            }

            // 2. Определение таблицы + поиск заголовков колонок.
            if (s.tableDetectionEnabled) {
                const tableInfo = detectTable(items, s);
                DebugLogger.pdf.debug('table detection', {
                    isTable: tableInfo.isTable,
                    columnsCount: tableInfo.columns.length,
                    columns: tableInfo.columns.map(c => c.header.replace(/\n/g, ' ').slice(0, 30)),
                });
                if (tableInfo.isTable && tableInfo.columns.length >= s.tableMinColumns) {
                    const rendered = renderFlatTable(items, tableInfo, s);
                    if (rendered) {
                        DebugLogger.pdf.info('rendered flat table', {
                            rows: (rendered.match(/\[Строка \d+\]/g) || []).length,
                            chars: rendered.length,
                        });
                        return rendered;
                    }
                    DebugLogger.pdf.debug('flat table render returned empty, fallback to prose');
                }
            }

            // 3. Running prose — fallback.
            // [PDF-ADAPTIVE-FS] bodyFs прокидывается в renderProse для адаптивного
            // порога headingMinFs в joinItemsWithHeadingDetection.
            const prose = renderProse(items, bodyFs);
            DebugLogger.pdf.info('rendered prose', { chars: prose.length });
            return prose;
        } finally {
            endGroup();
        }
    }

    /**
     * [PR-20] Build `NormalizedItem[]` from raw overlay items.
     *
     * Extracted from `extractTextFromOverlays` to allow reuse by
     * `getHeadingPosition` (which needs `NormalizedItem[]` for heading
     * matching but not the full semantic/table/prose rendering).
     *
     * Pipeline:
     *   1. Pre-pass: compute `bodyFs` (body font size) via `detectBodyFontSize`
     *      — needed for adaptive thresholds in `isPageChrome` (fs > bodyFs * 1.05)
     *      and `isReferencesBlock` (fs < bodyFs * 0.92).
     *   2. Filter chrome + normalize → `NormalizedItem[]`:
     *      - `cleanOverlayText` (strip whitespace, normalize `<br>`, etc.)
     *      - `isPageChrome` (page numbers, running headers, footers)
     *      - `isReferencesBlock` (bibliography entries)
     *      - single-letter items (A-Z alphabet index)
     *      - "перевод/перевести" UI labels
     *   3. `removeDanglingReferencesHeaders` (mutates items in-place).
     *
     * @returns `{ items, bodyFs, chromeFiltered, referencesFiltered }` —
     *          items may be empty if all overlays were filtered; bodyFs may
     *          be null if no items had a valid font size.
     */
    private buildNormalizedItems(
        overlays: OverlayItem[],
        chromeIndex?: Set<string>,
    ): { items: NormalizedItem[]; bodyFs: number | null; chromeFiltered: number; referencesFiltered: number } {
        if (!overlays || overlays.length === 0) {
            return { items: [], bodyFs: null, chromeFiltered: 0, referencesFiltered: 0 };
        }

        const s = this.extractionSettings;

        // [PDF-ADAPTIVE-FS] Pre-pass: вычислить bodyFs по всем overlay items
        // (до фильтрации — чтобы bodyFs отражал реальное распределение fs
        // на странице, включая chrome, который мы потом отфильтруем).
        // Нужно для адаптивных порогов isPageChrome (fs > bodyFs * 1.05)
        // и isReferencesBlock (fs < bodyFs * 0.92).
        const preItemsForBodyFs: NormalizedItem[] = [];
        for (const item of overlays) {
            if (!item || typeof item !== 'object') continue;
            const fs = (item.ofs && item.ofs[0]) ?? item.fontSize ?? 0;
            if (fs > 0) {
                preItemsForBodyFs.push({
                    text: '',
                    l: item.r?.l ?? item.x ?? 0,
                    t: item.r?.t ?? item.y ?? 0,
                    w: item.r?.w ?? item.width ?? 0,
                    h: item.r?.h ?? item.height ?? 0,
                    fs,
                    ot: '',
                });
            }
        }
        const bodyFs = detectBodyFontSize(preItemsForBodyFs);

        // 1. Фильтрация page chrome + нормализация.
        const items: NormalizedItem[] = [];
        let chromeFiltered = 0;
        let referencesFiltered = 0;
        for (const item of overlays) {
            if (!item || typeof item !== 'object') continue;
            const raw = item.translatedText || item.text || item.originalText || item.content;
            if (!raw || typeof raw !== 'string') continue;
            const cleaned = cleanOverlayText(raw, s);
            if (!cleaned) continue;
            if (s.chromeFilterEnabled && isPageChrome(item, cleaned, s, chromeIndex, bodyFs)) { chromeFiltered++; continue; }
            if (isReferencesBlock(item, bodyFs)) { referencesFiltered++; continue; }
            // [P0-FIX-26 / alphabet-index-filter] Отфильтровать single-letter
            // items (A-Z) — вертикальный алфавитный указатель.
            if (typeof item.ot === 'string' && /^[A-Za-z]$/.test(item.ot.trim())) {
                chromeFiltered++;
                continue;
            }
            if (cleaned.length <= 15 && /перевод|перевести/i.test(cleaned)) {
                chromeFiltered++;
                continue;
            }
            const ot = typeof item.ot === 'string' ? item.ot : '';
            items.push({
                text: cleaned,
                l: item.r?.l ?? item.x ?? 0,
                t: item.r?.t ?? item.y ?? 0,
                w: item.r?.w ?? item.width ?? 0,
                h: item.r?.h ?? item.height ?? 0,
                fs: (item.ofs && item.ofs[0]) ?? item.fontSize ?? 0,
                ot,
            });
        }

        if (items.length === 0) return { items, bodyFs, chromeFiltered, referencesFiltered };

        removeDanglingReferencesHeaders(items);

        return { items, bodyFs, chromeFiltered, referencesFiltered };
    }

    /**
     * Resolve PDF file from translation file's frontmatter `pdf-source` field.
     */
    private async resolvePdfFromFrontmatter(translationFile: TFile): Promise<TFile | null> {
        const cache = this.app.metadataCache.getFileCache(translationFile);
        const rawPdfSource = cache?.frontmatter?.['pdf-source'];
        if (!rawPdfSource || typeof rawPdfSource !== 'string') return null;

        let linkPath = rawPdfSource.trim();

        // Strip [[ ]] if present
        if (linkPath.startsWith('[[') && linkPath.endsWith(']]')) {
            linkPath = linkPath.slice(2, -2);
        }
        // Strip quotes
        else if (
            (linkPath.startsWith('"') && linkPath.endsWith('"')) ||
            (linkPath.startsWith("'") && linkPath.endsWith("'"))
        ) {
            linkPath = linkPath.slice(1, -1);
        }

        // Remove pipe alias
        if (linkPath.includes('|')) {
            linkPath = linkPath.split('|')[0];
        }

        linkPath = linkPath.trim();
        if (!linkPath) return null;

        // Strategy 1: Obsidian link resolution
        const resolved = this.app.metadataCache.getFirstLinkpathDest(
            linkPath, translationFile.path
        );
        if (resolved instanceof TFile && resolved.extension === 'pdf') {
            return resolved;
        }

        // Strategy 2: Absolute path lookup
        const abstractFile = this.app.vault.getAbstractFileByPath(linkPath);
        if (abstractFile instanceof TFile && abstractFile.extension === 'pdf') {
            return abstractFile;
        }

        return null;
    }

    // =========================================================================
    //  DEBUG LOGGING
    // =========================================================================

    private logDebug(message: string, ...args: any[]): void {
        const plugin = this.getPlugin();
        if (plugin?.settings?.debugMode) {
            console.log(`[PdfTranslationHelper] ${message}`, ...args);
        } else {
            if (message.includes('failed') || message.includes('not found') || message.includes('not available')) {
                console.warn(`[PdfTranslationHelper] ${message}`, ...args);
            }
        }
    }
}

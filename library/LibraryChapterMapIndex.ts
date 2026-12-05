// ============================================================================
//  LibraryChapterMapIndex.ts — Chapter map + outline-индекс: фоновая карта
//  глав курсора, outline-парсинг, резолв глав по PDF-странице, heading-цепочки
//  и секции.
//
//  Потребители: DeepSearch и CandidateCollector (buildHeadingChain /
//  extractHeadingsWithPages / findParentSectionRange), ExtendedPass
//  (explosion-скан: extractHeadingsWithPages / extractSectionFromOutline /
//  buildHeadingChain), BodyContour (bodyMatchHeading /
//  resolveOutlineChapterForPdfPage / extractSectionFromOutline), DomainIndex
//  (extractHeadingsWithPages), фасад (buildChapterMapInBackground /
//  listOutlineFiles).
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { yieldToEventLoop } from '../TextUtils';
import { extractChapterMapPage } from './ChapterMapExtraction';
import { awaitSearch, isSearchCancelled, type SearchExecution } from './SearchExecution';
import type { LibraryCursor, OutlineMatch, ChapterMapEntry } from './LibraryRetrieverTypes';
import { resolveOutlineChapterForPdfPage as resolveOutlineChapterForPdfPageHelper, bodyMatchHeading, extractSectionFromOutline, buildHeadingChain, findParentSectionRange as findParentSectionRangeHelper, extractHeadingsWithPages, resolveConcentrationChapterForPdfPage, type ConcentrationOutlineMatch } from './LibraryOutlineIndex';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryChapterMapIndex {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Извлечение структурных ключевых слов и тем из сырого текста страницы.
     *
     * Ключевые слова — только термины из STRUCTURAL_TERMS (разделы,
     * диагностические методы, виды лечения); названия болезней и препаратов
     * не собираются (слишком шумно для карточек-«пилюль»).
     *
     * Текст ищется как есть (сырой overlay-текст перевода): word-boundary
     * стем-матчинг по словарю + [Ф1b / П2] минимальные словоформы
     * (mapStemContains: «формы»↔«форма», «диета»↔«диеты», «посев»↔«посева»)
     * — без анализа кегля/заголовков. Используется только внутри —
     * из buildChapterMapInBackground.
     */
    public extractPageKeywords(pageText: string): { keywords: string[]; topics: string[] } {
        return extractChapterMapPage(pageText, this.host.aliasState.aliasCache);
    }


    /**
     * Фоновая сборка карты глав курсора (fire-and-forget).
     *
     * Вызывается после того, как gather() нашёл главу; работает, пока LLM
     * готовит первый ответ — к моменту follow-up вопроса карта уже готова.
     */
    async buildChapterMapInBackground(cursor: LibraryCursor, execution?: SearchExecution): Promise<void> {
        if (execution?.signal.aborted || cursor.chapterMap != null) return;
        const cacheGeneration = this.host.chapterCacheGeneration;
        const debug = DebugLogger.lib;
        // [W2 / OVERHAUL v3] МГНОВЕННОЕ заполнение из eager-кеша (topicPages
        // BodySearchCache v5): пилюли «ещё в главе» рендерятся сразу, без
        // спиннера «Загружаю карту главы...». Дальше фоновая сборка ниже
        // ДОСТРОИТ карту (добавит keywords по STRUCTURAL_TERMS через
        // aliasCache) и атомарно перезапишет в finally — все 4 call-сайта
        // фасада получают поведение автоматически.
        const eagerComplete = await this.fillChapterMapFromEagerCache(cursor, cacheGeneration, execution);
        if (execution?.signal.aborted || cacheGeneration !== this.host.chapterCacheGeneration) return;
        if (eagerComplete) {
            execution?.diagnostics?.record('chapter-map', {
                source: 'eager', path: cursor.outlinePath, mapped: cursor.chapterMap?.length ?? 0,
            });
            if (!execution?.signal.aborted && cacheGeneration === this.host.chapterCacheGeneration && cursor && this.host.chapterMapReadyCallbacks.size > 0) {
                for (const cb of this.host.chapterMapReadyCallbacks) {
                    if (execution?.signal.aborted) break;
                    try { cb(cursor); } catch (e) {
                        DebugLogger.lib?.warn?.('onChapterMapReady callback failed', {
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                }
            }
            return;
        }
        // Результат копим в ЛОКАЛЬНУЮ переменную и присваиваем в общий
        // cursor.chapterMap ОДИН раз в finally: параллельные читатели
        // (рендер футера, re-check) не видят промежуточных состояний.
        let result: ChapterMapEntry[] = [];
        try {
            // При любом раннем выходе chapterMap всё равно проставится ниже
            // (пусть пустой) — футер перестаёт показывать спиннер
            // «Загружаю карту главы...».
            if (!cursor || !cursor.availablePages || cursor.availablePages.length === 0) {
                return;  // result stays []
            }
            if (!this.host.ensurePdfHelper()) {
                return;
            }

            const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
            if (!(pdfFile instanceof TFile)) {
                return;
            }
            const transFile = await awaitSearch(execution, () => this.host.pdfHelper.findTranslationFile(pdfFile));
            if (!transFile) {
                return;
            }

            // Сначала — кеш текста глав (ключ — chapterCacheKey).
            let textMap: Map<number, string>;
            const cacheKey = this.host.inChapter.chapterCacheKey(cursor);
            const cached = this.host._cachedChapterText.get(cacheKey);
            if (cached) {
                textMap = new Map(cached);
                const missingPages = cursor.availablePages.filter(page => !textMap.has(page));
                debug?.info?.('buildChapterMap: cache hit', { pagesCount: textMap.size, missingPages: missingPages.length });
                if (missingPages.length > 0) {
                    const fetched = await awaitSearch(execution, () => this.host.pdfHelper.getTranslationForPages(
                        transFile, missingPages, pdfFile, this.host.headingForExtraction(cursor.heading),
                    ));
                    if (cacheGeneration !== this.host.chapterCacheGeneration) return;
                    for (const [page, text] of fetched) textMap.set(page, text);
                    this.host.inChapter.populateChapterCache(cursor, fetched, cacheGeneration);
                }
            } else {
                textMap = await awaitSearch(execution, () => this.host.pdfHelper.getTranslationForPages(
                    transFile, cursor.availablePages, pdfFile,
                    this.host.headingForExtraction(cursor.heading),
                ));
                if (cacheGeneration !== this.host.chapterCacheGeneration) return;
                this.host.inChapter.populateChapterCache(cursor, textMap, cacheGeneration);
            }

            // Ключевые слова — по каждой странице.
            // [FREEZE-FIX Ф2 / AUDIT_DEEP_FREEZE §7] Macrotask-yield каждые 5
            // страниц (батч-паттерн executeChapterExplosion): извлечение
            // ключевых слов — синхронный цикл STRUCTURAL_TERMS×страница
            // (звено 15 диагноза); карта строится void-фоном на каждом поиске
            // и без дыхания даёт «ступеньку» в начале окна генерации ответа
            // (у больших глав — сотни мс одним чанком). Результаты не меняет
            // (только тайминг; result — локальная переменная цикла).
            let pageYieldCounter = 0;
            for (const page of cursor.availablePages) {
                execution?.check();
                if (execution?.needsYield()) await execution.yield();
                if (!execution && ++pageYieldCounter % 5 === 0) await yieldToEventLoop();
                const pageText = textMap.get(page) || '';
                if (!pageText.trim()) continue;
                const { keywords, topics } = this.extractPageKeywords(pageText);
                if (keywords.length === 0 && topics.length === 0) continue;
                result.push({ page, keywords, topics });
            }

            execution?.diagnostics?.record('chapter-map', {
                source: 'translated-text', path: cursor.outlinePath, mapped: result.length,
                pagesChecked: cursor.availablePages.length,
            });
            debug?.info?.('buildChapterMap: complete', {
                pagesMapped: result.length,
                totalPages: cursor.availablePages.length,
                keywordsTotal: result.reduce((n, e) => n + e.keywords.length, 0),
                topicsTotal: result.reduce((n, e) => n + e.topics.length, 0),
            });
        } catch (e) {
            if (isSearchCancelled(e)) return;
            debug?.warn?.('buildChapterMap: failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
            // result остаётся [] — присваивание ниже выставит пустую карту,
            // чтобы футер не висел со спиннером.
        } finally {
            // Единственная атомарная мутация — промежуточных состояний нет.
            // [W2] Пустой результат раннего выхода (нет pdf/transFile) НЕ
            // затирает мгновенное заполнение из eager-кеша — пилюли остаются;
            // спиннер-семантика сохранена: chapterMap проставляется всегда,
            // когда его ещё нет (undefined).
            if (!execution?.signal.aborted && cacheGeneration === this.host.chapterCacheGeneration
                && cursor && (result.length > 0 || cursor.chapterMap === undefined || cursor.chapterMap === null)) {
                cursor.chapterMap = result;
            }
            // Оповещение подписчиков: они проверяют идентичность курсора,
            // устаревшие события (от старых курсоров) игнорируются.
            if (!execution?.signal.aborted && cacheGeneration === this.host.chapterCacheGeneration && cursor && this.host.chapterMapReadyCallbacks.size > 0) {
                for (const cb of this.host.chapterMapReadyCallbacks) {
                    if (execution?.signal.aborted) break;
                    try { cb(cursor); } catch (e) {
                        DebugLogger.lib?.warn?.('onChapterMapReady callback failed', {
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                }
            }
        }
    }

    // =========================================================================
    //  Фоновая карта глав
    // =========================================================================
    //
    //  Translation overlay не содержит ## markdown-заголовков внутри страниц,
    //  поэтому карта глав строится не по заголовкам, а по структурным
    //  ключевым словам: extractPageKeywords + STRUCTURAL_TERMS
    //  (см. LibraryAliasDictionary).


    /**
     * [W2 / OVERHAUL v3] Мгновенное заполнение карты главы из eager-кеша
     * (BodySearchCache v5 topicPages): { page, topics } по доступным
     * страницам курсора, keywords=[] (их достроит фоновая сборка).
     *
     * Семантика: НЕ перезаписывает существующую карту; ничего не делает при
     * отсутствии кеша/записи/topicPages (v4-кеш) — просто возвращает управление,
     * спиннер работает как прежде. Non-fatal: любая ошибка глушится.
     */
    public async fillChapterMapFromEagerCache(cursor: LibraryCursor, expectedGeneration = this.host.chapterCacheGeneration,
        execution?: SearchExecution): Promise<boolean> {
        try {
            if (!cursor || !cursor.availablePages || cursor.availablePages.length === 0) return false;
            if (cursor.chapterMap) return false; // already populated by another route
            const bodySearchCache = (this.host.plugin as any)?.bodySearchCache;
            if (!bodySearchCache || (typeof bodySearchCache.get !== 'function'
                && typeof bodySearchCache.getChapterMapEntry !== 'function')) return false;

            // Prefer the exact translation file or exact PDF path. Basename lookup
            // remains a compatibility fallback for legacy cursors without pdfPath.
            let transPath: string | null = null;
            if (cursor.outlinePath?.endsWith('.translations.md')) {
                transPath = cursor.outlinePath;
            } else if (cursor.pdfPath && typeof bodySearchCache.findTransPathByExactPdfPath === 'function') {
                transPath = await awaitSearch(execution, () => bodySearchCache.findTransPathByExactPdfPath(cursor.pdfPath));
            }
            if (!transPath && cursor.pdfPath && typeof bodySearchCache.getTransPathForPdf === 'function') {
                transPath = await awaitSearch(execution, () => bodySearchCache.getTransPathForPdf(cursor.pdfPath));
            }
            if (!transPath && !cursor.pdfPath && cursor.pdfLinktext) {
                transPath = await awaitSearch(execution, () => bodySearchCache.findTransPathByPdfName(cursor.pdfLinktext));
            }
            if (!transPath) return false;

            if (expectedGeneration !== this.host.chapterCacheGeneration) return false;
            const getEntry = bodySearchCache.getChapterMapEntry?.bind(bodySearchCache) ?? bodySearchCache.get.bind(bodySearchCache);
            const entry = await awaitSearch(execution, () => getEntry(transPath, execution));
            if (expectedGeneration !== this.host.chapterCacheGeneration) return false;
            // v10 entries are upgraded per-file by getChapterMapEntry; if that
            // cannot complete, keep the legacy rendered-text fallback.
            if (!entry?.topicKeywords || typeof entry.topicKeywords.get !== 'function') return false;

            const result: ChapterMapEntry[] = [];
            for (const page of cursor.availablePages) {
                const key = String(page);
                const topics = entry.topicPages?.get(key) ?? [];
                const keywords = entry.topicKeywords.get(key) ?? [];
                if (topics.length > 0 || keywords.length > 0) result.push({ page, keywords, topics });
            }
            if (execution?.signal.aborted || expectedGeneration !== this.host.chapterCacheGeneration) return false;
            cursor.chapterMap = result;
            DebugLogger.lib?.info?.('chapterMap: filled from eager cache', {
                pagesMapped: result.length,
                keywordsTotal: result.reduce((n, e) => n + e.keywords.length, 0),
                topicsTotal: result.reduce((n, e) => n + e.topics.length, 0),
            });
            return true;
        } catch (e) {
            if (isSearchCancelled(e)) return false;
            DebugLogger.lib?.warn?.('fillChapterMapFromEagerCache: failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
            return false;
        }
    }

    async listOutlineFiles(): Promise<TFile[]> {
        const out: TFile[] = [];
        const re = /\.pdf#page=\d+/i;
        for (const f of this.host.app.vault.getMarkdownFiles()) {
            const cache = this.host.app.metadataCache.getFileCache(f);
            if (!cache?.links) continue;
            const hasPdfPageLink = cache.links.some(l => re.test(l.link));
            if (hasPdfPageLink) out.push(f);
        }
        return out;
    }

    // =========================================================================
    //  Тонкий mapping PDF → outline-файл.
    // =========================================================================
    //
    //  Храним только Map<pdfBasename, outlinePath[]> вместо громоздкого
    //  индекса «entry на каждую страницу каждой главы». При запросе
    //  (pdfPath, page): находим outline-файл, читаем (кеш по mtime),
    //  парсим headings, бинарный поиск. Проще, быстрее и не требует
    //  перестройки при изменении содержимого outline.
    //
    //  Реализации — в LibraryOutlineIndex.ts; класс делегирует в
    //  импортированные функции, передавая App/Plugin/outlineIndexState/
    //  libraryApi параметрами. Pure-хелперы (bodyMatchHeading,
    //  extractSectionFromOutline, buildHeadingChain, findParentSectionRange,
    //  extractHeadingsWithPages) импортированы напрямую и вызываются без
    //  wrapper'ов.

    async resolveOutlineChapterForPdfPage(
        pdfPath: string,
        page: number,
    ): Promise<OutlineMatch | null> {
        return resolveOutlineChapterForPdfPageHelper(
            this.host.app, this.host.plugin, this.host.outlineIndexState, this.host.libraryApi(), pdfPath, page,
        );
    }

    /** [Ф2b / Р4-2] Концентрационный резолв: L-секция + окно заголовка
     *  [L, L+2] (границы главы для G/дедупа/wholeChapterMode, заголовок
     *  записи — resolvedTopic, подзаголовок — chapterTitle). null —
     *  псевдо-глава (файл-статья). Только за флагом
     *  deepSearchConcentrationMode. */
    async resolveConcentrationChapterForPdfPage(
        pdfPath: string,
        page: number,
        selectedOutlinePath?: string,
    ): Promise<ConcentrationOutlineMatch | null> {
        return resolveConcentrationChapterForPdfPage(
            this.host.app, this.host.plugin, this.host.outlineIndexState, this.host.libraryApi(), pdfPath, page, selectedOutlinePath,
        );
    }

    // Pure-хелперы из LibraryOutlineIndex — wrapper'ы сохраняют точки вызова
    // this.host.fn(...) в методах-«богах».


    public bodyMatchHeading(page: number, outline?: OutlineMatch | null): string {
        return bodyMatchHeading(page, outline);
    }


    public extractSectionFromOutline(
        content: string,
        heading: string,
        headingRaw: string,
    ): string | null {
        return extractSectionFromOutline(content, heading, headingRaw);
    }


    public buildHeadingChain(
        headings: Array<{ level: number; heading: string }>,
        targetIndex: number,
    ): string[] {
        return buildHeadingChain(headings, targetIndex);
    }


    public findParentSectionRange(
        headings: Array<{ level: number; heading: string; page: number | null }>,
        targetIndex: number,
        maxSpan: number = this.host.MAX_CHAPTER_SPAN,
    ): { parentIndex: number; parentHeading: string; fromPage: number; toPage: number } | null {
        return findParentSectionRangeHelper(headings, targetIndex, maxSpan);
    }


    public async extractHeadingsWithPages(
        headings: Array<{ level: number; heading: string; position: { start: { offset: number }; end: { offset: number } } }>,
        content: string,
        filePath: string,
    ): Promise<Array<{ level: number; heading: string; page: number | null; linktext: string | null }>> {
        return extractHeadingsWithPages(headings, content, filePath);
    }

}

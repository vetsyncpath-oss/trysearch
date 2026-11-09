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
import { checkSearchSignal, isSearchCancelled, waitForSearch } from './SearchExecution';
import { wbContainsStem, extractPseudoHeadingTopics, yieldToEventLoop, mapStemContains, buildStemSet } from '../TextUtils';
import { STRUCTURAL_TERMS, FALLBACK_MEDICAL_TRANSLATIONS } from './LibraryAliasDictionary';
import type { LibraryCursor, OutlineMatch, ChapterMapEntry } from './LibraryRetrieverTypes';
import { resolveOutlineChapterForPdfPage as resolveOutlineChapterForPdfPageHelper, bodyMatchHeading, extractSectionFromOutline, buildHeadingChain, findParentSectionRange as findParentSectionRangeHelper, extractHeadingsWithPages, resolveConcentrationChapterForPdfPage, type ConcentrationOutlineMatch } from './LibraryOutlineIndex';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryChapterMapIndex {
    constructor(public readonly host: LibraryRetriever) {}
    private readonly chapterMapInFlight = new WeakMap<LibraryCursor, { task: Promise<void>; signal?: AbortSignal }>();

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
        if (!pageText || !pageText.trim()) return { keywords: [], topics: [] };

        const text = pageText.toLowerCase();
        const found = new Set<string>();

        // [Ф1b / П2] Стем-основы страницы — ЛЕНИВО и один раз: строятся при
        // первом терме >4 симв., не сматчившемся быстрой веткой. Индексационный
        // путь (построение карты, одна страница ~400 слов), не поиск — стем
        // на лету здесь дёшев (решение Р1-2 запрещает его только в К1/К2).
        let pageStems: ReadonlySet<string> | null = null;
        const getPageStems = (): ReadonlySet<string> => {
            if (!pageStems) pageStems = buildStemSet(pageText);
            return pageStems;
        };

        // 1. Структурные ключевые слова — каждый термин словаря.
        for (const term of STRUCTURAL_TERMS) {
            const variants: string[] = [term];
            // Английские алиасы термина — из aliasCache
            // (medical-translations.json, ленивая загрузка; консолидированные
            // записи QUERY_BILINGUAL_ALIASES + SUBSUBJECT_TERMS +
            // ANATOMY_INDICATORS); fallback FALLBACK_MEDICAL_TRANSLATIONS —
            // на случай, когда кеш ещё не инициализирован (очень ранний старт).
            const enAliases = this.host.aliasState.aliasCache.get(term)
                ?? (FALLBACK_MEDICAL_TRANSLATIONS as any)?.[term];
            if (Array.isArray(enAliases)) variants.push(...enAliases);

            let matched = false;
            for (const v of variants) {
                if (v.length <= 4) {
                    // Короткие термины (УЗИ, ИГХ, ПЦР) — подстрочный поиск
                    // (includes), без границ слова.
                    if (text.includes(v.toLowerCase())) { matched = true; break; }
                } else {
                    // [Ф1b / П2] минимальные словоформы: легаси-матч +
                    // стем-набор страницы против основы иглы.
                    if (wbContainsStem(text, v) || mapStemContains(text, v, getPageStems())) { matched = true; break; }
                }
            }
            if (matched) found.add(term);
        }

        // 2. «Темы» — строки, похожие на заголовки в сыром тексте:
        //    каноническая эвристика — TextUtils.extractPseudoHeadingTopics
        //    (единый источник для ленивой карты и eager-кеша BodySearchCache
        //    v5 topicPages — пилюли и map-rescue видят идентичные строки).
        const topics = extractPseudoHeadingTopics(pageText);

        return {
            keywords: [...found],
            topics,
        };
    }


    /**
     * Фоновая сборка карты глав курсора (fire-and-forget).
     *
     * Вызывается после того, как gather() нашёл главу; работает, пока LLM
     * готовит первый ответ — к моменту follow-up вопроса карта уже готова.
     */
    async buildChapterMapInBackground(cursor: LibraryCursor, signal?: AbortSignal): Promise<void> {
        if (!cursor || signal?.aborted) return;
        const running = this.chapterMapInFlight.get(cursor);
        if (running && !running.signal?.aborted) return running.task;
        const task = this.buildChapterMap(cursor, signal);
        this.chapterMapInFlight.set(cursor, { task, signal });
        try { await task; }
        finally { if (this.chapterMapInFlight.get(cursor)?.task === task) this.chapterMapInFlight.delete(cursor); }
    }

    private async buildChapterMap(cursor: LibraryCursor, signal?: AbortSignal): Promise<void> {
        const cacheGeneration = this.host.chapterCacheGeneration;
        const debug = DebugLogger.lib;
        // [W2 / OVERHAUL v3] МГНОВЕННОЕ заполнение из eager-кеша (topicPages
        // BodySearchCache v5): пилюли «ещё в главе» рендерятся сразу, без
        // спиннера «Загружаю карту главы...». Дальше фоновая сборка ниже
        // ДОСТРОИТ карту (добавит keywords по STRUCTURAL_TERMS через
        // aliasCache) и атомарно перезапишет в finally — все 4 call-сайта
        // фасада получают поведение автоматически.
        // Результат копим в ЛОКАЛЬНУЮ переменную и присваиваем в общий
        // cursor.chapterMap ОДИН раз в finally: параллельные читатели
        // (рендер футера, re-check) не видят промежуточных состояний.
        let result: ChapterMapEntry[] = [];
        try {
            await waitForSearch(this.fillChapterMapFromEagerCache(cursor, signal), signal);
            checkSearchSignal(signal);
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
            const transFile = await waitForSearch(this.host.pdfHelper.findTranslationFile(pdfFile), signal);
            if (!transFile) {
                return;
            }

            // Сначала — кеш текста глав (ключ — chapterCacheKey).
            let textMap: Map<number, string>;
            const cacheKey = this.host.inChapter.chapterCacheKey(cursor);
            const cached = this.host._cachedChapterText.get(cacheKey);
            if (cached) {
                textMap = cached;
                debug?.info?.('buildChapterMap: cache hit', { pagesCount: textMap.size });
            } else {
                textMap = await waitForSearch(this.host.pdfHelper.getTranslationForPages(
                    transFile, cursor.availablePages, pdfFile,
                    this.host.headingForExtraction(cursor.heading),
                ), signal);
                checkSearchSignal(signal);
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
                checkSearchSignal(signal);
                if (++pageYieldCounter % 5 === 0) await yieldToEventLoop();
                checkSearchSignal(signal);
                const pageText = textMap.get(page) || '';
                if (!pageText.trim()) continue;
                const { keywords, topics } = this.extractPageKeywords(pageText);
                if (keywords.length === 0 && topics.length === 0) continue;
                result.push({ page, keywords, topics });
            }

            debug?.info?.('buildChapterMap: complete', {
                pagesMapped: result.length,
                totalPages: cursor.availablePages.length,
                keywordsTotal: result.reduce((n, e) => n + e.keywords.length, 0),
                topicsTotal: result.reduce((n, e) => n + e.topics.length, 0),
            });
        } catch (e) {
            if (isSearchCancelled(e) || signal?.aborted) return;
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
            if (!signal?.aborted && cursor && (result.length > 0 || cursor.chapterMap === undefined || cursor.chapterMap === null)) {
                cursor.chapterMap = result;
            }
            // Оповещение подписчиков: они проверяют идентичность курсора,
            // устаревшие события (от старых курсоров) игнорируются.
            if (!signal?.aborted && cursor && this.host.chapterMapReadyCallbacks.size > 0) {
                for (const cb of this.host.chapterMapReadyCallbacks) {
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
    public async fillChapterMapFromEagerCache(cursor: LibraryCursor, signal?: AbortSignal): Promise<void> {
        try {
            checkSearchSignal(signal);
            if (!cursor || !cursor.availablePages || cursor.availablePages.length === 0) return;
            if (cursor.chapterMap) return; // уже заполнена (мгновенно ранее/фон)
            const bodySearchCache = (this.host.plugin as any)?.bodySearchCache;
            if (!bodySearchCache || typeof bodySearchCache.get !== 'function') return;

            // translations-файл курсора: прямой путь (deep кладёт
            // best.filePath — у translations-кандидатов это он) либо
            // pdf-викилинк + reverse-lookup кеша (outline-заметки).
            let transPath: string | null = null;
            if (cursor.outlinePath?.endsWith('.translations.md')) {
                transPath = cursor.outlinePath;
            } else if (cursor.pdfLinktext) {
                transPath = await bodySearchCache.findTransPathByPdfName(cursor.pdfLinktext);
            }
            checkSearchSignal(signal);
            if (!transPath) return;

            const entry = await bodySearchCache.get(transPath);
            checkSearchSignal(signal);
            if (!entry?.topicPages || typeof entry.topicPages.get !== 'function') return;

            const result: ChapterMapEntry[] = [];
            for (const page of cursor.availablePages) {
                const lines = entry.topicPages.get(String(page));
                if (Array.isArray(lines) && lines.length > 0) {
                    result.push({ page, keywords: [], topics: lines });
                }
            }
            if (result.length > 0) {
                cursor.chapterMap = result; // единственная мутация
                DebugLogger.lib?.info?.('chapterMap: мгновенное заполнение из eager-кеша', {
                    pagesMapped: result.length,
                    topicsTotal: result.reduce((n, e) => n + e.topics.length, 0),
                });
            }
        } catch (e) {
            if (isSearchCancelled(e) || signal?.aborted) return;
            DebugLogger.lib?.warn?.('fillChapterMapFromEagerCache: failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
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

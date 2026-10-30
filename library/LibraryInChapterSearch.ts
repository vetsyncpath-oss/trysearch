import { PDF_CACHE_VERSION } from '../pdf/PdfTranslationHelperTypes';
import { awaitSearch } from './SearchExecution';
// ============================================================================
//  LibraryInChapterSearch.ts — in-chapter контур: поиск слов внутри открытой
//  главы (BM25 page-level), дозагрузка страниц по словам, кеш текста глав.
//
//  Вход: cursor-scoped входы ChatView («дозагрузка страниц по словам» —
//  gatherWithinCursorMultiPage; «поиск слова в главе» — searchWithinChapter;
//  клик по pill — loadSinglePage; множественная загрузка — loadMultiplePages).
//  searchWithinChapter строит СВОЙ QueryState (SE-снапшот на старте) и
//  собственный трейс с режим-вектором 'in-chapter'.
//  Выход: страницы/цитаты главы (при неудаче — расширение ±10 стр.); полка
//  не затрагивается.
//  Рёбра: ChapterMapIndex ← chapterCacheKey/populateChapterCache;
//  DeepSearch/CursorNavigator ← findBestPagesForTerms.
//  Ядро плоского скоринга страниц — общее (TextUtils.scorePageForTerms);
//  BM25-ветка searchWithinChapter — маршрутое усиление поверх ядра
//  (perConceptEvidence=ON; OFF → локальный скоринг).
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { wbContainsStem, scorePageForTerms, foldYo } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';
import { buildConcepts } from '../concepts/ConceptBuilder';
import type { LibraryBundle, LibraryCursor, LibraryDeepOptions } from './LibraryRetrieverTypes';
import { scorePage as scorePageBm25, FLAT_DEGRADE } from './BodySearchScoring';
import { mapChapterRoles, type ChapterConceptRole } from './ChapterRoleMapper';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryInChapterSearch {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Мультистраничный cursor-scoped поиск: первая страница (текущая) —
     * всегда + до 3 лучших страниц с additional-терминами (subsubject вроде
     * «дозировка»), по паттерну first+top-3 из deep-конвейера.
     *
     * Конвейер:
     *   1. buildConcepts → main (Class-1) vs additional (subsubject);
     *   2. ВСЕ страницы главы — в кеш текста главы;
     *   3. первая страница (cursor.currentPage) — всегда;
     *   4. findBestPagesForTerms по additional-терминам → до 3 страниц;
     *   5. конкатенация первой + additional (по возрастанию номеров).
     *
     * @param cursor  активный library-курсор
     * @param query   запрос пользователя (напр. «преднизолон дозировка»)
     * @param opts    deep-опции (pageMaxChars)
     * @returns       LibraryBundle с конкатенированным текстом страниц
     */
    public async gatherWithinCursorMultiPage(
        cursor: LibraryCursor, query: string, opts: LibraryDeepOptions = {},
    ): Promise<LibraryBundle> {
        const cacheGeneration = this.host.chapterCacheGeneration;
        const debug = DebugLogger.lib;
        const bundle: LibraryBundle = { note: null, hits: [], source: 'none', alternatives: [] };
        const q = (query || '').trim();
        if (!q || !cursor?.availablePages?.length) return bundle;
        const maxChars = opts.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;

        if (!this.host.ensurePdfHelper()) return bundle;
        const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
        if (!(pdfFile instanceof TFile)) return bundle;
        const transFile = await this.host.pdfHelper.findTranslationFile(pdfFile);
        if (!transFile) return bundle;

        // 1. Build concepts to separate main (Class-1) from additional (subsubject).
        let additionalTerms: string[] = [];
        try {
            const concepts = await buildConcepts(
                q, this.host.aliasState, this.host.classifierCache, this.host.plugin,
                { useVaultContext: true, useIntentResolver: true },
            );
            additionalTerms = concepts
                .filter(c => !c.isMain)
                .flatMap(c => c.terms)
                .filter(t => t.length >= 3);
            debug?.info?.('gatherWithinCursorMultiPage: concepts built', {
                query: q.slice(0, 60),
                mainConcepts: concepts.filter(c => c.isMain).map(c => c.source),
                additionalTerms: additionalTerms.slice(0, 8),
            });
        } catch {
            // Fallback: обычные токены запроса как additional-термины.
            additionalTerms = this.host.intake.tokenize(q).map(t => t.toLowerCase()).filter(t => t.length >= 4);
        }

        // 2. ВСЕ страницы главы (кешированные).
        const cacheKey = this.chapterCacheKey(cursor);
        let textMap: Map<number, string>;
        const cached = this.host._cachedChapterText.get(cacheKey);
        if (cached) {
            textMap = cached;
        } else {
            textMap = await this.host.pdfHelper.getTranslationForPages(
                transFile, cursor.availablePages, pdfFile,
                this.host.headingForExtraction(cursor.heading),
            );
            this.populateChapterCache(cursor, textMap, cacheGeneration);
        }

        // 3. Первая страница — всегда (текущая или первая доступная).
        const firstPage = cursor.currentPage || cursor.availablePages[0];
        const pagesToLoad: number[] = [firstPage];

        // 4. До 3 лучших страниц с additional-терминами (дозировка, dose, dosage...).
        if (additionalTerms.length > 0) {
            const bestPages = await this.host.deep.findBestPagesForTerms(
                transFile, cursor.availablePages, additionalTerms, pdfFile,
                this.host.headingForExtraction(cursor.heading) ?? cursor.heading,
            );
            // Добавляем страницы, которых ещё нет в pagesToLoad (без первой).
            for (const p of bestPages) {
                if (!pagesToLoad.includes(p)) {
                    pagesToLoad.push(p);
                }
            }
            debug?.info?.('gatherWithinCursorMultiPage: pages selected', {
                firstPage,
                additionalPages: bestPages,
                pagesToLoad,
            });
        }

        // A cache hit may contain only one previously opened page.
        const missingPages = pagesToLoad.filter(page => !textMap.has(page));
        if (missingPages.length > 0) {
            const loaded = await this.host.pdfHelper.getTranslationForPages(
                transFile, missingPages, pdfFile, this.host.headingForExtraction(cursor.heading),
            );
            textMap = new Map([...textMap, ...loaded]);
            this.populateChapterCache(cursor, textMap, cacheGeneration);
        }

        // 5. Конкатенация страниц (по возрастанию — естественный порядок чтения).
        pagesToLoad.sort((a, b) => a - b);
        const parts: string[] = [];
        const actualPagesReturned: number[] = [];
        let totalChars = 0;
        const perPageMax = Math.max(2000, Math.floor(maxChars / pagesToLoad.length));
        for (const p of pagesToLoad) {
            const txt = textMap.get(p);
            if (!txt || !txt.trim()) continue;
            const clipped = txt.length > perPageMax
                ? txt.slice(0, perPageMax) + '\n…[обрезано]'
                : txt;
            parts.push(`--- стр. ${p} ---\n${clipped}`);
            actualPagesReturned.push(p);
            totalChars += clipped.length;
        }

        if (parts.length === 0) {
            // Текста нет — пустой бандл (вызыватель разберётся).
            bundle.source = 'none';
            bundle.cursor = { ...cursor, navNote: `«${q}» — нет текста в текущей главе` };
            return bundle;
        }

        const fullText = parts.join('\n\n');
        bundle.hits.push({
            noteName: cursor.bookName, filePath: cursor.outlinePath, heading: cursor.heading,
            text: fullText, source: 'pdf',
            pdfName: cursor.pdfLinktext, pdfPage: firstPage, rawCite: cursor.rawCite,
        });
        bundle.source = 'library';
        bundle.cursor = {
            ...cursor,
            currentPage: firstPage,
            navNote: actualPagesReturned.length > 1
                ? `Загружено страниц: ${actualPagesReturned.length} (${actualPagesReturned.join(', ')})`
                : undefined,
        };

        debug?.info?.('gatherWithinCursorMultiPage: complete', {
            pagesLoaded: actualPagesReturned,
            totalChars: fullText.length,
            maxChars,
        });

        return bundle;
    }




    /**
     * Ключ кеша текста главы: PDF-путь + отсортированные доступные страницы
     * + заголовок. Два курсора на одну главу → один ключ → cache hit.
     */
    public chapterCacheKey(cursor: LibraryCursor): string {
        const pages = cursor.availablePages.slice().sort((a, b) => a - b).join(',');
        return `${PDF_CACHE_VERSION}#${cursor.pdfPath}#${pages}#${cursor.heading}`;
    }


    /**
     * Заполнение кеша текста главы после загрузки страниц.
     * Вызыватели: gatherChapterSummary (после summaryLoadPages),
     * buildChapterMapInBackground (ChapterMapIndex) и внутренние пути
     * этого модуля (multi-page/single/within-chapter/loadMultiplePages).
     *
     * Кеш — multi-entry LRU (потолок CHAPTER_CACHE_MAX): существующий ключ
     * обновляется (touch), при переполнении выселяется старейший по порядку
     * вставки (Map хранит порядок вставки).
     */
    public populateChapterCache(cursor: LibraryCursor, textMap: Map<number, string>, generation: number): void {
        if (generation !== this.host.chapterCacheGeneration) return;
        if (!textMap || textMap.size === 0) return;
        const newKey = this.chapterCacheKey(cursor);
        // [H-4 FIX / ВОЛНА 3] Существующая запись читается ДО LRU-delete и
        // MERGE'ится: раньше `set(newKey, new Map(textMap))` ЗАМЕНЯЛ запись
        // целиком — частичная догрузка (loadSinglePage: «пополняем» — комментарий
        // был ложен; loadMultiplePages 1–5 стр.) затирала полную, и повторный
        // поиск по главе (searchWithinChapter считает cache-hit авторитетным,
        // дискового фолбэка при хите нет) видел subset страниц.
        let existingPages: Map<number, string> | undefined;
        if (this.host._cachedChapterText.has(newKey)) {
            existingPages = this.host._cachedChapterText.get(newKey); // H-4: до delete
            this.host._cachedChapterText.delete(newKey); // LRU touch: пере-вставка в конец
            DebugLogger.lib?.debug?.('populateChapterCache: cache HIT (merge)', {
                key: newKey.slice(0, 50), cacheSize: this.host._cachedChapterText.size,
            });
        } else if (this.host._cachedChapterText.size >= this.host.CHAPTER_CACHE_MAX) {
            // LRU: выселяем первую запись (старейшая вставка).
            const oldestKey = this.host._cachedChapterText.keys().next().value;
            if (oldestKey) {
                this.host._cachedChapterText.delete(oldestKey);
                DebugLogger.lib?.debug?.('populateChapterCache: evicted oldest (LRU)', {
                    evictedKey: oldestKey.slice(0, 40), newKey: newKey.slice(0, 40),
                });
            }
        }
        const merged = existingPages ?? new Map<number, string>();
        for (const [p, t] of textMap) merged.set(p, t); // H-4: аддитивно, ложных удалений нет
        this.host._cachedChapterText.set(newKey, merged);
        DebugLogger.lib?.debug?.('populateChapterCache: cached (merged)', {
            key: newKey.slice(0, 50),
            pagesCount: merged.size,
            incoming: textMap.size,
            cacheSize: this.host._cachedChapterText.size,
        });
    }


    /**
     * Загрузка текста одной страницы: сперва кеш текста главы (заполняется
     * в том числе buildChapterMapInBackground), при промахе — прямое чтение
     * из translation-файла (только этой страницы).
     *
     * Потребитель — handleTopicClick (ChatView): загрузка страницы по клику
     * на pill. null — любая неудача.
     */
    async loadSinglePage(cursor: LibraryCursor, page: number): Promise<string | null> {
        const cacheGeneration = this.host.chapterCacheGeneration;
        const debug = DebugLogger.lib;

        // 1. Кеш текста главы.
        const cacheKey = this.chapterCacheKey(cursor);
        // multi-entry-кеш — обычный get.
        const cached = this.host._cachedChapterText.get(cacheKey);
        if (cached) {
            const text = cached.get(page);
            if (text && text.trim()) {
                debug?.info?.('loadSinglePage: cache hit', { page, textLen: text.length });
                return text;
            }
        }

        // 2. Промах кеша — читаем из translation-файла.
        if (!this.host.ensurePdfHelper()) return null;
        const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
        if (!(pdfFile instanceof TFile)) return null;
        const transFile = await this.host.pdfHelper.findTranslationFile(pdfFile);
        if (!transFile) return null;

        const textMap = await this.host.pdfHelper.getTranslationForPages(
            transFile, [page], pdfFile,
            this.host.headingForExtraction(cursor.heading),
        );
        const text = textMap.get(page);
        debug?.info?.('loadSinglePage: loaded from PDF', { page, textLen: text?.length ?? 0 });

        // Кеш текста главы пополняем — последующие loadSinglePage /
        // cursor-scoped-поиск / buildChapterMapInBackground для той же
        // страницы получат cache hit вместо повторной загрузки.
        if (text && text.trim()) {
            this.populateChapterCache(cursor, new Map([[page, text]]), cacheGeneration);
        }

        return text || null;
    }

    // =========================================================================
    //  Поиск слова в главе (searchWithinChapter)
    // =========================================================================


    public async searchWithinChapter(
        cursor: LibraryCursor,
        query: string,
        callOpts?: { collectTrace?: boolean }, // аддитивная опция трейса
    ): Promise<{ found: boolean; page?: number; pageText?: string; allMatchingPages?: number[] }> {
        // Трейс in-chapter входа: режим-вектор с entry='in-chapter'
        // (флаги/настройки/теплота кешей). Без collectTrace — нулевые издержки;
        // поведение поиска не меняется (трейс только читает).
        const trace = this.host.beginTrace(query, { collectTrace: callOpts?.collectTrace === true });
        // Свой QueryState для in-chapter входа: SE-снапшот на старте и только
        // что начатый трейс; instance-поля активного запроса не затрагиваются.
        const qs: QueryState = {
            se: this.host.getSearchEngineSnapshot(),
            trace,
            domains: null, preferKind: null, anchorInfo: null,
            uncoveredTokens: [], wordSequence: [], orderUnits: [],
            extendedPassTried: false, deferredCtx: null,
        };
        trace?.setMode(this.host.buildQueryModeVector(qs, 'in-chapter'));
        try {
            const result = await this.searchWithinChapterInner(cursor, query, qs);
            this.host.endTrace(trace, null); // бандла нет — трейс без bundle-сводки
            return result;
        } catch (e) {
            this.host.endTrace(trace, null, e);
            throw e;
        }
    }


    private async searchWithinChapterInner(
        cursor: LibraryCursor,
        query: string,
        qs: QueryState, // состояние запроса (создано в searchWithinChapter)
    ): Promise<{ found: boolean; page?: number; pageText?: string; allMatchingPages?: number[] }> {
        qs.execution?.check();
        const cacheGeneration = this.host.chapterCacheGeneration;
        const debug = DebugLogger.lib;
        if (!cursor || !cursor.availablePages || cursor.availablePages.length === 0) {
            return { found: false };
        }
        const q = (query || '').trim();
        if (!q) return { found: false };

        // 1. Концепты из запроса — термины с алиасами. Тот же aliasState +
        //    classifierCache, что и gather() — консистентность классификации
        //    между поиском и retrieval.
        let concepts: Concept[] = [];
        try {
            concepts = await awaitSearch(qs.execution, () => buildConcepts(
                q,
                this.host.aliasState,
                this.host.classifierCache,
                this.host.plugin,
                { useVaultContext: true, useIntentResolver: true },
            ));
        } catch (e) {
            qs.execution?.check();
            debug?.warn?.('searchWithinChapter: buildConcepts failed, falling back to plain tokens', {
                query: q.slice(0, 60),
                error: e instanceof Error ? e.message : String(e),
            });
        }

        // 2. Термины всех концептов (flatMap по .terms, dedup, ≥3 символов).
        //    Концепты пусты (классификация не удалась) — fallback на tokenize.
        let terms: string[] = [];
        if (concepts.length > 0) {
            terms = [...new Set(concepts.flatMap(c => c.terms))]
                .map(t => t.toLowerCase())
                .filter(t => t.length >= 3);
        } else {
            terms = this.host.intake.tokenize(q).map(t => t.toLowerCase()).filter(t => t.length >= 3);
        }
        if (terms.length === 0) {
            debug?.debug?.('searchWithinChapter: no terms after extract', { query: q.slice(0, 60) });
            return { found: false };
        }

        // 3. Двуязычное расширение токенов (ru→en алиасы и наоборот).
        const expandedTerms = [...new Set(this.host.expandBilingualTokens(terms))];

        // 4. Загрузка страниц (из кеша или с диска).
        if (!this.host.ensurePdfHelper()) return { found: false };
        const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
        if (!(pdfFile instanceof TFile)) return { found: false };
        const transFile = await awaitSearch(qs.execution, () => this.host.pdfHelper.findTranslationFile(pdfFile, qs.execution));
        if (!transFile) return { found: false };

        try {
            // cursor.availablePages для article может быть только первым chunk'ом
            // (computeArticleChunk даёт первые N страниц). Если слово не найдено в
            // chapterPages — расширяем поиск на ±10 страниц вокруг главы (не на
            // всю книгу — дорого).
            // getAvailablePages асинхронен (content-fallback ждёт cachedRead).
            const allBookPages = (await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(transFile, qs.execution))).slice().sort((a, b) => a - b);
            const chapterPagesSet = new Set(cursor.availablePages);
            const hasMorePages = allBookPages.some(p => !chapterPagesSet.has(p));

            // Кеш текста главы — сперва (не перечитываем translation-файл, если
            // wholeChapter / cursor-scoped-поиск уже загрузили эту главу).
            let pageTextMap: Map<number, string>;
            const cacheKey = this.chapterCacheKey(cursor);
            const cached = this.host._cachedChapterText.get(cacheKey);
            if (cached) {
                pageTextMap = cached;
                debug?.debug?.('searchWithinChapter: using cached chapter text', {
                    pagesCount: pageTextMap.size,
                });
                // [FIX P2-6 / OVERHAUL] Частичный кеш больше НЕ авторитетен.
                // loadSinglePage (pill-клик) кладёт ОДНУ страницу под тот же
                // cacheKey; прежде кеш-хит (хоть из одной страницы) глушил
                // дисковую догрузку остальных — некешированные страницы молча
                // пропускались циклом скоринга, слово на стр. 5 «не находилось»
                // при кеше из стр. 3. Теперь: отсутствующие/пустые страницы
                // главы догружаются с диска и мерджатся в кеш (ссылка —
                // кеш-запись самоисцеляется для следующих поисков).
                const missingPages = cursor.availablePages
                    .filter(p => !(pageTextMap.get(p) ?? '').trim());
                if (missingPages.length > 0) {
                    try {
                        const loaded = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                            transFile, missingPages, pdfFile,
                            this.host.headingForExtraction(cursor.heading),
                         undefined, qs.execution));
                        let mergedPages = 0;
                        for (const [p, txt] of loaded) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            if ((txt ?? '').trim() && !(pageTextMap.get(p) ?? '').trim()) {
                                pageTextMap.set(p, txt);
                                mergedPages++;
                            }
                        }
                        if (mergedPages > 0) {
                            debug?.debug?.('searchWithinChapter: частичный кеш дополнен с диска', {
                                missing: missingPages.length, merged: mergedPages,
                            });
                        }
                    } catch (e) {
                        qs.execution?.check();
                        // деградация: сканируем кешированное подмножество
                        DebugLogger.lib?.warn?.('searchWithinChapter: дозагрузка частичного кеша не удалась (non-fatal)', {
                            missing: missingPages.length,
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                }
            } else {
                pageTextMap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                    transFile, cursor.availablePages, pdfFile,
                    this.host.headingForExtraction(cursor.heading),
                 undefined, qs.execution));
                this.populateChapterCache(cursor, pageTextMap, cacheGeneration);
            }

            // Скорим ВСЕ подходящие страницы (не только лучшую): возвращаем
            // allMatchingPages, вызыватель (ChatView) решает, сколько грузить;
            // `page` (лучшая) — для обратной совместимости.
            const scoredPages: Array<{ page: number; score: number; text: string }> = [];

            // Локальный scorePage → BM25 (BodySearchScoring.scorePage): IDF по
            // книге + proximity (minSpan) вместо плоского +1/+2-подсчёта.
            // Источник статистики: termPages из bodycache (fast-path) для этой
            // книги; при cache-miss — оконная аппроксимация (df по страницам
            // открытой главы, N = размер главы; прямой вызов scorePage с чужой
            // статистикой невозможен — сигнатура ScoringFileEntry {pages,
            // termPages}). minConcepts не требуется.
            // Флаг perConceptEvidence OFF → прежний локальный скоринг (обратимость).
            const useBm25 = qs.se.perConceptEvidence === true;
            let bm25Entry: import('./BodySearchScoring').ScoringFileEntry | null = null;
            // [FIX P1-1 / OVERHAUL] Телеметрия живости BM25-канала: сколько
            // страниц упало в плоский фолбэк (до фикса канал падал молча).
            let bm25FallbackCount = 0;
            // [KM-15 / §6.2] Телеметрия деградации BM25→flat×0,5: сколько
            // страниц ушло в плоскую полосу (BM25=0 при flat>0 — не-словарные
            // термы/«ё»-ключи). Частота > X% → сигнал строить индекс честнее,
            // а не молчать (спека §6.2).
            let bm25ZeroFallbackCount = 0;
            if (useBm25) {
                try {
                    const bodySearchCache = (this.host.plugin as any).bodySearchCache;
                    const cacheEnabled = this.host.plugin.settings?.bodySearchCacheEnabled !== false;
                    let termPages: Map<string, number[]> | null | undefined;
                    let N = 0;
                    if (cacheEnabled && bodySearchCache?.get) {
                        // transPath из cursor (outline-заметка или translations-файл).
                        let transPath: string | null = cursor.outlinePath?.endsWith('.translations.md')
                            ? cursor.outlinePath : null;
                        if (!transPath && cursor.pdfPath) {
                            transPath = (this.host.plugin as any)?.pdfToMdMap?.get(cursor.pdfPath) ?? null;
                        }
                        if (transPath) {
                            const entry = await awaitSearch(qs.execution, () => bodySearchCache.get(transPath));
                            termPages = entry?.termPages ?? null;
                            N = entry?.pagesCount ?? 0;
                        }
                    }
                    // [S2-B / KM-16-остаток — fix] ПУСТАЯ Map — тоже «индекса нет»:
                    // раньше `if (!termPages)` пропускал аппроксимацию для пустой
                    // Map (truthy) → bm25Entry собирался с пустым индексом → df
                    // не наблюдён ни у одного терма → BM25 = 0 по всем (та же
                    // слепота, что KM-15, но через другую дверь: F-2 bonus).
                    if (!termPages || termPages.size === 0) {
                        // Cache-miss — оконная аппроксимация: df по загруженным
                        // страницам главы. N берём по КНИГЕ (allBookPages — уже
                        // вычислено выше), а не по окну главы: [FIX M2.4 /
                        // OVERHAUL] IDF измеряет редкость терма в корпусе;
                        // N=размер главы систематически занижал IDF и без
                        // того приблизительных df. df остаётся оконным
                        // (наблюдаемая статистика ограничена окном) —
                        // ограничение задокументировано, лучший доступный
                        // компромисс без полной загрузки книги.
                        // [KM-1г / foldYo / §6.2] Ключи окна — СВЁРНУТЫЕ
                        // (foldYo): симметрия с лукапом foldYo(alias) в
                        // computeBM25 — до фикта «жёлчный» (сырой ключ) не
                        // находил свёрнутый лукап → df-мисс → BM25 = 0 (E2).
                        termPages = new Map();
                        N = allBookPages.length > 0 ? allBookPages.length : pageTextMap.size;
                        for (const [pNo, pTxt] of pageTextMap) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            const lower = pTxt.toLowerCase();
                            for (const term of expandedTerms) {
                                qs.execution?.check();
                                if (qs.execution?.needsYield()) await qs.execution.yield();

                                if (term.length < 3) continue;
                                const key = foldYo(term.toLowerCase());
                                if (wbContainsStem(lower, term)) {
                                    const arr = termPages.get(key) ?? [];
                                    arr.push(pNo);
                                    termPages.set(key, arr);
                                }
                            }
                        }
                    }
                    if (termPages && N > 0) {
                        // [FIX P1-1 / OVERHAUL] pages[] БЕЗ ru/en убивал BM25
                        // на первом же reduce (p.ru.length → TypeError,
                        // молча ловился catch ниже): канал «Изм. E» не
                        // исполнялся ни разу — всегда плоский +1/+2. Теперь
                        // каждая страница несёт свой текст в ru (en — пусто:
                        // внутри главы скинг по переводу), avgLen/TF/IDF
                        // живут. Проверка прогоном: probes/suite.mjs P1-1
                        // (до фикса — TypeError, после — численный скор).
                        // [KM-16 / §6.3] docCount = N ПО КНИГЕ: запись pages —
                        // только страницы главы, но IDF обязан считать
                        // редкость в книге (E4: кламп N_главы сжимал IDF ×41).
                        bm25Entry = {
                            pages: [...pageTextMap.keys()].map(pNo => ({
                                page: pNo,
                                ru: pageTextMap.get(pNo) ?? '',
                                en: '',
                            })),
                            termPages,
                            docCount: N,
                        } as import('./BodySearchScoring').ScoringFileEntry;
                    }
                } catch (e) {
                    qs.execution?.check();
                    DebugLogger.lib?.debug?.('searchWithinChapter: BM25 setup failed (fallback local)', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }

            // ── [Спринт 1 §11 / §6.6] Градация концептов ДЛЯ ГЛАВЫ ──────────
            // Собственная семантика (ChapterRoleMapper): nosology — тема
            // главы (понижается), species/anatomy/drug/lab — дискриминаторы
            // (повышаются), subsubject/intent — навигаторы (soft). НЕ
            // наследуется от body-градации (протокол границы §11.5 — от body
            // берутся только S0-концепты и dfCorpus для драйвера).
            // Обязательное множество «найдено»: драйвер ∧ все required.
            let chapterRoles: ChapterConceptRole[] | null = null;
            let requiredRoles: ChapterConceptRole[] = [];
            try {
                const bsc = (this.host.plugin as any).bodySearchCache;
                const dfc = typeof bsc?.getDfCorpus === 'function' ? bsc.getDfCorpus() : null;
                if (concepts.length > 0) {
                    chapterRoles = mapChapterRoles(
                        concepts, cursor.heading, dfc,
                        (qs.se as any).inChapterClassWeights ?? null,
                    );
                    requiredRoles = chapterRoles.filter(r => r.required);
                }
            } catch { qs.execution?.check(); /* градация не имеет права ломать поиск — flat-семантика */ }
            let requiredGateRejected = 0;
            /** [§11.3-6] Присутствие концепта роли на странице (стем). */
            const rolePresent = (role: ChapterConceptRole, lowerText: string): boolean =>
                role.concept.terms.some(t =>
                    t.length >= 3 && wbContainsStem(lowerText, t.toLowerCase()));

            const scorePage = (p: number, txt: string): number => {
                const lowerText = txt.toLowerCase();
                if (useBm25 && bm25Entry) {
                    try {
                        let bm25Score: number | null = null;
                        if (chapterRoles) {
                            // [§11.2] BM25-концепты = концепты запроса с
                            // весами ГЛАВЫ (weightMultiplier); coverage — по
                            // тем же концептам (perConcept выровнен).
                            const perConcept = chapterRoles.map(r => rolePresent(r, lowerText));
                            const coverage = {
                                matchedConcepts: perConcept.filter(Boolean).length,
                                perConcept,
                            };
                            const bm25Concepts = chapterRoles.map(r => ({
                                terms: r.concept.terms
                                    .map(t => t.toLowerCase())
                                    .filter(t => t.length >= 3),
                                source: r.concept.source,
                                class: r.concept.class,
                                weight: r.weightMultiplier,
                            }));
                            bm25Score = Math.max(0, scorePageBm25({
                                text: lowerText, page: p,
                                concepts: bm25Concepts as any, coverage, entry: bm25Entry,
                            }));
                        } else {
                            // Концептов нет (токен-фолбэк) — прежний
                            // expandedTerms-скоринг.
                            const present = expandedTerms.filter(t =>
                                t.length >= 3 && wbContainsStem(lowerText, t));
                            const coverage = {
                                matchedConcepts: present.length,
                                perConcept: expandedTerms.map(t =>
                                    t.length >= 3 && present.includes(t)),
                            };
                            const flatConcepts = expandedTerms
                                .filter(t => t.length >= 3)
                                .map(t => ({ terms: [t], weight: 1 } as any));
                            bm25Score = Math.max(0, scorePageBm25({
                                text: lowerText, page: p,
                                concepts: flatConcepts, coverage, entry: bm25Entry,
                            }));
                        }
                        // [KM-15 / §6.2] BM25 не имеет права отдавать 0
                        // странице, где плоский скоринг видит слова: деградация
                        // flat × FLAT_DEGRADE — ниже честных BM25-хитов, но
                        // не потеря (нулевые классы корректности: не-словарный
                        // терм E3, «ё»-ключ E2 — закрыты).
                        if (bm25Score !== null && bm25Score > 0) return bm25Score;
                        const flat = scorePageForTerms(lowerText, expandedTerms);
                        if (bm25Score === 0 && flat > 0) {
                            bm25ZeroFallbackCount++;
                            return flat * FLAT_DEGRADE;
                        }
                        return flat;
                    } catch (e) {
                        qs.execution?.check();
                        // Падаем на локальный скоринг — BM25 не имеет права
                        // ломать поиск. [FIX P1-1 / OVERHAUL] Больше НЕ молча:
                        // счётчик фолбэка с warn-логом — до фикса канал падал
                        // на каждой странице без единого следа в диагностике
                        // (различить «посчитал» и «упал» было невозможно).
                        bm25FallbackCount++;
                        DebugLogger.lib?.warn?.(
                            'searchWithinChapter: BM25 page scoring failed (fallback to flat)',
                            { page: p, error: e instanceof Error ? e.message : String(e) });
                    }
                }
                // Локальный fallback — единое ядро скоринга страниц
                // (TextUtils.scorePageForTerms): та же морфология и
                // heading-политика, что и у deep-маршрута (findBestPagesForTerms);
                // heading-бонус требует body-стем-мэтча (нет ложных +2 за
                // substring-вхождение без word-boundary).
                return scorePageForTerms(lowerText, expandedTerms);
            };

            // 5. Скоринг страниц главы.
            // [§11.3-6] Критерий «найдено» — присутствие required-концептов
            // (драйвер + обязательные по таблице §11.2), не скора: страница
            // без слова вида (R1: «морская свинка обязана проверяться»)
            // не попадает в выдачу, даже если скорится высоко.
            for (const p of cursor.availablePages) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const txt = pageTextMap.get(p);
                if (!txt || !txt.trim()) continue;
                if (requiredRoles.length > 0) {
                    const lowerText = txt.toLowerCase();
                    const missing = requiredRoles.filter(r => !rolePresent(r, lowerText));
                    if (missing.length > 0) {
                        requiredGateRejected++;
                        continue;
                    }
                }
                const score = scorePage(p, txt);
                if (score > 0) {
                    scoredPages.push({ page: p, score, text: txt });
                }
            }

            debug?.debug?.('searchWithinChapter: search complete', {
                query: q.slice(0, 60),
                terms: expandedTerms.slice(0, 5),
                pagesSearched: cursor.availablePages.length,
                bm25Used: useBm25 && !!bm25Entry,
                bm25FallbackCount,
                bm25ZeroFallbackCount,
                requiredGate: requiredRoles.length,
                requiredGateRejected,
                matchingPages: scoredPages.length,
                bestPage: scoredPages[0]?.page,
                bestScore: scoredPages[0]?.score,
            });

            // Не найдено в chapterPages, а в книге есть ещё страницы — расширяем
            // поиск за пределы главы. [KM-7 / KM-17 / R6 / P0-c] Окно ±10 → ±2
            // (границы глав неточны на ±1–3 стр., KH-6; ±10 тащил чужой
            // контент — TX3: +3 страницы чужой главы при ЖИВЫХ границах).
            // Сентинел-кап: невычисленная граница приходит как chapterTo=9999 —
            // без капа «±10» от неё = [from−10 … 10009] = вся книга (E6:
            // 480 страниц). Кап по последней известной странице книги
            // (allBookPages отсортирован выше).
            if (hasMorePages && scoredPages.length === 0) {
                const lastKnownPage = allBookPages.length > 0
                    ? allBookPages[allBookPages.length - 1] : 0;
                const fromRaw = cursor.chapterFrom ?? cursor.currentPage;
                const toRaw = cursor.chapterTo ?? cursor.currentPage;
                const sentinelTo = toRaw >= 9999 || (lastKnownPage > 0 && toRaw > lastKnownPage);
                if (sentinelTo) {
                    // Причина сентинела логируется — телеметрия семейства KH-6
                    // (глава без границ): инвариант 4 — окно ≤ lastKnownPage.
                    debug?.info?.('searchWithinChapter: chapter boundary sentinel capped', {
                        chapterFrom: fromRaw, chapterTo: toRaw, lastKnownPage,
                    });
                }
                const from = Math.max(1, fromRaw - 2);
                const to = Math.min(
                    lastKnownPage > 0 ? lastKnownPage : Number.MAX_SAFE_INTEGER,
                    toRaw + 2,
                );
                const extendedPages = allBookPages.filter(p =>
                    !chapterPagesSet.has(p) && p >= from && p <= to
                );
                if (extendedPages.length > 0) {
                    debug?.info?.('searchWithinChapter: extending search beyond chapter', {
                        chapterPages: cursor.availablePages.length,
                        extendedPages: extendedPages.length,
                        range: `${from}..${to}`,
                    });
                    const extendedMap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                        transFile, extendedPages, pdfFile,
                        this.host.headingForExtraction(cursor.heading),
                     undefined, qs.execution));
                    for (const p of extendedPages) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        const txt = extendedMap.get(p);
                        if (!txt || !txt.trim()) continue;
                        // [KM-17 / P0-c — вариант Б по спеке §6.4] Расширенные
                        // страницы скорятся ПЛОСКИМ ядром × FLAT_DEGRADE, НЕ
                        // BM25 по статистике главы (avgLen/df главы искажали
                        // сравнение вне-главных страниц). Семантика «расширение
                        // = резерв»: честно-приоритетно ниже внутриглавных
                        // BM25-хитов (а сюда мы попадаем только при пустой
                        // главе).
                        // [§11.3-6] Гейт required — и на расширенных страницах:
                        // «найдено» без обязательных слов — не найдено (R1).
                        if (requiredRoles.length > 0) {
                            const lowerText = txt.toLowerCase();
                            const missing = requiredRoles.filter(r => !rolePresent(r, lowerText));
                            if (missing.length > 0) {
                                requiredGateRejected++;
                                continue;
                            }
                        }
                        const flatScore = scorePageForTerms(txt.toLowerCase(), expandedTerms);
                        const score = flatScore * FLAT_DEGRADE;
                        if (score > 0) {
                            scoredPages.push({ page: p, score, text: txt });
                        }
                    }
                    debug?.debug?.('searchWithinChapter: extended search complete', {
                        extendedPagesSearched: extendedPages.length,
                        matchingPages: scoredPages.length,
                        bestPage: scoredPages[0]?.page,
                        bestScore: scoredPages[0]?.score,
                    });
                }
            }

            // Сортировка: скор по убыванию, затем номер страницы по возрастанию.
            scoredPages.sort((a, b) => b.score - a.score || a.page - b.page);

            // [§11.3-6] Soft-промахи на лучшей странице: «в главе нет слова: …» —
            // пометка в трейсе/диагностике (наблюдаемость soft-концептов:
            // отсутствие не аннулирует страницу, но обязано быть видимым).
            if (scoredPages.length > 0 && chapterRoles) {
                const bestTxt = scoredPages[0].text.toLowerCase();
                const softMissing = chapterRoles
                    .filter(r => !r.required && !rolePresent(r, bestTxt))
                    .map(r => r.concept.source);
                if (softMissing.length > 0) {
                    debug?.info?.('searchWithinChapter: soft-промахи на лучшей странице', {
                        missing: softMissing,
                        note: 'в главе нет слова: ' + softMissing.join(', '),
                    });
                    qs.trace?.pass?.('inChapterSoftMiss', softMissing.length);
                }
            }

            if (scoredPages.length > 0) {
                const best = scoredPages[0];
                // Потолок 5 подходящих страниц — не перегружать ответ;
                // сколько реально грузить, решает вызыватель.
                const allMatchingPages = scoredPages.slice(0, 5).map(s => s.page);
                return {
                    found: true,
                    page: best.page,
                    pageText: best.text,
                    allMatchingPages,
                };
            }

            return { found: false };
        } catch (e) {
            qs.execution?.check();
            debug?.debug?.('searchWithinChapter: failed', {
                query: q.slice(0, 60),
                error: e instanceof Error ? e.message : String(e),
            });
            return { found: false };
        }
    }


    /**
     * Загрузка текста нескольких страниц курсора. Потребитель — ChatView,
     * когда searchWithinChapter вернул allMatchingPages (одно слово на
     * нескольких страницах — напр., «дозировка» на стр. 1, 3, 5).
     *
     * @param cursor  library-курсор (pdfLinktext, outlinePath, heading)
     * @param pages   номера страниц
     * @returns       Map<страница, текст> (только непустые страницы)
     */
    public async loadMultiplePages(
        cursor: LibraryCursor,
        pages: number[],
    ): Promise<Map<number, string>> {
        const cacheGeneration = this.host.chapterCacheGeneration;
        const out = new Map<number, string>();
        if (!cursor || !pages || pages.length === 0) return out;
        if (!this.host.ensurePdfHelper()) return out;
        const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
        if (!(pdfFile instanceof TFile)) return out;
        const transFile = await this.host.pdfHelper.findTranslationFile(pdfFile);
        if (!transFile) return out;
        try {
            const pageTextMap = await this.host.pdfHelper.getTranslationForPages(
                transFile, pages, pdfFile,
                this.host.headingForExtraction(cursor.heading),
            );
            for (const [p, txt] of pageTextMap.entries()) {
                if (txt && txt.trim()) out.set(p, txt);
            }
            // Пополняем кеш текста главы.
            if (out.size > 0) {
                this.populateChapterCache(cursor, out, cacheGeneration);
            }
        } catch (e) {
            DebugLogger.lib?.debug?.('loadMultiplePages failed', {
                error: e instanceof Error ? e.message : String(e),
            });
        }
        return out;
    }

}

import { awaitSearch } from './SearchExecution';
// ============================================================================
//  LibraryCursorNavigator.ts — навигация по курсору: stepInBook /
//  stepInBodyShelf / gatherContinue / переключение книги и полки.
//
//  КОНТРАКТ:
//   in : состояние курсора (ось режима); forceBook; ветка isBodyShelf &&
//        shelf > 1 (через BodyContour).
//   out: следующий бандл той же полки/книги; скоринг не меняется.
//   рёбра: фасад LibraryRetriever.gatherInner → gatherContinue;
//        DeepSearch → gatherSwitchBook / findNextUnvisitedShelfIndex;
//        ShelfAssembly ← chapterPageRange / checkNextChapterStart /
//        buildChapterPagesFromRange.
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { buildMapRescueQueryPack, evaluateMapRescue } from '../TextUtils';
import type { LibraryBundle, LibraryCursor, ShelfEntry, LibraryDeepOptions, LibraryGatherOptions } from './LibraryRetrieverTypes';
import { LIBRARY_CURSOR_VERSION, newCursorId } from './LibraryRetrieverTypes';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

/**
 * [REGRESSION-FIX v3.1] Кап догружаемых страниц при переключении главы
 * (additional + фокус-страницы запроса): 1 базовая + 4 догрузки — паритет
 * с бюджетом whole-chapter (maxWholeChapterPages=5).
 */
const SWITCH_ADDITIONAL_PAGES_CAP = 4;

export class LibraryCursorNavigator {
    constructor(public readonly host: LibraryRetriever) {}

    /** Следующий непосещённый индекс полки (по кругу от currentIndex). */
    public findNextUnvisitedShelfIndex(shelf: ShelfEntry[], currentIndex: number): number {
        if (!shelf || shelf.length === 0) return -1;
        for (let i = currentIndex + 1; i < shelf.length; i++) {
            if (!shelf[i].visited) return i;
        }
        for (let i = 0; i < currentIndex && i < shelf.length; i++) {
            if (!shelf[i].visited) return i;
        }
        return -1;
    }


    public async gatherSwitchBook(
        targetIndex: number, opts: LibraryGatherOptions,
        bundle: LibraryBundle, prevCursor: LibraryCursor,
        qs: QueryState, // состояние запроса
    ): Promise<LibraryBundle> {
        qs.execution?.check();
        // Разложен на 3 под-шага: резолв PDF-ссылки → глава/страница → сборка.
        if (!prevCursor.shelf || targetIndex < 0 || targetIndex >= prevCursor.shelf.length) {
            bundle.source = 'none'; bundle.hits = []; bundle.cursor = prevCursor;
            return bundle;
        }

        const shelf: ShelfEntry[] = prevCursor.shelf.map(s => ({ ...s }));
        const target = shelf[targetIndex];

        // Под-шаг 1: резолв PDF-ссылки.
        const { link, pdfFile, transFile } = await awaitSearch(qs.execution, () => this.switchResolvePdf(target, opts));
        if (!link || !pdfFile || !transFile) {
            return this.host.bodyContour.useOutlineNoteAsFallback(
                target, link, opts, bundle, shelf, prevCursor, targetIndex
            );
        }

        // Под-шаг 2: диапазон главы + первая непустая страница.
        const pageResult = await awaitSearch(qs.execution, () => this.switchResolveChapter(target, link, transFile, pdfFile, opts, prevCursor, qs));
        if (!pageResult) {
            return this.host.bodyContour.useOutlineNoteAsFallback(
                target, link, opts, bundle, shelf, prevCursor, targetIndex
            );
        }

        // Под-шаг 3: сборка hit и курсора.
        return this.switchBuildResult(
            target, link, pdfFile, transFile, pageResult, shelf, prevCursor, targetIndex, bundle,
        );
    }

    // ── gatherSwitchBook, под-шаг 1: резолв PDF-ссылки и файлов ───────────

    private async switchResolvePdf(
        target: ShelfEntry, opts: LibraryGatherOptions,
    ): Promise<{ link: { linktext: string; page: number; raw: string } | null; pdfFile: TFile | null; transFile: TFile | null }> {
        opts.execution?.check();
        const contentCache = new Map<string, string>();
        let link: { linktext: string; page: number; raw: string } | null = null;

        if (target.pdfLinktext && target.page !== undefined) {
            link = { linktext: target.pdfLinktext, page: target.page, raw: target.rawCite || this.host.makeCiteWithAlias(target.pdfLinktext, target.page) };
        } else {
            link = await awaitSearch(opts.execution, () => this.host.extractPdfLink(
                target.outlinePath, target.heading, target.headingRaw || '', contentCache
            ));
            if (link) {
                target.pdfLinktext = link.linktext;
                target.page = link.page;
                target.rawCite = link.raw;
            }
        }

        if (!link) return { link: null, pdfFile: null, transFile: null };
        if (!this.host.ensurePdfHelper()) return { link, pdfFile: null, transFile: null };

        const pdfFile = this.host.resolvePdfFileCached(link.linktext, target.outlinePath);
        if (!(pdfFile instanceof TFile)) return { link, pdfFile: null, transFile: null };

        const transFile = await awaitSearch(opts.execution, () => this.host.pdfHelper.findTranslationFile(pdfFile, opts.execution, target.transFilePath));
        return { link, pdfFile, transFile };
    }

    // ── gatherSwitchBook, под-шаг 2: диапазон главы + первая непустая стр. ─

    private async switchResolveChapter(
        target: ShelfEntry, link: { linktext: string; page: number; raw: string },
        transFile: TFile, pdfFile: TFile, opts: LibraryGatherOptions,
        prevCursor: LibraryCursor,
        qs: QueryState, // состояние запроса
    ): Promise<{ firstPage: number; focusPage?: number; pageText: string; from: number; to: number; chapterPages: number[]; kind: string; articleChunkIndex: number | undefined } | null> {
        qs.execution?.check();
        const contentCache = new Map<string, string>();
        const range = await awaitSearch(qs.execution, () => this.host.shelfAssembly.chapterPageRange(target.outlinePath, link, contentCache, target.heading));
        // getAvailablePages асинхронный: контент-фолбэк внутри ждёт cachedRead.
        const availArr = await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(transFile, qs.execution));
        const avail = new Set(availArr);

        const kind = await awaitSearch(qs.execution, () => this.host.detectLibraryFileKind(target.outlinePath, link, availArr.length, contentCache, qs));
        let from: number, to: number;
        let articleChunkIndex: number | undefined;
        let chapterPages: number[];

        if (kind === 'article') {
            const chunk = this.host.computeArticleChunk(availArr, link);
            from = chunk.from; to = chunk.to;
            chapterPages = chunk.chapterPages;
            articleChunkIndex = chunk.articleChunkIndex;
        } else {
            // Единый buildChapterPagesFromRange (общий с другими маршрутами).
            let extendedPages: number[] = [];
            // [S2-B / KH-6] Корректирующий сигнал фазы 1 (глава кончается
            // раньше: заголовок следующей вверху toInclusive).
            let boundaryCorrectedTo: number | undefined;
            if (range?.nextHeading && pdfFile && transFile) {
                try {
                    const nextCheck = await awaitSearch(qs.execution, () => this.host.shelfAssembly.checkNextChapterStart(range, transFile, pdfFile));
                    extendedPages = nextCheck.extendedPages;
                    boundaryCorrectedTo = nextCheck.correctedTo;
                } catch (e) { qs.execution?.check(); /* не критично */ }
            }
            const result = this.host.shelfAssembly.buildChapterPagesFromRange(range, link, avail, extendedPages, boundaryCorrectedTo);
            from = result.from; to = result.to; chapterPages = result.chapterPages;
        }

        if (chapterPages.length === 0) return null;

        // [REGRESSION-FIX v3.1 / D4 page-focus] Фокус-страницы запроса внутри
        // переключаемой главы. Прежде switch грузил первую непустую страницу +
        // additional-страницы («собака») — main-фраза и непокрытые токены
        // исходного запроса («солидная» в «солидная карцинома») НЕ искались
        // вовсе: pill «Солидная карцинома» в карте главы существует, а ИИ
        // контент секции не получал. Каналы фокуса (по убыванию точности):
        //   (a) mapRescuePages записи полки — сохранённые вердикты B1/topics-pass;
        //   (b) eager-карта главы (topicPages): тиры T1/T2 evaluateMapRescue
        //       по пакету запроса (main + uncovered — та же семантика, что в
        //       дропе №3, строка «Солидная карцинома» = T1);
        //   (c) termPages: phrase-intersect многословных main-фраз (страницы,
        //       где ВСЕ слова фразы «задержка мочи» рядом);
        //   (d) body-скан по непокрытым токенам (редкие дискриминаторы).
        // Базовой страницей становится лучшая фокус-страница (паритет с
        // deep-победителем: mapFocus → bodyPageBoost → first), остальной
        // фокус идёт догрузкой к additional-страницам.
        const focusPagesAll = await awaitSearch(qs.execution, () => this.resolveSwitchFocusPages(
            prevCursor, target, transFile, pdfFile, chapterPages,
        ));

        let firstPage = chapterPages[0];
        let pageText: string | null = null;
        let focusPage: number | undefined;
        for (const p of focusPagesAll) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const txt = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(transFile, p, pdfFile, undefined, undefined, qs.execution));
            if (txt && txt.trim()) {
                firstPage = p; pageText = txt; focusPage = p; break;
            }
        }
        if (!pageText) {
            for (const p of chapterPages) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const txt = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(transFile, p, pdfFile, undefined, undefined, qs.execution));
                if (txt && txt.trim()) { firstPage = p; pageText = txt; break; }
            }
        }
        if (!pageText) return null;

        // Если у prevCursor есть additionalConcepts — ищем additional-слова в
        // новой главе (тот же приём, что в deepExtractPage): загружаем первую
        // непустую страницу + до 3 страниц с additional-словом.
        // [v3.1] additional-страницы ДОПОЛНЯЮТСЯ оставшимися фокус-страницами
        // запроса (кап SWITCH_ADDITIONAL_PAGES_CAP на итоговый набор).
        let additionalPages: number[] = focusPagesAll
            .filter(p => p !== firstPage && chapterPages.includes(p))
            .sort((a, b) => a - b);
        if (prevCursor.additionalConcepts && prevCursor.additionalConcepts.length > 0 && chapterPages.length > 1) {
            const additionalTerms = prevCursor.additionalConcepts.flatMap(c => c.terms);
            if (additionalTerms.length > 0) {
                const bestPages = await awaitSearch(qs.execution, () => this.host.deep.findBestPagesForTerms(
                    transFile, chapterPages, additionalTerms, pdfFile, target.heading,
                ));
                for (const p of bestPages) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    if (p !== firstPage && !additionalPages.includes(p)) additionalPages.push(p);
                }
            }
        }
        additionalPages = additionalPages
            .sort((a, b) => a - b)
            .slice(0, SWITCH_ADDITIONAL_PAGES_CAP);
        if (additionalPages.length > 0) {
            // Догружаем additional/фокус-страницы и объединяем с первой.
            const pageTextMap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                transFile, [firstPage, ...additionalPages].sort((a, b) => a - b), pdfFile, target.heading,
             undefined, qs.execution));
            const parts: string[] = [];
            for (const p of [firstPage, ...additionalPages].sort((a, b) => a - b)) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const txt = pageTextMap.get(p);
                if (!txt || !txt.trim()) continue;
                parts.push(`--- стр. ${p} ---\n${txt}`);
            }
            if (parts.length > 0) {
                pageText = parts.join('\n\n');
            }
            DebugLogger.lib?.info?.('[shelf switch] additional/focus pages loaded', {
                firstPage, focusPage: focusPage ?? null,
                focusPages: focusPagesAll,
                additionalPages,
                heading: target.heading.slice(0, 40),
            });
        } else if (focusPage !== undefined && focusPage !== firstPage) {
            DebugLogger.lib?.info?.('[shelf switch] focus page loaded (base)', {
                firstPage, focusPage, heading: target.heading.slice(0, 40),
            });
        }

        return { firstPage, focusPage, pageText, from, to, chapterPages, kind, articleChunkIndex };
    }

    // ── [REGRESSION-FIX v3.1 / D4] Фокус-страницы запроса в переключаемой главе ──

    /**
     * resolveSwitchFocusPages — какие страницы переключаемой главы отвечают
     * ИСХОДНОМУ запросу (а не только additional-концептам). Каналы:
     *   (a) target.mapRescuePages — вердикты B1/topics-pass, вычисленные при
     *       поиске (точные страницы map-хитов, пережили конверсию в полку);
     *   (b) eager-карта (topicPages из BodySearchCache v5): строки окна главы
     *       × evaluateMapRescue (пакет запроса из cursor-концептов +
     *       uncoveredTokens) — тиры T1/T2 дают matched pages;
     *   (c) termPages + проверка реального текста многословных main-фраз;
     *   (d) body-скан findBestPagesForTerms по непокрытым токенам (редкие
     *       дискриминаторы: «солидная»).
     * Все каналы try/catch — сбой любого не роняет switch (старое поведение).
     *
     * @returns отсортированный список страниц (⊆ chapterPages), может быть пуст.
     */
    private async resolveSwitchFocusPages(
        prevCursor: LibraryCursor,
        target: ShelfEntry,
        transFile: TFile,
        pdfFile: TFile,
        chapterPages: number[],
    ): Promise<number[]> {
        const out = new Set<number>();
        const addIfInChapter = (p: number) => {
            if (Number.isFinite(p) && chapterPages.includes(p)) out.add(p);
        };

        // Пакет запроса из курсора: main-концепты реконструируются с isMain
        // (ConceptLike его не несёт — комментарий PR-15 в deepExtractPage),
        // uncoveredTokens — новое поле курсора (старые курсоры → undefined,
        // честная деградация: T1/канал (d) недоступны, main-каналы работают).
        const packConcepts = [
            ...(prevCursor.mainConcept ?? []).map(c => ({ ...c, isMain: true })),
            ...(prevCursor.additionalConcepts ?? []).map(c => ({ ...c, isMain: false })),
        ];
        const hasMain = packConcepts.some(c => c.isMain === true);
        const uncovered = prevCursor.uncoveredTokens ?? [];
        const pack = hasMain
            ? buildMapRescueQueryPack(packConcepts as any, uncovered)
            : null;

        // (a) сохранённые page-hints записи полки (B1/topics-pass вердикты).
        if (Array.isArray(target.mapRescuePages)) {
            for (const p of target.mapRescuePages) addIfInChapter(p);
        }

        try {
            const bsc = (this.host.plugin as any)?.bodySearchCache;
            if (bsc && typeof bsc.get === 'function') {
                const entry = await bsc.get(transFile.path);
                if (entry) {
                    // (b) строки eager-карты × пакет запроса (тиры T1/T2).
                    if (pack && entry.topicPages && typeof entry.topicPages.get === 'function') {
                        // [Ф2a / Р1-2] Стем-основы строк — из pillStems (v6):
                        // evaluateMapRescue матчит минимальные словоформы без
                        // счёта на лету; v5-запись — легаси-матчинг.
                        const pillStems = (entry as any).pillStems as Map<string, string[]> | undefined;
                        const lines: Array<{ page: number; text: string; stems?: readonly string[] }> = [];
                        for (const [pageStr, texts] of entry.topicPages as Map<string, string[]>) {
                            const page = parseInt(pageStr, 10);
                            if (!Number.isFinite(page) || !chapterPages.includes(page)) continue;
                            for (const text of texts ?? []) {
                                lines.push({ page, text, stems: pillStems?.get(String(text).toLowerCase()) });
                            }
                        }
                        if (lines.length > 0) {
                            const verdict = evaluateMapRescue(lines, pack);
                            if (verdict.tier === 1 || verdict.tier === 2) {
                                for (const ln of verdict.matchedLines) addIfInChapter(ln.page);
                            }
                        }
                    }
                    // (c) Actual phrase evidence, not just same-page word postings.
                    if (pack && chapterPages.length > 0 && typeof bsc.getConceptPageEvidence === 'function') {
                        const phraseConcepts = pack.phrases.filter(words => words.length >= 2)
                            .map(words => ({ terms: [words.join(' ')] }));
                        const evidence = await bsc.getConceptPageEvidence(
                            transFile.path, phraseConcepts, Math.min(...chapterPages), Math.max(...chapterPages),
                        );
                        if (evidence.verified) {
                            for (const pages of evidence.perConceptPages) for (const page of pages) addIfInChapter(page);
                        }
                    }
                }
            }
        } catch { /* eager-кеш недоступен — старое поведение */ }

        // (d) body-скан по непокрытым токенам (редкие дискриминаторы запроса).
        // Только при их наличии: main-слова в тематической главе почти везде —
        // их скан давал бы шумовые «фокусы» (поведение без uncovered не меняем).
        if (uncovered.length > 0 && chapterPages.length > 1) {
            try {
                const needles = [...new Set(uncovered.map(u => String(u).toLowerCase())
                    .filter(u => u.length >= 5))];
                if (needles.length > 0) {
                    const bestPages = await this.host.deep.findBestPagesForTerms(
                        transFile, chapterPages, needles, pdfFile, target.heading,
                    );
                    for (const p of bestPages) addIfInChapter(p);
                }
            } catch { /* non-fatal */ }
        }

        return [...out].sort((a, b) => a - b);
    }

    // ── gatherSwitchBook, под-шаг 3: сборка hit и курсора ─────────────────

    private async switchBuildResult(
        target: ShelfEntry, link: { linktext: string; page: number; raw: string },
        pdfFile: TFile, transFile: TFile,
        pageResult: { firstPage: number; focusPage?: number; pageText: string; from: number; to: number; chapterPages: number[]; kind: string; articleChunkIndex: number | undefined },
        shelf: ShelfEntry[], prevCursor: LibraryCursor, targetIndex: number,
        bundle: LibraryBundle,
    ): Promise<LibraryBundle> {
        const maxChars = this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;
        const clippedText = this.host.clip(pageResult.pageText, maxChars);
        // [REGRESSION-FIX v3.1 / D4] Фокус-страница запроса — базовая точка
        // курсора и цитаты (паритет с deep-победителем: pageToReturn), не
        // механическая первая страница главы.
        const startPage = pageResult.focusPage ?? pageResult.firstPage;

        bundle.hits.push({
            noteName: target.bookName, filePath: target.outlinePath, heading: target.heading,
            text: clippedText, source: 'pdf',
            pdfName: link.linktext, pdfPage: startPage, rawCite: link.raw,
        });
        bundle.source = 'library';

        target.visited = true;
        target.pageFrom = pageResult.from; target.pageTo = pageResult.to;
        target.pageCount = pageResult.chapterPages.length;
        // [v3.1] Запись полки тоже знает фокус-старт (UI-подсветка/навигация).
        if (pageResult.focusPage !== undefined) target.currentPage = pageResult.focusPage;

        const oldCurrent = shelf[prevCursor.currentIndex];
        if (oldCurrent) oldCurrent.visited = true;

        // hasMoreInBook — асинхронный getAvailablePages, считаем до литерала курсора.
        const _hasMoreInBook = (await this.host.pdfHelper.getAvailablePages(transFile)).some(p => p > pageResult.to);
        bundle.cursor = {
            outlinePath: target.outlinePath, pdfLinktext: link.linktext, pdfPath: pdfFile.path,
            chapterFrom: pageResult.from, chapterTo: pageResult.to,
            availablePages: pageResult.chapterPages,
            currentPage: startPage, rawCite: link.raw, heading: target.heading,
            bookName: target.bookName, shelf, currentIndex: targetIndex,
            kind: pageResult.kind as 'book' | 'article',
            articleChunkIndex: pageResult.articleChunkIndex,
            cursorId: newCursorId(), cursorVersion: LIBRARY_CURSOR_VERSION,
            beyondChapter: false,
            hasMoreInBook: _hasMoreInBook,
            isBodyShelf: false,
            outlineTags: this.host.readTagsByPath(target.outlinePath),
            // mainConcept/additionalConcepts/secondaryWords переносятся из
            // prevCursor — смена главы сохраняет контекст для additional-поиска.
            mainConcept: prevCursor.mainConcept,
            additionalConcepts: prevCursor.additionalConcepts,
            secondaryWords: prevCursor.secondaryWords,
            // [REGRESSION-FIX v3.1 / D4] Непокрытые токены исходного запроса —
            // фокус-поиск работает и на последующих переключениях полки.
            uncoveredTokens: prevCursor.uncoveredTokens,
            // searchPath='library' — дефолт для outline-shelf switch
            // (иначе UI-бейдж маршрута расходился бы с фактическим).
            searchPath: 'library',
        };

        return bundle;
    }


    public async gatherContinue(
        cursor: LibraryCursor, opts: LibraryGatherOptions, bundle: LibraryBundle,
    ): Promise<LibraryBundle> {
        opts.execution?.check();
        const dir: 1 | -1 = opts.deep?.direction ?? 1;

        // Obsidian-search курсоры не имеют PDF — next/prev не поддерживается:
        // явный navStatus границы книги (не молчаливый пустой бандл).
        if (cursor.isObsidianSearch) {
            bundle.navStatus = dir > 0 ? 'end-of-book' : 'start-of-book';
            // navNote объясняет пользователю, что это прямой скан заметок —
            // глобальный search pane не открывался.
            bundle.cursor = { ...cursor, navNote: 'Прямой скан заметок: навигация не поддерживается (runObsidianSearch удалён)' };
            DebugLogger.lib?.info?.('gatherContinue: obsidian-search cursor, navigation N/A');
            return bundle;
        }

        // Body-shelf курсоры: делегируем в stepInBodyShelf — он пробует
        // stepInBook, а при исчерпании auto-advance к следующему shelf entry.
        if (cursor.isBodyShelf && cursor.shelf?.length > 1) {
            return this.stepInBodyShelf(cursor, opts, bundle, dir);
        }

        return this.stepInBook(cursor, opts, bundle, dir);
    }


    /**
     * Навигация по body-shelf: stepInBook с auto-advance.
     *
     * Сначала пробуем stepInBook — если PDF доступен, навигация в пределах
     * текущей главы. Если stepInBook вернул пустой результат (страницы
     * записи исчерпаны), auto-advance к следующему shelf entry через
     * gatherBodySwitchToIndex.
     */
    public async stepInBodyShelf(
        cursor: LibraryCursor, opts: LibraryGatherOptions, bundle: LibraryBundle,
        dir: 1 | -1,
    ): Promise<LibraryBundle> {
        opts.execution?.check();
        const result = await awaitSearch(opts.execution, () => this.stepInBook(cursor, opts, bundle, dir));

        // Если stepInBook что-то нашёл — возвращаем как есть.
        if (result.hits.length > 0) return result;

        // Если stepInBook сигнализировал version-mismatch — не auto-advance.
        if (result.navStatus === 'cursor-version-mismatch') return result;

        // Auto-advance к следующему shelf entry.
        const nextIdx = dir > 0
            ? cursor.currentIndex + 1
            : cursor.currentIndex - 1;

        if (nextIdx >= 0 && nextIdx < cursor.shelf.length) {
            const nextTarget = cursor.shelf[nextIdx];
            DebugLogger.lib?.info?.('stepInBodyShelf: auto-advancing to next shelf entry', {
                from: cursor.currentIndex, to: nextIdx,
                heading: nextTarget.heading,
            });
            // Сигнатура gatherBodySwitchToIndex(cursor, targetIndex, opts):
            // передаём nextIdx как targetIndex и opts.deep как LibraryDeepOptions
            // (метод читает только pageMaxChars); бандл не передаём — метод
            // создаёт свой. qs не передаём — берётся дефолт (свежее состояние
            // запроса).
            return this.host.bodyContour.gatherBodySwitchToIndex(cursor, nextIdx, opts.deep ?? {});
        }

        // Достигли конца shelf — сигнализируем.
        result.navStatus = dir > 0 ? 'end-of-book' : 'start-of-book';
        result.cursor = { ...cursor, navNote: 'Достигнут конец body-shelf' };
        return result;
    }


    public async stepInBook(
        cursor: LibraryCursor, opts: LibraryGatherOptions,
        bundle: LibraryBundle, dir: 1 | -1,
    ): Promise<LibraryBundle> {
        opts.execution?.check();
        // Пустой/stale availablePages (например, outline .md отредактирован
        // после создания курсора) — пересчитываем диапазон главы.
        if (cursor.availablePages.length === 0
            || (cursor.currentPage && !cursor.availablePages.includes(cursor.currentPage))) {
            const recomputed = await awaitSearch(opts.execution, () => this.host.summary.recomputeChapterRange(cursor));
            if (recomputed && recomputed.availablePages.length > 0) {
                DebugLogger.lib?.info?.('stepInBook: recomputed chapter range (cursor had stale/empty availablePages)', {
                    oldLen: cursor.availablePages.length,
                    newLen: recomputed.availablePages.length,
                });
                cursor = { ...cursor, ...recomputed };
            }
        }

        // Явно некорректный диапазон главы (chapterFrom > chapterTo либо
        // currentPage сильно вне диапазона) — stale-курсор из предыдущего
        // ответа: без пересчёта stepSelectPages вернул бы willBeyond=true с
        // пустыми candidates, а stepLoadPage построил бы candidates из
        // bookPages, не содержащих nextPage → ложный end-of-book.
        if (cursor.chapterFrom !== undefined && cursor.chapterTo !== undefined
            && cursor.currentPage !== undefined
            && (cursor.chapterFrom > cursor.chapterTo
                || cursor.currentPage < cursor.chapterFrom - 5
                || cursor.currentPage > cursor.chapterTo + 5)) {
            DebugLogger.lib?.info?.('stepInBook: stale chapterFrom/To detected, recompute', {
                chapterFrom: cursor.chapterFrom,
                chapterTo: cursor.chapterTo,
                currentPage: cursor.currentPage,
            });
            const recomputed = await awaitSearch(opts.execution, () => this.host.summary.recomputeChapterRange(cursor));
            if (recomputed && recomputed.availablePages.length > 0) {
                cursor = { ...cursor, ...recomputed };
            }
        }

        // Разложен на 4 под-шага: валидация → выбор страниц → загрузка → сборка.
        const maxChars = opts.deep?.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;

        // Под-шаг 1: валидация ресурсов курсора (pdfHelper, PDF, перевод).
        const validateResult = this.stepValidateCursor(cursor, bundle, dir);
        if (validateResult) return validateResult;

        // Под-шаг 2: выбор страниц-кандидатов.
        const { candidates, willBeyond } = this.stepSelectPages(cursor, dir);

        // Под-шаг 3: загрузка первой непустой страницы.
        const loadResult = await awaitSearch(opts.execution, () => this.stepLoadPage(cursor, candidates, willBeyond, maxChars, dir));
        if (loadResult.bundle) return loadResult.bundle;

        // Под-шаг 4: сборка результата и обновление курсора.
        return this.stepBuildResult(cursor, bundle, dir, loadResult, willBeyond, maxChars);
    }

    // ── stepInBook, под-шаг 1: валидация ресурсов курсора ─────────────────

    private stepValidateCursor(
        cursor: LibraryCursor, bundle: LibraryBundle, dir: 1 | -1,
    ): LibraryBundle | null {
        // Проверка cursorVersion: устаревшие курсоры (другая версия плагина)
        // тихо давали бы неверные результаты; без этого статуса гейт
        // version-mismatch в stepInBodyShelf был бы недостижим.
        if (cursor.cursorVersion !== LIBRARY_CURSOR_VERSION) {
            bundle.navStatus = 'cursor-version-mismatch';
            bundle.cursor = cursor;
            DebugLogger.lib?.warn?.('stepInBook: cursor version mismatch', {
                expected: LIBRARY_CURSOR_VERSION, got: cursor.cursorVersion,
            });
            return bundle;
        }
        if (!this.host.ensurePdfHelper()) {
            bundle.navStatus = 'cursor-pdf-unavailable';
            bundle.cursor = cursor;
            DebugLogger.lib?.warn?.('stepInBook: pdfHelper unavailable');
            return bundle;
        }
        const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
        if (!(pdfFile instanceof TFile)) {
            bundle.navStatus = 'cursor-pdf-missing';
            bundle.cursor = cursor;
            DebugLogger.lib?.warn?.('stepInBook: PDF not found', { pdfLinktext: cursor.pdfLinktext });
            return bundle;
        }
        return null; // продолжаем
    }

    // ── stepInBook, под-шаг 2: выбор страниц-кандидатов ────────────────────

    private stepSelectPages(
        cursor: LibraryCursor, dir: 1 | -1,
    ): { candidates: number[]; willBeyond: boolean } {
        const inChapterIdx = cursor.availablePages.indexOf(cursor.currentPage);
        let willBeyond = cursor.beyondChapter === true;

        let candidates: number[];
        if (!cursor.beyondChapter && dir > 0 && inChapterIdx >= 0
                && inChapterIdx < cursor.availablePages.length - 1) {
            candidates = cursor.availablePages.slice(inChapterIdx + 1);
        } else if (!cursor.beyondChapter && dir < 0 && inChapterIdx > 0) {
            candidates = cursor.availablePages.slice(0, inChapterIdx).reverse();
        } else if (!cursor.beyondChapter && dir < 0 && inChapterIdx <= 0) {
            // «Назад» на первой странице главы → загрузить страницу перед
            // главой: willBeyond=true, а stepLoadPage построит candidates из
            // bookPages (страницы < currentPage).
            willBeyond = true;
            candidates = [];
        } else {
            willBeyond = true;
            // За пределами главы навигация идёт по ВСЕМ страницам книги, а не
            // только по страницам главы (на границе главы они пусты → ложный
            // end-of-book). Метод синхронный — transFile здесь не резолвить:
            // сигнализируем willBeyond и отдаём пустые candidates; stepLoadPage
            // (он асинхронный и знает bookPages) построит candidates сам.
            candidates = [];
        }

        return { candidates, willBeyond };
    }

    // ── stepInBook, под-шаг 3: загрузка первой непустой страницы ───────────

    private async stepLoadPage(
        cursor: LibraryCursor,
        candidates: number[],
        willBeyond: boolean,
        maxChars: number,
        dir: 1 | -1,
    ): Promise<{ bundle: LibraryBundle | null; nextPage: number | null; pageText: string | null; bookPages: number[]; transFileMissing?: boolean }> {
        const debug = DebugLogger.lib;

        const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
        if (!(pdfFile instanceof TFile)) {
            return { bundle: null, nextPage: null, pageText: null, bookPages: [], transFileMissing: false };
        }
        const transFile = await this.host.pdfHelper.findTranslationFile(pdfFile);
        if (!transFile) {
            // transFileMissing=true → stepBuildResult поставит
            // 'cursor-translation-missing' вместо end-of-book.
            return { bundle: null, nextPage: null, pageText: null, bookPages: [], transFileMissing: true };
        }

        // getAvailablePages асинхронный: контент-фолбэк внутри ждёт cachedRead.
        const bookPages = (await this.host.pdfHelper.getAvailablePages(transFile)).slice().sort((a, b) => a - b);

        // willBeyond + пустые candidates (stepSelectPages синхронный и не мог
        // их построить) — строим candidates из bookPages здесь.
        let effectiveCandidates = candidates;
        if (willBeyond && candidates.length === 0) {
            effectiveCandidates = dir > 0
                ? bookPages.filter(p => p > cursor.currentPage)
                : bookPages.filter(p => p < cursor.currentPage).reverse();
            debug?.debug?.('[stepInBook] beyond-chapter candidates built from bookPages', {
                currentPage: cursor.currentPage,
                candidatesCount: effectiveCandidates.length,
                bookPagesCount: bookPages.length,
            });
        }

        if (effectiveCandidates.length === 0) {
            return { bundle: null, nextPage: null, pageText: null, bookPages };
        }

        const stepHeading = this.host.headingForExtraction(cursor.heading);
        const pageTextMap = await this.host.pdfHelper.getTranslationForPages(
            transFile, effectiveCandidates, pdfFile, stepHeading,
        );

        let nextPage: number | null = null;
        let pageText: string | null = null;
        for (const p of effectiveCandidates) {
            const txt = pageTextMap.get(p);
            if (txt && txt.trim()) { nextPage = p; pageText = txt; break; }
        }

        debug?.debug?.('[stepInBook] page loaded', {
            nextPage, pageTextLength: pageText?.length ?? 0,
            transFilePath: transFile.path, pdfFilePath: pdfFile.path,
        });

        return { bundle: null, nextPage, pageText, bookPages };
    }

    // ── stepInBook, под-шаг 4: сборка результата и обновление курсора ──────

    private stepBuildResult(
        cursor: LibraryCursor, bundle: LibraryBundle, dir: 1 | -1,
        loadResult: { nextPage: number | null; pageText: string | null; bookPages: number[]; transFileMissing?: boolean },
        willBeyond: boolean, maxChars: number,
    ): LibraryBundle {
        const { nextPage, pageText, bookPages, transFileMissing } = loadResult;

        if (nextPage === null || !pageText) {
            // Нет перевода → 'cursor-translation-missing' вместо end-of-book:
            // пользователь видит конкретную причину, UI показывает «Переоткрыть».
            const status = transFileMissing
                ? 'cursor-translation-missing'
                : (dir > 0 ? 'end-of-book' : 'start-of-book');
            bundle.source = 'none'; bundle.hits = [];
            bundle.navStatus = status;
            bundle.cursor = { ...cursor, hasMoreInBook: transFileMissing ? cursor.hasMoreInBook : (dir > 0 ? false : cursor.hasMoreInBook) };
            return bundle;
        }

        const lo = Math.min(cursor.currentPage, nextPage);
        const hi = Math.max(cursor.currentPage, nextPage);
        let navNote: string | undefined;
        if (hi - lo > 1) navNote = `стр. ${lo + 1}–${hi - 1} без перевода`;
        if (willBeyond && !cursor.beyondChapter) {
            // Actionable-подсказка: за пределами главы пользователь мог попасть
            // на страницу перед началом следующей главы.
            navNote = (navNote ? navNote + '. ' : '') + `за пределами главы «${cursor.heading}». Возможно, вы попали на страницу перед началом следующей главы — попробуйте вернуться (◀ Назад) или переформулировать запрос конкретным термином`;
        }

        const clippedText = this.host.clip(pageText, maxChars);
        bundle.hits.push({
            noteName: cursor.bookName, filePath: cursor.outlinePath, heading: cursor.heading,
            text: clippedText, source: 'pdf',
            pdfName: cursor.pdfLinktext, pdfPage: nextPage, rawCite: cursor.rawCite,
        });
        bundle.source = 'library';
        bundle.navStatus = 'ok';

        // nextPage в пределах главы → beyondChapter=false, восстанавливаем
        // chapter availablePages; вне главы → beyondChapter=true, для навигации
        // берём bookPages.
        const inChapterRange = nextPage >= cursor.chapterFrom && nextPage <= cursor.chapterTo;
        const actualBeyond = !inChapterRange;
        const hasMore = bookPages.some(p => p > nextPage);

        let nextArticleChunkIndex = cursor.articleChunkIndex;
        if (cursor.kind === 'article' && willBeyond && bookPages.length > 0) {
            const posInBook = bookPages.indexOf(nextPage);
            if (posInBook >= 0) {
                nextArticleChunkIndex = Math.floor(posInBook / this.host.ARTICLE_CHUNK_SIZE);
            }
        }

        const newShelf = cursor.shelf.map(s => ({ ...s }));
        if (newShelf[cursor.currentIndex]) {
            newShelf[cursor.currentIndex].currentPage = nextPage;
            newShelf[cursor.currentIndex].visited = true;
        }

        // Снапшот страниц главы переживает переходы beyond→back: при ПЕРВОМ
        // выходе за главу доступные страницы главы фиксируются в
        // originalChapterPages; при возврате (actualBeyond=false при
        // cursor.beyondChapter=true) восстанавливаем набор из снапшота, а не
        // пост-beyond набор, производный от bookPages.
        const originalChapterPages = cursor.originalChapterPages
            ?? (actualBeyond ? cursor.availablePages : undefined);

        const restoredPages = (!actualBeyond && cursor.beyondChapter === true)
            ? (originalChapterPages ?? cursor.availablePages)
            : (actualBeyond ? bookPages : cursor.availablePages);

        bundle.cursor = {
            ...cursor, shelf: newShelf,
            availablePages: restoredPages,
            originalChapterPages,
            currentPage: nextPage,
            beyondChapter: actualBeyond,
            hasMoreInBook: hasMore,
            navNote,
            articleChunkIndex: nextArticleChunkIndex,
            // Перелистывание — ТА ЖЕ сессия: проносим cursorId, чтобы
            // подписчики (chapterMapReady) матчили карту главы по id и после
            // смены страницы (курсор пересоздаётся на каждый step).
            cursorId: cursor.cursorId ?? newCursorId(),
            cursorVersion: LIBRARY_CURSOR_VERSION,
        };

        return bundle;
    }


    async gatherSwitchToShelfIndex(
        cursor: LibraryCursor, targetIndex: number, opts: LibraryDeepOptions = {},
    ): Promise<LibraryBundle> {
        // Body-shelf (из TranslationIndex) — в специализированный handler:
        // его записи уже имеют pdfLinktext+page, ленивый резолв не нужен.
        // UI-вход (switch-to-index из ChatView): свежее состояние запроса
        // (SE-снапшот на старте, без трейса).
        const qs = this.host.newQueryState();
        qs.execution = opts.execution;
        if (cursor.isBodyShelf && cursor.shelf[targetIndex]?.pdfLinktext && cursor.shelf[targetIndex]?.page !== undefined) {
            return this.host.bodyContour.gatherBodySwitchToIndex(cursor, targetIndex, opts, qs);
        }
        const bundle: LibraryBundle = { note: null, hits: [], source: 'none', cursor };
        return this.gatherSwitchBook(targetIndex, { deep: opts }, bundle, cursor, qs);
    }

}

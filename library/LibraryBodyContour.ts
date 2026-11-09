import { assessRetrieval, compareBookShelfEntries, deliveredProximityContext, searchRequirements, isShelfAlternative, qualityRank, selectShelfEntries, shelfProximityContext } from './RetrievalQuality';
import { awaitSearch, mapSearchLimited } from './SearchExecution';
import { mergeSearchIncomplete, removeIncompleteReasons, searchIncompleteDetails } from './SearchIncomplete';
import { translationScopePredicate } from './LibrarySearchScope';
import type { ChapterRange, ChapterEvidence } from './ChapterSearch';
import { inspectSearchEvidence, domainAdjustedConcentration } from './SearchEvidence';
import { buildSearchPlan, planMatchesConcepts } from './LibrarySearchPlanner';
import { matchBookTags, getEffectiveDomainTags, resolveThematicBoostConfig, computeThematicBoostByKind } from './LibraryThematicTags';
// ============================================================================
//  LibraryBodyContour.ts — [Э3.3 / модуль 12 карты §5.1] Body-контур:
//  полный обход тела PDF (BM25 кеш-движок / линейный findRareTerms),
//  outline-note-фолбэк, сборка body-полки и body-курсора.
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   in : ось `domainPriorityMode` ON (буст ×1.25) либо терминальная ветка
//        OFF-семантики; ось `bodySearchCacheEnabled` выбирает ДВИЖОК
//        (BM25-кеш vs линейный кап 50 файлов — C-7/B-4); ось 2
//        `forceBodySearch` (совместно с ExtendedPass); вход
//        gatherBodySwitchToIndex (ChatView body-index-switch).
//   out: body-полка ShelfEntry[] в единой шкале [Э2]; курсор isBodyShelf.
//   рёбра: ExtendedPass → tryBodyFallback («попытайся body, верни бандл или
//        null» — узкий контракт межконтурного ребра по плану Э3);
//        CursorNavigator → gatherBodySwitchToIndex; DeepSearch ← слияние
//        body-попаданий в главную полку; ChapterSummary ← appendOutline….
// ============================================================================
//
//  КАРТА МОДУЛЯ [Q8 DOCBLOCK MAP 2026-09-21] — 9 методов, 3 кластера
//  (ответ на вопрос «почему эти методы в одном файле»):
//
//  Кластер A · outline-note fallback (UX-7) — контекст из outline-заметки,
//    когда у PDF нет .translations.md. К body-поиску отношения НЕ имеет
//    (это альтернатива переводу, не поиск) — кандидат на вынос в отдельный
//    модуль при следующей волне рефакторинга.
//      A1 useOutlineNoteAsFallback  — полный bundle из заметки (главный вход)
//      A2 appendOutlineNoteFallback — добавить hit в чужой bundle (режим
//                                     сравнения нескольких глав)
//
//  Кластер B · body-контур (ядро модуля):
//      B1 tryBodyFallback           — оркестратор: гейты (пустые концепты,
//                                     forceLibraryMode) → политика minConcepts
//                                     → выбор движка (BM25-кеш searchInFiles /
//                                     линейный findRareTerms) → domain-буст
//                                     → делегирует сборку B2
//      B2 gatherDeepFromBodyMatches — сборка bundle+cursor, 3 подшага:
//                                     B3 (полка) → B4 (страница) → B5 (курсор)
//      B3 bodyBuildShelf            — подшаг 1: пары «мэтч×outline» → полка
//                                     глав (species-штраф, kind-прогрев,
//                                     дедуп по главам, единая шкала)
//      B4 bodyFetchPage             — подшаг 2: текст top-страницы; 4 ветки
//                                     отказа → pushBodyFallbackHit
//      B5 bodyBuildCursor           — подшаг 3: курсор isBodyShelf
//      B6 emergencyIdfRerank        — IDF-переоценка линейного движка; ТОЛЬКО
//                                     когда кеш включён, но отказал (из B1)
//      B7 acquireBodyMatches        — [ВОЛНА 10 / DOMAIN-R2] тело B1
//                                     (minConcepts + выбор движка + emergency-IDF
//                                     + domainBoost), общее для B1 и B8
//      B8 searchDomainShelfEntries  — [ВОЛНА 10 / DOMAIN-R2] доменная полка
//                                     для фонового раунда 2 (полка без курсора)
//
//  Кластер C · UI-вход переключения:
//      C1 gatherBodySwitchToIndex   — выбор entry в dropdown body-полки:
//                                     fetch страницы по pdfLinktext+page,
//                                     2 ветки отказа → pushBodyFallbackHit
//      C2 gatherBodyChapterSwitch   — [ВОЛНА 11 / SHELF-CTX-BODY] выбор
//                                     body-качественной entry в НЕ-body
//                                     курсоре (deep-полка + раунд 2):
//                                     контекст ГЛАВЫ по собственным данным
//                                     записи (transFilePath + pageFrom/To),
//                                     без повторного вывода из outline
//
//  Сцепка кластеров: A входит в контур как «нет перевода → заметка»;
//  B — основной путь (кнопка ForceDeepSearch зовёт именно B1); C —
//  продолжение B после первой выдачи (навигация по готовой полке).
//
//  ТЯЖЁЛАЯ МЕХАНИКА ДЕЛЕГИРОВАНА (в этом модуле её НЕТ — только вызовы):
//    кешевый движок BM25 …… BodySearchCache.searchInFiles
//    линейный движок ………… BodySearch.findRareTerms (TranslationIndex)
//    текст страницы ………… pdfHelper.getTranslationForPage / getAvailablePages
//    границы главы ………… chapterMap.resolveOutlineChapterForPdfPage
//                              (pure в LibraryOutlineIndex)
//    дедуп полки по главам … TextUtils.dedupeBodyShelfByChapter
//    единая шкала [0..100] … LibraryShelfFinalizer.finalizeShelfScores
//    species-штраф ………… LibraryScoring.computeSpeciesMismatchPenalty
//    fallback-hit в bundle … shelfAssembly.pushBodyFallbackHit
//    состав домена ………… extendedPass.collectDomainPdfBasenames
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { cleanHeadingForScoring, stripPdfWikilinks, normalizePdfPath, dedupeBodyShelfByChapter, buildMatchContextExcerpt, foldYo, phraseIntersectPages, passesBodyConceptFilter } from '../TextUtils';
import { TranslationIndex, LINEAR_L1_MAX_FILES_DEFAULT } from './BodySearch';
import { isMainConcept } from '../concepts/ConceptBuilder';
import type { Concept } from '../concepts/ConceptBuilder';
import type { BodyMatch } from './BodySearch';
import type { BodySearchCache } from './BodySearchCache';
import type { LibraryBundle, LibraryCursor, ShelfEntry, LibraryDeepOptions, LibraryGatherOptions, OutlineMatch } from './LibraryRetrieverTypes';
import { LIBRARY_CURSOR_VERSION, newCursorId } from './LibraryRetrieverTypes';
import { bodyMatchHeading, extractSectionFromOutline, type ConcentrationOutlineMatch } from './LibraryOutlineIndex';
// [Ф2b / Р3-1] Концентрационный скоринг: G-агрегат главы (pure).
import { chapterAggregateG } from './LibraryBodySearchScoring';
import { idfFile, computeMatchedTerms, clip, makeCiteWithAlias, headingForExtraction, noteName, computeSpeciesMismatchPenalty,
    resolvePriorityTagNames, hasPriorityTag, hasPriorityMarkerInHeading, computePriorityTagBoost } from './LibraryScoring';
import { finalizeShelfScores } from './LibraryShelfFinalizer';
import type { QueryState, DeferredPassCtx } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

/**
 * [TASK 16 / F4 — AUDIT H-2] Порог «файл-статья» для псевдо-глав Ф2b:
 * файл без outline-резолва сворачивается в одну запись полки только при
 * размере ≤ 60 страниц (7 статей корпуса — 16–33 стр.; книги без outline
 * — Ocular 442 / Hematopathology 517 — остаются постраничными).
 */
export const PSEUDO_CHAPTER_MAX_PAGES = 60;

export class LibraryBodyContour {
    constructor(public readonly host: LibraryRetriever) {}

    // ── Кластер A: outline-note fallback (UX-7) — карта модуля в шапке ──────

    /**
     * [AUDIT UX-7] Fallback: использовать содержимое outline-заметки как контекст
     * для LLM, когда для PDF нет .translations.md файла.
     *
     * Вместо того чтобы молча пропустить entry (skipToNext), читаем outline-заметку
     * целиком и отдаём её как hit text. LLM получает хотя бы какой-то контекст
     * (часто outline-заметки содержат резюме главы, теги, описание).
     *
     * @returns LibraryBundle с hit из outline-заметки, или пустой bundle если
     *          заметку не удалось прочитать.
     */
    public async useOutlineNoteAsFallback(
        target: ShelfEntry,
        link: { linktext: string; page: number; raw: string } | null,
        opts: LibraryGatherOptions | LibraryDeepOptions,
        bundle: LibraryBundle,
        shelf: ShelfEntry[],
        prevCursor: LibraryCursor,
        targetIndex: number,
    ): Promise<LibraryBundle> {
        opts.execution?.check();
        const debug = DebugLogger.lib;
        const pageMaxChars = (opts as LibraryGatherOptions).deep?.pageMaxChars
            ?? (opts as LibraryDeepOptions).pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;

        let noteText: string | null = null;
        let notePath = target.outlinePath;

        try {
            const file = this.host.app.vault.getAbstractFileByPath(target.outlinePath);
            if (file instanceof TFile) {
                const content = await awaitSearch(opts.execution, () => this.host.app.vault.cachedRead(file));
                // This fallback promises the note itself. A selected outline
                // heading often contains only a PDF link, while the useful
                // summary is elsewhere in the same Markdown file.
                noteText = content;
            }
        } catch (e) {
            opts.execution?.check();
            debug?.warn?.('useOutlineNoteAsFallback: failed to read outline', { error: e, path: notePath });
        }

        if (!noteText || !noteText.trim()) {
            // Заметку не удалось прочитать — возвращаем empty bundle, но НЕ skipToNext.
            // Пользователь явно выбрал эту entry; пусть видит пустой результат.
            debug?.warn?.('useOutlineNoteAsFallback: note text empty', { path: notePath });
            bundle.source = 'none';
            bundle.hits = [];
            bundle.cursor = { ...prevCursor, shelf };
            return bundle;
        }

        const clippedText = this.host.clip(noteText, pageMaxChars);
        const rawCite = `[[${notePath}]]`;

        bundle.hits.push({
            noteName: target.bookName,
            filePath: notePath,
            heading: target.heading,
            text: clippedText,
            source: 'section',
            outlineNoteFallback: true,
            rawCite,
        });
        bundle.source = 'library';
        // [AUDIT] Это всё ещё 'library' path — просто без PDF-перевода.
        // UI определяется hasTranslation = false на shelf entry, не searchPath.
        if (!bundle.searchPath) bundle.searchPath = 'library';

        // Mark target as visited + no-translation
        target.visited = true;
        target.hasTranslation = false;
        target.currentPage = link?.page ?? 0;

        const oldCurrent = shelf[prevCursor.currentIndex];
        if (oldCurrent) oldCurrent.visited = true;

        bundle.cursor = {
            ...prevCursor,
            shelf,
            currentIndex: targetIndex,
            outlinePath: notePath,
            pdfLinktext: link?.linktext ?? '',
            pdfPath: link?.linktext ?? notePath,
            chapterFrom: link?.page ?? 0,
            chapterTo: link?.page ?? 0,
            availablePages: link?.page ? [link.page] : [0],
            currentPage: link?.page ?? 0,
            rawCite,
            heading: target.heading,
            bookName: target.bookName,
            searchPath: 'library',
            // [TAIL-LR-2 FIX] Сбросить navigation-affecting fields из prevCursor.
            // Раньше isBodyShelf:true / isObsidianSearch:true / beyondChapter:true
            // / kind:'article' утекали → gatherContinue маршрут'ил в неправильный
            // handler (stepInBodyShelf вместо stepInBook, или early-return для
            // obsidian-search). Теперь — fresh navigation state для новой главы.
            isBodyShelf: false,
            isObsidianSearch: false,
            beyondChapter: false,
            hasMoreInBook: false,  // нет transFile → нет more pages
            navNote: undefined,
            kind: 'book',
            articleChunkIndex: 0,
            cursorId: newCursorId(), cursorVersion: LIBRARY_CURSOR_VERSION,
        };

        debug?.info?.('useOutlineNoteAsFallback: complete', {
            book: target.bookName,
            heading: target.heading,
            textChars: clippedText.length,
        });

        return bundle;
    }


    /**
     * [AUDIT UX-7] Helper для gatherMultipleShelfChapters: добавить fallback-hit
     * из outline-заметки в bundle, когда PDF/transFile недоступен.
     *
     * В отличие от useOutlineNoteAsFallback (который возвращает полный bundle),
     * этот метод только добавляет hit в существующий bundle — для режима сравнения
     * нескольких глав, где каждый hit добавляется отдельно.
     */
    public async appendOutlineNoteFallback(
        bundle: LibraryBundle,
        entry: ShelfEntry,
        link: { linktext: string; page: number; raw: string } | null,
        maxChars: number,
    ): Promise<void> {
        const debug = DebugLogger.lib;
        try {
            const file = this.host.app.vault.getAbstractFileByPath(entry.outlinePath);
            if (!(file instanceof TFile)) {
                debug?.warn?.('appendOutlineNoteFallback: outline file not found', { path: entry.outlinePath });
                return;
            }
            const content = await this.host.app.vault.cachedRead(file);
            const noteText = content;
            if (!noteText || !noteText.trim()) return;

            const clippedText = this.host.clip(noteText, maxChars);
            const rawCite = `[[${entry.outlinePath}]]`;
            bundle.hits.push({
                noteName: entry.bookName,
                filePath: entry.outlinePath,
                heading: entry.heading,
                text: clippedText,
                source: 'section',
                outlineNoteFallback: true,
                rawCite,
            });
            bundle.source = 'library';
            if (!bundle.searchPath) bundle.searchPath = 'library';
        } catch (e) {
            debug?.warn?.('appendOutlineNoteFallback: failed', { error: e, path: entry.outlinePath });
        }
    }


    // ── Кластер B: body-контур (ядро модуля) — карта в шапке ────────────────

    /**
     * [AUDIT P2-7] Единый helper для body fallback.
     *
     * Заменяет 8 точек дублирующегося кода:
     *   const bodyMatches = await this.host.translationIndex.findRareTerms(concepts, {...});
     *   if (bodyMatches.length > 0) {
     *       return await this.gatherDeepFromBodyMatches(bodyMatches, opts, bundle);
     *   }
     *
     * Возвращает null, если body fallback ничего не нашёл — caller продолжает
     * свой обычный path (section fallback / Obsidian search / etc).
     *
     * Также устанавливает bundle.searchPath = 'body' при успехе.
     *
     * @param concepts    Концепты из ConceptBuilder
     * @param opts        Опции gather
     * @param bundle      Текущий bundle (мутируется — добавляется searchPath)
     * @param scoreTokens Токены для computeMatchedTerms (для подсветки в shelf)
     */
    public async tryBodyFallback(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[] = [],
        qs: QueryState, // [Э3.1] состояние запроса
        domainScope?: { scopeFiles?: string[]; domainBoost?: boolean },
    ): Promise<LibraryBundle | null> {
        qs.execution?.check();
        if (concepts.length === 0) return null;
        if (opts.forceLibraryMode === true) {
            DebugLogger.lib?.info?.('tryBodyFallback: skipped (forceLibraryMode)');
            return null;
        }
        const before = { ...bundle, hits: [...bundle.hits] };
        qs.deferredBodySearch = undefined;
        qs.deferredBodyIndexedPaths = undefined;
        qs.bodyLinearDeferred = false;
        let bodyMatches = await awaitSearch(qs.execution, () => this.acquireBodyMatches(concepts, opts, qs, domainScope, true));
        if (opts.bookSearch) {
            const paths = new Set(opts.bookTranslationPaths ?? []);
            if (!opts.bookPdfPath || !paths.size) return null;
            if (bodyMatches.some(m => !paths.has(m.transFilePath))) {
                qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete,
                    { reason: 'book-unavailable', total: 1, remaining: 1 });
            }
            // Both the translation and PDF were verified before the search.
            // Normalize the PDF identity instead of trusting parsed cache text.
            bodyMatches = bodyMatches.filter(m => paths.has(m.transFilePath))
                .map(m => ({ ...m, pdfPath: opts.bookPdfPath! }));
        }
        if (bodyMatches.length === 0) return null;

        // An ordinary progressive search resolves up to 10 source files first.
        // Force Deep ranks the full indexed result set before choosing an answer.
        const firstFiles = new Set(qs.bodyLinearDeferred && opts.forceBodySearch !== true
            ? [...new Set(bodyMatches.map(m => m.transFilePath))].slice(0, 10) : []);
        const firstMatches = firstFiles.size ? bodyMatches.filter(m => firstFiles.has(m.transFilePath)) : bodyMatches;
        const remainingMatches = firstFiles.size ? bodyMatches.filter(m => !firstFiles.has(m.transFilePath)) : [];

        // [W-5 / B-9 / Э1.7] Единое условие для бандла и курсора (пустой
        // scopeFiles = фактический полный обход → честная метка 'body').
        bundle.searchPath = domainScope?.scopeFiles && domainScope.scopeFiles.length > 0 ? 'domain' : 'body';
        // [W-5 / B-9 / Э1.7 — 2026-09-19] Метка режима летит и в КУРСОР
        // (раньше — только в бандл пост-фактум: cursor.searchPath молча был
        // 'body' даже в domain-режиме; юнит-инвариант: в domain-режиме
        // cursor.searchPath === 'domain').
        const cursorSearchPath = domainScope?.scopeFiles && domainScope.scopeFiles.length > 0
            ? 'domain' as const : 'body' as const;
        const result = await awaitSearch(qs.execution, () => this.gatherDeepFromBodyMatches(
            firstMatches, opts, bundle, scoreTokens, concepts, qs, cursorSearchPath));
        if (!qs.bodyLinearDeferred) return result;
        qs.bodyLinearDeferred = false;
        const requirements = searchRequirements(concepts, qs);
        const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
        // An actual source-backed subject match can be delivered as a partial
        // answer while missing qualifiers are searched in the background.
        // Snippets alone, conflicts, and unrelated pages never qualify.
        const usable = result.hits.some(hit => {
            const quality = assessRetrieval('', hit.text, requirements, query,
                deliveredProximityContext(hit, result.hits));
            return quality.status === 'direct' || isShelfAlternative(quality, requirements);
        });
        if (!result.cursor || !usable) {
            const all = await awaitSearch(qs.execution, () => this.acquireBodyMatches(concepts, opts, qs, domainScope));
            return all.length ? await awaitSearch(qs.execution, () => this.gatherDeepFromBodyMatches(
                all, opts, before, scoreTokens, concepts, qs, cursorSearchPath)) : result;
        }
        const plannedPaths = [...new Set<string>(this.host.translationIndex.getAllTransPathsSync())]
            .filter(translationScopePredicate(domainScope?.scopeFiles));
        // An earlier warning may refer to a different source scope even when
        // both scopes happen to have the same number of files.
        const earlierReasons = new Set([...searchIncompleteDetails(qs.searchIncomplete),
            ...searchIncompleteDetails(result.searchIncomplete)].map(detail => detail.reason));
        const earlierLinear = searchIncompleteDetails(mergeSearchIncomplete(qs.searchIncomplete, result.searchIncomplete))
            .filter(detail => detail.reason === 'linear-files');
        if (plannedPaths.length && qs.se.bodyLinearFallbackEnabled !== false) {
            qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete,
                { reason: 'linear-files', total: plannedPaths.length, remaining: plannedPaths.length });
            result.searchIncomplete = mergeSearchIncomplete(result.searchIncomplete, qs.searchIncomplete);
        }
        const self = this;
        qs.deferredBodySearch = async function* () {
            // Keep earlier incompleteness visible while the continuation runs,
            // but measure the new waves independently so successful coverage
            // can eventually clear the original linear-budget warning.
            const originalIncomplete = qs.searchIncomplete;
            const bgQs: QueryState = { ...qs, trace: null, deferredBodySearch: undefined,
                bodyLinearDeferred: false, searchIncomplete: undefined };
            const remainingFiles = [...new Set(remainingMatches.map(m => m.transFilePath))];
            for (let offset = 0; offset < remainingFiles.length; offset += 10) {
                qs.execution?.check();
                const files = new Set(remainingFiles.slice(offset, offset + 10));
                const maxHits = opts.maxHits ?? self.host.DEFAULT_MAX_HITS;
                const remaining = await awaitSearch(qs.execution, () => self.bodyBuildShelf(remainingMatches.filter(m => files.has(m.transFilePath)), scoreTokens, concepts, {
                    execution: qs.execution, reverseLookupLimit: maxHits * 5, queryState: bgQs,
                    kindWarmup: qs.se.kindAwareCollection === true,
                    concentrationMode: qs.se.deepSearchConcentrationMode === true,
                    maxHits, forceBook: opts.forceBook, requirements, qualityQuery: query,
                }));
                yield remaining.shelf;
            }
            // Indexed files not needed for the first answer precede linear work.
            // They remain accessible even when the automatic budget pauses.
            const indexedPaths = qs.deferredBodyIndexedPaths ?? [];
            for (let offset = 0; offset < indexedPaths.length; offset += 5) {
                qs.execution?.check();
                const scope = { ...domainScope, scopeFiles: indexedPaths.slice(offset, offset + 5) };
                const matches = await awaitSearch(qs.execution, () => self.acquireBodyMatches(concepts, opts, bgQs, scope, false, false, true));
                if (!matches.length) { yield []; continue; }
                const maxHits = opts.maxHits ?? self.host.DEFAULT_MAX_HITS;
                const built = await awaitSearch(qs.execution, () => self.bodyBuildShelf(matches, scoreTokens, concepts, {
                    execution: qs.execution, reverseLookupLimit: maxHits * 5, queryState: bgQs,
                    kindWarmup: qs.se.kindAwareCollection === true,
                    concentrationMode: qs.se.deepSearchConcentrationMode === true,
                    maxHits, forceBook: opts.forceBook, requirements, qualityQuery: query,
                }));
                yield built.shelf;
            }
            const paths = qs.se.bodyLinearFallbackEnabled !== false || opts.forceBodySearch === true
                ? plannedPaths.slice() : [];
            const priority = new Set(bodyMatches.map(m => m.transFilePath));
            paths.sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
            // A small wave is a scheduling boundary even when it finds nothing.
            // The consumer can pause here without discarding the remaining queue.
            const waves = Array.from({ length: Math.ceil(paths.length / 5) }, (_, i) => paths.slice(i * 5, i * 5 + 5));
            for (const [waveIndex, wave] of waves.entries()) {
                qs.execution?.check();
                const scope = wave ? { ...domainScope, scopeFiles: wave } : domainScope;
                const all = await awaitSearch(qs.execution, () => self.acquireBodyMatches(concepts, opts, bgQs, scope, false, true));
                if (bgQs.searchIncomplete) result.searchIncomplete = mergeSearchIncomplete(result.searchIncomplete, bgQs.searchIncomplete);
                for (const status of [qs.searchIncomplete, result.searchIncomplete]) {
                    const linear = status?.reason === 'linear-files' ? status : status?.additional?.find(x => x.reason === 'linear-files');
                    if (!earlierReasons.has('linear-files') && linear?.total === paths.length)
                        linear.remaining = Math.max(0, paths.length - (waveIndex + 1) * 5);
                }
                if (!all.length) { yield []; continue; }
                const maxHits = opts.maxHits ?? self.host.DEFAULT_MAX_HITS;
                const built = await awaitSearch(qs.execution, () => self.bodyBuildShelf(all, scoreTokens, concepts, {
                    execution: qs.execution, reverseLookupLimit: maxHits * 5,
                    queryState: bgQs,
                    kindWarmup: qs.se.kindAwareCollection === true,
                    concentrationMode: qs.se.deepSearchConcentrationMode === true,
                    maxHits, forceBook: opts.forceBook, requirements, qualityQuery: query,
                }));
                yield built.shelf;
            }
            if (paths.length && !bgQs.searchIncomplete && qs.se.bodyLinearFallbackEnabled !== false && originalIncomplete) {
                // Clear only the warning created by this continuation. A
                // previous warning has no file identity and cannot safely be
                // attributed to this scan by comparing counts alone.
                qs.searchIncomplete = mergeSearchIncomplete(removeIncompleteReasons(qs.searchIncomplete, ['linear-files']), ...earlierLinear);
                result.searchIncomplete = mergeSearchIncomplete(removeIncompleteReasons(result.searchIncomplete, ['linear-files']), ...earlierLinear);
            }
        };
        return result;
    }

    /**
     * [ВОЛНА 10 / DOMAIN-R2] Получение body-мэтчей — извлечено из
     * tryBodyFallback ДОСЛОВНО (политика minConcepts + выбор движка BM25-кеш/
     * линейный + emergency-IDF + domainBoost): теперь тот же конвейер
     * обслуживает и tryBodyFallback (полный body/domain-фолбэк с курсором),
     * и searchDomainShelfEntries (фоновый раунд 2 — форс-домен по
     * оригинальным концептам, полка без курсора). bundle не нужен ни одному
     * шагу — метод чист от бандла (searchPath-метки остаются в tryBodyFallback).
     */
    private async acquireBodyMatches(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        qs: QueryState, // [Э3.1] состояние запроса
        domainScope?: { scopeFiles?: string[]; domainBoost?: boolean },
        allowDeferredSupplement = false,
        exhaustiveSupplement = false,
        indexedOnly = false,
    ): Promise<BodyMatch[]> {
        qs.execution?.check();
        const maxHits = opts.maxHits ?? this.host.DEFAULT_MAX_HITS;
        // [DS-2 FIX] Raise minConcepts for multi-concept queries (≥3 concepts).
        // For 4-concept "алопеция, папулы, зуд, собака": minConcepts=2 → pages
        // with only 1/4 match are discarded. Pages with 2/4, 3/4, 4/4 pass.
        // For 1-2 concept queries: minConcepts=1 (unchanged behavior).
        //
        // [FIX body-search] Adopted Mentions plugin approach: AND-filtering by
        // main concepts. Instead of just counting total matches, require that
        // ALL main concepts (isMain=true) are present on the page. Additional
        // concepts (species, subsubject) contribute to score but don't filter.
        // This prevents files with only "собака" matching from dominating.
        const mainConcepts = concepts.filter(isMainConcept);
        const additionalConcepts = concepts.filter(c => !isMainConcept(c));
        // A narrowed fallback needs its own plan; semantic identity survives clones.
        const originalPlan = qs.plan;
        const plan = originalPlan && planMatchesConcepts(originalPlan, concepts)
            ? originalPlan
            : buildSearchPlan(concepts, this.host.plugin.bodySearchCache?.getDfCorpus() ?? null);
        const planAligned = planMatchesConcepts(plan, concepts);
        const planHardIdx = planAligned ? plan!.R_hard.map(p => p.idx) : undefined;
        const planDriverIdx = planAligned && plan!.driver ? plan!.driver.idx : undefined;
        // [P0-b] |R_hard| = 0 (soft-запрос «терапия…») — допуск не жёстче
        // прежнего (≥1 концепта на файл/страницу): мягкие слова не фильтр, а
        // скоринг (§10.5); полнота не пустеет.
        const minConcepts = planHardIdx
            ? Math.max(1, plan!.minConcepts)
            : (mainConcepts.length > 0
                ? mainConcepts.length  // ALL main concepts must match
                : (concepts.length >= 3
                    ? Math.max(1, Math.ceil(concepts.length * 0.5))
                    : 1));
        const bodySearchOpts: any = {
            execution: qs.execution,
            linearScanMemo: qs.bodyLinearScanMemo ??= new Map(),
            driverPagesMemo: qs.bodyDriverPagesMemo ??= new Map(),
            onIncomplete: (detail: NonNullable<LibraryBundle['searchIncomplete']>) => {
                qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, detail);
            },
            maxResults: maxHits * 5,
            // Also bound phase 2 on a warm file-terms cache. Without this,
            // the 60-file L1 warm-up limit did not prevent scanning every
            // already cached file for a common term.
            maxFilesToScan: LINEAR_L1_MAX_FILES_DEFAULT,
            minConcepts,
            // [P0-b / §10.3 стадии 4–5] full-AND v2 + драйверные кандидаты.
            hardConceptIdx: planHardIdx,
            driverConceptIdx: planDriverIdx,
            // [S2-E / Р5-3 — Спринт 2] Политика REFERENCES: 'exclude' (default)
            // — гейт P0-b; 'badge' — до-P0-b поведение (бейдж без штрафа).
            // Оба движка (кеш searchInFiles + линейный findRareTerms) читают
            // поле из этих opts.
            referencesPolicy: qs.se.bodyReferencesPolicy === 'badge' ? 'badge' : 'exclude',
        };
        if (exhaustiveSupplement) {
            // An explicit background wave covers its entire scoped batch.
            bodySearchOpts.fullScan = true;
            bodySearchOpts.maxFilesToScan = Number.MAX_SAFE_INTEGER;
        }
        if (planHardIdx && planHardIdx.length > 1) {
            const ranges = new Map<string, ChapterRange[]>();
            bodySearchOpts.matchScope = 'chapter';
            bodySearchOpts.resolveChapter = async (pdfPath: string, page: number): Promise<ChapterRange | null> => {
                const known = ranges.get(pdfPath)?.find(r => r.from <= page && page <= r.to);
                if (known) return known;
                const outline = await awaitSearch(qs.execution, () => this.host.chapterMap.resolveConcentrationChapterForPdfPage(
                    opts.bookSearch ? opts.bookPdfPath ?? pdfPath : pdfPath, page,
                    opts.bookSearch && !/\.translations\.md$/i.test(opts.forceBook ?? '') ? opts.forceBook : undefined));
                if (opts.forceBook && outline?.outlinePath !== opts.forceBook) return null;
                if (!outline || outline.evidenceTo == null) return null;
                const range = { from: outline.chapterFrom, to: outline.evidenceTo, title: outline.chapterTitle, verified: true };
                if (!Number.isInteger(range.from) || !Number.isInteger(range.to)
                    || range.from! < 1 || range.from! > page || range.to! < page) return null;
                const confirmed = range as ChapterRange;
                ranges.set(pdfPath, [...(ranges.get(pdfPath) ?? []), confirmed]);
                return confirmed;
            };
        }
        // [Ф2b / Р3-1] Концентрационный режим: CD-скоринг в searchInFiles +
        // пер-файловый отбор вместо глобального среза. maxResults здесь —
        // НЕ глобальный срез кеш-мэтчей (при concentrationMode searchInFiles
        // его не применяет), а кап P2-12 partial-merge (кеш+линейные) и
        // лимит линейного движка при полном фолбэке: поднят, чтобы частичный
        // стем-фолбэк не срезал расширенную (пер-файловую) партию кеша до 30.
        const concentrationMode = opts.bookSearch === true || qs.se.deepSearchConcentrationMode === true;
        if (concentrationMode) {
            bodySearchOpts.maxResults = 600; // ~20 файлов × 30 страниц/файл
            bodySearchOpts.concentrationMode = true;
        }
        if (domainScope?.scopeFiles && domainScope.scopeFiles.length > 0) {
            bodySearchOpts.scopeFiles = domainScope.scopeFiles;
        }
        if (opts.bookSearch) {
            bodySearchOpts.exactScopeFiles = opts.bookTranslationPaths ?? [];
            bodySearchOpts.bookSearch = true;
            bodySearchOpts.fullScan = true;
            bodySearchOpts.maxFilesToScan = Number.MAX_SAFE_INTEGER;
        }

        // For linear text verification a multiword, unindexed species/breed
        // can safely anchor the chapter even though its document frequency is
        // unknown. Keep the indexed engine's original driver: an absent posting
        // there is not evidence that the phrase is absent from the text.
        const specificUnindexedSpecies = plan?.R_hard.find(p => p.unindexed
            && p.concept.class === 'species'
            && (p.concept.source.match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length >= 3).length >= 2);
        const linearSearchOpts = specificUnindexedSpecies && planHardIdx && planHardIdx.length > 1
            ? { ...bodySearchOpts, driverConceptIdx: specificUnindexedSpecies.idx }
            : bodySearchOpts;

        // [C-1+C-2 FIX] Использовать BodySearchCache если включён и доступен.
        // Раньше: всегда вызывался translationIndex.findRareTerms — persistent cache
        // был dead code, UI toggle bodySearchCacheEnabled был no-op.
        // Теперь: если bodySearchCacheEnabled=true и plugin.bodySearchCache существует —
        // используем searchInFiles (ускорение 5-10с → 0.1-0.3с).
        // Fallback на findRareTerms при: cache disabled, cache miss, error.
        // Force Deep selects the body-search route, not a cache bypass. A warm
        // index can search the full scope before considering a linear fallback.
        const useCache = this.host.plugin.settings?.bodySearchCacheEnabled !== false;
        const bodySearchCache = (this.host.plugin as any).bodySearchCache;
        let bodyMatches: BodyMatch[] = [];
        if (indexedOnly) {
            const paths = domainScope?.scopeFiles ?? [];
            if (useCache && bodySearchCache && typeof bodySearchCache.searchBatch === 'function' && paths.length)
                bodyMatches = (await awaitSearch(qs.execution, () => bodySearchCache.searchBatch(paths, concepts, bodySearchOpts))).matches;
        } else if (exhaustiveSupplement && (qs.se.bodyLinearFallbackEnabled !== false || opts.forceBodySearch === true)) {
            // Initial retrieval already queried the persistent cache over this
            // scope. A continuation only needs its independent linear supplement.
            bodyMatches = await awaitSearch(qs.execution, () => this.host.translationIndex.findRareTerms(concepts, linearSearchOpts));
            if (useCache && bodySearchCache) await awaitSearch(qs.execution, () => this.emergencyIdfRerank(bodyMatches, concepts, bodySearchCache, qs));
        } else if (useCache && bodySearchCache && typeof bodySearchCache.searchBatch === 'function') {
            try {
                // searchInFiles принимает transPaths первым аргументом.
                // scopeFiles (domain-scoped) или все translation paths.
                let transPaths = domainScope?.scopeFiles && domainScope.scopeFiles.length > 0
                    ? domainScope.scopeFiles
                    : this.host.translationIndex.getAllTransPathsSync?.() ?? [];
                // [P0-b / §10.3 стадия 3 / шаг 3 §8] FILE PRE-AND: файл-кандидат
                // обязан содержать ВСЕ концепты R_hard на term-уровне (∩ файлов
                // по постинг-листам termPages — в памяти, ДО всякого I/O; модель
                // R3: 48 → 7 файлов). Soft-концепт с пустым files НЕ блокирует
                // (§10.7: «soft с пустым files — не блокирует» — проверяется в
                // скоринге). Пересечение пусто → честная пустота (rescue-раунд
                // вызывателя); телеметрия — файлов отброшено (шаг 10).
                if (planAligned && planHardIdx && planHardIdx.length > 0
                    && typeof bodySearchCache.filesWithTerm === 'function'
                    && typeof bodySearchCache.hasIndexedFile === 'function') {
                    try {
                        const before = transPaths.length;
                        let preAnd: string[] | null = null;
                        // An absent entry is unknown, not a negative posting.
                        // searchBatch can rebuild these paths before examining text.
                        const unknownPaths = transPaths.filter((path: string) => !bodySearchCache.hasIndexedFile(path));
                        // [§10.6] unindexed-концепт невидим termPages — его файлы
                        // НЕ ограничивают пересечение (верифицируется текстом
                        // стадий 4–5); иначе опечатка обнуляла бы F ложно.
                        for (const p of plan!.R_hard) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            if (p.unindexed || !planHardIdx.includes(p.idx)) continue;
                            const c = p.concept;
                            if (c.terms.some(t => t.trim().length === 2 && (c.abbreviations ?? [])
                                .some(a => foldYo(a.toLowerCase()) === foldYo(t.trim().toLowerCase())))) continue;
                            let filesOfConcept: Set<string> | null = null;
                            for (const term of c.terms) {
                                qs.execution?.check();
                                if (qs.execution?.needsYield()) await qs.execution.yield();

                                const tl = term.toLowerCase();
                                if (tl.length < 3) continue;
                                for (const f of bodySearchCache.filesWithTerm(tl) as string[]) {
                                    qs.execution?.check();
                                    if (qs.execution?.needsYield()) await qs.execution.yield();

                                    if (filesOfConcept === null) filesOfConcept = new Set();
                                    filesOfConcept.add(f);
                                }
                            }
                            if (filesOfConcept === null) { preAnd = []; break; } // files(c) = ∅ — F = ∅
                            preAnd = preAnd === null
                                ? [...filesOfConcept]
                                : preAnd.filter(f => filesOfConcept!.has(f));
                        }
                        if (preAnd !== null) {
                            const allowed = new Set(transPaths);
                            preAnd = [...new Set([...preAnd.filter(f => allowed.has(f)), ...unknownPaths])];
                            DebugLogger.lib?.info?.('[P0-b] file pre-AND (R_hard)', {
                                filesBefore: before,
                                filesAfter: preAnd.length,
                                hardConcepts: planHardIdx.length,
                            });
                            qs.trace?.funnel?.({ filesDroppedByPreAnd: before - preAnd.length });
                            transPaths = preAnd;
                        }
                    } catch { qs.execution?.check(); /* pre-AND не имеет права ломать body-поиск */ }
                }
                if (transPaths.length > 0) {
                    const deferredAllowed = opts.deferredExtendedPass !== undefined
                        ? opts.deferredExtendedPass === true : qs.se.deferredExtendedPass !== false;
                    const stageIndexed = allowDeferredSupplement && deferredAllowed && opts.deepMode === true
                        && opts.forceBodySearch !== true && opts.rescueRound !== true && !opts.forceBook && !!qs.execution
                        && qs.se.bodyLinearFallbackEnabled !== false && transPaths.length > 10;
                    let scannedPaths = transPaths;
                    let batch: any;
                    if (stageIndexed) {
                        // Ordinary progressive search may return an early match.
                        // Explicit Force Deep must rank the complete indexed set
                        // before choosing the text that enters the first answer.
                        for (let offset = 0; offset < transPaths.length; offset += 10) {
                            scannedPaths = transPaths.slice(offset, offset + 10);
                            batch = await awaitSearch(qs.execution, () => bodySearchCache.searchBatch(scannedPaths, concepts, bodySearchOpts));
                            if (batch.matches.length) {
                                qs.deferredBodyIndexedPaths = transPaths.slice(offset + scannedPaths.length);
                                break;
                            }
                        }
                    } else batch = await awaitSearch(qs.execution, () => bodySearchCache.searchBatch(transPaths, concepts, bodySearchOpts));
                    bodyMatches = batch.matches;
                    const requirements = allowDeferredSupplement && deferredAllowed && opts.deepMode === true
                        && opts.rescueRound !== true && !opts.forceBook && qs.execution
                        ? searchRequirements(concepts, qs) : [];
                    const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
                    const hasUsableEvidence = (matches: BodyMatch[]) => qs.se.bodyLinearFallbackEnabled !== false && requirements.length > 0 && matches.some(m => {
                        const chapter = m.chapterEvidence;
                        const context = chapter?.verified === true
                            ? { chapter, pages: chapter.pages.map(p => ({ page: p.page, text: p.snippet })) }
                            : undefined;
                        const quality = assessRetrieval('', m.snippet, requirements, query, context);
                        return quality.status === 'direct' || isShelfAlternative(quality, requirements);
                    });
                    let canDefer = hasUsableEvidence(bodyMatches);
                    if (stageIndexed && qs.deferredBodyIndexedPaths?.length && !canDefer) {
                        // A raw page hit is not necessarily a usable answer.
                        // Fall back to the complete indexed candidate set before
                        // deciding that no source exists.
                        batch = await awaitSearch(qs.execution, () => bodySearchCache.searchBatch(transPaths, concepts, bodySearchOpts));
                        bodyMatches = batch.matches;
                        qs.deferredBodyIndexedPaths = undefined;
                        canDefer = hasUsableEvidence(bodyMatches);
                    }
                    DebugLogger.lib?.info?.('tryBodyFallback: BodySearchCache used', {
                        filesScanned: stageIndexed ? transPaths.length - (qs.deferredBodyIndexedPaths?.length ?? 0) : transPaths.length,
                        matchesFound: bodyMatches.length,
                    });
                    if (canDefer) {
                        qs.bodyLinearDeferred = true;
                        DebugLogger.lib?.info?.('body linear supplement deferred until after first verified result');
                    }
                    // [FIX P2-12 / OVERHAUL] ЧАСТИЧНЫЙ фолбэк при непустом
                    // результате: termPages-индекс содержит только точные
                    // словарные токены — страница с «алопецией» (косвенный
                    // падеж) не попадает в кандидаты, если другой концепт
                    // запроса в кеше нашёлся (раньше линейный стем-движок
                    // включался ТОЛЬКО при полном нуле — полнота выдачи
                    // зависела от распределения точных/склонённых форм по
                    // книгам). Теперь: маска concept-хитов из searchInFiles
                    // показывает НЕпокрытые концепты → стем-скан ПО НИМ →
                    // мердж (дедуп file+page, лучший скор). Гейт
                    // bodyLinearFallbackEnabled уважается (OFF → поведение
                    // прежнее, байт-в-байт).
                    if (!canDefer && bodyMatches.length > 0
                        && (qs.se.bodyLinearFallbackEnabled !== false || opts.bookSearch)
                        && Array.isArray(batch.conceptHitMask)
                        && batch.conceptHitMask.length === concepts.length
                        && batch.conceptHitMask.some((h: boolean) => !h)) {
                        const hitMask: boolean[] = batch.conceptHitMask;
                        const uncovered = concepts.filter((_, i) => !hitMask[i]);
                        const tPartial = Date.now();
                        // [KH-7 / P0-d / Спринт 1 §3.2 — часть 1] Порог
                        // ЧАСТИЧНОГО набора: min(minConcepts, uncovered.length)
                        // — прежняя передача порога ПОЛНОГО набора делала
                        // P2-12 фолбэк no-op'ом при ≥2 main (TX2: Фаза 1
                        // требовала minConcepts из подмножества длиной меньше
                        // порога → пусто всегда).
                        const minConceptsPartial = Math.min(minConcepts, uncovered.length);
                        const partialMatches = await awaitSearch(qs.execution, () => this.host.translationIndex.findRareTerms(
                            uncovered, {
                                ...linearSearchOpts,
                                forceLinear: true,
                                // This is a supplemental pass, not the explicit
                                // exhaustive fallback used after a cache miss.
                                fullScan: !!opts.bookSearch,
                                maxFilesToScan: LINEAR_L1_MAX_FILES_DEFAULT,
                                minConcepts: minConceptsPartial,
                                // [KH-7 — часть 2] Полный набор для ре-верификации
                                // AND на каждой странице Фазы 2 (additional-only
                                // страницы не проходят, E5 закрыт).
                                verifyConcepts: concepts,
                                verifyMinConcepts: minConcepts,
                            }));
                        if (partialMatches.length > 0) {
                            const seen = new Set(bodyMatches.map((m: BodyMatch) =>
                                `${m.transFilePath}:${m.page}`));
                            let merged = 0;
                            // [KH-7 — часть 2] Ре-верификация полного AND на
                            // гейте мерджа: passesBodyConceptFilter по ПОЛНОМУ
                            // набору (perConcept записи — параллелен полному
                            // набору, см. findRareTerms/gateConcepts) + запрет
                            // additional-only (matchedMain ≥ 1 при mainCount ≥ 1
                            // — следует из фильтра при minConcepts ≥ 1; при
                            // mainCount = 0 фильтр требует covered ≥ порога
                            // полного набора — протечка E5 закрыта и там).
                            let rejectedByMergeGate = 0;
                            for (const m of partialMatches) {
                                qs.execution?.check();
                                if (qs.execution?.needsYield()) await qs.execution.yield();

                                const key = `${m.transFilePath}:${m.page}`;
                                if (seen.has(key) && !(opts.bookSearch && m.chapterEvidence)) continue;
                                const fullCoverage = {
                                    matchedConcepts: (m.chapterEvidence?.perConcept ?? m.perConcept ?? []).filter(Boolean).length,
                                    perConcept: m.chapterEvidence?.perConcept ?? m.perConcept ?? [],
                                };
                                if (planHardIdx?.length
                                    ? !planHardIdx.every(i => fullCoverage.perConcept[i])
                                    : !passesBodyConceptFilter(fullCoverage, concepts, minConcepts)) {
                                    rejectedByMergeGate++;
                                    continue;
                                }
                                seen.add(key);
                                bodyMatches.push(m);
                                merged++;
                            }
                            if (rejectedByMergeGate > 0) {
                                qs.trace?.pass?.('partialMergeGateRejected', rejectedByMergeGate);
                                DebugLogger.lib?.info?.('[KH-7] partial-фолбэк: страницы без полного AND отклонены гейтом мерджа', {
                                    rejected: rejectedByMergeGate,
                                    passed: merged,
                                });
                            }
                            if (merged > 0) {
                                bodyMatches.sort((a, b) => b.score - a.score);
                                const cap = bodySearchOpts?.maxResults ?? 0;
                                if (!opts.bookSearch && cap > 0 && bodyMatches.length > cap) {
                                    bodyMatches = bodyMatches.slice(0, cap);
                                }
                                DebugLogger.lib?.info?.('[Body] cache partial blind-zone → linear stem-fallback по непокрытым концептам', {
                                    uncoveredConcepts: uncovered.map(c => c.source?.slice(0, 30)),
                                    partialMatches: partialMatches.length,
                                    merged,
                                    minConceptsPartial,
                                    durationMs: Date.now() - tPartial,
                                });
                                qs.trace?.pass('linearStemPartialFallback');
                            }
                        }
                    }
                    // A global concept mask does not establish coverage of
                    // every file. When all concepts have postings somewhere,
                    // run a bounded vocabulary pass for independent recall.
                    if (!canDefer && bodyMatches.length > 0 && (qs.se.bodyLinearFallbackEnabled !== false || opts.bookSearch)
                        && (opts.forceBodySearch !== true || allowDeferredSupplement || exhaustiveSupplement)
                        && (!Array.isArray(batch.conceptHitMask) || batch.conceptHitMask.length !== concepts.length
                            || batch.conceptHitMask.every((hit: boolean) => hit))) {
                        try {
                            const linear = await awaitSearch(qs.execution, () => this.host.translationIndex.findRareTerms(concepts, {
                                ...linearSearchOpts, forceLinear: true,
                                fullScan: !!opts.bookSearch || exhaustiveSupplement,
                                maxFilesToScan: exhaustiveSupplement ? Number.MAX_SAFE_INTEGER : LINEAR_L1_MAX_FILES_DEFAULT,
                            }));
                            const seen = new Set(bodyMatches.map((m: BodyMatch) => `${m.transFilePath}:${m.page}`));
                            for (const m of linear) {
                                qs.execution?.check();
                                const key = `${m.transFilePath}:${m.page}`;
                                if (seen.has(key) && !(opts.bookSearch && m.chapterEvidence)) continue;
                                const coverage = { perConcept: m.chapterEvidence?.perConcept ?? m.perConcept ?? [],
                                    matchedConcepts: (m.chapterEvidence?.perConcept ?? m.perConcept ?? []).filter(Boolean).length };
                                if (planHardIdx?.length ? !planHardIdx.every(i => coverage.perConcept[i])
                                    : !passesBodyConceptFilter(coverage, concepts, minConcepts)) continue;
                                seen.add(key); bodyMatches.push(m);
                            }
                            qs.trace?.pass('linearStemSupplement');
                        } catch (error) {
                            qs.execution?.check();
                            qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete,
                                { reason: 'linear-files', total: transPaths.length, remaining: transPaths.length });
                            DebugLogger.lib?.warn?.('Supplemental linear body search failed', { error: String(error) });
                        }
                    }
                    // [ВОЛНА 20 / ZERO-HIT CASCADE — Layer 0→1] Кеш (словарный
                    // гейт Phase A) дал 0 попаданий → линейный стем-движок по
                    // ТЕМ ЖЕ переводам (findRareTerms: exact + стем RU ≥6,
                    // без словарного гейта). Закрывает слепую зону кеша
                    // (аудит body|deepsearch F1–F3/F4): терм вне словаря или
                    // словарный терм в косвенных падежах. Гейт ненадёжного
                    // якоря — НЕ здесь: upstream-гейты решают, дошёл ли
                    // конвейер до body вообще (tryDomainThenBodyFallback —
                    // симметрия с deep-точками); force-семантика
                    // (forceBodySearch / фон-домен) наследуется вызывающим.
                    // Флаг OFF → байт-в-байт статус-кво v1.9.8 (кеш без
                    // фолбэка).
                    if (bodyMatches.length === 0) {
                        // [ВОЛНА 20 / F5-диагностика] Снимок k/N алиасов в
                        // словарном индексе — для тега причины zero-hit записи
                        // (layer0-blindzone vs not-in-corpus) на терминале.
                        qs.bodyCacheAliasDiag = batch.aliasDiagnostics;
                        if (qs.se.bodyLinearFallbackEnabled !== false || opts.forceBodySearch === true) {
                            const tLinear = Date.now();
                            bodyMatches = await awaitSearch(qs.execution, () => this.host.translationIndex.findRareTerms(concepts, linearSearchOpts));
                            // Кеш ВКЛЮЧЁН и searchInFiles отработал — emergency-IDF
                            // законен (статистика кеша доступна; паритет с веткой
                            // transPaths-пусто выше).
                            await awaitSearch(qs.execution, () => this.emergencyIdfRerank(bodyMatches, concepts, bodySearchCache, qs));
                            DebugLogger.lib?.info?.('[Body] cache engine 0 hits → linear stem-fallback', {
                                concepts: concepts.length,
                                matched: bodyMatches.length,
                                durationMs: Date.now() - tLinear,
                            });
                            qs.trace?.pass('linearStemFallback'); // [Э0.3] счётчик фолбэк-цепочки
                        }
                    }
                } else {
                    // transPaths пуст (translation plugin не загружен?) — fallback
                    bodyMatches = await awaitSearch(qs.execution, () => this.host.translationIndex.findRareTerms(concepts, linearSearchOpts));
                    // [Э5.11 / U-7] Кеш ВКЛЮЧЁН (useCache=true) — emergency-IDF
                    // законен: статистика кеша доступна.
                    await awaitSearch(qs.execution, () => this.emergencyIdfRerank(bodyMatches, concepts, bodySearchCache, qs));
                }
            } catch (e) {
                qs.execution?.check();
                DebugLogger.lib?.warn?.('tryBodyFallback: BodySearchCache failed, falling back to TranslationIndex', {
                    error: e instanceof Error ? e.message : String(e),
                });
                bodyMatches = await awaitSearch(qs.execution, () => this.host.translationIndex.findRareTerms(concepts, linearSearchOpts));
                // [Э5.11 / U-7] Кеш ВКЛЮЧЁН, но searchInFiles упал — emergency-IDF
                // на доступной статистике (get мог сработать для отдельных файлов).
                await awaitSearch(qs.execution, () => this.emergencyIdfRerank(bodyMatches, concepts, bodySearchCache, qs));
            }
        } else {
            // Cache disabled or not available — use TranslationIndex.
            // [Э5.11 / U-7 — 2026-09-20] Emergency-IDF ЗДЕСЬ БОЛЬШЕ НЕ РАБОТАЕТ:
            // прежде линейный движок в этой ветке (флаг ВЫКЛ или объекта нет)
            // всё равно читал bodySearchCache.get — отключённый пользователем
            // кеш (устаревшая статистика + скрытый I/O). Теперь: флаг выключен →
            // скоринг линейного движка дословный, без IDF-переоценки.
            // (Кеш включён, но отказал — emergency-IDF выполняется в catch выше.)
            bodyMatches = await awaitSearch(qs.execution, () => this.host.translationIndex.findRareTerms(concepts, linearSearchOpts));
        }

        // A bounded linear first pass can also seed a continuing search. Do
        // not schedule one when no source was found: report the incomplete
        // scope rather than silently claiming exhaustive negative evidence.
        if (!qs.bodyLinearDeferred && !exhaustiveSupplement && allowDeferredSupplement
            && opts.deepMode === true && opts.rescueRound !== true && !opts.forceBook
            && qs.execution && qs.searchIncomplete && bodyMatches.length > 0
            && (opts.deferredExtendedPass !== undefined ? opts.deferredExtendedPass : qs.se.deferredExtendedPass !== false)) {
            const requirements = searchRequirements(concepts, qs);
            const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
            if (requirements.length && bodyMatches.some(m => {
                const chapter = m.chapterEvidence;
                const context = chapter?.verified === true
                    ? { chapter, pages: chapter.pages.map(p => ({ page: p.page, text: p.snippet })) }
                    : undefined;
                const quality = assessRetrieval('', m.snippet, requirements, query, context);
                return quality.status === 'direct' || isShelfAlternative(quality, requirements);
            })) qs.bodyLinearDeferred = true;
        }

        // [ВОЛНА 10 / DOMAIN-R2] Пустой гейт принадлежит вызывающим:
        // tryBodyFallback возвращает null, searchDomainShelfEntries — []; здесь
        // метод всегда возвращает массив (возможно, пустой).

        // [Ф4 / III.5.2 — лог-режим → включение] domainBoost для body-находок
        // ПОЛНОГО обхода: ×(1 + 0.25·domainMatch) на BM25-скор + тег
        // domainPriority (переносится на ShelfEntry в bodyBuildShelf).
        // [Ф4-б / domain-boost-among-candidates — 2026-09-11] Состав домена —
        // collectDomainPdfBasenames (СТРОКОВЫЕ basenames, ноль обращений к
        // translation plugin), сверка — по basename PDF каждого body-мэтча:
        // бустуем ТОЛЬКО кандидатов (найденные мэтчи), а не «все файлы на
        // translations». Заменяет collectDomainTranslationPaths + has(transFilePath):
        // резолв translation-файлов всех доменных книг (включая 40× slow path
        // по Veterinary Surgical Oncology без перевода) больше не выполняется.
        // Применяется ТОЛЬКО при полном обходе (не в fast-path-скоупе —
        // анти-двойной-счёт III.5.6). Трейс-лог до/после — данные для ворот G4.
        if (bodyMatches.length > 0 && domainScope?.domainBoost === true && qs.se.domainPriorityMode === true) {
            const domains = this.host.intake.queryDomains(qs, concepts);
            if (domains.length > 0) {
                try {
                    const domainPdfBasenames = await awaitSearch(qs.execution, () => this.host.extendedPass.collectDomainPdfBasenames(domains));
                    if (domainPdfBasenames.size > 0) {
                        let boosted = 0;
                        let noPdfPath = 0;
                        const before = bodyMatches.slice(0, 5).map(m => ({
                            file: this.host.noteName(m.transFilePath), page: m.page, score: Math.round(m.score * 100) / 100,
                        }));
                        for (const m of bodyMatches) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            // Basename PDF мэтча (из frontmatter translations-файла);
                            // пустой pdfPath (нет frontmatter) — буст не назначаем.
                            const rawBase = (m.pdfPath || '').split('/').pop() ?? '';
                            const mBase = normalizePdfPath(rawBase);
                            if (!mBase) { noPdfPath++; continue; }
                            if (domainPdfBasenames.has(mBase)) {
                                m.score = m.score * 1.25; // (1 + 0.25 × domainMatch=1)
                                m.domainPriority = true;
                                boosted++;
                            }
                        }
                        // Буст монотонен — порядок меняется только домен/недомен.
                        bodyMatches.sort((a, b) => b.score - a.score);
                        DebugLogger.lib?.info?.('[Ф4] body-fallback v2: domain-буст применён (полный обход, сверка среди кандидатов)', {
                            domains,
                            domainPdfs: domainPdfBasenames.size,
                            matchesBoosted: boosted,
                            matchesWithoutPdfPath: noPdfPath,
                            totalMatches: bodyMatches.length,
                            top5Before: before,
                            top5After: bodyMatches.slice(0, 5).map(m => ({
                                file: this.host.noteName(m.transFilePath), page: m.page, score: Math.round(m.score * 100) / 100,
                                domainPriority: m.domainPriority === true,
                            })),
                        });
                        qs.trace?.funnel({ domainBoostedMatches: boosted });
                    }
                } catch (e) {
                    qs.execution?.check();
                    DebugLogger.lib?.debug?.('[Ф4] domain-буст error (non-fatal)', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }
        }
        return bodyMatches;
    }

    /**
     * [ВОЛНА 10 / DOMAIN-R2] Доменная полка для ФОНОВОГО раунда 2 — «форс-
     * переход изначального запроса в domain search» (правка владельца к волне
     * 9: не parents-термины и не повтор explosion — ОРИГИНАЛЬНЫЕ концепты
     * запроса). Тот же поиск, что tryBodyFallback со scopeFiles (AND-фильтр
     * main-концептов, BM25-кеш/линейный движок, emergency-IDF), но БЕЗ
     * топ-страницы и курсора: фоновой раунд расширяет УЖЕ собранную полку
     * (мердж — LibraryExtendedPass.mergeDomainShelfEntries), а не строит свой
     * ответ. Возврат — bodyBuildShelf-полка (outline-резолв, дедуп по главам,
     * matchedTerms, matchExcerpt-сниппеты, species-штраф): записи той же
     * формы, что у настоящего domain-поиска. Гейты двойные (здесь и в раунде):
     * пустые концепты / forceLibraryMode / пустой скоуп → [].
     */
    public async searchDomainShelfEntries(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        scoreTokens: string[],
        qs: QueryState, // [Э3.1] состояние запроса
        scopeTransPaths: string[],
    ): Promise<ShelfEntry[]> {
        qs.execution?.check();
        if (concepts.length === 0) return [];
        if (opts.forceLibraryMode === true) return [];
        if (!scopeTransPaths || scopeTransPaths.length === 0) return [];
        const bodyMatches = await awaitSearch(qs.execution, () => this.acquireBodyMatches(concepts, opts, qs, { scopeFiles: scopeTransPaths }));
        if (bodyMatches.length === 0) return [];
        const maxHits = opts.maxHits ?? this.host.DEFAULT_MAX_HITS;
        const { shelf } = await awaitSearch(qs.execution, () => this.bodyBuildShelf(bodyMatches, scoreTokens, concepts, {
                execution: qs.execution,
            queryState: qs,
            requirements: searchRequirements(concepts, qs),
            qualityQuery: qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '',
            reverseLookupLimit: maxHits * 5,
            kindWarmup: qs.se.kindAwareCollection === true,
            // [Ф2b / Р3-1] Фоновой доменный раунд ранжируется той же
            // концентрацией — записи одной формы при мердже полок.
            concentrationMode: qs.se.deepSearchConcentrationMode === true,
            // [KS-4 / P0-d] база капа полки фоновой доменной партии.
            maxHits,
            forceBook: opts.forceBook,
        }));
        return shelf;
    }


    /**
     * [NEW] Построить bundle + cursor из BodyMatches (TranslationIndex fallback).
     *
     * Top-1 match → hit (с полной страницей + snippet).
     * Остальные → shelf entries с уже заполненными pdfLinktext+page (lazy уже резолвнуты).
     * Пользователь может переключаться через dropdown, как в обычной Library.
     *
     * [HOTFIX-16 / С1] Полка body-поиска = ГЛАВЫ, не страницы: bodyBuildShelf
     * дедупит записи по (outlinePath, chapterFrom) — лучшая страница главы
     * (max raw score) остаётся, pageHits = число совпавших страниц главы.
     * Формат выровнен с library search (groupAndSelectByBook) и декларацией
     * searchInFiles «Caller dedupes by (outlinePath, chapterFrom)».
     */
    public async gatherDeepFromBodyMatches(
        bodyMatches: BodyMatch[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[] = [],
        concepts: Concept[] = [],
        qs: QueryState, // [Э3.1] состояние запроса
        searchPath: 'body' | 'domain' = 'body', // [W-5 / B-9 / Э1.7] метка режима в курсор
    ): Promise<LibraryBundle> {
        qs.execution?.check();
        // [REFACTOR LR-2] Decomposed into 3 sub-methods.
        if (bodyMatches.length === 0) return bundle;

        // Sub-step 1: Reverse-lookup outlines + build shelf.
        // [Э5.11 / B-5] лимит резолва = maxResults движка (maxHits×5);
        // [Э5.6 / B-3] kind-прогрев (флаг kindAwareCollection);
        // [Э5.7 / B-10] species-штраф полки (концепты прокинуты).
        const maxHits = opts.maxHits ?? this.host.DEFAULT_MAX_HITS;
        const { shelf, top, topOutline, topHeading, topHeadingForExtraction,
                topBookName, topOutlinePath } =
            await awaitSearch(qs.execution, () => this.bodyBuildShelf(bodyMatches, scoreTokens, concepts, {
                execution: qs.execution,
                queryState: qs,
                requirements: searchRequirements(concepts, qs),
                qualityQuery: qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '',
                reverseLookupLimit: maxHits * 5,
                kindWarmup: qs.se.kindAwareCollection === true,
                trace: qs.trace ?? null, // [W1 / SPECIES-BY-NAME] счётчик speciesPenaltyByName
                // [Ф2b / Р3-1] Концентрационный режим полки (флаг
                // deepSearchConcentrationMode): CD/G/L-главы/псевдо-главы.
                concentrationMode: opts.bookSearch === true || qs.se.deepSearchConcentrationMode === true,
                // [KS-4 / P0-d] база капа полки основного body-пути.
                maxHits,
                forceBook: opts.forceBook,
                bookSearch: opts.bookSearch,
            }));
        if (shelf.length === 0) return bundle;

        // [Ф2 / III.3.5 — C5-гэп] preResolveShelfTranslations для body-полки:
        // до Ф2 вызывался ТОЛЬКО из deep-резолва — записи body-полки оставались
        // с hasTranslation=undefined (UI не показывал секцию «Без перевода»).
        // Fast-path в preResolve (pageCount>0 → true) делает это дёшево: у body-
        // записей pageCount=1. Флаг OFF → не вызываем (базовое поведение).
        if (qs.se.kindAwareCollection === true) {
            await awaitSearch(qs.execution, () => this.host.shelfAssembly.preResolveShelfTranslations(shelf));
        }

        // Sub-step 2: Fetch page text (handles pdfHelper unavailable + PDF not found).
        // [FIX P2-15 = NEW-5 / OVERHAUL] searchPath передаётся в bodyFetchPage
        // параметром: раньше метод затирал метку бандла хардкодом 'body' — в
        // domain-режиме бандл-бейдж лгал («body»), а курсор говорил правду
        // («domain»). Теперь единый источник истины — параметр режима.
        const pageResult = await awaitSearch(qs.execution, () => this.bodyFetchPage(
            top, topOutline, topHeading, topHeadingForExtraction,
            topBookName, topOutlinePath, opts, bundle, qs, searchPath,
        ));

        for (const hit of bundle.hits) if (hit.filePath === topOutlinePath && hit.heading === topHeading)
            hit.headingRaw = topOutline?.headingRaw;
        this.appendChapterSupport(bundle, top.chapterEvidence, {
            bookName: topBookName, outlinePath: topOutlinePath, heading: topHeading, headingRaw: topOutline?.headingRaw, pdfLinktext: top.pdfPath,
        });

        // Sub-step 3: Build cursor + finalize bundle.
        return this.bodyBuildCursor(
            top, topOutline, topHeading, topBookName, topOutlinePath,
            shelf, pageResult, opts, bundle, concepts, searchPath,
        );
    }

    /** Preserve page-specific sources when a chapter proves a multi-concept query. */
    private appendChapterSupport(
        bundle: LibraryBundle, evidence: ChapterEvidence | undefined,
        source: { bookName: string; outlinePath: string; heading: string; headingRaw?: string; pdfLinktext?: string },
    ): void {
        if (!source.pdfLinktext) return;
        const proximityContext = evidence?.verified === true ? {
            pages: evidence.pages.map(p => ({ page: p.page, text: p.snippet })), chapter: evidence,
        } : undefined;
        if (proximityContext) for (const hit of bundle.hits) {
            if (hit.filePath === source.outlinePath && hit.heading === source.heading && hit.pdfName === source.pdfLinktext)
                hit.proximityContext = proximityContext;
        }
        for (const support of evidence?.pages ?? []) {
            if (!support.snippet?.trim()) continue;
            // A hit on the right page may be clipped or come from a different
            // outline. It represents this proof only when the actual snippet is
            // present under the same source and chapter identity.
            if (bundle.hits.some(h => h.filePath === source.outlinePath && h.heading === source.heading
                && h.pdfName === source.pdfLinktext && h.pdfPage === support.page
                && h.text?.includes(support.snippet))) continue;
            bundle.hits.push({
                noteName: source.bookName, filePath: source.outlinePath, heading: source.heading, headingRaw: source.headingRaw,
                proximityContext, text: support.snippet, source: 'section', pdfName: source.pdfLinktext, pdfPage: support.page,
                rawCite: this.host.makeCiteWithAlias(source.pdfLinktext, support.page),
            });
        }
    }

    // ── Body sub-step 1: Reverse-lookup outlines + build shelf ────────────

    /**
     * [Э5.11 / U-7 — 2026-09-20] Emergency-IDF-переоценка линейного движка
     * (Ф6 / III.7.5 — Изм. D). Вызывается ТОЛЬКО когда кеш ВКЛЮЧЁН, но линейный
     * движок всё равно использован (searchInFiles упал / transPaths пуст):
     * формулу I («концепты×10 + термы») сменяет IDF-переоценка на доступной
     * статистике кеша. При ВЫКЛЮЧЕННОМ кеше НЕ вызывается (аудит U-7:
     * чтение отключённого кеша = устаревшая статистика + скрытый I/O).
     * Флаг perConceptEvidence OFF → линейный скоринг дословно.
     */
    private async emergencyIdfRerank(
        bodyMatches: BodyMatch[],
        concepts: Concept[],
        bodySearchCache: BodySearchCache | undefined,
        qs: QueryState,
    ): Promise<void> {
        qs.execution?.check();
        if (qs.se.perConceptEvidence !== true || bodyMatches.length === 0) return;
        try {
            let reranked = 0;
            for (const m of bodyMatches) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const entry = bodySearchCache && typeof (bodySearchCache as any).get === 'function'
                    ? await awaitSearch(qs.execution, () => (bodySearchCache as any).get(m.transFilePath)) : null;
                const termPages = entry?.termPages as Map<string, number[]> | undefined;
                const N: number = entry?.pagesCount ?? 0;
                if (!termPages || N === 0) continue;
                let idfSum = 0;
                for (const c of concepts) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    // [FIX P3-29 = M3.5 / OVERHAUL] DF берётся по объединению
                    // страниц ВСЕХ алиасов ≥3 симв. (той же семантикой живёт
                    // computeBM25), а не по первому алиасу концепта: первый
                    // алиас может быть EN-вариантом/фразой/ё-формой — лукап
                    // молча возвращал 0 и концепт пропускался. Плюс foldYo
                    // ключа (P1-8-паритет) и фразовое пересечение (P1-7-паритет).
                    const dfPages = new Set<number>();
                    let dfObserved = false;
                    for (const alias of c.terms) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        const aliasLower = foldYo(alias.toLowerCase());
                        if (aliasLower.length < 3) continue;
                        const words = aliasLower.split(/\s+/).filter(w => w.length >= 3);
                        const pages = words.length <= 1
                            ? termPages.get(aliasLower)
                            : phraseIntersectPages(termPages, words, 1, Infinity);
                        if (pages && pages.length > 0) {
                            dfObserved = true;
                            for (const p of pages) {
                                qs.execution?.check();
                                if (qs.execution?.needsYield()) await qs.execution.yield();
                                dfPages.add(p);
                            }
                        }
                    }
                    if (!dfObserved) continue;
                    idfSum += idfFile(dfPages.size, N);
                }
                if (idfSum > 0) {
                    m.score = m.score * (1 + idfSum * 0.25); // умеренный перевод в шкалу
                    reranked++;
                }
            }
            if (reranked > 0) {
                bodyMatches.sort((a, b) => b.score - a.score);
                DebugLogger.lib?.info?.('[Ф6/Э5.11] emergency: линейный движок IDF-переоценён', {
                    matches: bodyMatches.length, reranked,
                });
            }
        } catch (e) {
            qs.execution?.check();
            DebugLogger.lib?.debug?.('[Ф6] emergency IDF-rerank failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
        }
    }

    /**
     * [TASK 16 / F4 — AUDIT H-2] Какие файлы без outline-резолва могут быть
     * псевдо-главами (только статьи). Приоритет сигналов:
     *   1. kindCache (прогрев kindWarmup): kind === 'article' | 'book';
     *   2. availPagesCount из той же записи kindCache (прогрев сохранил
     *      размер файла) ≤ PSEUDO_CHAPTER_MAX_PAGES;
     *   3. запись кеша body-поиска: termPages.size (страницы с пилюлями —
     *      нижняя граница страниц файла) ≤ порога;
     *   4. нет сигналов (кеш выключен, прогрев не бежал) → false:
     *      постраничные записи (легаси-поведение — безопасное направление,
     *      «книга без outline» не станет whole-file «главой»).
     */
    private async resolvePseudoChapterFiles(
        pairs: Array<{ m: BodyMatch; outline: OutlineMatch | null }>,
    ): Promise<Map<string, boolean>> {
        const result = new Map<string, boolean>();
        const paths = [...new Set(
            pairs.filter(p => !p.outline).map(p => p.m.transFilePath),
        )];
        if (paths.length === 0) return result;
        const bsc = (this.host.plugin as any).bodySearchCache;
        for (const path of paths) {
            const cached = this.host.kindCache.get(path);
            if (cached?.kind === 'article') { result.set(path, true); continue; }
            if (cached?.kind === 'book') { result.set(path, false); continue; }
            if (typeof cached?.availPagesCount === 'number' && cached.availPagesCount > 0) {
                result.set(path, cached.availPagesCount <= PSEUDO_CHAPTER_MAX_PAGES);
                continue;
            }
            try {
                const entry = bsc && typeof bsc.get === 'function' ? await bsc.get(path) : null;
                const pageCount = (entry as any)?.pagesCount ?? 0;
                result.set(path, pageCount > 0 && pageCount <= PSEUDO_CHAPTER_MAX_PAGES);
            } catch { result.set(path, false); }
        }
        return result;
    }

    private async bodyBuildShelf(
        bodyMatches: BodyMatch[],
        scoreTokens: string[],
        concepts: Concept[] = [],
        opts: {
            execution?: import('./SearchExecution').SearchExecution;
            queryState?: QueryState;
            requirements?: import('./RetrievalQuality').SearchRequirement[];
            qualityQuery?: string;
            reverseLookupLimit?: number;
            kindWarmup?: boolean;
            /** [W1 / SPECIES-BY-NAME] Трейс вызывающего (qs.trace) — счётчик
             *  speciesPenaltyByName; отсутствует = без телеметрии. */
            trace?: { pass: (name: string, n?: number) => void } | null;
            /** [Ф2b / Р3-1] Концентрационный режим (deepSearchConcentrationMode):
             *  L-резолв глав + CD-сортировка + G-агрегат + дедуп по L-главам +
             *  псевдо-главы. OFF → байт-в-байт прежнее поведение. */
            concentrationMode?: boolean;
            /** [KS-4 / P0-d / Спринт 1 §3.8] maxHits запроса — база капа полки
             *  max(maxHits × 3, 24); undefined → DEFAULT_MAX_HITS хоста. */
            maxHits?: number;
            forceBook?: string;
            bookSearch?: boolean;
        } = {},
    ): Promise<{
        shelf: ShelfEntry[];
        top: BodyMatch;
        topOutline: OutlineMatch | null;
        topHeading: string;
        topHeadingForExtraction: string | undefined;
        topBookName: string;
        topOutlinePath: string;
    }> {
        opts.execution?.check();
        // [Э5.11 / B-5 — 2026-09-20] Лимит outline-резолва — из maxResults
        // движка (maxHits×5), а не хардкод 50: при maxHits>10 записи за 50-й
        // оставались постраничными (без глав). Минимум 50 — не сужать
        // историческое покрытие при малых maxHits.
        // [Ф2b] За флагом — ВСЕ мэтчи: партия уже ограничена движком
        // (в обычном поиске — пер-файловый отбор 30); выбранная книга
        // сохраняет все подходящие страницы для G-группировки.
        const concentrationMode = opts.concentrationMode === true;
        const REVERSE_LOOKUP_LIMIT = concentrationMode
            ? bodyMatches.length
            : Math.max(50, opts.reverseLookupLimit ?? 50);
        const outlines: (OutlineMatch | null)[] = new Array(bodyMatches.length).fill(null);
        const resolveMatch = async (m: BodyMatch, i: number) => {
                try {
                    // [Ф2b / Р4-2] Концентрационный резолв: границы L-секции +
                    // заголовок окна [L, L+2] (resolvedTopic) + chapterTitle.
                    // Легаси-резолв — ближайшая пилюля любого уровня.
                    const selected = opts.bookSearch && !/\.translations\.md$/i.test(opts.forceBook ?? '') ? opts.forceBook : undefined;
                    outlines[i] = concentrationMode || m.chapterEvidence
                        ? await awaitSearch(opts.execution, () => this.host.chapterMap.resolveConcentrationChapterForPdfPage(m.pdfPath, m.page, selected))
                        : await awaitSearch(opts.execution, () => this.host.chapterMap.resolveOutlineChapterForPdfPage(m.pdfPath, m.page));
                } catch { opts.execution?.check(); /* outlines[i] stays null */ }
        };
        const toResolve = bodyMatches.slice(0, REVERSE_LOOKUP_LIMIT);
        if (opts.bookSearch) await mapSearchLimited(toResolve, 4, resolveMatch, opts.execution);
        else await awaitSearch(opts.execution, () => Promise.all(toResolve.map(resolveMatch)));
        if (opts.forceBook) for (const [i, m] of bodyMatches.entries()) {
            if (outlines[i]?.outlinePath === opts.forceBook) continue;
            // The scoped translation belongs to this outline, even when reverse
            // lookup fails, is capped, or prefers a different note for the PDF.
            outlines[i] = { outlinePath: opts.forceBook, bookName: this.host.noteName(opts.forceBook),
                heading: `Body match (стр. ${m.page})`, headingRaw: `[[${m.pdfPath}#page=${m.page}]]`,
                chapterFrom: m.page, chapterTo: m.page, chapterEndKnown: false, headingPage: m.page };
        }

        // Пары (мэтч × outline × heading) — единая точка для Э5.7/Э5.6.
        // [Ф2b] chapterTitle — подзаголовок записи (объемлющая L-пилюля);
        // за флагом heading = outline.heading = resolvedTopic (заголовок
        // записи — пилюля окна [L, L+2], Р4-2).
        interface BodyShelfPair { m: BodyMatch; outline: OutlineMatch | null; heading: string; score: number; chapterTitle?: string; }
        const pairs: BodyShelfPair[] = bodyMatches.map((m, i) => ({
            m,
            outline: outlines[i],
            heading: this.host.chapterMap.bodyMatchHeading(m.page, outlines[i]),
            score: m.score,
            chapterTitle: concentrationMode
                ? (outlines[i] as ConcentrationOutlineMatch | null)?.chapterTitle : undefined,
        }));

        // [Э5.7 / B-10 / D-П1-гибрид — 2026-09-20] Species-штраф body-полки
        // (тот же computeSpeciesMismatchPenalty, что в каскаде — HOTFIX 5.1):
        // «мастоцитома КОШЕК прогноз» больше не поднимает body-главу «…У СОБАК».
        // Штраф — к score ДО дедупа по главам (все страницы одной главы получают
        // одинаковый штраф: внутренний порядок главы стабилен, межглавный
        // порядок честно меняется → пересортировка пар). Без species-концепта
        // в запросе — ноль работы, порядок bodyMatches сохранён дословно.
        // Priority-теги — СКОУПЛЕНО до отдельного решения (C-10, запись §11 (12)).
        // [Ф2b / Р6-3] За флагом концентрации штраф НЕ применяется: видовой
        // сигнал — только ε-вес класса species в additional-gmean (0.3;
        // отсутствующий вид оставляет слагаемое ε — лёгкий штраф, присутствующий
        // — полную плотность). Решение пользователя Р6-3: ни species-штрафа,
        // ни буста в body-канале; точка контроля — Q3 (спека §7).
        if (!concentrationMode && concepts.some(c => c.class === 'species')) {
            let speciesPenalized = 0;
            // [W1 / SPECIES-BY-NAME] Каскад источников тот же, что в каскаде
            // кандидатов: заголовок → имя pdf (basename — имя книги несёт вид,
            // «Diseases of Companion Rats.pdf») → mapText (W2). Путь к pdf у
            // BodyMatch есть всегда (frontmatter translations-файла).
            let byName = 0;
            for (const p of pairs) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                const pdfBase = String(p.m.pdfPath ?? '').split('/').pop() ?? '';
                const r = computeSpeciesMismatchPenalty(p.heading, concepts, {
                    noteName: pdfBase,
                });
                if (r.mismatch) {
                    p.score = p.score * r.penalty; speciesPenalized++;
                    if (r.source === 'noteName') byName++;
                }
            }
            if (speciesPenalized > 0) {
                pairs.sort((a, b) => b.score - a.score);
                if (byName > 0) opts.trace?.pass?.('speciesPenaltyByName', byName);
                DebugLogger.lib?.info?.('[Э5.7] bodyBuildShelf: species-штраф', {
                    penalized: speciesPenalized, of: pairs.length,
                    byNoteName: byName,
                });
            }
        }

        // [Э5.6 / B-3 / D-П1-гибрид — 2026-09-20] Kind-прогрев: точка чтения
        // kind у body-полки была ([Ф2 / III.3.3]), но кеш никто не заполнял —
        // body-путь идёт мимо collectCandidates. Batch resolveFileKindCached
        // по уникальным путям (паттерн Ф2 из каскада); флаг OFF → без прогрева
        // (базовое поведение: kind детектируется пост-поиском в deep-резолвах).
        if (opts.kindWarmup === true && pairs.length > 0) {
            const uniquePaths = [...new Set(pairs.map(p => p.outline?.outlinePath ?? p.m.transFilePath))];
            await awaitSearch(opts.execution, () => Promise.all(uniquePaths.map(async p => {
                try { await awaitSearch(opts.execution, () => this.host.resolveFileKindCached(p, null, 0)); }
                catch { opts.execution?.check(); /* kind не имеет права ломать body-полку */ }
            })));
        }

        const topPair = pairs[0];
        // [Ф2b] topOutline объявлен НИЖЕ (после G-блока): за флагом топ-глава
        // определяется G-пересортировкой, а не pairs[0].

        // [Ф2b / Р3-1] CD-сортировка пар: дедуп ниже оставляет ПЕРВУЮ запись
        // главы — за флагом это должна быть страница с max CD (якорь главы,
        // §4-5). Фолбэк на score — записи линейного фолбэка без cdScore
        // (деградация при выключенном кеше).
        // [KM-14 / P0-d] ДВУХПОЛОСНЫЙ компаратор: каскадные записи сортируются
        // по CD/G, линейные — по своей сырой шкале МЕЖДУ СОБОЙ; полосы не
        // смешиваются — раньше «cdScore ?? score» позволял линейной странице
        // с raw 70 встать выше CD-якоря 0,8 → дедуп выбирал её якорем главы
        // → глава теряла G-агрегат (D-3, сглаженный сигнал всей главы
        // переигрывался скором одной страницы).
        if (concentrationMode) {
            pairs.sort((a, b) => {
                const aLin = a.m.isLinear === true;
                const bLin = b.m.isLinear === true;
                if (!opts.bookSearch && aLin !== bLin) return aLin ? 1 : -1;
                if (!opts.bookSearch && aLin) return b.score - a.score;
                return (b.m.chapterEvidence?.bestCdScore ?? b.m.cdScore ?? b.score) - (a.m.chapterEvidence?.bestCdScore ?? a.m.cdScore ?? a.score); // каскадная — CD
            });
        }

        // [Ф2b / §4-4] ПСЕВДО-ГЛАВЫ: мэтчи без L-секции (файл-статья без
        // outline / якорь до первого L-заголовка) группируются по файлу —
        // G по всему файлу (эмулятор V7: статьи = псевдо-главы). Диапазон —
        // [min, max] страниц файла среди мэтчей; дедуп-ключ pageFrom = min
        // сворачивает файл в ОДНУ запись (pageHits = coPages файла).
        const pseudoRanges = new Map<string, { min: number; max: number }>();
        if (concentrationMode) {
            // [TASK 16 / F4 — AUDIT H-2] ГЕЙТ псевдо-глав: файл-КНИГА без
            // outline (Ocular 442 стр., Hematopathology 517 стр.) больше НЕ
            // сворачивается в одну whole-file запись — это раздувало G до
            // ×3.40 (coPages-кап против ×2.39 истинной главы) и глотало полку
            // одной записью. Псевдо-глава — только для СТАТЕЙ: kind из
            // kindCache (прогрев kindWarmup выше, флаг kindAwareCollection
            // default ON) либо число страниц ≤ PSEUDO_CHAPTER_MAX_PAGES
            // (availPagesCount из kindCache / termPages кеша body-поиска).
            const pseudoAllowed = await awaitSearch(opts.execution, () => this.resolvePseudoChapterFiles(pairs));
            for (const p of pairs) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                if (p.outline) continue;
                if (pseudoAllowed.get(p.m.transFilePath) !== true) continue;
                const cur = pseudoRanges.get(p.m.transFilePath);
                if (!cur) pseudoRanges.set(p.m.transFilePath, { min: p.m.page, max: p.m.page });
                else {
                    if (p.m.page < cur.min) cur.min = p.m.page;
                    if (p.m.page > cur.max) cur.max = p.m.page;
                }
            }
        }

        // [Ф2b] Связка запись→пара: топ-глава после G-пересортировки может
        // отличаться от pairs[0] (G = maxCD × (1+ln(1+coPages)) — множитель
        // coPages поднимает многостраничную главу над одностраничной с чуть
        // большим CD, как в эмуляторе V7).
        const pairOf = new Map<ShelfEntry, BodyShelfPair>();

        const shelf: ShelfEntry[] = pairs.map((p, idx) => {
            const pseudo = concentrationMode ? pseudoRanges.get(p.m.transFilePath) : undefined;
            const entry: ShelfEntry = {
                outlinePath: p.outline?.outlinePath ?? p.m.transFilePath,
                bookName: p.outline?.bookName ?? this.host.noteName(p.m.transFilePath),
                heading: p.heading,
                headingRaw: p.outline?.headingRaw ?? '',
                displayParentHeading: p.outline?.displayParentHeading,
                score: p.score,
                // [Ф2 / III.3.3] kind записи body-полки — из kind-кэша (флаг ON).
                // Если outline-резолв удался — это глава книги; без outline —
                // переводной файл напрямую (статья или частичный перевод —
                // решает каскад, не эвристика «есть outline»).
                // [Э5.6] кеш прогревается выше (kindWarmup) — kind заполнен
                // и для body-пути, а не только для каскадных кандидатов.
                kind: this.host.kindCache.get(p.outline?.outlinePath ?? p.m.transFilePath)?.kind,
                // [Ф4 / III.5.3] Тег domainPriority с body-находки (буст уже в score).
                queryEvidence: inspectSearchEvidence([
                    { field: 'heading', text: p.heading ?? '', topic: true },
                    { field: 'chapterTitle', text: p.chapterTitle ?? '', topic: true },
                    { field: 'snippet', text: p.m.snippet ?? '' },
                    ...(p.m.chapterEvidence?.pages ?? []).map(page => ({ field: 'support', text: page.snippet })),
                ], concepts).queryEvidence,
                domainPriority: p.m.domainPriority === true ? true : undefined,
                chapterEvidence: p.m.chapterEvidence,
                pdfLinktext: p.m.pdfPath,
                page: p.m.page,
                // [ВОЛНА 11 / SHELF-CTX-BODY] Путь translation-файла, который
                // body-движок РЕАЛЬНО читал (источник сниппета matchExcerpt).
                // Источник истины для gatherBodyChapterSwitch при клике по
                // записи в НЕ-body курсоре: загрузка главы идёт по этому пути
                // напрямую, а не по повторному выводу PDF/границ из
                // outline-заметки + frontmatter pdf-source (у которых page
                // записи = страница МЭТЧА, середина главы — ломает
                // chapterPageRange приоритеты 0–3).
                transFilePath: p.m.transFilePath,
                rawCite: this.host.makeCiteWithAlias(p.m.pdfPath, p.m.page),
                // [Ф2b] За флагом: топ-глава определяется ПОСЛЕ G-пересортировки
                // (см. ниже) — visited/currentPage ставит G-блок; здесь все false.
                visited: concentrationMode ? false : p === topPair,
                pageCount: 1,
                // [Ф2b] За флагом: pageFrom/pageTo — границы L-секции (wholeChapter
                // Mode §4-7); псевдо-глава — диапазон совпавших страниц файла.
                pageFrom: p.m.chapterEvidence?.from ?? p.outline?.chapterFrom ?? (pseudo ? pseudo.min : p.m.page),
                pageTo: p.m.chapterEvidence?.to ?? p.outline?.chapterTo ?? (pseudo ? pseudo.max : p.m.page),
                currentPage: concentrationMode ? undefined : (p === topPair ? p.m.page : undefined),
                isTopMatch: idx < 3,
                // [Ф2b / Р4-2] Подзаголовок записи — объемлющая L-пилюля
                // («CHAPTER 117 · Гематология лагоморфов» рядом с «LEUKON»);
                // CD якоря — payload-диагностика (§4-контракт: cdScore).
                // Оба поля — ТОЛЬКО за флагом (OFF → байт-в-байт, даже если
                // мэтчи случайно несут cdScore).
                chapterTitle: p.chapterTitle,
                cdScore: concentrationMode ? (p.m.chapterEvidence?.bestCdScore ?? p.m.cdScore) : undefined,
                // [KM-14 / P0-d] Маркер линейного происхождения — на полку
                // (телеметрия доли линейных в топе + защита от смешения шкал
                // в финальной сортировке ниже).
                isLinear: p.m.isLinear === true ? true : undefined,
                // [Phase 1 / v24] Use cleaned heading for matchedTerms scoring.
                // [WIKILINK-CLEAN] PDF-wikilinks вычищены — без фантомных
                // matchedTerms из имени файла книги.
                matchedTerms: this.host.computeMatchedTerms(
                    scoreTokens, stripPdfWikilinks(cleanHeadingForScoring(p.heading))),
                // [Волна 8 / SHELF-CONTEXT] Сниппет страницы, где body-движок
                // нашёл совпадение (BodyMatch.snippet — окно ~800 симв. вокруг
                // лучшего кластера концептов), свёрнутый в tooltip-блок ±10 слов.
                // Дедуп по главам (dedupeBodyShelfByChapter) мутирует те же
                // записи — сниппет лучшей страницы остаётся у выжившей записи.
                matchExcerpt: buildMatchContextExcerpt(p.m.snippet, scoreTokens) || undefined,
            };
            pairOf.set(entry, p);
            return entry;
        });

        // Apply the same class/domain tag mapping as the outline collector.
        // Metadata influences ranking only; the quality gate below still
        // requires the original query to be supported by source evidence.
        if (opts.queryState && concepts.length && this.host.readTagsByPath) {
            const settings = (this.host.plugin as any)?.settings;
            const config = resolveThematicBoostConfig(settings, opts.queryState.se);
            if (config.enabled || opts.queryState.se.priorityTags === true) {
                const mains = concepts.filter(isMainConcept);
                const classes = [...new Set(mains.map(c => c.class))];
                const domains = [...new Set(mains.flatMap(c => c.domain ? (Array.isArray(c.domain) ? c.domain : [c.domain]) : []))];
                const domainTags = domains.flatMap(d => getEffectiveDomainTags(d, this.host.aliasState?.domainRegistry,
                    settings?.customDomainTagMapping));
                const names = resolvePriorityTagNames(settings?.priorityTagNames);
                const cache = new Map<string, { boost: number; priority: boolean }>();
                for (const entry of shelf) {
                    opts.execution?.check();
                    if (opts.execution?.needsYield()) await opts.execution.yield();
                    let book = cache.get(entry.outlinePath);
                    if (!book) {
                        try {
                            const tags = this.host.readTagsByPath(entry.outlinePath) ?? [];
                            const matched = matchBookTags(tags, classes, settings?.customClassTagMapping, domainTags);
                            book = { boost: computeThematicBoostByKind(config, matched.matchKind),
                                priority: hasPriorityTag(tags, names) };
                            if (book.boost > 1) DebugLogger.lib?.debug?.('body shelf: thematic boost', {
                                book: entry.outlinePath, matchKind: matched.matchKind, matchedTags: matched.matchedTags, boost: book.boost,
                            });
                        } catch (error) {
                            opts.execution?.check();
                            DebugLogger.lib?.warn?.('body shelf: tag metadata unavailable', { book: entry.outlinePath, error: String(error) });
                            book = { boost: 1, priority: false };
                        }
                        cache.set(entry.outlinePath, book);
                    }
                    const priority = opts.queryState.se.priorityTags === true
                        && (book.priority || hasPriorityMarkerInHeading(entry.heading, names));
                    const priorityBoost = computePriorityTagBoost(priority, settings?.priorityTagBoost, opts.queryState.se.priorityTagCap);
                    entry.thematicBoost = book.boost;
                    entry.priority = priority || undefined;
                    entry.priorityTagBoost = priorityBoost;
                    entry.score *= book.boost * priorityBoost;
                }
            }
        }

        // [HOTFIX-16 / С1] Дедуп полки по ГЛАВАМ. До фикса полка была = страницы
        // (1:1 из BodyMatch): одна глава занимала много слотов, дубликаты
        // заголовков в dropdown, а заявленный в доке searchInFiles «Caller
        // dedupes by (outlinePath, chapterFrom)» не исполнялся. Канонический
        // pure-helper в TextUtils: ключ (outlinePath, pageFrom ?? page);
        // bodyMatches отсортированы по raw score desc → первая запись главы =
        // её ЛУЧШАЯ страница; pageHits = сколько страниц главы совпало;
        // visited/currentPage/isTopMatch пересчитываются по новым индексам.
        // Записи без outline-резолва (за REVERSE_LOOKUP_LIMIT) остаются
        // постраничными — поведение не хуже исходного.
        if (opts.requirements?.length) for (const entry of shelf) {
            const support = entry.chapterEvidence?.pages.map(p => p.snippet).join('\n\n') ?? entry.matchExcerpt ?? '';
            entry.retrievalQuality = assessRetrieval(entry.heading, support, opts.requirements, opts.qualityQuery ?? '', shelfProximityContext(entry));
        }
        // Chapter mode collapses each engine to one row before the two lanes
        // meet. Preserve distinct page counts across them without treating a
        // page number as additional query evidence.
        const bookCounts = new Map<string, { matched: Set<number>; co: Set<number> }>();
        const bookChapterKey = (entry: ShelfEntry) => JSON.stringify([
            entry.outlinePath, entry.transFilePath, entry.chapterEvidence?.from, entry.chapterEvidence?.to,
        ]);
        if (opts.bookSearch) for (const entry of shelf) {
            const proof = entry.chapterEvidence;
            if (proof?.verified !== true || !proof.matchedPageNumbers || !proof.coPageNumbers) continue;
            const key = bookChapterKey(entry);
            let stats = bookCounts.get(key);
            if (!stats) bookCounts.set(key, stats = { matched: new Set(), co: new Set() });
            for (const page of proof.matchedPageNumbers) stats.matched.add(page);
            for (const page of proof.coPageNumbers) stats.co.add(page);
        }
        const pagesIn = shelf.length;
        // Pick the best evidence before collapsing pages, but count all pages
        // of each chapter before filtering distinct results for display.
        if (opts.bookSearch) shelf.sort(compareBookShelfEntries);
        else if (opts.requirements?.length) shelf.sort((a, b) =>
            qualityRank(b.retrievalQuality) - qualityRank(a.retrievalQuality) || b.score - a.score);
        else shelf.sort((a, b) => b.score - a.score);
        const byChapter = dedupeBodyShelfByChapter(shelf);
        const dedupedShelf = opts.requirements?.length && !opts.bookSearch
            ? selectShelfEntries(byChapter, opts.requirements) : byChapter;
        if (dedupedShelf.length !== pagesIn) {
            DebugLogger.lib?.info?.('bodyBuildShelf: chapter dedup', {
                pagesIn,
                chaptersOut: dedupedShelf.length,
                pagesCollapsed: pagesIn - dedupedShelf.length,
                topChapters: dedupedShelf.slice(0, 3).map(s => ({
                    heading: s.heading.slice(0, 50),
                    page: s.page, pageHits: s.pageHits,
                })),
            });
        }
        const finalShelf = dedupedShelf;
        for (const entry of finalShelf) {
            opts.execution?.check();
            if (opts.execution?.needsYield()) await opts.execution.yield();

            if (entry.chapterEvidence) {
                const stats = opts.bookSearch ? bookCounts.get(bookChapterKey(entry)) : undefined;
                if (stats) {
                    const matchedPageNumbers = [...stats.matched].sort((a, b) => a - b);
                    const coPageNumbers = [...stats.co].sort((a, b) => a - b);
                    entry.chapterEvidence = { ...entry.chapterEvidence, matchedPageNumbers, coPageNumbers,
                        matchedPageCount: matchedPageNumbers.length, coPageCount: coPageNumbers.length };
                }
                entry.pageHits = entry.chapterEvidence.matchedPageCount;
            }
        }

        // ── [Ф2b / §4-8] G-АГРЕГАТ И ТОП-ГЛАВА КОНЦЕНТРАЦИОННОГО РЕЖИМА ────
        // score записи = G = maxCD × (1 + ln(1 + coPages)) (coPages = pageHits
        // дедупа, кап 10 — эмулятор V7); финальный порядок полки — по G;
        // нормализация finalizeShelfScores ниже переводит шкалу в [0.01, 100]
        // (finalScore = normalize(G), §4-8). isReferences — из pageFlags v6
        // по ЯКОРНОЙ странице (Р5-3: пометка, скор не меняется). Записи без
        // cdScore (линейный фолбэк при выключенном кеше) — прежний скор.
        let concentrationTopPair: BodyShelfPair | null = null;
        if (concentrationMode) {
            // pageFlags по transFilePath выживших записей (кеш — дёшево;
            // записи дедуплены, не страницы).
            const refsByFile = new Map<string, Set<number>>();
            const bsc = opts.bookSearch && this.host.plugin.settings?.bodySearchCacheEnabled === false
                ? null : (this.host.plugin as any).bodySearchCache;
            for (const e of finalShelf) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                if (!e.transFilePath || refsByFile.has(e.transFilePath)) continue;
                try {
                    const entry = bsc && typeof bsc.get === 'function'
                        ? await awaitSearch(opts.execution, () => bsc.get(e.transFilePath)) : null;
                    const refs = (entry as any)?.pageFlags?.references;
                    refsByFile.set(e.transFilePath,
                        Array.isArray(refs) ? new Set(refs) : new Set<number>());
                } catch { opts.execution?.check(); refsByFile.set(e.transFilePath, new Set<number>()); }
            }
            for (const e of finalShelf) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                if (e.cdScore !== undefined) {
                    e.score = domainAdjustedConcentration(chapterAggregateG(e.cdScore, e.chapterEvidence?.coPageCount ?? e.pageHits ?? 1), e.domainPriority)
                        * (e.thematicBoost ?? 1) * (e.priorityTagBoost ?? 1);
                    e.chapterScore = e.score; // payload-диагностика (§4-контракт)
                }
                const refs = e.transFilePath ? refsByFile.get(e.transFilePath) : undefined;
                if (refs && refs.has(e.page)) e.isReferences = true;
            }
            finalShelf.sort((a, b) => {
                // [KM-14 / P0-d] Двухполосный финальный порядок: каскадные
                // G-записи выше линейных (якорь не вытесняется); внутри
                // полосы — по своей шкале (G / raw-score соответственно).
                const aLin = a.isLinear === true;
                const bLin = b.isLinear === true;
                if (!opts.bookSearch && aLin !== bLin) return aLin ? 1 : -1;
                return b.score - a.score;
            });
            // Позиционные флаги — по НОВЫМ индексам (паритет дедупа).
            for (let i = 0; i < finalShelf.length; i++) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                finalShelf[i].visited = i === 0;
                finalShelf[i].currentPage = i === 0 ? finalShelf[i].page : undefined;
                finalShelf[i].isTopMatch = i < 3;
            }
            concentrationTopPair = finalShelf.length > 0
                ? (pairOf.get(finalShelf[0]) ?? null) : null;
            if (!opts.bookSearch) DebugLogger.lib?.info?.('[Ф2b] bodyBuildShelf: концентрационная полка', {
                chapters: finalShelf.length,
                top: finalShelf[0] ? {
                    heading: finalShelf[0].heading.slice(0, 40),
                    chapterTitle: finalShelf[0].chapterTitle?.slice(0, 40),
                    page: finalShelf[0].page,
                    pageHits: finalShelf[0].pageHits,
                    cdScore: finalShelf[0].cdScore?.toFixed(3),
                    G: finalShelf[0].score.toFixed(3),
                } : null,
            });
        }

        // [Э5.7] top — из пар (после возможной species-пересортировки): hit и
        // первая запись полки согласованы, рассинхрона «hit ≠ shelf[0]» нет.
        // [Ф2b] За флагом — пара топ-ГЛАВЫ (после G-пересортировки), а не
        // глобально лучшей CD-страницы: G-множитель coPages может поднять
        // многостраничную главу над одностраничной (поведение V7).
        if (opts.bookSearch) finalShelf.sort(compareBookShelfEntries);
        else finalShelf.sort((a, b) => qualityRank(b.retrievalQuality) - qualityRank(a.retrievalQuality));
        // ── [KS-4 / P0-d / Спринт 1 §3.8] КАП ПОЛКИ BODY-ПУТИ ─────────────────
        // До фикса полка строилась без maxHits-капа (сотни записей в dropdown;
        // память страниц росла с полкой — KL-11-эвикция была мёртвой).
        // Кап = max(maxHits × 3, 24): коэффициент 3 — запас для «расширить
        // поиск» и курсорной навигации, 24 — нижняя планка для малых maxHits.
        // Усекать только после вычисления G и итогового порядка качества: иначе
        // многостраничная глава с высоким G может исчезнуть до ранжирования.
        const shelfCap = opts.bookSearch ? Infinity : Math.max((opts.maxHits ?? this.host.DEFAULT_MAX_HITS) * 3, 24);
        if (finalShelf.length > shelfCap) {
            const truncatedCount = finalShelf.length - shelfCap;
            // [KS-4] Срез хвоста: топ по двухполосной сортировке остаётся.
            finalShelf.length = shelfCap;
            opts.trace?.pass?.('shelfTruncated', truncatedCount);
            DebugLogger.lib?.info?.('[KS-4] bodyBuildShelf: полка усечена до капа', {
                cap: shelfCap,
                truncated: truncatedCount,
                maxHits: opts.maxHits ?? this.host.DEFAULT_MAX_HITS,
            });
            // [KS-4 / KL-11] Оживление LRU-эвикции: страницы файлов, чьи записи
            // усечены (за пределами окна полки/курсора), вытесняются из
            // pages-LRU первыми — память кеша отслеживает видимую полку.
            try {
                const bsc = (this.host.plugin as any).bodySearchCache;
                if (bsc && typeof bsc.trimPagesLru === 'function') {
                    const keep = new Set<string>();
                    for (const e of finalShelf) {
                        opts.execution?.check();
                        if (opts.execution?.needsYield()) await opts.execution.yield();

                        if (e.transFilePath) keep.add(e.transFilePath);
                    }
                    const evicted = bsc.trimPagesLru(keep);
                    if (evicted > 0) {
                        opts.trace?.pass?.('pagesLruTrimmed', evicted);
                    }
                }
            } catch { opts.execution?.check(); /* телеметрический вызов — не имеет права ломать полку */ }
        }

        if (opts.bookSearch) for (let i = 0; i < finalShelf.length; i++) {
            finalShelf[i].visited = i === 0;
            finalShelf[i].currentPage = i === 0 ? finalShelf[i].page : undefined;
            finalShelf[i].isTopMatch = i < 3 && finalShelf[i].retrievalQuality?.status === 'direct';
        }
        if (opts.bookSearch) {
            const matchedPages = new Set(bodyMatches.flatMap(match =>
                (match.chapterEvidence?.matchedPageNumbers ?? [match.page]).map(page => `${match.transFilePath}:${page}`)));
            opts.trace?.pass?.('bookMatchingPages', matchedPages.size);
            opts.trace?.pass?.('bookRankedChapters', finalShelf.length);
            DebugLogger.lib?.info?.('book search: ranked chapters', {
                matchingPages: matchedPages.size, chapters: finalShelf.length,
                topPage: finalShelf[0]?.page, topChapter: finalShelf[0]?.chapterTitle ?? finalShelf[0]?.heading,
                topMatchedPages: finalShelf[0]?.pageHits, topConcentration: finalShelf[0]?.cdScore,
                topChapterScore: finalShelf[0]?.chapterScore,
            });
        }

        const effTopPair = (finalShelf[0] && pairOf.get(finalShelf[0])) ?? concentrationTopPair ?? topPair;
        const top = effTopPair.m;
        const topHeading = effTopPair.heading; // = bodyMatchHeading(top.page, topOutline)
        const topOutline = effTopPair.outline;
        const topHeadingForExtraction = topOutline?.heading ?? undefined;
        const topBookName = topOutline?.bookName ?? this.host.noteName(top.transFilePath);
        const topOutlinePath = topOutline?.outlinePath ?? top.transFilePath;

        // [Э2.3 / U-4 — 2026-09-19] Нормализация body-полки СТАЛА БЕЗУСЛОВНОЙ
        // (раньше гейтилась matchKindChannels — посторонняя обязанность флага
        // каналов, аудит U-4: пользователь, отключающий КАНАЛЫ, молча терял
        // единую шкалу — полка оставалась в сырых баллах BM25, C-1). Математика
        // не изменилась: лучший = 100 (max по rawScore ?? score), порядок
        // стабилен (преобразование монотонно), floor 0.01, rawScore сохраняется
        // для дебага (R11).
        // [HOTFIX-16 / С1] Нормализация ПОСЛЕ дедупа: maxRaw всегда выживает
        // (лучшая страница главы №1 = лучшая запись полки), значения выживших
        // записей не меняются — порядок и шкала стабильны.
        // [KM-14 / P0-d] Предмасштабирование ЛИНЕЙНОЙ полосы в смешанной
        // партии (каскадная + линейная): линейная сырая шкала (10–70)
        // несоизмерима с G (0–3,4) — без выравнивания глобальный max
        // нормализации брала бы линейная запись, G-якоря схлопывались в
        // ~1–5% шкалы, а скоры переставали согласовываться с двухполосным
        // порядком. Полоса масштабируется так, чтобы её max оказался
        // ЧУТЬ ниже max каскадной полосы (резерв ≤ основная): относительные
        // различия внутри полосы сохраняются (мультипликативно).
        const linEntries = finalShelf.filter(e => e.isLinear === true);
        const casEntries = finalShelf.filter(e => e.isLinear !== true);
        // Retain the original lane values before batch-relative scaling. A
        // later background wave must not mistake that scale for a raw score.
        for (const entry of finalShelf) entry.bodyRawScore = entry.score;
        if (!opts.bookSearch && linEntries.length > 0 && casEntries.length > 0) {
            const linMax = Math.max(...linEntries.map(e => e.score));
            const casMax = Math.max(...casEntries.map(e => e.score));
            if (linMax > 0 && casMax > 0 && linMax > casMax * 0.99) {
                const scale = (casMax * 0.99) / linMax;
                for (const e of linEntries) {
                    opts.execution?.check();
                    if (opts.execution?.needsYield()) await opts.execution.yield();
                    e.score = e.score * scale;
                }
            }
        }
        // [KM-14 / P0-d] Телеметрия: доля линейных записей в топ-полке —
        // наблюдаемое понижение (debug-лог/GoldenRunner; план наблюдаемости
        // §11 release-plan: «Полка: доля линейных записей в топе (KM-14)»).
        if (linEntries.length > 0) {
            const topN = Math.min(10, finalShelf.length);
            const linearInTop = finalShelf.slice(0, topN)
                .filter(e => e.isLinear === true).length;
            DebugLogger.lib?.info?.(opts.bookSearch ? 'book search: merged indexed and linear matches'
                : '[KM-14] bodyBuildShelf: двухполосная полка (линейная полоса масштабирована)', {
                linearEntries: linEntries.length,
                cascadeEntries: casEntries.length,
                linearInTop,
                topN,
            });
            opts.trace?.pass?.('linearShelfEntries', linEntries.length);
        }
        finalizeShelfScores(finalShelf, 'body', { stashRawScore: true });

        return { shelf: finalShelf, top, topOutline, topHeading, topHeadingForExtraction, topBookName, topOutlinePath };
    }

    // ── Body sub-step 2: Fetch page text ──────────────────────────────────

    private async bodyFetchPage(
        top: BodyMatch,
        topOutline: OutlineMatch | null,
        topHeading: string,
        topHeadingForExtraction: string | undefined,
        topBookName: string,
        topOutlinePath: string,
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        qs: QueryState, // [Э3.1] состояние запроса
        searchPath: 'body' | 'domain' = 'body', // [FIX P2-15 / OVERHAUL] метка режима — больше не хардкод
    ): Promise<{ pageText: string | null; pdfFile: TFile | null; transFile: TFile | null; allPages: number[] }> {
        qs.execution?.check();
        const debug = DebugLogger.lib;
        const maxChars = opts.deep?.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;

        if (!this.host.pdfHelper.isAvailable()) this.host.pdfHelper.reconnect();
        if (!this.host.pdfHelper.isAvailable()) {
            debug.warn('bodyFetchPage: pdfHelper not available');
            this.host.shelfAssembly.pushBodyFallbackHit(bundle, {
                bookName: topBookName, outlinePath: topOutlinePath,
                heading: topHeading, text: top.snippet, page: top.page,
                pdfPath: top.pdfPath,
            }, qs);
            // [BUGFIX TLR-6] Fixed missing await.
            const allPages = await awaitSearch(qs.execution, () => (async () => {
                const pdfF = this.host.resolvePdfFileCached(top.pdfPath, top.transFilePath);
                if (!(pdfF instanceof TFile)) return [top.page];
                const transF = await awaitSearch(qs.execution, () => this.host.pdfHelper.findTranslationFile(pdfF, qs.execution));
                if (!transF) return [top.page];
                // [FIX-0.4] getAvailablePages is now async (content fallback awaits cachedRead).
                const ap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(transF, qs.execution));
                return ap.length > 0 ? ap : [top.page];
            })());
            return { pageText: null, pdfFile: null, transFile: null, allPages };
        }

        const pdfFile = this.host.resolvePdfFile(top.pdfPath, top.transFilePath);
        if (!(pdfFile instanceof TFile)) {
            debug.warn('bodyFetchPage: pdfFile not found', { pdfPath: top.pdfPath });
            this.host.shelfAssembly.pushBodyFallbackHit(bundle, {
                bookName: topBookName, outlinePath: topOutlinePath,
                heading: topHeading, text: top.snippet, page: top.page,
                pdfPath: top.pdfPath,
            }, qs);
            return { pageText: null, pdfFile: null, transFile: null, allPages: [top.page] };
        }

        const transFile = await awaitSearch(qs.execution, () => this.host.pdfHelper.findTranslationFile(pdfFile, qs.execution));
        if (!transFile) {
            debug.warn('bodyFetchPage: transFile not found');
            this.host.shelfAssembly.pushBodyFallbackHit(bundle, {
                bookName: topBookName, outlinePath: topOutlinePath,
                heading: topHeading, text: top.snippet, page: top.page,
                pdfPath: top.pdfPath,
            }, qs);
            return { pageText: null, pdfFile, transFile: null, allPages: [top.page] };
        }

        const pageText = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(transFile, top.page, pdfFile, topHeadingForExtraction, undefined, qs.execution));
        if (!pageText) {
            debug.warn('bodyFetchPage: pageText empty', { page: top.page });
            this.host.shelfAssembly.pushBodyFallbackHit(bundle, {
                bookName: topBookName, outlinePath: topOutlinePath,
                heading: topHeading, text: top.snippet, page: top.page,
                pdfPath: top.pdfPath,
            }, qs);
            return { pageText: null, pdfFile, transFile, allPages: [top.page] };
        }

        // [FIX-0.4] getAvailablePages is now async; convert IIFE to async.
        const allPages = await awaitSearch(qs.execution, () => (async () => {
            const ap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(transFile, qs.execution));
            return ap.length > 0 ? ap : [top.page];
        })());

        const clippedText = this.host.clip(pageText, maxChars);
        const finalText = `${top.snippet}\n\n[Полная страница стр. ${top.page}]\n${clippedText}`;
        bundle.hits.push({
            noteName: topBookName, filePath: topOutlinePath, heading: topHeading,
            text: finalText, source: 'pdf', pdfName: top.pdfPath, pdfPage: top.page,
            rawCite: this.host.makeCiteWithAlias(top.pdfPath, top.page),
            tags: this.host.readTagsByPath(topOutlinePath),
        });
        bundle.source = 'library';
        // [FIX P2-15 = NEW-5 / OVERHAUL] Было: хардкод 'body' — затирал
        // 'domain'-метку, поставленную tryBodyFallback:298. Телеметрия
        // режима выдачи теперь сходится с бейджем продолжения (курсор).
        bundle.searchPath = searchPath;

        return { pageText: finalText, pdfFile, transFile, allPages };
    }

    // ── Body sub-step 3: Build cursor + finalize ──────────────────────────

    /**
     * [TASK 16 / F2 — AUDIT C-2] Страницы главы для availablePages body-курсора.
     *
     * Правила (паритет gatherBodyChapterSwitch / deep-пути):
     *   1. Глава резолвнута (from < to): [from..to] ∩ avail — окно главы;
     *      пустое пересечение (стюранный outline) — якорная страница.
     *   2. Без outline, но файл — СТАТЬЯ (kindCache, прогрев kindWarmup):
     *      весь файл — статья и есть «глава» (глубокий путь даёт article-chunk
     *      того же масштаба, ARTICLE_CHUNK_SIZE = 15).
     *   3. Без outline и kind неизвестен/книга — только якорная страница:
     *      книга без outline больше НЕ разворачивается в «главу-на-всю-книгу»
     *      (F4 делает её записи постраничными — то же решение на уровне полки).
     *      Continue не ломается: hasMoreInBook/bookPages ведут за пределы.
     */
    private clampCursorPagesToChapter(
        availPages: number[],
        from: number,
        to: number,
        anchorPage: number,
        outlinePath: string,
    ): number[] {
        const hasChapter = Number.isFinite(from) && Number.isFinite(to) && to > from;
        if (hasChapter) {
            const inRange = availPages.filter(p => p >= from && p <= to);
            if (inRange.length > 0) return inRange;
            return [anchorPage];
        }
        const kind = this.host.kindCache.get(outlinePath)?.kind;
        if (kind === 'article') return availPages; // файл-статья = единица чтения
        return [anchorPage];
    }

    private bodyBuildCursor(
        top: BodyMatch,
        topOutline: OutlineMatch | null,
        topHeading: string,
        topBookName: string,
        topOutlinePath: string,
        shelf: ShelfEntry[],
        pageResult: { pageText: string | null; pdfFile: TFile | null; transFile: TFile | null; allPages: number[] },
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        concepts: Concept[] = [],
        searchPath: 'body' | 'domain' = 'body', // [W-5 / B-9 / Э1.7] domain-метка из executeDomainScopedBodySearch
    ): LibraryBundle {
        opts.execution?.check();
        const debug = DebugLogger.lib;

        // [Phase 3.2 / B8 FIX] Populate mainConcept / additionalConcepts / secondaryWords
        // from current concepts — same as deepExtractPage cursor. Previously these
        // fields were missing → PR-29 cross-book references silently didn't work
        // for body-search hits.
        const mainConcept = concepts
            .filter(isMainConcept)
            .map(c => ({
                terms: c.terms, source: c.source, class: c.class,
                weight: c.weight, synonyms: c.synonyms, isPrevious: (c as any).isPrevious,
            }));
        const additionalConcepts = concepts
            .filter(c => !isMainConcept(c))
            .map(c => ({
                terms: c.terms, source: c.source, class: c.class,
                weight: c.weight, synonyms: c.synonyms, isPrevious: (c as any).isPrevious,
            }));

        // [TASK 16 / F2 — AUDIT C-2] availablePages body-курсора = страницы
        // ГЛАВЫ, а не всей книги (паритет gatherBodyChapterSwitch/deep-пути):
        // eager/фоновая карта, футер «стр. X из N», список страниц в промпте
        // LLM и searchWithinChapter читают ИМЕННО availablePages — вся книга
        // здесь давала «eager-карту сразу на всю книгу» (главный симптом
        // владельца). hasMoreInBook считается по СТРАНИЦАМ КНИГИ (allPages) —
        // Continue за пределами главы идёт через bookPages (stepLoadPage),
        // навигация не ломается; beyond-переходы поддерживает
        // originalChapterPages (шот на первом выходе за главу).
        const chapterFrom = top.chapterEvidence?.from ?? topOutline?.chapterFrom ?? top.page;
        const chapterTo = top.chapterEvidence?.to ?? topOutline?.chapterTo ?? top.page;
        const chapterAvailPages = top.chapterEvidence
            ? pageResult.allPages.filter(p => p >= chapterFrom && p <= chapterTo)
            : this.clampCursorPagesToChapter(pageResult.allPages, chapterFrom, chapterTo, top.page, topOutlinePath);
        if (chapterAvailPages.length === 0) chapterAvailPages.push(top.page);

        bundle.cursor = {
            outlinePath: topOutlinePath,
            pdfLinktext: top.pdfPath,
            pdfPath: pageResult.pdfFile?.path ?? top.pdfPath,
            chapterFrom,
            chapterTo,
            availablePages: chapterAvailPages,
            currentPage: top.page,
            rawCite: this.host.makeCiteWithAlias(top.pdfPath, top.page),
            heading: topHeading,
            bookName: topBookName,
            shelf, currentIndex: 0,
            kind: topOutline ? 'book' : 'article',
            articleChunkIndex: 0,
            cursorId: newCursorId(), cursorVersion: LIBRARY_CURSOR_VERSION,
            beyondChapter: false,
            // [FIX P3-31 / OVERHAUL] Было: allPages.length > 1 — счётчик
            // учитывал страницы ДО текущей: матч на последней странице книги
            // давал один «пустой» Continue перед end-of-book. Теперь честный
            // вопрос: есть ли страницы ПОСЛЕ текущей.
            hasMoreInBook: pageResult.allPages.some(p => p > top.page),
            isBodyShelf: true,
            bookSearch: opts.bookSearch ? true : undefined,
            searchPath, // [W-5 / B-9 / Э1.7] было: хардкод 'body' (в domain-режиме — ложная метка)
            outlineTags: this.host.readTagsByPath(topOutlinePath),
            // [Phase 3.2 / B8 FIX] Concept context — was missing.
            mainConcept: mainConcept.length > 0 ? mainConcept : undefined,
            additionalConcepts: additionalConcepts.length > 0 ? additionalConcepts : undefined,
            secondaryWords: [],
        };

        debug.info('gatherDeepFromBodyMatches: complete', {
            matchesCount: shelf.length, topPage: top.page,
            shelfSize: shelf.length, textChars: pageResult.pageText?.length ?? 0,
            outlineResolved: !!topOutline, outlineHeading: topOutline?.heading,
        });

        return bundle;
    }


    // ── Кластер C: UI-вход переключения на body-shelf entry ─────────────────

    /**
     * [NEW] Переключение на body-shelf entry (из TranslationIndex).
     *
     * Shelf entries уже имеют pdfLinktext+page (lazy уже резолвнуты на этапе
     * gatherDeepFromBodyMatches). Просто fetch'им страницу и обновляем cursor.
     */
    public async gatherBodySwitchToIndex(
        cursor: LibraryCursor,
        targetIndex: number,
        opts: LibraryDeepOptions = {},
        qs: QueryState = this.host.newQueryState(), // [Э3.1] отдельный вход из UI: свежее состояние
    ): Promise<LibraryBundle> {
        qs.execution?.check();
        const debug = DebugLogger.lib;
        const bundle: LibraryBundle = { note: null, hits: [], source: 'none', cursor };

        if (!cursor.shelf || targetIndex < 0 || targetIndex >= cursor.shelf.length) {
            debug.warn('gatherBodySwitchToIndex: invalid targetIndex', { targetIndex });
            // [C-19 FIX] Set navStatus + Notice вместо silent return.
            bundle.navStatus = 'cursor-pdf-unavailable';
            return bundle;
        }

        const shelf = cursor.shelf.map(s => ({ ...s }));
        const target = shelf[targetIndex];

        if (!target.pdfLinktext || target.page === undefined) {
            debug.warn('gatherBodySwitchToIndex: missing pdfLinktext/page', { target });
            // [C-19 FIX] Set navStatus вместо silent return.
            bundle.navStatus = 'cursor-pdf-unavailable';
            return bundle;
        }

        if (!this.host.pdfHelper.isAvailable()) this.host.pdfHelper.reconnect();
        if (!this.host.pdfHelper.isAvailable()) {
            debug.warn('gatherBodySwitchToIndex: pdfHelper not available');
            // [C-19 FIX] Set navStatus для UI badge.
            bundle.navStatus = 'cursor-pdf-unavailable';
            return bundle;
        }

        // [STREAMLINE-6] Раньше getFirstLinkpathDest fail'ил для basename-овых
        // pdfLinktext. Теперь — используем resolvePdfFile с 4 стратегиями.
        // [FIX performance] Use resolvePdfFileCached (was: this.host.resolvePdfFile — uncached,
        // O(n) scan of all vault files on every body-shelf switch, 5-15 sec for large vaults).
        const pdfFile = this.host.resolvePdfFileCached(target.pdfLinktext, target.outlinePath);
        if (!(pdfFile instanceof TFile)) {
            debug.warn('gatherBodySwitchToIndex: pdfFile not found (all strategies failed)', { pdfPath: target.pdfLinktext });
            const fallbackText = target.matchedTerms?.length
                ? `[Body match · совпало терминов: ${target.matchedTerms.length}]\n\nСтраница ${target.page} из ${target.bookName}. PDF не резолвится.`
                : `Страница ${target.page} из ${target.bookName}. PDF не резолвится.`;
            this.host.shelfAssembly.pushBodyFallbackHit(bundle, {
                bookName: target.bookName, outlinePath: target.outlinePath,
                heading: target.heading, text: fallbackText, page: target.page,
                pdfPath: target.pdfLinktext,
                existingRawCite: target.rawCite,
            }, qs);
            target.visited = true;
            bundle.cursor = { ...cursor, shelf, currentIndex: targetIndex };
            return bundle;
        }

        const transFile = await awaitSearch(qs.execution, () => this.host.pdfHelper.findTranslationFile(pdfFile, qs.execution, target.transFilePath));
        if (!transFile) {
            debug.warn('gatherBodySwitchToIndex: transFile not found', { pdfPath: pdfFile.path, targetIndex, page: target.page });
            // [C-19 FIX] Set navStatus для UI badge.
            bundle.navStatus = 'cursor-translation-missing';
            return bundle;
        }

        // [PDF-FIX-6] Передаём target.heading для semantic extraction.
        // [PHASE 2.4] headingForExtraction отбрасывает fake body-match heading.
        const pageText = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(
            transFile, target.page, pdfFile, this.host.headingForExtraction(target.heading),
         undefined, qs.execution));
        if (!pageText) {
            debug.warn('gatherBodySwitchToIndex: pageText empty', { page: target.page, pdfPath: pdfFile.path, translationPath: transFile.path, heading: target.heading, targetIndex });
            // [C-19 FIX] Set navStatus + fallback hit (как bodyFetchPage).
            bundle.navStatus = 'cursor-translation-page-empty';
            this.host.shelfAssembly.pushBodyFallbackHit(bundle, {
                bookName: target.bookName, outlinePath: target.outlinePath,
                heading: target.heading,
                text: `Страница ${target.page} из ${target.bookName}. Перевод страницы пуст или повреждён.`,
                page: target.page,
                pdfPath: target.pdfLinktext,
                existingRawCite: target.rawCite,
            }, qs);
            bundle.cursor = { ...cursor, shelf, currentIndex: targetIndex };
            return bundle;
        }

        const maxChars = opts.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;
        const clippedText = this.host.clip(pageText, maxChars);

        bundle.hits.push({
            noteName: target.bookName,
            filePath: target.outlinePath,
            heading: target.heading,
            text: clippedText,
            source: 'pdf',
            pdfName: target.pdfLinktext,
            pdfPage: target.page,
            rawCite: target.rawCite || this.host.makeCiteWithAlias(target.pdfLinktext, target.page),
            // [PHASE 1 / prompt-system] Теги источника для multi-source prompt routing.
            tags: this.host.readTagsByPath(target.outlinePath),
        });
        bundle.source = 'library';

        // Mark visited
        target.visited = true;
        target.currentPage = target.page;
        const oldCurrent = shelf[cursor.currentIndex];
        if (oldCurrent) oldCurrent.visited = true;

        // [TASK 16 / F2] Границы главы записи — до литерала курсора (окно
        // availablePages ниже фильтруется по ним).
        const switchChapterFrom = target.pageFrom ?? target.page;
        const switchChapterTo = target.pageTo ?? target.page;

        bundle.cursor = {
            ...cursor,
            // [FIX P2-16 / OVERHAUL] Ротация cursorId + сброс beyondChapter:
            // спред наследовал старый id и флаг beyondChapter со всеми его
            // последствиями (осиротевшая полка у подписчиков expansionReady,
            // «пустой» Continue из-за унаследованного willBeyond-ветки).
            // Родственные пути ротируют (gatherBodyChapterSwitch:1328,
            // switchBuildResult: CursorNavigator:388, bodyBuildCursor:967) —
            // этот метод был единственным исключением. Работает в паре с
            // P1-3 (anti-staleness по ссылке — id-гейты подписчиков
            // дополнительно различают свитчи).
            cursorId: newCursorId(), cursorVersion: LIBRARY_CURSOR_VERSION,
            beyondChapter: false,
            originalChapterPages: undefined,
            shelf,
            currentIndex: targetIndex,
            outlinePath: target.outlinePath,
            pdfLinktext: target.pdfLinktext,
            pdfPath: pdfFile.path,
            currentPage: target.page,
            // [Phase 3.1 / BS-24+25 FIX] Compute getAvailablePages once, reuse for
            // both availablePages and hasMoreInBook (was 2 separate calls).
            // [FIX-0.4] getAvailablePages is now async; convert spread IIFE to async.
            // [TASK 16 / F2 — AUDIT C-2] Прежде здесь клались ВСЕ доступные
            // страницы книги (комментарий «[AUDIT P1-3] Брать все
            // availablePages PDF») — единственный switch-путь с whole-book
            // availablePages. Потребители (eager/фоновая карта, футер, промпт
            // LLM, searchWithinChapter, фолбэк «Вся глава») читают
            // availablePages → карта разворачивалась на всю книгу. Теперь —
            // окно главы записи ([pageFrom..pageTo] ∩ avail, паритет
            // gatherBodyChapterSwitch); hasMoreInBook остаётся по страницам
            // КНИГИ — Continue за главу работает (bookPages в stepLoadPage).
            ...(await awaitSearch(qs.execution, () => (async () => {
                const ap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(transFile, qs.execution));
                const pages = ap.length > 0 ? ap : [target.page];
                const inChapter = pages.filter(
                    p => p >= switchChapterFrom && p <= switchChapterTo,
                );
                return {
                    availablePages: inChapter.length > 0 ? inChapter : [target.page],
                    hasMoreInBook: ap.some(p => p > (target.pageTo ?? target.page)),
                };
            })())),
            chapterFrom: switchChapterFrom,
            chapterTo: switchChapterTo,
            heading: target.heading,
            bookName: target.bookName,
            rawCite: target.rawCite || this.host.makeCiteWithAlias(target.pdfLinktext, target.page),
            isBodyShelf: false,  // [FIX body-shelf-switch] After switching to a specific shelf entry,
                                 // treat as regular chapter — continuation goes through stepInBook, not stepInBodyShelf.
            searchPath: 'body',  // Keep 'body' for badge display.
            mainConcept: cursor.mainConcept,
            additionalConcepts: cursor.additionalConcepts,
            // [A5 FIX] secondaryWords — накапливаются (PR-21), ограничиваем last 5.
            secondaryWords: cursor.secondaryWords
                ? cursor.secondaryWords.slice(-5)
                : undefined,
        };

        this.appendChapterSupport(bundle, target.chapterEvidence, target);

        debug.info('gatherBodySwitchToIndex: complete', {
            book: target.bookName,
            page: target.page,
            textChars: clippedText.length,
        });

        return bundle;
    }

    // ── Кластер C: C2 gatherBodyChapterSwitch (волна 11) ───────────────────

    /**
     * [ВОЛНА 11 / SHELF-CTX-BODY] Переключение на body-качественную запись
     * НЕ-body курсора (deep-полка: доменный раунд 2 расширенного пасса и
     * будущие body-каналы): контекст ГЛАВЫ по СОБСТВЕННЫМ данным записи.
     *
     * Зачем: прежний путь (CursorNavigator.gatherSwitchBook) выводит PDF-ссылку
     * и границы главы заново из outline-заметки, а `page` body-записи — страница
     * МЭТЧА (середина главы): приоритеты 0–3 chapterPageRange (page ===) не
     * матчатся → priority 4 (linktext) ведёт в ПЕРВУЮ главу PDF; при неудаче
     * резолва — useOutlineNoteAsFallback («ответ только по outline-заметке»).
     * Источник истины записи: transFilePath (translation-файл, который
     * body-движок уже читал — источник сниппета в tooltip) + pageFrom/pageTo
     * (глава из outline-резолва). Маршрутизацию выполняет делегат
     * LibraryRetriever.gatherSwitchToShelfIndex (LR-1).
     *
     * Форма результата — switchBuildResult: hit из перевода ГЛАВЫ + курсор с
     * availablePages = chapterPages (follow-up поиск searchWithinChapter идёт
     * по переводу этой главы). Отказ (нет transFile / все страницы пусты) —
     * прежний последний рубеж useOutlineNoteAsFallback (A-4/A-5).
     */
    public async gatherBodyChapterSwitch(
        cursor: LibraryCursor,
        targetIndex: number,
        opts: LibraryDeepOptions = {},
    ): Promise<LibraryBundle> {
        const debug = DebugLogger.lib;
        const bundle: LibraryBundle = { note: null, hits: [], source: 'none', cursor };

        if (!cursor.shelf || targetIndex < 0 || targetIndex >= cursor.shelf.length) {
            debug?.warn?.('gatherBodyChapterSwitch: invalid targetIndex', { targetIndex });
            return bundle;
        }

        const shelf = cursor.shelf.map(s => ({ ...s }));
        const target = shelf[targetIndex];

        // Источник истины — путь translation-файла из САМОЙ записи (RT-2/BC-3).
        if (!target.transFilePath) {
            debug?.warn?.('gatherBodyChapterSwitch: entry without transFilePath', {
                heading: target.heading.slice(0, 50),
            });
            return this.useOutlineNoteAsFallback(target, null, opts, bundle, shelf, cursor, targetIndex);
        }

        let transFile: TFile | null = null;
        try {
            const f = this.host.app.vault.getAbstractFileByPath(target.transFilePath);
            if (f instanceof TFile) transFile = f;
        } catch { /* non-fatal: невалидный путь записи → фолбэк ниже (A-10) */ }

        // PDF — для цитат/курсора/айди; при неудаче загрузка НЕ гейтится (A-6):
        // getTranslationForPage резолвит PDF сам из frontmatter перевода.
        let pdfFile: TFile | null = null;
        try {
            if (target.pdfLinktext) {
                pdfFile = this.host.resolvePdfFileCached(target.pdfLinktext, target.outlinePath);
            }
        } catch { /* non-fatal */ }
        if (!(pdfFile instanceof TFile)) pdfFile = null;
        if (pdfFile) {
            const resolved = await awaitSearch(opts.execution, () => this.host.pdfHelper.findTranslationFile(pdfFile!, opts.execution, target.transFilePath));
            if (resolved) transFile = resolved;
        }
        if (!transFile) {
            debug?.warn?.('gatherBodyChapterSwitch: transFile missing', { path: target.transFilePath });
            return this.useOutlineNoteAsFallback(target, null, opts, bundle, shelf, cursor, targetIndex);
        }


        // Диапазон главы — из записи (outline-резолв body-канала), кламп
        // MAX_CHAPTER_SPAN — тот же предел, что у outline-пути (A-7).
        const from = Math.max(1, target.pageFrom ?? target.page ?? 1);
        const rawTo = Math.max(target.pageTo ?? target.page ?? from, from);
        const to = Math.min(rawTo, from + this.host.MAX_CHAPTER_SPAN);
        const chapterPages: number[] = [];
        for (let p = from; p <= to; p++) chapterPages.push(p);

        // Первая непустая страница главы (семантика switchResolveChapter).
        // Ошибка чтения (A-10) — non-fatal: честный outline-фолбэк, движок жив.
        let firstPage = chapterPages[0];
        let pageText: string | null = null;
        try {
            for (const p of chapterPages) {
                const txt = await this.host.pdfHelper.getTranslationForPage(
                    transFile, p, pdfFile ?? undefined, this.host.headingForExtraction(target.heading),
                );
                if (txt && txt.trim()) { firstPage = p; pageText = txt; break; }
            }
        } catch (e) {
            debug?.warn?.('gatherBodyChapterSwitch: page fetch failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
            return this.useOutlineNoteAsFallback(target, null, opts, bundle, shelf, cursor, targetIndex);
        }
        if (!pageText) {
            debug?.warn?.('gatherBodyChapterSwitch: all chapter pages empty', { from, to });
            return this.useOutlineNoteAsFallback(target, null, opts, bundle, shelf, cursor, targetIndex);
        }

        // [Паритет switchResolveChapter] additionalConcepts → лучшие страницы
        // внутри главы (до 3 дополнительных страниц с additional-термами, A-9).
        if (pdfFile && cursor.additionalConcepts && cursor.additionalConcepts.length > 0 && chapterPages.length > 1) {
            try {
                const additionalTerms = cursor.additionalConcepts.flatMap(c => c.terms);
                if (additionalTerms.length > 0) {
                    const bestPages = await this.host.deep.findBestPagesForTerms(
                        transFile, chapterPages, additionalTerms, pdfFile, target.heading,
                    );
                    const additionalPages = bestPages.filter(p => p !== firstPage);
                    if (additionalPages.length > 0) {
                        const pageTextMap = await this.host.pdfHelper.getTranslationForPages(
                            transFile, [firstPage, ...additionalPages].sort((a, b) => a - b), pdfFile, target.heading,
                        );
                        const parts: string[] = [];
                        for (const p of [firstPage, ...additionalPages].sort((a, b) => a - b)) {
                            const txt = pageTextMap.get(p);
                            if (!txt || !txt.trim()) continue;
                            parts.push(`--- стр. ${p} ---\n${txt}`);
                        }
                        if (parts.length > 0) {
                            pageText = parts.join('\n\n');
                            debug?.info?.('gatherBodyChapterSwitch: additional pages loaded', {
                                firstPage, additionalPages,
                            });
                        }
                    }
                }
            } catch { /* non-fatal: additional-дозагрузка не валит главу (A-10) */ }
        }

        const maxChars = opts.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;
        const clippedText = this.host.clip(pageText, maxChars);
        const rawCite = target.rawCite
            || this.host.makeCiteWithAlias(target.pdfLinktext ?? target.transFilePath, firstPage);

        bundle.hits.push({
            noteName: target.bookName,
            filePath: target.outlinePath,
            heading: target.heading,
            text: clippedText,
            source: 'pdf',
            pdfName: target.pdfLinktext,
            pdfPage: firstPage,
            rawCite,
            // [PHASE 1 / prompt-system] Теги источника для multi-source routing.
            tags: this.host.readTagsByPath(target.outlinePath),
        });
        bundle.source = 'library';
        if (!bundle.searchPath) bundle.searchPath = 'body';

        // Пометки записи — как у switchBuildResult (глава загружена целиком).
        target.visited = true;
        target.currentPage = firstPage;
        target.pageFrom = from;
        target.pageTo = to;
        target.pageCount = chapterPages.length;

        const oldCurrent = shelf[cursor.currentIndex];
        if (oldCurrent) oldCurrent.visited = true;

        let hasMoreInBook = false;
        try {
            const ap = await this.host.pdfHelper.getAvailablePages(transFile);
            hasMoreInBook = ap.some(p => p > to);
        } catch { /* non-fatal */ }

        bundle.cursor = {
            ...cursor,
            shelf,
            currentIndex: targetIndex,
            outlinePath: target.outlinePath,
            pdfLinktext: target.pdfLinktext ?? '',
            pdfPath: pdfFile?.path ?? target.pdfLinktext ?? target.transFilePath,
            chapterFrom: from,
            chapterTo: to,
            availablePages: chapterPages,
            currentPage: firstPage,
            rawCite,
            heading: target.heading,
            bookName: target.bookName,
            kind: (target.kind === 'article' ? 'article' : 'book') as 'book' | 'article',
            articleChunkIndex: 0,
            cursorId: newCursorId(),
            cursorVersion: LIBRARY_CURSOR_VERSION,
            beyondChapter: false,
            hasMoreInBook,
            // [TAIL-LR-2 паритет] Свежее navigation-состояние для новой главы:
            // метки предыдущего cursor-режима не утекают в gatherContinue.
            isBodyShelf: false,
            isObsidianSearch: false,
            navNote: undefined,
            outlineTags: this.host.readTagsByPath(target.outlinePath),
            mainConcept: cursor.mainConcept,
            additionalConcepts: cursor.additionalConcepts,
            secondaryWords: cursor.secondaryWords,
            // [C-16 паритет] searchPath — 'body': глава пришла из body-канала
            // (раунд 2 расширенного пасса) — бейдж пути выдачи честный.
            searchPath: 'body',
        };

        this.appendChapterSupport(bundle, target.chapterEvidence, target);

        debug?.info?.('gatherBodyChapterSwitch: complete', {
            book: target.bookName,
            heading: target.heading.slice(0, 50),
            from, to, firstPage,
            textChars: clippedText.length,
        });

        return bundle;
    }

}

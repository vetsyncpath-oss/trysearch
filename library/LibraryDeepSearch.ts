import { qualityRank, assessRetrieval, searchRequirements, compareEvidencePriority } from './RetrievalQuality';
import { awaitSearch } from './SearchExecution';
// ============================================================================
//  LibraryDeepSearch.ts — [Э3.3 / модуль 8 карты §5.1] Deep-контур:
//  5-шаговый конвейер (score → find link → body confirm → resolve
//  chapter/shelf → extract page) поверх кандидатами после фильтров.
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   in : ось 2 (`deepMode`); контент-ось 5 (структура концептов main/
//        additional — C-2 инверсия весов подтверждения); состояние кешей
//        (ось 7 — contentCache/переводы).
//   out: финальный бандл с окном страниц [p−2, p+2]-класса (B-6;
//        [R6 / P0-c] окно подтверждения ±10-класса [p−5, p+4] сужено до
//        ±2 — см. deepBodyConfirmation);
//        аварийный выход в ObsidianFallback при отсутствии перевода/PDF.
//   рёбра: фасад gatherInner → gatherDeep; BodyContour ←
//        deepBodyConfirmation; CursorNavigator ← переключение книги;
//        ShelfAssembly ← chapterPageRange; ExtendedPass ← runBodyFallback.
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { wbContainsStem, cleanHeadingForScoring, stripPdfWikilinks, scorePageForTerms, buildMatchContextExcerpt } from '../TextUtils';
import { TranslationIndex, BodyConfirmer } from './BodySearch';
import { isMainConcept, isLowConfidenceMainAnchor } from '../concepts/ConceptBuilder';
import type { Concept } from '../concepts/ConceptBuilder';
import type { BodySearchCache } from './BodySearchCache';
import type { LibraryBundle, LibraryCursor, ShelfEntry, LibraryGatherOptions, Candidate } from './LibraryRetrieverTypes';
import { LIBRARY_CURSOR_VERSION, newCursorId } from './LibraryRetrieverTypes';
import { buildHeadingChain, extractHeadingsWithPages } from './LibraryOutlineIndex';
import { computeMatchedTerms, markTopMatches, clip, noteName } from './LibraryScoring';
import type { QueryState, DeferredPassCtx } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

// DeepSearch state interface (shared across gatherDeep 5 steps).
export interface DeepSearchState {
    opts: LibraryGatherOptions;
    candidates: Candidate[];
    scoreTokens: string[];
    bundle: LibraryBundle;
    concepts: Concept[];
    scored: Array<{ c: Candidate; s: number }>;
    link: { linktext: string; page: number; raw: string } | null;
    best: Candidate | null;
    contentCache: Map<string, string>;
    bodySnippet: string | undefined;
    bodyPageBoost: number | undefined;
    /**
     * [Волна 8 / SHELF-CONTEXT] Сниппеты body-подтверждения top-3 кандидатов
     * (ConfirmedHit.bodySnippet) по ключу «filePath::heading» — источник
     * matchExcerpt записей deep-полки в step 4. Победитель — среди ключей.
     */
    confirmedSnippets: Map<string, string>;
    /**
     * [Ф1c / Р5-3] Ключи «filePath::heading» записей, чья ЯКОРНАЯ страница
     * (ConfirmedHit.bodyPage) — список литературы (isLikelyReferences).
     * Дисплей-данные: бейдж на полке, скоринг/порядок не затрагивает
     * (решение Р5-3 — пометка без штрафа).
     */
    confirmedReferences: Set<string>;
    from: number;
    to: number;
    chapterPages: number[];
    kind: 'book' | 'article';
    articleChunkIndex: number | undefined;
    pdfFile: TFile | null;
    transFile: TFile | null;
    avail: Set<number>;
    availArr: number[];
    preSubheadingExtendedPages: number[];
    shelf: ShelfEntry[];
    currentIndex: number;
    pageToReturn: number;
    pageText: string | null;
    actualPagesReturned: number[];
    /** [Spec A2] True when additional word not found in chapter — for ChatView Notice */
    additionalNotFound?: boolean;
    }

export class LibraryDeepSearch {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * [UPDATED] Deep workflow с body confirmation.
     * После выбора top-1 кандидата с PDF-ссылкой, запускаем BodyConfirmer
     * для top-3 кандидатов — это пере-ранжирует их по body evidence.
     */
    public async gatherDeep(
        input: TFile | string,
        opts: LibraryGatherOptions,
        candidates: Candidate[],
        scoreTokens: string[],
        noteTags: string[],
        bundle: LibraryBundle,
        concepts: Concept[] = [],
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<LibraryBundle> {
        qs.execution?.check();
        if (opts.forceBook) candidates = candidates.filter(c => c.filePath === opts.forceBook);
        // [REFACTOR LR-1] gatherDeep broken into 5 sub-methods.
        // Each step mutates the shared DeepSearchState object.
        const debug = DebugLogger.lib;

        if (candidates.length === 0) {
            debug.info('deep: no candidates');
            if (concepts.length >= 1) {
                // [Ф3 / III.4.3] Вход gatherDeep — query-level точка цепочки
                // (базовая линия: domain/body без explosion; при unifiedExtendedPass=ON
                // — расширенный пасс первым, если ещё не пробовали).
                const chain = await awaitSearch(qs.execution, () => this.host.extendedPass.runQueryFallbackChain(concepts, opts, bundle, scoreTokens, 'gatherDeep-entry-no-candidates', qs));
                if (chain.extendedCandidates.length > 0) {
                    // Расширенный пасс дал кандидатов → deep-конвейер продолжается с ними.
                    candidates = chain.extendedCandidates;
                    if (!bundle.searchPath) bundle.searchPath = 'chapter-explosion';
                    debug.info('[Ф3] deep: расширенный пасс дал кандидаты', { count: candidates.length });
                } else if (chain.bodyBundle) {
                    return chain.bodyBundle;
                } else {
                    return bundle;
                }
            } else {
                return bundle;
            }
        }

        // Shared state across all steps.
        const state: DeepSearchState = {
            opts, candidates, scoreTokens, bundle, concepts,
            scored: [], link: null, best: null,
            contentCache: new Map(),
            bodySnippet: undefined, bodyPageBoost: undefined,
            confirmedSnippets: new Map(), // [Волна 8 / SHELF-CONTEXT]
            confirmedReferences: new Set(), // [Ф1c / Р5-3]
            from: 0, to: 0, chapterPages: [], kind: 'book' as const,
            articleChunkIndex: undefined,
            pdfFile: null, transFile: null, avail: new Set(), availArr: [],
            preSubheadingExtendedPages: [],
            shelf: [], currentIndex: -1,
            pageToReturn: 0, pageText: null, actualPagesReturned: [],
            additionalNotFound: false,
        };

        // Step 1: Score candidates with aliases boost.
        // [FIX NEW-1 / OVERHAUL] Мёртвая ветка deepScoreCandidates (state.
        // scored.length === 0 → return null // «caller handles Obsidian
        // search fallback») УДАЛЕНА — она лгала дважды: (а) после G0
        // candidates.length > 0 гарантирован; (б) caller (gatherDeep)
        // НИЧЕГО не обрабатывает по null. void-выов сознан: метод мутирует
        // state.scored на месте. При рефакторинге сигнала «убрать void»
        // никто больше не «оживит» фантомный fallback с дублем логики.
        void this.deepScoreCandidates(state, qs);

        // Step 2: Find PDF link — loop through candidates.
        const step2Result = await awaitSearch(qs.execution, () => this.deepFindPdfLink(state, qs));
        if (step2Result) return step2Result;  // early return (fallback)

        // Step 2.5: Body confirmation for top-3 candidates.
        await awaitSearch(qs.execution, () => this.deepBodyConfirmation(state, qs));

        // Steps 3+4: Resolve PDF + chapter range + build shelf.
        const step34Result = await awaitSearch(qs.execution, () => this.deepResolveChapterAndShelf(state, qs));
        if (step34Result) return step34Result;  // early return (fallback / switch book)

        // Step 5: Extract page content + build cursor.
        const result = await awaitSearch(qs.execution, () => this.deepExtractPage(state, qs));
        const proof = state.best?.originalBodyEvidence;
        if (proof?.status === 'confirmed' && (state.best?.parentCandidate ? proof.current?.() === true : proof.current?.() !== false) && state.best && state.link) {
            const proximityContext = { pages: proof.pages.map(p => ({page: p.page, text: p.snippet})),
                chapter: {from: proof.from, to: proof.to, verified: true} };
            for (const hit of result.hits) if (hit.filePath === state.best.filePath && hit.heading === state.best.heading) {
                hit.proximityContext = proximityContext;
                hit.headingRaw = state.best.headingRaw;
            }
            for (const page of proof.pages) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();
                if (proof.current?.() === false) break;

                if (result.hits.some(h => h.pdfName === state.link!.linktext && h.pdfPage === page.page
                    && h.text?.includes(page.snippet))) continue;
                result.hits.push({ noteName: state.best.noteName, filePath: state.best.filePath,
                    heading: state.best.heading, headingRaw: state.best.headingRaw, source: 'section', text: page.snippet, proximityContext,
                    pdfName: state.link.linktext, pdfPage: page.page,
                    rawCite: this.host.makeCiteWithAlias(state.link.linktext, page.page) });
            }
        }
        return result;
    }

    // ── Step 1: Score candidates with aliases-бустом ──────────────────────

    private deepScoreCandidates(state: DeepSearchState, qs: QueryState): LibraryBundle | null {
        qs.execution?.check(); // [Э3.1] qs
        const debug = DebugLogger.lib;
        const { candidates, bundle, concepts, opts } = state;

        const note = bundle.note;
        const noteAliases = note ? this.host.readAliases(note) : [];
        const noteBasename = note?.basename.toLowerCase() ?? '';

        state.scored = candidates.map(c => {
            let s = c.score;
            const headingLow = c.heading.toLowerCase();
            // [FIX-2.3 / Fix 6] Concept-level alias boost — 1 boost per concept
            // matched, regardless of how many aliases matched in heading.
            // Previously: 1.5× per alias → 2 aliases + basename = 4.5×,
            // 3 aliases + basename = 6.75× (alias-level inflation).
            // Now: 2.0× per concept matched (any alias) + 2.0× for basename (kept).
            // Max boost: 2.0 × N_concepts + 2.0 (basename) — predictable.
            if (noteBasename && headingLow.includes(noteBasename)) s *= 2;

            if (concepts && concepts.length > 0) {
                // [FIX-2.3] Concept-level boost — 1 boost per concept, regardless of aliases.
                // [ENGLISH-STEM-FIX] Use wbContainsStem instead of headingLow.includes(tl)
                // to handle English singular/plural (reticulocytes → reticulocyte) and
                // Russian inflections. Previously: "reticulocytes" (plural) did NOT match
                // heading "Reticulocyte" (singular) via simple includes().
                const conceptsMatched = concepts.filter(concept =>
                    concept.terms.some(t => {
                        const tl = t.toLowerCase();
                        return tl.length >= 3 && wbContainsStem(headingLow, tl);
                    })
                ).length;
                if (conceptsMatched > 0) {
                    // [FIX-P2-4] Cap at 3 concepts to prevent extreme boost (×16, ×32 for N≥4).
                    // Max boost: 2^3 = ×8 (reasonable, was ×16 for N=4, ×32 for N=5).
                    // [Ф6 / III.7.7 — perConceptEvidence] Экспоненциальный ×2^k УХОДИТ:
                    // линейный множитель с потолком (×1 + 1.4·k, k≤5, cap ×8) — единая
                    // шкала каскада. Флаг OFF → ×2^min(k,3) дословно (обратимость G6).
                    if (qs.se.perConceptEvidence === true) {
                        s *= Math.min(8, 1 + 1.4 * Math.min(conceptsMatched, 5));
                    } else {
                        s *= Math.pow(2.0, Math.min(conceptsMatched, 3));
                    }
                }
            } else {
                // [FIX-2.3] Backward compat: no concepts provided → use noteAliases (old behavior).
                for (const a of noteAliases) {
                    qs.execution?.check();

                    if (a.length >= 3 && headingLow.includes(a.toLowerCase())) s *= 1.5;
                }
            }
            return { c, s };
        });
        state.scored.sort((a, b) => compareEvidencePriority(a.c, b.c) || b.s - a.s);

        // [FIX-2.3] Debug log for concept-level alias boost.
        if (concepts && concepts.length > 0 && state.scored[0]) {
            const topHeading = state.scored[0].c.heading.toLowerCase();
            const conceptsMatched = concepts.filter(c =>
                c.terms.some(t => {
                    const tl = t.toLowerCase();
                    return tl.length >= 3 && wbContainsStem(topHeading, tl);
                })
            ).length;
            debug.info('deep: alias boosts applied (concept-level)', {
                heading: state.scored[0].c.heading.slice(0, 60),
                preScore: state.scored[0].c.score.toFixed(2),
                finalScore: state.scored[0].s.toFixed(2),
                conceptsMatched,
                // [Э0.1 / B-11] Фактический множитель той ветки, что применилась
                // выше: perConceptEvidence ON → min(8, 1+1.4·min(k,5)); OFF →
                // 2^min(k,3) (канал отката). Прежде печаталась только legacy 2^k.
                conceptBoostMultiplier: (qs.se.perConceptEvidence === true
                    ? Math.min(8, 1 + 1.4 * Math.min(conceptsMatched, 5))
                    : Math.pow(2.0, Math.min(conceptsMatched, 3))
                ).toFixed(2),
                basenameMatch: noteBasename ? topHeading.includes(noteBasename) : false,
            });
        }

        debug.info('deep: top candidate (pre-PDF-link-check)', {
            book: state.scored[0]?.c.noteName,
            heading: state.scored[0]?.c.heading.slice(0, 60),
            finalScore: state.scored[0]?.s.toFixed(2),
            conceptsCount: concepts.length,
        });

        if (state.scored.length === 0) {
            debug.info('deep: no Library Search candidates — конвейер вернёт пустой бандл (терминальный obsidian-слой сработает в gather-обёртке)');
            return null;
        }

        return null; // continue to step 2
    }

    // ── Step 2: extractPdfLink — перебираем кандидатов ────────────────────

    private async deepFindPdfLink(state: DeepSearchState, qs: QueryState): Promise<LibraryBundle | null> {
        qs.execution?.check(); // [Э3.1] qs
        const debug = DebugLogger.lib;
        const { opts, bundle, concepts, scored } = state;

        const triedCandidates = new Set<Candidate>();
        // [Phase 2 / v24] Track why each candidate was skipped — for diagnostic logging.
        const skipLog: Array<{ heading: string; reason: string; page?: number }> = [];

        candidateLoop:
        while (true) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!state.link || !state.best) {
                for (const { c } of scored) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    if (triedCandidates.has(c)) continue;
                    const candidateLink = await awaitSearch(qs.execution, () => this.host.extractPdfLink(
                        c.filePath, c.heading, c.headingRaw, state.contentCache
                    ));
                    if (candidateLink) {
                        // [Phase 2 / v24] Verify translation page is non-empty BEFORE accepting.
                        // Without this, candidate is accepted, then deepExtractPage fails with
                        // "pageText empty" → body search fallback (the bug we're fixing).
                        if (!this.host.ensurePdfHelper()) {
                            skipLog.push({ heading: c.heading.slice(0, 50), reason: 'pdf-plugin-not-ready' });
                            triedCandidates.add(c);
                            continue;
                        }
                        const pdfFileCheck = this.host.resolvePdfFileCached(candidateLink.linktext, c.filePath);
                        if (!(pdfFileCheck instanceof TFile)) {
                            skipLog.push({ heading: c.heading.slice(0, 50), reason: 'pdf-not-found', page: candidateLink.page });
                            triedCandidates.add(c);
                            continue;
                        }
                        const transFileCheck = await awaitSearch(qs.execution, () => this.host.pdfHelper.findTranslationFile(pdfFileCheck, qs.execution));
                        if (!transFileCheck) {
                            skipLog.push({ heading: c.heading.slice(0, 50), reason: 'no-translation-file', page: candidateLink.page });
                            triedCandidates.add(c);
                            continue;
                        }
                        // [Phase 2 / v24] Critical fix: verify actual page text is non-empty.
                        // Some translations are incomplete (only N pages translated out of 465+).
                        // Previously: candidate accepted with incomplete translation →
                        // deepExtractPage "pageText empty" → body search fallback.
                        // Now: skip candidate, try next one.
                        const proof = c.originalBodyEvidence;
                        const provenPages = proof?.status === 'confirmed' && proof.current?.() === true
                            ? proof.pages.map(p => p.page).filter(p => Number.isInteger(p) && p >= proof.from && p <= proof.to)
                            : [];
                        const pagesToTry = [...new Set([candidateLink.page, ...provenPages])];
                        let testPageText: string | null = null;
                        let selectedPage = candidateLink.page;
                        for (const page of pagesToTry) {
                            if (page !== candidateLink.page && proof?.current?.() !== true) break;
                            const text = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(
                                transFileCheck, page, pdfFileCheck,
                                page === candidateLink.page ? c.heading?.slice(0, 100) : undefined,
                             undefined, qs.execution));
                            if (page !== candidateLink.page && proof?.current?.() !== true) break;
                            if (text?.trim()) { testPageText = text; selectedPage = page; break; }
                        }
                        if (!testPageText || !testPageText.trim()) {
                            skipLog.push({ heading: c.heading.slice(0, 50), reason: 'page-text-empty', page: candidateLink.page });
                            debug.warn('deepFindPdfLink: candidate skipped — page text empty (incomplete translation)', {
                                heading: c.heading.slice(0, 50),
                                page: candidateLink.page,
                                pdfPath: pdfFileCheck.path,
                            });
                            triedCandidates.add(c);
                            continue;
                        }

                        // SUCCESS — candidate has PDF link + translation + non-empty page text
                        state.link = candidateLink;
                        state.best = c;
                        state.pdfFile = pdfFileCheck;
                        state.transFile = transFileCheck;
                        // [Phase 2 / v24] Cache pageText for deepExtractPage to avoid redundant load.
                        state.pageText = testPageText;
                        state.pageToReturn = selectedPage;
                        state.actualPagesReturned = [selectedPage];
                        if (selectedPage !== candidateLink.page) {
                            const current = (c as Candidate & { mapRescuePages?: number[] }).mapRescuePages ?? [];
                            (c as Candidate & { mapRescuePages?: number[] }).mapRescuePages = [...new Set([selectedPage, ...current])];
                        }
                        triedCandidates.add(c);
                        break;
                    }
                    skipLog.push({ heading: c.heading.slice(0, 50), reason: 'no-pdf-link' });
                    triedCandidates.add(c);
                }
                if (!state.link || !state.best) {
                    // [Phase 2 / v24] Diagnostic: log all skip reasons before fallback.
                    debug.info('deepFindPdfLink: all candidates skipped — fallback to body search', {
                        triedCount: skipLog.length,
                        reasons: skipLog.reduce((acc, s) => {
                            acc[s.reason] = (acc[s.reason] || 0) + 1;
                            return acc;
                        }, {} as Record<string, number>),
                        skipLog: skipLog.slice(0, 10),
                    });
                    if (concepts.length >= 1) {
                        debug.info('deep: no candidate has PDF link → TranslationIndex fallback', { conceptsCount: concepts.length });
                        // [Ф3 / III.4.3 — deep-recovery] runBodyFallback: расширенный
                        // пасс здесь семантически неверен — кандидаты есть, сломался резолв.
                        const bodyBundle = await awaitSearch(qs.execution, () => this.host.extendedPass.runBodyFallback(concepts, opts, bundle, state.scoreTokens, 'deepFindPdfLink-no-pdf-link', qs));
                        if (bodyBundle) return bodyBundle;
                    }
                    const maxChars = opts.deep?.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;
                    // sectionText may contain only the matching outline heading.
                    // Read each candidate note itself when no translation exists;
                    // final validation checks its real Markdown sections.
                    const maxNotes = Math.max(1, Math.min(opts.maxHits ?? this.host.DEFAULT_MAX_HITS ?? 5, 5));
                    const seenNotes = new Set<string>();
                    const initialHitCount = bundle.hits.length;
                    for (const { c } of scored.slice(0, maxNotes + 12)) {
                        qs.execution?.check();
                        if (bundle.hits.length - initialHitCount >= maxNotes) break;
                        if (seenNotes.has(c.filePath)) continue;
                        seenNotes.add(c.filePath);
                        await awaitSearch(qs.execution, () => this.host.bodyContour.appendOutlineNoteFallback(bundle, {
                            outlinePath: c.filePath, bookName: c.noteName, heading: c.heading,
                            headingRaw: c.headingRaw, score: c.score,
                        }, null, maxChars));
                    }
                    const topCandidate = scored[0]?.c;
                    if (!bundle.hits.length && topCandidate?.sectionText) {
                        bundle.hits.push({
                            noteName: topCandidate.noteName, filePath: topCandidate.filePath,
                            heading: topCandidate.heading, text: this.host.clip(topCandidate.sectionText, maxChars),
                            source: 'section',
                        });
                        bundle.source = 'library';
                    }
                    return bundle;
                }
            }

            // [Phase 2 / v24] Already-accepted candidate (state.link + state.best set above).
            // pdfFile + transFile already verified during acceptance — no need to re-check.
            break candidateLoop;
        }

        return null; // continue to step 2.5
    }

    // ── Step 2.5: Body confirmation для top-3 кандидатов ──────────────────

    private async deepBodyConfirmation(state: DeepSearchState, qs: QueryState): Promise<void> {
        qs.execution?.check();
        const debug = DebugLogger.lib;
        const { concepts, scored, candidates } = state;

        if (concepts.length === 0 || scored.length < 1) return;

        const topN = scored.slice(0, Math.min(3, scored.length));
        const libHits = topN.map(({ c }) => ({
            noteName: c.noteName, filePath: c.filePath, heading: c.heading,
            text: c.sectionText, source: 'section' as const,
            pdfName: undefined as string | undefined, pdfPage: undefined as number | undefined,
        }));

        const resolvedWithScore: Array<{ hit: typeof libHits[0] & { pdfName: string; pdfPage: number; rawCite: string }; originalScore: number }> = [];
        for (let i = 0; i < topN.length; i++) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const c = topN[i].c;
            let hitLink = null;
            // [PR-4 FIX Critical C-1] Используем state.link для i=0 ТОЛЬКО если
            // topN[0].c === state.best (один и тот же объект-кандидат).
            // После swap в deepFindPdfLink state.best может быть ДРУГИМ кандидатом
            // (не topN[0] по score) — если у topN[0] нет transFile. Без guard'а
            // libHits[0] (filePath от topN[0]) комбинируется с pdfName от state.link
            // (state.best) — "франкенштейн" → chapterPageRange(topN[0].filePath)
            // → findTranslationFile(topN[0].pdfPath) → null → "transFile not found
            // after body-confirmation swap" → body fallback.
            if (i === 0 && state.link && state.best && topN[0].c === state.best) {
                hitLink = state.link;
            } else {
                hitLink = await awaitSearch(qs.execution, () => this.host.extractPdfLink(c.filePath, c.heading, c.headingRaw, state.contentCache));
            }
            if (hitLink) {
                resolvedWithScore.push({
                    hit: { ...libHits[i], pdfName: hitLink.linktext, pdfPage: hitLink.page, rawCite: hitLink.raw },
                    originalScore: topN[i].s,
                });
            }
        }

        if (resolvedWithScore.length === 0) return;

        // [R6 / P0-c] Окно подтверждения body-подтверждения: ±10-класс
        // ([p−5, p+4], 10 страниц) → ±2 ([p−2, p+2], 5 страниц: buildPagesWindow
        // с pagesPerHit=5 даёт ровно [center−2 … center+2]). Границы глав
        // неточны на ±1–3 страницы (KH-6): окно 2 покрывает стык, не таща
        // чужой контент (TX3).
        let confirmed = await awaitSearch(qs.execution, () => this.host.bodyConfirmer.confirmHits(
            resolvedWithScore.map(r => r.hit), concepts, { pagesPerHit: 5, windowChars: 800, execution: qs.execution }
        ));

        confirmed = confirmed.map(hit => {
            const candidate = candidates.find(c => c.filePath === hit.filePath && c.heading === hit.heading);
            const proof = candidate?.originalBodyEvidence;
            if (proof?.status !== 'confirmed' || proof.current?.() === false || !proof.pages.length) return hit;
            const bestPage = proof.pages.find(p => proof.proximity?.pages.includes(p.page)) ?? proof.pages[0];
            return { ...hit, bodyBoost: Math.max(2, hit.bodyBoost),
                bodyPage: bestPage.page, bodySnippet: bestPage.snippet };
        });

        // [Волна 8 / SHELF-CONTEXT] Сниппеты ВСЕХ подтверждённых кандидатов —
        // в мапу для step 4 (записи deep-полки получат matchExcerpt в tooltip).
        // Победитель — в т.ч. (state.bodySnippet остаётся для текста ответа).
        for (const hit of confirmed) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (hit.bodySnippet) {
                state.confirmedSnippets.set(`${hit.filePath}::${hit.heading}`, hit.bodySnippet);
            }
            // [Ф1c / Р5-3] Пометка «якорь на странице литературы» — только
            // дисплей (бейдж на полке); скор/порядок не меняются.
            if (hit.isReferences) {
                state.confirmedReferences.add(`${hit.filePath}::${hit.heading}`);
            }
        }

        // Confirmation may reorder hits. Keep scores/evidence attached to source identity.
        const requirements = searchRequirements(concepts, qs);
        for (const hit of confirmed) {
            const candidate = candidates.find(c => c.filePath === hit.filePath && c.heading === hit.heading);
            if (!candidate || !hit.bodySnippet || !hit.bodyPage) continue;
            const quality = assessRetrieval(candidate.heading, hit.bodySnippet, requirements,
                qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '',
                { pages: [{page: hit.bodyPage, text: hit.bodySnippet}] });
            if (quality.status === 'direct' && qualityRank(quality) > qualityRank(candidate.retrievalQuality))
                candidate.retrievalQuality = quality;
        }
        const reranked = confirmed.flatMap(hit => {
            const original = resolvedWithScore.find(r => r.hit.filePath === hit.filePath && r.hit.heading === hit.heading);
            const candidate = candidates.find(c => c.filePath === hit.filePath && c.heading === hit.heading);
            if (!original || !candidate) return [];
            return [{ hit, candidate, originalScore: original.originalScore,
                quality: qualityRank(candidate.retrievalQuality),
                finalScore: original.originalScore * (qs.se.deepSearchConcentrationMode === true ? 1 : hit.bodyBoost) }];
        });
        reranked.sort((a, b) => compareEvidencePriority(a.candidate, b.candidate)
            || Number(b.hit.bodyBoost > 1) - Number(a.hit.bodyBoost > 1) || b.finalScore - a.finalScore);

        debug.info('deep: body confirmation done', {
            topBefore: topN[0]?.c.heading.slice(0, 50),
            topAfter: reranked[0]?.hit.heading.slice(0, 50),
            bodyBoost: reranked[0]?.hit.bodyBoost.toFixed(2),
        });

        // Concentration changes numerical scoring, never whether body evidence matters.
        const winner = reranked[0];
        // [V6 FIX] Если top-1 (state.best) имеет bodyBoost=1.0 (нет body match —
        // например, translation отсутствует) И другой кандидат имеет bodyBoost > 1.0 —
        // принудительно swap на кандидата с body match, даже если originalScore ниже.
        // Раньше: finalScore = originalScore * bodyBoost → Introduction(102*1.0=102) > ETTINGER(26*2.0=52)
        // → Introduction остаётся top → chapterPages пуст → body search.
        // Теперь: если top-1 не имеет translation (bodyBoost=1.0) → swap на первого с bodyBoost > 1.0.
        const currentBestBoost = reranked.find(r =>
            r.hit.filePath === state.best!.filePath && r.hit.heading === state.best!.heading
        )?.hit.bodyBoost ?? 1.0;

        let actualWinner = winner;
        if (currentBestBoost <= 1.0) {
            // Top-1 has no body match — find first candidate with bodyBoost > 1.0
            const withBodyMatch = reranked.find(r => r.hit.bodyBoost > 1.0 && winner
                && compareEvidencePriority(r.candidate, winner.candidate) <= 0);
            // [H-19 FIX] Allow same-file different-heading swap.
            // Раньше: filePath !== state.best.filePath — блокировал swap если
            // alternative в том же PDF но другая heading.
            if (withBodyMatch && (
                withBodyMatch.hit.filePath !== state.best!.filePath
                || withBodyMatch.hit.heading !== state.best!.heading
            )) {
                debug.info('deep: swapping top candidate — original has no translation, alternative has body match', {
                    originalHeading: state.best!.heading.slice(0, 50),
                    originalBoost: currentBestBoost.toFixed(2),
                    newHeading: withBodyMatch.hit.heading.slice(0, 50),
                    newBoost: withBodyMatch.hit.bodyBoost.toFixed(2),
                    newScore: withBodyMatch.finalScore.toFixed(2),
                });
                actualWinner = withBodyMatch;
            }
        }

        if (actualWinner && actualWinner.hit.bodyBoost > 1.0) {
            let bestUpdated = false;
            if (actualWinner.hit.filePath !== state.best!.filePath || actualWinner.hit.heading !== state.best!.heading) {
                const newBest = candidates.find(c =>
                    c.filePath === actualWinner.hit.filePath && c.heading === actualWinner.hit.heading
                );
                if (newBest) {
                    const newLink = await awaitSearch(qs.execution, () => this.host.extractPdfLink(
                        newBest.filePath, newBest.heading, newBest.headingRaw, state.contentCache
                    ));
                    if (newLink) {
                        state.best = newBest;
                        state.link = newLink;
                        state.pdfFile = null;
                        state.transFile = null;
                        // [S2-B / KH-5 — fix] «Франкенштейн»-swap: state.pageText,
                        // закешированный в deepFindPdfLink (:324) от СТАРОГО
                        // фаворита, не сбрасывался → safety-net deepExtractPage
                        // (:987→pageTextFallback→:1273+) склеивал текст старого
                        // фаворита с bodySnippet НОВОГО. Аудит остальных текстовых
                        // полей стейта: pdfFile/transFile — уже сброшены (TLR-3);
                        // bodySnippet/bodyPageBoost — обновляются ниже (:518-519);
                        // from/to/chapterPages/avail* — устанавливаются ТОЛЬКО в
                        // шаге 3+4 (после swap); confirmedSnippets — ключованы
                        // filePath::heading. pageTextFallback создаётся в
                        // deepExtractPage ПОСЛЕ swap — протухнуть не может.
                        // Downstream умеет в null (паттерн null-гвардов :524+):
                        // одно повторное кешированное извлечение на следующей стадии.
                        state.pageText = null;
                        bestUpdated = true;
                    }
                }
            } else {
                bestUpdated = true;
            }
            if (bestUpdated) {
                state.bodySnippet = actualWinner.hit.bodySnippet;
                state.bodyPageBoost = actualWinner.hit.bodyPage;
            }
        }
    }

    // ── Steps 3+4: Resolve PDF + chapter range + build shelf ──────────────

    private async deepResolveChapterAndShelf(state: DeepSearchState, qs: QueryState): Promise<LibraryBundle | null> {
        qs.execution?.check(); // [Э3.1] qs
        const debug = DebugLogger.lib;
        const { opts, bundle, concepts, best, link, scored } = state;

        // Step 3: Resolve chapter range
        // [BUGFIX LR-AUDIT-1] Guard against null pdfFile/transFile after TLR-3 reset.
        // After body-confirmation swap, state.pdfFile and state.transFile are null.
        // Re-resolve them here with proper null guards.
        const range = await awaitSearch(qs.execution, () => this.host.shelfAssembly.chapterPageRange(best!.filePath, link!, state.contentCache, best!.heading));
        const pdfFile = this.host.resolvePdfFileCached(link!.linktext, best!.filePath);
        if (!(pdfFile instanceof TFile)) {
            debug.warn('deep: pdfFile not resolved after body-confirmation swap', {
                linktext: state.link?.linktext,
            });
            if (concepts.length >= 1) {
                // [Ф3 / III.4.3 — deep-recovery] runBodyFallback (резолв сломался, не поиск).
                const bodyBundle = await awaitSearch(qs.execution, () => this.host.extendedPass.runBodyFallback(concepts, opts, bundle, state.scoreTokens, 'deepResolve-pdf-not-resolved', qs));
                if (bodyBundle) return bodyBundle;
            }
            return bundle;
        }
        const transFile = await awaitSearch(qs.execution, () => this.host.pdfHelper.findTranslationFile(pdfFile, qs.execution));
        if (!transFile) {
            debug.warn('deep: transFile not found after body-confirmation swap');
            if (concepts.length >= 1) {
                // [Ф3 / III.4.3 — deep-recovery] runBodyFallback.
                const bodyBundle = await awaitSearch(qs.execution, () => this.host.extendedPass.runBodyFallback(concepts, opts, bundle, state.scoreTokens, 'deepResolve-trans-not-found', qs));
                if (bodyBundle) return bodyBundle;
            }
            return bundle;
        }
        state.pdfFile = pdfFile;
        state.transFile = transFile;

        // [FIX-0.4] getAvailablePages is now async (content fallback awaits cachedRead).
        const availArr = await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(transFile, qs.execution));
        state.availArr = availArr;
        state.avail = new Set(availArr);

        // [H2 FIX] Заменено console.log на DebugLogger.lib?.debug?.
        // [FIX P3-4 / OVERHAUL] targetPage/hasTarget убраны ОТСЮДА: лог
        // читал state.from ДО вычисления диапазона главы (chunk/PR-21/
        // rangeResult ниже) — targetPage всегда показывал стартовое
        // значение (0/устаревшее), hasTarget — ложь; диагностика диапазона
        // вводила в заблуждение. Честные from/to/hasTarget логируются
        // ПОСЛЕ вычисления (см. лог '[V6] chapter range resolved' ниже).
        DebugLogger.lib?.debug?.('[V6] getAvailablePages', {
            transFile: transFile.path.slice(0, 50),
            totalAvailable: availArr.length,
            availableSample: availArr.slice(0, 20),
            availableHas265: availArr.includes(265),
            availableRange: availArr.length > 0 ? `${availArr[0]}..${availArr[availArr.length-1]}` : 'empty',
        });

        const kind = await awaitSearch(qs.execution, () => this.host.detectLibraryFileKind(best!.filePath, link!, availArr.length, state.contentCache, qs));
        state.kind = kind;

        if (kind === 'article') {
            const chunk = this.host.computeArticleChunk(availArr, link!);
            state.from = chunk.from; state.to = chunk.to;
            state.chapterPages = chunk.chapterPages;
            state.articleChunkIndex = chunk.articleChunkIndex;
        } else {
            // [PR-21] Chapter boundary fallback when outline has no headings.
            // Если chapterPageRange вернул null (outline не найден) — строим
            // границы из link.page + scan вперед (max 5 страниц) для поиска
            // additional word. Первая страница без additional word → stop.
            // Заменяет прежний availArr-based fallback (PR-26/Q16), который
            // давал слишком широкие границы (все страницы до gap>5).
            //
            // Логика:
            // - state.from = link.page (anchor)
            // - state.to = state.from (initially)
            // - state.chapterPages = [state.from] (initially)
            // - Сканируем вперед (max 5 страниц): если additional word найден
            //   → расширяем state.to и добавляем страницу в chapterPages.
            // - Первая страница без additional word → break.
            //
            // Если additionalConcepts пуст (multi-concept "лимфома саркома" —
            // оба main) → state.from = state.to = link.page, chapterPages = [link.page].
            if (!range) {
                state.from = link!.page;
                state.to = link!.page;
                state.chapterPages = [state.from];

                // [PR-21] Try to find additional word on next pages.
                const additionalTerms = state.concepts
                    ?.filter(c => !c.isMain)
                    .flatMap(c => c.terms) ?? [];

                if (additionalTerms.length > 0 && state.transFile && state.pdfFile) {
                    const maxScan = 5; // max 5 pages forward
                    for (let p = state.from + 1; p <= state.from + maxScan; p++) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        try {
                            const pageText = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(
                                state.transFile, p, state.pdfFile,
                                state.best?.heading?.slice(0, 100),
                             undefined, qs.execution));
                            if (!pageText || !pageText.trim()) break;

                            // Check if additional word present (stem-aware)
                            const textLow = pageText.toLowerCase();
                            const hasAdditional = additionalTerms.some(t =>
                                t.length >= 3 && wbContainsStem(textLow, t.toLowerCase())
                            );

                            if (hasAdditional) {
                                state.to = p;
                                state.chapterPages.push(p);
                            } else {
                                break; // stop at first page without additional word
                            }
                        } catch {
                            qs.execution?.check();
                            break;
                        }
                    }
                }

                debug.info('deep: no outline, fallback chapter range (PR-21)', {
                    from: state.from, to: state.to,
                    chapterPages: state.chapterPages,
                    additionalTerms: additionalTerms.slice(0, 5),
                });
            } else {
                // [Phase 3.3 / B5 FIX] Use unified buildChapterPagesFromRange.
                let extendedPages: number[] = [];
                // [S2-B / KH-6] Корректирующий сигнал фазы 1 (заголовок
                // следующей главы вверху toInclusive → глава кончается раньше).
                let boundaryCorrectedTo: number | undefined;
                if (range?.nextHeading && pdfFile && transFile) {
                    try {
                        const nextCheck = await awaitSearch(qs.execution, () => this.host.shelfAssembly.checkNextChapterStart(range, transFile, pdfFile));
                        extendedPages = nextCheck.extendedPages;
                        boundaryCorrectedTo = nextCheck.correctedTo;
                        state.preSubheadingExtendedPages = extendedPages;
                    } catch (e) { qs.execution?.check(); /* non-fatal */ }
                }
                const linkObj = { linktext: link!.linktext, page: link!.page, raw: link!.raw };
                const rangeResult = this.host.shelfAssembly.buildChapterPagesFromRange(range, linkObj, state.avail, extendedPages, boundaryCorrectedTo);
                state.from = rangeResult.from;
                state.to = rangeResult.to;
                state.chapterPages = rangeResult.chapterPages;
                // [FIX P3-4 / OVERHAUL] Честные targetPage/hasTarget — ПОСЛЕ
                // вычисления диапазона (прежде логировались до него — всегда
                // стартовое значение; см. [V6] getAvailablePages выше).
                DebugLogger.lib?.debug?.('[V6] chapter range resolved', {
                    targetPage: state.from,
                    hasTarget: state.avail.has(state.from),
                });
                debug.info('deep: chapter range', {
                    from: state.from, to: state.to,
                    chapterPages: state.chapterPages.length,
                    availHasAll: state.chapterPages.every(p => state.avail.size === 0 || state.avail.has(p)),
                    availMissing: state.chapterPages.filter(p => !(state.avail.size === 0 || state.avail.has(p))),
                });
            }
        }

        if (state.chapterPages.length === 0) {
            debug.warn('deep: no available pages in chapter', { from: state.from, to: state.to });
            // [V6 FIX] Если available pages не содержат нужную страницу —
            // попробуем загрузить её напрямую через getTranslationForPage.
            // Раньше: сразу в body fallback. Теперь: пытаемся загрузить страницу.
            if (state.transFile && state.pdfFile && state.from > 0) {
                debug.info('deep: trying direct page load', { page: state.from });
                try {
                    const directText = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(
                        state.transFile, state.from, state.pdfFile,
                        state.best?.heading?.slice(0, 100),
                     undefined, qs.execution));
                    if (directText && directText.trim().length > 0) {
                        debug.info('deep: direct page load succeeded', {
                            page: state.from, textChars: directText.length,
                        });
                        state.pageText = directText;
                        state.pageToReturn = state.from;
                        state.actualPagesReturned = [state.from];
                        state.kind = 'book';
                        // Try to also load next page (chapter might span 2 pages)
                        if (state.to > state.from) {
                            const nextText = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(
                                state.transFile, state.from + 1, state.pdfFile,
                                state.best?.heading?.slice(0, 100),
                             undefined, qs.execution));
                            if (nextText && nextText.trim().length > 0) {
                                state.pageText += '\n\n--- стр. ' + (state.from + 1) + ' ---\n' + nextText;
                                state.actualPagesReturned.push(state.from + 1);
                            }
                        }
                        return null; // proceed to step 5 (deepExtractPage)
                    }
                } catch (e) {
                    qs.execution?.check();
                    debug.warn('deep: direct page load failed', { error: e instanceof Error ? e.message : String(e) });
                }
            }
            // [V6 FIX] Если heading match есть — используем sectionText
            if (state.best && (state.best.matchKind === 'heading' || state.best.matchKind === 'callout')) {
                debug.info('deep: no available pages, but heading match exists — using section text directly', {
                    heading: state.best.heading.slice(0, 50),
                    matchKind: state.best.matchKind,
                });
                const sectionText = state.best.sectionText || '';
                if (sectionText.length > 0) {
                    state.pageText = sectionText;
                    state.pageToReturn = state.from;
                    state.actualPagesReturned = [state.from];
                    state.kind = 'book';
                    return null; // proceed to step 5
                }
            }
            // Only fallback to body search if NO heading match
            if (concepts.length >= 1) {
                // [Ф3 / III.4.3 — deep-recovery] runBodyFallback.
                const bodyBundle = await awaitSearch(qs.execution, () => this.host.extendedPass.runBodyFallback(concepts, opts, bundle, state.scoreTokens, 'deepResolve-no-heading-match', qs));
                if (bodyBundle) return bodyBundle;
            }
            return await awaitSearch(qs.execution, () => this.host.obsidianFallback.tryObsidianSearchFallback(
                // [PHASE 2-В] Тот же гейт ненадёжного якоря: полный O(vault)
                // markdown-скан по шумовому слову не оправдан. Явный
                // forceBodySearch обходит гейт (см. tryDomainThenBodyFallback).
                // [FIX P1-10/C2.1 / OVERHAUL] Единый every-предикат (см.
                // isLowConfidenceMainAnchor в ConceptBuilder).
                (isLowConfidenceMainAnchor(concepts) && !opts.forceBodySearch)
                    ? [] : concepts,
                opts, bundle, qs));
        }

        // Subheading expansion
        try {
            if (kind === 'book' && best!.headingRaw) {
                const file = this.host.app.vault.getAbstractFileByPath(best!.filePath);
                if (file instanceof TFile) {
                    const cache = this.host.app.metadataCache.getFileCache(file);
                    const headings = cache?.headings ?? [];
                    if (headings.length > 0) {
                        const targetIdx = headings.findIndex(h =>
                            h.heading === best!.heading || h.heading.toLowerCase() === best!.heading.toLowerCase()
                        );
                        if (targetIdx >= 0) {
                            let content = state.contentCache.get(best!.filePath);
                            if (content === undefined) {
                                content = await awaitSearch(qs.execution, () => this.host.app.vault.cachedRead(file));
                                state.contentCache.set(best!.filePath, content);
                            }
                            const headingsWithPages = await awaitSearch(qs.execution, () => this.host.chapterMap.extractHeadingsWithPages(headings, content, best!.filePath));
                            const parentRange = this.host.chapterMap.findParentSectionRange(headingsWithPages, targetIdx, this.host.MAX_CHAPTER_SPAN);
                            if (parentRange && parentRange.fromPage < state.from) {
                                const newFrom = parentRange.fromPage;
                                const newTo = Math.max(state.to, parentRange.toPage);
                                const limitedTo = Math.min(newTo, newFrom + this.host.MAX_CHAPTER_SPAN);
                                if (limitedTo > state.to) {
                                    state.from = newFrom;
                                    state.to = limitedTo;
                                    state.chapterPages = [];
                                    // [PR-9 FIX] Same as main range — include all pages without avail filter.
                                    for (let p = state.from; p <= state.to; p++) {
                                        qs.execution?.check();
                                        if (qs.execution?.needsYield()) await qs.execution.yield();

                                        state.chapterPages.push(p);
                                    }
                                    for (const ep of state.preSubheadingExtendedPages) {
                                        qs.execution?.check();
                                        if (qs.execution?.needsYield()) await qs.execution.yield();

                                        if (!state.chapterPages.includes(ep) && (state.avail.size === 0 || state.avail.has(ep))) {
                                            state.chapterPages.push(ep);
                                            if (ep > state.to) state.to = ep;
                                        }
                                    }
                                    state.chapterPages.sort((a, b) => a - b);
                                }
                            }
                        }
                    }
                }
            }
        } catch (e) {
            qs.execution?.check();
            debug?.warn?.('deep: subheading expansion failed (non-fatal)', { error: e });
        }

        // Step 4: Build shelf
        //
        // [STAGE 2.5 SHELF] Shelf включает ВСЕ кандидаты с score > 0
        // (не только top-1 per book). scored = candidates.map(...) — все
        // candidates, прошедшие coverage soft-penalty (без drop'а) и
        // body-match preservation (без drop'а). Score уже отсортирован
        // через deepScoreCandidates — high-coverage heading-matches наверху,
        // low-coverage body-matches внизу.
        //
        // Top-N (5) помечается markTopMatches для UI "primary sources".
        // Остальные доступны через "show more" / dropdown в LibraryUIController.
        const offset = opts.deep?.pageOffset ?? 0;
        const shelfHeadingsByFile = new Map<string, Array<{ level: number; heading: string }>>();
        state.shelf = scored.map(({ c, s }) => {
            let chain: string[] = [];
            try {
                if (c.filePath && !shelfHeadingsByFile.has(c.filePath)) {
                    const file = this.host.app.vault.getAbstractFileByPath(c.filePath);
                    if (file instanceof TFile) {
                        const cache = this.host.app.metadataCache.getFileCache(file);
                        shelfHeadingsByFile.set(c.filePath, cache?.headings ?? []);
                    } else {
                        shelfHeadingsByFile.set(c.filePath, []);
                    }
                }
                const fileHeadings = shelfHeadingsByFile.get(c.filePath) ?? [];
                if (fileHeadings.length > 0 && c.heading) {
                    const headingIdx = fileHeadings.findIndex(h =>
                        h.heading === c.heading || h.heading.toLowerCase() === c.heading.toLowerCase()
                    );
                    if (headingIdx >= 0) {
                        chain = this.host.chapterMap.buildHeadingChain(fileHeadings, headingIdx);
                    }
                }
            } catch (e) { qs.execution?.check(); DebugLogger.lib?.debug?.('non-fatal error suppressed', { error: e instanceof Error ? e.message : String(e) }); }

            // [Phase 1 / v24] Use cleaned heading for matchedTerms scoring —
            // leading chapter numbers shouldn't be tokenized as match candidates.
            // [WIKILINK-CLEAN] PDF-wikilinks вычищены: имя книги в заголовке/цепочке
            // не должно давать фантомных matchedTerms (PR-29 cross-book фильтр
            // по mainTerms ранее вытаскивал книги по совпадению с ИМЕНЕМ файла).
            const matchedTerms = this.host.computeMatchedTerms(
                state.scoreTokens,
                stripPdfWikilinks(cleanHeadingForScoring(c.heading)),
                chain.map(ch => stripPdfWikilinks(cleanHeadingForScoring(ch))),
            );
            // [Волна 8 / SHELF-CONTEXT] Выдержка body-подтверждения (top-3):
            // ±10 слов вокруг первого вхождения терма — в tooltip записи.
            const confirmedSnippet = state.confirmedSnippets.get(`${c.filePath}::${c.heading}`);
            return {
                outlinePath: c.filePath, bookName: c.noteName, heading: c.heading,
                headingRaw: c.headingRaw, score: s, visited: false, matchedTerms,
                // [TS-2 FIX] Propagate headingChain for parent-section tooltip in UI.
                headingChain: chain.length > 0 ? chain : undefined,
                // [Волна 8 / SHELF-CONTEXT] matchExcerpt — tooltip-блок «где
                // найдено»; undefined для неподтверждённых кандидатов (tooltip
                // без строки контекста — базовое поведение).
                matchExcerpt: confirmedSnippet
                    ? buildMatchContextExcerpt(confirmedSnippet, state.scoreTokens) || undefined
                    : (c.retrievalQuality?.evidence || c.sectionText || undefined),
                // [Ф2 / III.3.3] Kind записи полки — из Candidate.kind (заполняется
                // в collectCandidates при kindAwareCollection=ON). undefined при
                // флаге OFF → UI без секций (базовое поведение).
                kind: c.kind,
                // [Ф3 / III.4.5] Тег parentCandidate — метка на полке (только
                // расширенный пасс ставит его; Ф5 — bypass L0-очереди).
                originalBodyEvidence: c.originalBodyEvidence,
                queryEvidence: c.queryEvidence,
                retrievalQuality: c.retrievalQuality,
                parentCandidate: c.parentCandidate === true ? true : undefined,
                // [Ф7 / III.8.5] Теги priority (H1/H2) и anchorNote — рядом с
                // domainPriority/noTranslation.
                priority: c.priority === true ? true : undefined,
                anchorNote: c.anchorNote === true ? true : undefined,
                // [Ф1c / Р5-3] Якорь записи — на странице литературы:
                // дисплей-метка «[литература]», скоринг/порядок не затрагивает.
                isReferences: state.confirmedReferences.has(`${c.filePath}::${c.heading}`) ? true : undefined,
                // [REGRESSION-FIX v3.1 / D4 page-focus] Page-hints map-хитов
                // (B1/topics-pass вердикты) — фокус-страницы при переключении
                // на эту главу через полку (state.best использует их отдельно
                // в mapFocus ниже — теперь и НЕ-победители их не теряют).
                mapRescuePages: Array.isArray((c as any).mapRescuePages)
                    ? [...(c as any).mapRescuePages] : undefined,
            };
        });
        this.host.markTopMatches(state.shelf, 7);
        state.currentIndex = state.shelf.findIndex(s =>
            s.outlinePath === best!.filePath && s.heading === best!.heading
        );
        if (state.currentIndex >= 0) {
            state.shelf[state.currentIndex].visited = true;
            state.shelf[state.currentIndex].pdfLinktext = link!.linktext;
            state.shelf[state.currentIndex].page = link!.page;
            state.shelf[state.currentIndex].rawCite = link!.raw;
            state.shelf[state.currentIndex].pageFrom = state.from;
            state.shelf[state.currentIndex].pageTo = state.to;
            state.shelf[state.currentIndex].pageCount = state.chapterPages.length;
            state.shelf[state.currentIndex].hasTranslation = true;
        }

        await awaitSearch(qs.execution, () => this.host.shelfAssembly.preResolveShelfTranslations(state.shelf));

        if (offset >= state.chapterPages.length) {
            const nextIdx = this.host.cursorNav.findNextUnvisitedShelfIndex(state.shelf, state.currentIndex);
            if (opts.deep?.nextBookOnOverflow !== false && nextIdx >= 0) {
                // [FIX-0.4] getAvailablePages is now async; precompute for cursor literal.
                const _hasMoreInBook = (await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(transFile!, qs.execution))).some(p => p > state.to);
                const provisionalCursor: LibraryCursor = {
                    outlinePath: best!.filePath, pdfLinktext: link!.linktext, pdfPath: pdfFile!.path,
                    chapterFrom: state.from, chapterTo: state.to, availablePages: state.chapterPages,
                    currentPage: state.chapterPages[state.chapterPages.length - 1],
                    rawCite: link!.raw, heading: best!.heading, bookName: best!.noteName,
                    shelf: state.shelf, currentIndex: state.currentIndex, kind, articleChunkIndex: state.articleChunkIndex,
                    cursorId: newCursorId(), cursorVersion: LIBRARY_CURSOR_VERSION, beyondChapter: false,
                    hasMoreInBook: _hasMoreInBook,
                    // [C-15 FIX] Сохраняем concept context из state — ранее терялось при overflow switch.
                    mainConcept: state.concepts
                        ? state.concepts.filter(c => c.isMain).map(c => ({
                            terms: c.terms, source: c.source, class: c.class, weight: c.weight,
                            synonyms: c.synonyms, isPrevious: true,
                        })) as any
                        : undefined,
                    additionalConcepts: state.concepts
                        ? state.concepts.filter(c => !c.isMain).map(c => ({
                            terms: c.terms, source: c.source, class: c.class, weight: c.weight,
                            synonyms: c.synonyms,
                        })) as any
                        : undefined,
                    // [REGRESSION-FIX v3.1 / D4] Непокрытые токены — и через
                    // overflow-switch (gatherSwitchBook наследует prevCursor).
                    uncoveredTokens: qs.uncoveredTokens?.length
                        ? [...qs.uncoveredTokens] : undefined,
                    // [C-16 FIX] searchPath — 'library' для consistency с deepExtractPage.
                    searchPath: 'library',
                };
                return await awaitSearch(qs.execution, () => this.host.cursorNav.gatherSwitchBook(nextIdx, opts, bundle, provisionalCursor, qs));
            }
        }

        const pageIdx = Math.max(0, Math.min(offset, state.chapterPages.length - 1));
        // [W2 / B1 page-focus] Карта главы указала страницу тира — курсор
        // стартует с неё (map-rescue T1/T2: строка «Солидная карцинома» стр. N;
        // вердикты посчитаны в b1MapRescuePass до coverage-фильтра).
        // Приоритет: карта (структурная секция) → body-буст → смещение.
        const mapFocus = (state.best as any)?.mapRescuePages as number[] | undefined;
        const mapFocusPage = Array.isArray(mapFocus) && mapFocus.length > 0
            && state.chapterPages.includes(mapFocus[0]) ? mapFocus[0] : undefined;
        state.pageToReturn = mapFocusPage
            ?? (state.bodyPageBoost !== undefined && state.chapterPages.includes(state.bodyPageBoost)
                ? state.bodyPageBoost
                : state.chapterPages[pageIdx]);

        if (state.currentIndex >= 0 && state.shelf[state.currentIndex]) {
            state.shelf[state.currentIndex].currentPage = state.pageToReturn;
        }

        return null; // continue to step 5
    }

    // ── Step 5: Extract page content + build cursor ───────────────────────

    private async deepExtractPage(state: DeepSearchState, qs: QueryState): Promise<LibraryBundle> {
        qs.execution?.check(); // [Э3.1] qs
        const debug = DebugLogger.lib;
        const { opts, bundle, best, link, concepts } = state;

        const libraryHeading = best!.heading;
        const wholeChapterEnabled = opts.wholeChapterMode !== false
            && (this.host.plugin as any).settings?.wholeChapterMode !== false;
        const maxWholePages = opts.maxWholeChapterPages
            ?? this.host.plugin.settings?.maxWholeChapterPages ?? 5;
        // [Ф1 / гигиена — Док. 5, V.1.дефект-2] ДРЕЙФ ДЕФОЛТОВ ЗАКРЫТ: fallback
        // был `?? 3` при документированном DEFAULT_SETTINGS.maxWholeChapterPages=5
        // (types/settings.ts). Единый источник дефолта — types/settings.ts; здесь
        // только аварийный fallback, равный документированному. Для пользователей
        // с дефолтными настройками поведение не менялось: settings-грань всегда
        // отдавала 5, ветка ?? 3 была недостижима (settings после миграции всегда
        // содержат ключ). Попутно убран `as any` (V.6: правило нового кода).
        const maxChapterChars = opts.maxChapterChars
            ?? (this.host.plugin as any).settings?.maxChapterChars ?? 50000;

        let pageText: string | null = null;
        let actualPagesReturned: number[] = [state.pageToReturn];

        // [REGRESSION-1 FIX / v13 restore] Clear state.pageText to allow multi-page loading.
        // v13 behavior: state.pageText = null → all `if (!pageText)` guards below pass
        // → PR-19 / findBestPagesForTerms is INVOKED → additional pages loaded.
        //
        // LIB-Q3 (stealth fix) replaced this with `pageText = state.pageText` as default,
        // which caused ALL `if (!pageText)` guards to FAIL → PR-19 completely skipped
        // → "additional page" functionality stopped working.
        //
        // To preserve LIB-Q3's safety-net concern (avoid "deep: pageText empty" fallback
        // when wholeChapter disabled AND no additional terms), we save pageText to
        // `state.pageTextFallback` BEFORE clearing, and use it ONLY in the final safety-net.
        if (state.pageText && state.pageText.trim().length > 0) {
            // [REGRESSION-1 FIX] Save as fallback for final safety-net, then clear.
            (state as any).pageTextFallback = state.pageText;
            // [FIX-P1-2] Also save actualPagesReturned — state.pageText may contain
            // multiple pages (e.g., direct page load + next page), but safety-net
            // was hardcoding [state.pageToReturn], losing page info.
            (state as any).actualPagesReturnedFallback = [...actualPagesReturned];
            state.pageText = null;  // [v28 RESTORED] clear to allow multi-page loading
        }

        // [PR-19 / Q5 / Q6 / PHASE-3B] Page selection strategy:
        //
        // 1) state.pageText (PR-6 direct page load) — used if already set above.
        // 2) wholeChapterMode — IF wholeChapterEnabled AND chapterPages.length > 1
        //    AND chapterPages.length <= maxWholePages → load ALL chapter pages.
        //    (Preserved from PR-8; not modified by PR-19.)
        // 3) PR-19 first + top-1 — ELSE (wholeChapter disabled OR chapter too big)
        //    → always load first page (state.from), additionally top-1 page with
        //    additional word (semantic heading match, как pills).
        //
        // Q5: First page + top-1 additional (semantic heading match, как pills).
        // Q6: If additional not found → log only (no Notice), UI shows pills.
        //
        // Multi-concept Class-1 ("лимфома саркома" — оба main → no additional)
        // → only first page (no top-1 search, additionalTerms is empty).
        //
        // If additional word found on first page → don't duplicate, only [first].
        if (wholeChapterEnabled && state.chapterPages.length > 1
            && (state.chapterPages.length <= maxWholePages || state.kind === 'article')) {
            // [#2a FIX] Для article mode — ВСЕГДА загружать весь chunk (все chapterPages),
            // даже если > maxWholePages. Article = цельный документ, PR-19 first+top-1
            // здесь неуместен — пользователь ожидает весь текст статьи.
            debug.info('deep: whole-chapter mode' + (state.kind === 'article' ? ' (article)' : ''), {
                chapterPages: state.chapterPages.length, maxWholePages,
                from: state.from, to: state.to,
            });

            const pageTextMap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                state.transFile, state.chapterPages, state.pdfFile, libraryHeading,
             undefined, qs.execution));

            const parts: string[] = [];
            let totalChars = 0;
            actualPagesReturned = [];

            // [PR-8 FIX] Сортировка по номеру страницы (ascending), не по closeness
            // к pageToReturn. Сохраняет естественный порядок чтения главы —
            // стр. 19, затем стр. 20. Раньше closeness-сортировка ставила
            // bodyBoost-страницу первой, что при budget overflow отсекало
            // следующие страницы — даже если именно там находилась дозировка.
            const sortedAsc = state.chapterPages.slice().sort((a, b) => a - b);

            for (const p of sortedAsc) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const txt = pageTextMap.get(p);
                if (!txt || !txt.trim()) continue;
                const partText = `--- стр. ${p} ---\n${txt}`;
                // [PR-8 FIX] НЕ отсекаем страницы по maxChapterChars в whole-chapter mode.
                // Если глава <= maxWholePages (2-3 страницы) — должны загрузиться ВСЕ
                // страницы, иначе пользователь может пропустить критическую информацию
                // (например, дозировку на стр. 2). maxChapterChars теперь soft limit —
                // логируем превышение, но не отбрасываем страницу.
                if (totalChars + partText.length > maxChapterChars && parts.length > 0) {
                    debug.info('deep: whole-chapter exceeds maxChapterChars (including anyway)', {
                        page: p, pageChars: partText.length,
                        totalChars: totalChars + partText.length, maxChapterChars,
                    });
                }
                parts.push(partText);
                actualPagesReturned.push(p);
                totalChars += partText.length;
            }

            // pages already in ascending order (sortedAsc), no need to re-sort.

            pageText = parts.length > 0 ? parts.join('\n\n') : null;

            if (pageText) {
                debug.info('deep: whole-chapter assembled', {
                    pages: actualPagesReturned, totalChars: pageText.length,
                    maxChapterChars, exceeded: pageText.length > maxChapterChars,
                });
            }
        } else {
            // [PR-19] Page selection — first + top-1 additional.
            // Применяется когда wholeChapterMode НЕ сработал:
            //   - wholeChapter disabled (settings/option)
            //   - chapterPages.length === 1 (single page chapter)
            //   - chapterPages.length > maxWholePages (chapter too big)
            //
            // First page (state.from) — ВСЕГДА загружается.
            // Top-1 additional — semantic heading match (heading area = first 500
            // chars, ×3 weight) + body match (×1 weight). Stem-aware (wbContainsStem).
            //
            // Q6: Если additional word не найден → только first page, без Notice
            // (log only — UI покажет pills для перехода на другие книги/shelf).
            //
            // Multi-concept "лимфома саркома" (нет additional) → только first page.
            // Если additional word найден на first page → не дублировать, только [first].
            if (!pageText && wholeChapterEnabled && state.chapterPages.length > maxWholePages) {
                // [Spec D3] Large chapter: try to load ALL pages if they fit in token budget.
                // If they don't fit → focused mode (first + top-3 additional) + slices.
                debug.info('deep: chapter too large, checking budget', {
                    chapterPages: state.chapterPages.length, maxWholePages,
                    maxChapterChars,
                });
                // Estimate: load all pages, check total chars
                const pageTextMapEstimate = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                    state.transFile, state.chapterPages, state.pdfFile, libraryHeading,
                 undefined, qs.execution));
                let estimatedTotalChars = 0;
                for (const txt of pageTextMapEstimate.values()) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    estimatedTotalChars += txt.length;
                }
                if (estimatedTotalChars <= maxChapterChars) {
                    // [Spec D3] All pages fit in budget — load as whole chapter
                    debug.info('deep: large chapter fits in budget, loading all', {
                        chapterPages: state.chapterPages.length,
                        estimatedTotalChars, maxChapterChars,
                    });
                    const parts: string[] = [];
                    let totalChars = 0;
                    actualPagesReturned = [];
                    const sortedAsc = state.chapterPages.slice().sort((a, b) => a - b);
                    for (const p of sortedAsc) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        const txt = pageTextMapEstimate.get(p);
                        if (!txt || !txt.trim()) continue;
                        const partText = `--- стр. ${p} ---\n${txt}`;
                        parts.push(partText);
                        actualPagesReturned.push(p);
                        totalChars += partText.length;
                    }
                    pageText = parts.length > 0 ? parts.join('\n\n') : null;
                    if (pageText) {
                        debug.info('deep: large chapter loaded as whole', {
                            pages: actualPagesReturned, totalChars: pageText.length,
                        });
                    }
                } else {
                    // [Spec D3] Doesn't fit — focused mode + Notice
                    debug.info('deep: large chapter exceeds budget, using focused mode', {
                        chapterPages: state.chapterPages.length,
                        estimatedTotalChars, maxChapterChars,
                    });
                    // [R-7a / Э1.6] Notice → notifyUiNotice: UI-слой (main.ts)
                    // подписан на onUiNotice и показывает Notice; поведение для
                    // пользователя идентично, слой данных не трогает UI-классы.
                    this.host.notifyUiNotice(
                        `Глава большая (${state.chapterPages.length} страниц, ${estimatedTotalChars} символов). ` +
                        `Загружена ключевая часть. Используйте навигацию для других страниц.`,
                    );
                }
            }

            if (!pageText) {
                // [PR-19] Page selection: first page (always) + top-1 page with additional word
                let pagesToLoad: number[] = [state.from]; // First page — always

                // Find top-1 page with additional word
                const additionalTerms = state.concepts
                    ?.filter(c => !c.isMain)
                    .flatMap(c => c.terms) ?? [];

                // [Phase 4.7 / B-SEC FIX] Respect enableSecondaryWordSearch setting.
                // If false (user disabled) — skip findBestPagesForTerms, load only first page.
                // Defaults to true (backward compat) — preserves existing behavior when
                // setting is undefined or opts doesn't pass it.
                const secondaryWordEnabled = opts.enableSecondaryWordSearch !== false
                    && (this.host.plugin as any).settings?.enableSecondaryWordSearch !== false;

                if (secondaryWordEnabled && additionalTerms.length > 0) {
                    // [#3 FIX] Для 1-страничных глав — расширить search scope на +1
                    // страницу вперёд. Если heading на стр. 19, next heading на стр. 20
                    // → chapterPageRange даёт [19] (1-страничная глава). Но дозировка
                    // может быть на стр. 20 — расширяем search на [19, 20].
                    const searchPages = state.chapterPages.length === 1
                        ? [...state.chapterPages, state.from + 1]
                        : state.chapterPages;
                    const bestPages = await awaitSearch(qs.execution, () => this.findBestPagesForTerms(
                        state.transFile!,
                        searchPages,
                        additionalTerms,
                        state.pdfFile!,
                        libraryHeading, qs.execution,
                    ));
                    // Spec A2: up to 3 pages, excluding first page (already in pagesToLoad)
                    let additionalPages = bestPages.filter(p => p !== state.from);

                    // [FIX-3.1 / Fix 7] PR-19 Variant B: если bestPage == firstPage
                    // (additionalTerms уже на first page), загрузить 2-ю лучшую страницу
                    // для контекста. Раньше: pagesToLoad = [firstPage] только, терялись
                    // соседние релевантные страницы. Теперь: минимум 2 страницы для
                    // multi-page chapters.
                    if (additionalPages.length === 0 && bestPages.length > 0 && bestPages[0] === state.from) {
                        if (bestPages.length > 1) {
                            // [FIX-3.1] 2-я лучшая страница из findBestPagesForTerms
                            additionalPages = [bestPages[1]];
                            debug.info('deep: PR-19 Variant B — using 2nd best page', {
                                firstPage: state.from,
                                secondBest: bestPages[1],
                                reason: 'bestPage==firstPage, loading 2nd for context',
                            });
                        } else if (state.chapterPages.length > 1) {
                            // [FIX-3.1] Fallback: соседняя страница из chapter range
                            const idx = state.chapterPages.indexOf(state.from);
                            if (idx >= 0 && idx + 1 < state.chapterPages.length) {
                                const nextPage = state.chapterPages[idx + 1];
                                additionalPages = [nextPage];
                                debug.info('deep: PR-19 Variant B fallback — using next chapter page', {
                                    firstPage: state.from,
                                    nextPage,
                                    reason: 'bestPages had only firstPage, loading adjacent',
                                });
                            }
                        }
                    }

                    if (additionalPages.length > 0) {
                        pagesToLoad.push(...additionalPages);
                        if (bestPages.length === 0 || bestPages[0] !== state.from) {
                            // Original log for normal case (bestPages[0] !== state.from)
                            debug.info('deep: additional word found', {
                                firstPage: state.from,
                                additionalPages,
                                additionalTerms: additionalTerms.slice(0, 5),
                            });
                        }
                    } else if (bestPages.length === 0) {
                        debug.info('deep: additional word NOT found in chapter', {
                            additionalTerms: additionalTerms.slice(0, 5),
                            chapterPages: state.chapterPages,
                        });
                        // Spec A2: Notice будет показан в ChatView через bundle flag
                        state.additionalNotFound = true;
                    }

                    // [FIX-3.1] Cap pagesToLoad чтобы не переполнить context.
                    const MAX_PAGES_TO_LOAD = 4;
                    if (pagesToLoad.length > MAX_PAGES_TO_LOAD) {
                        pagesToLoad = pagesToLoad.slice(0, MAX_PAGES_TO_LOAD);
                    }

                    // [FIX-1.2] Debug log for page selection — diagnostics for PR-19 no-op.
                    debug.info('deep: page selection', {
                        firstPage: state.from,
                        chapterPages: state.chapterPages,
                        chapterPagesCount: state.chapterPages.length,
                        bestPagesFromFindBest: bestPages,
                        additionalPagesAfterFilter: additionalPages,
                        pagesToLoad,
                        secondaryWordEnabled,
                        additionalTermsCount: additionalTerms.length,
                        reason: !secondaryWordEnabled ? 'secondary-word-disabled'
                            : additionalTerms.length === 0 ? 'no-additional-concepts'
                            : additionalPages.length === 0
                                ? (bestPages.length === 0 ? 'not-found-in-chapter'
                                   : bestPages[0] === state.from ? 'pr-19-noop-bestPage==firstPage'
                                   : 'no-additional-found')
                            : 'pr-19-normal',
                    });
                }

                // Load pages
                if (pagesToLoad.length === 1) {
                    // Single page (first only) — single-page load
                    pageText = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPage(
                        state.transFile!, pagesToLoad[0], state.pdfFile!, libraryHeading,
                     undefined, qs.execution));
                    actualPagesReturned = [pagesToLoad[0]];
                } else {
                    // Multiple pages (first + top-1 additional)
                    const pageTextMap = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                        state.transFile!, pagesToLoad, state.pdfFile!, libraryHeading,
                     undefined, qs.execution));
                    const parts: string[] = [];
                    actualPagesReturned = [];
                    for (const p of pagesToLoad.sort((a, b) => a - b)) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        const txt = pageTextMap.get(p);
                        if (!txt || !txt.trim()) continue;
                        parts.push(`--- стр. ${p} ---\n${txt}`);
                        actualPagesReturned.push(p);
                    }
                    pageText = parts.length > 0 ? parts.join('\n\n') : null;
                }
            }
        }

        if (!pageText) {
            // [REGRESSION-1 FIX] LIB-Q3 safety-net: use pageTextFallback if available.
            // This handles the edge case where wholeChapter disabled AND no additional terms
            // AND PR-19 didn't find additional pages — fallback to single-page text from
            // deepFindPdfLink verification (was state.pageText before clearing).
            const fallback = (state as any).pageTextFallback as string | undefined;
            if (fallback && fallback.trim().length > 0) {
                debug.info('deep: using pageTextFallback (LIB-Q3 safety-net)', {
                    page: state.pageToReturn,
                    fallbackLength: fallback.length,
                });
                pageText = fallback;
                // [FIX-P1-2] Restore actualPagesReturned from fallback (was hardcoded [pageToReturn]).
                // state.pageText may have contained multiple pages — restore them all.
                const fallbackPages = (state as any).actualPagesReturnedFallback as number[] | undefined;
                actualPagesReturned = fallbackPages && fallbackPages.length > 0
                    ? [...fallbackPages]
                    : [state.pageToReturn];
            } else {
                // [Phase 2 / v24] This branch should rarely be reached now —
                // deepFindPdfLink verifies page text non-empty before accepting candidate.
                // Kept as safety net for edge cases (race conditions, multi-page loads).
                debug.warn('deep: pageText empty (unexpected — deepFindPdfLink should have verified)', {
                    page: state.pageToReturn,
                    best: state.best?.heading?.slice(0, 50),
                    pdfPath: state.pdfFile?.path,
                });
                if (concepts.length >= 1) {
                    // [Ф3 / III.4.3 — deep-recovery] runBodyFallback.
                    const bodyBundle = await awaitSearch(qs.execution, () => this.host.extendedPass.runBodyFallback(concepts, opts, bundle, state.scoreTokens, 'deepExtractPage-empty-page-text', qs));
                    if (bodyBundle) return bodyBundle;
                }
                return await awaitSearch(qs.execution, () => this.host.obsidianFallback.tryObsidianSearchFallback(
                    // [PHASE 2-В] Гейт ненадёжного якоря (см. выше).
                    // [FIX P1-10/C2.1 / OVERHAUL] Единый every-предикат.
                    (isLowConfidenceMainAnchor(concepts) && !opts.forceBodySearch)
                        ? [] : concepts,
                    opts, bundle, qs));
            }
        }

        const maxChars = opts.deep?.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;
        const clippedText = this.host.clip(pageText, maxChars);

        // bodySnippet insertion
        const isWholeChapter = actualPagesReturned.length > 1;
        let finalText: string;
        if (!state.bodySnippet) {
            finalText = clippedText;
        } else if (isWholeChapter && state.bodyPageBoost !== undefined) {
            const marker = `--- стр. ${state.bodyPageBoost} ---`;
            const markerIdx = clippedText.indexOf(marker);
            if (markerIdx >= 0) {
                const insertPos = markerIdx + marker.length;
                finalText = clippedText.slice(0, insertPos) + `\n[Body match excerpt]: ${state.bodySnippet}\n` + clippedText.slice(insertPos);
            } else {
                finalText = `${state.bodySnippet}\n\n${clippedText}`;
            }
        } else {
            finalText = `${state.bodySnippet}\n\n[Полная страница стр. ${state.pageToReturn}]\n${clippedText}`;
        }

        bundle.hits.push({
            noteName: best!.noteName, filePath: best!.filePath, heading: best!.heading, headingRaw: best!.headingRaw,
            text: finalText, source: 'pdf',
            pdfName: link!.linktext, pdfPage: state.pageToReturn, rawCite: link!.raw,
            tags: this.host.readTagsByPath(best!.filePath),
        });
        bundle.source = 'library';
        if (!bundle.searchPath) bundle.searchPath = 'library';

        // [FIX-0.4] getAvailablePages is now async; precompute for cursor literal.
        const _hasMoreInBook = (await awaitSearch(qs.execution, () => this.host.pdfHelper.getAvailablePages(state.transFile!, qs.execution))).some(p => p > state.to);
        bundle.cursor = {
            outlinePath: best!.filePath, pdfLinktext: link!.linktext, pdfPath: state.pdfFile!.path,
            chapterFrom: state.from, chapterTo: state.to, availablePages: state.chapterPages,
            currentPage: state.pageToReturn, rawCite: link!.raw, heading: best!.heading,
            bookName: best!.noteName, shelf: state.shelf, currentIndex: state.currentIndex,
            kind: state.kind, articleChunkIndex: state.articleChunkIndex,
            cursorId: newCursorId(), cursorVersion: LIBRARY_CURSOR_VERSION, beyondChapter: false,
            hasMoreInBook: _hasMoreInBook,
            searchPath: 'library',
            outlineTags: this.host.readTagsByPath(best!.filePath),
            // [PR-15 / Q14 / PHASE-1] Split concepts into main (isMain===true) and
            // additional (isMain !== true — covers undefined/false for backward
            // compat with older Concept literals without isMain flag).
            //
            // mainConcept — drug/nosology/entity (Q1, Q26: multi-concept Class-1 → все в main).
            // additionalConcepts — subsubject/species/generic/anatomy/procedure.
            //
            // Сохраняются как ConceptLike (structural subset: terms, source,
            // class, weight, synonyms — без internal fields like isImplicit /
            // intentDescription / canonicalSubsubject / isMain — isMain
            // реконструируется из class при необходимости, см. PR-18 transfer
            // logic в ChatView.ts sendMessage).
            //
            // Сохраняются для PR-17 (thematic), PR-18 (page selection), PR-21
            // (secondary word), PR-22 (whole chapter prompt).
            mainConcept: (state.concepts ?? [])
                .filter(isMainConcept)
                .map(c => ({
                    terms: c.terms, source: c.source, class: c.class,
                    weight: c.weight, synonyms: c.synonyms,
                })),
            additionalConcepts: (state.concepts ?? [])
                .filter(c => !isMainConcept(c))
                .map(c => ({
                    terms: c.terms, source: c.source, class: c.class,
                    weight: c.weight, synonyms: c.synonyms,
                })),
            secondaryWords: [],  // накапливается при IN-CHAPTER WORD SEARCH (PR-21)
            // [REGRESSION-FIX v3.1 / D4 page-focus] Непокрытые токены исходного
            // запроса («солидная») — для фокус-поиска внутри главы при
            // переключении через полку (gatherSwitchToShelfIndex).
            uncoveredTokens: qs.uncoveredTokens?.length
                ? [...qs.uncoveredTokens] : undefined,
        };

        debug.info('deep: complete', {
            kind: state.kind, book: best!.noteName, page: state.pageToReturn,
            textChars: finalText.length, chapterPages: state.chapterPages,
            shelfSize: state.shelf.length, hasBodySnippet: !!state.bodySnippet,
            searchPath: bundle.searchPath,
            additionalNotFound: state.additionalNotFound,
        });

        // [Spec A2] Pass additionalNotFound flag to ChatView for Notice
        // [Phase 9 / v24] LibraryBundle.additionalNotFound is now declared in the interface (no `as any` cast).
        if (state.additionalNotFound) {
            bundle.additionalNotFound = true;
        }

        // [ВОЛНА 18 / RELATIONS-B] Консолидация сравнения: вторая глава —
        // в контекст (после победителя, отдельным section-хитом).
        this.deepComparisonConsolidation(state, qs, bundle, maxChars);

        return bundle;
    }

    // ── [ВОЛНА 18 / RELATIONS-B] Консолидация сравнения ──────────────────

    /**
     * Вторая глава сравнения — в bundle.hits (source 'section').
     *
     * Условия (safeguards-матрица 40-b):
     *   - отношение comparison активно (детект в Intake + флаг relationMode);
     *   - победитель НЕ AB-глава (heading+chain покрывает термы ОДНОГО main
     *     — иначе второй хит дублирует содержание, AB-дедуп);
     *   - лучший кандидат «другой группы» из state.scored (порядок убывания
     *     уже установлен deepScoreCandidates), ≠ best по (filePath, heading);
     *   - score-ratio guard: runnerUp.s / winnerScore >= 0.3 — иначе честная
     *     деградация (вторая НЕ включается, INFO-лог; прецедент
     *     additionalNotFound);
     *   - токен-бюджет: clip(sectionText, 45% pageMaxChars, floor 2000) —
     *     для сравнения нужны определения/контрасты, не вся глава;
     *   - инструкция сравнения — префиксом текста второго хита (в
     *     asGroundingText попадает дословно; отдельная правка промптов не
     *     нужна);
     *   - try/catch: сбой консолидации не рвёт выдачу (курсор уже собран).
     *
     * Курсор остаётся на победителе — пагинация «подробнее» не ломается;
     * обе группы видны на полке (mainConcept — массив, PR-18 совместим).
     */
    private deepComparisonConsolidation(
        state: DeepSearchState,
        qs: QueryState,
        bundle: LibraryBundle,
        maxChars: number,
    ): void {
        qs.execution?.check();
        const rel = qs.queryRelation;
        if (!rel || rel.kind !== 'comparison' || qs.se.relationMode !== true) return;
        // [FIX M2.7 / OVERHAUL] rescueRound-гвард: rescue-раунд 2 для
        // comparison-запроса (LLM-переформулировка → повторный deep) получал
        // свою консолидацию B ПОВЕРХ консолидации раунда 1 — двойное
        // сравнительное слияние в одном трейсе (счётчики пассов
        // аккумулируются за 2 раунда), бандл может содержать дубли строк от
        // двух консолидаций. Раунд 1 уже консолидировал — повтор не нужен.
        if ((qs as any).rescueRound === true) {
            DebugLogger.lib?.debug?.('[Relation] cmp: rescue-раунд — консолидация уже выполнена в раунде 1 (skip)');
            return;
        }
        if (!state.best || !state.scored || state.scored.length === 0) return;

        try {
            const concepts = state.concepts ?? [];
            const aConcept = concepts.find(c => c.source === rel.aSource);
            const bConcept = concepts.find(c => c.source === rel.bSource);
            if (!aConcept || !bConcept) {
                DebugLogger.lib?.info?.('[Relation] cmp: concepts unavailable, skipping consolidation', {
                    aSource: rel.aSource, bSource: rel.bSource,
                    conceptsCount: concepts.length,
                });
                return;
            }

            // Термы концепта в heading+chain кандидата (зеркало матчинга
            // deepScoreCandidates: wbContainsStem по lowercased тексту).
            // headingChain — поле ScoredCandidateData (optional), на Candidate
            // отсутствует в типе — читаем через cast (прецедент: sc.headingChain
            // в collectCoverageFilter).
            const headingHasConcept = (cand: Candidate, concept: Concept): boolean => {
                const chain = (cand as Candidate & { headingChain?: string[] }).headingChain ?? [];
                const text = [cand.heading, ...chain]
                    .join(' ').toLowerCase();
                return concept.terms.some(t => {
                    const tl = String(t).toLowerCase();
                    return tl.length >= 3 && wbContainsStem(text, tl);
                });
            };

            const best = state.best;
            const aInWinner = headingHasConcept(best, aConcept);
            const bInWinner = headingHasConcept(best, bConcept);

            // Metadata describes the comparison without adding synthetic text
            // to a source that will later be used as retrieval evidence.
            (bundle as any).comparisonParticipants = [aConcept.source, bConcept.source];
            const winnerParticipants = [aInWinner ? aConcept.source : null, bInWinner ? bConcept.source : null]
                .filter((source): source is string => source !== null);
            if (winnerParticipants.length) for (const hit of bundle.hits) {
                (hit as any).comparisonParticipants = winnerParticipants;
            }

            if (aInWinner && bInWinner) {
                // AB-глава: победитель покрывает ОБА main — второй хит был бы
                // дублем содержания (AB-дедуп).
                DebugLogger.lib?.info?.('[Relation] cmp: single (winner covers both mains)', {
                    heading: best.heading.slice(0, 60),
                    aSource: rel.aSource, bSource: rel.bSource,
                });
                qs.trace?.funnel({ cmpBothInWinner: 1 });
                return;
            }

            // «Другая группа» — main, которого нет у победителя.
            const other = aInWinner ? bConcept : aConcept;
            const winnerEntry = state.scored.find(x => x.c === best);
            const winnerScore = winnerEntry?.s ?? 0;
            const runnerUp = state.scored.find(({ c }) =>
                c !== best
                && !(c.filePath === best.filePath && c.heading === best.heading)
                && headingHasConcept(c, other));

            if (!runnerUp || winnerScore <= 0
                || runnerUp.s / winnerScore < 0.3) {
                bundle.additionalNotFound = true;
                DebugLogger.lib?.info?.('[Relation] cmp: second chapter too weak or missing (single-source answer)', {
                    winnerHeading: best.heading.slice(0, 60),
                    winnerScore,
                    otherSource: other.source,
                    runnerUpScore: runnerUp?.s ?? null,
                    ratio: winnerScore > 0 && runnerUp
                        ? Number((runnerUp.s / winnerScore).toFixed(3)) : null,
                });
                qs.trace?.funnel({ cmpSecondSkipped: 1 });
                return;
            }

            const secondMaxChars = Math.max(2000, Math.floor(maxChars * 0.45));
            const clipped = clip(String(runnerUp.c.sectionText ?? ''), secondMaxChars);

            bundle.hits.push({
                noteName: runnerUp.c.noteName,
                filePath: runnerUp.c.filePath,
                heading: runnerUp.c.heading,
                headingRaw: runnerUp.c.headingRaw,
                text: clipped,
                source: 'section',
                comparisonParticipants: [other.source],
            } as import('./LibraryRetrieverTypes').LibraryHit);

            DebugLogger.lib?.info?.('[Relation] cmp: consolidate (both chapters in context)', {
                winnerHeading: best.heading.slice(0, 50),
                winnerScore,
                secondHeading: runnerUp.c.heading.slice(0, 50),
                secondScore: runnerUp.s,
                ratio: Number((runnerUp.s / winnerScore).toFixed(3)),
                secondChars: clipped.length,
                aSource: rel.aSource, bSource: rel.bSource,
            });
            qs.trace?.funnel({ cmpConsolidated: 1 });
        } catch (e) {
            qs.execution?.check();
            DebugLogger.lib?.warn?.('[Relation] cmp: consolidation failed (answer unaffected)', {
                error: e instanceof Error ? e.message : String(e),
            });
        }
    }

    // [REFACTOR] DeepSearchState interface moved before class.

    /**
     * [PR-19 / PHASE-3B] Find the best page (top-1) for additional terms within chapter.
     *
     * Semantic heading match (как pills):
     * - Heading area = first 500 chars of page text.
     * - Body match anywhere on the page (stem-aware via wbContainsStem).
     *
     * Scoring (per term, summed across all terms):
     * - Body match (anywhere): +1
     * - Heading match (first 500 chars): +2 bonus (total ×3 weight for heading)
     *
     * @returns page number with best match, or null if no term found on any page.
     *
     * Notes:
     * - Terms < 3 chars are skipped (avoid noise like "кт", "мр" — full forms
     *   "кт"/"мрт" are 2/3 chars but typically matched via aliases upstream).
     * - Caller is responsible for de-duplication against first page (state.from):
     *   if bestPage === state.from, caller should NOT push it again.
     */

    /**
     * [PR-19 / Spec A2] Find the best pages (up to 3) for additional terms within chapter.
     * Uses semantic heading match (как pills) + body match with stemming.
     *
     * Spec A2: поиск additional word по body тексту главы, загрузить up to 3 pages.
     *
     * @returns array of page numbers (sorted by score desc), empty if not found
     */
    public async findBestPagesForTerms(
        transFile: TFile,
        chapterPages: number[],
        terms: string[], // additional terms with aliases
        pdfFile: TFile,
        heading: string,
        execution?: import('./SearchExecution').SearchExecution,
    ): Promise<number[]> {
        execution?.check();
        // [REGRESSION-3 FIX] Restored v13 behavior: PDF text scan is the PRIMARY and
        // ONLY path. BodySearchCache.termPages (FIX-3.2) was added as Level 1 with
        // early-return, which broke PR-19 page selection because:
        //   1. Cache uses EXACT match (no stemming) → "дозировке" misses "дозировка"
        //   2. Cache returns score +2 per term, but NO heading-area bonus (×3 weight)
        //      → loses ranking signal that v13 had
        //   3. Early-return skipped Level 2 (PDF scan) entirely → incomplete results
        //
        // Now: PDF text scan ONLY (as in v13), with wbContainsStem + heading bonus.
        // BodySearchCache can be used for Phase 2 re-rank (Fix 4.1) where exact match
        // is sufficient, but NOT for PR-19 page selection where heading weighting matters.
        const pageScores: Array<{ page: number; score: number }> = [];
        const debug = DebugLogger.lib;

        // [ВОЛНА 9 / DEEP-YIELD] БАЛК-загрузка страниц: ОДИН vault.read +
        // ОДИН parseMarkdownOverlay на главу вместо N. Одностраничный
        // getTranslationForPage читал/парсил ВЕСЬ .translations.md на каждую
        // страницу (PdfTranslationHelper:472 — vault.read всего файла на вызов):
        // глава в 20 страниц = 20 полных чтений мегабайтного файла — хвост
        // deep-поиска прямо перед переходом к генерации ответа. Bulk-вариант
        // («SINGLE parse») держит те же кеш-ключи и ту же экстракцию →
        // тексты страниц идентичны (I9-1). Ошибка чтения → [] = прежняя
        // семантика per-page skip (все страницы пропущены), анти-кейс A-10.
        let pageTextMap: Map<number, string>;
        try {
            pageTextMap = await awaitSearch(execution, () => this.host.pdfHelper.getTranslationForPages(
                transFile, chapterPages, pdfFile, heading,
             undefined, execution));
        } catch {
            execution?.check();
            debug?.warn?.('findBestPagesForTerms: bulk page load failed', {
                pages: chapterPages.length,
            });
            return [];
        }

        for (const page of chapterPages) {
            execution?.check();
            if (execution?.needsYield()) await execution.yield();

            const pageText = pageTextMap.get(page);
            if (!pageText || !pageText.trim()) continue;

            const textLow = pageText.toLowerCase();
            // [Э4.1 / B-2+L-6] Единое ядро плоского скоринга страниц
            // (TextUtils.scorePageForTerms). Цикл перенесён ДОСЛОВНО
            // (semantics v13/PR-19: +1 body-стем, +2 heading-зона при
            // body-мэтче) — deep-путь golden-критичен, дельт нет.
            const score = scorePageForTerms(textLow, terms);

            if (score > 0) {
                pageScores.push({ page, score });
            }
        }

        // Sort by score desc, take top 3
        pageScores.sort((a, b) => b.score - a.score);
        return pageScores.slice(0, 3).map(ps => ps.page);
    }

}

import { DebugLogger } from '../DebugLogger';
import { conceptPages, stripPdfWikilinks } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';
import { getTranslationDocumentStore } from '../pdf/TranslationDocumentStore';
import { chapterBounds, type ChapterRange } from './ChapterSearch';
import { buildSearchPlanFromProvider, type SearchPlan } from './LibrarySearchPlanner';
import type { Candidate, LibraryGatherOptions } from './LibraryRetrieverTypes';
import type { LibraryRetriever } from './LibraryRetriever';
import type { QueryState } from './LibraryQueryState';
import type { ScoredCandidateData } from './LibraryCandidateCollector';
import { OriginalBodyVerifier } from './OriginalBodyEvidence';
import { awaitSearch } from './SearchExecution';
import { ParentCombinationTracker } from './ParentCombination';
import { resultKey } from './ResultIdentity';
import { mergeSearchIncomplete, removeIncompleteReasons } from './SearchIncomplete';

type TFile = NonNullable<ReturnType<LibraryRetriever['resolvePdfFileCached']>>;

export const PARENT_BODY_LIMITS = Object.freeze({ candidates: 48, pages: 120, batch: 8,
    indexedBatchesPerTurn: 3, foregroundResults: 3, foregroundLookahead: 4,
    cachedPages: 128, cachedBytes: 8 * 1024 * 1024 });

/** Preserve score order within each book; one book cannot consume the whole budget. */
export function parentBodyCandidates<T extends {
    filePath: string; heading: string; headingRaw?: string; score: number; parentRoutePriority?: number; relatedTopic?: boolean;
}>(candidates: readonly T[], limit: number = PARENT_BODY_LIMITS.candidates): T[] {
    if (limit <= 0) return [];
    const byTier = new Map<number, Map<string, T[]>>([[2, new Map()], [1, new Map()], [0, new Map()]]);
    const seen = new Set<string>();
    const priority = (candidate: T) => candidate.parentRoutePriority ?? 0;
    const ranked = [...candidates].sort((a, b) => priority(b) - priority(a)
        || Number(b.relatedTopic === true) - Number(a.relatedTopic === true) || b.score - a.score);
    for (const candidate of ranked) {
        const key = resultKey(candidate.filePath, candidate.heading, candidate.headingRaw);
        if (seen.has(key)) continue;
        seen.add(key);
        const books = byTier.get(priority(candidate)) ?? byTier.get(0)!;
        const book = books.get(candidate.filePath) ?? [];
        book.push(candidate);
        books.set(candidate.filePath, book);
    }
    const output: T[] = [];
    for (const books of byTier.values()) {
        const maxDepth = [...books.values()].reduce((max, book) => Math.max(max, book.length), 0);
        for (let depth = 0; depth < maxDepth; depth++) {
            for (const book of books.values()) {
                if (!book[depth]) continue;
                output.push(book[depth]);
                if (output.length >= limit) return output;
            }
        }
    }
    return output;
}

/** Ordering hints only. Empty/incomplete postings cannot prove absence. */
export function parentIndexedPages(concepts: Concept[], required: readonly number[], plan: SearchPlan,
    postings: Map<string, number[]> | undefined, from: number, to: number,
): Array<{ idx: number; pages: number[] }> {
    const priority = (idx: number) => plan.R.find(c => c.idx === idx);
    const ordered = [...required].sort((a, b) => {
        if (a === b) return 0;
        if (a === plan.driver?.idx) return -1;
        if (b === plan.driver?.idx) return 1;
        const pa = priority(a), pb = priority(b);
        return Number(pa?.unindexed ?? true) - Number(pb?.unindexed ?? true)
            || (pa?.r ?? 0) - (pb?.r ?? 0) || a - b;
    });
    return ordered.map(idx => ({ idx,
        pages: postings ? conceptPages(postings, concepts[idx].terms, from, to) : [] }));
}

interface ParentRoute {
    candidate: Candidate;
    pdf: TFile;
    trans: TFile;
    range: ChapterRange;
    verifiedRange: boolean;
    fallbackPage: number;
    current: () => boolean;
    proof: OriginalBodyVerifier;
    parentTracker?: ParentCombinationTracker;
    /** Foreground already returned this route; background may improve its proof. */
    reported?: boolean;
    indexed: Array<{ idx: number; pages: number[] }>;
    available?: number[];
    done: boolean;
}

/** Rare-first, fair chapter verification with a query-local continuation. */
export async function verifyParentBodyCandidates(host: LibraryRetriever, candidates: Candidate[],
    concepts: Concept[], qs: QueryState, boundary: (background: boolean, execution?: QueryState['execution']) => Promise<void>,
    opts: LibraryGatherOptions = {}, scoreTokens: string[] = [], parentConcepts: readonly Concept[] = [],
    foregroundMaxTurns: number = PARENT_BODY_LIMITS.candidates,
): Promise<Candidate[] | null> {
    let execution = qs.execution;
    execution?.check();
    const started = Date.now();
    const deferredEnabled = opts.deferredExtendedPass !== undefined
        ? opts.deferredExtendedPass === true : qs.se.deferredExtendedPass === true;
    const background = opts.backgroundParentPass === true;
    let backgroundWork = background;
    const fullPass = background || qs.parentBodyFullPass === true || !deferredEnabled;
    const plan = buildSearchPlanFromProvider(concepts, () => host.plugin?.bodySearchCache?.getDfCorpus?.());
    const required = [...new Set([...plan.R_hard.map(c => c.idx),
        ...concepts.map((c, i) => c.isMain === true ? i : -1).filter(i => i >= 0)])];
    if (!required.length) return null;
    const allRoutes = parentBodyCandidates(opts.forceBook ? candidates.filter(c => c.filePath === opts.forceBook) : candidates, Infinity);
    // A deferred pass may cover the entire queue; the initial pass remains
    // bounded so a negative parent sweep cannot indefinitely delay body search.
    const prioritized = allRoutes.some(c => Number.isFinite(c.parentRoutePriority));
    let generic = 0;
    const eligibleRoutes = prioritized && !qs.exhaustiveCoverage ? allRoutes.filter(c =>
        (c.parentRoutePriority ?? 0) > 0 || generic++ < 96) : allRoutes;
    execution?.diagnostics?.record('parents.queue', {
        candidates: candidates.length, distinctRoutes: allRoutes.length, eligible: eligibleRoutes.length,
        beyondBroadBudget: allRoutes.length - eligibleRoutes.length, genericBudget: prioritized && !qs.exhaustiveCoverage ? 96 : null,
        required: required.map(i => concepts[i].source), driver: plan.driver?.concept.source,
    });
    const ranked = eligibleRoutes.slice(0, background ? eligibleRoutes.length : PARENT_BODY_LIMITS.candidates);
    const routes = new Map<Candidate, ParentRoute | null>();
    // A completed negative for the original query is independent of the
    // candidate's parent heading. Keep only current, verified ranges here.
    const negativeRanges = new Map<string, { current: () => boolean; evidence: NonNullable<Candidate['originalBodyEvidence']> }>();
    const rangeKey = (route: ParentRoute) => JSON.stringify([
        route.trans.path, route.trans.stat.mtime, route.trans.stat.size, route.range.from, route.range.to,
    ]);
    const contentCache = new Map<string, string>();
    // Bound this temporary cache as well as the shared document store. Missing pages
    // are memoized only within this query; a later query can retry them.
    const textCache = new Map<string, { text: string | undefined; bytes: number; current: () => boolean }>();
    let cacheBytes = 0, next = 0, firstSweep = true, firstConfirmedMs: number | undefined;
    let pageBudget = background ? Infinity : PARENT_BODY_LIMITS.pages;
    const stats = { prepared: 0, checkedPages: 0, indexedPages: 0, fallbackPages: 0, pageLoads: 0, batches: 0, reusedRanges: 0 };
    const cachedText = (key: string) => {
        const cached = textCache.get(key);
        if (cached && !cached.current()) {
            cacheBytes -= cached.bytes; textCache.delete(key); return undefined;
        }
        return cached;
    };
    const cacheText = (key: string, text: string | undefined, current: () => boolean): void => {
        const bytes = (text?.length ?? 0) * 2 + key.length * 2 + 64;
        if (bytes > PARENT_BODY_LIMITS.cachedBytes) return;
        cacheBytes -= textCache.get(key)?.bytes ?? 0;
        textCache.delete(key); textCache.set(key, { text, bytes, current }); cacheBytes += bytes;
        while (textCache.size > PARENT_BODY_LIMITS.cachedPages || cacheBytes > PARENT_BODY_LIMITS.cachedBytes) {
            const oldest = textCache.keys().next().value!;
            cacheBytes -= textCache.get(oldest)!.bytes; textCache.delete(oldest);
        }
    };
    for (const c of candidates) {
        c.parentCandidate = true; c.queryEvidence = 'related';
        c.originalBodyEvidence = { status: 'unavailable', from: 0, to: 0,
            perConcept: concepts.map(() => false), pages: [] };
    }
    const routeKey = (candidate: Candidate) => resultKey(candidate.filePath, candidate.heading, candidate.headingRaw);
    const prepare = async (candidate: Candidate): Promise<ParentRoute | null> => {
        stats.prepared++;
        const diag = execution?.diagnostics;
        const key = diag ? routeKey(candidate) : '';
        const unavailable = (reason: string): null => {
            diag?.recordCandidate?.(key, { stage: 'parent.proof', status: 'unavailable', reason });
            return null;
        };
        const link = await awaitSearch(execution, () => host.extractPdfLink(
            candidate.filePath, candidate.heading, candidate.headingRaw, contentCache));
        if (!link) return unavailable('no-pdf-link');
        const pdf = host.resolvePdfFileCached(link.linktext, candidate.filePath);
        if (!pdf) return unavailable('pdf-not-resolved');
        const trans = await awaitSearch(execution, () => host.pdfHelper.findTranslationFile(pdf, execution));
        if (!trans) return unavailable('no-translation');
        const path = trans.path, mtime = trans.stat.mtime, size = trans.stat.size;
        const translationCurrent = host.app?.vault?.on
            ? getTranslationDocumentStore(host.app).captureVersion(trans)
            : () => trans.path === path && trans.stat.mtime === mtime && trans.stat.size === size;
        const rawRange = await awaitSearch(execution, () => host.getChapterRange(
            candidate.filePath, candidate.heading, link.page, link.linktext, { strict: true, pdfPath: pdf.path }).catch(() => null));
        const current = () => translationCurrent() && (rawRange?.current?.() ?? true);
        if (!current()) return unavailable('source-changed');
        const range = chapterBounds(rawRange, link.page);
        // Parent terms may occur in the real heading chain or in translated
        // chapter pages. Keep each field separate and never count PDF filenames.
        const parentTracker = parentConcepts.length ? new ParentCombinationTracker(parentConcepts) : undefined;
        if (parentTracker) {
            const chain = (candidate as Candidate & ScoredCandidateData).headingChain ?? [];
            for (const heading of [...chain, candidate.heading ?? '']) parentTracker.addText(stripPdfWikilinks(heading));
        }
        // peek does not perform a cold rebuild (which would read/tokenize the entire book).
        const entry = host.plugin?.bodySearchCache?.peek?.(trans.path);
        return { candidate, pdf, trans, range, verifiedRange: rawRange?.verified === true,
            fallbackPage: link.page, current, done: false,
            parentTracker, proof: new OriginalBodyVerifier(concepts, required, range.from, range.to,
                qs.se.bodyReferencesPolicy !== 'badge'),
            indexed: parentIndexedPages(concepts, required, plan, entry?.termPages, range.from, range.to) };
    };
    const discardStale = (route: ParentRoute): void => {
        route.done = true; route.candidate.queryEvidence = 'related';
        route.candidate.originalBodyEvidence = { status: 'unavailable', from: route.range.from, to: route.range.to,
            perConcept: concepts.map(() => false), pages: [] };
    };
    const publishEvidence = (route: ParentRoute): void => {
        if (!route.current()) { discardStale(route); return; }
        const { range, available, proof } = route;
        const complete = route.verifiedRange && available !== undefined
            && available.length === range.to - range.from + 1 && available.every(p => proof.has(p));
        const proofResult = proof.evidence(complete);
        if (complete && proofResult.status === 'not-found') {
            if (negativeRanges.size >= 256) negativeRanges.delete(negativeRanges.keys().next().value!);
            negativeRanges.set(rangeKey(route), { current: route.current, evidence: proofResult });
        }
        const parentMatch = route.parentTracker?.evaluate();
        const eligible = parentMatch?.eligible ?? true;
        if (parentMatch?.eligible) proofResult.parentProximity = parentMatch.proximity;
        // Original-query evidence alone is insufficient when no valid parent
        // combination has been found yet: continue through the chapter.
        if (!eligible && proofResult.status === 'confirmed') proofResult.status = 'partial';
        // Keep the proof object's identity for a candidate already displayed on
        // the shelf: a deferred pass can improve its snippets in place.
        const previous = route.candidate.originalBodyEvidence;
        if (previous?.current === route.current) Object.assign(previous, proofResult);
        else {
            route.candidate.originalBodyEvidence = proofResult;
            Object.defineProperty(route.candidate.originalBodyEvidence, 'current', { value: route.current });
        }
        if (proof.confirmed && eligible) {
            if (parentMatch) {
                (route.candidate as any)._parentRoundMatched = parentMatch.matchedParents;
                (route.candidate as any)._parentRoundRule = parentMatch.reason;
            }
            // Return a first proof promptly. A lower-tier proof can be upgraded
            // by the bounded continuation without starving the foreground.
            const requiredConcepts = required.map(i => concepts[i]);
            const maxLevel = requiredConcepts.length === 1 && !requiredConcepts[0].terms.some(t => /\s/u.test(t.trim())) ? 3 : 4;
            const onlyParentMaximum = parentConcepts.length === 1
                ? (parentConcepts[0].terms.some(t => /\s/u.test(t.trim())) ? 4 : 3) : 4;
            const parentStrongest = !route.parentTracker || (parentConcepts.length === 1
                ? (parentMatch?.proximity?.level ?? 0) >= onlyParentMaximum
                : parentMatch?.reason === 'combination' && (parentMatch.proximity?.level ?? 0) >= 4);
            route.done = route.done || !route.parentTracker || (parentStrongest && (proofResult.proximity?.level ?? 0) >= maxLevel);
            route.candidate.queryEvidence = 'mention';
            (route.candidate as Candidate & ScoredCandidateData).mapRescuePages = route.candidate.originalBodyEvidence.pages.map(p => p.page);
            firstConfirmedMs ??= Date.now() - started;
        }
    };
    const advance = async (route: ParentRoute): Promise<void> => {
        const reusable = route.verifiedRange ? negativeRanges.get(rangeKey(route)) : undefined;
        if (reusable?.current() && route.current()) {
            route.candidate.originalBodyEvidence = { ...reusable.evidence };
            Object.defineProperty(route.candidate.originalBodyEvidence, 'current', { value: route.current });
            route.done = true;
            stats.reusedRanges++;
            return;
        }
        for (let turn = 0; turn < PARENT_BODY_LIMITS.indexedBatchesPerTurn; turn++) {
            execution?.check();
            if (!route.current()) { discardStale(route); return; }
            const budget = pageBudget - route.proof.checkedPages;
            if (budget <= 0) { route.done = true; publishEvidence(route); return; }
            let requested: number[] = [];
            for (const bucket of route.indexed) {
                if (route.proof.covers(bucket.idx)) continue;
                requested = bucket.pages.filter(p => !route.proof.has(p)).slice(0, Math.min(budget, PARENT_BODY_LIMITS.batch));
                if (requested.length) break;
            }
            const indexed = requested.length > 0;
            if (!indexed) {
                if (!route.available) {
                    const pages = await awaitSearch(execution, () => host.pdfHelper.getAvailablePages(route.trans, execution));
                    if (!route.current()) { discardStale(route); return; }
                    route.available = [...new Set(pages.filter(p => Number.isInteger(p)
                        && p >= route.range.from && p <= route.range.to))].sort((a, b) => a - b);
                }
                requested = route.available.filter(p => !route.proof.has(p)).slice(0, Math.min(budget, PARENT_BODY_LIMITS.batch));
                if (!requested.length && !route.proof.checkedPages) requested = [route.fallbackPage];
                if (!requested.length) { route.done = true; publishEvidence(route); return; }
            }
            const keys = requested.map(page => JSON.stringify([route.trans.path, route.trans.stat.mtime, route.trans.stat.size, page]));
            const missing = requested.filter((_, i) => !cachedText(keys[i]));
            let loaded = new Map<number, string>();
            if (missing.length) {
                stats.pageLoads += missing.length; stats.batches++;
                loaded = await awaitSearch(execution, () => host.pdfHelper.getTranslationForPages(
                    route.trans, missing, route.pdf, undefined, false, execution));
                if (!route.current()) { discardStale(route); return; }
            }
            for (let i = 0; i < requested.length; i++) {
                execution?.check();
                if (execution?.needsYield()) await execution.yield();
                if (!route.current()) { discardStale(route); return; }
                const cached = cachedText(keys[i]);
                const text = cached ? cached.text : loaded.get(requested[i]);
                cacheText(keys[i], text, route.current);
                const usable = route.proof.addPage(requested[i], text);
                if (usable && text && route.parentTracker) route.parentTracker.addText(stripPdfWikilinks(text), requested[i]);
                stats.checkedPages++;
                if (indexed) stats.indexedPages++; else stats.fallbackPages++;
            }
            publishEvidence(route);
            if (route.done) return;
            if (route.proof.checkedPages >= pageBudget
                || route.available?.every(p => route.proof.has(p))) route.done = true;
            // Sequential backfill gets one small batch per turn, so a long early
            // anatomical chapter cannot starve a useful later candidate.
            if (!indexed || route.done) return;
        }
    };
    const pending = (includeReported = true) => ranked.filter(c => {
        if (!routes.has(c)) return true;
        const route = routes.get(c);
        return !!route && !route.done && (includeReported || !route.reported);
    }).length;
    const markUnresolvedRoutes = (): void => {
        // Unstarted and pending routes are incomplete too: scheduling is not
        // proof that a cursor survives or that the background pass finishes.
        const remaining = allRoutes.length - ranked.length + ranked.filter(candidate => {
            if (!routes.has(candidate)) return true;
            const route = routes.get(candidate);
            return !route || !route.done || (candidate.originalBodyEvidence?.status !== 'not-found'
                && candidate.originalBodyEvidence?.status !== 'confirmed');
        }).length;
        qs.searchIncomplete = mergeSearchIncomplete(removeIncompleteReasons(qs.searchIncomplete, ['parent-incomplete']),
            remaining ? { reason: 'parent-incomplete', total: allRoutes.length, remaining } : undefined);
    };
    const run = async (target: number, lookahead = Infinity, includeReported = false, maxSteps = Infinity): Promise<Candidate[] | null> => {
        const passStarted = Date.now();
        const previousStats = { ...stats };
        const outcomes: Record<string, number> = {};
        let skipped = 0;
        const confirmed: ParentRoute[] = [];
        let remainingAfterFirst = lookahead;
        let steps = 0;
        while (ranked.length && confirmed.length < target
            && steps < maxSteps && (!confirmed.length || remainingAfterFirst > 0)) {
            const candidate = ranked[next];
            let route = routes.get(candidate);
            if (routes.has(candidate) && (!route || route.done || (!includeReported && route.reported))) {
                next = (next + 1) % ranked.length;
                if (!next) firstSweep = false;
                if (++skipped >= ranked.length) break;
                continue;
            }
            skipped = 0;
            if (confirmed.length) remainingAfterFirst--;
            steps++;
            try {
                await awaitSearch(execution, () => boundary(backgroundWork, execution));
                if (!routes.has(candidate)) { route = await prepare(candidate); routes.set(candidate, route); }
                if (route) {
                    await advance(route);
                    const diagnostic = execution?.diagnostics;
                    const key = diagnostic ? routeKey(candidate) : '';
                    if (diagnostic?.isCandidateWatched?.(key)) {
                        const evidence = candidate.originalBodyEvidence;
                        diagnostic.recordCandidate(key, {
                            stage: 'parent.proof', status: evidence?.status ?? 'pending',
                            sourceRange: [route.range.from, route.range.to], verifiedRange: route.verifiedRange,
                            checkedPages: route.proof.checkedPages, complete: route.done,
                            matchedPages: evidence?.pages.slice(0, 8).map(page => page.page),
                            missing: required.filter(i => !evidence?.perConcept[i]).map(i => concepts[i].source),
                        });
                    }
                    const ready = route.candidate.originalBodyEvidence?.status === 'confirmed';
                    if (ready && (!route.reported || (includeReported && route.done))) {
                        confirmed.push(route);
                        route.reported = true;
                    }
                    if (route.done) {
                        const outcome = candidate.originalBodyEvidence?.status ?? 'unavailable';
                        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
                        if (outcome === 'partial' && candidate.originalBodyEvidence?.pages.length) {
                            execution?.diagnostics?.record('parents.partial', {
                                heading: candidate.heading, file: candidate.filePath,
                                pages: candidate.originalBodyEvidence.pages.map(page => page.page),
                                missing: required.filter(i => !candidate.originalBodyEvidence!.perConcept[i]).map(i => concepts[i].source),
                            });
                        }
                    }
                    if (route.done) DebugLogger.lib?.debug?.('parents: original body evidence', {
                        heading: candidate.heading.slice(0, 80), status: candidate.originalBodyEvidence?.status,
                        range: [route.range.from, route.range.to], checkedPages: route.proof.checkedPages,
                        perConcept: candidate.originalBodyEvidence?.perConcept,
                        matchedPages: candidate.originalBodyEvidence?.pages.map(p => p.page) });
                }
            } catch (error) {
                execution?.check();
                routes.set(candidate, null);
                outcomes.unavailable = (outcomes.unavailable ?? 0) + 1;
                const diagnostic = execution?.diagnostics;
                if (diagnostic) diagnostic.recordCandidate?.(routeKey(candidate), {
                    stage: 'parent.proof', status: 'unavailable', reason: 'source-read-error',
                });
                if (route) discardStale(route);
                DebugLogger.lib?.warn?.('parents: original body evidence unavailable', {
                    heading: candidate.heading.slice(0, 80), error: String(error) });
            }
            // Give every chapter one early turn; thereafter finish one document
            // at a time rather than repeatedly evicting 48 books from the 16-doc store.
            if (firstSweep || !route || route.done) {
                next = (next + 1) % ranked.length;
                if (!next) firstSweep = false;
            }
        }
        const output = confirmed.filter(route => {
            if (route.current()) return true;
            discardStale(route); return false;
        }).map(route => route.candidate).sort((a, b) =>
            (b.originalBodyEvidence?.parentProximity?.level ?? 0) - (a.originalBodyEvidence?.parentProximity?.level ?? 0)
            || (b.originalBodyEvidence?.proximity?.level ?? 0) - (a.originalBodyEvidence?.proximity?.level ?? 0)
            || b.score - a.score);
        DebugLogger.lib?.info?.('parents: body verification complete', {
            candidates: candidates.length, selected: ranked.length, confirmed: output.length,
            pending: pending(), unverifiedBeyondBudget: allRoutes.length - ranked.length,
            driver: plan.driver?.concept.source, required: required.map(i => concepts[i].source),
            phase: qs.deferredCtx ? 'deferred' : 'foreground', passMs: Date.now() - passStarted,
            firstConfirmedMs, cachedPages: textCache.size, textCacheBytes: cacheBytes, ...stats });
        markUnresolvedRoutes();
        execution?.diagnostics?.record('parents.batch', {
            firstConfirmedMs, phase: backgroundWork ? 'background' : 'foreground',
            pending: pending(), incomplete: qs.searchIncomplete, outcomes,
            confirmedExamples: output.slice(0, 6).map(candidate => ({
                heading: candidate.heading, file: candidate.filePath,
                pages: candidate.originalBodyEvidence?.pages.map(page => page.page),
            })),
        }, {
            ...outcomes, turns: steps, elapsedMs: Date.now() - passStarted,
            checkedPages: stats.checkedPages - previousStats.checkedPages,
            pageLoads: stats.pageLoads - previousStats.pageLoads,
            reusedRanges: stats.reusedRanges - previousStats.reusedRanges,
            indexedPages: stats.indexedPages - previousStats.indexedPages,
            fallbackPages: stats.fallbackPages - previousStats.fallbackPages,
        });
        return output.length ? output : null;
    };
    // A call-level override takes precedence over the saved setting. If no
    // continuation can run, complete the bounded candidate set synchronously
    // instead of silently discarding the routes after the foreground budget.
    const target = fullPass ? Infinity : PARENT_BODY_LIMITS.foregroundResults;
    const lookahead = fullPass ? Infinity : PARENT_BODY_LIMITS.foregroundLookahead;
    const progressiveBackground = background && (prioritized || qs.exhaustiveCoverage) && !qs.parentBodyFullPass;
    let result = progressiveBackground
        ? await run(PARENT_BODY_LIMITS.foregroundResults, PARENT_BODY_LIMITS.foregroundLookahead, true, qs.exhaustiveCoverage ? 4 : 12)
        : await run(target, lookahead, fullPass, fullPass ? Infinity : foregroundMaxTurns);
    // A changed file may invalidate the initial successes during another await.
    // Do not turn that into a zero-hit result while other routes remain unchecked.
    while (fullPass && !progressiveBackground && !result && pending(fullPass)) result = await run(target, lookahead, fullPass);
    const capped = () => [...routes.values()].some(route => route && route.done
        && route.candidate.originalBodyEvidence?.status === 'partial'
        && route.proof.checkedPages >= PARENT_BODY_LIMITS.pages
        && (!route.available || route.available.some(p => !route.proof.has(p))));
    if ((pending() || ranked.length < eligibleRoutes.length || capped()) && ((!fullPass && deferredEnabled) || progressiveBackground)) {
        qs.parentBodyContinuation = {
            resume: async (options?: { synchronous?: boolean; maxTurns?: number; execution?: QueryState['execution'] }) => {
                execution = options?.execution ?? qs.execution;
                execution?.check();
                // A winning rescue round may copy the continuation into another
                // QueryState. Its captured boundary still needs the deferred marker.
                qs.deferredCtx ??= { concepts, opts, scoreTokens,
                    minHits: qs.se.extendedPassMinCandidates ?? 5, qs };
                ranked.push(...eligibleRoutes.slice(ranked.length));
                backgroundWork = options?.synchronous !== true;
                pageBudget = options?.synchronous
                    ? Math.max(0, ...[...routes.values()].map(route => route?.proof.checkedPages ?? 0)) + PARENT_BODY_LIMITS.pages
                    : Infinity;
                for (const route of routes.values()) {
                    if (route && route.done && route.current()
                        && route.candidate.originalBodyEvidence?.status === 'partial'
                        && route.proof.checkedPages >= PARENT_BODY_LIMITS.pages
                        && (!route.available || route.available.some(p => !route.proof.has(p)))) route.done = false;
                }
                const turns = options?.maxTurns === undefined ? (options?.synchronous ? PARENT_BODY_LIMITS.candidates : Infinity) : Math.max(1, Math.floor(options.maxTurns));
                return run(options?.maxTurns === undefined ? Infinity : PARENT_BODY_LIMITS.foregroundResults,
                    options?.maxTurns === undefined ? Infinity : PARENT_BODY_LIMITS.foregroundLookahead, true, turns);
            }, hasPending: () => pending() > 0 || ranked.length < eligibleRoutes.length || capped(),
            getIncomplete: () => qs.searchIncomplete, concepts, opts, scoreTokens,
        };
    }
    return result;
}

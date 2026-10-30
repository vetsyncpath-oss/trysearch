import { DebugLogger } from '../DebugLogger';
import { conceptPages } from '../TextUtils';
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
import { chapterEvidenceWindow } from './ChapterQuerySearch';

type TFile = NonNullable<ReturnType<LibraryRetriever['resolvePdfFileCached']>>;

export const PARENT_BODY_LIMITS = Object.freeze({ candidates: 48, pages: 120, batch: 8,
    indexedBatchesPerTurn: 3, foregroundResults: 3, foregroundLookahead: 4,
    cachedPages: 128, cachedBytes: 8 * 1024 * 1024 });

/** Preserve score order within each book; one book cannot consume the whole budget. */
export function parentBodyCandidates<T extends { filePath: string; heading: string; score: number }>(
    candidates: readonly T[], limit = PARENT_BODY_LIMITS.candidates,
): T[] {
    const books = new Map<string, T[]>();
    const seen = new Set<string>();
    for (const c of [...candidates].sort((a, b) => b.score - a.score)) {
        const key = JSON.stringify([c.filePath, c.heading]);
        if (seen.has(key)) continue;
        seen.add(key);
        const book = books.get(c.filePath) ?? [];
        book.push(c); books.set(c.filePath, book);
    }
    const output: T[] = [];
    for (let depth = 0; output.length < limit; depth++) {
        let added = false;
        for (const book of books.values()) {
            if (!book[depth]) continue;
            output.push(book[depth]); added = true;
            if (output.length === limit) break;
        }
        if (!added) break;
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
    indexed: Array<{ idx: number; pages: number[] }>;
    neighbors: Set<number>;
    windowPages: number;
    available?: number[];
    done: boolean;
}

/** Rare-first, fair chapter verification with a query-local continuation. */
export async function verifyParentBodyCandidates(host: LibraryRetriever, candidates: Candidate[],
    concepts: Concept[], qs: QueryState, boundary: () => Promise<void>,
    opts: LibraryGatherOptions = {}, scoreTokens: string[] = [],
): Promise<Candidate[] | null> {
    qs.execution?.check();
    const started = Date.now();
    const plan = buildSearchPlanFromProvider(concepts, () => host.plugin?.bodySearchCache?.getDfCorpus?.());
    const required = [...new Set([...plan.R_hard.map(c => c.idx),
        ...concepts.map((c, i) => c.isMain === true ? i : -1).filter(i => i >= 0)])];
    if (!required.length) return null;
    const ranked = parentBodyCandidates(candidates);
    const routes = new Map<Candidate, ParentRoute | null>();
    const contentCache = new Map<string, string>();
    // Bound this temporary cache as well as the shared document store. Missing pages
    // are memoized only within this query; a later query can retry them.
    const textCache = new Map<string, { text: string | undefined; bytes: number; current: () => boolean }>();
    let cacheBytes = 0, next = 0, firstSweep = true, firstConfirmedMs: number | undefined;
    const stats = { prepared: 0, checkedPages: 0, indexedPages: 0, fallbackPages: 0, pageLoads: 0, batches: 0 };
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
    const prepare = async (candidate: Candidate): Promise<ParentRoute | null> => {
        stats.prepared++;
        const link = await awaitSearch(qs.execution, () => host.extractPdfLink(
            candidate.filePath, candidate.heading, candidate.headingRaw, contentCache));
        if (!link) return null;
        const pdf = host.resolvePdfFileCached(link.linktext, candidate.filePath);
        if (!pdf) return null;
        const trans = await awaitSearch(qs.execution, () => host.pdfHelper.findTranslationFile(pdf, qs.execution));
        if (!trans) return null;
        const path = trans.path, mtime = trans.stat.mtime, size = trans.stat.size;
        const current = host.app?.vault?.on
            ? getTranslationDocumentStore(host.app).captureVersion(trans)
            : () => trans.path === path && trans.stat.mtime === mtime && trans.stat.size === size;
        const rawRange = await awaitSearch(qs.execution, () => host.getChapterRange(
            candidate.filePath, candidate.heading, link.page, link.linktext).catch(() => null));
        if (!current()) return null;
        const range = chapterBounds(rawRange, link.page);
        // peek does not perform a cold rebuild (which would read/tokenize the entire book).
        const entry = host.plugin?.bodySearchCache?.peek?.(trans.path);
        const windowPages = rawRange?.verified === true ? chapterEvidenceWindow(concepts) : 1;
        return { candidate, pdf, trans, range, verifiedRange: rawRange?.verified === true, neighbors: new Set(), windowPages,
            fallbackPage: link.page, current, done: false,
            proof: new OriginalBodyVerifier(concepts, required, range.from, range.to,
                true, windowPages),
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
        route.candidate.originalBodyEvidence = proof.evidence(complete);
        Object.defineProperty(route.candidate.originalBodyEvidence, 'current', { value: route.current });
        if (proof.confirmed) {
            route.done = true; route.candidate.queryEvidence = 'mention';
            (route.candidate as Candidate & ScoredCandidateData).mapRescuePages = route.candidate.originalBodyEvidence.pages.map(p => p.page);
            firstConfirmedMs ??= Date.now() - started;
        }
    };
    const advance = async (route: ParentRoute): Promise<void> => {
        for (let turn = 0; turn < PARENT_BODY_LIMITS.indexedBatchesPerTurn; turn++) {
            qs.execution?.check();
            if (!route.current()) { discardStale(route); return; }
            const budget = PARENT_BODY_LIMITS.pages - route.proof.checkedPages;
            if (budget <= 0) { route.done = true; publishEvidence(route); return; }
            let requested: number[] = [];
            for (const bucket of route.indexed) {
                if (route.proof.confirmed) break;
                requested = bucket.pages.filter(p => !route.proof.has(p)).slice(0, Math.min(budget, PARENT_BODY_LIMITS.batch));
                if (requested.length) break;
            }
            const indexed = requested.length > 0;
            if (!indexed) {
                // Indexed terms can bracket an unread bridge page far into a book.
                // Read that local window before falling back to a scan from page 1.
                requested = [...route.neighbors].filter(p => !route.proof.has(p))
                    .slice(0, Math.min(budget, PARENT_BODY_LIMITS.batch));
            }
            if (!requested.length) {
                if (!route.available) {
                    const pages = await awaitSearch(qs.execution, () => host.pdfHelper.getAvailablePages(route.trans, qs.execution));
                    if (!route.current()) { discardStale(route); return; }
                    route.available = [...new Set(pages.filter(p => Number.isInteger(p)
                        && p >= route.range.from && p <= route.range.to))].sort((a, b) => a - b);
                }
                requested = route.available.filter(p => !route.proof.has(p)).slice(0, Math.min(budget, PARENT_BODY_LIMITS.batch));
                if (!requested.length && !route.proof.checkedPages) requested = [route.fallbackPage];
                if (!requested.length) { route.done = true; publishEvidence(route); return; }
            }
            const keys = requested.map(page => JSON.stringify([route.trans.path, route.trans.stat.mtime,
                route.trans.stat.size, route.candidate.filePath, route.candidate.heading,
                route.range.from, route.range.to, page]));
            const missing = requested.filter((_, i) => !cachedText(keys[i]));
            let loaded = new Map<number, string>();
            if (missing.length) {
                stats.pageLoads += missing.length; stats.batches++;
                loaded = await awaitSearch(qs.execution, () => host.pdfHelper.getTranslationForPages(
                    route.trans, missing, route.pdf, route.candidate.heading, false, qs.execution));
                if (!route.current()) { discardStale(route); return; }
            }
            for (let i = 0; i < requested.length; i++) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();
                if (!route.current()) { discardStale(route); return; }
                const cached = cachedText(keys[i]);
                const text = cached ? cached.text : loaded.get(requested[i]);
                cacheText(keys[i], text, route.current);
                route.proof.addPage(requested[i], text); stats.checkedPages++;
                if (indexed && route.windowPages > 1
                    && route.proof.evidence(false).pages.some(p => p.page === requested[i])) {
                    for (let delta = 1; delta < route.windowPages; delta++) {
                        for (const neighbor of [requested[i] + delta, requested[i] - delta]) {
                            if (neighbor >= route.range.from && neighbor <= route.range.to) route.neighbors.add(neighbor);
                        }
                    }
                }
                if (indexed) stats.indexedPages++; else stats.fallbackPages++;
            }
            publishEvidence(route);
            if (route.done) return;
            if (route.proof.checkedPages >= PARENT_BODY_LIMITS.pages
                || route.available?.every(p => route.proof.has(p))) route.done = true;
            // Sequential backfill gets one small batch per turn, so a long early
            // anatomical chapter cannot starve a useful later candidate.
            if (!indexed || route.done) return;
        }
    };
    const pending = () => ranked.filter(c => !routes.has(c) || (routes.get(c) && !routes.get(c)!.done)).length;
    const run = async (target: number, lookahead = Infinity): Promise<Candidate[] | null> => {
        const passStarted = Date.now();
        const confirmed: ParentRoute[] = [];
        let remainingAfterFirst = lookahead;
        while (ranked.length && pending() && confirmed.length < target
            && (!confirmed.length || remainingAfterFirst > 0)) {
            const candidate = ranked[next];
            let route = routes.get(candidate);
            if (routes.has(candidate) && (!route || route.done)) {
                next = (next + 1) % ranked.length;
                if (!next) firstSweep = false;
                continue;
            }
            if (confirmed.length) remainingAfterFirst--;
            try {
                await awaitSearch(qs.execution, boundary);
                if (!routes.has(candidate)) { route = await prepare(candidate); routes.set(candidate, route); }
                if (route) {
                    await advance(route);
                    if (route.candidate.originalBodyEvidence?.status === 'confirmed') confirmed.push(route);
                    if (route.done) DebugLogger.lib?.debug?.('parents: original body evidence', {
                        heading: candidate.heading.slice(0, 80), status: candidate.originalBodyEvidence?.status,
                        range: [route.range.from, route.range.to], checkedPages: route.proof.checkedPages,
                        evidenceWindowPages: route.windowPages,
                        perConcept: candidate.originalBodyEvidence?.perConcept,
                        matchedPages: candidate.originalBodyEvidence?.pages.map(p => p.page) });
                }
            } catch (error) {
                qs.execution?.check();
                routes.set(candidate, null);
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
        }).map(route => route.candidate).sort((a, b) => b.score - a.score);
        DebugLogger.lib?.info?.('parents: body verification complete', {
            candidates: candidates.length, selected: ranked.length, confirmed: output.length,
            pending: pending(), unverifiedBeyondBudget: Math.max(0, candidates.length - ranked.length),
            driver: plan.driver?.concept.source, required: required.map(i => concepts[i].source),
            phase: qs.deferredCtx ? 'deferred' : 'foreground', passMs: Date.now() - passStarted,
            firstConfirmedMs, cachedPages: textCache.size, textCacheBytes: cacheBytes, ...stats });
        return output.length ? output : null;
    };
    const fullPass = !!qs.deferredCtx || qs.parentBodyFullPass === true;
    const target = fullPass ? Infinity : PARENT_BODY_LIMITS.foregroundResults;
    const lookahead = fullPass ? Infinity : PARENT_BODY_LIMITS.foregroundLookahead;
    let result = await run(target, lookahead);
    // A changed file may invalidate the initial successes during another await.
    // Do not turn that into a zero-hit result while other routes remain unchecked.
    while (!result && pending()) result = await run(target, lookahead);
    if (pending() && !fullPass && qs.se.deferredExtendedPass === true) {
        qs.parentBodyContinuation = {
            resume: async () => {
                qs.execution?.check();
                // A winning rescue round may copy the continuation into another
                // QueryState. Its captured boundary still needs the deferred marker.
                qs.deferredCtx ??= { concepts, opts, scoreTokens,
                    minHits: qs.se.extendedPassMinCandidates ?? 5, qs };
                return run(Infinity);
            }, concepts, opts, scoreTokens,
        };
    }
    return result;
}

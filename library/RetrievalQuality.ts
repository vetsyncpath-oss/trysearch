import { detectIntentConcepts } from '../concepts/IntentResolver';
import { directionConflict } from './QueryConstraints';
import { extractSpeciesMentioned } from './LibraryScoring';
import { foldYo, searchAliasCount, stripPdfWikilinks } from '../TextUtils';
import { buildSearchPlan } from './LibrarySearchPlanner';
import type { Concept } from '../concepts/ConceptBuilder';
import type { QueryState } from './LibraryQueryState';
import type { LibraryBundle } from './LibraryRetrieverTypes';
import { LIBRARY_CURSOR_VERSION } from './LibraryRetrieverTypes';
import type { ShelfEntry } from './LibraryRetrieverTypes';

export interface SearchRequirement {
    source: string;
    terms: string[];
    main: boolean;
    species: boolean;
    abbreviations: string[];
    provenance: 'concept' | 'uncovered-token';
}

export interface RetrievalQuality {
    status: 'direct' | 'partial' | 'incidental' | 'unverified';
    matched: string[];
    missing: string[];
    weak: string[];
    topicAligned: boolean;
    reason: string;
    evidence: string;
}

/** A requirement survives parsing even if it has no dictionary entry. */
export function searchRequirements(concepts: readonly Concept[], qs?: Partial<QueryState>): SearchRequirement[] {
    const plan = qs?.plan;
    const hard = plan && plan.R.every(p => concepts[p.idx] === p.concept)
        ? plan.R_hard : buildSearchPlan(concepts, null).R_hard;
    const requirements: SearchRequirement[] = hard.map(p => ({
        source: p.concept.source, terms: [...p.concept.terms],
        main: p.concept.isMain === true, species: p.concept.class === 'species',
        abbreviations: [...(p.concept.abbreviations ?? [])], provenance: 'concept',
    }));
    for (const token of qs?.roleTelemetry?.tokens ?? []) {
        if (detectIntentConcepts(token.token).length || token.covered || token.consumedByPhrase || !['head', 'modifier-gen', 'modifier-adj'].includes(token.role)) continue;
        if (requirements.some(r => r.source === token.token)) continue;
        requirements.push({ source: token.token, terms: [token.token], main: false,
            species: false, abbreviations: [], provenance: 'uncovered-token' });
    }
    for (const r of requirements) {
        // Query-local hypotheses never modify the dictionary or remove a requirement.
        const qualifiers = /^(повышен|увеличен)/iu.test(r.source) ? ['повышение', 'увеличение', 'increased', 'elevated']
            : /^(понижен|снижен|уменьшен)/iu.test(r.source) ? ['понижение', 'снижение', 'decreased', 'reduced']
            : /^(хроническ|chronic)/iu.test(r.source) ? ['хронический', 'chronic']
            : /^(остр|acute)/iu.test(r.source) ? ['острый', 'acute'] : [];
        r.terms = [...new Set([...r.terms, ...qualifiers, ...(qs?.rescueAliases?.[r.source] ?? [])])];
    }
    return requirements;
}

function matches(text: string, r: SearchRequirement): { strong: boolean; weak: boolean } {
    let strong = false, weak = false;
    for (const term of r.terms) {
        if (!term.trim() || !searchAliasCount(text, term, r.abbreviations, 1)) continue;
        const short = term.replace(/[^a-zа-яё0-9]/gi, '').length <= 3;
        const abbreviated = r.abbreviations.some(a => foldYo(a.toLowerCase()) === foldYo(term.toLowerCase()));
        if (short || abbreviated) weak = true; else strong = true;
    }
    // An explicitly abbreviation-only query remains searchable. An acronym alias
    // of a named disease cannot by itself prove that disease (ОПН in АИ-ОПН).
    if (weak && (r.source.replace(/[^a-zа-яё0-9]/gi, '').length <= 3
        || r.terms.every(t => t.replace(/[^a-zа-яё0-9]/gi, '').length <= 3))) strong = true;
    return { strong, weak };
}

/** One bounded passage must satisfy the query; evidence is never pooled across hits. */
export function assessRetrieval(
    heading: string, text: string, requirements: readonly SearchRequirement[],
    query = '',
): RetrievalQuality {
    const title = stripPdfWikilinks(heading ?? '');
    const body = stripPdfWikilinks(text ?? '');
    const contradiction = directionConflict(query, title);
    const required = requirements.filter(r => !r.species);
    const topicTitle = title.replace(/^\d+(?:\.\d+)*[.\s-]+/, '').split(/\.\s+(?=[A-ZА-Я])/)[0];
    const topicAligned = required.length > 0 && required.every(r => matches(topicTitle, r).strong);
    const wantedSpecies = new Set(requirements.filter(r => r.species).flatMap(r => [...extractSpeciesMentioned(r.terms.join(' '))]));
    // Produce windows lazily. Once a direct passage is found, no later passage
    // can improve its rank (topicAligned is fixed for the whole source).
    function* passages(): Generator<string> {
        if (!body.trim()) yield '';
        for (const paragraph of body.split(/\n\s*\n/)) {
            for (let i = 0; i < paragraph.length; i += 600) yield paragraph.slice(i, i + 1200);
        }
    }
    let best: RetrievalQuality = { status: 'unverified', matched: [], missing: required.map(r => r.source),
        weak: [], topicAligned, reason: 'no-source-evidence', evidence: '' };
    for (const passage of passages()) {
        const source = `${title}\n${passage}`;
        const found = required.map(r => matches(source, r));
        const matched = required.filter((_, i) => found[i].strong).map(r => r.source);
        const missing = required.filter((_, i) => !found[i].strong).map(r => r.source);
        const weak = required.filter((_, i) => found[i].weak && !found[i].strong).map(r => r.source);
        const actualSpecies = extractSpeciesMentioned(source);
        const speciesConflict = wantedSpecies.size > 0 && actualSpecies.size > 0
            && ![...actualSpecies].some(s => wantedSpecies.has(s));
        const caution = !topicAligned && /contraindicat|use with caution|history of|противопоказ|с осторожност/iu.test(passage);
        const asksCaution = /побочн|противопоказ|adverse|contraindicat/iu.test(query);
        const status = contradiction || speciesConflict ? 'partial' : !required.length ? 'unverified'
            : missing.length ? matched.length || weak.length ? 'partial' : 'unverified'
            : caution && !asksCaution ? 'incidental' : 'direct';
        const q: RetrievalQuality = { status, matched, missing, weak, topicAligned,
            reason: contradiction ? 'opposite-direction' : speciesConflict ? 'species-conflict' : status === 'incidental' ? 'contraindication-mention'
                : missing.length ? 'missing-required-concepts' : 'local-source-evidence',
            evidence: passage.slice(0, 1200) };
        if (qualityRank(q) > qualityRank(best) || (qualityRank(q) === qualityRank(best) && matched.length > best.matched.length)) best = q;
        if (q.status === 'direct') return q;
    }
    return best;
}

export function qualityRank(q?: RetrievalQuality): number {
    if (!q) return 0;
    return q.status === 'direct' ? (q.topicAligned ? 4 : 3) : q.status === 'partial' ? 2 : q.status === 'incidental' ? 1 : 0;
}

/** A partial source may be browsed, but never silently becomes the answer.
 * It must cover a main subject (or half the requirements when none is main),
 * with no explicit direction/species conflict or incidental-only evidence. */
export function isShelfAlternative(q: RetrievalQuality | undefined, requirements: readonly SearchRequirement[]): boolean {
    if (!q || q.status !== 'partial' || q.reason !== 'missing-required-concepts' || !q.matched.length) return false;
    const required = requirements.filter(r => !r.species);
    const mains = required.filter(r => r.main);
    return q.matched.length >= Math.ceil(required.length / 2)
        && (!mains.length || mains.some(r => q.matched.includes(r.source)));
}

/** Keep direct sources first; fill only the shortfall from the best existing
 * partial candidates. No I/O, LLM call or fabricated source is needed. */
export function selectShelfEntries(entries: ShelfEntry[], requirements: readonly SearchRequirement[], target = 5): ShelfEntry[] {
    const seen = new Set<string>();
    const distinct = entries.filter(e => {
        const key = resultKey(e.outlinePath, e.heading);
        if (seen.has(key)) return false;
        seen.add(key); return true;
    });
    const direct = distinct.filter(e => e.retrievalQuality?.status === 'direct');
    const partial = distinct.filter(e => isShelfAlternative(e.retrievalQuality, requirements))
        .sort((a, b) => b.retrievalQuality!.matched.length - a.retrievalQuality!.matched.length || b.score - a.score)
        .slice(0, Math.max(0, target - direct.length));
    for (const e of partial) e.isTopMatch = false;
    return [...direct, ...partial];
}

export function freshSearchBundle(bundle: LibraryBundle): LibraryBundle {
    // No cursor/arrays from the primary branch: fallback must not mutate them.
    return { note: bundle.note ?? null, source: 'none', hits: [], alternatives: [] };
}

export function resultKey(path: string, heading: string): string {
    return `${path}\u0000${foldYo(stripPdfWikilinks(heading).toLowerCase()).replace(/\s+/g, ' ').trim()}`;
}

/** Apply the same final gate to ordinary, body, deep and terminal output. */
export function validateSearchBundle(bundle: LibraryBundle, concepts: readonly Concept[], qs: Partial<QueryState>, opts: { allowPartialHit?: boolean } = {}): LibraryBundle {
    const requirements = concepts.length ? searchRequirements(concepts, qs) : bundle.cursor?.searchRequirements ?? [];
    if (!requirements.length) return bundle;
    const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? bundle.cursor?.originalQuery ?? '';
    const rejected = bundle.qualityDiagnostics?.rejected ?? [];
    bundle.hits = bundle.hits.filter(hit => {
        hit.retrievalQuality = assessRetrieval([...(hit.headingChain ?? []), hit.heading].join('\n'), hit.text, requirements, query);
        if (hit.retrievalQuality.status === 'direct') return true;
        if (opts.allowPartialHit && isShelfAlternative(hit.retrievalQuality, requirements)) return true;
        rejected.push({ key: resultKey(hit.filePath, hit.heading), heading: hit.heading, ...hit.retrievalQuality });
        return false;
    });
    bundle.hits.sort((a, b) => qualityRank(b.retrievalQuality) - qualityRank(a.retrievalQuality));
    if (bundle.cursor?.shelf) {
        const current = bundle.cursor.shelf[bundle.cursor.currentIndex];
        for (const entry of bundle.cursor.shelf) {
            const delivered = bundle.hits.find(h => resultKey(h.filePath, h.heading) === resultKey(entry.outlinePath, entry.heading));
            const support = entry.chapterEvidence?.pages.map(p => p.snippet).join('\n\n')
                ?? (entry.originalBodyEvidence?.current?.() !== false ? entry.originalBodyEvidence?.pages?.map(p => p.snippet).join('\n\n') : undefined)
                ?? entry.matchExcerpt ?? '';
            entry.retrievalQuality = delivered?.retrievalQuality ?? assessRetrieval([...(entry.headingChain ?? []), entry.heading].join('\n'), support, requirements, query);
        }
        bundle.cursor.shelf = selectShelfEntries(bundle.cursor.shelf, requirements);
        // Explicit navigation may target a partial source beyond the refill cap.
        if (opts.allowPartialHit && current && isShelfAlternative(current.retrievalQuality, requirements)
            && !bundle.cursor.shelf.includes(current)) bundle.cursor.shelf.push(current);
        const index = current ? bundle.cursor.shelf.indexOf(current) : -1;
        // Never silently point a cursor at a different chapter's text.
        if (index >= 0 && (current?.retrievalQuality?.status === 'direct' || opts.allowPartialHit)) bundle.cursor.currentIndex = index;
        else delete bundle.cursor;
    }
    bundle.source = bundle.hits.length ? 'library' : 'none';
    bundle.qualityDiagnostics = { requirements, rejected,
        distinctHits: new Set(bundle.hits.map(h => resultKey(h.filePath, h.heading))).size,
        switchable: bundle.cursor?.shelf.length ?? 0, target: 5, relevance: 'unjudged' };
    return bundle;
}

/** Ordinary results use the same outline-switch route as deep results. Only
 * resolved fragments enter this shelf; unknown PDF ranges are not invented. */
export function ensureHitShelf(bundle: LibraryBundle): void {
    if (!bundle.hits.length || bundle.cursor || !bundle.hits[0].pdfPage) return;
    const first = bundle.hits[0];
    const shelf = bundle.hits.map(h => ({
        outlinePath: h.filePath, bookName: h.noteName, heading: h.heading, headingChain: h.headingChain,
        pdfLinktext: h.pdfName, page: h.pdfPage, rawCite: h.rawCite,
        score: h.retrievalScore ?? 0, queryEvidence: 'topic' as const, retrievalQuality: h.retrievalQuality,
        matchExcerpt: h.retrievalQuality?.evidence.slice(0, 500),
        visited: h === first,
    }));
    bundle.cursor = {
        cursorId: `resolved-${Date.now()}-${++resolvedSequence}`, cursorVersion: LIBRARY_CURSOR_VERSION,
        outlinePath: first.filePath, pdfLinktext: first.pdfName ?? '', pdfPath: first.pdfName ?? '',
        chapterFrom: first.pdfPage!, chapterTo: first.pdfPage!,
        availablePages: [first.pdfPage!], currentPage: first.pdfPage!,
        rawCite: first.rawCite ?? '', heading: first.heading, bookName: first.noteName,
        shelf, currentIndex: 0, kind: 'book', hasMoreInBook: false,
        searchPath: 'library', resolvedHitShelf: true,
    };
}
let resolvedSequence = 0;

/** Branch-local results meet only here. Existing primary order is stable;
 * relative scores from independent channels are never compared. */
export function completeSearchBundle(bundle: LibraryBundle, concepts: readonly Concept[], qs: Partial<QueryState>): LibraryBundle {
    validateSearchBundle(bundle, concepts, qs);
    const extra = qs.supplementalBundle;
    if (extra && extra !== bundle) {
        validateSearchBundle(extra, concepts, qs);
        if (!bundle.hits.length && extra.hits.length) bundle = extra;
        else {
            const keys = new Set(bundle.hits.map(h => resultKey(h.filePath, h.heading)));
            for (const hit of extra.hits) {
                const key = resultKey(hit.filePath, hit.heading);
                if (!keys.has(key) && bundle.hits.length < Math.max(1, qs.maxDeliveredHits ?? 6)) { keys.add(key); bundle.hits.push(hit); }
            }
        }
    }
    ensureHitShelf(bundle);
    if (bundle.cursor) {
        const keys = new Set(bundle.cursor.shelf.map(e => resultKey(e.outlinePath, e.heading)));
        const requirements = searchRequirements(concepts, qs);
        const additions = [...(extra?.cursor?.shelf ?? []), ...bundle.hits.map(h => ({
            outlinePath: h.filePath, bookName: h.noteName, heading: h.heading, headingChain: h.headingChain,
            pdfLinktext: h.pdfName, page: h.pdfPage, rawCite: h.rawCite, score: h.retrievalScore ?? 0,
            retrievalQuality: h.retrievalQuality, queryEvidence: 'topic' as const,
            matchExcerpt: h.retrievalQuality?.evidence,
        })), ...(qs.shelfCandidates ?? []).filter(c => c.originalBodyEvidence?.current?.() !== false).map(c => ({
            outlinePath: c.filePath, bookName: c.noteName, heading: c.heading, headingRaw: c.headingRaw,
            headingChain: c.headingChain, score: c.score, kind: c.kind,
            retrievalQuality: c.retrievalQuality, originalBodyEvidence: c.originalBodyEvidence,
            queryEvidence: c.queryEvidence, matchExcerpt: c.retrievalQuality?.evidence,
        }))];
        additions.sort((a, b) => qualityRank(b.retrievalQuality) - qualityRank(a.retrievalQuality));
        for (const entry of additions) {
            const key = resultKey(entry.outlinePath, entry.heading);
            if ((entry.retrievalQuality?.status !== 'direct' && !isShelfAlternative(entry.retrievalQuality, requirements))
                || keys.has(key) || bundle.cursor.shelf.length >= 24) continue;
            keys.add(key); bundle.cursor.shelf.push(entry);
        }
        const current = bundle.cursor.shelf[bundle.cursor.currentIndex];
        bundle.cursor.shelf = selectShelfEntries(bundle.cursor.shelf, requirements);
        if (current) bundle.cursor.currentIndex = bundle.cursor.shelf.indexOf(current);
    }
    if (bundle.cursor) {
        bundle.cursor.searchRequirements = searchRequirements(concepts, qs);
        bundle.cursor.originalQuery = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
    }
    if (bundle.qualityDiagnostics) {
        bundle.qualityDiagnostics.distinctHits = new Set(bundle.hits.map(h => resultKey(h.filePath, h.heading))).size;
        bundle.qualityDiagnostics.switchable = bundle.cursor?.shelf.length ?? 0;
    }
    return bundle;
}

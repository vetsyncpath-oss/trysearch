import { scoreProximity, normalizeProximityContext, type ProximityConcept, type ProximityContext, type ProximityScore } from './SearchProximity';
import { detectIntentConcepts } from '../concepts/IntentResolver';
import { directionConflict } from './QueryConstraints';
import { extractSpeciesMentioned, inferQuerySpecies } from './LibraryScoring';
import { foldYo, searchAliasCount, searchAliasSpans, searchTermKey, splitPhraseWords, stripPdfWikilinks } from '../TextUtils';
import { buildSearchPlan, planMatchesConcepts } from './LibrarySearchPlanner';
import type { Concept } from '../concepts/ConceptBuilder';
import type { QueryState } from './LibraryQueryState';
import type { LibraryBundle, LibraryHit } from './LibraryRetrieverTypes';
import { LIBRARY_CURSOR_VERSION } from './LibraryRetrieverTypes';
import type { ShelfEntry } from './LibraryRetrieverTypes';
import { resultKey } from './ResultIdentity';
export { resultKey } from './ResultIdentity';

export interface SearchRequirement {
    /** Soft aspects participate in ranking, not mandatory coverage. Stored once on the first requirement. */
    aspects?: ProximityConcept[];
    source: string;
    terms: string[];
    main: boolean;
    species: boolean;
    /** Anatomical requirements need to describe the requested topic itself. */
    anatomy?: boolean;
    /** Parent animal is only for conflict detection, never breed coverage. */
    speciesKeys?: string[];
    abbreviations: string[];
    provenance: 'concept' | 'uncovered-token';
    /** A qualifier belonging to one composite concept, not a global condition. */
    derivedFrom?: string;
}

export interface RetrievalQuality {
    aspectMatched?: string[];
    aspectMissing?: string[];
    proximity?: ProximityScore;
    status: 'direct' | 'partial' | 'incidental' | 'unverified';
    matched: string[];
    missing: string[];
    weak: string[];
    topicAligned: boolean;
    reason: string;
    evidence: string;
}

/** Keep each Markdown passage with only its real parent headings. */
export function splitMarkdownSections(content: string): Array<{ headings: string[]; text: string }> {
    const sections: Array<{ headings: string[]; text: string }> = [];
    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
    let start = 0;
    if (lines[0]?.trim() === '---') {
        const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
        if (end > 0) start = end + 1;
    }
    const headings: Array<{ level: number; text: string }> = [];
    let body: string[] = [];
    let fence: { marker: string; length: number } | null = null;
    const flush = () => {
        const text = body.join('\n').trim();
        if (text) sections.push({ headings: headings.map(h => h.text), text });
        body = [];
    };
    for (let i = start; i < lines.length; i++) {
        const line = lines[i];
        const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (fenceMatch) {
            const marker = fenceMatch[1][0];
            if (!fence) fence = { marker, length: fenceMatch[1].length };
            else if (marker === fence.marker && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()) fence = null;
            continue;
        }
        if (fence) continue;
        const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/);
        if (!heading) { body.push(line); continue; }
        flush();
        const level = heading[1].length;
        while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
        headings.push({ level, text: heading[2].replace(/[ \t]+#+[ \t]*$/, '').trim() });
    }
    flush();
    return sections;
}

/** A requirement survives parsing even if it has no dictionary entry. */
export function searchRequirements(concepts: readonly Concept[], qs?: Partial<QueryState>): SearchRequirement[] {
    const plan = qs?.plan;
    const hard = plan && planMatchesConcepts(plan, concepts)
        && plan.R.every(p => p.concept.isImplicit === concepts[p.idx].isImplicit)
        ? plan.R_hard : buildSearchPlan(concepts, null).R_hard;
    const requirements: SearchRequirement[] = hard.map(p => {
        const concept = concepts[p.idx] ?? p.concept;
        return { source: concept.source, terms: [...new Set([concept.source, ...concept.terms, ...(concept.synonyms ?? [])])],
            main: concept.isMain === true, species: concept.class === 'species', anatomy: concept.class === 'anatomy',
            speciesKeys: concept.class === 'species' ? [...inferQuerySpecies(concept)] : undefined,
            abbreviations: [...(concept.abbreviations ?? [])], provenance: 'concept' };
    });
    for (const token of qs?.roleTelemetry?.tokens ?? []) {
        if (detectIntentConcepts(token.token).length || token.covered || token.consumedByPhrase || !['head', 'modifier-gen', 'modifier-adj'].includes(token.role)) continue;
        if (requirements.some(r => r.source === token.token)) continue;
        requirements.push({ source: token.token, terms: [token.token], main: false,
            species: false, abbreviations: [], provenance: 'uncovered-token' });
    }
    for (const r of requirements) {
        // Query-local hypotheses never modify the dictionary or remove a requirement.
        // These are alternatives for an independent modifier, never for the
        // complete disease/procedure named by a multi-word requirement.
        const standaloneModifier = !/\s/u.test(r.source.trim());
        const qualifiers = !standaloneModifier ? [] : /^(повышен|увеличен)/iu.test(r.source) ? ['повышение', 'увеличение', 'increased', 'elevated']
            : /^(понижен|снижен|уменьшен)/iu.test(r.source) ? ['понижение', 'снижение', 'decreased', 'reduced']
            : /^(хроническ|chronic)/iu.test(r.source) ? ['хронический', 'chronic']
            : /^(остр|acute)/iu.test(r.source) ? ['острый', 'acute'] : [];
        // Dictionary entries may already contain the same overly broad modifier.
        const broadModifiers = /^(?:остр(?:ый|ая|ое|ые|ой|ого|ому|ым|ом|ую|ых|ыми)?|acute|хроническ(?:ий|ая|ое|ие|ой|ого|ому|им|ом|ую|их|ими)?|chronic|повышени[ея]|увеличени[ея]|increased?|increase|elevation|rise|enhancement|increment|elevated|понижени[ея]|снижени[ея]|уменьшени[ея]|decreased?|decrease|reduction|lowering|decline|drop|reduced)$/iu;
        r.terms = [...new Set([...r.terms, ...qualifiers, ...(qs?.rescueAliases?.[r.source] ?? [])])]
            .filter(t => standaloneModifier || !broadModifiers.test(t.trim()));
    }
    // A generic synonym may identify the subject while silently dropping the
    // user's explicit acute/chronic/direction qualifier. Keep that qualifier as
    // an independent condition so the source remains a useful partial match,
    // but cannot be reported as a full match without supporting the qualifier.
    const modifierGroups: Array<{ key: string; matches: RegExp; terms: string[] }> = [
        { key: 'острый', matches: /^(?:остр(?:ый|ая|ое|ые|ой|ого|ому|ым|ом|ую|ых|ыми)|acute)$/iu,
            terms: ['острый', 'острая', 'острое', 'acute'] },
        { key: 'хронический', matches: /^(?:хроническ(?:ий|ая|ое|ие|ой|ого|ому|им|ом|ую|их|ими)|chronic)$/iu,
            terms: ['хронический', 'хроническая', 'хроническое', 'chronic'] },
        { key: 'повышение', matches: /^(?:повышени[ея]|повышенн(?:ый|ая|ое|ые)|увеличени[ея]|увеличенн(?:ый|ая|ое|ые)|increased?|elevated)$/iu,
            terms: ['повышение', 'повышенный', 'увеличение', 'увеличенный', 'increase', 'increased', 'elevation', 'elevated'] },
        { key: 'снижение', matches: /^(?:понижени[ея]|пониженн(?:ый|ая|ое|ые)|снижени[ея]|сниженн(?:ый|ая|ое|ые)|уменьшени[ея]|decreased?|reduced)$/iu,
            terms: ['понижение', 'снижение', 'сниженный', 'уменьшение', 'decrease', 'decreased', 'reduction', 'reduced'] },
    ];
    const baseRequirements = [...requirements];
    for (const r of baseRequirements) {
        const words = r.source.trim().split(/\s+/u);
        if (words.length < 2) continue;
        const group = modifierGroups.find(g => g.matches.test(words[0]));
        if (!group) continue;
        const explicit = baseRequirements.some(other => other !== r
            && !/\s/u.test(other.source.trim()) && group.matches.test(other.source.trim()));
        if (!explicit) requirements.push({ source: group.key, terms: group.terms, main: false,
            species: false, abbreviations: [], provenance: 'concept', derivedFrom: r.source });
    }
    if (requirements.length) requirements[0].aspects = concepts.filter(c =>
        !requirements.some(r => r.source === c.source) && c.class !== 'species').map(c => ({
            source: c.source, terms: [...new Set([...c.terms, ...(c.synonyms ?? [])])], abbreviations: c.abbreviations,
        }));
    return requirements;
}

function matches(text: string, r: SearchRequirement): { strong: boolean; weak: boolean } {
    let strong = false, weak = false;
    for (const term of r.terms) {
        if (!term.trim() || !searchAliasCount(text, term, r.abbreviations, 1)) continue;
        const short = term.replace(/[^a-zа-яё0-9]/gi, '').length <= 3;
        const abbreviated = r.abbreviations.some(a => foldYo(a.toLowerCase()) === foldYo(term.toLowerCase()));
        if (short || abbreviated) {
            weak = true;
            // Explicit breed acronyms such as CKCS are searched as exact,
            // bounded aliases in the index; do not discard that same evidence
            // during final quality assessment. Short ambiguous codes remain weak.
            if (r.species && abbreviated && term.replace(/[^a-zа-яё0-9]/gi, '').length >= 4) strong = true;
        } else strong = true;
    }
    // An explicitly abbreviation-only query remains searchable. An acronym alias
    // of a named disease cannot by itself prove that disease (ОПН in АИ-ОПН).
    if (weak && (r.source.replace(/[^a-zа-яё0-9]/gi, '').length <= 3
        || r.terms.every(t => t.replace(/[^a-zа-яё0-9]/gi, '').length <= 3))) strong = true;
    return { strong, weak };
}

/** Do not count the same lexical occurrence as two separate concepts. */
function requireDistinctOccurrences(source: string, required: readonly SearchRequirement[], found: Array<{ strong: boolean; weak: boolean }>): void {
    const groups = new Map<string, number[]>();
    const aliases: string[][] = required.map(() => []);
    required.forEach((r, i) => {
        if (!found[i].strong) return;
        const matching = r.terms.filter(t => t.trim() && searchAliasCount(source, t, r.abbreviations, 1));
        aliases[i] = matching;
        // Multiword or unrelated alternatives can independently prove coverage;
        // leave them to the ordinary matcher rather than guessing their spans.
        if (!matching.length || matching.some(t => !/^[\p{L}\p{N}]+$/u.test(t.trim()))) return;
        const keys = new Set(matching.map(t => searchTermKey(t)));
        if (keys.size !== 1) return;
        const key = [...keys][0];
        groups.set(key, [...(groups.get(key) ?? []), i]);
    });
    for (const indices of groups.values()) {
        if (indices.length < 2) continue;
        const count = Math.max(...indices.flatMap(i => required[i].terms.map(t =>
            searchAliasCount(source, t, required[i].abbreviations, indices.length))));
        for (const i of indices.slice(count)) found[i] = { strong: false, weak: false };
    }

    // A multiword alias and an alias contained inside it can collide too
    // ("urinary retention" versus "retention"). Only calculate spans for
    // genuinely overlapping matched aliases, avoiding an expensive per-word
    // scan for the normal case with independent concepts.
    const spanCache = new Map<number, Array<[number, number]> | null>();
    const spansFor = (i: number): Array<[number, number]> | null => {
        const cached = spanCache.get(i);
        if (cached !== undefined) return cached;
        const spans: Array<[number, number]> = [];
        for (const alias of aliases[i]) {
            const occurrences = searchAliasSpans(source, alias, required[i].abbreviations, 64);
            if (occurrences.length >= 64) { spanCache.set(i, null); return null; }
            for (const [start, end] of occurrences) {
                const text = source.slice(start, end);
                // Unicode case folding can change string length; an offset we
                // cannot verify against the original text is not safe to use.
                if (!searchAliasCount(text, alias, required[i].abbreviations, 1)) { spanCache.set(i, null); return null; }
                if (matches(text, required[i]).strong) spans.push([start, end]);
            }
        }
        spanCache.set(i, spans);
        return spans;
    };
    for (let i = 0; i < required.length; i++) for (let j = i + 1; j < required.length; j++) {
        if (!found[i].strong || !found[j].strong || required[i].derivedFrom || required[j].derivedFrom) continue;
        const overlap = aliases[i].some(a => aliases[j].some(b =>
            (splitPhraseWords(a).length > 1 || splitPhraseWords(b).length > 1)
            && (searchAliasCount(a, b, required[j].abbreviations, 1) || searchAliasCount(b, a, required[i].abbreviations, 1))));
        if (!overlap) continue;
        const left = spansFor(i), right = spansFor(j);
        // If the span scanner cannot represent an alias, preserve the normal
        // matcher rather than turning an unknown case into a false negative.
        if (left?.length && right?.length && !left.some(a => right.some(b => a[1] <= b[0] || b[1] <= a[0])))
            found[j] = { strong: false, weak: false };
    }
}

function speciesMentioned(text: string): Set<string> {
    const normalized = text.replace(/[-/\u2013\u2014]/g, ' ');
    const species = extractSpeciesMentioned(normalized);
    if (/(?:^|[^\p{L}\p{N}])мышон(?:ок|ка|ку|ком|ке)(?=$|[^\p{L}\p{N}])/iu.test(normalized)) species.add('rodent');
    return species;
}

/** Keep comparison targets as related context, not proof of the primary site. */
function withoutComparisonTargets(text: string): string {
    const marker = /(?:\b(?:than|versus|compared\s+(?:with|to)|as\s+opposed\s+to)\b|(?:^|[^\p{L}\p{N}])(?:чем|по\s+сравнению\s+с|в\s+сравнении\s+с|в\s+отличие\s+от)(?=$|[^\p{L}\p{N}]))/iu;
    return text.split(/(?<=[.!?])\s+|\n+/u).map(sentence => {
        const match = marker.exec(sentence);
        return match ? sentence.slice(0, match.index) : sentence;
    }).join('\n');
}

/** Source-local coverage: paragraph, explicit page or verified chapter; never unrelated hits. */
export function assessRetrieval(
    heading: string, text: string, requirements: readonly SearchRequirement[],
    query = '', context?: ProximityContext, verifiedSection = false,
): RetrievalQuality {
    // Marked-up multi-page text must never be tested as a single paragraph.
    // Do this even when the caller did not supply a page context.
    const marked = normalizeProximityContext({ pages: [{ page: 1, text: text ?? '' }] });
    const hasMultipleMarkedPages = (marked?.pages.length ?? 0) > 1;
    context = normalizeProximityContext(context ?? (hasMultipleMarkedPages ? marked : undefined));
    const title = stripPdfWikilinks(heading ?? '');
    const body = stripPdfWikilinks(text ?? '');
    const contradiction = directionConflict(query, title);
    const nonSpecies = requirements.filter(r => !r.species);
    // Species is a hard requirement whenever it is present in the plan. A
    // species-free general source may remain useful, but is not a full match.
    const required = [...requirements];
    const topicTitle = title.replace(/^\d+(?:\.\d+)*[.\s-]+/, '').split(/\.\s+(?=[A-ZА-Я])/)[0];
    const topicRequirements = nonSpecies.length ? nonSpecies : required;
    const topicAligned = topicRequirements.length > 0 && topicRequirements.every(r => matches(topicTitle, r).strong);
    const wantedSpecies = new Set(requirements.filter(r => r.species).flatMap(r => r.speciesKeys ?? [...speciesMentioned(r.terms.join(' '))]));
    // Distance is a rank, not a 1200-character exclusion threshold.
    const rankingConcepts = [...requirements, ...requirements.flatMap(r => r.aspects ?? [])];
    const proximity = scoreProximity(title, body, rankingConcepts, context);
    function* passages(): Generator<{ text: string; scope?: ProximityContext }> {
        if (!body.trim()) yield { text: '' };
        if (!hasMultipleMarkedPages)
            for (const paragraph of body.split(/\n\s*\n/)) yield { text: paragraph };
        for (const page of context?.pages ?? []) yield { text: page.text, scope: { pages: [page] } };
        const chapter = context?.chapter;
        if (chapter?.verified === true && context!.pages.every(p => p.page >= chapter.from && p.page <= chapter.to))
            yield { text: context!.pages.map(p => p.text).join('\n\n'), scope: context };
    }
    let best: RetrievalQuality = { status: 'unverified', matched: [], missing: required.map(r => r.source),
        weak: [], topicAligned, proximity, reason: 'no-source-evidence', evidence: '' };
    for (const unit of passages()) {
        const passage = unit.text;
        const source = `${title}\n${passage}`;
        const actualSpecies = speciesMentioned(source);
        const found = required.map(r => {
            const match = matches(source, r);
            if (!r.species || match.strong) return match;
            // Common three-letter names such as "cat" are not an ambiguous
            // disease acronym when the species detector identifies that animal.
            const requested = speciesMentioned([r.source, ...r.terms].join(' '));
            return [...requested].some(s => actualSpecies.has(s)) ? { ...match, strong: true } : match;
        });
        // In an ordinary query, "oral melanoma ... than cutaneous tumors"
        // does not establish that this passage is about a cutaneous melanoma.
        // Comparison questions intentionally retain both sides.
        if (!/сравн|различи|отличи|compar|\bversus\b|\bvs\.?\b/iu.test(query)) {
            const primaryText = withoutComparisonTargets(passage);
            required.forEach((r, i) => {
                if (!r.anatomy || !found[i].strong || matches(title, r).strong) return;
                if (matches(passage, r).strong && !matches(primaryText, r).strong)
                    found[i] = { strong: false, weak: false };
            });
        }
        requireDistinctOccurrences(source, required, found);
        const matched = required.filter((_, i) => found[i].strong).map(r => r.source);
        const missing = required.filter((_, i) => !found[i].strong).map(r => r.source);
        const weak = required.filter((_, i) => found[i].weak && !found[i].strong).map(r => r.source);
        const speciesConflict = wantedSpecies.size > 0 && actualSpecies.size > 0
            && ![...actualSpecies].some(s => wantedSpecies.has(s));
        const caution = !topicAligned && /contraindicat|use with caution|history of|противопоказ|с осторожност/iu.test(passage);
        const asksCaution = /побочн|противопоказ|adverse|contraindicat/iu.test(query);
        // A matching heading proposes a source, but an empty or unrelated
        // passage cannot be treated as verified source text. A heading may
        // still provide context when the passage itself mentions the subject.
        const allInTitle = required.length > 0 && required.every(r => matches(title, r).strong);
        const mains = required.filter(r => r.main && !r.species);
        const subjectRequirements = mains.length ? mains : required.filter(r => r.provenance === 'concept').slice(0, 1);
        const titleOnly = !verifiedSection && allInTitle && subjectRequirements.length > 0
            && !subjectRequirements.some(r => matches(passage, r).strong);
        const status = contradiction || speciesConflict ? 'partial' : !required.length ? 'unverified'
            : (!passage.trim() || titleOnly) ? (matched.length ? 'partial' : 'unverified')
            : caution && !asksCaution ? 'incidental'
            : missing.length ? matched.length || weak.length ? 'partial' : 'unverified' : 'direct';
        const aspects = requirements.flatMap(r => r.aspects ?? []);
        const aspectMatched = aspects.filter(a => matches(source, { ...a, abbreviations: a.abbreviations ?? [] } as SearchRequirement).strong).map(a => a.source);
        const q: RetrievalQuality = { status, matched, missing, weak, topicAligned,
            aspectMatched, aspectMissing: aspects.filter(a => !aspectMatched.includes(a.source)).map(a => a.source),
            proximity: scoreProximity(title, passage, rankingConcepts, unit.scope),
            reason: contradiction ? 'opposite-direction' : speciesConflict ? 'species-conflict'
                : (!passage.trim() || titleOnly) ? 'heading-only' : status === 'incidental' ? 'contraindication-mention'
                : missing.length ? 'missing-required-concepts' : 'local-source-evidence',
            evidence: passage };
        if (qualityRank(q) > qualityRank(best) || (qualityRank(q) === qualityRank(best) && matched.length > best.matched.length)) best = q;
        if (q.status === 'direct' && !q.aspectMissing?.length && (q.proximity?.level ?? 0) >= proximity.level) return q;
    }
    return best;
}

/** Only use chapter proof for a delivered hit when its actual source pages are
 * also present in the delivered bundle. A retained ranking snippet on another
 * page cannot silently certify unrelated page text or its citation. */
export function deliveredProximityContext(hit: LibraryHit, hits: readonly LibraryHit[] = [hit]): ProximityContext | undefined {
    const fallback = hit.pdfPage && hit.text ? { pages: [{ page: hit.pdfPage, text: hit.text }] } : undefined;
    const context = normalizeProximityContext(hit.proximityContext);
    if (!context?.pages.length) return fallback;
    const pages = hits.filter(other => other.filePath === hit.filePath && other.heading === hit.heading
        && other.pdfName === hit.pdfName && !!other.pdfPage && !!other.text)
        .flatMap(other => normalizeProximityContext({ pages: [{ page: other.pdfPage!, text: other.text }] })?.pages ?? []);
    const supplied = context.pages.every(proof => !!proof.text.trim()
        && pages.some(page => page.page === proof.page && page.text.includes(proof.text)));
    return supplied ? context : fallback;
}

export function shelfProximityContext(entry: ShelfEntry): ProximityContext | undefined {
    if (entry.parentCandidate && entry.originalBodyEvidence?.current?.() !== true) return undefined;
    const chapter = entry.chapterEvidence;
    if (chapter?.verified === true) return { pages: chapter.pages.map(p => ({ page: p.page, text: p.snippet })), chapter };
    const proof = entry.originalBodyEvidence;
    if (proof?.status === 'confirmed' && proof.current?.() !== false)
        return { pages: proof.pages.map(p => ({ page: p.page, text: p.snippet })), chapter: { from: proof.from, to: proof.to, verified: true } };
    return entry.page && entry.matchExcerpt ? { pages: [{ page: entry.page, text: entry.matchExcerpt }] } : undefined;
}

export function qualityRank(q?: RetrievalQuality): number {
    if (!q) return 0;
    const aspectTotal = (q.aspectMatched?.length ?? 0) + (q.aspectMissing?.length ?? 0);
    const aspectCoverage = aspectTotal ? (q.aspectMatched?.length ?? 0) / aspectTotal : 0;
    // Proximity tiers are ordered first: a soft aspect must not lift a
    // chapter-wide co-occurrence above a real phrase or a single paragraph.
    return q.status === 'direct' ? 100 + 50 * aspectCoverage + (q.proximity?.level ?? 0) * 100 + (q.topicAligned ? 1 : 0)
        + Math.min(0.9, 1 / (1 + (q.proximity?.span ?? 1000)))
        : q.status === 'partial' ? 2 + 0.1 * aspectCoverage + 0.01 * (q.proximity?.level ?? 0)
            + (q.topicAligned ? 0.001 : 0) : q.status === 'incidental' ? 1 : 0;
}

/** Compare candidates without letting a parent expansion replace a direct original hit. */
export function compareEvidencePriority(a: { retrievalQuality?: RetrievalQuality; parentCandidate?: boolean;
    originalBodyEvidence?: { status: string; current?: () => boolean; parentProximity?: { level: number } } },
    b: { retrievalQuality?: RetrievalQuality; parentCandidate?: boolean;
        originalBodyEvidence?: { status: string; current?: () => boolean; parentProximity?: { level: number } } }): number {
    const aDirect = a.retrievalQuality?.status === 'direct' && (!a.parentCandidate || a.originalBodyEvidence?.current?.() === true);
    const bDirect = b.retrievalQuality?.status === 'direct' && (!b.parentCandidate || b.originalBodyEvidence?.current?.() === true);
    if (aDirect !== bDirect) return bDirect ? 1 : -1;
    if (aDirect && bDirect && !!a.parentCandidate !== !!b.parentCandidate)
        return a.parentCandidate ? 1 : -1;
    if (a.parentCandidate && b.parentCandidate) {
        const rank = (x: typeof a) => x.originalBodyEvidence?.status === 'confirmed'
            && x.originalBodyEvidence.current?.() !== false ? x.originalBodyEvidence.parentProximity?.level ?? 0 : 0;
        const diff = rank(b) - rank(a);
        if (diff) return diff;
    }
    return qualityRank(b.retrievalQuality) - qualityRank(a.retrievalQuality);
}

/** A partial source remains explicitly partial, including fallback delivery.
 * It must cover a subject anchor, with no explicit direction/species conflict
 * or incidental-only evidence. */
export function isShelfAlternative(q: RetrievalQuality | undefined, requirements: readonly SearchRequirement[]): boolean {
    if (!q || q.status !== 'partial' || !['missing-required-concepts', 'heading-only'].includes(q.reason) || !q.matched.length) return false;
    const required = requirements.filter(r => !r.species);
    const mains = required.filter(r => r.main);
    // A long modifier tail must not exclude a chapter about the actual subject.
    // Without an explicit main (e.g. a procedure), anchor to the first concept,
    // never to an uncovered modifier alone.
    const anchors = mains.length ? mains : required.filter(r => r.provenance === 'concept').slice(0, 1);
    return anchors.length ? anchors.some(r => q.matched.includes(r.source))
        : q.matched.length >= Math.ceil(required.length / 2);
}

/** Within one book, preserve relevance tiers and then use chapter concentration. */
export function compareBookShelfEntries(a: ShelfEntry, b: ShelfEntry): number {
    const tier = (e: ShelfEntry): number => {
        const q = e.retrievalQuality;
        if (q?.reason === 'species-conflict' || q?.reason === 'opposite-direction' || q?.status === 'incidental') return 0;
        if (e.needsSourceCheck) return 1;
        return q?.status === 'direct' ? 4 : q?.status === 'partial' ? 3 : 2;
    };
    const rank = (e: ShelfEntry): number => {
        const value = e.chapterScore ?? e.cdScore ?? e.bodyRawScore ?? e.score;
        return Number.isFinite(value) ? value : 0;
    };
    return tier(b) - tier(a) || rank(b) - rank(a);
}

/** Keep supported sources first; use real weaker candidates to fill up to five. */
export function selectShelfEntries(entries: ShelfEntry[], requirements: readonly SearchRequirement[], capacity = 24, bookSearch = false): ShelfEntry[] {
    const byKey = new Map<string, ShelfEntry>();
    const evidenceTier = (e: ShelfEntry): number => {
        if (!e.needsSourceCheck && e.retrievalQuality?.status === 'direct') return 5;
        if (!e.needsSourceCheck && isShelfAlternative(e.retrievalQuality, requirements)) return 4;
        if (e.needsSourceCheck && e.retrievalQuality?.status === 'direct') return 3;
        if (e.needsSourceCheck && isShelfAlternative(e.retrievalQuality, requirements)) return 2;
        return 1;
    };
    for (const e of entries) {
        if (e.retrievalQuality?.reason === 'heading-only' && !e.retrievalQuality.evidence.trim()) e.needsSourceCheck = true;
        if (e.parentCandidate && e.originalBodyEvidence?.current?.() !== true) e.needsSourceCheck = true;
        const key = resultKey(e.outlinePath, e.heading, e.headingRaw);
        const old = byKey.get(key);
        if (!old || evidenceTier(e) > evidenceTier(old)
            || (evidenceTier(e) === evidenceTier(old) && (bookSearch
                ? compareBookShelfEntries(e, old) < 0 : compareEvidencePriority(e, old) < 0))) byKey.set(key, e);
    }
    const distinct = [...byKey.values()];
    if (bookSearch) {
        for (const e of distinct) {
            const supported = !e.needsSourceCheck && (e.retrievalQuality?.status === 'direct'
                || isShelfAlternative(e.retrievalQuality, requirements));
            e.isWeakAlternative = !supported;
            if (e.retrievalQuality?.status !== 'direct') e.isTopMatch = false;
        }
        return distinct.sort(compareBookShelfEntries).slice(0, capacity);
    }
    const direct = distinct.filter(e => !e.needsSourceCheck && e.retrievalQuality?.status === 'direct')
        .sort((a, b) => compareEvidencePriority(a, b) || b.score - a.score);
    // A specific breed plus a common topic can generate hundreds of generic
    // topic-only chapters. Keep a small fallback without letting it dominate
    // either the initial shelf or a subsequent wave.
    const specificSpecies = new Set(requirements.filter(r => r.species && r.terms.some(t =>
        (t.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 2)).map(r => r.source));
    let genericCount = 0;
    const keepSpecificFallback = (e: ShelfEntry) => {
        const missingSpecific = e.retrievalQuality?.missing?.some(source => specificSpecies.has(source));
        if (!missingSpecific) return true;
        return genericCount++ < (direct.length ? 3 : 5);
    };
    const partial = distinct.filter(e => !e.needsSourceCheck && isShelfAlternative(e.retrievalQuality, requirements))
        .sort((a, b) => b.retrievalQuality!.matched.length - a.retrievalQuality!.matched.length
            || (b.retrievalQuality!.proximity?.level ?? 0) - (a.retrievalQuality!.proximity?.level ?? 0) || b.score - a.score)
        .filter(keepSpecificFallback)
        .slice(0, Math.max(0, capacity - direct.length));
    // A subject-backed title remains useful beyond five even when its source
    // text has not been checked yet; display that uncertainty explicitly.
    const uncheckedTopic = distinct.filter(e => e.needsSourceCheck
        && (e.retrievalQuality?.status === 'direct' || isShelfAlternative(e.retrievalQuality, requirements)))
        .sort((a, b) => compareEvidencePriority(a, b)
            || (Number.isFinite(b.score) ? b.score : 0) - (Number.isFinite(a.score) ? a.score : 0))
        .filter(keepSpecificFallback);
    const accepted = new Set([...direct, ...partial, ...uncheckedTopic]);
    const conflict = (e: ShelfEntry) => e.retrievalQuality?.reason === 'species-conflict'
        || e.retrievalQuality?.reason === 'opposite-direction' || e.retrievalQuality?.status === 'incidental';
    const weak = distinct.filter(e => !accepted.has(e) && !!e.outlinePath?.trim() && !!e.heading?.trim())
        .sort((a, b) => Number(conflict(a)) - Number(conflict(b))
            || (b.retrievalQuality?.matched?.length ?? 0) - (a.retrievalQuality?.matched?.length ?? 0)
            || (b.retrievalQuality?.weak?.length ?? 0) - (a.retrievalQuality?.weak?.length ?? 0)
            || (Number.isFinite(b.score) ? b.score : 0) - (Number.isFinite(a.score) ? a.score : 0))
        .filter(keepSpecificFallback)
        .slice(0, Math.max(0, Math.min(5, capacity) - direct.length - partial.length - uncheckedTopic.length));
    for (const e of direct) e.isWeakAlternative = false;
    for (const e of partial) { e.isWeakAlternative = false; e.isTopMatch = false; }
    for (const e of [...uncheckedTopic, ...weak]) { e.isWeakAlternative = true; e.isTopMatch = false; }
    return [...direct, ...partial, ...uncheckedTopic, ...weak].slice(0, capacity);
}

export function freshSearchBundle(bundle: LibraryBundle): LibraryBundle {
    // No cursor/arrays from the primary branch: fallback must not mutate them.
    return { note: bundle.note ?? null, source: 'none', hits: [], alternatives: [] };
}

/** A comparison source proves its own participant and all shared constraints. */
function comparisonRequirements(requirements: readonly SearchRequirement[], pair?: readonly string[], participants?: readonly string[]): SearchRequirement[] {
    if (!pair?.length || !participants?.length) return [...requirements];
    const selected = requirements.filter(r => {
        const scopedSource = r.derivedFrom ?? r.source;
        return !pair.includes(scopedSource) || participants.includes(scopedSource);
    });
    const aspects = requirements.flatMap(r => r.aspects ?? []);
    if (aspects.length && selected.length && !selected.some(r => r.aspects?.length))
        return selected.map((r, i) => i === 0 ? { ...r, aspects } : r);
    return selected;
}

function isOutlineOnly(text: string): boolean {
    const lines = (text ?? '').split('\n').map(s => s.trim()).filter(Boolean);
    if (!lines.length) return false;
    const links = lines.filter(s => /\[\[[^\]]+\]\]/.test(s)).length;
    return links >= 3 && links / lines.length >= 0.6;
}

/** A whole note can be supplied as context without joining unrelated sections as proof. */
function assessOutlineNote(path: string, text: string, requirements: readonly SearchRequirement[], query: string):
    { quality: RetrievalQuality; heading?: string } {
    let best: { quality: RetrievalQuality; heading?: string } | undefined;
    for (const section of splitMarkdownSections(text)) {
        // Ignore link-only outline rows, but keep explanatory paragraphs in
        // the same section even if most of its lines are PDF links.
        const content = section.text.split('\n').filter(line => {
            if (!line.trim()) return true;
            const prose = line.replace(/^\s*>\s*\[![^\]]+\][+-]?\s*/i, '')
                .replace(/\[\[[^\]]+\]\]/g, ' ').replace(/https?:\/\/\S+/g, ' ')
                .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
            return prose.length >= 3;
        }).join('\n').trim();
        if (!content) continue;
        const heading = section.headings.length ? section.headings.join(' > ') : path.split('/').pop()?.replace(/\.md$/i, '') ?? '';
        const quality = assessRetrieval(heading, content, requirements, query);
        if (!best || qualityRank(quality) > qualityRank(best.quality)) best = { quality, heading };
    }
    return best ?? { quality: { ...assessRetrieval('', '', requirements, query),
        status: 'unverified', reason: 'outline-only', evidence: '' } };
}

/** Apply the same final gate to ordinary, body, deep and terminal output. */
/** An outline ancestor is a retrieval hint unless a local Markdown section proves ancestry. */
export function evidenceHeading(heading: string, chain?: readonly string[], verifiedSection = false): string {
    return verifiedSection && chain?.length ? [...chain, heading].join('\n') : heading;
}

export function validateSearchBundle(bundle: LibraryBundle, concepts: readonly Concept[], qs: Partial<QueryState>, opts: {
    allowPartialHit?: boolean;
    /** Only a manually selected weak source may be opened without a full match. */
    allowWeakHitFor?: { path: string; heading: string; headingRaw?: string };
} = {}): LibraryBundle {
    if (qs.forceBook) {
        bundle.hits = bundle.hits.filter(hit => hit.filePath === qs.forceBook);
        if (bundle.cursor?.shelf) {
            const current = bundle.cursor.shelf[bundle.cursor.currentIndex];
            bundle.cursor.shelf = bundle.cursor.shelf.filter(entry => entry.outlinePath === qs.forceBook);
            bundle.cursor.currentIndex = current ? bundle.cursor.shelf.indexOf(current) : -1;
        }
    }
    const requirements = concepts.length ? searchRequirements(concepts, qs) : bundle.cursor?.searchRequirements ?? [];
    if (!requirements.length) {
        if (qs.forceBook) {
            bundle.source = bundle.hits.length ? 'library' : 'none';
            if (bundle.cursor && !bundle.cursor.shelf.length) delete bundle.cursor;
            else if (bundle.cursor && !bundle.hits.length) bundle.cursor.shelfOnly = true;
        }
        return bundle;
    }
    const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? bundle.cursor?.originalQuery ?? '';
    const rejected = bundle.qualityDiagnostics?.rejected ?? [];
    const pair = bundle.comparisonParticipants ?? bundle.cursor?.comparisonParticipants;
    if (pair && !bundle.comparisonParticipants) bundle.comparisonParticipants = pair;
    // Recheck after each removal: a page initially present can itself fail the
    // output gate, and cannot then serve as evidence for another retained hit.
    let deliveredHits = bundle.hits.slice();
    for (;;) {
        const retained = deliveredHits.filter(hit => {
            const scoped = comparisonRequirements(requirements, pair, hit.comparisonParticipants);
            // A broad ancestral heading (e.g. "Fundamentals of Feline") is not
            // evidence that this paragraph discusses the requested principles.
            // Only a structurally parsed Markdown section can establish that its
            // ancestor chain actually encloses this text. Arbitrary PDF/outline
            // ancestors are not evidence for each paragraph.
            const localHeading = evidenceHeading(hit.heading, hit.headingChain, hit.source === 'section' && hit.markdownSectionVerified === true);
            if (hit.outlineNoteFallback) {
                const checked = assessOutlineNote(hit.filePath, hit.text, scoped, query);
                hit.retrievalQuality = checked.quality;
                hit.outlineEvidenceHeading = checked.heading;
            } else {
                hit.retrievalQuality = assessRetrieval(localHeading, hit.text, scoped, query, deliveredProximityContext(hit, deliveredHits),
                    hit.source === 'section' && hit.markdownSectionVerified === true);
            }
            if (!hit.outlineNoteFallback && hit.source === 'section' && isOutlineOnly(hit.text)) {
                hit.retrievalQuality = { ...hit.retrievalQuality, status: 'unverified', reason: 'outline-only', evidence: '' };
            }
            if (hit.retrievalQuality.status === 'direct') return true;
            if (opts.allowPartialHit && isShelfAlternative(hit.retrievalQuality, requirements)) return true;
            if (opts.allowWeakHitFor && hit.text?.trim()
                && resultKey(hit.filePath, hit.heading, hit.headingRaw) === resultKey(opts.allowWeakHitFor.path, opts.allowWeakHitFor.heading, opts.allowWeakHitFor.headingRaw)) return true;
            rejected.push({ key: resultKey(hit.filePath, hit.heading, hit.headingRaw), heading: hit.heading, ...hit.retrievalQuality });
            return false;
        });
        if (retained.length === deliveredHits.length) { bundle.hits = retained; break; }
        deliveredHits = retained;
    }
    if (!pair?.length) bundle.hits.sort((a, b) => qualityRank(b.retrievalQuality) - qualityRank(a.retrievalQuality));
    if (pair?.length) {
        const covered = new Set(bundle.hits.flatMap(h => h.comparisonParticipants ?? []));
        bundle.additionalNotFound = pair.some(p => !covered.has(p));
    }
    if (bundle.cursor?.shelf) {
        const current = bundle.cursor.shelf[bundle.cursor.currentIndex];
        for (const entry of bundle.cursor.shelf) {
            const delivered = bundle.hits.find(h => resultKey(h.filePath, h.heading, h.headingRaw) === resultKey(entry.outlinePath, entry.heading, entry.headingRaw));
            if (delivered) entry.needsSourceCheck = false;
            const invalidParentProof = entry.parentCandidate === true && entry.originalBodyEvidence?.current?.() !== true;
            const support = invalidParentProof ? '' : entry.chapterEvidence?.pages.map(p => p.snippet).join('\n\n')
                || (entry.originalBodyEvidence?.current?.() !== false ? entry.originalBodyEvidence?.pages?.map(p => p.snippet).join('\n\n') : undefined)
                || entry.retrievalQuality?.evidence || entry.matchExcerpt || '';
            if (invalidParentProof) { entry.needsSourceCheck = true; entry.matchExcerpt = undefined; }
            if (!delivered && !support.trim()) entry.needsSourceCheck = true;
            const participants = delivered?.comparisonParticipants ?? entry.comparisonParticipants ?? (pair?.length ? bundle.hits[0]?.comparisonParticipants : undefined);
            if (participants) entry.comparisonParticipants = [...participants];
            const scoped = comparisonRequirements(requirements, pair, participants);
            const sectionHeading = evidenceHeading(entry.heading, entry.headingChain, entry.markdownSectionVerified === true);
            entry.retrievalQuality = delivered?.retrievalQuality ?? assessRetrieval(sectionHeading, support, scoped, query, shelfProximityContext(entry));
        }
        const bookSearch = qs.bookSearch === true || bundle.cursor.bookSearch === true;
        bundle.cursor.shelf = selectShelfEntries(bundle.cursor.shelf, requirements, bookSearch ? Infinity : 24, bookSearch);
        const currentIsOnShelf = () => !!current && bundle.cursor!.shelf.some(entry =>
            resultKey(entry.outlinePath, entry.heading, entry.headingRaw) === resultKey(current.outlinePath, current.heading, current.headingRaw));
        // Explicit navigation may target a partial source beyond the refill cap.
        if (opts.allowPartialHit && current && isShelfAlternative(current.retrievalQuality, requirements)
            && !currentIsOnShelf()) bundle.cursor.shelf.push(current);
        if (opts.allowWeakHitFor && current && !currentIsOnShelf()
            && resultKey(current.outlinePath, current.heading, current.headingRaw) === resultKey(opts.allowWeakHitFor.path, opts.allowWeakHitFor.heading, opts.allowWeakHitFor.headingRaw))
            bundle.cursor.shelf.push(current);
        let index = current ? bundle.cursor.shelf.indexOf(current) : -1;
        if (index < 0 && current) index = bundle.cursor.shelf.findIndex(entry =>
            resultKey(entry.outlinePath, entry.heading, entry.headingRaw) === resultKey(current.outlinePath, current.heading, current.headingRaw));
        const selected = index >= 0 ? bundle.cursor.shelf[index] : undefined;
        // Never silently point a cursor at a different chapter's text.
        if (index >= 0 && (selected?.retrievalQuality?.status === 'direct' || opts.allowPartialHit
            || !!opts.allowWeakHitFor || (!bundle.hits.length && isShelfAlternative(selected?.retrievalQuality, requirements)))) {
            bundle.cursor.currentIndex = index;
            if (bundle.hits.length) bundle.cursor.shelfOnly = false;
        }
        else if (!bundle.hits.length && bundle.cursor.shelf.length) {
            bundle.cursor.currentIndex = -1;
            bundle.cursor.shelfOnly = true;
        }
        else delete bundle.cursor;
    }
    bundle.source = bundle.hits.length ? 'library' : 'none';
    bundle.qualityDiagnostics = { requirements, rejected,
        distinctHits: new Set(bundle.hits.map(h => resultKey(h.filePath, h.heading, h.headingRaw))).size,
        switchable: bundle.cursor?.shelf.length ?? 0, target: 5, relevance: 'unjudged' };
    return bundle;
}

/** Build a switchable shelf for resolved PDF or Markdown hits. */
export function ensureHitShelf(bundle: LibraryBundle): void {
    if (!bundle.hits.length || bundle.cursor) return;
    const first = bundle.hits[0];
    const isNote = !first.pdfPage && first.source === 'section' && !!first.filePath;
    if (!first.pdfPage && !isNote) return;
    const shelf = bundle.hits.map(h => ({
        outlinePath: h.filePath, bookName: h.noteName, heading: h.heading, headingRaw: h.headingRaw, headingChain: h.headingChain,
        pdfLinktext: h.pdfName, page: h.pdfPage, rawCite: h.rawCite,
        score: h.retrievalScore ?? 0, queryEvidence: 'topic' as const, retrievalQuality: h.retrievalQuality,
        comparisonParticipants: h.comparisonParticipants,
        markdownSectionVerified: h.markdownSectionVerified,
        matchExcerpt: h.retrievalQuality?.evidence.slice(0, 500),
        visited: h === first,
    }));
    bundle.cursor = {
        cursorId: `resolved-${Date.now()}-${++resolvedSequence}`, cursorVersion: LIBRARY_CURSOR_VERSION,
        outlinePath: first.filePath, pdfLinktext: first.pdfName ?? '', pdfPath: first.pdfName ?? '',
        chapterFrom: first.pdfPage ?? 0, chapterTo: first.pdfPage ?? 0,
        availablePages: [first.pdfPage ?? 0], currentPage: first.pdfPage ?? 0,
        rawCite: first.rawCite ?? (isNote ? `[[${first.filePath}]]` : ''), heading: first.heading, bookName: first.noteName,
        shelf, currentIndex: 0, kind: isNote ? 'article' : 'book', hasMoreInBook: false,
        isObsidianSearch: isNote, searchPath: isNote ? 'obsidian' : 'library', resolvedHitShelf: !isNote,
        comparisonParticipants: bundle.comparisonParticipants,
    };
}
let resolvedSequence = 0;

/** Branch-local results meet only here. Existing primary order is stable;
 * relative scores from independent channels are never compared. */
export function completeSearchBundle(bundle: LibraryBundle, concepts: readonly Concept[], qs: Partial<QueryState>): LibraryBundle {
    const originalHits = [...bundle.hits];
    validateSearchBundle(bundle, concepts, qs);
    const extra = qs.supplementalBundle;
    const extraOriginalHits = extra && extra !== bundle ? [...extra.hits] : [];
    if (extra && extra !== bundle) {
        validateSearchBundle(extra, concepts, qs);
        if (!bundle.hits.length && extra.hits.length) bundle = extra;
        else {
            const keys = new Set(bundle.hits.map(h => resultKey(h.filePath, h.heading, h.headingRaw)));
            for (const hit of extra.hits) {
                const key = resultKey(hit.filePath, hit.heading, hit.headingRaw);
                if (!keys.has(key) && bundle.hits.length < Math.max(1, qs.maxDeliveredHits ?? 6)) { keys.add(key); bundle.hits.push(hit); }
            }
        }
    }
    // A source-backed partial result is preferable to a false empty result.
    // Preserve its explicit partial status and missing concepts; never fabricate text.
    if (!bundle.hits.length) {
        const requirements = concepts.length ? searchRequirements(concepts, qs) : bundle.cursor?.searchRequirements ?? [];
        const partialHits = [...originalHits, ...extraOriginalHits].filter(h => (!qs.forceBook || h.filePath === qs.forceBook) && h.text?.trim()
            && isShelfAlternative(h.retrievalQuality, requirements));
        partialHits.sort((a, b) => (b.retrievalQuality?.matched.length ?? 0) - (a.retrievalQuality?.matched.length ?? 0)
            || (b.retrievalQuality?.proximity?.level ?? 0) - (a.retrievalQuality?.proximity?.level ?? 0));
        if (partialHits.length) {
            bundle.hits = [partialHits[0]];
            bundle.source = 'library';
            // Do not attach a different chapter's cursor to this fallback text.
            const current = bundle.cursor?.shelf[bundle.cursor.currentIndex];
            if (current && resultKey(current.outlinePath, current.heading, current.headingRaw) !== resultKey(partialHits[0].filePath, partialHits[0].heading, partialHits[0].headingRaw)) delete bundle.cursor;
        }
    }
    ensureHitShelf(bundle);
    if (bundle.cursor && qs.bookSearch) bundle.cursor.bookSearch = true;
    const requirements = concepts.length ? searchRequirements(concepts, qs) : bundle.cursor?.searchRequirements ?? [];
    const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? bundle.cursor?.originalQuery ?? '';
    const candidateEntries: ShelfEntry[] = (qs.shelfCandidates ?? [])
        .filter(c => !!c.filePath?.trim() && !!c.heading?.trim() && (!qs.forceBook || c.filePath === qs.forceBook))
        .map(c => {
            const bodyProof = c.originalBodyEvidence?.status === 'confirmed'
                && (c.parentCandidate ? c.originalBodyEvidence.current?.() === true : c.originalBodyEvidence.current?.() !== false)
                ? c.originalBodyEvidence : undefined;
            const pageProof = c.resolvedPageProof?.current?.() === true ? c.resolvedPageProof : undefined;
            const support = bodyProof?.pages.map(p => p.snippet).join('\n\n') || pageProof?.text || c.sectionText || '';
            return {
                outlinePath: c.filePath, bookName: c.noteName || c.filePath, heading: c.heading, headingRaw: c.headingRaw,
                headingChain: c.headingChain, score: Number.isFinite(c.score) ? c.score : 0, kind: c.kind,
                retrievalQuality: c.retrievalQuality ?? assessRetrieval(c.heading, support, requirements, query),
                originalBodyEvidence: bodyProof, queryEvidence: c.queryEvidence, parentCandidate: c.parentCandidate,
                pdfLinktext: pageProof?.pdfPath, page: pageProof?.page,
                rawCite: pageProof ? `[[${pageProof.pdfPath}#page=${pageProof.page}]]` : undefined,
                needsSourceCheck: !bodyProof && !pageProof,
                matchExcerpt: support || undefined,
            };
        });
    // An unverified candidate list can still be useful when there is no answer.
    // It carries no source text and has no current chapter until the user opens one.
    if (!bundle.cursor && !bundle.hits.length && candidateEntries.length) {
        const shelf = selectShelfEntries(candidateEntries, requirements, qs.bookSearch ? Infinity : 24, qs.bookSearch === true);
        if (shelf.length) bundle.cursor = {
            cursorId: `candidates-${Date.now()}-${++resolvedSequence}`, cursorVersion: LIBRARY_CURSOR_VERSION,
            outlinePath: '', pdfLinktext: '', pdfPath: '', chapterFrom: 0, chapterTo: 0,
            availablePages: [], currentPage: 0, rawCite: '', heading: '', bookName: '',
            shelf, currentIndex: -1, kind: 'book', shelfOnly: true, hasMoreInBook: false,
            searchPath: 'library', searchRequirements: requirements, originalQuery: query,
            bookSearch: qs.bookSearch ? true : undefined,
        };
    }
    if (bundle.cursor) {
        const keys = new Set(bundle.cursor.shelf.map(e => resultKey(e.outlinePath, e.heading, e.headingRaw)));
        const additions: ShelfEntry[] = [...(extra?.cursor?.shelf ?? []), ...bundle.hits.map(h => ({
            outlinePath: h.filePath, bookName: h.noteName, heading: h.heading, headingRaw: h.headingRaw, headingChain: h.headingChain,
            pdfLinktext: h.pdfName, page: h.pdfPage, rawCite: h.rawCite, score: h.retrievalScore ?? 0,
            retrievalQuality: h.retrievalQuality, queryEvidence: 'topic' as const,
            comparisonParticipants: h.comparisonParticipants,
            markdownSectionVerified: h.markdownSectionVerified,
            matchExcerpt: h.retrievalQuality?.evidence,
        })), ...candidateEntries];
        additions.sort((a, b) => Number(!!a.needsSourceCheck) - Number(!!b.needsSourceCheck)
            || qualityRank(b.retrievalQuality) - qualityRank(a.retrievalQuality));
        for (const entry of additions) {
            const key = resultKey(entry.outlinePath, entry.heading, entry.headingRaw);
            if (!entry.outlinePath?.trim() || !entry.heading?.trim() || keys.has(key)) continue;
            keys.add(key); bundle.cursor.shelf.push(entry);
        }
        const current = bundle.cursor.shelf[bundle.cursor.currentIndex];
        const bookSearch = qs.bookSearch === true || bundle.cursor.bookSearch === true;
        bundle.cursor.shelf = selectShelfEntries(bundle.cursor.shelf, requirements, bookSearch ? Infinity : 24, bookSearch);
        if (current) {
            bundle.cursor.currentIndex = bundle.cursor.shelf.indexOf(current);
            if (bundle.cursor.currentIndex < 0) bundle.cursor.currentIndex = bundle.cursor.shelf.findIndex(entry =>
                resultKey(entry.outlinePath, entry.heading, entry.headingRaw) === resultKey(current.outlinePath, current.heading, current.headingRaw));
        }
    }
    if (bundle.cursor) {
        if (concepts.length) bundle.cursor.searchRequirements = searchRequirements(concepts, qs);
        if (qs.roleTelemetry?.tokens) bundle.cursor.originalQuery = qs.roleTelemetry.tokens.map(t => t.token).join(' ');
        if (bundle.comparisonParticipants) bundle.cursor.comparisonParticipants = bundle.comparisonParticipants;
    }
    if (bundle.qualityDiagnostics) {
        bundle.qualityDiagnostics.distinctHits = new Set(bundle.hits.map(h => resultKey(h.filePath, h.heading, h.headingRaw))).size;
        bundle.qualityDiagnostics.switchable = bundle.cursor?.shelf.length ?? 0;
    }
    return bundle;
}

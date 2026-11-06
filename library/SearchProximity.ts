import { searchAliasCount, stripPdfWikilinks } from '../TextUtils';
export interface ProximityConcept { source: string; terms: string[]; abbreviations?: string[]; }
export interface ProximityContext {
    pages: Array<{ page: number; text: string }>;
    chapter?: { from: number; to: number; verified?: boolean };
}
export interface ProximityScore {
    tier: 'phrase' | 'paragraph' | 'page' | 'chapter' | 'partial';
    level: number;
    matched: number;
    total: number;
    span?: number;
    pages: number[];
}
const has = (text: string, c: ProximityConcept) => c.terms.some(t => searchAliasCount(text, t, c.abbreviations ?? [], 1) > 0);
/** Minimal token span; alternatives are OR within a concept, never extra concepts. */
function phraseSpan(text: string, concepts: readonly ProximityConcept[]): number | undefined {
    if (!concepts.length) return undefined;
    if (!concepts.every(c => has(text, c))) return undefined;
    const maxSpan = concepts.reduce((n, c) => n + Math.max(1, ...c.terms.map(t => (t.match(/[\p{L}\p{N}]+/gu) ?? []).length)), 0) + 2 * (concepts.length - 1);
    const tokens = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
    const words = tokens.map(t => t[0]);
    // A short token distance across sentences is not a phrase. Use the same
    // sentence/paragraph boundaries as the underlying phrase matcher.
    const sentence: number[] = [];
    for (let i = 0, current = 0; i < tokens.length; i++) {
        if (i && /[.!?;:。！？]|\n\s*\n/.test(text.slice(tokens[i - 1].index! + tokens[i - 1][0].length, tokens[i].index))) current++;
        sentence.push(current);
    }
    const occurrences: Array<{ start: number; end: number; concept: number; sentence: number }> = [];
    concepts.forEach((c, concept) => {
        const seen = new Set<string>();
        for (const alias of c.terms) {
            const parts = alias.match(/[\p{L}\p{N}]+/gu) ?? [];
            if (!parts.length) continue;
            // A one-word match is a paragraph hit, not a multiword phrase.
            if (concepts.length === 1 && parts.length < 2) continue;
            for (let i = 0; i + parts.length <= words.length; i++) {
                if (sentence[i] !== sentence[i + parts.length - 1]) continue;
                if (!parts.every((part, j) => searchAliasCount(words[i + j], part, c.abbreviations ?? [], 1) > 0)) continue;
                const key = `${i}:${i + parts.length}`;
                if (!seen.has(key)) { occurrences.push({ start: i, end: i + parts.length, concept, sentence: sentence[i] }); seen.add(key); }
            }
        }
    });
    occurrences.sort((a, b) => a.start - b.start || a.end - b.end);
    const counts = new Map<number, number>(); let left = 0, best = Infinity;
    for (let right = 0; right < occurrences.length; right++) {
        const r = occurrences[right]; counts.set(r.concept, (counts.get(r.concept) ?? 0) + 1);
        while (left < right && (r.sentence !== occurrences[left].sentence || r.start - occurrences[left].start > maxSpan)) {
            const l = occurrences[left++]; const n = counts.get(l.concept)! - 1;
            if (n) counts.set(l.concept, n); else counts.delete(l.concept);
        }
        while (counts.size === concepts.length) {
            const group = occurrences.slice(left, right + 1);
            const end = Math.max(...group.map(x => x.end));
            // All concepts must occupy distinct spans; overlapping synonyms cannot prove a pair.
            const selected = new Map<number, typeof r>();
            for (const o of group) if (!selected.has(o.concept)) selected.set(o.concept, o);
            const spans = [...selected.values()].sort((a, b) => a.start - b.start);
            const distinct = spans.every((o, i) => !i || spans[i - 1].end <= o.start);
            const width = end - occurrences[left].start;
            const occupied = spans.reduce((n, o) => n + o.end - o.start, 0);
            if (distinct && width - occupied <= 2 * (concepts.length - 1)) best = Math.min(best, width);
            const l = occurrences[left++]; const n = counts.get(l.concept)! - 1;
            if (n) counts.set(l.concept, n); else counts.delete(l.concept);
        }
    }
    return Number.isFinite(best) ? best : undefined;
}

export function scoreProximity(heading: string, text: string, concepts: readonly ProximityConcept[], context?: ProximityContext): ProximityScore {
    const title = stripPdfWikilinks(heading);
    const pages = context?.pages.filter(p => Number.isInteger(p.page) && p.page > 0) ?? [];
    const chunks = pages.length ? pages.map(p => ({ page: p.page, text: stripPdfWikilinks(p.text) })) : [{ page: 0, text: stripPdfWikilinks(text) }];
    let best: ProximityScore = { tier: 'partial', level: 0, matched: 0, total: concepts.length, pages: [] };
    if (!concepts.length) return best;
    const choose = (q: ProximityScore) => { if (q.level > best.level || (q.level === best.level && (q.matched > best.matched || ((q.span ?? Infinity) < (best.span ?? Infinity))))) best = q; };
    const cover = (s: string) => concepts.filter(c => has(s, c)).length;
    for (const chunk of chunks) {
        for (const paragraph of [title, ...chunk.text.split(/\n\s*\n/)].filter(Boolean)) {
            const span = phraseSpan(paragraph, concepts);
            const matched = cover(paragraph);
            choose({ tier: span !== undefined ? 'phrase' : matched === concepts.length ? 'paragraph' : 'partial', level: span !== undefined ? 4 : matched === concepts.length ? 3 : 0, matched, total: concepts.length, span, pages: chunk.page ? [chunk.page] : [] });
            // Once the highest available tier is found, do not scan the rest of a book.
            if (best.level === 4 || (concepts.length === 1 && best.level === 3)) return best;
        }
        const matched = cover(chunk.text);
        if (chunk.page && matched === concepts.length) choose({ tier: 'page', level: 2, matched, total: concepts.length, pages: [chunk.page] });
    }
    const chapter = context?.chapter;
    if (chapter?.verified === true && pages.length && pages.every(p => p.page >= chapter.from && p.page <= chapter.to)) {
        const matched = cover(`${title}\n${pages.map(p => p.text).join('\n\n')}`);
        if (matched === concepts.length) choose({ tier: 'chapter', level: 1, matched, total: concepts.length, span: Math.max(...pages.map(p => p.page)) - Math.min(...pages.map(p => p.page)), pages: pages.map(p => p.page) });
    }
    return best;
}

/** Preserve page boundaries in text assembled by the PDF helpers. */
export function normalizeProximityContext(context?: ProximityContext): ProximityContext | undefined {
    if (!context) return undefined;
    const pages = context.pages.flatMap(p => {
        const markers = [...p.text.matchAll(/^(?:\[стр\.\s*(\d+)\]|---\s*стр\.\s*(\d+)\s*---|##\s+Page\s+(\d+))\s*$/gm)];
        if (!markers.length) return [p];
        return markers.map((m, i) => ({page: Number(m[1] ?? m[2] ?? m[3]),
            text: p.text.slice(m.index! + m[0].length, markers[i + 1]?.index ?? p.text.length).trim()}));
    });
    return { ...context, pages };
}

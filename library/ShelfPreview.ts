import { searchAliasCount } from '../TextUtils';
import { shelfDisplayText } from './ShelfDisplay';
import type { ShelfEntry } from './LibraryRetrieverTypes';
import type { SearchRequirement } from './RetrievalQuality';
export interface ShelfPreview { text: string; label: string; matchedTerms: string[]; }
/** Display-only, source-backed preview for every retrieval channel. No reads or LLM. */
export function shelfPreview(entry: ShelfEntry, requirements: readonly SearchRequirement[] = []): ShelfPreview | undefined {
    const liveProof = entry.parentCandidate
        ? entry.originalBodyEvidence?.current?.() === true
        : entry.originalBodyEvidence?.current?.() !== false;
    const source = liveProof ? (entry.retrievalQuality?.evidence
        || entry.originalBodyEvidence?.pages.map(p => p.snippet).join('\n\n') || entry.matchExcerpt) : undefined;
    const clean = shelfDisplayText(source || entry.heading || '', !!source);
    if (!clean) return undefined;
    const concepts = requirements.flatMap(r => [r, ...(r.aspects ?? [])]);
    const alternatives = concepts.length ? concepts : [{ terms: entry.matchedTerms ?? [], abbreviations: [] }];
    const words = [...clean.matchAll(/[\p{L}\p{N}]+/gu)];
    const matches: { from: number; to: number }[] = [];
    const terms = alternatives.flatMap(concept => concept.terms.map(term => ({
        parts: term.match(/[\p{L}\p{N}]+/gu) ?? [], abbreviations: concept.abbreviations ?? [],
    })));
    for (let i = 0; i < words.length; i++) {
        if (matches.length && words[i].index! > Math.max(0, matches[0].from - 70) + 260) break;
        for (const { parts, abbreviations } of terms) {
            if (!parts.length || i + parts.length > words.length) continue;
            if (parts.every((part, j) => searchAliasCount(words[i + j][0], part, abbreviations, 1) > 0)) {
                const last = words[i + parts.length - 1];
                matches.push({ from: words[i].index!, to: last.index! + last[0].length });
            }
        }
    }
    const found = matches[0];
    const start = found ? Math.max(0, found.from - 70) : 0;
    const end = Math.min(clean.length, Math.max(start + 260, found?.to ?? 0));
    return {
        text: `${start ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`,
        label: source ? 'Фрагмент' : 'Заголовок',
        matchedTerms: [...new Set(matches.filter(m => m.to <= end).map(m => clean.slice(m.from, m.to)))],
    };
}

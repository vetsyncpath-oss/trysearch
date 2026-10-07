import { checkConceptsCoverage, extractBestSnippet, type Concept } from '../TextUtils';
import { isLikelyIndexPage, isLikelyReferences } from './BodySearchScoring';

export interface OriginalBodyEvidence {
    status: 'confirmed' | 'not-found' | 'partial' | 'unavailable';
    from: number;
    to: number;
    perConcept: boolean[];
    pages: Array<{ page: number; snippet: string }>;
}

/** Only original query concepts participate. Missing text never proves absence. */
export function verifyOriginalBody(
    texts: ReadonlyMap<number, string>, requested: readonly number[], concepts: Concept[],
    required: readonly number[], from: number, to: number, complete: boolean, excludeReferences = true,
): OriginalBodyEvidence {
    const perConcept = concepts.map(() => false);
    const pages: OriginalBodyEvidence['pages'] = [];
    let loaded = 0;
    for (const page of requested) {
        if (page < from || page > to) continue;
        const text = texts.get(page);
        if (!text?.trim()) continue;
        loaded++;
        if (isLikelyIndexPage(text) || (excludeReferences && isLikelyReferences(text))) continue;
        const coverage = checkConceptsCoverage(text, concepts);
        const addsEvidence = required.some(i => coverage.perConcept[i] && !perConcept[i]);
        coverage.perConcept.forEach((present, i) => { perConcept[i] ||= present; });
        if (addsEvidence) pages.push({ page, snippet: extractBestSnippet(text, concepts, 800) });
    }
    const confirmed = required.length > 0 && required.every(i => perConcept[i] === true);
    return { status: confirmed ? 'confirmed' : loaded === 0 ? 'unavailable'
        : complete && loaded === requested.length ? 'not-found' : 'partial', from, to, perConcept, pages };
}

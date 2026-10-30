import { searchAliasCount, foldYo, stripPdfWikilinks } from '../TextUtils';

/** Filenames and individual words of a compound phrase do not establish its topic. */
export function hasOriginalMainHeading(heading: string, concepts: readonly EvidenceConcept[]): boolean {
    const main = concepts.filter(c => c.isMain === true);
    const text = stripPdfWikilinks(heading);
    return main.length > 0 && main.every(c => c.terms.some(t =>
        t.length >= 3 && searchAliasCount(text, t, c.abbreviations, 1) > 0));
}

export function originalQueryPriority(candidate: { heading: string; originalBodyEvidence?: {
    status: string; current?: () => boolean;
} }, concepts: readonly EvidenceConcept[]): number {
    const proof = candidate.originalBodyEvidence;
    if (proof?.status === 'confirmed' && proof.current?.() !== false) return 2;
    return hasOriginalMainHeading(candidate.heading, concepts) ? 1 : 0;
}

export type QueryEvidence = 'topic' | 'mention' | 'abbreviation' | 'related' | 'unverified';
interface EvidenceConcept { terms: string[]; abbreviations?: string[]; isMain?: boolean; }
export interface AliasEvidence { alias: string; field: string; conceptIndex: number; abbreviation: boolean; }

/** Provider match labels are claims; only source fields may establish evidence. */
export function inspectSearchEvidence(
    fields: { field: string; text: string; topic?: boolean }[], concepts: readonly EvidenceConcept[],
): { queryEvidence: QueryEvidence; matches: AliasEvidence[] } {
    const matches: AliasEvidence[] = [];
    let topic = false, mention = false;
    const hasMain = concepts.some(c => c.isMain === true);
    for (let i = 0; i < concepts.length; i++) {
        const c = concepts[i];
        for (const { field, text, topic: isTopic } of fields) {
            // Citation filenames are not the topic of the section containing them.
            const source = stripPdfWikilinks(text);
            for (const alias of c.terms) {
                if (!alias.trim() || searchAliasCount(source, alias, c.abbreviations, 1) === 0) continue;
                const abbreviation = (c.abbreviations ?? []).some(a => foldYo(a.toLowerCase()) === foldYo(alias.toLowerCase()));
                matches.push({ alias, field, conceptIndex: i, abbreviation });
                if (!abbreviation && (!hasMain || c.isMain === true)) {
                    mention = true;
                    if (isTopic) topic = true;
                }
            }
        }
    }
    return { queryEvidence: topic ? 'topic' : mention ? 'mention' : matches.some(m => !m.abbreviation) ? 'related' : matches.length ? 'abbreviation' : 'unverified', matches };
}

/** Count independently supported topics, not normalized scores or incidental mentions. */
export function supportedResultCount(entries: readonly { queryEvidence?: QueryEvidence; parentCandidate?: boolean; originalBodyEvidence?: { status: string; current?: () => boolean } }[]): number {
    return entries.filter(e => e.parentCandidate === true
        ? e.originalBodyEvidence?.status === 'confirmed' && e.originalBodyEvidence.current?.() !== false
        : e.queryEvidence === 'topic').length;
}

/** The same domain factor must survive the final concentration aggregation. */
export function domainAdjustedConcentration(score: number, domainPriority?: boolean): number {
    return score * (domainPriority === true ? 1.25 : 1);
}

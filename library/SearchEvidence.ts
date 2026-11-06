import { searchAliasCount, foldYo, stripPdfWikilinks } from '../TextUtils';
import { resultKey } from './ResultIdentity';

export type QueryEvidence = 'topic' | 'mention' | 'abbreviation' | 'related' | 'unverified';
interface EvidenceConcept { source?: string; terms: string[]; abbreviations?: string[]; isMain?: boolean; }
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
                const abbreviation = (c.abbreviations ?? []).some(a => foldYo(a.toLowerCase()) === foldYo(alias.toLowerCase()))
                    || (alias.replace(/[^a-zа-яё0-9]/gi, '').length <= 3 && (c.source?.length ?? 999) > 3);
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
export function supportedResultCount(entries: readonly { queryEvidence?: QueryEvidence; parentCandidate?: boolean; originalBodyEvidence?: { status: string; current?: () => boolean }; retrievalQuality?: import('./RetrievalQuality').RetrievalQuality; isWeakAlternative?: boolean; needsSourceCheck?: boolean; filePath?: string; outlinePath?: string; heading?: string; headingRaw?: string }[]): number {
    const seen = new Set<string>();
    return entries.filter(e => {
        if (e.isWeakAlternative || e.needsSourceCheck) return false;
        if (e.retrievalQuality && e.retrievalQuality.status !== 'direct') return false;
        // Parent routes require their own current proof even when a cached
        // quality snapshot says direct. Serialized proofs lose their guard and
        // must be revalidated before they can count as supported.
        if (e.parentCandidate === true && !(e.originalBodyEvidence?.status === 'confirmed'
            && e.originalBodyEvidence.current?.() === true)) return false;
        const supported = e.retrievalQuality?.status === 'direct'
            || (e.parentCandidate === true ? true : e.queryEvidence === 'topic');
        if (!supported) return false;
        const path = e.filePath ?? e.outlinePath;
        if (!path || !e.heading) return true;
        const key = resultKey(path, e.heading, e.headingRaw);
        if (seen.has(key)) return false;
        seen.add(key); return true;
    }).length;
}

/** Count source files independently of their number of matching headings.
 * null means the caller lacks enough identities to make a diversity decision. */
export function supportedSourceCount(entries: readonly { queryEvidence?: QueryEvidence; parentCandidate?: boolean; originalBodyEvidence?: { status: string; current?: () => boolean }; retrievalQuality?: import('./RetrievalQuality').RetrievalQuality; isWeakAlternative?: boolean; needsSourceCheck?: boolean; filePath?: string; outlinePath?: string; heading?: string }[]): number | null {
    const sources = new Set<string>();
    for (const entry of entries) {
        if (!supportedResultCount([entry])) continue;
        const path = (entry.filePath ?? entry.outlinePath ?? '').trim();
        if (!path) return null;
        sources.add(path.normalize('NFC').toLowerCase());
    }
    return sources.size;
}

/** The same domain factor must survive the final concentration aggregation. */
export function domainAdjustedConcentration(score: number, domainPriority?: boolean): number {
    return score * (domainPriority === true ? 1.25 : 1);
}

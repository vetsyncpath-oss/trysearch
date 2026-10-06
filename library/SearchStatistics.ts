import { conceptPages, dfCorpusEffective } from '../TextUtils';

/** A query-scoped view of corpus frequencies. Unknown terms stay unindexed. */
export interface CorpusStatistics {
    df: ReadonlyMap<string, number>;
    corpusPages: number;
    conceptDf?: (terms: readonly string[]) => number;
}

export function conceptFrequency(terms: readonly string[], stats: CorpusStatistics): number {
    if (stats.conceptDf) return stats.conceptDf(terms);
    // Legacy aggregate-only callers cannot reconstruct unions. Use a lower-bound
    // estimate, never the rarest spelling and never sum overlapping aliases.
    return Math.max(0, ...terms.map(term => dfCorpusEffective(stats.df, term)));
}

export function snapshotConceptDf(entries: Iterable<{
    termPages: Map<string, number[]>;
    pageFlags?: { references?: number[] };
}>): (terms: readonly string[]) => number {
    // Index rebuilds may replace/mutate entries while a search awaits I/O.
    const snapshot = [...entries].map(entry => ({
        postings: new Map(entry.termPages),
        references: new Set(entry.pageFlags?.references ?? []),
    }));
    const memo = new Map<string, number>();
    return terms => {
        const key = JSON.stringify([...new Set(terms)].sort());
        const cached = memo.get(key);
        if (cached !== undefined) return cached;
        let count = 0;
        for (const entry of snapshot) {
            count += conceptPages(entry.postings, terms).filter(page => !entry.references.has(page)).length;
        }
        // Bound memoization across queries until the next index revision.
        if (memo.size >= 256) memo.delete(memo.keys().next().value!);
        memo.set(key, count);
        return count;
    };
}

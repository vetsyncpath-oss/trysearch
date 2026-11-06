import { searchAliasCount, searchTermKey } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';
import { scoreProximity, type ProximityScore } from './SearchProximity';

type ParentRule = 'combination' | 'anatomy' | 'multiword' | 'only-parent' | 'none';
interface MatchBounds { earliestEnd: number; latestStart: number; }

/**
 * Track distinct parent mentions across the actual heading chain and chapter.
 * Alias mentions of the same parent are alternatives, never multiple parents;
 * overlapping mentions cannot independently prove two parents. Only compact
 * extrema are retained, rather than potentially large translated page texts.
 */
export class ParentCombinationTracker {
    private readonly bounds: Array<Map<string, MatchBounds>>;
    private offset = 0;
    private bestPair?: ProximityScore;
    private bestSingle?: ProximityScore;

    constructor(private readonly parents: readonly Concept[]) {
        this.bounds = parents.map(() => new Map());
    }

    addText(text: string, page?: number): void {
        if (!text?.trim()) return;
        const words = [...text.matchAll(/[\p{L}\p{N}_]+/gu)];
        const base = this.offset;
        const local = this.parents.map(() => new Map<string, MatchBounds>());
        // Separate independently supplied headings/pages. A term is never
        // matched across those boundaries, but different parents may occur in
        // different, already-validated pages of the same chapter.
        this.offset += text.length + 1;
        this.parents.forEach((parent, index) => {
            const terms = [...new Set([...(parent.terms ?? []), ...(parent.synonyms ?? [])])];
            for (const alias of terms) {
                if (!alias || !searchAliasCount(text, alias, parent.abbreviations ?? [], 1)) continue;
                const aliasWords = alias.match(/[\p{L}\p{N}_]+/gu) ?? [];
                const count = aliasWords.length;
                if (!count || count > words.length) continue;
                const aliasKey = aliasWords.map(searchTermKey).join(' ');
                // Only extrema are needed to determine whether two mentions
                // can be disjoint. Find the first and last instead of storing
                // and rescoring every repeated occurrence on a long page.
                for (const step of [1, -1]) {
                    for (let i = step === 1 ? 0 : words.length - count;
                        i >= 0 && i + count <= words.length; i += step) {
                        const start = words[i].index!;
                        const last = words[i + count - 1];
                        const end = last.index! + last[0].length;
                        if (!searchAliasCount(text.slice(start, end), alias, parent.abbreviations ?? [], 1)) continue;
                        const old = this.bounds[index].get(aliasKey);
                        this.bounds[index].set(aliasKey, {
                            earliestEnd: Math.min(old?.earliestEnd ?? Infinity, base + end),
                            latestStart: Math.max(old?.latestStart ?? -Infinity, base + start),
                        });
                        const localOld = local[index].get(aliasKey);
                        local[index].set(aliasKey, {
                            earliestEnd: Math.min(localOld?.earliestEnd ?? Infinity, end),
                            latestStart: Math.max(localOld?.latestStart ?? -Infinity, start),
                        });
                        break;
                    }
                }
            }
        });
        // Two adjacent one-token parents are the best possible pair (span 2).
        // Still collect later parent mentions above for accurate diagnostics,
        // but no later text can improve this pairing.
        if (this.bestPair?.level === 4 && this.bestPair.span === 2) return;
        const better = (a: ProximityScore | undefined, b: ProximityScore) => !a || b.level > a.level
            || (b.level === a.level && (b.span ?? Infinity) < (a.span ?? Infinity));
        const proximity = (concepts: Concept[]) => scoreProximity('', text, concepts,
            page ? { pages: [{ page, text }] } : undefined);
        for (let i = 0; i < this.parents.length; i++) {
            if (!local[i].size) continue;
            const single = proximity([this.parents[i]]);
            if (better(this.bestSingle, single)) this.bestSingle = single;
            for (let j = i + 1; j < this.parents.length; j++) {
                if (!local[j].size) continue;
                let distinct = false;
                for (const [ak,a] of local[i]) for (const [bk,b] of local[j]) {
                    if (ak !== bk && (a.earliestEnd <= b.latestStart || b.earliestEnd <= a.latestStart)) distinct = true;
                }
                if (!distinct) continue;
                // Shared aliases are not independent evidence for a pair.
                const key = (term: string) => (term.match(/[\p{L}\p{N}_]+/gu) ?? []).map(searchTermKey).join(' ');
                const distinctConcept = (index: number, other: number): Concept => ({ ...this.parents[index],
                    terms: this.parents[index].terms.filter(t => !local[other].has(key(t))) });
                const a = distinctConcept(i,j), b = distinctConcept(j,i);
                if (!a.terms.length || !b.terms.length) continue;
                const pair = proximity([a,b]);
                if (better(this.bestPair, pair)) this.bestPair = pair;
            }
        }
    }

    evaluate(): { eligible: boolean; reason: ParentRule; matchedParents: number; proximity?: ProximityScore } {
        const found = this.bounds.flatMap((bounds, i) => bounds.size ? [{ bounds, parent: this.parents[i] }] : []);
        const result = (reason: ParentRule) => ({ eligible: reason !== 'none', reason, matchedParents: found.length,
            proximity: reason === 'combination' ? this.bestPair ?? { tier: 'chapter' as const, level: 1, matched: 2, total: 2, pages: [] }
                : reason === 'none' ? undefined : this.bestSingle });
        if (!found.length) return result('none');
        if (this.parents.length === 1) return result('only-parent');
        for (let i = 0; i < found.length; i++) for (let j = i + 1; j < found.length; j++) {
            for (const [aKey, a] of found[i].bounds) for (const [bKey, b] of found[j].bounds) {
                // A shared synonym cannot identify two different concepts,
                // even if the same heading appears again in the page text.
                if (aKey === bKey) continue;
                if (a.earliestEnd <= b.latestStart || b.earliestEnd <= a.latestStart) return result('combination');
            }
        }
        if (found.some(x => x.parent.class === 'anatomy')) return result('anatomy');
        if (found.some(x => (String(x.parent.source ?? '').match(/[\p{L}\p{N}_]{3,}/gu) ?? []).length >= 2))
            return result('multiword');
        return result('none');
    }
}

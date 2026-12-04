import type { SearchIncomplete, SearchIncompleteDetail } from './LibraryRetrieverTypes';

/** Keep unrelated failure causes independent; a count of files cannot be
 * compared to a provider timeout. Provider failures are displayed first. */
export function searchIncompleteDetails(value?: SearchIncomplete): SearchIncompleteDetail[] {
    if (!value) return [];
    const { reason, total, remaining } = value;
    return [{ reason, total, remaining }, ...(value.additional ?? [])];
}

export function mergeSearchIncomplete(...values: (SearchIncomplete | undefined)[]): SearchIncomplete | undefined {
    const present = values.filter((value): value is SearchIncomplete => !!value);
    if (present.length === 0) return undefined;
    if (present.length === 1) return present[0];
    const byReason = new Map<SearchIncompleteDetail['reason'], SearchIncompleteDetail>();
    for (const value of present) for (const detail of searchIncompleteDetails(value)) {
        const old = byReason.get(detail.reason);
        if (!old || detail.remaining > old.remaining) byReason.set(detail.reason, detail);
    }
    const rank = (reason: SearchIncompleteDetail['reason']) =>
        reason === 'provider-timeout' ? 0 : reason === 'provider-error' ? 1 : reason === 'translation-error' ? 2 : reason === 'parent-incomplete' ? 3 : 4;
    const details = [...byReason.values()].sort((a, b) => rank(a.reason) - rank(b.reason));
    const [primary, ...additional] = details;
    return additional.length ? { ...primary, additional } : primary;
}

export function removeIncompleteReasons(value: SearchIncomplete | undefined, reasons: readonly SearchIncompleteDetail['reason'][]): SearchIncomplete | undefined {
    const kept = searchIncompleteDetails(value).filter(detail => !reasons.includes(detail.reason));
    return mergeSearchIncomplete(...kept);
}

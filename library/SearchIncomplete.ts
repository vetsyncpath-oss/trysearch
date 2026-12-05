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

export function searchIncompleteNotice(value?: SearchIncomplete): string {
    const reasons = new Set(searchIncompleteDetails(value).map(detail => detail.reason));
    const messages: string[] = [];
    if (reasons.has('provider-timeout')) messages.push('Поиск по оглавлениям не ответил вовремя.');
    else if (reasons.has('provider-error')) messages.push('Поиск по оглавлениям завершился с ошибкой.');
    if (reasons.has('translation-error')) messages.push('Некоторые переводы не удалось прочитать.');
    if (reasons.has('book-missing-outline')) messages.push('Заметка выбранной книги не найдена.');
    if (reasons.has('book-missing-pdf')) messages.push('Не удалось определить PDF выбранной книги.');
    if (reasons.has('book-ambiguous-pdf')) messages.push('В оглавлении несколько PDF: не удалось однозначно определить книгу.');
    if (reasons.has('book-no-translation')) messages.push('Не удалось получить перевод PDF выбранной книги.');
    if (reasons.has('book-unavailable')) messages.push('Не удалось прочитать выбранную книгу или её перевод.');
    if (reasons.has('parent-incomplete')) messages.push('Не все найденные главы удалось проверить.');
    if (reasons.has('linear-files') || reasons.has('unindexed-files')) messages.push('Проверены не все доступные файлы переводов.');
    return messages.length ? `${messages.join(' ')} Результаты поиска могут быть неполными.` : '';
}

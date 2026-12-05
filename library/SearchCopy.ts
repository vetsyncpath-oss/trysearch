import type { LibraryBundle } from './LibraryRetrieverTypes';

export const searchCopy = {
    searching: 'Ищу в библиотеке…',
    deepStarted: 'Ищу по тексту переводов PDF…',
    deepAction: 'Глубокий поиск по тексту переводов PDF',
    deepEnabled: 'Глубокий поиск включён для следующих сообщений',
    deepDisabled: 'Глубокий поиск выключен',
    deepEnableAction: 'Включить глубокий поиск для следующих сообщений',
    deepDisableAction: 'Выключить глубокий поиск',
    stopped: 'Поиск и обработка сообщения остановлены',
    topicsStopped: 'Подбор тем остановлен',
    fromTranslations: 'Совпадение найдено в тексте перевода PDF.',
    fromNotes: 'Совпадения найдены в заметках.',
    cacheDescription: 'Кэш индекса ускоряет повторный поиск по тексту переводов PDF.',
} as const;

type Incomplete = NonNullable<LibraryBundle['searchIncomplete']>;
type Detail = Pick<Incomplete, 'reason' | 'remaining'>;

function describeIncomplete({ reason, remaining }: Detail): string {
    const count = Number.isSafeInteger(remaining) && remaining > 0 ? remaining : undefined;
    switch (reason as string) {
        case 'provider-timeout': return 'Поиск по оглавлениям не ответил вовремя.';
        case 'provider-error': return 'Не удалось завершить поиск по оглавлениям.';
        case 'parent-incomplete':
            return count ? `Осталось проверить глав по связанным темам: ${count}.` : 'Проверка глав по связанным темам не завершена.';
        case 'unindexed-files':
            return count ? `Переводов вне индекса: ${count}.` : 'Часть переводов отсутствует в индексе.';
        case 'linear-files':
            return count ? `Переводов не проверено: ${count}.` : 'Проверка переводов не завершена.';
        case 'translation-error': return 'Часть переводов не удалось прочитать.';
        case 'book-unavailable': return 'Выбранная книга недоступна для поиска.';
        case 'book-missing-outline': return 'Оглавление выбранной книги недоступно.';
        case 'book-missing-pdf': return 'PDF выбранной книги недоступен.';
        case 'book-ambiguous-pdf': return 'Для выбранной книги найдено несколько подходящих PDF.';
        case 'book-no-translation': return 'Перевод выбранной книги недоступен.';
        default: return 'Поиск охватил часть доступных источников.';
    }
}

/** One message per search entry point. File counts belong to their own pass. */
export function formatSearchNotice(path?: string, incomplete?: Incomplete): string | undefined {
    const source = path === 'obsidian' ? searchCopy.fromNotes : undefined;
    if (!incomplete) return source;
    const { additional } = incomplete as Incomplete & { additional?: Detail[] };
    return [...new Set([...(source ? [source] : []), ...[incomplete, ...(additional ?? [])].map(describeIncomplete)])].join(' ');
}

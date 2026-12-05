import type { SearchProgress, SearchProgressStage } from './SearchExecution';
import type { LibraryCursor, SearchIncomplete, SearchIncompleteDetail } from './LibraryRetrieverTypes';
import { searchIncompleteDetails } from './SearchIncomplete';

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
    chapterMiss: (query: string) => `В проверенных фрагментах главы совпадений по запросу «${query}» нет.`,
    searchWholeLibrary: 'Чтобы искать по всей библиотеке, нажмите «Новая тема».',
    shelfFilterEmpty: 'На полке нет записей по этому фильтру.',
    shelfPendingEmpty: 'Полка пока пуста.',
    shelfEmpty: 'Полка пуста.',
    fromTranslations: 'Совпадение найдено в тексте перевода PDF.',
    fromNotes: 'Совпадения найдены в заметках.',
    answerWithShelf: 'Нашёл неплохой вариант, отвечу по нему. Другие совпадения будут постепенно появляться на полке.',
    cacheDescription: 'Кэш индекса ускоряет повторный поиск по тексту переводов PDF.',
} as const;

function describeIncomplete({ reason, total, remaining }: SearchIncompleteDetail): string {
    // Some callers use 1/1 to signal unfinished work before its scope is known.
    const hasCounts = Number.isSafeInteger(total) && total > 1
        && Number.isSafeInteger(remaining) && remaining > 0 && remaining <= total;
    switch (reason) {
        case 'provider-timeout': return 'Поиск по оглавлениям не ответил вовремя.';
        case 'provider-error': return 'Не удалось завершить поиск по оглавлениям.';
        case 'parent-incomplete':
            return 'Проверка глав по связанным темам не завершена.';
        case 'unindexed-files':
            return hasCounts ? `Вне индекса осталось проверить ${remaining} из ${total} переводов.`
                : 'Проверка переводов вне индекса не завершена.';
        case 'linear-files':
            return hasCounts ? `В дополнительном проходе не проверено ${remaining} из ${total} переводов.`
                : 'Проверка переводов не завершена.';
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
export function formatSearchNotice(path?: string, incomplete?: SearchIncomplete, followup?: {
    answeringFromLibrary: boolean;
    cursor?: Pick<LibraryCursor, 'shelfOnly' | 'searchCoverage'>;
}): string | undefined {
    const source = path === 'obsidian' ? searchCopy.fromNotes : undefined;
    if (!incomplete) return source;
    if (!source && followup?.answeringFromLibrary && !followup.cursor?.shelfOnly
        && followup.cursor?.searchCoverage?.status === 'running') return searchCopy.answerWithShelf;
    const details = searchIncompleteDetails(incomplete).map(describeIncomplete);
    return [...new Set([...(source ? [source] : []), ...details])].join(' ');
}


const progressLabels: Record<SearchProgressStage, string> = {
    preparing: 'Разбираю запрос…',
    chapter: 'Ищу в открытой главе…',
    outlines: 'Ищу по оглавлениям…',
    related: 'Ищу связанные главы…',
    proof: 'Проверяю совпадения в источниках…',
    vocabulary: 'Готовлю поиск по переводам PDF…',
    translations: searchCopy.deepStarted,
    notes: 'Ищу по обычным заметкам…',
    rag: 'Ищу по индексу RAG…',
};

export function formatSearchProgress(progress: SearchProgress): string {
    const { stage, processed, total } = progress;
    if (processed !== undefined && total && total > 0) {
        if (stage === 'vocabulary') return `Готовлю переводы к поиску · ${processed}/${total}`;
        if (stage === 'translations') return `Обрабатываю переводы PDF · ${processed}/${total}`;
    }
    return progressLabels[stage];
}

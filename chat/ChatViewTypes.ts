// ============================================================================
//  ChatViewTypes.ts
//
//  Pure types and constants extracted from ChatView.ts. These have no
//  runtime side effects and are safe to share across modules.
//
//  Contents:
//    - UIMessage interface (single chat row in the UI)
//    - PersistedChatState interface (per-leaf chat state for view reopen)
//    - ROTATION_TIPS — callout tips shown occasionally under assistant answers
//    - NOT_FOUND_PATTERNS — regexes detecting "I didn't find …" answers
//    - CHAT_HISTORY_CHAR_BUDGET — soft cap on chars sent per turn
//
//  These were previously defined inline (or as static class members) inside
//  ChatView.ts. Moving them out lets other helper modules (ChatViewTopics,
//  ChatViewCitations, …) reference them without circular imports on the
//  ChatView class itself.
// ============================================================================

import type { AIChatMessage } from '../types';
import type { SourceRef } from '../types';
import type { LibraryCursor } from '../library/LibraryRetriever';
import type { LibraryFooter } from '../library/LibraryCore';

// ---------------------------------------------------------------------------
//  UIMessage — single row in the chat UI
// ---------------------------------------------------------------------------

export interface UIMessage {
    id: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    image?: string;
    /**
     * [A2 / audit F2] Флаг «в сообщении было изображение». Ставится при
     * дисковой персистенции вместо самого base64 (UIMessage.image не
     * сериализуется в data.json, чтобы не раздувать его на мегабайты).
     * После рестарта картинка не восстанавливается, но UI знает, что она была.
     */
    hadImage?: boolean;
    isLoading?: boolean;
    timestamp: number;
    /** If true, a "Start Quiz" action button will appear on this message. */
    quizAvailable?: boolean;
    /** [DEEP] Если есть — под сообщением рендерится library footer с подложкой + pills. */
    libraryFooter?: LibraryFooter;
    /** Original topic of a deliberately source-scoped search. */
    bookSearchQuery?: string;
    /**
     * [overhaul-1] Snapshot контекста на момент генерации этого сообщения.
     */
    libraryContext?: {
        cursor: LibraryCursor;
        sources: SourceRef[];
        contextParts?: {
            slices: string[];
            index: number;
            userText: string;
            sourceName: string;
        } | null;
    };
    /**
     * [v9-topics] Темы для продолжения поиска, сгенерированные LLM по запросу
     * пользователя (кнопка «💡 Темы» в actions). При клике на pill — запускается
     * стандартный поиск через `тема: <topic>` в input.
     *
     * Генерация — отдельный LLM-запрос (не загрязняет основной ответ). Состояние
     * загрузки хранится в `topicsLoading`, чтобы рендерить «Генерация...».
     */
    recommendedTopics?: string[];
    /** [v9-topics] Идёт ли сейчас генерация тем для этого сообщения. */
    topicsLoading?: boolean;
    /**
     * [QoL-4 / notice] Callout-like notices для этого сообщения.
     * Источники: orchestrator facts, tooltips при "не нашёл", rotation tips.
     * Каждый notice = { text, type }.
     */
    notices?: Array<{ text: string; type: 'info' | 'tip' | 'warning' }>;
    /**
     * [TAIL-CV-3 FIX] Индекс соответствующей записи в apiHistory.
     * Раньше retry/edit использовали позиционный индекс (msgIdx+1), что ломалось
     * при UI-only сообщениях (companion greeting) — сдвигало все индексы.
     * Теперь: apiHistory[apiHistoryIdx] = соответствующая запись.
     * -1 = нет соответствия (companion greeting, UI-only).
     */
    apiHistoryIdx?: number;
}

// ---------------------------------------------------------------------------
//  PersistedChatState — survives view close/reopen
// ---------------------------------------------------------------------------

export interface PersistedChatState {
    messages: UIMessage[];
    apiHistory: AIChatMessage[];
    selectedModel: string;
    isAgentMode: boolean;
    isHistoryEnabled: boolean;
    /**
     * [STICKY-MODE] Режим липкости курсора (per-leaf persisted).
     * - 'sticky' (default): курсор сбрасывается только при явных действиях
     *   (тема:, поищи, найди, «Новая тема», clearConversation).
     * - 'mobile': текущее поведение v1.3.1 — курсор сбрасывается чаще
     *   (library-intent широкий, autoFreshSearchOnClass1Miss=true).
     *
     * Если undefined при restore — default 'sticky'.
     */
    cursorStickiness?: 'sticky' | 'mobile';
    // [FIX] Ранее lastRoutedSources не сохранялся → после reopen чата
    // системный промпт терял провенанс до следующего хода (см. generateSystemPrompt,
    // который кладёт this.lastRoutedSources в sources подсказки).
    lastRoutedSources?: SourceRef[];
    // [DEEP] Курсор library для продолжения (next page / next book).
    // Survives view close/reopen, чтобы пользователь мог продолжить
    // перелистывание библиотеки после reopen чата.
    libraryCursor?: LibraryCursor | null;
    // [DEEP] Footer последнего library-ответа (восстанавливается под сообщением).
    lastLibraryFooter?: LibraryFooter | null;
}

// ---------------------------------------------------------------------------
//  Class-level constant arrays
// ---------------------------------------------------------------------------

/**
 * Rotation tips — показываются случайно, 1 раз на N ответов.
 *
 * Используется в ChatView.checkNotFoundAndAddNotice (и в
 * pickRotationTip helper из ChatViewTopics.ts).
 *
 * [TOOLTIPS-EXPANSION] Пул расширен до 19 tips в 5 категориях:
 *   - original (4): общие советы по работе с плагином
 *   - library (7→8): поиск по литературе, Полка, навигация, bilingual
 *   - features (3): Pin, Enrich, Gallery — ключевые функции
 *   - reminders (1): критическое мышление
 *   - wellbeing (2): забота о себе, творческое обучение
 *   - encouragement (1): ободрение
 *
 * [Stage 4 / Q11] Заменён устаревший совет «начинайте с общего термина» на
 *   nosology-oriented tip: библиотекарь ищет по оглавлениям книг, поэтому
 *   конкретные термины («атопический дерматит», «мастоцитома», «дексаметазон»)
 *   работают лучше, чем размытые общие.
 * [Stage 4 / Q13] Добавлен bilingual tip: система индексирует русские и
 *   английские термины одновременно (диминазин ↔ diminazene).
 *
 * Категории не разделены структурно — pickRotationTip выбирает случайно
 * из общего пула. Если нужна контекстная выборка (library-tips после
 * library search и т.д.) — см. CATEGORY_TIPS в ChatViewTopics.ts (Phase 2).
 */
export const ROTATION_TIPS: string[] = [
    // ── Original 4 tips (preserved) ──────────────────────────────────────
    'Не забывайте сверять результаты с источниками.',
    '📖 Вся глава позволяет Библиотекарю охватить весь контекст главы. Также, правой кнопкой мыши на ней открывается меню с дополнительными опциями.',
    'Тегируйте книги, чтобы им отдавался приоритет в поиске (#фармакология, #онкология и тд).',
    'По умолчанию поиск идёт по оглавлениям книг. 🔍 запускает поиск по содержимому файлов переводов.',

    // ── Library: поиск, Полка, навигация ───────────────────────────────
    'Первый результат не всегда лучший. Нажмите на «Полка» и выберите главу из нужной книги.',
    'Если поиск ничего не нашёл — проверьте, нет ли опечатки в термине. Можно искать и по английской, и русской терминологии.',
    'Первый результат формируется только одной-двумя страницами из главы. Для глубокого изучения нажмите «Вся глава», листайте страницы с помощью ⏭/⏮, или пользуйтесь картой главы.',
    'Библиотекарь ищет в первую очередь по оглавлениям книг. Используйте конкретные термины ("атопический дерматит", "мастоцитома", "дексаметазон") для лучшего поиска.',
    'Можно искать на русском или английском — система найдёт оба (диминазин ↔ diminazene).',
    'Кнопки «Назад» и «Дальше» листают страницы внутри текущей главы.',
    'Библиотекарь работает с PDF-переводами. Если перевода нет — поиск идёт только по содержимому карточки книги в библиотеке.',

    // ── Features: Enrich, Gallery ──────────────────────────────────────
    'Кнопка ✨ добавляет теги и свойства к заметке на основе контекста.',
    'Gallery (🖼️) — изображения из всех книг по текущей теме. Открывается в новой вкладке.',

    // ── Reminders: критическое мышление ────────────────────────────────
    'AI обрабатывает текст, но не думает сам. Сверяйте важное по первоисточнику.',

    // ── Wellbeing: забота о себе, творческое обучение (сохранены по требованию) ──
    'Ваша работа трудна и морально, и физически. Заботьтесь о себе; хорошо кушайте, пейте ароматный чай и соблюдайте режим сна.',
    'Запоминание информации лучше идет в игровой форме. Предложите Библиотекарю устроить дебаты, сочинить стишок, или рассказать тему в стиле stand-up. Творите любую дичь во благо знаний!',

    // ── Encouragement (сохранён по требованию) ─────────────────────────
    'Вы великолепны. Это просто факт.',

    // ── Context mode (заменил устаревший pin tip) ──────────────────────
    'Кнопка 📌 переключает режим работы с контекстом: в рамках текущей главы или автоматический переход к другим книгам на полке.',
];

/**
 * Pattern для детекции "не нашёл" в ответе LLM.
 *
 * Используется в ChatView.checkNotFoundAndAddNotice (и в
 * isNotFoundResponse helper из ChatViewTopics.ts).
 *
 * [Stage 3.6 / 3.10] Расширено с 10 → 21 pattern. Добавлены:
 *   - разнесённые варианты («информация не найдена», «не удалось найти»);
 *   - русские hesitant-формулировки («я не знаю», «не уверен», «не располагаю»);
 *   - «вне библиотек(и)» — для ответов с пометкой общих знаний;
 *   - английские аналоги (no results, couldn't find, no relevant, i don't know,
 *     i'm not sure, unsure, outside (the) library).
 *
 * [Stage 4] Добавлены 3 patterns для формулировок «в попавшемся мне отрывке
 *   на странице N из книги A нет информации» — пользователь так формулирует
 *   отрицательный результат после leaf-чтения (cursor/pagination). Раньше
 *   такие ответы НЕ детектировались как not-found → no notice показывался.
 *   Добавлены:
 *     - «в попавшемся мне отрывке»,
 *     - «в найденном источнике нет»,
 *     - «в найденном мною отрывке».
 *
 * Все patterns case-insensitive (/i flag). Порядок — Russian сначала, English
 * потом (для читаемости; matching order не важен, т.к. isNotFoundResponse
 * проверяет .some()).
 */
export const NOT_FOUND_PATTERNS: RegExp[] = [
    // Russian
    // [B3 / audit F15] Удалены широкие «честные оговорки» модели — /я не знаю/,
    // /не уверен/, /не располагаю/ — они НЕ значат «не найдено в библиотеке»,
    // но триггерили библиотекарский tooltip даже на честных ответах.
    // Паттерны здесь = только формулировки «не найдено» (библиотекарский словарь).
    /не нашёл информации/i,
    /не нашел информации/i,
    /информация не найдена/i,
    /не удалось найти/i,
    // [B3] Точная фраза из emptyTailStrict — «в найденном отрывке нет информации»:
    // раньше она не матчилась ни одним паттерном (круг F15 рвался только случайно).
    /в найденном отрывке/i,
    /отсутствует в библиотеке/i,
    /вне библиотек/i,
    // [Stage 4] Формулировки после leaf-чтения: «в попавшемся мне отрывке…»
    /в попавшемся мне отрывке/i,
    /в найденном источнике нет/i,
    /в найденном мною отрывке/i,
    // English
    /no information/i,
    /not found/i,
    /no results/i,
    /couldn't find/i,
    /could not find/i,
    /no relevant/i,
    /outside (the )?library/i,
];

/**
 * [Batch 3] Soft cap on the characters sent per turn (history + context).
 * Older turns are dropped (system prompt + newest turns always kept).
 *
 * [v8.1] Поднят с 24000 до 48000 — chapter summary (3-5 страниц × 6-8К символов)
 * плюс history могут не влезать в 24000, и budgetMessages обрезает history,
 * но не system. 48000 даёт запас для глав среднего размера.
 */
export const CHAT_HISTORY_CHAR_BUDGET = 48000;

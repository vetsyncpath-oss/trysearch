// ============================================================================
//  ChatViewTopics.ts
//
//  Pure helpers for the v9-topics feature (LLM-generated "search again"
//  suggestions) and the QoL-4 notice rotation. Extracted from ChatView.ts
//  as standalone functions that take parameters and return values without
//  touching `this.*` state.
//
//  Contents:
//    - parseRecommendedTopics(response, currentUserQuery) — parse LLM JSON
//      array of topic strings, dedup, filter, cap at 5
//    - findPrecedingUserQuestion(messages, assistantMsgId) — locate the
//      user message preceding the given assistant message id
//    - isNotFoundResponse(responseText) — true if any NOT_FOUND_PATTERN
//      matches (used by checkNotFoundAndAddNotice)
//    - pickRotationTip(counter) — returns a tip string on every 4th call,
//      null otherwise (used by checkNotFoundAndAddNotice)
// ============================================================================

import type { UIMessage } from './ChatViewTypes';
import { NOT_FOUND_PATTERNS, ROTATION_TIPS } from './ChatViewTypes';

// ---------------------------------------------------------------------------
//  parseRecommendedTopics
// ---------------------------------------------------------------------------

/**
 * [v9-topics] Парсинг тем из ответа LLM.
 *
 * Ожидает JSON-массив строк: ["тема1", "тема2", ...]
 * Defensively: ищет [ ... ] в тексте, парсит, валидирует.
 * Фильтрует: дедуп, пустые, слишком длинные (>50 символов), совпадающие с
 * текущим вопросом и с заголовком открытой главы (если передан — R-T3,
 * волна 17).
 *
 * Pure: takes `response`, `currentUserQuery` and optional
 * `currentChapterHeading` as parameters.
 */
export function parseRecommendedTopics(
    response: string,
    currentUserQuery: string,
    currentChapterHeading?: string | null,
): string[] {
    if (!response) return [];
    let text = response.trim();

    // Убираем markdown-обёртку если LLM добавил ```json ... ```.
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');

    // Извлекаем [ ... ] (LLM может добавить текст до/после).
    const match = text.match(/\[\s*([\s\S]*?)\s*\]/);
    if (!match) return [];

    let arr: any[];
    try {
        arr = JSON.parse(`[${match[1]}]`);
    } catch {
        return [];
    }

    if (!Array.isArray(arr)) return [];

    const queryLower = currentUserQuery.toLowerCase().trim();
    // [R-T3 / волна 17] Нормализованный заголовок открытой главы: темы,
    // совпадающие с ней или целиком содержащиеся в ней, отбрасываются —
    // не предлагаем «найти» то, что пользователь уже читает. Паддинг
    // пробелами = сравнение по целым словам/фразам, без разрезания слов.
    const chapterNorm = (currentChapterHeading ?? '')
        .toLowerCase().trim().replace(/\s+/g, ' ');
    const chapterPad = chapterNorm ? ` ${chapterNorm} ` : '';
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of arr) {
        if (typeof item !== 'string') continue;
        const t = item.trim();
        if (!t || t.length > 50) continue;
        const tl = t.toLowerCase();
        const tln = tl.replace(/\s+/g, ' ');
        if (tl === queryLower) continue;  // не повторяем текущий вопрос
        if (chapterPad && chapterPad.includes(` ${tln} `)) continue;  // не повторяем открытую главу
        if (seen.has(tl)) continue;  // дедуп
        seen.add(tl);
        out.push(t);
    }
    return out.slice(0, 5);  // максимум 5 тем
}

// ---------------------------------------------------------------------------
//  findPrecedingUserQuestion
// ---------------------------------------------------------------------------

/**
 * [v9-topics] Найти вопрос пользователя, который предшествует данному assistant-сообщению.
 * Используется для контекста генерации тем.
 *
 * Pure: takes the messages array as a parameter (was `this.messages`).
 */
export function findPrecedingUserQuestion(
    messages: UIMessage[],
    assistantMsgId: string,
): string | null {
    const idx = messages.findIndex(m => m.id === assistantMsgId);
    if (idx < 0) return null;
    // Идём назад от idx-1, ищем ближайшее user-сообщение.
    for (let i = idx - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
            // Убираем префикс "тема:" если есть (это маркер, не пользовательский текст).
            return messages[i].content.replace(/^тема:\s+/i, '').trim();
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
//  isNotFoundResponse
// ---------------------------------------------------------------------------

/**
 * [QoL-4] Проверить ответ LLM на "не нашёл".
 *
 * Pure helper used by ChatView.checkNotFoundAndAddNotice to decide whether
 * to show the "librarian is doing its best" tip notice.
 */
export function isNotFoundResponse(responseText: string): boolean {
    if (!responseText || responseText.trim().length === 0) return false;
    return NOT_FOUND_PATTERNS.some(p => p.test(responseText));
}

// ---------------------------------------------------------------------------
//  pickRotationTip
// ---------------------------------------------------------------------------

/**
 * [QoL-4] Выбрать rotation tip для показа — 1 раз на 4 ответа.
 *
 * @param counter  Текущее значение `noticeCounter` (caller ответственен
 *                 за инкремент).
 * @returns        Случайный tip-строку если counter % 4 === 0, иначе null.
 *
 * Pure: does not mutate any state.
 */
export function pickRotationTip(counter: number): string | null {
    if (counter % 4 !== 0) return null;
    return ROTATION_TIPS[Math.floor(Math.random() * ROTATION_TIPS.length)];
}

// ---------------------------------------------------------------------------
//  buildTopicsMessages
// ---------------------------------------------------------------------------

/**
 * [v9-topics] Построить user-prompt для LLM-генерации тем.
 *
 * Собирает контекст (вопрос + фрагмент ответа + глава) и заполняет
 * плейсхолдеры в userPrompt template.
 *
 * @param messages       Массив сообщений чата (для поиска предшествующего вопроса).
 * @param msgId          ID assistant-сообщения, для которого генерируются темы.
 * @param userPromptTmpl  Шаблон user-промпта из settings.promptTemplates.topicsUserPrompt.
 * @returns              { userPrompt, userQuestion } или null если сообщение не найдено.
 *
 * Pure: takes all inputs as parameters, returns a value.
 */
export function buildTopicsUserPrompt(
    messages: UIMessage[],
    msgId: string,
    userPromptTmpl: string,
): { userPrompt: string; userQuestion: string } | null {
    const msg = messages.find(m => m.id === msgId);
    if (!msg || msg.role !== 'assistant') return null;

    const userQuestion = findPrecedingUserQuestion(messages, msgId) || '(неизвестно)';
    const answerSnippet = (msg.content || '').slice(0, 1200);
    const cursor = msg.libraryContext?.cursor;
    const chapterInfo = cursor
        ? `Текущая глава: «${cursor.heading}» книги «${cursor.bookName}» (стр. ${cursor.currentPage}).`
        : '';

    // Inline template filling (avoids circular import with ChatViewSystemPrompts).
    const userPrompt = userPromptTmpl
        .replace(/\{\{userQuestion\}\}/g, userQuestion)
        .replace(/\{\{chapterInfo\}\}/g, chapterInfo)
        .replace(/\{\{answerSnippet\}\}/g, answerSnippet);

    return { userPrompt, userQuestion };
}

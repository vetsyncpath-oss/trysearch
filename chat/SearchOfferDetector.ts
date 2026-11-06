// ============================================================================
//  SearchOfferDetector.ts
//
//  [Phase 7 / NEW FEATURE] Detect "хотите, поищу X?" offers in LLM responses.
//
//  Проблема: LLM в ответе предлагает «хотите, поищу стадирование ХБП по IRIS?»,
//  но положительный ответ пользователя («да») обрабатывается как обычный chat →
//  LLM отвечает по текущему контексту, где этой информации нет.
//
//  Решение:
//    1. detectSearchOffers(response) — сканирует LLM response на паттерны
//       «хотите, поищу X» / «могу найти X» / «поискать X?» и аналоги (RU + EN).
//    2. Возвращает top-3 SearchOffer (по position в ответе).
//    3. ChatView рендерит 3 отдельные кнопки (по решению пользователя Q2).
//    4. При клике — inject `тема: <topic>` в input + sendMessage.
//       Использует A3 `тема:` override для fresh search.
//
//  Topic extraction: capture group 1 из regex. Cleanup: убрать leading
//  «про»/«о»/«about», trailing punctuation.
// ============================================================================

/**
 * Один search offer — извлечённый topic + метаданные для UI.
 */
export interface SearchOffer {
    /** Извлечённый topic (например, «стадирование ХБП по IRIS»). */
    topic: string;
    /** Полный match «хотите, поищу стадирование ХБП по IRIS?». */
    rawMatch: string;
    /** Offset в response (для сортировки top-3 по position). */
    position: number;
}

// ── Detection patterns ─────────────────────────────────────────────────────
//
//  Каждый pattern должен иметь capture group 1 = topic text.
//  Case-insensitive. Global flag для multiple matches.
//
//  Внимание: patterns должны быть достаточно специфичны, чтобы не ловить
//  обычные вопросы («хотите узнать больше?» — не search offer).

const SEARCH_OFFER_PATTERNS: RegExp[] = [
    // RU patterns — «хотите, поищу X», «хотите поискать X»
    /хотите(?:,)?\s+(?:поищу|найду|поискать|найти)\s+(.+?)(?:[?.]|\n|$)/gi,
    // RU — «могу поискать X», «могу найти X», «могу показать X»
    /(?:могу|хочу)\s+(?:поискать|найти|показать)\s+(.+?)(?:[?.]|\n|$)/gi,
    // RU — «поискать подробнее X», «найти информацию о X»
    /(?:поискать|найти)\s+(?:подробнее|информацию\s+о)\s+(.+?)(?:[?.]|\n|$)/gi,
    // RU — «нужно ли мне поискать X», «хотите ли вы найти X»
    /(?:нужно|хотите)\s+ли\s+(?:мне\s+)?(?:поискать|найти)\s+(.+?)(?:[?.]|\n|$)/gi,
    // RU — «давайте поищу X», «я могу поискать X»
    /(?:давайте|я\s+могу)\s+(?:поищу|поискать|найду)\s+(.+?)(?:[?.]|\n|$)/gi,
    // RU — «можете сказать, и я поищу X» (после запятой)
    /,\s*и\s+я\s+(?:поищу|найду|поищем)\s+(.+?)(?:[?.]|\n|$)/gi,

    // EN patterns — «would you like me to search for X»
    /would\s+you\s+like\s+me\s+to\s+search\s+for\s+(.+?)(?:[?.]|\n|$)/gi,
    // EN — «shall I search for X», «shall I find X»
    /shall\s+i\s+(?:search|find)\s+for\s+(.+?)(?:[?.]|\n|$)/gi,
    // EN — «I can search for X», «I can find X»
    /i\s+can\s+search\s+for\s+(.+?)(?:[?.]|\n|$)/gi,
    // EN — «want me to look up X»
    /want\s+me\s+to\s+look\s+up\s+(.+?)(?:[?.]|\n|$)/gi,
];

/**
 * Cleanup извлечённого topic:
 *  - Убрать leading «про»/«о»/«about»/«на»/«in»/«for».
 *  - Убрать trailing punctuation.
 *  - Trim whitespace.
 */
function cleanTopic(raw: string): string {
    return raw
        .replace(/^(?:про|о|об|about|на|in|for|the|a|an|в|во|при|по|из|от|к|со|до|за|над|под|перед)\s+/i, '')
        .replace(/[.,;:!?«»"'()]+$/, '')
        .replace(/^[«"']/, '')
        .replace(/[»"']$/, '')
        .trim();
}

/**
 * Детектит в ответе LLM предложения «хотите, поищу X?» и возвращает top-3 offers.
 *
 * Алгоритм:
 *   1. Для каждого pattern — exec loop, собираем все matches.
 *   2. Cleanup topic (cleanTopic).
 *   3. Filter: topic length 3-200 chars.
 *   4. Дедупликация по topic (lowercase).
 *   5. Sort по position (первые встретившиеся в ответе).
 *   6. Slice top-3.
 *
 * @param response Полный текст ответа LLM.
 * @returns Top-3 SearchOffer (может быть пустым).
 *
 * @example
 *   detectSearchOffers('Хотите, поищу стадирование ХБП по IRIS?')
 *   → [{ topic: 'стадирование ХБП по IRIS', rawMatch: '...', position: 0 }]
 *
 * @example
 *   detectSearchOffers('Могу найти подробнее о лечении лимфомы.')
 *   → [{ topic: 'лечении лимфомы', rawMatch: '...', position: 0 }]
 *
 * @example
 *   detectSearchOffers('Хотите, поищу?')  // пустой topic
 *   → []
 *
 * @example
 *   detectSearchOffers('Хотите, поищу очень длинный topic ...')  // > 200 chars
 *   → []
 */
export function detectSearchOffers(response: string): SearchOffer[] {
    if (!response) return [];

    const offers: SearchOffer[] = [];
    const seenTopics = new Set<string>();

    for (const pattern of SEARCH_OFFER_PATTERNS) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(response)) !== null) {
            const rawTopic = match[1];
            if (!rawTopic) continue;

            const topic = cleanTopic(rawTopic);
            // Filter: topic length 3-200 chars.
            if (topic.length < 3 || topic.length > 200) continue;

            // Дедупликация по topic (lowercase).
            const key = topic.toLowerCase();
            if (seenTopics.has(key)) continue;
            seenTopics.add(key);

            offers.push({
                topic,
                rawMatch: match[0],
                position: match.index,
            });
        }
    }

    // Sort по position (первые встретившиеся в ответе).
    offers.sort((a, b) => a.position - b.position);

    // Top-3 (по решению пользователя Q2 — 3 отдельные кнопки, не dropdown).
    return offers.slice(0, 3);
}

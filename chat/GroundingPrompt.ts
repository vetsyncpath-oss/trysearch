// ============================================================================
//  GroundingPrompt.ts   —   Phase 3 + [v5-prompts]
//
//  Builds the chat system prompt: persona + grounding discipline + citation
//  rules, wrapped around the CONTEXT that Phase 2's router already assembled.
//  Pure function, no I/O, no LLM — this is just framing, so its token cost is
//  a small FIXED overhead per prompt (~120 tokens), not per chunk.
//
//  [v5-prompts] Все промпты вынесены из hardcoded в settings (PromptTemplates).
//  Функции принимают опциональный параметр `templates?: PromptTemplates`.
//  Если не передан — используются DEFAULT_PROMPT_TEMPLATES из types.ts.
//  Пользователь может править промпты в Settings → Промпты.
//
//  HEAD / TAIL SPLIT (A2)
//  ----------------------
//  buildStableHead() — persona + memory-line + grounding rules. Does NOT
//  depend on the per-turn context, so the provider can cache it.
//
//  buildVolatileTail() — === КОНТЕКСТ === block + sources + final reminder.
//  Re-assembled every turn, never persisted into apiHistory.
// ============================================================================

import type { SourceRef } from '../types';
import { DEFAULT_PROMPT_TEMPLATES, type PromptTemplates } from '../types';
export type { SourceRef };

export type GroundingMode = 'strict' | 'companion';

export interface GroundingOptions {
    /** User-configurable persona. A sane default is used if empty. */
    persona?: string;
    mode?: GroundingMode;
    /** Assembled context from ContextRouter (may be empty). */
    contextText: string;
    /** Human label of where the context came from (router.sourceName). */
    sourceName: string;
    /** Structured sources for citation hints (page modes populate this). */
    sources?: SourceRef[];
    /** Optional continuity line from agent memory (Phase 4 hook). */
    memoryLine?: string;
}

/**
 * [v5-prompts] Helper: получить шаблоны промптов с fallback на дефолты.
 * Если templates не передан — возвращает DEFAULT_PROMPT_TEMPLATES.
 * Если передан частично — дополняет недостающие поля дефолтами.
 *
 * [audit-fix] Используем `||` вместо `??` для строковых полей — пустая строка
 * (когда пользователь очистил поле в UI) должна fallback'ить на дефолт.
 * Для массивов проверяем Array.isArray.
 */
function resolveTemplates(templates?: Partial<PromptTemplates>): PromptTemplates {
    if (!templates) return DEFAULT_PROMPT_TEMPLATES;
    return {
        defaultPersona: templates.defaultPersona || DEFAULT_PROMPT_TEMPLATES.defaultPersona,
        rulesStrict: Array.isArray(templates.rulesStrict) && templates.rulesStrict.length > 0
            ? templates.rulesStrict : DEFAULT_PROMPT_TEMPLATES.rulesStrict,
        rulesCompanion: Array.isArray(templates.rulesCompanion) && templates.rulesCompanion.length > 0
            ? templates.rulesCompanion : DEFAULT_PROMPT_TEMPLATES.rulesCompanion,
        volatileTailStrict: templates.volatileTailStrict || DEFAULT_PROMPT_TEMPLATES.volatileTailStrict,
        volatileTailCompanion: templates.volatileTailCompanion || DEFAULT_PROMPT_TEMPLATES.volatileTailCompanion,
        emptyTailStrict: templates.emptyTailStrict || DEFAULT_PROMPT_TEMPLATES.emptyTailStrict,
        emptyTailCompanion: templates.emptyTailCompanion || DEFAULT_PROMPT_TEMPLATES.emptyTailCompanion,
        continuationInstruction: templates.continuationInstruction || DEFAULT_PROMPT_TEMPLATES.continuationInstruction,
        summaryStructureNote: templates.summaryStructureNote || DEFAULT_PROMPT_TEMPLATES.summaryStructureNote,
        topicsSystemPrompt: templates.topicsSystemPrompt || DEFAULT_PROMPT_TEMPLATES.topicsSystemPrompt,
        topicsUserPrompt: templates.topicsUserPrompt || DEFAULT_PROMPT_TEMPLATES.topicsUserPrompt,
        enrichSystemPrompt: templates.enrichSystemPrompt || DEFAULT_PROMPT_TEMPLATES.enrichSystemPrompt,
        enrichUserPrompt: templates.enrichUserPrompt || DEFAULT_PROMPT_TEMPLATES.enrichUserPrompt,
    };
}

/**
 * [H-17 FIX] Sanitize an arbitrary string before embedding it into the
 * system prompt. PDF heading / wikilink raw text is untrusted — it can
 * contain adversarial role markers (`system:`, `assistant:`, `user:`)
 * or ```-fenced blocks that could hijack the model. We:
 *   1. Escape role markers by backslashing the colon.
 *   2. Strip triple backticks (no code-fence injection).
 *   3. Truncate to 200 chars (raw wikilinks should be short anyway).
 *
 * The function is intentionally idempotent on safe input — normal
 * `[[path#page=N|стр. N]]` is unaffected.
 */
function sanitizeForPrompt(s: string): string {
    // [C-7 FIX] Critical: regex used non-capturing group (?:...) — $1 was literal.
    // Changed to capturing group (...) so $1 refers to the matched role word.
    // Now: "system: evil" → "system\\: evil" (colon escaped, word preserved).
    return s
        .replace(/\b(system|assistant|user)\s*:/gi, '$1\\:')
        .replace(/```/g, '')
        .slice(0, 200);
}

/**
 * Compact citation hint from structured sources (page modes).
 *
 * A4 — ДОСЛОВНЫЕ ЦИТАТЫ. Если у SourceRef есть `raw` — выводим его
 * САНИТИЗИРОВАННЫМ (H-17: raw wikilink из PDF heading может содержать
 * adversarial text — экранируем role markers и режем длину).
 * Синтез [[path#page=N]] делаем только для источников без оригинальной
 * ссылки (например, RAG-reference-чанк).
 */
function formatSources(sources?: SourceRef[]): string {
    if (!sources || sources.length === 0) return '';
    const refs = sources.map(s => {
        if (s.raw) return sanitizeForPrompt(s.raw);  // [H-17 FIX] sanitize untrusted raw
        // [V6 FIX] Единый формат цитат: [[path#page=N|стр. N]]
        // [H-28 FIX] Guard on s.path — prevents [[undefined#page=N|стр. N]].
        if (s.page != null && s.path) return `[[${s.path}#page=${s.page}|стр. ${s.page}]]`;
        if (s.path) return `[[${s.path}]]`;
        return '(источник без ссылки)';
    });
    return [...new Set(refs)].join(', ');
}

// =========================================================================
//  STABLE HEAD — кэшируемый префикс (персона + memory-line + правила).
// =========================================================================

/**
 * Сборка стабильной головы системного промпта.
 *
 * [v5-prompts] Принимает опциональный `templates` — если передан, использует
 * пользовательские промпты; иначе — DEFAULT_PROMPT_TEMPLATES.
 */
export function buildStableHead(opts: GroundingOptions, templates?: Partial<PromptTemplates>): string {
    const t = resolveTemplates(templates);
    const persona = (opts.persona?.trim() || t.defaultPersona);
    const mode = opts.mode ?? 'strict';

    const parts: string[] = [persona];
    // [H-29 FIX] Sanitize memoryLine — same untrusted-input defense as other fields.
    if (opts.memoryLine?.trim()) parts.push(sanitizeForPrompt(opts.memoryLine.trim()));

    const rules = (mode === 'strict' ? t.rulesStrict : t.rulesCompanion)
        .map((r, i) => `${i + 1}. ${r}`).join('\n');
    parts.push(`ПРАВИЛА:\n${rules}`);

    return parts.join('\n\n');
}

// =========================================================================
//  VOLATILE TAIL — пересобирается каждый ход: контекст + источники +
//  финальное напоминание.
// =========================================================================

/**
 * Сборка волатильного хвоста системного промпта.
 *
 * [v5-prompts] Tail-текст берётся из templates.volatileTailStrict/Companion.
 */
export function buildVolatileTail(opts: GroundingOptions, templates?: Partial<PromptTemplates>): string {
    const t = resolveTemplates(templates);
    const hasContext = !!opts.contextText.trim();
    if (!hasContext) return '';

    // [H-23 FIX] sourceName приходит из router.sourceName — это может быть
    // любой пользовательский / PDF heading текст. Вырезаем переводы строк
    // (чтобы нельзя было «дописать» новую строку после заголовка контекста)
    // и обрезаем до 100 символов. Сам текст дополнительно прогоняем через
    // sanitizeForPrompt, чтобы закрыть и role-marker инъекции.
    const safeName = sanitizeForPrompt(opts.sourceName.replace(/[\n\r]/g, ' ').slice(0, 100));

    const parts: string[] = [];
    // [BUG-G4-3 FIX / C-7 / H-30] Sanitize contextText — PDF page text is untrusted input.
    // Escape role markers (system:/assistant:/user:) and strip code fences
    // to prevent prompt injection from crafted PDF content.
    // [H-30 FIX] Truncate to MAX_CONTEXT_CHARS (defense-in-depth, even though
    // caller pre-clips via clip(pageText, pdfPageMaxChars)).
    const MAX_CONTEXT_CHARS = 50000;
    const safeContext = (opts.contextText || '').slice(0, MAX_CONTEXT_CHARS)
        .replace(/\b(system|assistant|user)\s*:/gi, '$1\\:')
        .replace(/```/g, '');
    parts.push(`=== КОНТЕКСТ (${safeName}) ===\n${safeContext}`);

    const cites = formatSources(opts.sources);
    if (cites) parts.push(`Источники для цитирования: ${cites}`);

    const mode = opts.mode ?? 'strict';
    parts.push(mode === 'strict' ? t.volatileTailStrict : t.volatileTailCompanion);

    return parts.join('\n\n');
}

/**
 * Хвост для случая «контекст не найден».
 *
 * [v5-prompts] Tail-текст берётся из templates.emptyTailStrict/Companion.
 */
export function buildEmptyTail(opts: GroundingOptions, templates?: Partial<PromptTemplates>): string {
    const t = resolveTemplates(templates);
    const mode = opts.mode ?? 'strict';
    return mode === 'strict' ? t.emptyTailStrict : t.emptyTailCompanion;
}

/**
 * Build the full system-prompt string. Caller wraps it as
 * `{ role: 'system', content }`.
 *
 * [S9-streamline] ChatView больше не использует эту функцию — вызывает
 * buildStableHead + buildVolatileTail/buildEmptyTail напрямую. Но оставлена
 * для back-compat — CompanionService.ts и другие модули могут её использовать.
 */
export function buildSystemPrompt(opts: GroundingOptions, templates?: Partial<PromptTemplates>): string {
    const head = buildStableHead(opts, templates);
    const hasContext = !!opts.contextText.trim();
    const tail = hasContext ? buildVolatileTail(opts, templates) : buildEmptyTail(opts, templates);
    return [head, tail].filter(Boolean).join('\n\n');
}

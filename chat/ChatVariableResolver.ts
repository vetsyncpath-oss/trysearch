// ============================================================================
//  ChatVariableResolver.ts
//
//  Variable resolution for custom prompts in chat. Extracted from
//  ChatView.resolveVariablesLocally() — Pattern C (Pure Helper + State Bag).
//
//  Resolves {{quiz}}, {{selection}}, {{content}}, {{library}} placeholders
//  in custom prompt templates. The caller (ChatView) provides all dependencies
//  through a context object — the function itself is pure (no `this.*`).
// ============================================================================

import { Notice } from 'obsidian';
import type { AIChatMessage } from '../types';
import { QUIZ_INSTRUCTION_BLOCK } from '../types';
import type { LibraryCursor } from '../library/LibraryRetriever';
import type { LibrarySessionState } from '../library/LibraryCore';
import { updateSessionFromBundle } from '../library/LibraryCore';
import type { SourceRef } from '../types';

/**
 * Context needed for variable resolution.
 * All ChatView state is passed explicitly — no `this.*` access.
 */
export interface ResolverContext {
    // ── State readers ──────────────────────────────────────────────────────
    getEditorSelection: () => string;
    getActiveContextText: (type: 'selection' | 'content' | 'library') => Promise<string>;
    getLastRawQuestion: () => string;
    getForceLibThisSend: () => boolean;
    getLibrarySession: () => LibrarySessionState;

    // ── Library resolution (delegates to plugin.resolveLibraryVariable) ────
    resolveLibraryVariable: (
        rawQuestion: string,
        activeFile: any,
        opts: { deepMode: boolean; forceLibraryMode: boolean },
    ) => Promise<{ text: string; cursor?: LibraryCursor; searchPath?: string; navStatus?: string }>;

    // ── State mutations ────────────────────────────────────────────────────
    setQuizTriggered: (v: boolean) => void;
    setForceLibThisSend: (v: boolean) => void;
    setLibrarySession: (s: LibrarySessionState) => void;
    setLastRoutedSources: (s: SourceRef[]) => void;
    applyBundleNavStatusToFooter: (result: any) => void;
    updateLastLibraryContext: (bundle: any, label?: string) => void;

    // ── Active file ────────────────────────────────────────────────────────
    lastActiveFile: any;
}

/**
 * Resolve template variables in a custom prompt text.
 *
 * Supported variables:
 *   {{quiz}}      — replaced with QUIZ_INSTRUCTION_BLOCK, sets quizTriggered
 *   {{selection}} — replaced with editor selection (empty if none)
 *   {{content}}   — replaced with full note content (PDF-aware)
 *   {{library}}   — replaced with library search results (deep mode + cursor)
 *
 * Pure function — takes all inputs as parameters, returns resolved text.
 * Side effects (quizTriggered, librarySession) go through callbacks.
 *
 * @param text   The prompt text with {{...}} placeholders.
 * @param ctx    Context object with all dependencies.
 * @returns      The resolved text with all placeholders replaced.
 */
export async function resolveChatVariables(
    text: string,
    ctx: ResolverContext,
): Promise<string> {
    let final = text;

    // ── {{quiz}} ──────────────────────────────────────────────────────────
    if (/\{\{\s*quiz\s*\}\}/gi.test(final)) {
        ctx.setQuizTriggered(true);
        final = final.replace(/\{\{\s*quiz\s*\}\}/gi, QUIZ_INSTRUCTION_BLOCK);
    }

    // ── {{selection}} ─────────────────────────────────────────────────────
    const needsSelection = /\{\{\s*selection\s*\}\}/gi.test(final);
    if (needsSelection) {
        const sel = ctx.getEditorSelection();
        final = final.replace(/\{\{\s*selection\s*\}\}/gi, sel);
    }

    // ── {{content}} ───────────────────────────────────────────────────────
    const needsContent = /\{\{\s*content\s*\}\}/gi.test(final);
    if (needsContent) {
        const content = await ctx.getActiveContextText('content');
        final = final.replace(/\{\{\s*content\s*\}\}/gi, content);
    }

    // ── {{library}} ───────────────────────────────────────────────────────
    if (/\{\{\s*library\s*\}\}/gi.test(final)) {
        const rawQuestion = ctx.getLastRawQuestion() || '';

        // Show "searching..." notice immediately (before gather).
        const searchNotice = new Notice('🔍 Ищу в библиотеке...', 0);

        let result: { text: string; cursor?: LibraryCursor; searchPath?: string; navStatus?: string };
        try {
            const forceLibraryMode = ctx.getForceLibThisSend();
            ctx.setForceLibThisSend(false);
            result = await ctx.resolveLibraryVariable(
                rawQuestion,
                ctx.lastActiveFile,
                { deepMode: true, forceLibraryMode },
            );
            // Diagnostic logging — critical for "library обрывается на полстраницы".
            console.log(
                `%c[ChatView] resolveLibraryVariable returned: text=${result.text?.length || 0} chars, ` +
                `cursor=${result.cursor ? 'YES' : 'no'}, searchPath=${result.searchPath || 'n/a'}`,
                'color:#fa4; font-weight:bold;'
            );
            if (result.text && result.text.length > 0) {
                console.log(
                    `%c[ChatView] library text LAST 200 chars:\n"${result.text.slice(-200)}"`,
                    'color:#fa4;'
                );
            }
        } finally {
            searchNotice.hide();
        }

        // Notice for body/obsidian search fallbacks.
        if (result.searchPath === 'body') {
            new Notice(
                'Похоже, вы искали редкий термин, которого нет в оглавлениях. ' +
                'Поиск по содержимому завершён.',
                4000
            );
        } else if (result.searchPath === 'obsidian') {
            new Notice(
                'Термин не найден ни в оглавлениях, ни в переводах PDF. ' +
                'Поиск по заметкам vault завершён.',
                4000
            );
        }

        // Update librarySession if cursor returned.
        if (result.cursor) {
            ctx.setLibrarySession(updateSessionFromBundle(ctx.getLibrarySession(), {
                source: 'library',
                cursor: result.cursor,
                hits: [],
            }));
            const session = ctx.getLibrarySession();
            ctx.setLastRoutedSources(session.sources);
        }

        // Propagate navStatus to footer.
        ctx.applyBundleNavStatusToFooter(result);

        // Cache libraryText for enrich.
        ctx.updateLastLibraryContext(result, '{{library}} placeholder');

        final = final.replace(/\{\{\s*library\s*\}\}/gi, result.text);
    }

    return final;
}

// ============================================================================
//  SendPipelineHelpers.ts — Pure helpers for message assembly
// ============================================================================

/**
 * Build the messagesToSend array from apiHistory + user message.
 *
 * Pure function — takes all inputs, returns the array.
 */
export function buildMessagesToSend(
    apiHistory: AIChatMessage[],
    isHistoryEnabled: boolean,
    isRetry: boolean,
    userMsg: AIChatMessage,
    fallbackSystemMsg: AIChatMessage,
): AIChatMessage[] {
    if (isHistoryEnabled) {
        // apiHistory is mutated by caller (push userMsg before calling this).
        return [...apiHistory];
    }
    return [apiHistory[0] ?? fallbackSystemMsg, userMsg];
}

/**
 * Budget messages to fit within a character limit.
 * Keeps the first message (system) and trims from the front.
 *
 * Pure function — imported from ChatViewCitations.budgetMessages.
 * Re-exported here for send pipeline use.
 */
export { budgetMessages } from '../ChatViewCitations';

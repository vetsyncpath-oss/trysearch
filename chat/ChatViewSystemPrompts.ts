// ============================================================================
//  ChatViewSystemPrompts.ts
//
//  Pure helpers for assembling the chat system message head/tail and for
//  filling prompt templates with cursor-derived values. Extracted from
//  ChatView.ts as standalone functions that take parameters and return
//  values without touching `this.*` state.
//
//  The class methods on ChatView (`assembleTagRoutedSystemMessage`,
//  `buildStableSystemMessage`, `buildLibrarySummarySystemMessage`,
//  `continuationSysMsgFromBundle`, `handleGenerateTopics`,
//  `handleLibraryWholeChapter`) still own the `this.*` state needed to
//  call these helpers — they now delegate the pure work here.
//
//  Contents:
//    - assembleTagRoutedSystemMessage(opts, useVolatileTail, promptTemplates,
//      outlineTags, libraryCursorProvided, query, config) — assemble the
//      system message head + tail + optional domain modules
//    - buildStableSystemMessageContent(opts, promptTemplates) — wrap
//      buildStableHead as an AIChatMessage
//    - fillContinuationInstruction(tmpl, pageNum, bookName, pdfLinktext)
//      — replace {{pageNum}} / {{bookName}} / {{pdfLinktext}} placeholders
//    - fillSummaryStructureNote(tmpl, cursor, pagesList) — replace
//      {{heading}} / {{bookName}} / {{chapterFrom}} / {{chapterTo}} /
//      {{pdfLinktext}} / {{pagesList}} / {{pagesCount}}
//    - fillLibrarySummaryUserText(tmpl, opts) — replace {{kindLabel}} /
//      {{heading}} / {{bookName}} / {{from}} / {{to}} / {{pdfLinktext}}
//    - fillTopicsUserPrompt(tmpl, userQuestion, chapterInfo, answerSnippet)
//      — replace {{userQuestion}} / {{chapterInfo}} / {{answerSnippet}}
// ============================================================================

import type { AIChatMessage, PromptTemplates } from '../types';
import type { LibraryCursor } from '../library/LibraryRetriever';
import {
    buildStableHead,
    buildVolatileTail,
    buildEmptyTail,
    type GroundingOptions,
} from './GroundingPrompt';
import {
    selectPromptModules,
    assembleSystemPrompt,
    normalizePromptModuleConfig,
} from '../enrich/promptModules';
import { DebugLogger } from '../DebugLogger';

// ---------------------------------------------------------------------------
//  assembleTagRoutedSystemMessage
// ---------------------------------------------------------------------------

/**
 * [PHASE 1 / prompt-system] Собрать system message с доменными модулями.
 *
 * Заменяет 4 вызова вида:
 *   `{ role: 'system', content: buildStableHead(opts, t) + '\n\n' + buildVolatileTail(opts, t) }`
 *
 * Дополнительно к базовому промпту (buildStableHead + buildVolatileTail)
 * добавляет доменные модули (фармакология, гистопатология, и т.д.)
 * на основе тегов текущего library cursor'а и/или сигнатуры запроса.
 *
 * Pure: takes all the values it needs (promptTemplates, outlineTags,
 * libraryCursorProvided, query, config) as parameters.
 */
export function assembleTagRoutedSystemMessage(
    opts: GroundingOptions,
    useVolatileTail: boolean,
    promptTemplates: Partial<PromptTemplates>,
    outlineTags: string[] | undefined,
    libraryCursorProvided: boolean,
    query: string,
    config: ReturnType<typeof normalizePromptModuleConfig>,
): { role: 'system'; content: string } {
    const baseHead = buildStableHead(opts, promptTemplates);
    const baseTail = useVolatileTail
        ? buildVolatileTail(opts, promptTemplates)
        : buildEmptyTail(opts, promptTemplates);
    let basePrompt = baseHead + '\n\n' + baseTail;

    // Tag-routed prompt modules — только если есть library cursor или hits с тегами.
    if (config) {
        const modules = selectPromptModules(outlineTags, query, config, libraryCursorProvided);
        if (modules.length > 0) {
            basePrompt = assembleSystemPrompt(basePrompt, modules);

            DebugLogger.chat?.debug?.(
                '[prompt-system] modules applied',
                modules.map(m => m.id),
                { outlineTags, queryHasSignal: query.length > 0 },
            );
        }
    }

    return { role: 'system', content: basePrompt };
}

// ---------------------------------------------------------------------------
//  buildStableSystemMessageContent
// ---------------------------------------------------------------------------

/**
 * [PR-4] Build the stable system-message head as an AIChatMessage.
 *
 * Pure wrapper around `buildStableHead` — the original class method
 * `buildStableSystemMessage` now delegates here.
 *
 * [v6] sources НЕ передаём — buildStableHead их не использует, передача — dead code.
 */
export function buildStableSystemMessageContent(
    opts: GroundingOptions,
    promptTemplates: Partial<PromptTemplates>,
): AIChatMessage {
    return { role: 'system', content: buildStableHead(opts, promptTemplates) };
}

// ---------------------------------------------------------------------------
//  fillContinuationInstruction
// ---------------------------------------------------------------------------

/**
 * [v5-prompts] Подставить плейсхолдеры continuationInstruction.
 *
 * Инструкция берётся из settings.promptTemplates.continuationInstruction,
 * плейсхолдеры {{pageNum}}, {{bookName}}, {{pdfLinktext}} заменяются в runtime.
 *
 * Pure: takes the template and the substitution values as parameters.
 *
 * @returns '\n\n' + filled template (ready to append to grounding text).
 */
export function fillContinuationInstruction(
    tmpl: string,
    pageNum: string | number,
    bookName: string,
    pdfLinktext: string,
): string {
    return '\n\n' + tmpl
        .replace(/\{\{pageNum\}\}/g, String(pageNum))
        .replace(/\{\{bookName\}\}/g, String(bookName))
        .replace(/\{\{pdfLinktext\}\}/g, String(pdfLinktext));
}

// ---------------------------------------------------------------------------
//  fillSummaryStructureNote
// ---------------------------------------------------------------------------

/**
 * [v5-prompts] Подставить плейсхолдеры summaryStructureNote.
 *
 * Плейсхолдеры: {{heading}}, {{bookName}}, {{chapterFrom}}, {{chapterTo}},
 * {{pdfLinktext}}, {{pagesList}}, {{pagesCount}}.
 *
 * Pure: takes the template, the cursor (only its display fields are read),
 * and the precomputed pagesList string.
 */
export function fillSummaryStructureNote(
    tmpl: string,
    cursor: Pick<LibraryCursor, 'heading' | 'bookName' | 'chapterFrom' | 'chapterTo' | 'pdfLinktext' | 'availablePages'>,
    pagesList: string,
): string {
    return tmpl
        .replace(/\{\{heading\}\}/g, String(cursor.heading))
        .replace(/\{\{bookName\}\}/g, String(cursor.bookName))
        .replace(/\{\{chapterFrom\}\}/g, String(cursor.chapterFrom))
        .replace(/\{\{chapterTo\}\}/g, String(cursor.chapterTo))
        .replace(/\{\{pdfLinktext\}\}/g, String(cursor.pdfLinktext))
        .replace(/\{\{pagesList\}\}/g, pagesList)
        .replace(/\{\{pagesCount\}\}/g, String(cursor.availablePages.length));
}

// ---------------------------------------------------------------------------
//  fillLibrarySummaryUserText
// ---------------------------------------------------------------------------

/**
 * [H1] Настраиваемый шаблон промпта для summary-режима (Вся глава).
 *
 * Поддерживает плейсхолдеры: {{kindLabel}}, {{heading}}, {{bookName}},
 * {{from}}, {{to}}, {{pdfLinktext}}.
 *
 * Pure: takes the template and a plain opts object as parameters.
 */
export function fillLibrarySummaryUserText(
    tmpl: string,
    opts: {
        kindLabel: string;
        heading: string;
        bookName: string;
        from: string | number;
        to: string | number;
        pdfLinktext: string;
    },
): string {
    return tmpl
        .replace(/{{kindLabel}}/g, opts.kindLabel)
        .replace(/{{heading}}/g, opts.heading)
        .replace(/{{bookName}}/g, opts.bookName)
        .replace(/{{from}}/g, String(opts.from))
        .replace(/{{to}}/g, String(opts.to))
        .replace(/{{pdfLinktext}}/g, opts.pdfLinktext);
}

// ---------------------------------------------------------------------------
//  fillTopicsUserPrompt
// ---------------------------------------------------------------------------

/**
 * [v9-topics] Подставить плейсхолдеры topicsUserPrompt.
 *
 * Плейсхолдеры: {{userQuestion}}, {{chapterInfo}}, {{answerSnippet}}.
 *
 * Pure: takes the template and the three substitution strings.
 */
export function fillTopicsUserPrompt(
    tmpl: string,
    userQuestion: string,
    chapterInfo: string,
    answerSnippet: string,
): string {
    return tmpl
        .replace(/\{\{userQuestion\}\}/g, userQuestion)
        .replace(/\{\{chapterInfo\}\}/g, chapterInfo)
        .replace(/\{\{answerSnippet\}\}/g, answerSnippet);
}

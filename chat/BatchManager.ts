// BatchManager.ts
import { Editor, EditorRange, Notice } from 'obsidian';
import { PromptSetting } from '../types'; 
import { AIEngine } from '../AiEngine';   

// Default prompt used to compress a batch result into a short context log entry.
// Can be overridden per-prompt via settings.contextLogSummaryPrompt.
// When using the default, the batch result is passed as the inputText argument (no {{result}} substitution needed).
// When a custom prompt is provided, {{result}} is substituted and the inputText argument is left empty.
const DEFAULT_LOG_SUMMARY_PROMPT =
    `Summarize the following text fragment in 2-3 sentences. Focus on key events, characters, ideas, or arguments that are essential for understanding what comes next. Be concise and factual.`;

export class BatchManager {
    private plugin: any;
    private aiEngine: AIEngine;

    constructor(plugin: any, aiEngine: AIEngine) {
        this.plugin = plugin;
        this.aiEngine = aiEngine;
    }

    /**
     * Intelligently splits text into chunks to fit within AI context windows.
     * Uses a hierarchy: Paragraphs -> Newlines -> Sentences -> Words.
     */
    getBatches(text: string, maxChars: number, settings?: PromptSetting): string[] {
        const strategy = settings?.batchStrategy || 'auto';
        const headingLevel = Math.min(6, Math.max(1, settings?.batchHeadingLevel || 2));

        if (strategy === 'heading') {
            const headingRegex = new RegExp(`^#{${headingLevel}}\\s+`, 'm');
            if (headingRegex.test(text)) {
                const parts = this.splitByHeading(text, headingLevel);
                const batches: string[] = [];
                for (const part of parts) {
                    if (part.length <= maxChars) {
                        batches.push(part);
                    } else {
                        batches.push(...this.splitBySize(part, maxChars));
                    }
                }
                return batches;
            }
        }

        return this.splitBySize(text, maxChars);
    }

    private splitByHeading(text: string, level: number): string[] {
        const regex = new RegExp(`^#{${level}}\\s+`, 'gm');
        const indices: number[] = [];
        let match: RegExpExecArray | null;
        while ((match = regex.exec(text)) !== null) {
            indices.push(match.index);
        }
        if (indices.length === 0) return [text];

        const parts: string[] = [];

        // [FIX] Preserve any preamble (frontmatter / intro paragraph) that appears
        // BEFORE the first matching heading. Previously everything before
        // indices[0] was silently dropped, losing real content when a note didn't
        // start with the target heading level.
        if (indices[0] > 0) {
            const preamble = text.substring(0, indices[0]).trim();
            if (preamble.length > 0) parts.push(preamble);
        }

        for (let i = 0; i < indices.length; i++) {
            const start = indices[i];
            const end = i + 1 < indices.length ? indices[i + 1] : text.length;
            parts.push(text.substring(start, end).trim());
        }
        return parts.filter(p => p.length > 0);
    }

    private splitBySize(text: string, maxChars: number): string[] {
        if (text.length <= maxChars) {
            return [text];
        }

        const batches: string[] = [];
        let currentBatch = "";

        const addToBatch = (chunk: string, separator: string) => {
            if (chunk.length > maxChars) {
                if (currentBatch) {
                    batches.push(currentBatch);
                    currentBatch = "";
                }
                for (let i = 0; i < chunk.length; i += maxChars) {
                    batches.push(chunk.substring(i, i + maxChars));
                }
                return;
            }
            const sep = currentBatch.length > 0 ? separator : "";
            
            if (currentBatch.length + chunk.length + sep.length <= maxChars) {
                currentBatch += sep + chunk;
            } else {
                if (currentBatch) batches.push(currentBatch);
                currentBatch = chunk;
            }
        };

        const paragraphs = text.split(/\r?\n(?:(?:\s*>\s*)?)\r?\n/);

        for (const paragraph of paragraphs) {
            if (paragraph.trim() === "") continue; 

            if (paragraph.length <= maxChars) {
                addToBatch(paragraph, "\n\n");
                continue;
            }

            const lines = paragraph.split(/\r?\n/);
            
            for (const line of lines) {
                const lineSep = "\n"; 

                if (line.length <= maxChars) {
                    addToBatch(line, lineSep); 
                    continue;
                }

                const sentences = line.match(/[^.!?\n]+[.!?]+(\s+|$)|.+$/g) || [line];

                for (const sentence of sentences) {
                    const cleanSentence = sentence;

                    if (cleanSentence.length <= maxChars) {
                        addToBatch(cleanSentence, " "); 
                    } else {
                        const words = cleanSentence.split(" ");
                        for(const word of words) {
                             addToBatch(word, " ");
                        }
                    }
                }
            }
        }

        if (currentBatch) {
            batches.push(currentBatch);
        }

        return batches;
    }

    // -------------------------------------------------------------------------
    // CONTEXT LOG HELPERS
    // -------------------------------------------------------------------------

    /**
     * Generates a short summary of a processed batch result.
     * This summary is accumulated into the rolling context log.
     *
     * Summarization is a cheap "utility" operation, so it routes through the
     * configured light model (settings → Лёгкая модель) when one is set, falling
     * back to the prompt's own model / provider, then to the main chat provider.
     */
    private async buildLogEntry(
        result: string,
        settings: PromptSetting
    ): Promise<string> {
        // Two cases:
        // 1. Custom prompt with {{result}}: substitute into systemPrompt, pass result again
        //    as userPrompt so no provider receives an empty user message (some reject it).
        // 2. Default prompt: clean instruction as systemPrompt, result as userPrompt — the
        //    standard pattern used everywhere else in the codebase.
        const hasCustomPrompt = !!settings.contextLogSummaryPrompt;
        const summaryPrompt = hasCustomPrompt
            ? settings.contextLogSummaryPrompt!.replace('{{result}}', result)
            : DEFAULT_LOG_SUMMARY_PROMPT;

        // [Light-model routing] utility override → prompt's own model → main chat.
        const util = this.plugin.utilityModel?.() ?? {};
        const model    = util.model    ?? settings.model;
        const provider = util.provider ?? settings.providerOverride;

        try {
            const summary = await this.aiEngine.processText(
                summaryPrompt,
                result,       // always pass result as userPrompt — safe for both cases
                undefined,    // no image
                model,
                provider,
                { temperature: 0.3, reasoningEnabled: false }  // low temp, no chain-of-thought for compression
            );
            return summary?.trim() ?? '';
        } catch (e) {
            console.warn('[BatchManager] Context log summarization failed, skipping entry.', e);
            return '';
        }
    }

    /**
     * Appends a new log entry to the accumulated context log,
     * keeping the total length within contextLogMaxChars (default 600).
     * Oldest entries are trimmed from the front when the log exceeds the limit.
     */
    private appendToLog(
        currentLog: string,
        newEntry: string,
        maxChars: number
    ): string {
        if (!newEntry) return currentLog;

        const separator = currentLog.length > 0 ? '\n' : '';
        let updated = currentLog + separator + `- ${newEntry}`;

        // Trim from the front if over budget
        if (updated.length > maxChars) {
            updated = updated.slice(updated.length - maxChars);
            // Don't start in the middle of a line
            const firstNewline = updated.indexOf('\n');
            if (firstNewline !== -1) {
                updated = updated.slice(firstNewline + 1);
            }
        }

        return updated;
    }

    /**
     * Injects the current context log into the user-facing prompt.
     * The log is prepended as a clearly-marked "Story so far" / "Context so far" block.
     */
    private injectContextLog(originalPrompt: string, contextLog: string): string {
        if (!contextLog.trim()) return originalPrompt;

        const logBlock = `[Context from previous sections — use this to maintain narrative continuity]:
${contextLog}

---
`;
        return logBlock + originalPrompt;
    }

    // -------------------------------------------------------------------------
    // MAIN PROCESSING
    // -------------------------------------------------------------------------

    async processBatches(
        editor: Editor,
        originalRange: EditorRange,
        inputText: string,
        settings: PromptSetting,
        imageAsBase64?: string
    ) {
        if (!originalRange || !originalRange.from || !originalRange.to) {
            new Notice("Error: Invalid editor selection range. Cannot process batches.");
            return false;
        }

        const maxChars = (settings.customBatchSize && settings.customBatchSize > 0)
            ? settings.customBatchSize
            : this.plugin.settings.maxInputChars;
        const batches = this.getBatches(inputText, maxChars, settings);
        
        console.log(`[BatchManager] Text split into ${batches.length} batches (Limit: ${maxChars} chars).`);

        if (batches.length === 0) return false;

        // Context log feature is only meaningful for multi-batch processing
        const useContextLog = !!settings.useContextLog && batches.length > 1;
        const contextLogMaxChars = settings.contextLogMaxChars ?? 600;

        if (useContextLog) {
            console.log(`[BatchManager] Rolling context log enabled (max ${contextLogMaxChars} chars).`);
        }

        const mainNotice = new Notice(`Processing in ${batches.length} batches...`, 0);

        try {
            const results: string[] = [];
            let contextLog = '';   // Accumulated rolling summary

            for (let i = 0; i < batches.length; i++) {
                const batch = batches[i];
                mainNotice.setMessage(`Processing batch ${i + 1}/${batches.length}...`);

                // Inject context log into the prompt for all batches after the first
                const effectivePrompt = (useContextLog && i > 0 && contextLog)
                    ? this.injectContextLog(settings.prompt, contextLog)
                    : settings.prompt;

                const imgForBatch = (i === 0) ? imageAsBase64 : undefined;
                
                const result = await this.aiEngine.processText(
                    effectivePrompt,
                    batch,
                    imgForBatch,
                    settings.model,
                    settings.providerOverride,
                    {
                        temperature: settings.temperature,
                        reasoningEnabled: settings.reasoningEnabled
                    }
                );
                
                if (result && result.trim().length > 0) {
                    results.push(result.trim());

                    // Build context log entry from this batch's result (except last batch —
                    // no next batch to feed it to)
                    if (useContextLog && i < batches.length - 1) {
                        mainNotice.setMessage(
                            `Summarizing batch ${i + 1}/${batches.length} for context log...`
                        );
                        const logEntry = await this.buildLogEntry(result.trim(), settings);
                        contextLog = this.appendToLog(contextLog, logEntry, contextLogMaxChars);
                        console.log(`[BatchManager] Context log updated (${contextLog.length} chars):`, contextLog);
                    }
                }
            }

            const aggregated = results.join("\n\n");
            this.plugin.handleOutput(
                editor,
                aggregated,
                settings,
                inputText,
                originalRange
            );

            new Notice("Batch processing complete!");
            return true;

        } catch (e: any) {
            new Notice(`Batch Error: ${e.message}`);
            console.error("[BatchManager]", e);
            return false;
        } finally {
            mainNotice.hide();
        }
    }
}

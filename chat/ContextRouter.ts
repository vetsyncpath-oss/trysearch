// ============================================================================
//  ContextRouter.ts   —   Phase 2
//
//  Deterministic context resolver. Given the current app state + the user's
//  query, it decides WHERE to look and returns assembled context for the
//  system prompt. No LLM, no tool-selection, no multi-step agent loop — the
//  routing is a pure if/else over observable state. This is the mechanism that
//  turns the LLM into a conversational shell over the search system.
//
//  MODES (resolved deterministically; UI may force one via scopeOverride):
//    • selection — text the user highlighted (cheapest, most explicit)
//    • page      — current PDF page via the translation engine (no retrieval)
//    • document  — RAG within the active file only        (scope 'local')
//    • folder    — RAG within the active file's folder     (scope 'folder')
//    • library   — RAG across the whole vault              (scope 'global')
//    • none      — no context (General Knowledge)
//
//  [PHASE 2-Д / К3] WIRING REALITY: both live callers (ContextAssembler pre-
//  stage and ChatView {{content}} path) pass query = null, so this router
//  resolves AMBIENT context only (selection/page/whole-note/empty). The
//  document/folder/library RAG modes above are reachable ONLY via explicit
//  scopeOverride from the {{content}} placeholder path — the router NEVER
//  starts RAG on its own (auto-RAG branches removed per Б1 policy: RAG is
//  last resort, explicit ask only). Body search is not routed here at all.
//
//  TOKEN DISCIPLINE built into the routing, not bolted on:
//    - 'page' and short-note 'document' need NO embedding query at all.
//    - `usedQuery` reports whether an embedding query was spent.
// ============================================================================

import { App, TFile, MarkdownView } from 'obsidian';
import { RagScope } from '../types';
import { PdfTranslationHelper } from '../pdf/PdfTranslationHelper';
import type NoteAIAssistantPlugin from '../main';

export type ContextScope =
    'auto' | 'selection' | 'page' | 'document' | 'folder' | 'library' | 'none';

export interface RouterState {
    activeFile: TFile | null;
    activeView: any;            // active leaf view (for PDF page detection / editor)
    selection: string;          // current editor selection ('' if none)
    scopeOverride: ContextScope; // 'auto' = let the router decide
}

export interface RouterResult {
    contextText: string;
    sourceName: string;
    mode: Exclude<ContextScope, 'auto'>;
    /** true when an embedding query was spent on retrieval. */
    usedQuery: boolean;
    /** structured provenance for Phase-3 citations (page modes / future use). */
    sources: { path: string; page?: number; pages?: number[] }[];
}

/** Chunks to retrieve for RAG modes. */
const RAG_LIMIT = 5;
// [PHASE 2-Д] SHORT_NOTE_BYTES (8_000) removed — its only consumer (the
// auto "long note → local RAG" branch) was dead code under the null-query
// wiring and contradicted the Б1 no-auto-RAG policy.

export class ContextRouter {
    constructor(
        private app: App,
        private plugin: NoteAIAssistantPlugin,
        private pdf: PdfTranslationHelper,
    ) {}

    // =========================================================================
    //  MAIN ENTRY — pure routing, then one assembly call on the chosen path
    // =========================================================================
    async resolve(query: string | null, state: RouterState): Promise<RouterResult> {
        const file  = state.activeFile;
        const isPdf = !!file && file.extension.toLowerCase() === 'pdf';

        // 0. Explicit "off".
        if (state.scopeOverride === 'none') return this.empty();

        // 1. Selection — explicit, free, highest priority when chosen or present in auto.
        //    [FIX CR-1] Раньше при scopeOverride='selection' и пустой selection
        //    код молча проваливался на шаг 4 (wholeFile с mode='document').
        //    ContextAssembler затем проверял routed.mode === 'document' &&
        //    state.selectedContext === 'content' — но пользователь выбрал 'selection',
        //    не 'content', поэтому ветка пропускалась и pre-stage молча терялся.
        //    Теперь — возвращаем empty('No active selection') вместо проваливания.
        if (state.scopeOverride === 'selection') {
            const sel = state.selection.trim();
            if (sel) return {
                contextText: sel, sourceName: 'Selection', mode: 'selection',
                usedQuery: false, sources: file ? [{ path: file.path }] : [],
            };
            return this.empty('No active selection');
        }
        if (state.scopeOverride === 'auto' && state.selection.trim()) {
            const sel = state.selection.trim();
            return {
                contextText: sel, sourceName: 'Selection', mode: 'selection',
                usedQuery: false, sources: file ? [{ path: file.path }] : [],
            };
        }

        // 2. Page — PDF current page via the translation engine. No retrieval.
        const wantsPage = state.scopeOverride === 'page' ||
                          (state.scopeOverride === 'auto' && isPdf);
        if (wantsPage && isPdf && file) {
            const page = await this.resolvePage(file, state.activeView);
            if (page) return page;
            // PDF without a translation → nothing to read; degrade to library if asked.
            if (state.scopeOverride === 'page') return this.empty('No translation for this page');
            // [FIX CR-12] Раньше в auto+PDF+no-translation молча проваливались на
            // шаг 4/5. Шаг 4 требует !isPdf (пропускается), шаг 5 возвращает empty()
            // без намёка, что PDF был активным файлом. Теперь возвращаем явный reason.
            return this.empty('PDF without translation');
        }

        // 3. Explicit retrieval scopes.
        if (state.scopeOverride === 'document') return this.rag(query, file, 'local', file);
        if (state.scopeOverride === 'folder')   return this.rag(query, file, 'folder', file);
        if (state.scopeOverride === 'library')  return this.rag(query, file, 'global', file);

        // 4. AUTO over a note/text file.
        if (file && !isPdf && this.isTextFile(file)) {
            // No query yet (e.g. system prompt built on file-open before the first
            // question) → ambient: inject the note as-is, no retrieval.
            // [PHASE 2-Д / К3] Both live callers always pass query = null, so
            // this wholeFile path is the only reachable outcome here. The old
            // "long note → rag(query, file, 'local')" auto-branch was dead code
            // (unreachable with null query) AND contradicted the Б1 policy
            // (RAG never starts automatically) — removed.
            return this.wholeFile(file, state.activeView);
        }

        // 5. AUTO with no usable active file → nothing.
        // [PHASE 2-Д / К3] The old auto-library RAG branch (query → global RAG)
        // was dead code with the current null-query wiring and violated the
        // Б1 policy. Library retrieval is owned by ContextAssembler's library
        // stage (LibraryRetriever.gather), NOT by the ambient router.
        return this.empty();
    }

    // =========================================================================
    //  PATHS
    // =========================================================================

    /** PDF current-page translation. Degrades silently if the plugin is absent. */
    private async resolvePage(pdfFile: TFile, view: any): Promise<RouterResult | null> {
        try {
            if (!this.pdf.isAvailable()) { this.pdf.reconnect(); if (!this.pdf.isAvailable()) return null; }
            const res = await this.pdf.getTranslationContext(view, pdfFile);
            if (!res) return null;
            return {
                contextText: `[Перевод стр. ${res.pageNumber}]\n\n${res.translationText}`,
                sourceName: `${pdfFile.basename} · стр. ${res.pageNumber}`,
                mode: 'page', usedQuery: false,
                sources: [{ path: pdfFile.path, page: res.pageNumber }],
            };
        } catch (e) {
            console.error('[ContextRouter] page resolution failed:', e);
            return null;
        }
    }

    /** RAG retrieval (document/folder/library). Spends one embedding query. */
    private async rag(
        query: string | null, file: TFile | null, scope: RagScope, current: TFile | null
    ): Promise<RouterResult> {
        if (!query || !query.trim()) {
            // Retrieval needs a query; without one, degrade to the whole active file.
            if (file && this.isTextFile(file)) return this.wholeFile(file, null);
            return this.empty();
        }
        // [FIX CR-3] Раньше this.plugin.ragManager dereferenced без null guard —
        // если plugin.ragManager undefined (mobile init path, partial onload
        // failure), выбрасывало TypeError. Теперь — явная проверка.
        const rm = this.plugin.ragManager;
        if (!rm?.getContext) {
            console.warn('[ContextRouter] ragManager not available — returning empty');
            return this.empty('RAG not available');
        }
        const text = await rm.getContext(query, current, scope, null, RAG_LIMIT);
        const label = scope === 'local'  ? `Документ: ${file?.basename ?? ''}`
                    : scope === 'folder' ? `Папка: ${current?.parent?.path ?? ''}`
                    : 'Библиотека';
        return {
            contextText: text || '',
            sourceName: text ? label : `${label} (ничего не найдено)`,
            mode: scope === 'local' ? 'document' : scope === 'folder' ? 'folder' : 'library',
            usedQuery: true, sources: [],
        };
    }

    /** Inject a note/text file whole (no retrieval). Uses the live editor if open. */
    private async wholeFile(file: TFile, view: any): Promise<RouterResult> {
        let text = '';
        if (view instanceof MarkdownView) text = view.editor.getValue();
        else if (this.isTextFile(file)) text = await this.app.vault.read(file);
        return {
            contextText: text, sourceName: file.basename, mode: 'document',
            usedQuery: false, sources: [{ path: file.path }],
        };
    }

    private empty(reason?: string): RouterResult {
        return {
            contextText: '', sourceName: reason || 'General Knowledge',
            mode: 'none', usedQuery: false, sources: [],
        };
    }

    private isTextFile(file: TFile): boolean {
        const ext = new Set(['md','txt','canvas','json','csv','tsv','xml','yaml','yml','html','css','js','ts']);
        return ext.has(file.extension.toLowerCase());
    }
}

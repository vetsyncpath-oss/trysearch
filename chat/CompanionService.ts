// ============================================================================
//  CompanionService.ts   —   Phase 4
//
//  The ambient "companion": surfaces a fact about the active note (e.g. when
//  the chat opens). EVERYTHING here is driven by CompanionSettings — nothing is
//  hardcoded. By default it is OFF; when enabled it defaults to the zero-token
//  'structural' mode (real cross-references / backlinks / tags, no LLM). An
//  optional 'llm' mode spends ONE small call to phrase the fact, gated by a
//  shared budget (cooldown / per-day cap / quiet hours / in-flight lock) that
//  Phase 5's background orchestrator will reuse.
//
//  Token discipline:
//    • 'structural' → 0 tokens (templated from metadata + Mentions index).
//    • cache per note+day → reopening the same note is free.
//    • the greeting is rendered as a UI-only message; it is NOT pushed into the
//      API history, so it costs nothing on subsequent turns.
//    • 'llm' mode routes through plugin.companionModel() → its own override, then
//      the global utility model, then the main chat provider.
// ============================================================================

import { App, TFile, Notice } from 'obsidian';
import { buildSystemPrompt } from './GroundingPrompt';
import { CompanionSettings, DEFAULT_COMPANION_SETTINGS, migrateCompanionSettings } from '../types';
import type NoteAIAssistantPlugin from '../main';
import type { Retriever } from '../library/LibraryRetrieverInterfaces';

// Re-exported for callers that import these from the service.
export { CompanionSettings, DEFAULT_COMPANION_SETTINGS };

export interface CompanionResult {
    text: string;
    channel: CompanionSettings['channel'];
    /** structural facts used — handy for logging / a "why" tooltip. */
    facts: string[];
}

export class CompanionService {
    private lastFireAt = 0;
    private firesToday = 0;
    private dayKey = '';
    private inFlight = false;
    /**
     * [SPRINT-3] LRU-bounded cache for companion facts per (note, day).
     * Was unbounded — risked memory growth on long sessions with many notes.
     * Max 100 entries; oldest evicted on insert when at capacity.
     */
    private cache = new Map<string, { day: string; text: string; facts: string[] }>();
    private static readonly CACHE_MAX = 100;

    /** [Phase 5] Delivery sink — registered by the ChatView when it's open. The
     *  orchestrator/companion call deliver(); if no sink is registered (chat
     *  closed) the chat channel is dropped and notice/statusbar fall back headless. */
    private sink: ((text: string, channel: CompanionSettings['channel'], opts?: { file?: TFile | null; handoffToChat?: boolean }) => void) | null = null;

    constructor(
        private app: App,
        private plugin: NoteAIAssistantPlugin,
    ) {}

    /** Public so the orchestrator can read the live config. */
    public get cfg(): CompanionSettings {
        return migrateCompanionSettings((this.plugin.settings as any).companion ?? DEFAULT_COMPANION_SETTINGS);
    }

    // ── delivery sink ────────────────────────────────────────────────────────
    public registerSink(fn: NonNullable<CompanionService['sink']>): void { this.sink = fn; }
    public unregisterSink(fn: NonNullable<CompanionService['sink']>): void { if (this.sink === fn) this.sink = null; }

    /** Route a produced message to the configured channel via the sink (preferred)
     *  or a headless fallback (notice/statusbar) when no sink is registered. */
    public deliver(text: string, channel: CompanionSettings['channel'], opts?: { file?: TFile | null; handoffToChat?: boolean }): void {
        if (!text || !text.trim()) return;
        if (this.sink) { this.sink(text, channel, opts); return; }
        // Headless fallback (chat channel needs the view, so it's dropped here).
        if (channel === 'notice') new Notice(text, 6000);
        // statusbar/chat without a sink: nothing to do.
    }

    // =========================================================================
    //  ENTRY: called from ChatView.onOpen
    // =========================================================================
    async onChatOpen(file: TFile | null): Promise<CompanionResult | null> {
        const cfg = this.cfg;
        if (!cfg.enabled || !cfg.onChatOpen || !file) return null;
        return this.produceFor(file);
    }

    /** Shared producer (also reusable by the Phase-5 orchestrator).
     *  [BUDGET-PER-TRIGGER] opts.skipBudgetCheck: when true, skips internal canFire/recordFire.
     *  Orchestrator calls with skipBudgetCheck=true because it has its own per-trigger budget gate. */
    async produceFor(file: TFile, opts?: { bypassCache?: boolean; skipBudgetCheck?: boolean }): Promise<CompanionResult | null> {
        const cfg = this.cfg;
        const today = new Date().toDateString();
        const key = file.path;

        // cache: same note, same day → free. Interval triggers bypass it so the
        // same fact isn't repeated all day.
        if (!opts?.bypassCache) {
            const cached = this.cache.get(key);
            if (cached && cached.day === today) {
                // [SPRINT-3] LRU touch: delete + re-insert to mark as most-recent.
                this.cache.delete(key);
                this.cache.set(key, cached);
                return { text: cached.text, channel: cfg.channel, facts: cached.facts };
            }
        }

        // budget gate (only for work that might cost tokens / be noisy).
        // [BUDGET-PER-TRIGGER] skipBudgetCheck: Orchestrator already checked per-trigger budget.
        // Legacy callers (onChatOpen) don't pass this flag → use internal budget.
        if (!opts?.skipBudgetCheck) {
            if (!this.canFire(cfg)) return null;
        }

        // [H-15 FIX] inFlight ставится СРАЗУ после canFire, ДО любого await.
        // Раньше флаг устанавливался только внутри phraseWithLlm, поэтому
        // для cfg.mode === 'structural' (default) — т.е. без LLM — параллельные
        // вызовы produceFor обходили budget-gate: canFire() видел inFlight=false
        // и пропускал второй concurrent call, что приводило к double-fire
        // против maxPerDay / cooldown. Теперь любая ветка держит лок.
        this.inFlight = true;
        try {
            const facts = this.gatherStructuralFacts(file);

            // [Mentions] Живой факт-упоминание из ретривера — реальный кросс-референс
            // вместо голого счётчика. 0 токенов; случайный hit даёт разнообразие между
            // интервальными срабатываниями (bypassCache). Деградирует, если Mentions нет.
            const mentionFact = await this.gatherMentionFact(file);
            if (mentionFact) facts.unshift(mentionFact);

            // [Library] Факт из консолидированной главы литературы — самый плотный
            // источник, поэтому ставим первым (unshift после mention → library впереди).
            const libFact = await this.gatherLibraryFact(file);
            if (libFact) facts.unshift(libFact);

            if (facts.length === 0) return null; // nothing interesting → stay silent

            let text: string;
            if (cfg.mode === 'llm') {
                text = await this.phraseWithLlm(file, facts);     // 1 small call
            } else {
                text = this.templateFact(file, facts);            // 0 tokens
            }
            if (!text) return null;

            // [BUDGET-PER-TRIGGER] skipBudgetCheck: don't record fire — Orchestrator handles it.
            if (!opts?.skipBudgetCheck) {
                this.recordFire(today);
            }
            // [SPRINT-3] LRU eviction: if at capacity, evict oldest entry.
            if (this.cache.size >= CompanionService.CACHE_MAX) {
                const oldestKey = this.cache.keys().next().value;
                if (oldestKey !== undefined) this.cache.delete(oldestKey);
            }
            this.cache.set(key, { day: today, text, facts });
            return { text, channel: cfg.channel, facts };
        } finally {
            this.inFlight = false;  // [H-15 FIX] release in ALL branches (incl. structural)
        }
    }

    // =========================================================================
    //  BUDGET GATE (shared with Phase 5)
    // =========================================================================
    public canFire(cfg: CompanionSettings): boolean {
        const today = new Date().toDateString();
        if (this.dayKey !== today) { this.dayKey = today; this.firesToday = 0; }
        if (this.inFlight) return false;
        if (this.firesToday >= cfg.maxPerDay) return false;
        if (Date.now() - this.lastFireAt < cfg.cooldownMinutes * 60_000) return false;
        if (this.inQuietHours(cfg.quietHours)) return false;
        return true;
    }
    public recordFire(today: string) {
        if (this.dayKey !== today) { this.dayKey = today; this.firesToday = 0; }
        this.lastFireAt = Date.now();
        this.firesToday++;
    }
    private inQuietHours(q: [number, number] | null): boolean {
        if (!q) return false;
        const h = new Date().getHours();
        const [start, end] = q;
        return start <= end ? (h >= start && h < end) : (h >= start || h < end); // wraps midnight
    }

    // =========================================================================
    //  STRUCTURAL FACTS — deterministic, zero-token
    // =========================================================================
    private gatherStructuralFacts(file: TFile): string[] {
        const facts: string[] = [];

        // 1. Cross-mentions via the Mentions plugin index (headless, instant).
        const mentions = this.queryMentions(file);
        if (mentions > 0) facts.push(`упоминается ещё в ${mentions} ${plural(mentions, 'заметке', 'заметках', 'заметках')}`);

        // 2. Backlinks via the public metadata cache.
        const backlinks = this.countBacklinks(file);
        if (backlinks > 0) facts.push(`${backlinks} ${plural(backlinks, 'обратная ссылка', 'обратные ссылки', 'обратных ссылок')}`);

        // 3. Tags / primary topic from frontmatter.
        const cache = this.app.metadataCache.getFileCache(file);
        const tags = (cache?.tags || []).map(t => t.tag).slice(0, 2);
        const fmTags = ([] as string[]).concat((cache?.frontmatter as any)?.tags || []).slice(0, 2);
        const topic = [...new Set([...tags, ...fmTags])];
        if (topic.length) facts.push(`тема: ${topic.join(', ')}`);

        // 4. Age — "added N months ago".
        const months = Math.round((Date.now() - file.stat.ctime) / (1000 * 60 * 60 * 24 * 30));
        if (months >= 2) facts.push(`добавлена ${months} мес. назад`);

        return facts;
    }

    /**
     * Resolve the Mentions plugin by capability (duck-typing), not by a
     * hardcoded id — so it keeps working regardless of the plugin's folder id.
     * Prefers the stable headless API (getMentionCountsFor / getMentionContextFor),
     * falls back to the raw index.query of older builds.
     */
    private mentionsApi(): any | null {
        try {
            const plugins = (this.app as any).plugins?.plugins;
            if (!plugins) return null;
            for (const id of Object.keys(plugins)) {
                const p = plugins[id];
                if (p && (
                    typeof p.getMentionContextFor === 'function' ||
                    typeof p.getMentionCountsFor === 'function' ||
                    (p.index && typeof p.index.query === 'function')
                )) return p;
            }
        } catch { /* ignore */ }
        return null;
    }

    private queryMentions(file: TFile): number {
        const api = this.mentionsApi();
        if (!api) return 0;
        try {
            const counts = typeof api.getMentionCountsFor === 'function'
                ? api.getMentionCountsFor(file)
                : api.index?.query?.(file);
            return counts?.size ?? (Array.isArray(counts) ? counts.length : 0);
        } catch { return 0; }
    }

    private countBacklinks(file: TFile): number {
        try {
            const resolved = (this.app.metadataCache as any).resolvedLinks as Record<string, Record<string, number>>;
            let n = 0;
            for (const src in resolved) {
                if (src !== file.path && resolved[src]?.[file.path]) n++;
            }
            return n;
        } catch { return 0; }
    }

    /**
     * [Mentions] Один живой факт-упоминание через общий MentionsRetriever.
     * Случайный hit → разнообразие. Возвращает null, если плагина/упоминаний нет.
     */
    private async gatherMentionFact(file: TFile): Promise<string | null> {
        try {
            const mr = (this.plugin as any).mentionsRetriever;
            if (!mr?.available?.()) return null;
            const bundle = await mr.gather(file, { hybrid: false, maxHits: 6 });
            if (!bundle || !bundle.hits?.length) return null;
            const h = bundle.hits[Math.floor(Math.random() * bundle.hits.length)];
            const where = (h.path.split('/').pop() || h.path).replace(/\.md$/i, '');
            const line = String(h.snippet || '').trim().slice(0, 160);
            return line ? `в «${where}» упоминается: «${line}»` : null;
        } catch { return null; }
    }

    /**
     * [Library] Факт из консолидированной главы литературы через LibraryRetriever
     * (Library Search + PDF-резолв). Самый плотный источник для нозологии.
     */
    private async gatherLibraryFact(file: TFile): Promise<string | null> {
        try {
            // [MOBILE-FIX #3] lr.gather() запускает полный library search
            // (searchLibrary + TranslationIndex + ensurePdfToOutlineIndexBuilt).
            // На мобильном это вызывает OOM → crash. Пропускаем.
            if ((this.plugin as any).isMobile) return null;
            const lr: Retriever = this.plugin.libraryRetriever;  // [Э3.3 / 3.x] сегрегация + R-3
            if (!lr?.available?.()) return null;
            // [H-1 FIX / ВОЛНА 5] gather(TFile) больше не поддерживается (явная
            // ошибка, контракт сужен): передаём basename — конвейер работает
            // как для строки (раньше: TFile → молча пустой бандл всегда).
            const bundle = await lr.gather(file.basename, { maxHits: 3 });
            if (!bundle || !bundle.hits?.length) return null;
            // [Stage 4 / P2-3.1 / Q15] Логика случайного hit'а сохранена
            // (Q15: разнообразие важнее top-match). Только текст фиксы —
            // «из литературы» → «из найденного отрывка» (Q1 terminology).
            const h = bundle.hits[Math.floor(Math.random() * bundle.hits.length)];
            const where = h.source === 'pdf' && h.pdfName
                ? `${h.pdfName} стр. ${h.pdfPage}`
                : (h.heading || 'литература');
            const line = String(h.text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
            return line ? `из найденного отрывка (${where}): «${line}»` : null;
        } catch { return null; }
    }

    // =========================================================================
    //  RENDERERS
    // =========================================================================
    private templateFact(file: TFile, facts: string[]): string {
        return `💡 «${file.basename}» — ${facts.join('; ')}.`;
    }

    /** Optional 1-call phrasing in companion grounding mode. Falls back to template.
     *
     *  [H-15 FIX] inFlight теперь управляется в produceFor (общий для всех веток,
     *  включая structural). Раньше флаг дублировался здесь — убираем, оставляем
     *  только try/catch для fallback на templateFact при ошибке LLM. */
    private async phraseWithLlm(file: TFile, facts: string[]): Promise<string> {
        try {
            const aiEngine: any = (this.plugin.ragManager as any)?.aiEngine
                ?? (this.plugin as any).aiEngine;
            if (!aiEngine?.processText) return this.templateFact(file, facts);

            // Enrich with REAL cross-reference lines from the Mentions plugin
            // (headless — no panel needed). Grounds the fact in actual library text.
            let mentionLines = '';
            const api = this.mentionsApi();
            if (api && typeof api.getMentionContextFor === 'function') {
                try {
                    const snips = await api.getMentionContextFor(file, 3, 1);
                    if (snips?.length) {
                        mentionLines = '\nУпоминания в других заметках:\n' +
                            snips.map((s: any) =>
                                `- ${s.path}: «${String(s.line || '').trim().slice(0, 160)}»`
                            ).join('\n');
                    }
                } catch { /* ignore */ }
            }

            const cfg = this.cfg;
            const system = (cfg.systemPrompt && cfg.systemPrompt.trim())
                ? `${cfg.systemPrompt.trim()}\n\nЗаметка: «${file.basename}»\nФакты: ${facts.join('; ')}.${mentionLines}`
                : buildSystemPrompt({
                    persona: (this.plugin.settings as any).companionPersona,
                    mode: 'companion',
                    contextText: `Заметка: «${file.basename}»\nФакты: ${facts.join('; ')}.${mentionLines}`,
                    sourceName: file.basename,
                });
            const user = (cfg.userInstruction && cfg.userInstruction.trim())
                ? cfg.userInstruction.trim()
                : 'Сформулируй один короткий живой факт/«а знаешь ли ты» про эту заметку, опираясь только на факты выше. Одно предложение.';
            // [F4 FIX] Runtime fallback: 0.3 (factual) instead of 0.8 (creative).
            const temperature = typeof cfg.temperature === 'number' ? cfg.temperature : 0.3;

            // [Light-model routing] companion override → utility model → main chat.
            // reasoningEnabled:false keeps the model to a single phrased sentence
            // instead of emitting a chain-of-thought for a one-line ambient fact.
            const { provider, model } = this.plugin.companionModel();
            const out = await aiEngine.processText(
                system,
                user,
                undefined,      // no image
                model,          // resolved companion model (undefined → main chat default)
                provider,       // resolved companion provider
                { temperature, reasoningEnabled: false }
            );
            return (typeof out === 'string' && out.trim()) ? out.trim() : this.templateFact(file, facts);
        } catch {
            return this.templateFact(file, facts);
        }
        // [H-15 FIX] finally-block removed — inFlight теперь снимается в produceFor.
    }
}

function plural(n: number, one: string, few: string, many: string): string {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
    return many;
}

// ============================================================================
//  Orchestrator.ts   —   Phase 5 + [BUDGET-PER-TRIGGER] + [FOLDER-WATCH]
//
//  Chat-gated trigger engine for the companion. Fires configured triggers
//  (chat-open / note-open / interval / folder-watch) and routes the result
//  through per-trigger budget gate + delivery sink.
//
//  HARD INVARIANT (by design, for safety):
//    The orchestrator is DORMANT until the chat view has become active at least
//    once this session ("engaged"), and only runs while ≥1 chat leaf exists.
//    Background agent activity therefore never happens without an open chat and
//    a present user. Agent triggers are READ-ONLY unless the trigger explicitly
//    opts into writes.
//
//  [BUDGET-PER-TRIGGER] Each trigger can have its own cooldown / maxPerDay /
//    quietHours. Falls back to CompanionSettings defaults if not set on trigger.
//    Message triggers bypass budget by default (respectBudget=false overrides).
//
//  [FOLDER-WATCH] New trigger kind: fires when a file is created in a watched
//    folder. Uses vault.on('create') event. folderFilter + folderFileTypes.
//
//  [P0-FIXES] Throttling for noteOpen, seenChats cleanup in stop(),
//    inQuietHours extracted as shared method, dead code removed.
// ============================================================================

import { App, TFile } from 'obsidian';
import { VIEW_TYPE_CHAT, ChatView } from './ChatView';
import type { CompanionService } from './CompanionService';
import type { OrchestratorTrigger, CompanionSettings } from '../types';
import type NoteAIAssistantPlugin from '../main';

/** Per-trigger budget state for [BUDGET-PER-TRIGGER] tracking. */
interface TriggerBudgetState {
    firesToday: number;
    lastFireAt: number;
    dayKey: string;
}

export class Orchestrator {
    /** Latched true the first time a ChatView becomes active this session. */
    private engaged = false;
    /** Last active ChatView — the "primary chat" for delivery/busy checks. */
    private primaryChat: ChatView | null = null;
    /** [CHAT-OPEN-FIX] ChatView instances that have already fired chatOpen triggers. */
    private seenChats = new Set<ChatView>();

    private running = false;
    private inFlight = false;
    private intervalTimers = new Set<number>();
    private deferTimers = new Set<number>();
    /** file-open events before this timestamp are ignored (programmatic opens). */
    private suppressNoteOpenUntil = 0;

    /** [BUDGET-PER-TRIGGER] Per-trigger budget state. Key = trigger unique id. */
    private triggerBudget = new Map<string, TriggerBudgetState>();

    /** [P0-FIX] Throttle for noteOpen message triggers — prevents spam on rapid note switching. */
    private lastNoteOpenFire = 0;
    private static readonly NOTE_OPEN_THROTTLE_MS = 5000; // 5 sec

    constructor(
        private app: App,
        private plugin: NoteAIAssistantPlugin,
        private companion: CompanionService,
    ) {}

    // ── lifecycle ────────────────────────────────────────────────────────────

    start(): void {
        // Engage when the user makes a chat view active; track the primary chat.
        this.plugin.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
            const view = leaf?.view;
            if (view instanceof ChatView) {
                this.engaged = true;
                this.primaryChat = view;
                this.refreshRunning();
                // [CHAT-OPEN-FIX] chatOpen triggers fire ONLY on FIRST open of each ChatView.
                if (!this.seenChats.has(view)) {
                    this.seenChats.add(view);
                    for (const t of this.triggersOf('chatOpen')) {
                        void this.fire(t, this.app.workspace.getActiveFile());
                    }
                }
            }
        }));

        // When layout changes (e.g. chat closed), pause if no chat leaf remains.
        this.plugin.registerEvent(this.app.workspace.on('layout-change', () => {
            if (!this.hasChatLeaf()) { this.primaryChat = null; }
            this.refreshRunning();
        }));

        // Note-open trigger — gated on engagement + chat presence + suppress window.
        this.plugin.registerEvent(this.app.workspace.on('file-open', (file) => {
            if (Date.now() < this.suppressNoteOpenUntil) return;
            if (!this.isActive()) return;
            if (!file || file.extension?.toLowerCase() !== 'md') return;

            // [P0-FIX] Throttle noteOpen message triggers — 5 sec window.
            // Prevents spam when user rapidly switches between notes.
            const noteOpenTriggers = this.triggersOf('noteOpen');
            const hasMessageTriggers = noteOpenTriggers.some(t => t.action === 'message');
            if (hasMessageTriggers && Date.now() - this.lastNoteOpenFire < Orchestrator.NOTE_OPEN_THROTTLE_MS) {
                // Skip ALL noteOpen triggers this time (not just message ones) —
                // prevents interleaving of throttled message + unthrottled fact.
                return;
            }
            this.lastNoteOpenFire = Date.now();

            for (const t of noteOpenTriggers) {
                if (t.noteFilter && !file.path.startsWith(t.noteFilter)) continue;
                void this.fire(t, file);
            }
        }));

        // [FOLDER-WATCH] Fire when a file is created in a watched folder.
        this.plugin.registerEvent(this.app.vault.on('create', (file) => {
            if (!this.isActive()) return;
            if (!file || !('extension' in file)) return;
            const filePath = (file as any).path as string;
            if (!filePath) return;
            for (const t of this.triggersOf('folderWatch')) {
                if (!t.folderFilter) continue;
                if (!filePath.startsWith(t.folderFilter)) continue;
                // Check file types (default: md only)
                const ext = (file as any).extension?.toLowerCase() ?? '';
                const types = t.folderFileTypes ?? ['md'];
                if (!types.includes(ext)) continue;
                void this.fire(t, file as unknown as TFile);
            }
        }));

        // If the chat already happens to be the active leaf at startup, engage.
        const active = this.app.workspace.getActiveViewOfType(ChatView as any);
        if (active) {
            this.engaged = true;
            this.primaryChat = active as unknown as ChatView;
            this.refreshRunning();
            if (!this.seenChats.has(this.primaryChat)) {
                this.seenChats.add(this.primaryChat);
                for (const t of this.triggersOf('chatOpen')) {
                    void this.fire(t, this.app.workspace.getActiveFile());
                }
            }
        }
    }

    stop(): void {
        this.intervalTimers.forEach(id => clearTimeout(id));
        this.intervalTimers.clear();
        this.deferTimers.forEach(id => clearTimeout(id));
        this.deferTimers.clear();
        // [P0-FIX] Clear seenChats — prevents memory leak on dev-reload.
        // Old ChatView instances would stay in Set forever without this.
        this.seenChats.clear();
        // [BUDGET-PER-TRIGGER] Clear budget state.
        this.triggerBudget.clear();
        this.running = false;
    }

    /** Called by ChatView.onClose so we drop the primary + pause when the last chat closes. */
    onChatViewClosed(view: ChatView): void {
        if (this.primaryChat === view) this.primaryChat = null;
        this.seenChats.delete(view);
        if (!this.hasChatLeaf()) this.pause();
    }

    /** Re-read settings and re-arm interval timers (call after settings change). */
    reconfigure(): void {
        this.pause();
        // [BUDGET-PER-TRIGGER] Don't clear triggerBudget — preserves daily count across reconfigure.
        this.refreshRunning();
    }

    /** Programmatic openers call this to avoid the note-open self-feedback loop. */
    suppressNoteOpen(ms = 1500): void {
        this.suppressNoteOpenUntil = Math.max(this.suppressNoteOpenUntil, Date.now() + ms);
    }

    // ── run/pause based on the activation gate ───────────────────────────────

    private refreshRunning(): void {
        if (this.isActive()) this.resume();
        else this.pause();
    }

    private resume(): void {
        if (this.running || !this.isActive()) return;
        const cfg = this.companion.cfg;
        if (!cfg.enabled) return;
        this.running = true;
        for (const t of this.triggersOf('interval')) {
            if ((t.intervalMinutes ?? 0) > 0) this.armInterval(t);
        }
    }

    private pause(): void {
        this.running = false;
        this.intervalTimers.forEach(id => clearTimeout(id));
        this.intervalTimers.clear();
    }

    private armInterval(t: OrchestratorTrigger): void {
        const base = (t.intervalMinutes ?? 0) * 60_000;
        if (base <= 0) return;
        const jitter = (t.jitterMinutes ?? 0) * 60_000;
        const delay = Math.max(60_000, base + (Math.random() * 2 - 1) * jitter);
        const id = window.setTimeout(async () => {
            this.intervalTimers.delete(id);
            if (this.isActive()) await this.fire(t, this.app.workspace.getActiveFile());
            if (this.running && t.enabled) this.armInterval(t);
        }, delay);
        this.intervalTimers.add(id);
    }

    // ── the runner ───────────────────────────────────────────────────────────

    async fire(t: OrchestratorTrigger, file: TFile | null, attempt = 0): Promise<void> {
        if (!t.enabled || !this.isActive()) return;

        const cfg = this.companion.cfg;
        if (!cfg.enabled) return;

        // [BUDGET-PER-TRIGGER] Check per-trigger budget.
        // Message triggers with respectBudget=false bypass budget.
        if (!this.canFireForTrigger(t, cfg)) return;

        // Don't talk over the user's own in-flight turn — defer briefly (on-idle).
        if (this.primaryChat?.isBusy?.()) {
            if (attempt >= 3) return;
            const id = window.setTimeout(() => { this.deferTimers.delete(id); void this.fire(t, file, attempt + 1); }, 8000);
            this.deferTimers.add(id);
            return;
        }

        // [BUDGET-PER-TRIGGER] For message triggers WITHOUT respectBudget —
        // skip inFlight lock (they're instant, no LLM). For everything else —
        // use inFlight to prevent concurrent LLM calls.
        const isFreeMessage = t.action === 'message' && !t.respectBudget;

        if (!isFreeMessage && this.inFlight) return;

        if (!isFreeMessage) this.inFlight = true;
        try {
            const text = t.action === 'message'
                ? this.fillMessagePlaceholders(t.message ?? '', file)
                : await this.runAction(t, file);

            if (text && text.trim()) {
                this.companion.deliver(text.trim(), t.channel ?? cfg.channel, {
                    file, handoffToChat: !!t.handoffToChat,
                });
                this.recordFireForTrigger(t);
            }
        } catch (e) {
            console.error('[Orchestrator] fire failed:', e);
        } finally {
            if (!isFreeMessage) this.inFlight = false;
        }
    }

    /** [BUDGET-PER-TRIGGER] Check if trigger can fire based on per-trigger budget.
     *  Falls back to CompanionSettings defaults (global) if trigger doesn't override.
     *  Message triggers with respectBudget=false always pass. */
    private canFireForTrigger(t: OrchestratorTrigger, cfg: CompanionSettings): boolean {
        // Message triggers without respectBudget — always allowed (free, zero-token).
        if (t.action === 'message' && !t.respectBudget) return true;

        // Get effective budget: per-trigger override or global fallback.
        const cooldown = t.cooldownMinutes ?? cfg.cooldownMinutes;
        const maxPerDay = t.maxPerDay ?? cfg.maxPerDay;
        const quietHours = t.quietHours !== undefined ? t.quietHours : cfg.quietHours;

        // Check quiet hours.
        if (quietHours && this.inQuietHours(quietHours)) return false;

        // Check per-trigger budget state.
        const key = this.triggerKey(t);
        const today = new Date().toDateString();
        const state = this.triggerBudget.get(key);
        if (state) {
            if (state.dayKey !== today) { state.dayKey = today; state.firesToday = 0; }
            if (state.firesToday >= maxPerDay) return false;
            if (Date.now() - state.lastFireAt < cooldown * 60_000) return false;
        }

        return true;
    }

    /** [BUDGET-PER-TRIGGER] Record a fire for per-trigger budget tracking.
     *  Message triggers with respectBudget=false are NOT recorded. */
    private recordFireForTrigger(t: OrchestratorTrigger): void {
        if (t.action === 'message' && !t.respectBudget) return;

        const key = this.triggerKey(t);
        const today = new Date().toDateString();
        const state = this.triggerBudget.get(key) ?? { firesToday: 0, lastFireAt: 0, dayKey: today };
        if (state.dayKey !== today) { state.dayKey = today; state.firesToday = 0; }
        state.lastFireAt = Date.now();
        state.firesToday++;
        this.triggerBudget.set(key, state);
    }

    /** [BUDGET-PER-TRIGGER] Unique key for per-trigger budget tracking.
     *  Uses promptId (for prompt/agent), message text (for message), or action+kind (for fact). */
    private triggerKey(t: OrchestratorTrigger): string {
        if (t.promptId) return t.promptId;
        if (t.message) return `msg:${t.message.slice(0, 50)}`;
        return `${t.kind}:${t.action}`;
    }

    /** [P0-FIX] Shared inQuietHours — extracted from CompanionService to avoid duplication. */
    private inQuietHours(q: [number, number] | null): boolean {
        if (!q) return false;
        const h = new Date().getHours();
        const [start, end] = q;
        return start <= end ? (h >= start && h < end) : (h >= start || h < end);
    }

    /** [MESSAGE-ACTION] Replace placeholders in message text. */
    private fillMessagePlaceholders(text: string, file: TFile | null): string {
        const now = new Date();
        const fileBasename = file?.basename ?? '(нет активной заметки)';
        return text
            .replace(/\{\{file\}\}/g, fileBasename)
            .replace(/\{\{date\}\}/g, now.toISOString().slice(0, 10))
            .replace(/\{\{time\}\}/g, now.toTimeString().slice(0, 5));
    }

    private async runAction(t: OrchestratorTrigger, file: TFile | null): Promise<string> {
        switch (t.action) {
            case 'fact': {
                if (!file) return '';
                // [BUDGET-PER-TRIGGER] skipBudgetCheck=true: Orchestrator already checked
                // per-trigger budget in canFireForTrigger(). produceFor should NOT call its
                // internal canFire/recordFire — that would double-gate and double-count.
                const r = await this.companion.produceFor(file, {
                    bypassCache: t.kind === 'interval',
                    skipBudgetCheck: true,
                });
                return r?.text ?? '';
            }
            case 'prompt': {
                const p = this.findPrompt(t.promptId);
                if (!p) return '';
                this.suppressNoteOpen();
                const input = file ? await this.app.vault.cachedRead(file) : '';
                return await this.plugin.runCustomPromptProgrammatically(p.name, input, file);
            }
            case 'agent': {
                const p = this.findPrompt(t.promptId);
                if (!p) return '';
                this.suppressNoteOpen(3000);
                const content = `${p.prompt}${file ? `\n\n[Активная заметка: ${file.path}]` : ''}`;
                return await this.plugin.agentManager.processUserRequest(
                    'agent',
                    [{ role: 'user', content }],
                    file,
                    '',
                    undefined,
                    { forceReadOnly: !t.allowWrite },
                );
            }
            // [P0-FIX] Removed dead 'message' case — fire() handles messages directly
            // via fillMessagePlaceholders, never calls runAction for message triggers.
            default:
                return '';
        }
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    private isActive(): boolean {
        return this.engaged && this.hasChatLeaf();
    }

    private hasChatLeaf(): boolean {
        return this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT).length > 0;
    }

    private triggersOf(kind: OrchestratorTrigger['kind']): OrchestratorTrigger[] {
        const cfg: CompanionSettings = this.companion.cfg;
        return (cfg.triggers ?? []).filter(t => t.enabled && t.kind === kind);
    }

    private findPrompt(id?: string) {
        if (!id) {
            return this.plugin.settings.customPrompts.find(p => (p as any).companionDefault);
        }
        return this.plugin.settings.customPrompts.find(p => p.id === id);
    }
}

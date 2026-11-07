// ============================================================================
//  ChatHeaderBuilder.ts
//
//  UI Builder для header'а ChatView. Извлечён из ChatView.buildHeader()
//  (Паттерн D — UI Builder).
//
//  Ответственность:
//    - DOM construction (header, info, actions, mobile controls, desktop actions)
//    - Event wiring (через callbacks — ChatView сохраняет контроль над state)
//    - Возвращает элементы, на которые ChatView должен держать ссылки
//
//  НЕ делает:
//    - State mutations (selectedAiAvatar, isHistoryEnabled, isAgentMode) —
//      это в callbacks, которые возвращает new state
//    - Persistence (plugin.saveSettings) — в callbacks
//    - Notice messages — builder показывает Notice на основе returned state
// ============================================================================

import { Notice, setIcon } from 'obsidian';
import { renderAssistantIcon, type AssistantIconSettings } from '../types/assistantIcon';

/**
 * Dependencies that ChatHeaderBuilder needs from ChatView.
 * All state mutations go through these callbacks — builder never touches
 * ChatView fields directly.
 */
export interface ChatHeaderDeps {
    // ── State readers ──────────────────────────────────────────────────────
    /** Current AI avatar emoji. */
    getAvatar: () => string;
    /** Whether history toggle is currently active. */
    isHistoryEnabled: () => boolean;
    /**
     * [v1.2 / Phase 4.3] Assistant name for sidetab header title.
     * Replaces hardcoded 'AI Assistant' at line 93.
     * Falls back to 'AI Assistant' if empty.
     */
    getAssistantName: () => string;
    /**
     * [ASSISTANT-ICON] Иконка рядом с именем в заголовке (эмодзи/PNG).
     * Опционально: без колбэка заголовок выглядит как раньше.
     */
    getAssistantIcon?: () => AssistantIconSettings | null | undefined;
    /**
     * [AVATARS] Нарисовать текущий аватар (эмодзи / лицо плагина / кастомная
     * иконка) в элемент. Опционально: без колбэка кнопка показывает getAvatar() как текст.
     */
    renderAvatarInto?: (el: HTMLElement) => void;

    // ── State mutations (return new state so builder can update DOM) ──────
    /**
     * Cycle to next avatar. Caller updates internal state + persistence.
     * Returns the new avatar emoji.
     */
    cycleAvatar: () => string;
    /**
     * Toggle history. Caller updates internal state.
     * Returns the new enabled state.
     */
    toggleHistory: () => boolean;
    /**
     * Toggle agent mode. Caller updates internal state.
     * Returns the new enabled state.
     */
    toggleAgent: () => boolean;
    /**
     * Toggle librarian (companion). Caller updates config + persistence.
     * Returns the new enabled state.
     */
    toggleLibrarian: () => Promise<boolean>;

    // ── Action callbacks ───────────────────────────────────────────────────
    onMobileModel: (btn: HTMLElement) => void;
    onMobileCommand: (e: Event) => void;
    onMobileContext: (e: Event) => void;
    onLibrarianMenu: (e: MouseEvent) => void;
    onExport: () => void;
    onClear: () => void;
}

/**
 * Elements that ChatView needs to keep references to after header is built.
 * ChatView stores these in its own fields (contextIndicator, companionBtn, etc.).
 */
export interface ChatHeaderElements {
    /** The context indicator div — ChatView updates this in updateContextIndicator(). */
    contextIndicator: HTMLElement;
    /** The companion (librarian) button — ChatView updates this in updateCompanionBtn(). */
    companionBtn: HTMLElement;
    /** The agent toggle button element — ChatView wraps it as { buttonEl: el }. */
    agentToggleBtn: HTMLElement;
    /** [ВОЛНА 14 / UI-ЧЕРДАК] Mobile-кнопка выбора модели — ChatView прячет её
     * тумблером «Выбор модели» (вместе с desktop-селектором). */
    mobileModelBtn: HTMLElement;
    /** [ВОЛНА 14 / UI-ЧЕРДАК] Mobile-кнопка команд — прячит тумблером «Команды». */
    mobileCommandBtn: HTMLElement;
    /** [ASSISTANT-ICON] Контейнер иконки в заголовке — ChatView перерисовывает
     * его в applyAtticVisibility() (live из настроек). */
    titleIconEl: HTMLElement;
    /** [ASSISTANT-ICON] Текстовая часть заголовка (имя ассистента). */
    titleTextEl: HTMLElement;
}

/**
 * Builder for the chat header.
 *
 * Usage:
 *   const elements = ChatHeaderBuilder.build(container, deps);
 *   this.contextIndicator = elements.contextIndicator;
 *   this.companionBtn = elements.companionBtn;
 *   this.agentToggleBtn = { buttonEl: elements.agentToggleBtn } as any;
 *   this.updateCompanionBtn();
 */
export class ChatHeaderBuilder {
    static build(container: HTMLElement, deps: ChatHeaderDeps): ChatHeaderElements {
        const header = container.createDiv({ cls: 'ai-chat-header' });

        // ── Info section (title + context indicator) ──────────────────────
        const info = header.createDiv({ cls: 'ai-chat-header-info' });
        // [v1.2 / Phase 4.3] Use assistantName from settings (via deps) instead
        // of hardcoded 'AI Assistant'. Falls back to 'AI Assistant' if empty.
        // [ASSISTANT-ICON] Заголовок = [иконка][имя]. Иконка — отдельный span
        // (пустой → скрыт CSS :empty), чтобы её можно было перерисовать live.
        const titleEl = info.createDiv({ cls: 'ai-chat-title' });
        const titleIconEl = titleEl.createSpan({ cls: 'nai-assistant-icon' });
        const titleTextEl = titleEl.createSpan({
            cls: 'ai-chat-title-text',
            text: deps.getAssistantName() || 'AI Assistant',
        });
        renderAssistantIcon(titleIconEl, deps.getAssistantIcon?.());
        const contextIndicator = info.createDiv({ cls: 'ai-chat-context-indicator' });

        const actions = header.createDiv({ cls: 'ai-chat-header-actions' });

        // ── Mobile controls — видны ТОЛЬКО на mobile/tablet (≤900px) ──────
        // На desktop display:none (см. CSS). Desktop layout не затронут.
        // [ВОЛНА 14 / UI-ЧЕРДАК] mobileModelBtn/mobileCommandBtn возвращаются
        // наружу — ChatView прячет их тумблерами «чердака» (applyAtticVisibility).
        const mobileControls = actions.createDiv({ cls: 'ai-mobile-controls' });

        const mobileModelBtn = ChatHeaderBuilder.buildMobileModelBtn(mobileControls, deps);
        const mobileCommandBtn = ChatHeaderBuilder.buildMobileCommandBtn(mobileControls, deps);
        ChatHeaderBuilder.buildMobileContextBtn(mobileControls, deps);
        const mobileAvatar = ChatHeaderBuilder.buildMobileAvatarBtn(mobileControls, deps);
        const mobileLibBtn = ChatHeaderBuilder.buildMobileLibrarianBtn(mobileControls, deps);
        const mobileHistBtn = ChatHeaderBuilder.buildMobileHistoryBtn(mobileControls, deps);
        ChatHeaderBuilder.buildMobileExportBtn(mobileControls, deps);
        ChatHeaderBuilder.buildMobileClearBtn(mobileControls, deps);

        // ── Desktop actions ───────────────────────────────────────────────
        // [v1.2 / Phase 11.2 / A10] Reordered: was export → clear → agent.
        // Now: clear (delete) → export → agent. User preference.
        ChatHeaderBuilder.buildDesktopClearBtn(actions, deps);
        ChatHeaderBuilder.buildDesktopExportBtn(actions, deps);
        const agentBtn = ChatHeaderBuilder.buildDesktopAgentBtn(actions, deps);

        // Suppress unused-var lint (mobileAvatar is used inside its builder)
        void mobileAvatar;
        void mobileHistBtn;

        return {
            contextIndicator,
            companionBtn: mobileLibBtn,
            agentToggleBtn: agentBtn,
            mobileModelBtn,
            mobileCommandBtn,
            titleIconEl,
            titleTextEl,
        };
    }

    // ── Mobile buttons ──────────────────────────────────────────────────────

    private static buildMobileModelBtn(parent: HTMLElement, deps: ChatHeaderDeps): HTMLElement {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Model' } });
        setIcon(btn, 'cpu');
        btn.onclick = (e) => {
            e.preventDefault();
            deps.onMobileModel(btn);
        };
        return btn;
    }

    private static buildMobileCommandBtn(parent: HTMLElement, deps: ChatHeaderDeps): HTMLElement {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Command' } });
        setIcon(btn, 'terminal-square');
        btn.onclick = (e) => {
            e.preventDefault();
            deps.onMobileCommand(e);
        };
        return btn;
    }

    private static buildMobileContextBtn(parent: HTMLElement, deps: ChatHeaderDeps): void {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Context' } });
        setIcon(btn, 'layers');
        btn.onclick = (e) => {
            e.preventDefault();
            deps.onMobileContext(e);
        };
    }

    private static buildMobileAvatarBtn(parent: HTMLElement, deps: ChatHeaderDeps): HTMLElement {
        const btn = parent.createEl('button', { cls: 'clickable-icon ai-mobile-avatar', attr: { 'aria-label': 'Avatar' } });
        btn.style.fontSize = '0.9em';
        // [AVATARS] Текущий аватар (в т.ч. картинка) рисует ChatView через колбэк.
        const paint = () => {
            if (deps.renderAvatarInto) deps.renderAvatarInto(btn);
            else btn.setText(deps.getAvatar() || '🐾');
        };
        paint();
        btn.onclick = () => {
            deps.cycleAvatar();
            paint();
        };
        return btn;
    }

    private static buildMobileLibrarianBtn(parent: HTMLElement, deps: ChatHeaderDeps): HTMLElement {
        // [ВОЛНА 14 / UI-ИМЯ] Имя ассистента из настроек вместо хардкода
        // «Библиотекарь» — единый источник (deps.getAssistantName).
        const assistantName = deps.getAssistantName() || 'AI Assistant';
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': `${assistantName}: поиск по библиотеке` } });
        setIcon(btn, 'book-open');
        btn.onclick = async () => {
            const enabled = await deps.toggleLibrarian();
            btn.toggleClass('is-active', enabled);
            // [v9 FIX] Notice уточнён — показывает что toggle управляет library search
            new Notice(enabled
                ? `${assistantName}: вкл (поиск по библиотеке)`
                : `${assistantName}: выкл (простой чат)`);
        };
        btn.oncontextmenu = (e) => { e.preventDefault(); deps.onLibrarianMenu(e); };
        return btn;
    }

    private static buildMobileHistoryBtn(parent: HTMLElement, deps: ChatHeaderDeps): HTMLElement {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'History' } });
        setIcon(btn, 'history');
        btn.onclick = () => {
            const enabled = deps.toggleHistory();
            btn.toggleClass('is-active', enabled);
            new Notice(enabled ? 'History Enabled' : 'History Disabled');
        };
        if (deps.isHistoryEnabled()) btn.addClass('is-active');
        return btn;
    }

    private static buildMobileExportBtn(parent: HTMLElement, deps: ChatHeaderDeps): void {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Export Chat' } });
        setIcon(btn, 'download');
        btn.onclick = () => deps.onExport();
    }

    private static buildMobileClearBtn(parent: HTMLElement, deps: ChatHeaderDeps): void {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'New Chat' } });
        setIcon(btn, 'trash-2');
        btn.onclick = () => deps.onClear();
    }

    // ── Desktop buttons ─────────────────────────────────────────────────────

    private static buildDesktopExportBtn(parent: HTMLElement, deps: ChatHeaderDeps): void {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Export Chat' } });
        setIcon(btn, 'download');
        btn.onclick = () => deps.onExport();
    }

    private static buildDesktopClearBtn(parent: HTMLElement, deps: ChatHeaderDeps): void {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'New Chat' } });
        setIcon(btn, 'trash-2');
        btn.onclick = () => deps.onClear();
    }

    private static buildDesktopAgentBtn(parent: HTMLElement, deps: ChatHeaderDeps): HTMLElement {
        const btn = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': 'Agent Mode' } });
        setIcon(btn, 'bot');
        btn.onclick = () => {
            const enabled = deps.toggleAgent();
            btn.toggleClass('is-active', enabled);
            new Notice(enabled ? 'Agent Mode: ON' : 'Agent Mode: OFF');
        };
        return btn;
    }
}

// ============================================================================
//  ChatControlsBuilder.ts
//
//  UI Builder для controls panel ChatView. Извлечён из ChatView.buildControlsPanel()
//  (Паттерн D — UI Builder).
//
//  Ответственность:
//    - DOM construction (2 rows: model selector + command dropdown, context +
//      avatar dropdowns + companion/history toggles)
//    - Event wiring через callbacks
//    - Возвращает все элементы, на которые ChatView должен держать ссылки
//
//  НЕ делает:
//    - State mutations (selectedCommand, selectedContext, selectedAiAvatar,
//      isHistoryEnabled) — в callbacks
//    - Persistence — в callbacks
// ============================================================================

import { ButtonComponent, Notice, setIcon } from 'obsidian';
// [Stage 4-avatars] Импортируем canonical avatar options из types/companion.
// Раньше был локальный hardcoded array, расходящийся с AI_AVATAR_OPTIONS.
import { getAvatarOptions } from '../types/avatars';

/**
 * Dependencies that ChatControlsBuilder needs from ChatView.
 */
export interface ChatControlsDeps {
    // ── State readers (for initial values) ─────────────────────────────────
    getSelectedCommand: () => string;
    getSelectedContext: () => string;
    getAvatar: () => string;
    isHistoryEnabled: () => boolean;
    /**
     * [ВОЛНА 14 / UI-ИМЯ] Отображаемое имя ассистента (Settings → Чат →
     * «Имя ассистента»). Подставляется в тултип/нотисы кнопки библиотекаря
     * вместо хардкода «Библиотекарь» — название чата у пользователя может
     * быть любым.
     */
    getAssistantName: () => string;

    // ── State mutations (return new state where applicable) ────────────────
    /** Set selected command. Caller updates internal state. */
    onCommandChange: (value: string) => void;
    /** Set selected context. Caller updates internal state. */
    onContextChange: (value: string) => void;
    /** Set avatar. Caller updates internal state + persistence. */
    onAvatarChange: (value: string) => void;
    /** Toggle librarian. Caller updates config + persistence. Returns new enabled. */
    toggleLibrarian: () => Promise<boolean>;
    /** Toggle history. Caller updates internal state. Returns new enabled. */
    toggleHistory: () => boolean;
    /**
     * [PHASE 2-А / Б1] Кнопка «RAG»: состояние вооружён (следующий запрос
     * пойдёт с ragManual=true). Читается при построении для подсветки.
     */
    isRagArmed: () => boolean;
    /**
     * [PHASE 2-А / Б1] Переключить вооружение ручного RAG. Возвращает новое
     * состояние (true = следующий запрос с RAG-стейджем).
     */
    toggleRag: () => boolean;

    // ── Action callbacks ───────────────────────────────────────────────────
    onModelSelectorClick: () => void;
    onCompanionMenu: (e: MouseEvent) => void;
    /** Called when history is toggled off — caller may need to update context. */
    onHistoryDisabled: () => void;

    // ── Population callback ────────────────────────────────────────────────
    /** Populate the command dropdown with options. */
    populateCommandDropdown: (select: HTMLSelectElement) => void;
}

/**
 * Elements that ChatView needs to keep references to after controls panel is built.
 */
export interface ChatControlsElements {
    controlsPanel: HTMLElement;
    /** Строка 1 (селектор модели + команды) — ChatView прячет её целиком,
     * когда оба элемента скрыты тумблерами «чердака» (пустой .controls-row
     * с margin-bottom занимал бы место). [ВОЛНА 14 / UI-ЧЕРДАК] */
    controlsRow1: HTMLElement;
    modelSelectorContainer: HTMLElement;
    modelSelectorTrigger: HTMLElement;
    modelSelectorLabel: HTMLElement;
    commandDropdown: HTMLSelectElement;
    contextDropdown: HTMLSelectElement;
    avatarDropdown: HTMLSelectElement;
    /** Companion (librarian) button element — ChatView updates in updateCompanionBtn(). */
    companionBtn: HTMLElement;
    /** History toggle button component — ChatView updates in syncToggleButtonStates(). */
    historyToggleBtn: { buttonEl: HTMLElement };
    /** Кнопка «RAG по базе» — ChatView управляет её видимостью (тумблер
     * «Чердак чата» → chatShowRagButton, дефолт OFF) в applyAtticVisibility(). */
    ragBtn: HTMLElement;
}

/**
 * Builder for the chat controls panel.
 *
 * Usage:
 *   const el = ChatControlsBuilder.build(container, deps);
 *   this.controlsPanel = el.controlsPanel;
 *   this.modelSelectorContainer = el.modelSelectorContainer;
 *   // ... etc.
 */
export class ChatControlsBuilder {
    static build(container: HTMLElement, deps: ChatControlsDeps): ChatControlsElements {
        const controlsPanel = container.createDiv({ cls: 'ai-chat-controls-panel' });

        // ── Row 1: Selectors ───────────────────────────────────────────────
        const row1 = controlsPanel.createDiv({ cls: 'controls-row' });

        // [ВОЛНА 14 / UI-ИМЯ] Имя ассистента из настроек — единый источник для
        // всех строк кнопки библиотекаря (тултип/нотисы). Хардкод «Библиотекарь»
        // убран: название чата может быть переименовано пользователем.
        const assistantName = deps.getAssistantName() || 'AI Assistant';

        // Searchable model selector — compact pill style
        const modelSelectorContainer = row1.createDiv({ cls: 'model-selector-container' });
        const modelSelectorTrigger = modelSelectorContainer.createDiv({ cls: 'model-selector-trigger' });
        const modelIcon = modelSelectorTrigger.createDiv({ cls: 'model-selector-icon' });
        setIcon(modelIcon, 'cpu');
        const modelSelectorLabel = modelSelectorTrigger.createDiv({ cls: 'model-selector-label', text: 'Default Model' });
        modelSelectorTrigger.createDiv({ cls: 'model-selector-chevron', text: '\u25BC' });
        modelSelectorTrigger.onclick = () => deps.onModelSelectorClick();

        const commandDropdown = row1.createEl('select', { cls: 'dropdown command-dropdown' });
        deps.populateCommandDropdown(commandDropdown);
        commandDropdown.onchange = () => {
            deps.onCommandChange(commandDropdown.value);
        };

        // ── Row 2: Context & Toggles ───────────────────────────────────────
        const row2 = controlsPanel.createDiv({ cls: 'controls-row' });

        const contextDropdown = row2.createEl('select', { cls: 'dropdown context-dropdown' });
        // [PHASE 2-Г / К1] Честные подписи: селектор управляет ТОЛЬКО ambient-контекстом
        // текущей заметки (выделение/вся заметка/ничего) — он НЕ управляет поиском
        // по библиотеке (это кнопка «Библиотекарь») и НЕ переключает в «режим библиотеки».
        // Прежние подписи («Context: Library / По библиотеке») обещали то, чего опция
        // не делает: 'library' фактически = «без заметки, но с поиском [[упоминаний]]».
        // Ценности (values) НЕ изменены — только текст.
        contextDropdown.createEl('option', { text: 'Заметка: выделение', value: 'selection' });
        contextDropdown.createEl('option', { text: 'Заметка: целиком', value: 'content' });
        contextDropdown.createEl('option', { text: 'Без заметки (+ [[упоминания]])', value: 'library' });
        contextDropdown.createEl('option', { text: 'Без заметки', value: 'none' });
        contextDropdown.value = deps.getSelectedContext();
        contextDropdown.setAttribute('title',
            'Источник контекста из текущей заметки.\n' +
            `Поиск по книгам управляется кнопкой «${assistantName}», не этим селектором.\n` +
            '«+[[упоминания]]»: дополнительно искать [[вики-ссылки]] по вопросу.');
        contextDropdown.onchange = () => {
            deps.onContextChange(contextDropdown.value);
        };

        // Avatar Selector
        const avatarDropdown = row2.createEl('select', { cls: 'dropdown avatar-dropdown' });
        // [Stage 4-avatars] Используем canonical AI_AVATAR_OPTIONS из types/companion.
        // Раньше был локальный hardcoded array (расходился с settings).
        // [AVATARS] Единый список: лицо плагина + эмодзи + «Кастомный» (types/avatars.ts).
        getAvatarOptions().forEach(opt => {
            avatarDropdown.createEl('option', { text: opt.label, value: opt.value });
        });
        avatarDropdown.value = deps.getAvatar();
        avatarDropdown.onchange = () => {
            deps.onAvatarChange(avatarDropdown.value);
        };

        // Toggles Container
        const toggles = row2.createDiv({ cls: 'controls-toggles' });

        // [QoL-2] Библиотекарь — ЛКМ: вкл/выкл library search. ПКМ: menu настроек companion.
        // [v9 FIX] ЛКМ теперь toggles librarianEnabled (master toggle для library search),
        // а НЕ companion.enabled (ambient facts). ПКМ открывает menu настроек companion.
        const companionBtnComp = new ButtonComponent(toggles)
            .setIcon('book-open')
            .setTooltip(`${assistantName} (ЛКМ: вкл/выкл поиск по библиотеке, ПКМ: настройки фоновых фактов)`)
            .onClick(async () => {
                const enabled = await deps.toggleLibrarian();
                new Notice(enabled
                    ? `${assistantName}: вкл (поиск по библиотеке активен)`
                    : `${assistantName}: выкл (простой чат без поиска по библиотеке)`);
            });
        companionBtnComp.buttonEl.oncontextmenu = (e) => {
            e.preventDefault();
            deps.onCompanionMenu(e);
        };

        const historyBtn = new ButtonComponent(toggles)
            .setIcon('history')
            .setTooltip('Toggle History')
            .onClick(() => {
                const enabled = deps.toggleHistory();
                historyBtn.buttonEl.toggleClass('is-active', enabled);
                if (!enabled) {
                    deps.onHistoryDisabled();
                    new Notice('History Disabled');
                } else {
                    new Notice('History Enabled');
                }
            });

        // [PHASE 2-А / Б1] Кнопка «RAG» — ручной запуск RAG-стейджа для
        // СЛЕДУЮЩЕГО запроса. Единственный явный «спрос» кроме текстовых
        // маркеров «в библиотеке». Подсветка is-active пока вооружено.
        const ragBtn = new ButtonComponent(toggles)
            .setIcon('globe')
            .setTooltip('RAG по всей базе — для СЛЕДУЮЩЕГО запроса (крайняя мера; повторный клик — снять)')
            .onClick(() => {
                const armed = deps.toggleRag();
                ragBtn.buttonEl.toggleClass('is-active', armed);
                new Notice(armed
                    ? 'RAG вооружён: следующий запрос будет дополнительно искать по всей базе (embeddings)'
                    : 'RAG снят');
            });
        ragBtn.buttonEl.toggleClass('is-active', deps.isRagArmed());

        return {
            controlsPanel,
            controlsRow1: row1,
            modelSelectorContainer,
            modelSelectorTrigger,
            modelSelectorLabel,
            commandDropdown,
            contextDropdown,
            avatarDropdown,
            companionBtn: companionBtnComp.buttonEl,
            historyToggleBtn: historyBtn,
            ragBtn: ragBtn.buttonEl,
        };
    }
}

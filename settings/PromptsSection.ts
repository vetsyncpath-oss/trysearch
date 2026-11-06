/**
 * PromptsSection.ts — v3 (merged)
 *
 * Contains: PromptsSection (includes Archive, Fusion, Templates, sidebar).
 * Merged from: sections/PromptsSection.ts
 */

import {
    Setting, Notice, ButtonComponent, TextComponent, TextAreaComponent,
    DropdownComponent, SliderComponent, ToggleComponent,
} from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type {
    CustomPrompt, PromptSetting, ChatProvider, RagWorkflow, OutputFormat,
    RagScope, RetrievalMode, RagCitationStyle, ArchivePrompt,
} from '../types';
import { DEFAULT_PROMPT_TEMPLATES } from '../types';
// [GRAMMAR TAB] Настройки грамматики живут на СВОЕЙ вкладке (GrammarTab);
// здесь остаётся только чип «Грамматика» в «Поведении» карточек промптов
// (built-in Fix Grammar — master-чип grammarSettings.enabled; кастомные —
// флаг isGrammar) и шаблоны P15/P16 в группе «Системные шаблоны · Грамматика»
// ([DIRECTIVE]: промпты грамматики редактируются ЗДЕСЬ, вкладка «Грамматика»
// держит только ссылки на эти карточки).
import { ensureGrammarPromptTemplates } from '../GrammarProtocol';
import { normalizeGrammarSettings } from '../types/grammar';
// [CHIP] Общий pill-компонент (паттерн RAG/Reasoning/Preview) — вынесен из
// приватного chip() для переиспользования вкладкой грамматики.
import { createChip } from './components/Chip';
import { PROVIDERS, getProviderLabels } from '../providers';
// [R2.2] Imports for domain modules rendering.
import { PROMPT_MODULES, DEFAULT_PROMPT_MODULE_CONFIG, normalizePromptModuleConfig } from '../enrich/promptModules';
import { MODULE_BODIES } from '../enrich/promptModuleBodies';
import { DomainModuleEditor, EnrichPresetEditor } from './SettingsBase';
import { normalizeEnrichPresetConfig } from '../enrich/EnrichPresets';
import type { PromptModuleConfig } from '../types/prompt';
import {
    Card, SidebarOutline, buildPromptsSidebarGroups, FusionEditor, DeepLink,
    type SidebarGroup, type SettingsLevel, normalizeLevel,
} from './SettingsBase';

/**
 * sections/PromptsSection.ts
 *
 * Prompts tab — the largest section. Mix A+B layout:
 *   - Sidebar outline (sticky, left) with 6 groups + per-item level badges
 *   - Content area showing cards for the active group
 *
 * Groups (sidebar):
 *   1. Built-in (3) — summarize, fix-grammar, paraphrase
 *   2. Custom — user prompts (editable + Quick Cook)
 *   3. Fusion (was Chains) — parallel result panes (empty state in Phase 2)
 *   4. Archive (5 default) — read-only presets, "Load to active" button
 *   5. Templates (13) — system prompt templates, grouped into 4 sub-groups
 *   6. Output — aiOutputFolder (now shown contextually in cards, but kept here)
 *
 * Quick Cook: renamed from "Complex Cook" in v1. Opens the QuickCookModal
 * for advanced command composition (recommended for agent tools).
 */


export class PromptsSection {
    private activeGroup: string = 'builtin';
    private activeItemId: string | null = 'builtin:summarize';
    private contentEl: HTMLElement | null = null;

    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: {
            activeTab: string;
            display: () => void;
            debouncedSave?: (delay?: number) => void;
            clearModelCache?: () => void;
            modelCache: { [key: string]: { id: string, name: string }[] };
            getChatModels: (provider?: ChatProvider) => Promise<{ id: string, name: string }[]>;
            openQuickCook?: (promptId: string, promptName: string, initialText?: string, onCompose?: (recipe: string) => Promise<void>) => void;
        },
    ) {}

    static readonly TAB = {
        id: 'prompts',
        label: 'Промпты',
        icon: '📝',
    };

    render(el: HTMLElement, opts?: { focusItem?: string | null }): void {
        // [DEEP-LINK] Focus a specific sidebar item (grammar tab's P15/P16
        // link rows land here): pick the group that owns the jump id.
        if (opts?.focusItem) {
            const target = opts.focusItem;
            const group = this.groupForJumpId(target);
            if (group) {
                this.activeGroup = group;
                this.activeItemId = null;
            }
        }

        // [V7 P0-7 / SET-Q5] Prompts tab: all cards visible regardless of
        // level. The sidebar controls navigation, not progressive disclosure.
        // Previously this called `setCurrentLevel('technical')` which mutated
        // a module-level fallback and raced across multiple Obsidian windows.
        // Each Card.builder chain below now passes `.currentLevel('technical')`
        // explicitly instead.

        // Mix A+B layout: sidebar + content
        const layout = el.createDiv({ cls: 'nai-prompts-layout' });

        const sidebarEl = layout.createDiv();
        this.contentEl = layout.createDiv({ cls: 'nai-sidebar-content' });

        this.renderSidebar(sidebarEl);
        this.renderContent(this.contentEl);
    }

    /** Group owning a sidebar jump id (deep-link focus). */
    private groupForJumpId(itemId: string): string | null {
        if (itemId.startsWith('template:grammar-')) return 'templates-grammar';
        if (itemId.startsWith('template:persona') || itemId.startsWith('template:rules-')) return 'templates-persona';
        if (itemId.startsWith('template:volatileTail') || itemId.startsWith('template:emptyTail')) return 'templates-tails';
        if (itemId.startsWith('template:continuation') || itemId.startsWith('template:summary')
            || itemId.startsWith('builtin:summary-structure')) return 'templates-library';
        if (itemId.startsWith('template:topics')) return 'templates-topics-enrich';
        if (itemId.startsWith('builtin:') || itemId.startsWith('custom:')) return 'my-prompts';
        return null;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Sidebar
    // ═══════════════════════════════════════════════════════════════════════

    private renderSidebar(el: HTMLElement): void {
        const groups = buildPromptsSidebarGroups(this.plugin, this.activeItemId);

        // [v1.3.1] Gate sidebar groups by settings level.
        // basic: my-prompts, fusion, archive (user-facing prompt creation)
        // technical: + domain-modules, enrich-presets, templates (system internals)
        const currentLevel = normalizeLevel((this.plugin.settings as any).settingsLevel);
        const basicGroupIds = new Set(['my-prompts', 'fusion', 'archive']);
        const filteredGroups = currentLevel === 'basic'
            ? groups.filter(g => basicGroupIds.has(g.id))
            : groups; // advanced/technical = all groups

        // Add Templates sub-groups (4 sub-groups under "templates")
        const templatesGroup = filteredGroups.find(g => g.id === 'templates');
        if (templatesGroup) {
            // Replace flat templates with 4 sub-groups
            const idx = filteredGroups.indexOf(templatesGroup);
            filteredGroups.splice(idx, 1, {
                id: 'templates-persona',
                label: 'Templates · Persona & Rules',
                items: [
                    { id: 'template:persona',           label: 'Персона',            level: 'advanced', active: this.activeItemId === 'template:persona' },
                    { id: 'template:rules-strict',      label: 'Rules (strict)',     level: 'advanced', active: this.activeItemId === 'template:rules-strict' },
                    { id: 'template:rules-librarian',   label: 'Rules (companion)',  level: 'advanced', active: this.activeItemId === 'template:rules-librarian' },
                ],
            }, {
                id: 'templates-tails',
                label: 'Templates · Tails',
                items: [
                    { id: 'template:tails', label: 'Tails (4)', level: 'advanced', active: this.activeItemId === 'template:tails' },
                ],
            }, {
                id: 'templates-library',
                label: 'Templates · Library',
                items: [
                    { id: 'template:continuation',  label: 'Continuation',  level: 'advanced', active: this.activeItemId === 'template:continuation' },
                    { id: 'template:summary',       label: 'Summary',       level: 'technical', active: this.activeItemId === 'template:summary' },
                ],
            }, {
                id: 'templates-topics-enrich',
                label: 'Templates · Topics',
                items: [
                    { id: 'template:topics', label: 'Topics (2)', level: 'advanced', active: this.activeItemId === 'template:topics' },
                    // [P1.5] 'template:enrich' удалён — enrichSystemPrompt/enrichUserPrompt
                    // deprecated, UI удалён. Enrich prompts теперь настраиваются через
                    // пресеты в Librarian tab → Card «Enrich presets» (см. LibrarianSection.ts).
                ],
            }, {
                id: 'templates-grammar',
                label: 'Templates · Грамматика',
                items: [
                    { id: 'template:grammar-proofreader', label: 'P15 · Корректор', level: 'advanced', active: this.activeItemId === 'template:grammar-proofreader' },
                    { id: 'template:grammar-variants', label: 'P16 · Ещё вариант', level: 'advanced', active: this.activeItemId === 'template:grammar-variants' },
                ],
            });
        }

        const sidebar = new SidebarOutline(el, {
            onNavigate: (itemId) => {
                this.activeItemId = itemId;
                // Determine which group this item belongs to
                for (const g of filteredGroups) {
                    if (g.items.some(i => i.id === itemId)) {
                        this.activeGroup = g.id;
                        break;
                    }
                }
                // Update sidebar highlight
                sidebar.setActiveItem(itemId);
                // Re-render content using stored reference
                this.renderContent(this.contentEl!);
                // [v1.3.1] Instant scroll (not smooth) — smooth scroll causes
                // nausea when rapidly switching between prompts. Highlight
                // duration reduced from 2s to 1s for snappier feel.
                const target = this.contentEl?.querySelector(`[data-jump-id="${itemId}"]`) as HTMLElement | null;
                if (target) {
                    // Use 'auto' (instant) instead of 'smooth' — no animation delay
                    target.scrollIntoView({ behavior: 'auto', block: 'start' });
                    target.addClass('nai-highlight');
                    setTimeout(() => target.removeClass('nai-highlight'), 1000);
                }
            },
            onGroupSelect: (groupId) => {
                this.activeGroup = groupId;
                this.activeItemId = null;
                // Clear sidebar highlight
                sidebar.setActiveItem(null);
                // Re-render content using stored reference
                this.renderContent(this.contentEl!);
                // [v1.3.1] Scroll content to top instantly on group switch
                if (this.contentEl) this.contentEl.scrollTop = 0;
            },
            groupAsFilter: true,
        });
        sidebar.setGroups(filteredGroups);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Content area
    // ═══════════════════════════════════════════════════════════════════════

    private renderContent(el: HTMLElement): void {
        if (!el) return;
        el.empty();

        switch (this.activeGroup) {
            case 'my-prompts':
                // [v1.3.1] Merged Built-in + Custom into one group.
                this.renderBuiltIn(el);
                this.renderCustom(el);
                break;
            case 'builtin':
            case 'custom':
                // [v1.3.1] Legacy cases — redirect to my-prompts.
                this.renderBuiltIn(el);
                this.renderCustom(el);
                break;
            case 'fusion':
                this.renderFusion(el);
                break;
            case 'archive':
                this.renderArchive(el);
                break;
            // [v1.3.1] REMOVED: chapter-actions case — merged into custom.
            case 'domain-modules':
                // [R2.2] Domain modules — moved from Librarian tab.
                this.renderDomainModules(el);
                break;
            case 'enrich-presets':
                // [R3.2] Enrich presets — moved from Librarian tab.
                this.renderEnrichPresets(el);
                break;
            case 'templates-persona':
            case 'templates-tails':
            case 'templates-library':
            case 'templates-topics-enrich':
            case 'templates-grammar':
                this.renderTemplates(el, this.activeGroup);
                break;
            default:
                this.renderBuiltIn(el);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Built-in prompts
    // ═══════════════════════════════════════════════════════════════════════

    private renderBuiltIn(el: HTMLElement): void {
        const s = this.plugin.settings;

        const items = [
            { id: 'builtin:summarize',   label: 'Summarize',   setting: s.summarizePrompt,   rows: 4 },
            { id: 'builtin:fix-grammar', label: 'Fix Grammar', setting: s.fixGrammarPrompt,  rows: 4 },
            { id: 'builtin:paraphrase',  label: 'Paraphrase',  setting: s.paraphrasePrompt,  rows: 3 },
        ];

        for (const it of items) {
            Card.builder(el)
                .title(it.label)
                .level('basic')
                .currentLevel('technical')
                .badge('BUILT-IN', 'basic')
                .jumpId(it.id, `[Built-in] ${it.label}`)
                .body(body => {
                    // [GRAMMAR RE-WIRE] Only the Fix Grammar card carries the
                    // «Грамматика» chip (ON by default) + the grammar subsection.
                    this.renderPromptBuilder(body, {
                        setting: it.setting,
                        rows: it.rows,
                        grammar: it.id === 'builtin:fix-grammar',
                    });
                })
                .build();
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Custom prompts
    // ═══════════════════════════════════════════════════════════════════════

    private renderCustom(el: HTMLElement): void {
        // Add button
        const addRow = el.createDiv({ cls: 'nai-flex nai-justify-between nai-items-center', attr: { style: 'margin-bottom: 12px;' } });
        addRow.createEl('h3', { text: 'Кастомные команды', cls: 'nai-text-sm', attr: { style: 'font-weight: 700; margin: 0;' } });
        new ButtonComponent(addRow)
            .setButtonText('+ Добавить команду')
            .setCta()
            .onClick(async () => {
                const newPrompt: CustomPrompt = {
                    id: `custom-${Date.now()}`,
                    name: 'New Command',
                    prompt: '',
                    outputDestination: 'under',
                    outputFormat: 'markdown',
                    ragWorkflow: 'standard',
                    useEmbeddings: false,
                    ragCitationStyle: 'header',
                    ragRetrievalMode: 'chunks',
                    temperature: 0.5,
                    reasoningEnabled: true,
                    customBatchSize: 0,
                    openInModal: false,
                    runnableBy: ['manual'],
                };
                this.plugin.settings.customPrompts.unshift(newPrompt);
                await this.plugin.saveSettings();
                this.tab.display();
            })
            .buttonEl.addClass('nai-btn', 'is-cta');

        const customPrompts = this.plugin.settings.customPrompts || [];
        if (customPrompts.length === 0) {
            el.createDiv({ cls: 'nai-empty-state' }, es => {
                es.createEl('div', { cls: 'nai-empty-state-icon', text: '📝' });
                es.createEl('div', { cls: 'nai-empty-state-title', text: 'Кастомных команд пока нет' });
                es.createEl('div', { cls: 'nai-empty-state-desc', text: 'Создайте команду для запуска AI-воркфлоу с RAG, эмбеддингами и переменными.' });
            });
            return;
        }

        for (const prompt of customPrompts) {
            const card = Card.builder(el)
                .title(prompt.name || 'Untitled')
                .level('basic')
                .currentLevel('technical')
                .badge('CUSTOM', 'basic')
                .jumpId(`custom:${prompt.id}`, `[Custom] ${prompt.name}`)
                .body(body => {
                    // Name input + actions
                    const head = body.createDiv({ cls: 'nai-flex nai-justify-between nai-items-center', attr: { style: 'margin-bottom: 8px;' } });
                    const nameInput = new TextComponent(head)
                        .setValue(prompt.name)
                        .setPlaceholder('Command name');
                    nameInput.inputEl.style.fontWeight = 'bold';
                    nameInput.inputEl.style.flex = '1';
                    nameInput.inputEl.style.marginRight = '8px';
                    nameInput.onChange(v => { prompt.name = v; this.tab.debouncedSave?.(); });

                    new ButtonComponent(head)
                        .setIcon('archive')
                        .setTooltip('Add to archive')
                        .onClick(async () => {
                            const archiveItem: ArchivePrompt = {
                                id: `archive-${Date.now()}`,
                                name: `${prompt.name} (Copy)`,
                                description: `Saved from custom command on ${new Date().toLocaleDateString()}`,
                                prompt: prompt.prompt,
                                outputDestination: prompt.outputDestination,
                                outputFormat: prompt.outputFormat,
                                ragWorkflow: prompt.ragWorkflow,
                                useEmbeddings: prompt.useEmbeddings,
                                ragRetrievalMode: prompt.ragRetrievalMode,
                                ragScope: prompt.ragScope,
                                ragMaxBatches: prompt.ragMaxBatches,
                                openInModal: prompt.openInModal,
                                providerOverride: prompt.providerOverride,
                                model: prompt.model,
                                ...(prompt.fixedInputs && { fixedInputs: { ...prompt.fixedInputs } }),
                            };
                            this.plugin.settings.commandArchive.unshift(archiveItem);
                            await this.plugin.saveSettings();
                            new Notice(`Added "${prompt.name}" to archive`);
                        })
                        .buttonEl.style.color = 'var(--nai-color-accent)';

                    new ButtonComponent(head)
                        .setIcon('trash')
                        .setWarning()
                        .setTooltip('Delete')
                        .onClick(async () => {
                            if (confirm(`Delete "${prompt.name}"?`)) {
                                this.plugin.settings.customPrompts = this.plugin.settings.customPrompts.filter(p => p.id !== prompt.id);
                                await this.plugin.saveSettings();
                                this.tab.display();
                            }
                        });

                    this.renderPromptBuilder(body, { setting: prompt, runnable: prompt, rows: 5 });
                })
                .build();
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Fusion (was Chains) — empty state in Phase 2
    // ═══════════════════════════════════════════════════════════════════════

    private renderFusion(el: HTMLElement): void {
        Card.builder(el)
            .title('Fusion-группы')
            .level('advanced')
            .currentLevel('technical')
            .desc('Run 2-5 commands simultaneously and view their results in side-by-side panes — for comparing approaches, finding the best variant, or composite processing.')
            .body(body => {
                const fusionGroups = this.plugin.settings.commandChains || [];

                if (fusionGroups.length === 0) {
                    body.createDiv({ cls: 'nai-empty-state' }, es => {
                        es.createEl('div', { cls: 'nai-empty-state-icon', text: '⇆' });
                        es.createEl('div', { cls: 'nai-empty-state-title', text: 'Пusion-групп пока нет' });
                        es.createEl('div', { cls: 'nai-empty-state-desc', text: 'Создайте fusion-группу для параллельного запуска команд и сравнения результатов.' });
                    });
                } else {
                    // List existing fusion groups
                    for (const chain of fusionGroups) {
                        const card = Card.builder(body)
                            .title(chain.name || 'Untitled')
                            .level('advanced')
                            .currentLevel('technical')
                            .badge('FUSION', 'advanced')
                            .jumpId(`fusion:${chain.id}`, `[Fusion] ${chain.name}`)
                            .body(cardBody => {
                                cardBody.createEl('div', {
                                    text: `${chain.commandIds.length} pane${chain.commandIds.length === 1 ? '' : 's'}`,
                                    cls: 'nai-text-xs nai-text-muted',
                                    attr: { style: 'margin-bottom: 8px;' },
                                });

                                // Show panes preview
                                if (chain.commandIds.length > 0) {
                                    const preview = cardBody.createDiv({ cls: 'nai-fusion-result' });
                                    chain.commandIds.forEach((cmdId, idx) => {
                                        const pane = preview.createDiv({ cls: 'nai-fusion-pane' });
                                        pane.createEl('div', {
                                            text: `Pane ${idx + 1}`,
                                            cls: 'nai-fusion-pane-name',
                                        });
                                        pane.createEl('div', {
                                            text: this.getCommandName(cmdId),
                                            cls: 'nai-fusion-pane-body',
                                        });
                                    });
                                }

                                // Actions
                                const actions = cardBody.createDiv({ cls: 'nai-flex nai-gap-2', attr: { style: 'margin-top: 8px;' } });
                                new ButtonComponent(actions)
                                    .setButtonText('Редактировать')
                                    .onClick(() => {
                                        FusionEditor.openEdit(this.app, this.plugin, chain.id, () => this.tab.display());
                                    })
                                    .buttonEl.addClass('nai-btn');

                                new ButtonComponent(actions)
                                    .setIcon('trash')
                                    .setTooltip('Delete')
                                    .setWarning()
                                    .onClick(async () => {
                                        if (confirm(`Delete fusion group "${chain.name}"?`)) {
                                            this.plugin.settings.commandChains = this.plugin.settings.commandChains.filter((c: any) => c.id !== chain.id);
                                            await this.plugin.saveSettings();
                                            this.tab.display();
                                        }
                                    })
                                    .buttonEl.addClass('nai-btn', 'is-danger');
                            })
                            .build();
                    }
                }

                // Create button
                new ButtonComponent(body)
                    .setButtonText('+ Создать fusion-группу')
                    .setCta()
                    .onClick(() => {
                        FusionEditor.openCreate(this.app, this.plugin, () => this.tab.display());
                    })
                    .buttonEl.addClass('nai-btn', 'is-cta');
            })
            .build();
    }

    /** Get display name for a command id (built-in or custom). */
    private getCommandName(cmdId: string): string {
        if (cmdId === 'summarize') return 'Summarize';
        if (cmdId === 'fix-grammar') return 'Fix Grammar';
        if (cmdId === 'paraphrase') return 'Paraphrase';
        const custom = (this.plugin.settings.customPrompts || []).find((p: any) => p.id === cmdId);
        return custom?.name || 'Unknown';
    }

    private get app() { return (this.plugin as any).app; }

    // ═══════════════════════════════════════════════════════════════════════
    // Archive — read-only presets
    // ═══════════════════════════════════════════════════════════════════════

    private renderArchive(el: HTMLElement): void {
        const archive = this.plugin.settings.commandArchive || [];

        // Toolbar
        const toolbar = el.createDiv({ cls: 'nai-flex nai-justify-between nai-items-center', attr: { style: 'margin-bottom: 12px;' } });
        new ButtonComponent(toolbar)
            .setButtonText('+ Новый элемент')
            .setCta()
            .onClick(async () => {
                const newItem: ArchivePrompt = {
                    id: `archive-${Date.now()}`,
                    name: 'New Archive Item',
                    description: 'Description here…',
                    prompt: '',
                    outputDestination: 'under',
                    outputFormat: 'markdown',
                    ragWorkflow: 'standard',
                    useEmbeddings: false,
                    temperature: 0.5,
                    reasoningEnabled: true,
                    customBatchSize: 0,
                    openInModal: false,
                    ragRetrievalMode: 'chunks',
                };
                this.plugin.settings.commandArchive.unshift(newItem);
                await this.plugin.saveSettings();
                this.tab.display();
            })
            .buttonEl.addClass('nai-btn', 'is-cta');

        if (archive.length === 0) {
            el.createDiv({ cls: 'nai-empty-state' }, es => {
                es.createEl('div', { cls: 'nai-empty-state-icon', text: '🗄' });
                es.createEl('div', { cls: 'nai-empty-state-title', text: 'Архив пуст' });
                es.createEl('div', { cls: 'nai-empty-state-desc', text: 'Archive items are read-only presets. Load them to active commands to use or edit.' });
            });
            return;
        }

        for (const item of archive) {
            Card.builder(el)
                .title(item.name)
                .level('advanced')
                .currentLevel('technical')
                .badge('ARCHIVE', 'advanced')
                .jumpId(`archive:${item.id}`, `[Archive] ${item.name}`)
                .body(body => {
                    body.createEl('div', {
                        text: item.description,
                        cls: 'nai-text-sm nai-text-muted',
                        attr: { style: 'margin-bottom: 8px;' },
                    });

                    const actions = body.createDiv({ cls: 'nai-flex nai-gap-2' });
                    new ButtonComponent(actions)
                        .setButtonText('→ Кастомные')
                        .setCta()
                        .onClick(async () => {
                            const copy: CustomPrompt = { ...item };
                            delete (copy as any).description;
                            copy.id = `custom-${Date.now()}`;
                            this.plugin.settings.customPrompts.push(copy);
                            await this.plugin.saveSettings();
                            new Notice(`Loaded "${item.name}" to custom commands`);
                            this.activeGroup = 'custom';
                            this.activeItemId = `custom:${copy.id}`;
                            this.tab.display();
                        })
                        .buttonEl.addClass('nai-btn', 'is-cta');

                    // [R0.4] REMOVED: "→ Встроенные" button — was broken. Cloned
                    // the archive item into customPrompts with `builtin-` id, then
                    // switched to 'builtin' group — but renderBuiltIn only shows
                    // the 3 fixed slots (summarize/fixGrammar/paraphrase) and
                    // never reads customPrompts. The cloned item was invisible.
                    // Archive items now go to Custom only ("→ Кастомные" above).

                    new ButtonComponent(actions)
                        .setButtonText('Копировать JSON')
                        .onClick(() => {
                            navigator.clipboard.writeText(JSON.stringify(item, null, 2));
                            new Notice('Copied JSON');
                        })
                        .buttonEl.addClass('nai-btn');

                    new ButtonComponent(actions)
                        .setIcon('trash-2')
                        .setTooltip('Delete')
                        .setWarning()
                        .onClick(async () => {
                            if (confirm(`Delete "${item.name}"?`)) {
                                this.plugin.settings.commandArchive = this.plugin.settings.commandArchive.filter(a => a.id !== item.id);
                                await this.plugin.saveSettings();
                                this.tab.display();
                            }
                        })
                        .buttonEl.addClass('nai-btn', 'is-danger');
                })
                .build();
        }
    }
    // [v1.3.1] REMOVED: renderChapterActions() — merged into renderCustom().
    // Chapter action prompts now live in customPrompts with runnableBy: ['librarian'].
    // They appear in the 'Кастомные' sidebar group with a 'Библиотекарь' chip.
    // [v1.2 / Phase 8.1+8.2] Chapter Action Prompts
    // ═══════════════════════════════════════════════════════════════════════
    // Prompts that appear in ПКМ context menus on shelf entries and
    // "Вся глава" button. Each prompt: name, template (with {{chapter}},
    // {{question}}, {{heading}}), icon. Stored in settings.chapterActionPrompts.


    // ═══════════════════════════════════════════════════════════════════════
    // [R2.2] Дисциплинарные чеклисты (moved from Librarian tab)
    // ═══════════════════════════════════════════════════════════════════════

    private renderDomainModules(el: HTMLElement): void {
        const s = this.plugin.settings as any;
        if (!s.promptModuleConfig) {
            s.promptModuleConfig = JSON.parse(JSON.stringify(DEFAULT_PROMPT_MODULE_CONFIG));
        }
        const config = normalizePromptModuleConfig(s.promptModuleConfig);
        s.promptModuleConfig = config;

        // Description
        el.createDiv({
            cls: 'nai-text-xs nai-text-muted',
            text: 'Чеклисты подозрений — LLM проверяет границы цитирования перед ответом. Активируются по тегам outline-заметки или по сигнатуре запроса. Доступны только при активном library cursor.',
            attr: { style: 'margin-bottom: 16px; line-height: 1.5;' },
        });

        // Render each module as its own Card with jumpId for deep-linking
        const moduleDefs = PROMPT_MODULES.map(mod => ({
            id: mod.id,
            displayName: mod.displayName,
            description: mod.description,
            defaultBody: MODULE_BODIES[mod.id] || mod.body || '',
            triggerTags: mod.triggerTags || [],
            isAlwaysOn: mod.isAlwaysOn,
            isQueryLevel: mod.isQueryLevel,
        }));

        DomainModuleEditor.render(el, {
            modules: moduleDefs,
            getConfig: () => ({
                enabled: config.enabled,
                tagSynonyms: config.tagSynonyms,
                bodies: config.bodies,
            }),
            setConfig: async (newConfig) => {
                config.enabled = newConfig.enabled;
                config.tagSynonyms = newConfig.tagSynonyms;
                config.bodies = newConfig.bodies;
                s.promptModuleConfig = config;
                await this.plugin.saveSettings();
            },
            onEditTags: (moduleId, displayName) => {
                this.openDomainTagEditor(moduleId, displayName, config);
            },
        });
    }

    /**
     * [R2.4] Tag editor for domain modules — moved from LibrarianSection.
     * Uses vault tag incremental search (same as v1.2 Phase 8.3 tag picker).
     */
    private openDomainTagEditor(moduleId: string, displayName: string, config: PromptModuleConfig): void {
        const app = (this.plugin as any).app;
        const modal = new (require('obsidian').Modal)(app);
        const { contentEl } = modal;
        modal.titleEl.setText('Теги: ' + displayName);

        contentEl.createEl('p', {
            text: 'Теги — регистронезависимы. При совпадении с тегами outline-заметки модуль активируется.',
            cls: 'nai-text-sm nai-text-muted',
        });

        const currentTags = config.tagSynonyms[moduleId] ?? [];

        // Fetch vault tags
        let vaultTags: string[] = [];
        try {
            const allTags = app.metadataCache.getAllTags?.() as Array<{ tag: string; count: number }> | undefined;
            if (Array.isArray(allTags)) {
                vaultTags = [...new Set(allTags.map(t => t.tag.replace(/^#/, '').toLowerCase()).filter(t => t.length > 0).sort())];
            }
        } catch { /* ignore */ }

        // Current tags as removable pills
        const selectedTags: string[] = [...currentTags];
        const pillsContainer = contentEl.createDiv({ attr: { style: 'display: flex; flex-wrap: wrap; gap: 4px; margin: 8px 0; min-height: 32px; padding: 6px; background: var(--background-secondary); border-radius: 6px;' } });

        const renderPills = () => {
            pillsContainer.empty();
            if (selectedTags.length === 0) {
                pillsContainer.createEl('span', { text: '(нет тегов)', attr: { style: 'color: var(--text-faint); font-style: italic; font-size: 12px;' } });
                return;
            }
            for (const tag of selectedTags) {
                const pill = pillsContainer.createEl('span', { cls: 'nai-chip is-active', attr: { style: 'cursor: pointer; font-size: 11px;' } });
                pill.createEl('span', { text: `#${tag}` });
                pill.createEl('span', { text: ' ✕', attr: { style: 'margin-left: 4px; opacity: 0.7;' } });
                pill.onclick = () => { const idx = selectedTags.indexOf(tag); if (idx >= 0) selectedTags.splice(idx, 1); renderPills(); };
            }
        };
        renderPills();

        // Input + suggestions
        const inputRow = contentEl.createDiv({ attr: { style: 'display: flex; gap: 8px; margin: 8px 0;' } });
        const input = inputRow.createEl('input', { attr: { type: 'text', placeholder: 'Введите тег или часть тега...', style: 'flex: 1; padding: 6px 8px; border: 1px solid var(--background-modifier-border); border-radius: 4px; background: var(--background-primary); color: var(--text-normal);' } });
        const addBtn = inputRow.createEl('button', { text: 'Добавить', cls: 'mod-cta', attr: { style: 'padding: 6px 12px;' } });

        const addTag = (tag: string) => {
            const clean = tag.trim().toLowerCase().replace(/^#/, '');
            if (clean.length === 0) return;
            if (!selectedTags.includes(clean)) { selectedTags.push(clean); renderPills(); }
            input.value = ''; renderSuggestions('');
        };
        addBtn.onclick = () => addTag(input.value);
        input.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); addTag(input.value); } });

        const suggestionsContainer = contentEl.createDiv({ attr: { style: 'max-height: 200px; overflow-y: auto; border: 1px solid var(--background-modifier-border); border-radius: 4px; margin: 4px 0 12px;' } });
        const renderSuggestions = (query: string) => {
            suggestionsContainer.empty();
            const q = query.trim().toLowerCase().replace(/^#/, '');
            const matching = vaultTags.filter(t => !selectedTags.includes(t)).filter(t => q.length === 0 || t.includes(q)).slice(0, 50);
            if (matching.length === 0) {
                suggestionsContainer.createEl('div', { text: q.length > 0 ? 'Нет совпадений. Нажмите «Добавить» для создания нового.' : 'Нет тегов хранилища.', attr: { style: 'padding: 8px 12px; color: var(--text-faint); font-size: 11px; font-style: italic;' } });
                return;
            }
            for (const tag of matching) {
                const item = suggestionsContainer.createEl('div', { text: `#${tag}`, attr: { style: 'padding: 4px 12px; cursor: pointer; font-size: 12px; border-bottom: 1px solid var(--background-modifier-border);' } });
                item.onmouseenter = () => { item.style.background = 'var(--background-modifier-hover)'; };
                item.onmouseleave = () => { item.style.background = ''; };
                item.onclick = () => addTag(tag);
            }
        };
        input.addEventListener('input', () => renderSuggestions(input.value));
        renderSuggestions('');

        // Save / Cancel
        const btnRow = contentEl.createDiv({ attr: { style: 'display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px;' } });
        btnRow.createEl('button', { text: 'Отмена' }).onclick = () => modal.close();
        const saveBtn = btnRow.createEl('button', { text: 'Сохранить', cls: 'mod-cta' });
        saveBtn.onclick = async () => {
            config.tagSynonyms[moduleId] = [...selectedTags];
            await this.plugin.saveSettings();
            const Notice = require('obsidian').Notice;
            new Notice(`Теги для «${displayName}» сохранены: ${selectedTags.length}`, 3000);
            modal.close();
            this.tab.display();
        };
        modal.open();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // [R3.2] Профили обогащения (moved from Librarian tab)
    // ═══════════════════════════════════════════════════════════════════════

    private renderEnrichPresets(el: HTMLElement): void {
        const s = this.plugin.settings as any;
        if (!s.enrichPresetConfig) {
            s.enrichPresetConfig = normalizeEnrichPresetConfig(undefined);
        } else {
            s.enrichPresetConfig = normalizeEnrichPresetConfig(s.enrichPresetConfig);
        }
        const config = s.enrichPresetConfig;

        // Description
        el.createDiv({
            cls: 'nai-text-xs nai-text-muted',
            text: 'Профили для обогащения заметок из найденного отрывка. Каждый профиль определяет теги-триггеры для авто-выбора, список свойств для заполнения и опциональный system prompt suffix.',
            attr: { style: 'margin-bottom: 16px; line-height: 1.5;' },
        });

        EnrichPresetEditor.render(el, {
            getConfig: () => config,
            setConfig: async (newConfig) => {
                s.enrichPresetConfig = newConfig;
                await this.plugin.saveSettings();
            },
            app: (this.plugin as any).app,
            onRerender: () => this.tab.display(),
        });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Templates (system prompt templates)
    // ═══════════════════════════════════════════════════════════════════════

    private renderTemplates(el: HTMLElement, subGroup: string): void {
        const s = this.plugin.settings as any;
        if (!s.promptTemplates) {
            s.promptTemplates = JSON.parse(JSON.stringify(DEFAULT_PROMPT_TEMPLATES));
        }
        // [GRAMMAR] Seed P15/P16 for old installs (the constants otherwise
        // serve as fallback until the user edits anything).
        if (ensureGrammarPromptTemplates(s)) this.tab.debouncedSave?.();
        const pt: any = s.promptTemplates;

        const renderTemplate = (
            key: string,
            name: string,
            desc: string,
            level: SettingsLevel,
            rows: number = 6,
            isList: boolean = false,
            jumpId?: string,
            warn?: string,
        ) => {
            Card.builder(el)
                .title(name)
                .level(level)
                .currentLevel('technical')
                .desc(desc)
                .jumpId(jumpId || `template:${key}`, `[Template] ${name}`)
                .body(body => {
                    if (warn) {
                        body.createDiv({
                            text: warn,
                            cls: 'nai-tpl-warn',
                        });
                    }
                    const ta = new TextAreaComponent(body);
                    ta.inputEl.style.width = '100%';
                    ta.inputEl.style.fontFamily = 'var(--nai-font-mono)';
                    ta.inputEl.style.fontSize = '11px';
                    ta.inputEl.rows = rows;
                    const value = isList ? (pt[key] || []).join('\n') : (pt[key] || '');
                    ta.setValue(value);
                    ta.onChange(v => {
                        if (isList) {
                            pt[key] = v.split('\n').filter((r: string) => r.trim());
                        } else {
                            pt[key] = v;
                        }
                        s.promptTemplates = pt;
                        this.tab.debouncedSave?.();
                    });

                    // Reset button
                    new ButtonComponent(body)
                        .setButtonText('Сбросить к умолчанию')
                        .onClick(async () => {
                            const def = DEFAULT_PROMPT_TEMPLATES[key as keyof typeof DEFAULT_PROMPT_TEMPLATES];
                            pt[key] = isList ? [...(def as string[])] : def;
                            s.promptTemplates = pt;
                            await this.plugin.saveSettings();
                            this.tab.display();
                            new Notice(`${name} reset to default`);
                        })
                        .buttonEl.addClass('nai-btn');
                })
                .build();
        };

        switch (subGroup) {
            case 'templates-persona':
                renderTemplate('defaultPersona', 'Persona (default)', 'Used when «Persona» field is empty.', 'advanced', 3);
                renderTemplate('rulesStrict', 'Rules (strict mode)', 'One rule per line. Numbering automatic.', 'advanced', 8, true);
                renderTemplate('rulesCompanion', 'Rules (companion mode)', 'One rule per line. Numbering automatic.', 'advanced', 8, true);
                break;
            case 'templates-tails':
                renderTemplate('volatileTailStrict', 'Tail: strict with context', 'Assembled after context block in strict mode. Includes citation format reminder + abstain rule.', 'advanced', 4);
                renderTemplate('volatileTailCompanion', 'Tail: companion with context', 'Assembled after context block in companion mode. Includes citation format + abstain rule.', 'advanced', 3);
                renderTemplate('emptyTailStrict', 'Tail: strict without context', 'Used when router assembles no context (empty RAG, meta-query, no cursor). Strict mode abstain + suggest next steps.', 'advanced', 3);
                renderTemplate('emptyTailCompanion', 'Tail: companion without context', 'Used when router assembles no context. Companion mode: may answer from general knowledge with marker.', 'advanced', 3);
                break;
            case 'templates-library':
                renderTemplate('continuationInstruction', 'Continuation instruction', 'When user flips pages. Placeholders: {{pageNum}}, {{bookName}}, {{pdfLinktext}}.', 'advanced', 8);
                renderTemplate('summaryStructureNote', 'Summary structure', 'How to present context for «Whole chapter». Placeholders: {{heading}}, {{bookName}}, {{chapterFrom}}, {{chapterTo}}, {{pdfLinktext}}, {{pagesList}}, {{pagesCount}}.', 'technical', 10);
                // [v1.2 / Phase 4.4] librarySummaryPromptTemplate — MOVED here from
                // Библиотека & RAG tab. This is the summary MODE template (the actual
                // prompt sent to LLM when user clicks «Вся глава» / «Вся статья»).
                // Distinct from summaryStructureNote above (which is a structure note
                // appended to the context, not the main prompt).
                // Standalone settings field (not part of promptTemplates object), so
                // rendered with its own Card instead of via renderTemplate().
                Card.builder(el)
                    .title('Шаблон промпта для summary')
                    .level('technical')
                    .currentLevel('technical')
                    .desc('Template for «Whole chapter» / «Whole article» summary mode. Placeholders: {{kindLabel}}, {{heading}}, {{bookName}}, {{from}}, {{to}}, {{pdfLinktext}}.')
                    .body(body => {
                        const ta = new TextAreaComponent(body);
                        ta.inputEl.style.width = '100%';
                        ta.inputEl.style.fontFamily = 'var(--nai-font-mono)';
                        ta.inputEl.style.fontSize = '11px';
                        // [v3 FIX] ta.rows = 10 НЕ работает корректно (TextAreaComponent
                        // не имеет такого свойства напрямую — устанавливается на inputEl).
                        // Используем ta.inputEl.rows как в renderTemplate() — это
                        // гарантирует одинаковую высоту с другими template textareas.
                        ta.inputEl.rows = 10;
                        // [v3 FIX] min-height для гарантии одинаковой высоты
                        ta.inputEl.style.minHeight = '180px';
                        ta.setValue(s.librarySummaryPromptTemplate || '');
                        ta.onChange(v => {
                            s.librarySummaryPromptTemplate = v;
                            this.tab.debouncedSave?.();
                        });

                        // [v2 FIX] Reset button — был пропущен в оригинальной реализации.
                        // Аналогично reset в renderTemplate(), но для standalone settings field.
                        new ButtonComponent(body)
                            .setButtonText('Сбросить к умолчанию')
                            .onClick(async () => {
                                // Получаем дефолт из DEFAULT_SETTINGS.librarySummaryPromptTemplate
                                const defaultSettings = (await import('../types')).DEFAULT_SETTINGS as any;
                                const def = defaultSettings?.librarySummaryPromptTemplate ?? '';
                                s.librarySummaryPromptTemplate = def;
                                ta.setValue(def);
                                await this.plugin.saveSettings();
                                new Notice('Шаблон промпта для summary сброшен к умолчанию');
                            })
                            .buttonEl.addClass('nai-btn');
                    })
                    .build();
                break;
            case 'templates-topics-enrich':
                renderTemplate(
                    'topicsSystemPrompt',
                    'Topics: system',
                    'For «Suggest topics» button.',
                    'advanced',
                    6,
                    false,
                    undefined,
                    '⚠ Протокол обязателен: ответ модели — ТОЛЬКО JSON-массив строк (до 5 тем, каждая 1–4 слова, ≤50 символов). Сломанный контракт = парсер молча вернёт 0 тем (Notice «LLM не предложил тем»).',
                );
                renderTemplate(
                    'topicsUserPrompt',
                    'Topics: user',
                    'Placeholders: {{userQuestion}}, {{chapterInfo}}, {{answerSnippet}}.',
                    'advanced',
                    4,
                    false,
                    undefined,
                    '⚠ Держите все три плейсхолдера: без {{userQuestion}}/{{answerSnippet}} модель не увидит контекст, без {{chapterInfo}} — тему открытой главы (по ней дедуп тем). Фрагмент ответа передаётся обрезанным до 1200 символов.',
                );
                // [P1.5] enrichSystemPrompt / enrichUserPrompt удалены — DEPRECATED.
                // Enrich flow использует enrichPresetConfig.presets[*].systemPromptSuffix
                // вместо этих полей. UI editing молча игнорировался.
                // См. types.ts:1700-1706 для context и EnrichPrompts.ts для нового flow.
                break;
            case 'templates-grammar':
                // [DIRECTIVE 2026-09-04] Грамматические промпты живут ЗДЕСЬ —
                // как обычные системные шаблоны. Вкладка «Грамматика» держит
                // только ссылки на эти две карточки (DeepLink).
                renderTemplate(
                    'grammarProofreader',
                    'Grammar · промпт корректора (P15)',
                    'System-промпт L1-проверки блоков. User-сообщение — сырой текст блока, плейсхолдеров нет. «Сбросить к умолчанию» возвращает встроенный протокол.',
                    'advanced',
                    12,
                    false,
                    'template:grammar-proofreader',
                    '⚠ Протокол обязателен: ответ модели должен быть JSON-массивом объектов {"o","r","k","n"} — «o» точная копия фрагмента из текста. Сломанный контракт = парсер не найдёт находок. Смена промпта сбрасывает кэш проверок автоматически.',
                );
                renderTemplate(
                    'grammarVariants',
                    'Grammar · «ещё вариант» (P16)',
                    'Точечный запрос альтернатив (кнопка ↻, ~150 токенов, температура 0.3). User-сообщение собирается рантаймом: предложение, фрагмент и уже предложенные варианты.',
                    'advanced',
                    5,
                    false,
                    'template:grammar-variants',
                    '⚠ Ответ — ТОЛЬКО JSON-массив строк (полные замены фрагмента), без повторов уже предложенных.',
                );
                break;
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Prompt builder (shared by built-in and custom)
    // ═══════════════════════════════════════════════════════════════════════

    private renderPromptBuilder(
        el: HTMLElement,
        opts: { setting: PromptSetting; rows: number; runnable?: CustomPrompt; grammar?: boolean }
    ): void {
        const s = opts.setting;

        // ── Wrapper: thin border around entire prompt builder ──
        const wrapper = el.createDiv({
            cls: 'nai-prompt-wrapper',
            attr: { style: 'border: 1px solid var(--nai-color-border); border-radius: var(--nai-radius-md); padding: 12px; margin-bottom: var(--nai-space-4); background: var(--nai-color-surface);' },
        });

        // ── Prompt instructions ───────────────────────────────
        const promptBox = wrapper.createDiv({ cls: 'nai-card', attr: { style: 'background: var(--nai-color-bg); margin-bottom: 10px;' } });
        const taRow = promptBox.createDiv({ cls: 'nai-flex nai-justify-between nai-items-center', attr: { style: 'margin-bottom: 5px; padding: 8px 8px 0;' } });
        taRow.createEl('div', { text: 'Инструкции промпта', cls: 'nai-text-sm', attr: { style: 'font-weight: 700;' } });

        // Quick Cook button (renamed from Complex Cook)
        if (this.tab.openQuickCook) {
            new ButtonComponent(taRow)
                .setButtonText('🍳 Quick Cook')
                .setTooltip('Open the Quick Cooker and insert the result into this prompt')
                .onClick(() => {
                    this.tab.openQuickCook!(opts.runnable?.id || '', opts.runnable?.name || '', s.prompt, async (recipe) => {
                        s.prompt = recipe;
                        await this.plugin.saveSettings();
                        this.tab.display();
                    });
                })
                .buttonEl.addClass('nai-btn', 'is-cta');
        }

        const ta = new TextAreaComponent(promptBox)
            .setValue(s.prompt)
            .setPlaceholder('Enter instructions… (Use {{selection}}, {{content}}, {{library}}, {{date}}, {{query}})');
        ta.inputEl.style.width = '100%';
        ta.inputEl.style.fontFamily = 'var(--nai-font-mono)';
        ta.inputEl.style.fontSize = '12px';
        ta.inputEl.style.lineHeight = '1.4';
        ta.inputEl.style.border = '1px solid var(--nai-color-border)';
        ta.inputEl.style.borderRadius = '0 0 var(--nai-radius-md) var(--nai-radius-md)';
        ta.inputEl.style.padding = '10px';
        ta.inputEl.rows = opts.rows;
        ta.onChange(v => { s.prompt = v; this.tab.debouncedSave?.(); });

        // ── Main toolbar: Destination + Format only (always visible) ──
        const toolbar = wrapper.createDiv({ cls: 'nai-flex nai-items-center nai-gap-2 nai-flex-wrap', attr: { style: 'margin-bottom: 10px;' } });

        const destDd = new DropdownComponent(toolbar)
            .addOptions({
                replace: 'Замена',
                under: 'Ниже',
                prepend: 'Выше',
                clipboard: 'Буфер обмена',
                'new-note': 'Новая заметка',
                quiz: 'Тест',
            })
            .setValue(s.outputDestination)
            .onChange(async v => { s.outputDestination = v as any; await this.plugin.saveSettings(); });
        destDd.selectEl.style.width = '140px';

        const fmtDd = new DropdownComponent(toolbar)
            .addOptions({
                markdown: 'Маркдаун',
                callout: 'Коллаут',
                citation: 'Цитата',
                json: 'JSON',
                custom: 'Шаблон',
            })
            .setValue(s.outputFormat || 'markdown')
            .onChange(async v => { s.outputFormat = v as OutputFormat; await this.plugin.saveSettings(); refreshBehavior(); });
        fmtDd.selectEl.style.width = '140px';

        // ── Behavior section (expandable, collapsed by default) ──
        const behaviorDet = wrapper.createEl('details', { attr: { style: 'margin-bottom: 10px;' } });
        const behaviorSummary = behaviorDet.createEl('summary', {
            text: 'Поведение',
            cls: 'nai-text-sm nai-text-muted',
            attr: { style: 'cursor: pointer; padding: 4px 0; user-select: none; font-weight: 600;' },
        });

        // Show indicator chips next to summary when toggles are active
        const behaviorIndicators = behaviorDet.createDiv({ cls: 'nai-flex nai-gap-1', attr: { style: 'display: inline-flex; margin-left: 8px;' } });

        const behaviorBody = behaviorDet.createDiv({ attr: { style: 'padding: 8px 0 4px;' } });

        // [GRAMMAR] Normalised module settings — shared object between the
        // «Грамматика» behavior chip and the subsection (single SSOT).
        const grammarCfg = opts.grammar
            ? normalizeGrammarSettings((this.plugin.settings as any).grammarSettings)
            : null;
        const commitGrammar = () => {
            if (!grammarCfg) return;
            (this.plugin.settings as any).grammarSettings = normalizeGrammarSettings(grammarCfg);
            this.tab.debouncedSave?.();
        };

        const refreshBehavior = () => {
            behaviorIndicators.empty();
            const active: string[] = [];
            if (s.useEmbeddings) active.push('RAG');
            if (s.reasoningEnabled) active.push('Reasoning');
            if (s.openInModal) active.push('Preview');
            if (grammarCfg && grammarCfg.enabled) active.push('Грамматика');
            if (opts.runnable && (opts.runnable as any).isGrammar) active.push('Грамматика');
            for (const a of active) {
                behaviorIndicators.createEl('span', {
                    text: a,
                    attr: { style: 'font-size: 9px; padding: 1px 6px; border-radius: 8px; background: var(--nai-color-accent-soft); color: var(--nai-color-accent); font-weight: 600;' },
                });
            }
        };

        const behaviorRow = behaviorBody.createDiv({ cls: 'nai-flex nai-items-center nai-gap-2 nai-flex-wrap' });

        this.chip(behaviorRow, 'RAG', () => !!s.useEmbeddings, async on => {
            s.useEmbeddings = on;
            if (on && !s.ragWorkflow) s.ragWorkflow = 'standard';
            await this.plugin.saveSettings();
            refreshBehavior();
            refreshRagHost();
        }, 'Включить поиск по заметкам (RAG). Релевантные фрагменты из хранилища добавляются в промпт.');
        this.chip(behaviorRow, 'Reasoning', () => s.reasoningEnabled ?? true, async on => {
            s.reasoningEnabled = on;
            await this.plugin.saveSettings();
            refreshBehavior();
        }, 'Включить расширенное рассуждение (reasoning/thinking mode). Замедляет ответ, но улучшает качество для сложных задач.');
        this.chip(behaviorRow, 'Preview', () => !!s.openInModal, async on => {
            s.openInModal = on;
            await this.plugin.saveSettings();
            refreshBehavior();
        }, 'Результат открывается в модальном окне вместо вставки в редактор. Удобно для просмотра без записи.');

        // [GRAMMAR] «Грамматика» chip — wiring flag of the layered checker.
        //  • built-in Fix Grammar: master toggle (grammarSettings.enabled) —
        //    ON by default, routes «Fix grammar & spelling» to the pipeline;
        //  • custom commands: prompt.isGrammar — routes the command to the
        //    pipeline (L1 prompt = GLOBAL P15, edited on the Prompts tab).
        // Both chips link to the «Грамматика» tab for тонкой настройки.
        if (opts.grammar && grammarCfg) {
            this.chip(behaviorRow, 'Грамматика', () => grammarCfg.enabled, async on => {
                grammarCfg.enabled = on;
                commitGrammar();
                refreshBehavior();
                this.plugin.grammarModule?.onSettingsChanged();
            }, 'Включить LLM-проверку: блоки через модель (промпт P15), ревью и подчёркивания. Команда «Fix grammar» запускает интерактивную проверку вместо one-shot замены. Тонкая настройка — вкладка «Грамматика».');
        } else if (opts.runnable) {
            const r: any = opts.runnable;
            this.chip(behaviorRow, 'Грамматика', () => !!r.isGrammar, async on => {
                r.isGrammar = on;
                await this.plugin.saveSettings();
                refreshBehavior();
            }, 'Команда запускает LLM-проверку грамматики (блоки через модель + ревью) вместо one-shot промпта. Промпт корректора — единый глобальный P15 (вкладка «Промпты» → Системные шаблоны · Грамматика). Промпт этой карточки — fallback при выключенном чипе.');
        }

        refreshBehavior();

        // ── Automation section (expandable, only for custom prompts, collapsed) ──
        let refreshRagHost: () => void = () => {};
        const ragHost = wrapper.createDiv();
        refreshRagHost = () => {
            ragHost.empty();
            if (s.useEmbeddings) {
                this.renderRagSubsection(ragHost, s);
            }
        };
        refreshRagHost();

        // [GRAMMAR TAB] Тонкая настройка подсистемы живёт на своей вкладке —
        // здесь остаётся ссылка-переход (директива: промпты грамматики
        // редактируются на вкладке «Промпты», настройка — на «Грамматике»).
        const grammarOn = (opts.grammar && grammarCfg?.enabled) || (opts.runnable && (opts.runnable as any).isGrammar);
        if (grammarOn) {
            const ghint = wrapper.createDiv({ cls: 'nai-grammar-tab-link' });
            ghint.createSpan({
                text: 'Слоёная проверка включена — режимы отображения, модель и кэш:',
                attr: { style: 'font-size: 11px; color: var(--nai-color-text-muted);' },
            });
            new ButtonComponent(ghint)
                .setButtonText('Вкладка «Грамматика» →')
                .setTooltip('Тонкая настройка подсистемы грамматики')
                .onClick(() => DeepLink.openTab(this.plugin, 'grammar'))
                .buttonEl.addClass('nai-btn');
        }

        if (opts.runnable) {
            const autoDet = wrapper.createEl('details', { attr: { style: 'margin-bottom: 10px;' } });
            const autoSummary = autoDet.createEl('summary', {
                text: 'Автоматизация',
                cls: 'nai-text-sm nai-text-muted',
                attr: { style: 'cursor: pointer; padding: 4px 0; user-select: none; font-weight: 600;' },
            });
            autoSummary.createEl('span', {
                text: ' (для библиотекаря / агента)',
                attr: { style: 'font-weight: 400; font-size: 10px;' },
            });

            // Show indicator chips when roles are active
            const autoIndicators = autoDet.createDiv({ cls: 'nai-flex nai-gap-1', attr: { style: 'display: inline-flex; margin-left: 8px;' } });

            const r: any = opts.runnable;
            const rb = (): string[] => Array.isArray(r.runnableBy) ? r.runnableBy : ['manual'];
            const setRole = async (role: 'librarian' | 'agent', on: boolean) => {
                const set = new Set(rb());
                if (on) set.add(role); else set.delete(role);
                set.add('manual');
                r.runnableBy = Array.from(set);
                await this.plugin.saveSettings();
                refreshAutoIndicators();
            };

            const refreshAutoIndicators = () => {
                autoIndicators.empty();
                if (rb().includes('librarian')) {
                    autoIndicators.createEl('span', { text: 'Библиотекарь', attr: { style: 'font-size: 9px; padding: 1px 6px; border-radius: 8px; background: var(--nai-color-accent-soft); color: var(--nai-color-accent); font-weight: 600;' } });
                }
                if (rb().includes('agent')) {
                    autoIndicators.createEl('span', { text: 'Agent', attr: { style: 'font-size: 9px; padding: 1px 6px; border-radius: 8px; background: var(--nai-color-accent-soft); color: var(--nai-color-accent); font-weight: 600;' } });
                }
            };

            const autoBody = autoDet.createDiv({ attr: { style: 'padding: 8px 0 4px;' } });
            autoBody.createEl('div', {
                text: 'Доступно для автоматического запуска библиотекарем (оркестратор + ПКМ на главах) или агентом. Только промпты с включённым чипом могут быть запущены автоматически.',
                cls: 'nai-text-xs nai-text-muted',
                attr: { style: 'margin-bottom: 6px; line-height: 1.5;' },
            });

            const autoRow = autoBody.createDiv({ cls: 'nai-flex nai-items-center nai-gap-2 nai-flex-wrap' });

            this.chip(autoRow, 'Библиотекарь', () => rb().includes('librarian'), on => setRole('librarian', on),
                'Библиотекарь может запускать этот промпт через trigger (оркестратор) и через ПКМ контекстное меню на главах.');
            this.chip(autoRow, 'Agent', () => rb().includes('agent'), on => setRole('agent', on),
                'Агент может запускать этот промпт через инструмент run_saved_prompt.');

            refreshAutoIndicators();
        }

        // ── Output folder (contextual — only when new-note) ──
        if (s.outputDestination === 'new-note') {
            const folderRow = wrapper.createDiv({ cls: 'nai-card', attr: { style: 'padding: 8px 12px; margin-top: 8px;' } });
            folderRow.createEl('div', {
                text: 'AI Output folder',
                cls: 'nai-text-xs nai-text-muted',
                attr: { style: 'font-weight: 600; margin-bottom: 4px;' },
            });
            const folderInput = new TextComponent(folderRow)
                .setValue((this.plugin.settings as any).aiOutputFolder || 'AI Outputs')
                .setPlaceholder('AI Outputs');
            folderInput.inputEl.style.width = '100%';
            folderInput.onChange(async v => {
                (this.plugin.settings as any).aiOutputFolder = v.trim() || 'AI Outputs';
                await this.plugin.saveSettings();
            });
        }

        // ── Advanced strip ────────────────────────────────────
        const adv = wrapper.createEl('details', { attr: { style: 'border-top: 1px solid var(--nai-color-border); margin-top: 6px; padding-top: 6px;' } });
        adv.createEl('summary', {
            text: 'Расширенные · модель · температура · батчинг · context log',
            cls: 'nai-text-sm nai-text-muted',
            attr: { style: 'cursor: pointer; user-select: none;' },
        });
        const advBody = adv.createDiv({ attr: { style: 'margin-top: 10px;' } });
        this.renderAdvancedStrip(advBody, s);
    }

    private renderRagSubsection(host: HTMLElement, s: PromptSetting): void {
        const card = host.createDiv({ cls: 'nai-card', attr: { style: 'margin-top: 10px;' } });
        card.createEl('div', {
            text: 'RAG & Context',
            cls: 'nai-text-sm',
            attr: { style: 'font-weight: 700; padding: 8px 12px; border-bottom: 1px solid var(--nai-color-border-soft); background: var(--nai-color-surface);' },
        });
        const body = card.createDiv({ cls: 'nai-card-body' });

        const grid = body.createDiv({ cls: 'nai-flex nai-flex-wrap', attr: { style: 'gap: 8px; margin-bottom: 8px;' } });

        // Workflow
        const wfWrap = grid.createDiv({ attr: { style: 'flex: 1; min-width: 140px;' } });
        wfWrap.createEl('div', { text: 'Workflow', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        new DropdownComponent(wfWrap)
            .addOptions({
                standard: 'Chat',
                retrieval: 'Retrieval',
                'semantic-sort': 'Sort',
                'multi-topic': 'Multi-Topic',
            })
            .setValue(s.ragWorkflow || 'standard')
            .onChange(async v => { s.ragWorkflow = v as RagWorkflow; await this.plugin.saveSettings(); })
            .selectEl.style.width = '100%';

        // Retrieval mode
        const rmWrap = grid.createDiv({ attr: { style: 'flex: 1; min-width: 140px;' } });
        rmWrap.createEl('div', { text: 'Retrieval mode', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        new DropdownComponent(rmWrap)
            .addOptions({ chunks: 'Chunks', sections: 'Sections' })
            .setValue(s.ragRetrievalMode || 'chunks')
            .onChange(async v => { s.ragRetrievalMode = v as RetrievalMode; await this.plugin.saveSettings(); })
            .selectEl.style.width = '100%';

        // Citations
        const citeWrap = grid.createDiv({ attr: { style: 'flex: 1; min-width: 140px;' } });
        citeWrap.createEl('div', { text: 'Citations', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        new DropdownComponent(citeWrap)
            .addOptions({ header: 'Header', 'nearest-wikilink': 'Nearest Wikilink', 'file-link': 'File Link' })
            .setValue(s.ragCitationStyle || 'header')
            .onChange(async v => { s.ragCitationStyle = v as RagCitationStyle; await this.plugin.saveSettings(); })
            .selectEl.style.width = '100%';

        // Search scope
        const scopeRow = body.createDiv({ cls: 'nai-flex nai-gap-2', attr: { style: 'margin-bottom: 8px;' } });
        new DropdownComponent(scopeRow)
            .addOptions({ global: 'Global Vault', local: 'Current Note', folder: 'Folder' })
            .setValue(s.ragScope || 'global')
            .onChange(async v => { s.ragScope = v as RagScope; await this.plugin.saveSettings(); });
        if (s.ragScope === 'folder') {
            new TextComponent(scopeRow)
                .setPlaceholder('Path/To/Folder')
                .setValue(s.fixedInputs?.folder || '')
                .onChange(v => {
                    if (!s.fixedInputs) s.fixedInputs = {};
                    s.fixedInputs['folder'] = v;
                    this.tab.debouncedSave?.();
                })
                .inputEl.style.flex = '1';
        }

        // Max batches
        const sliderWrap = body.createDiv({ attr: { style: 'margin-top: 8px;' } });
        const sh = sliderWrap.createDiv({ cls: 'nai-flex nai-justify-between nai-text-xs nai-text-muted' });
        sh.createSpan({ text: 'Max batches' });
        const sv = sh.createSpan({ text: String(s.ragMaxBatches || 5) });
        new SliderComponent(sliderWrap)
            .setLimits(1, 50, 1)
            .setValue(s.ragMaxBatches || 5)
            .onChange(async v => { s.ragMaxBatches = v; sv.innerText = String(v); await this.plugin.saveSettings(); })
            .sliderEl.style.width = '100%';
    }

    private renderAdvancedStrip(host: HTMLElement, s: PromptSetting): void {
        // Provider + Model override
        const pm = host.createDiv({ cls: 'nai-flex nai-flex-wrap', attr: { style: 'gap: 10px;' } });

        const provWrap = pm.createDiv({ attr: { style: 'flex: 1; min-width: 160px;' } });
        provWrap.createEl('div', { text: 'Provider override', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const provDd = new DropdownComponent(provWrap).addOption('', 'Default provider');
        const labels = getProviderLabels();
        for (const p of PROVIDERS) provDd.addOption(p.id, labels[p.id] || p.id);
        provDd.setValue(s.providerOverride || '').selectEl.style.width = '100%';

        const modelWrap = pm.createDiv({ attr: { style: 'flex: 1; min-width: 160px;' } });
        modelWrap.createEl('div', { text: 'Model override', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const modelHost = modelWrap.createDiv();

        const renderModel = async () => {
            modelHost.empty();
            const dd = new DropdownComponent(modelHost).addOption('', 'Default model');
            dd.selectEl.style.width = '100%';
            const eff = (s.providerOverride || this.plugin.settings.apiProvider) as ChatProvider;
            const models = await this.tab.getChatModels(eff);
            models.forEach(m => dd.addOption(m.id, m.name));
            if (s.model && !models.find(m => m.id === s.model)) dd.addOption(s.model, `${s.model} (manual)`);
            dd.setValue(s.model || '');
            dd.onChange(async v => { s.model = v || undefined; await this.plugin.saveSettings(); });
        };

        provDd.onChange(async v => {
            s.providerOverride = (v as ChatProvider) || undefined;
            s.model = undefined;
            await this.plugin.saveSettings();
            renderModel();
        });
        renderModel();

        // Temperature
        const tempWrap = host.createDiv({ attr: { style: 'margin-top: 10px;' } });
        tempWrap.createEl('div', { text: `Temperature (${(s.temperature ?? 0.5).toFixed(2)})`, cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const tempSlider = tempWrap.createEl('input', { attr: { type: 'range', min: '0', max: '2', step: '0.05', value: String(s.temperature ?? 0.5) } });
        tempSlider.style.width = '100%';
        tempSlider.onchange = async () => {
            s.temperature = Number(parseFloat(tempSlider.value).toFixed(2));
            await this.plugin.saveSettings();
        };

        // Batch overrides (Advanced)
        const batchWrap = host.createDiv({ attr: { style: 'margin-top: 10px;' } });
        batchWrap.createEl('div', { text: 'Batch overrides', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const bGrid = batchWrap.createDiv({ cls: 'nai-flex nai-flex-wrap', attr: { style: 'gap: 8px;' } });

        const sizeWrap = bGrid.createDiv({ attr: { style: 'flex: 1; min-width: 120px;' } });
        sizeWrap.createEl('div', { text: s.customBatchSize && s.customBatchSize > 0 ? `Batch size (${s.customBatchSize})` : 'Batch size (global)', cls: 'nai-text-xs nai-text-muted' });
        new SliderComponent(sizeWrap)
            .setLimits(0, 20000, 200)
            .setValue(s.customBatchSize || 0)
            .setDynamicTooltip()
            .onChange(async v => { s.customBatchSize = v; await this.plugin.saveSettings(); })
            .sliderEl.style.width = '100%';

        const stratWrap = bGrid.createDiv({ attr: { style: 'flex: 1; min-width: 120px;' } });
        stratWrap.createEl('div', { text: 'Batching strategy', cls: 'nai-text-xs nai-text-muted' });
        new DropdownComponent(stratWrap)
            .addOptions({ auto: 'Авто (размер)', heading: 'По заголовкам' })
            .setValue(s.batchStrategy || 'auto')
            .onChange(async v => { s.batchStrategy = v as any; await this.plugin.saveSettings(); })
            .selectEl.style.width = '100%';

        // Context log (Advanced)
        const clWrap = host.createDiv({ attr: { style: 'margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--nai-color-border);' } });
        const clRow = clWrap.createDiv({ cls: 'nai-flex nai-justify-between nai-items-center' });
        clRow.createEl('span', { text: 'Context log (narrative memory)', cls: 'nai-text-sm' });
        const clToggle = new ToggleComponent(clRow)
            .setValue(s.useContextLog ?? false);
        const clDeps = clWrap.createDiv({ attr: { style: 'margin-top: 8px;' } });

        const refreshClDeps = () => {
            clDeps.empty();
            if (!(s.useContextLog)) return;

            clDeps.createEl('div', {
                text: 'Rolling summary of processed batches — for long retellings, translation, or analysis. Each batch result is summarized and fed into the next batch to maintain narrative continuity.',
                cls: 'nai-text-xs nai-text-muted',
                attr: { style: 'margin-bottom: 8px; line-height: 1.5;' },
            });

            // Log size slider
            const logSizeWrap = clDeps.createDiv();
            logSizeWrap.createEl('div', { text: `Log size limit (${s.contextLogMaxChars ?? 600} chars)`, cls: 'nai-text-xs nai-text-muted' });
            new SliderComponent(logSizeWrap)
                .setLimits(100, 2000, 50)
                .setValue(s.contextLogMaxChars ?? 600)
                .setDynamicTooltip()
                .onChange(async v => { s.contextLogMaxChars = v; await this.plugin.saveSettings(); })
                .sliderEl.style.width = '100%';

            // Summary prompt — editable textarea showing current value (or default)
            const sumWrap = clDeps.createDiv({ attr: { style: 'margin-top: 10px;' } });
            sumWrap.createEl('div', {
                text: 'Summary prompt — инструкция для суммаризации каждого батча',
                cls: 'nai-text-xs nai-text-muted',
                attr: { style: 'font-weight: 600; margin-bottom: 4px;' },
            });
            sumWrap.createEl('div', {
                text: 'Используйте {{result}} для подстановки результата батча. Пусто — встроенный промпт по умолчанию.',
                cls: 'nai-text-xs nai-text-muted',
                attr: { style: 'margin-bottom: 6px; font-style: italic;' },
            });
            const sumTa = new TextAreaComponent(sumWrap)
                .setPlaceholder('Summarize the following in 2-3 sentences, preserving key facts:\n\n{{result}}')
                .setValue(s.contextLogSummaryPrompt || '');
            sumTa.inputEl.style.width = '100%';
            sumTa.inputEl.rows = 4;
            sumTa.inputEl.style.fontFamily = 'var(--nai-font-mono)';
            sumTa.inputEl.style.fontSize = '11px';
            sumTa.inputEl.style.lineHeight = '1.4';
            sumTa.onChange(v => { s.contextLogSummaryPrompt = v || undefined; this.tab.debouncedSave?.(); });
        };

        clToggle.onChange(async v => {
            s.useContextLog = v;
            await this.plugin.saveSettings();
            refreshClDeps();
        });
        refreshClDeps();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Chip helper — delegates to the shared component (components/Chip.ts).
    // Kept as a thin method so all existing call sites (RAG / Reasoning /
    // Preview / Библиотекарь / Agent) stay unchanged.
    // ═══════════════════════════════════════════════════════════════════════

    private chip(
        host: HTMLElement,
        label: string,
        getOn: () => boolean,
        setOn: (on: boolean) => Promise<void>,
        tooltip?: string,
    ): void {
        createChip(host, { label, getOn, setOn, tooltip });
    }
}

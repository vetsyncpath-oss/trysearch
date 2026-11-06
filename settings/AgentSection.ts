/**
 * AgentSection.ts — v3 (merged)
 *
 * Contains: AgentSection + TroubleshootingSection.
 * Merged from: sections/AgentSection.ts + sections/TroubleshootingSection.ts
 */

import { Modal,
    Setting, Notice, ButtonComponent, TextComponent, TextAreaComponent, SliderComponent,
    TFile, TFolder, normalizePath,
} from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type { ChainConfiguration } from '../types';
import { DEFAULT_SETTINGS, DEFAULT_AGENT_SYSTEM_RULES, resolveAllowModifications } from '../types';
import {
    Card, InfoBox, normalizeLevel, type SettingsLevel,
    OnboardingModal,
} from './SettingsBase';


// ═══════════════════════════════════════════════════════════════════════════
//  AgentSection
// ═══════════════════════════════════════════════════════════════════════════
/**
 * sections/AgentSection.ts
 *
 * Agent tab (separated from Библиотекарь in v2).
 *
 * Contents:
 *   - Warning banner (vault-modifying module)
 *   - Behavior (Basic) — maxSteps, allowModifications, read-only tools list
 *   - Agent-marked prompts (Advanced) — обозреть и быстро редактировать
 *     промпты с runnableBy=['agent'], с кнопкой Quick Cook
 *   - Memory & tools (Advanced) — memoryFolder/SummaryFile/DetailFile,
 *     enablePromptTools, allowPromptCreation, enableCustomTools,
 *     customToolsFolder, loaded tools count
 *   - Technical — systemPromptOverride, vault structure snapshot
 */


export class AgentSection {
    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: {
            activeTab: string;
            display: () => void;
            debouncedSave?: (delay?: number) => void;
            clearModelCache?: () => void;
            resolveAgentMemoryPaths: () => { folder: string; summaryPath: string; detailPath: string };
            resolveCustomToolsFolder: () => string;
            extractHeadingSection: (text: string, heading: string) => string | null;
            updateHeadingSection: (text: string, heading: string, content: string, mode: 'replace' | 'append' | 'prepend') => string;
            generateAsciiTree: (folder: TFolder, currentDepth: number, maxDepth: number) => string;
            openQuickCook?: (promptId: string, promptName: string, initialText?: string, onCompose?: (recipe: string) => Promise<void>) => void;
        },
    ) {}

    static readonly TAB = {
        id: 'agent',
        label: 'Агент',
        icon: '🤖',
    };

    render(el: HTMLElement): void {
        const a = this.plugin.settings.agentSettings;

        // ── Warning banner (vault-modifying module) ──────────
        // [P2.1-3 FIX / audit] Banner ранее говорил "14 инструментами" —
        // но readOnlyTools.length = 13. Динамический description ниже (строка 114)
        // уже использовал ${readOnlyTools.length}, но статичный banner нет.
        // Синхронизировано: 14 → 13.
        InfoBox.warning(el,
            'Модуль может изменять ваше хранилище',
            'Агент способен создавать, редактировать и удалять заметки, запускать команды и обращаться к другим плагинам. <strong>Используйте его только если понимаете, что делаете.</strong> В режиме read-only (по умолчанию) агент ограничен 13 инструментами только для чтения. Trigger-срабатывания через Библиотекарь всегда read-only, если явно не включена запись.'
        );

        // ── Behavior (Basic) ─────────────────────────────────
        Card.builder(el)
            .title('Поведение')
            .level('basic')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Максимум шагов')
                    .setDesc('Ограничение цикла рассуждений. По умолчанию: 10.')
                    .addSlider(s => s
                        .setLimits(3, 30, 1)
                        .setValue(a.maxSteps || 10)
                        .setDynamicTooltip()
                        .onChange(async v => {
                            a.maxSteps = v;
                            this.tab.debouncedSave?.();
                        }));

                new Setting(body)
                    .setName('Разрешить изменения')
                    .setDesc('Разрешает агенту создавать, дополнять и удалять заметки. Включайте осознанно.')
                    .addToggle(t => t
                        // [P2.1-5 FIX] fallback изменён с true на false — safe by default.
                        // [D1 / audit F9] Дефолт читается через resolveAllowModifications (SSOT) —
                        // та же функция, что и в рантайме AgentManager. Раньше UI и рантайм
                        // имели разные дефолты (`?? false` vs `?? true`).
                        .setValue(resolveAllowModifications(this.plugin.settings))
                        .onChange(async v => {
                            a.allowModifications = v;
                            await this.plugin.saveSettings();
                        }));

                // [P2.1-3 FIX] Раньше description говорил "14 tools ... and 2 more" (=16),
                // а массив содержал 13 — triple contradiction. Приведено к реальной
                // длине массива (13 tools). Если список изменится — обновить и description.
                const readOnlyTools = [
                    'read_note', 'read_frontmatter', 'read_specific_section',
                    'read_agent_memory', 'get_agent_memory_paths',
                    'search_filenames', 'search_vault_tags',
                    'list_files', 'get_folder_tree', 'get_tag_taxonomy',
                    'get_property_schema', 'search_mentions', 'search_library',
                ];
                new Setting(body)
                    .setName('Инструменты только для чтения')
                    .setDesc(`${readOnlyTools.length} tools available when allowModifications=false: ${readOnlyTools.join(', ')}.`)
                    .addButton(b => b
                        .setButtonText('Список')
                        .onClick(() => {
                            new Notice(`Read-only tools (${readOnlyTools.length}):\n${readOnlyTools.join('\n')}`, 10000);
                        }));
            })
            .build();

        // ── Agent-marked prompts (Advanced) ─────────────────
        this.renderAgentMarkedPrompts(el, 'advanced');

        // ── Memory & tools (Advanced) ────────────────────────
        Card.builder(el)
            .title('Память и инструменты')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Папка памяти')
                    .setDesc('Где агент хранит файлы сводной и детальной памяти.')
                    .addText(t => t
                        .setPlaceholder('Agent')
                        .setValue(a.memoryFolder || 'Agent')
                        .onChange(async v => {
                            a.memoryFolder = v.trim() || 'Agent';
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Файл сводки')
                    .addText(t => t
                        .setPlaceholder('Agent Memory Summary.md')
                        .setValue(a.memorySummaryFile || 'Agent Memory Summary.md')
                        .onChange(async v => {
                            a.memorySummaryFile = v.trim() || 'Agent Memory Summary.md';
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Файл деталей')
                    .addText(t => t
                        .setPlaceholder('Agent Memory.md')
                        .setValue(a.memoryDetailFile || 'Agent Memory.md')
                        .onChange(async v => {
                            a.memoryDetailFile = v.trim() || 'Agent Memory.md';
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Запуск промптов')
                    .setDesc('Агент может запускать сохранённые промпты через инструмент run_saved_prompt.')
                    .addToggle(t => t
                        .setValue(a.enablePromptTools ?? true)
                        .onChange(async v => {
                            a.enablePromptTools = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Создание промптов')
                    .setDesc('Агент может создавать новые промпты через инструмент create_custom_prompt.')
                    .addToggle(t => t
                        .setValue(a.allowPromptCreation ?? false)
                        .onChange(async v => {
                            a.allowPromptCreation = v;
                            await this.plugin.saveSettings();
                        }));

                // [D2 / audit F10] UI-писатель для enrichContextMaxChars. Раньше поле
                // существовало в типе и дефолтах, но не имело UI — а EnrichFlow читал
                // несуществующее enrichMaxChars, т.е. настройка не работала ни через UI, ни через код.
                new Setting(body)
                    .setName('Лимит контекста enrich')
                    .setDesc('Максимум символов контекста беседы для обогащения. По умолчанию: 50000.')
                    .addText(t => t
                        .setPlaceholder('50000')
                        .setValue(String(a.enrichContextMaxChars ?? 50000))
                        .onChange(async v => {
                            const n = parseInt(v.trim(), 10);
                            a.enrichContextMaxChars = Number.isFinite(n) && n > 0 ? n : 50000;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Папка инструментов')
                    .setDesc('Загружать инструменты агента из JSON-файлов в папке.')
                    .addToggle(t => t
                        .setValue(a.enableCustomTools ?? true)
                        .onChange(async v => {
                            a.enableCustomTools = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Папка с инструментами')
                    .setDesc('JSON-спецификации инструментов загружаются из этой папки.')
                    .addText(t => t
                        .setPlaceholder('Agent/Tools')
                        .setValue(this.tab.resolveCustomToolsFolder())
                        .onChange(async v => {
                            a.customToolsFolder = v.trim();
                            await this.plugin.saveSettings();
                        }));

                // Loaded tools count + ensure folder + create example
                // [v1.2 / Phase 7.3] Fetch count on render (async). Previously:
                // button showed "Обновить" initially, count only after click.
                // Now: shows "Загрузка..." initially, replaces with count after
                // async fetch completes. User sees count immediately on tab open.
                new Setting(body)
                    .setName('Загружено инструментов')
                    .setDesc('Количество спецификаций инструментов, загруженных из папки.')
                    .addButton(b => {
                        b.setButtonText('Загрузка...');
                        // Async fetch on render — non-blocking, updates button text
                        // when count is available.
                        void this.countCustomTools().then(count => {
                            b.setButtonText(`${count} tools loaded`);
                        }).catch(() => {
                            b.setButtonText('0 tools loaded');
                        });
                        b.onClick(async () => {
                            const count = await this.countCustomTools();
                            b.setButtonText(`${count} tools loaded`);
                        });
                    })
                    .addButton(b => b
                        .setButtonText('Создать папку')
                        .onClick(async () => {
                            const path = this.tab.resolveCustomToolsFolder();
                            const folder = this.app.vault.getAbstractFileByPath(path);
                            if (!folder) {
                                await this.app.vault.createFolder(path);
                                new Notice(`Created ${path}`);
                            } else {
                                new Notice(`Folder exists: ${path}`);
                            }
                        }))
                    .addButton(b => b
                        .setButtonText('Создать пример')
                        .onClick(async () => {
                            await this.createExampleTool();
                        }));
            })
            .build();

        // ── Technical ────────────────────────────────────────
        Card.builder(el)
            .title('Системные правила')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Правила, которые агент добавляет поверх библиотечного system prompt. Пусто — встроенные правила по умолчанию.')
            .body(body => {
                body.createEl('div', {
                    text: 'Эти правила добавляются ПОСЛЕ персоны и правил библиотекаря. Они определяют поведение агента: инструменты, память, верификацию действий.',
                    cls: 'nai-text-xs nai-text-muted',
                    attr: { style: 'margin-bottom: 8px; line-height: 1.5;' },
                });

                const rulesTa = new TextAreaComponent(body);
                rulesTa.inputEl.style.width = '100%';
                rulesTa.inputEl.style.fontFamily = 'var(--nai-font-mono)';
                rulesTa.inputEl.style.fontSize = '11px';
                rulesTa.inputEl.style.lineHeight = '1.4';
                rulesTa.inputEl.rows = 12;
                rulesTa.inputEl.style.borderRadius = 'var(--nai-radius-sm)';
                rulesTa.inputEl.style.padding = '8px';

                // Show default rules if override is empty
                const currentRules = a.systemPromptOverride || '';
                rulesTa.setValue(currentRules);
                rulesTa.setPlaceholder('Пусто — использовать правила по умолчанию (см. ниже)');

                // Show default rules as reference
                const defaultHint = body.createDiv({ attr: { style: 'margin-top: 6px; font-size: 10px; color: var(--nai-color-text-faint);' } });
                defaultHint.createEl('span', { text: 'Правила по умолчанию: ' });
                const showDefault = defaultHint.createEl('a', { text: 'показать', attr: { href: '#', style: 'cursor: pointer;' } });
                const defaultBox = body.createDiv({ attr: { style: 'display: none; margin-top: 6px; padding: 8px; background: var(--nai-color-bg); border: 1px solid var(--nai-color-border-soft); border-radius: var(--nai-radius-sm); font-family: var(--nai-font-mono); font-size: 10px; white-space: pre-wrap; max-height: 200px; overflow-y: auto;' } });
                // [P2.1-2 FIX] Раньше здесь был placeholder '[v2 DEFAULT_AGENT_SYSTEM_RULES — см. types.ts]'.
                // Теперь импортируем и показываем реальные правила.
                defaultBox.setText(DEFAULT_AGENT_SYSTEM_RULES);
                showDefault.onclick = (e) => {
                    e.preventDefault();
                    if (defaultBox.style.display === 'none') {
                        defaultBox.style.display = '';
                        showDefault.setText('скрыть');
                    } else {
                        defaultBox.style.display = 'none';
                        showDefault.setText('показать');
                    }
                };

                rulesTa.onChange(async v => {
                    a.systemPromptOverride = v.trim() || undefined;
                    await this.plugin.saveSettings();
                });

                new ButtonComponent(body)
                    .setButtonText('Сбросить к умолчанию')
                    .setWarning()
                    .onClick(async () => {
                        a.systemPromptOverride = undefined;
                        rulesTa.setValue('');
                        await this.plugin.saveSettings();
                        new Notice('Системные правила сброшены к умолчанию');
                    })
                    .buttonEl.addClass('nai-btn');

                new Setting(body)
                    .setName('Снимок структуры хранилища')
                    .setDesc('Сохраняет ASCII-дерево хранилища в Agent Memory.md под заголовком «Vault Structure». Помогает агенту ориентироваться.')
                    .addText(t => {
                        t.setPlaceholder('/');
                        t.setValue('/');
                        t.inputEl.style.minWidth = '80px';
                    })
                    .addSlider(s => s
                        .setLimits(1, 6, 1)
                        .setValue(3)
                        .setDynamicTooltip())
                    .addButton(b => b
                        .setButtonText('Снимок')
                        .onClick(() => {
                            const rootInput = body.querySelector('input[placeholder="/"]') as HTMLInputElement;
                            const slider = body.querySelector('input[type="range"]') as HTMLInputElement;
                            const root = rootInput?.value || '/';
                            const depth = parseInt(slider?.value || '3', 10);
                            void this.snapshotVaultStructure(root, depth);
                        }));
            })
            .build();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Agent-marked prompts (with Quick Cook button)
    // ═══════════════════════════════════════════════════════════════════════

    private renderAgentMarkedPrompts(el: HTMLElement, level: SettingsLevel): void {
        const card = Card.builder(el)
            .title('Промпты для агента')
            .level(level)
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                InfoBox.create(body, {
                    text: 'Это промпты с <code>runnableBy: [\'agent\']</code> — агент может запускать их через <code>run_saved_prompt</code> инструмент. Чтобы отметить новый промпт — откройте его в Промптах и включите чип «Agent».',
                    variant: 'info',
                });

                const customPrompts = this.plugin.settings.customPrompts || [];
                const agentPrompts = customPrompts.filter((p: any) =>
                    Array.isArray(p.runnableBy) && p.runnableBy.includes('agent')
                );

                if (agentPrompts.length === 0) {
                    body.createDiv({ cls: 'nai-empty-state', }, el => {
                        el.createEl('div', { cls: 'nai-empty-state-icon', text: '🤖' });
                        el.createEl('div', { cls: 'nai-empty-state-title', text: 'Нет промптов для агента' });
                        el.createEl('div', { cls: 'nai-empty-state-desc', text: 'Откройте Промпты → выберите команду → включите чип «Agent» в секции Automation.' });
                    });
                } else {
                    agentPrompts.forEach((p: any, idx: number) => {
                        const item = body.createDiv({ cls: 'nai-prompt-item' });

                        item.createEl('div', { cls: 'nai-prompt-item-icon', text: String(idx + 1) });

                        const name = item.createDiv({ cls: 'nai-prompt-item-name' });
                        name.createEl('div', { cls: 'nai-prompt-item-title', text: p.name || p.id });
                        const meta = name.createEl('div', { cls: 'nai-prompt-item-meta' });
                        meta.createEl('code', { text: p.id });
                        meta.appendText(` · destination: ${p.outputDestination} · RAG: ${p.useEmbeddings ? 'on' : 'off'} · temp ${p.temperature ?? 0.5}`);
                        if (p.companionDefault) {
                            meta.appendText(' · ★ default');
                        }

                        const actions = item.createDiv({ cls: 'nai-prompt-item-actions' });
                        new ButtonComponent(actions)
                            .setButtonText('Редактировать')
                            .onClick(() => {
                                this.tab.activeTab = 'prompts';
                                this.tab.display();
                            })
                            .buttonEl.addClass('nai-btn');

                        new ButtonComponent(actions)
                            .setButtonText('🍳 Quick Cook')
                            .setCta()
                            .onClick(() => {
                                if (this.tab.openQuickCook) {
                                    // [P2.0-6 FIX] Раньше передавали только 2 аргумента (p.id, p.name),
                                    // без initialText и onCompose — recipe молча терялась при "compose".
                                    // Теперь передаём p.prompt как initialText и onCompose, который
                                    // сохраняет результат обратно в промпт (как в PromptsSection.ts:651-655).
                                    this.tab.openQuickCook(p.id, p.name, p.prompt || '', async (recipe: string) => {
                                        p.prompt = recipe;
                                        await this.plugin.saveSettings();
                                        this.tab.display();
                                    });
                                } else {
                                    new Notice('Quick Cook not available');
                                }
                            })
                            .buttonEl.addClass('nai-btn', 'is-cta');
                    });
                }

                // Quick Cook explanation teaser
                const qcTeaser = body.createDiv({ cls: 'nai-info-box is-info', attr: { style: 'margin-top: 12px;' } });
                qcTeaser.createEl('span', { text: '🍳' });
                const qcBody = qcTeaser.createDiv();
                qcBody.style.flex = '1';
                qcBody.createEl('div', {
                    text: 'Quick Cook',
                    cls: 'nai-info-box-label',
                });
                qcBody.createEl('div', {
                    text: 'Модуль для расширенного создания команд. Комбинируйте промпт-паттерны, назначайте переменные и фиксированные входы, тестируйте на реальном выделении перед сохранением. Рекомендуется главным образом для агента.',
                    cls: 'nai-text-sm',
                    attr: { style: 'color: var(--nai-color-text);' },
                });
            })
            .build();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Helpers
    // ═══════════════════════════════════════════════════════════════════════

    private get app() { return (this.plugin as any).app; }

    private async countCustomTools(): Promise<number> {
        try {
            const path = this.tab.resolveCustomToolsFolder();
            const folder = this.app.vault.getAbstractFileByPath(path);
            if (!(folder instanceof TFolder)) return 0;
            let count = 0;
            for (const child of folder.children) {
                if (child instanceof TFile && child.extension === 'json') count++;
            }
            return count;
        } catch { return 0; }
    }

    private async createExampleTool(): Promise<void> {
        const path = this.tab.resolveCustomToolsFolder();
        const folder = this.app.vault.getAbstractFileByPath(path);
        if (!folder) await this.app.vault.createFolder(path);

        const filePath = normalizePath(`${path}/example-tool.json`);
        if (this.app.vault.getAbstractFileByPath(filePath)) {
            new Notice('Example tool already exists.');
            return;
        }
        const payload = {
            tools: [{
                name: 'summarize_text',
                description: 'Summarize the provided text.',
                prompt: 'Summarize the following text:\n\n{{input_text}}',
                parameters: {
                    type: 'object',
                    properties: { input_text: { type: 'string', description: 'Text to summarize' } },
                    required: ['input_text'],
                },
            }],
        };
        await this.app.vault.create(filePath, JSON.stringify(payload, null, 2));
        new Notice(`Created ${filePath}`);
    }

    private async snapshotVaultStructure(root: string, depth: number): Promise<void> {
        const startPath = root === '/' ? '' : root;
        const folder = this.app.vault.getAbstractFileByPath(startPath);
        if (!folder || !(folder instanceof TFolder)) {
            new Notice(`Folder not found: ${root}`);
            return;
        }
        const tree = this.tab.generateAsciiTree(folder, 0, depth);
        const summary = tree.split('\n').slice(0, 30).join('\n');

        const paths = this.tab.resolveAgentMemoryPaths();
        if (!this.app.vault.getAbstractFileByPath(paths.folder)) {
            await this.app.vault.createFolder(paths.folder);
        }
        if (!this.app.vault.getAbstractFileByPath(paths.detailPath)) {
            await this.app.vault.create(paths.detailPath, '# Agent Memory\n');
        }
        if (!this.app.vault.getAbstractFileByPath(paths.summaryPath)) {
            await this.app.vault.create(paths.summaryPath, '# Agent Memory Summary\n');
        }

        const detailFile = this.app.vault.getAbstractFileByPath(paths.detailPath) as TFile;
        const summaryFile = this.app.vault.getAbstractFileByPath(paths.summaryPath) as TFile;

        await this.app.vault.process(detailFile, (data) =>
            this.tab.updateHeadingSection(data, 'Vault Structure', `Root: ${root}\n\n${tree}`, 'replace')
        );
        await this.app.vault.process(summaryFile, (data) =>
            this.tab.updateHeadingSection(data, 'Vault Structure', `Root: ${root}\n\n${summary}`, 'replace')
        );

        new Notice('Vault structure snapshot saved to agent memory.');
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  TroubleshootingSection
// ═══════════════════════════════════════════════════════════════════════════
/**
 * sections/TroubleshootingSection.ts
 *
 * Troubleshooting tab (was "Advanced" in v1, renamed for clarity).
 *
 * Contents:
 *   - settingsLevel (Basic, always visible) — progressive disclosure gate
 *   - maxInputChars (Advanced)
 *   - requestTimeout (Advanced)
 *   - debugMode (Technical)
 *   - Clear model cache button (Technical)
 *   - Reset all settings to defaults (Technical, danger zone)
 */


export class TroubleshootingSection {
    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: { display: () => void; debouncedSave?: (delay?: number) => void; clearModelCache?: () => void },
    ) {}

    static readonly TAB = {
        id: 'troubleshooting',
        label: 'Диагностика',
        icon: '🛠',
    };

    render(el: HTMLElement): void {
        const s = this.plugin.settings as any;

        // [v1.2 / Phase 2.4] Removed duplicate LevelSelector card.
        // Previously: this card showed a LevelSelector INSIDE the Troubleshooting
        // tab, duplicating the top-level LevelSelector in SettingsTab.ts:217.
        // User saw two level selectors consecutively — confusing.
        // Now: only the top-level selector (rendered for all tabs except Prompts)
        // controls the level. Troubleshooting tab starts directly with "Лимиты".

        // ── Limits (Advanced) ─────────────────────────────────
        Card.builder(el)
            .title('Лимиты')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Максимум символов')
                    .setDesc('Безопасный лимит символов на запрос. Используется командами и пакетной обработкой.')
                    .addSlider(sl => sl
                        .setLimits(100, 20000, 100)
                        .setValue(s.maxInputChars)
                        .setDynamicTooltip()
                        .onChange(async v => {
                            s.maxInputChars = v;
                            this.tab.debouncedSave?.();
                        }));

                new Setting(body)
                    .setName('Таймаут запроса (сек)')
                    .setDesc('HTTP-таймаут для API. Локальные провайдеры (Ollama) могут требовать больше времени.')
                    .addText(t => t
                        .setValue(String(s.requestTimeout ?? 60))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            if (!isNaN(n) && n > 0) {
                                s.requestTimeout = n;
                                await this.plugin.saveSettings();
                            }
                        }));
            })
            .build();

        // ── Debug (Technical) ─────────────────────────────────
        // [v1.2 / Phase 2.2] Card title was "Системные правила" — duplicated the
        // real "Системные правила" card in AgentSection.ts:233. Renamed to "Отладка"
        // to match the actual content (debug toggle) and avoid confusion.
        Card.builder(el)
            .title('Отладка')
            .level('technical')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Режим отладки')
                    .setDesc('Подробное логирование в консоль браузера (F12 → Console). Показывает: лимиты library gather, обнаружение обрезки, попадания/промахи prompt cache DeepSeek, извлечение PDF (заголовки, блоки, пропущенные элементы). Полезно для диагностики проблем «library обрывает страницу».')
                    .addToggle(t => t
                        .setValue(s.debugMode)
                        .onChange(async v => {
                            s.debugMode = v;
                            await this.plugin.saveSettings();
                            new Notice(v ? '🐛 Debug mode ON — open Console (F12)' : 'Debug mode OFF', 3000);
                            if (v) console.log('[Debug] debugMode enabled. Logs will appear here.');
                        }));
            })
            .build();

        // ── Troubleshooting actions (Technical) ──────────────
        Card.builder(el)
            .title('Действия')
            .level('technical')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Очистить кэш моделей')
                    .setDesc('Принудительно обновить списки моделей от провайдеров. Используйте если выпадающий список показывает устаревшие данные.')
                    .addButton(b => b
                        .setButtonText('Очистить')
                        .setWarning()
                        .onClick(() => {
                            // Clear model cache via context method (fixes #5)
                            this.tab.clearModelCache?.();
                            new Notice('Model cache cleared');
                            this.tab.display();
                        }));

                // [v1.2 / Phase 7.2] Onboarding replay button.
                // Previously: OnboardingModal fired once (_v2OnboardingShown flag),
                // no way to replay. Users who skipped couldn't revisit.
                // Now: button resets flag + shows modal again.
                new Setting(body)
                    .setName('Показать онбординг')
                    .setDesc('Запустить онбординг-модал заново — обзор возможностей плагина.')
                    .addButton(b => b
                        .setButtonText('Показать')
                        .onClick(() => {
                            (this.plugin.settings as any)._v2OnboardingShown = false;
                            void this.plugin.saveSettings();
                            OnboardingModal.showIfFirstRun(this.plugin.app, this.plugin);
                        }));

                new Setting(body)
                    .setName('Сбросить все настройки')
                    .setDesc('⚠ Danger zone. Resets ALL settings to factory defaults. Your API keys, custom prompts, and archive will be lost. Consider exporting the archive first.')
                    .addButton(b => b
                        .setButtonText('Сбросить всё')
                        .setWarning()
                        .onClick(async () => {
                            if (!confirm('Reset ALL settings to defaults? This will:\n\n• Clear all API keys\n• Delete all custom prompts\n• Reset all preferences\n\nThis cannot be undone. Consider exporting your archive first.')) return;
                            this.plugin.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
                            await this.plugin.saveSettings();
                            new Notice('All settings reset to defaults');
                            this.tab.display();
                        }));
            })
            .build();
    }
}

/**
 * LibrarianSection.ts — v3 (merged)
 *
 * Contains: ChatSection + LibrarianSection.
 */

import {
    Setting, Notice, ButtonComponent, TextAreaComponent, TextComponent, DropdownComponent,
    ToggleComponent, Modal, App,
} from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type { OrchestratorTrigger, CompanionSettings } from '../types';
import { 
    DEFAULT_COMPANION_SETTINGS, DEFAULT_PROMPT_TEMPLATES,
    DEFAULT_AI_AVATAR,
} from '../types';
import {
    Card, InfoBox, normalizeLevel, type SettingsLevel,
} from './SettingsBase';
import { renderAssistantIcon, normalizeEmoji, pngFileToIconDataUrl, isValidPngDataUrl } from '../types/assistantIcon';
import { getAvatarOptions, normalizeAvatarValue } from '../types/avatars';
// [R3.3] REMOVED: EnrichPresetEditor, normalizeEnrichPresetConfig — moved to PromptsSection.ts.
// [R2.3] REMOVED: PROMPT_MODULES, DEFAULT_PROMPT_MODULE_CONFIG, normalizePromptModuleConfig,
// MODULE_BODIES, DomainModuleEditor, PromptModuleConfig — all moved to PromptsSection.ts.


// ═══════════════════════════════════════════════════════════════════════════
//  ChatSection
// ═══════════════════════════════════════════════════════════════════════════

export class ChatSection {
    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: { activeTab: string; display: () => void; debouncedSave?: (delay?: number) => void; clearModelCache?: () => void },
    ) {}

    /** Tab metadata for SettingsTab tab bar. */
    static readonly TAB = {
        id: 'chat',
        label: 'Чат',
        icon: '💬',
    };

    /**
     * [ВОЛНА 14 / UI-ЧЕРДАК] Live-применение тумблеров «чердака» к открытым
     * чат-вьюхам — без переоткрытия вкладки. View type — литерал
     * 'ai-chat-view' (= VIEW_TYPE_CHAT из chat/ChatView): модуль чата сюда
     * НЕ импортируем — иначе Settings потянули бы весь граф ChatView
     * (обратной зависимости chat→settings нет, но граф тяжёлый).
     * Вызов идемпотентен: ChatView.applyAtticVisibility просто перечитывает
     * настройки; если чат не открыт — тихо no-op.
     */
    private applyAtticToOpenChats(): void {
        try {
            const workspace = (this.plugin as any).app?.workspace;
            if (!workspace?.getLeavesOfType) return;
            for (const leaf of workspace.getLeavesOfType('ai-chat-view')) {
                const view = (leaf as any)?.view;
                if (view && typeof view.applyAtticVisibility === 'function') {
                    view.applyAtticVisibility();
                }
            }
        } catch {
            // Чат не открыт / workspace недоступен — молча.
        }
    }

    /**
     * [ASSISTANT-ICON / AI-AVATAR-CUSTOM] Общие контролы «иконка»: поле эмодзи +
     * кнопки «PNG…» / «Убрать PNG». Работают с парой ключей в settings
     * (assistantIcon* для имени, aiAvatarCustom* для кастомного аватара).
     * После любого изменения: сохранение → onChanged() (локальные превью) →
     * применение к открытым чатам.
     */
    private addIconInputs(
        setting: Setting,
        s: any,
        keys: { emoji: string; png: string },
        onChanged: () => void,
    ): void {
        const apply = async () => {
            await this.plugin.saveSettings();
            onChanged();
            this.applyAtticToOpenChats();
        };
        let removePngBtn: ButtonComponent | null = null;

        setting.addText(t => {
            t.setPlaceholder('🙂')
                .setValue(s[keys.emoji] ?? '')
                .onChange(async v => {
                    s[keys.emoji] = normalizeEmoji(v);
                    await apply();
                });
            t.inputEl.style.width = '4.5em';
            t.inputEl.style.textAlign = 'center';
            t.inputEl.setAttribute('aria-label', 'Эмодзи');
            // Поле хранит один символ: после ввода приводим текст к нормализованному.
            t.inputEl.addEventListener('blur', () => t.setValue(s[keys.emoji] ?? ''));
        });

        const fileInput = setting.controlEl.createEl('input', {
            attr: { type: 'file', accept: 'image/png,.png', style: 'display:none' },
        });
        fileInput.addEventListener('change', async () => {
            const file = fileInput.files?.[0];
            fileInput.value = '';   // позволяет выбрать тот же файл повторно
            if (!file) return;
            try {
                s[keys.png] = await pngFileToIconDataUrl(file);
                removePngBtn?.setDisabled(false);
                await apply();
                new Notice('PNG-иконка загружена');
            } catch (e) {
                new Notice(`Иконка не загружена: ${(e as Error)?.message ?? e}`);
            }
        });
        setting.addButton(b => b
            .setButtonText('PNG…')
            .setTooltip('Выбрать PNG-файл (лучше с прозрачным фоном)')
            .onClick(() => fileInput.click()));
        setting.addButton(b => {
            removePngBtn = b;
            b.setButtonText('Убрать PNG')
                .setDisabled(!isValidPngDataUrl(s[keys.png]))
                .onClick(async () => {
                    s[keys.png] = '';
                    b.setDisabled(true);
                    await apply();
                });
        });
    }

    render(el: HTMLElement): void {
        const s = this.plugin.settings as any;

        // ── Chat behavior (Basic) ─────────────────────────────
        Card.builder(el)
            .title('Поведение чата')
            .level('basic')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Подтверждение очистки чата')
                    .setDesc('Показывать диалог подтверждения перед очисткой чата. Выключите для мгновенной очистки.')
                    .addToggle(t => t
                        .setValue(s.confirmClearChat ?? false)
                        .onChange(async v => {
                            s.confirmClearChat = v;
                            await this.plugin.saveSettings();
                        }));

                // ── AI Avatar ──────────
                // [AVATARS] Список = «лицо» плагина (default) + стандартные эмодзи +
                // «Кастомный». Кастомный — обычный пункт: выбор стандартных не блокируется.
                new Setting(body)
                    .setName('Аватар ИИ')
                    .setDesc('Аватар в сообщениях ИИ и в панели чата. По умолчанию — «лицо» плагина (Vetriever). Пункт «Кастомный» берёт вашу иконку (настройка ниже); если она не задана — показывается лицо плагина.')
                    .addDropdown(d => {
                        for (const opt of getAvatarOptions()) d.addOption(opt.value, opt.label);
                        d.setValue(normalizeAvatarValue(s.aiAvatar));   // удалённый пункт (напр. 🤖) → default
                        d.onChange(async v => {
                            s.aiAvatar = v;
                            await this.plugin.saveSettings();
                            this.applyAtticToOpenChats();
                        });
                    });

                // [AVATARS] Иконка для пункта «Кастомный»: та же, что у имени, или отдельная.
                new Setting(body)
                    .setName('Иконка для «Кастомного» аватара')
                    .setDesc('Откуда брать картинку для пункта «Кастомный»: иконка ассистента (задаётся у имени) или отдельная иконка — PNG с прозрачным фоном либо эмодзи.')
                    .addDropdown(d => {
                        d.addOption('other', 'Отдельная иконка');
                        d.addOption('same', 'Иконка ассистента');
                        d.setValue(s.aiAvatarCustomSource ?? 'other');
                        d.onChange(async v => {
                            s.aiAvatarCustomSource = v;
                            await this.plugin.saveSettings();
                            syncAvatarOtherVisibility();
                            this.applyAtticToOpenChats();
                        });
                    });

                const avatarOtherSetting = new Setting(body)
                    .setName('Отдельная иконка аватара')
                    .setDesc('PNG приоритетнее эмодзи; PNG будет уменьшен до 128 px с сохранением прозрачности.');
                const avatarPreviewEl = createSpan({ cls: 'nai-assistant-icon nai-assistant-icon--setting' });
                avatarOtherSetting.nameEl.prepend(avatarPreviewEl);
                const refreshAvatarPreview = () => renderAssistantIcon(avatarPreviewEl, {
                    assistantIconEmoji: s.aiAvatarCustomEmoji,
                    assistantIconPng: s.aiAvatarCustomPng,
                });
                refreshAvatarPreview();
                this.addIconInputs(avatarOtherSetting, s,
                    { emoji: 'aiAvatarCustomEmoji', png: 'aiAvatarCustomPng' },
                    () => refreshAvatarPreview());
                const syncAvatarOtherVisibility = () => {
                    avatarOtherSetting.settingEl.style.display =
                        (s.aiAvatarCustomSource ?? 'other') === 'other' ? '' : 'none';
                };
                syncAvatarOtherVisibility();

                // [v1.2 / Phase 4.2] Имя ассистента — moved from Библиотека & RAG tab.
                // Grouped with avatar (both control sidetab header appearance).
                // [ВОЛНА 14 / UI-ИМЯ] Имя теперь и в UI-строках чата: тултип и
                // нотисы кнопки библиотекаря, заголовок ПКМ-меню, советы —
                // вместо хардкода «Библиотекарь».
                // [ASSISTANT-ICON] Превью иконки стоит прямо перед именем.
                // ВАЖНО: setName() делает setText() и стирает дочерние узлы nameEl —
                // поэтому превью вставляется ПОСЛЕ setName/setDesc.
                const nameSetting = new Setting(body)
                    .setName('Имя ассистента')
                    .setDesc('Имя в заголовке sidetab (вкладки Obsidian), тултипах и уведомлениях чата. По умолчанию: «AI Assistant». Заголовок внутри чата обновляется сразу; название вкладки Obsidian — после переоткрытия; тултипы/уведомления — при следующей пересборке чата.')
                    .addText(text => text
                        .setPlaceholder('AI Assistant')
                        .setValue(s.assistantName ?? 'AI Assistant')
                        .onChange(async v => {
                            s.assistantName = v.trim() || 'AI Assistant';
                            await this.plugin.saveSettings();
                            this.applyAtticToOpenChats();
                        }));
                const namePreviewEl = createSpan({ cls: 'nai-assistant-icon nai-assistant-icon--setting' });
                nameSetting.nameEl.prepend(namePreviewEl);
                const refreshIconPreview = () => renderAssistantIcon(namePreviewEl, s);
                refreshIconPreview();

                // [ASSISTANT-ICON] Иконка ассистента: эмодзи ИЛИ PNG (прозрачный фон).
                // PNG приоритетнее эмодзи. Применяется к открытым чатам сразу.
                const iconSetting = new Setting(body)
                    .setName('Иконка ассистента')
                    .setDesc('Показывается слева от имени в настройках и в заголовке чата (desktop). Эмодзи — одна иконка в поле; PNG — загрузите файл (лучше с прозрачным фоном, будет уменьшен до 128 px). Если заданы оба — используется PNG. Пусто — без иконки.');
                this.addIconInputs(iconSetting, s,
                    { emoji: 'assistantIconEmoji', png: 'assistantIconPng' },
                    () => refreshIconPreview());
            })
            .build();

        // ── Attic chat (Basic) — [ВОЛНА 14 / UI-ЧЕРДАК] ──────────────
        Card.builder(el)
            .title('Чердак чата')
            .level('basic')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Показ элементов «чердака» — верхней панели чата. Применяется к открытым чатам сразу; состояние (выбранная модель, команда, режим агента) не сбрасывается — повторное включение возвращает всё как было.')
            .body(body => {
                new Setting(body)
                    .setName('Выбор модели')
                    .setDesc('Селектор модели: desktop — строка над сообщениями, mobile — кнопка 🖥 в шапке. Выключите, если всегда используете модель по умолчанию (вкладка «Модели»).')
                    .addToggle(t => t
                        .setValue(s.chatShowModelSelector ?? true)
                        .onChange(async v => {
                            s.chatShowModelSelector = v;
                            await this.plugin.saveSettings();
                            this.applyAtticToOpenChats();
                        }));

                new Setting(body)
                    .setName('Команды')
                    .setDesc('Выпадающий список команд (Custom Prompt, Summarize…) в верхней панели. Слэш-подстановка «/» в поле ввода остаётся доступной всегда — независимо от тумблера.')
                    .addToggle(t => t
                        .setValue(s.chatShowCommands ?? true)
                        .onChange(async v => {
                            s.chatShowCommands = v;
                            await this.plugin.saveSettings();
                            this.applyAtticToOpenChats();
                        }));

                new Setting(body)
                    .setName('Кнопка агента')
                    .setDesc('Кнопка 🤖 переключения в режим агента в шапке чата (desktop). Сам агент и его настройки (вкладка «Агент») не затрагиваются.')
                    .addToggle(t => t
                        .setValue(s.chatShowAgentButton ?? true)
                        .onChange(async v => {
                            s.chatShowAgentButton = v;
                            await this.plugin.saveSettings();
                            this.applyAtticToOpenChats();
                        }));

                new Setting(body)
                    .setName('Кнопка «RAG по базе»')
                    .setDesc('Кнопка 🌐 в панели тогглов чата: вооружает RAG (embeddings по всей базе) для СЛЕДУЮЩЕГО запроса. По умолчанию выключена — RAG это крайняя мера. При скрытии кнопки вооружение снимается; сам RAG и его настройки (вкладка «Провайдеры») не затрагиваются.')
                    .addToggle(t => t
                        .setValue(s.chatShowRagButton ?? false)
                        .onChange(async v => {
                            s.chatShowRagButton = v;
                            await this.plugin.saveSettings();
                            this.applyAtticToOpenChats();
                        }));
            })
            .build();

        // ── Pinned models reference (Basic) ──────────────────
        Card.builder(el)
            .title('Закреплённые модели')
            .level('basic')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Модели с быстрым доступом, закреплённые в выпадающем списке чата.')
            .body(body => {
                const pinned = s.pinnedModels || [];
                if (pinned.length === 0) {
                    body.createEl('div', {
                        text: 'Нет закреплённых моделей. Закрепите модели из выпадающего списка в чате (иконка pin рядом с моделью).',
                        cls: 'nai-text-sm nai-text-muted',
                        attr: { style: 'font-style: italic; padding: 8px 0;' },
                    });
                } else {
                    const list = body.createDiv({ cls: 'nai-flex nai-flex-col nai-gap-1' });
                    for (const modelId of pinned) {
                        list.createEl('div', {
                            text: modelId,
                            cls: 'nai-text-sm nai-text-mono',
                            attr: { style: 'padding: 4px 8px; background: var(--nai-color-surface); border-radius: var(--nai-radius-sm);' },
                        });
                    }
                }

                new Setting(body)
                    .setName('Управление моделями')
                    .setDesc('Открыть вкладку «Модели» для просмотра и редактирования закреплённых моделей.')
                    .addButton(b => b
                        .setButtonText('→ Модели')
                        .onClick(() => {
                            this.tab.activeTab = 'models';
                            this.tab.display();
                        }));
            })
            .build();
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  LibrarianSection
// ═══════════════════════════════════════════════════════════════════════════

export class LibrarianSection {
    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: { activeTab: string; display: () => void; debouncedSave?: (delay?: number) => void; clearModelCache?: () => void },
    ) {}

    static readonly TAB = {
        id: 'librarian',
        label: 'Библиотекарь',
        icon: '📖',
    };

    render(el: HTMLElement): void {
        const s = this.plugin.settings as any;
        if (!s.companion) s.companion = { ...DEFAULT_COMPANION_SETTINGS };
        const c: CompanionSettings = s.companion;

        if (!s.promptTemplates) {
            s.promptTemplates = JSON.parse(JSON.stringify(DEFAULT_PROMPT_TEMPLATES));
        }
        const pt: any = s.promptTemplates;

        // ── Persona & reply mode (Basic) ─────────────────────
        Card.builder(el)
            .title('Персона и режим ответов')
            .level('basic')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Персона')
                    .setDesc('Голос библиотекаря — тон и роль в ответах и фоновых фактах. Пусто → «Библиотекарь» по умолчанию. Для лучшего результата используйте конкретные названия (мастоцитома, дексаметазон) — библиотекарь ищет в первую очередь по оглавлениям книг. Intent detection: запрос «чем лечить X» автоматически добавляет subsubject «лечение» для поиска секции Treatment.')
                    .addTextArea(t => t
                        .setPlaceholder('e.g. assistant for my library; brief, on-topic')
                        .setValue(s.companionPersona || '')
                        .onChange(async v => {
                            s.companionPersona = v;
                            this.tab.debouncedSave?.();
                        }));

                new Setting(body)
                    .setName('Режим ответов')
                    .setDesc('«Строгий» — только факты из найденного отрывка, честно говорит «в найденном отрывке нет информации» если факта нет. «Расширенный» — факты из отрывка + может дополнять из общих знаний с пометкой «вне найденного отрывка». Стиль общения (формальный/живой) задаётся персоной выше.')
                    .addDropdown(d => d
                        .addOption('strict', 'Строгий (только библиотека)')
                        .addOption('companion', 'Расширенный (библиотека + общие знания)')
                        .setValue(s.groundingMode || 'strict')
                        .onChange(async v => {
                            s.groundingMode = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Фоновые факты — главный тумблер')
                    .setDesc('Фоновые факты при чтении заметок (через триггеры). По умолчанию выключено.')
                    .addToggle(t => t
                        .setValue(c.enabled)
                        .onChange(async v => {
                            c.enabled = v;
                            await this.saveCompanion();
                        }));
            })
            .build();

        // ── Ambient facts details (Advanced) ─────────────────
        Card.builder(el)
            .title('Фоновые факты — детали')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Режим факта')
                    .setDesc('structural — без токенов (упоминания/обратные ссылки/теги/литература; факты библиотеки приоритизированы по релевантности через class-based weighting, top-match). llm — одна короткая фраза от модели библиотекаря.')
                    .addDropdown(d => d
                        .addOption('structural', 'structural (no tokens)')
                        .addOption('llm', 'LLM phrase')
                        .setValue(c.mode)
                        .onChange(async v => {
                            c.mode = v;
                            await this.saveCompanion();
                            this.tab.display();
                        }));

                if (c.mode === 'llm') {
                    new Setting(body)
                        .setName('Инструкция для LLM')
                        .setDesc('Что именно просить. Пусто → встроенный «один факт». Тон/роль — из персоны выше.')
                        .addTextArea(t => {
                            t.setPlaceholder('Formulate one short fact…')
                                .setValue(c.userInstruction || '')
                                .onChange(async v => {
                                    c.userInstruction = v;
                                    this.tab.debouncedSave?.();
                                });
                            t.inputEl.rows = 2;
                            t.inputEl.style.width = '100%';
                        });

                    new Setting(body)
                        .setName('Температура')
                        .setDesc('Креативность LLM-факта (0–1).')
                        .addSlider(sl => sl
                            .setLimits(0, 1, 0.05)
                            .setValue(typeof c.temperature === 'number' ? c.temperature : 0.3)
                            .setDynamicTooltip()
                            .onChange(async v => {
                                c.temperature = Number(v.toFixed(2));
                                await this.saveCompanion();
                            }));
                }

                new Setting(body)
                    .setName('Канал по умолчанию')
                    .setDesc('Куда доставлять, если у триггера не задан канал.')
                    .addDropdown(d => d
                        .addOption('chat', 'chat')
                        .addOption('notice', 'notice')
                        .addOption('statusbar', 'status bar')
                        .setValue(c.channel)
                        .onChange(async v => {
                            c.channel = v;
                            await this.saveCompanion();
                        }));

                new Setting(body)
                    .setName('Кулдаун (мин)')
                    .setDesc('Минимум минут между автоматическими срабатываниями.')
                    .addText(t => t
                        .setValue(String(c.cooldownMinutes))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            if (!isNaN(n) && n >= 0) {
                                c.cooldownMinutes = n;
                                await this.saveCompanion();
                            }
                        }));

                new Setting(body)
                    .setName('Лимит в день')
                    .setDesc('Жёсткий потолок срабатываний за день.')
                    .addText(t => t
                        .setValue(String(c.maxPerDay))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            if (!isNaN(n) && n >= 0) {
                                c.maxPerDay = n;
                                await this.saveCompanion();
                            }
                        }));

                new Setting(body)
                    .setName('Тихие часы')
                    .setDesc('Окно «не беспокоить», напр. 22-8. Пусто → выключено.')
                    .addText(t => t
                        .setPlaceholder('22-8')
                        .setValue(c.quietHours ? `${c.quietHours[0]}-${c.quietHours[1]}` : '')
                        .onChange(async v => {
                            c.quietHours = this.parseQuietHours(v);
                            await this.saveCompanion();
                        }));
            })
            .build();

        // ── Triggers (Advanced, shared with Agent) ───────────
        Card.builder(el)
            .title('Триггеры (общие с агентом)')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Orchestrator triggers. Each trigger fires an action: fact (librarian, LLM), prompt (saved command, LLM), agent (LLM task), or message (static text, no LLM/tokens). Each trigger has its own budget (cooldown/maxPerDay/quietHours) — falls back to global companion settings.')
            .body(body => {
                // Safety notice
                InfoBox.safetyNotice(body);

                const triggersHost = body.createDiv();
                this.renderOrchestratorTriggers(triggersHost, c);
            })
            .build();

        // [R2.3] Дисциплинарные чеклисты MOVED to Prompts tab.
        // See PromptsSection.ts → renderDomainModules().
        // Sidebar group 'domain-modules' with deep-link per module.

        // [R3.3] Профили обогащения MOVED to Prompts tab.
        // See PromptsSection.ts → renderEnrichPresets().
        // Sidebar group 'enrich-presets' with deep-link per preset.

        // [v1.2 / Phase 5.3] "Librarian rules" card REMOVED — duplicate.
        // This card had two settings, both editable in Prompts tab → Templates:
        //   1. rulesCompanion → Prompts tab: Templates → Persona & Rules → "Rules (librarian mode)"
        //   2. summaryStructureNote → Prompts tab: Templates → Library → "Summary structure"
        // Canonical place for ALL prompt templates is the Prompts tab.
        // See PromptsSection.ts renderTemplates() for the single source of truth.

        // [BODY-SEARCH-CACHE v1.0] Persisted body search cache card.
        // Allows user to rebuild/clear cache, view status.
        this.renderBodySearchCacheCard(el);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // [BODY-SEARCH-CACHE v1.0] Body Search Cache card
    // ═══════════════════════════════════════════════════════════════════════
    private renderBodySearchCacheCard(el: HTMLElement): void {
        const cache = (this.plugin as any).bodySearchCache;
        if (!cache) return;

        Card.builder(el)
            .title('Кэш body search')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Персистентный кеш для поиска по переводам PDF. Ускоряет body search с 5-10 сек до 0.1-0.3 сек. Domain-independent — работает всегда, даже если domain не определён.')
            .body(body => {
                // Status display
                const statusEl = body.createDiv({ cls: 'body-search-cache-status' });
                const updateStatus = () => {
                    const s = cache.getStatus();
                    const lastBuilt = s.lastBuilt
                        ? new Date(s.lastBuilt).toLocaleString()
                        : 'никогда';
                    const sizeMB = (s.sizeBytes / 1024 / 1024).toFixed(2);
                    statusEl.empty();
                    statusEl.createEl('p', {
                        text: `Статус: ${s.ready ? '✅ Готов' : '⚠️ Не построен'}`,
                    });
                    statusEl.createEl('p', {
                        text: `Файлов в кеше: ${s.filesCount}`,
                    });
                    statusEl.createEl('p', {
                        text: `Последняя сборка: ${lastBuilt}`,
                    });
                    statusEl.createEl('p', {
                        text: `Размер: ${sizeMB} MB`,
                    });
                };
                updateStatus();

                // Progress container (hidden by default)
                const progressContainer = body.createDiv({ cls: 'body-search-cache-progress' });
                progressContainer.style.display = 'none';
                const progressLabel = progressContainer.createEl('p');
                const progressBar = progressContainer.createEl('progress', {
                    attr: { max: '100', value: '0' },
                });
                progressBar.style.width = '100%';
                const errorsList = progressContainer.createEl('div', { cls: 'errors' });

                // Buttons
                new Setting(body)
                    .setName('Управление кешем')
                    .setDesc('Перестроить или очистить кеш body search.')
                    .addButton(btn => {
                        btn.setButtonText('🔄 Перестроить')
                            .onClick(async () => {
                                if (!confirm('Перестроить кеш body search? Это может занять 1-5 минут в зависимости от размера vault.')) return;

                                btn.setDisabled(true);
                                btn.setButtonText('Сборка...');
                                progressContainer.style.display = 'block';

                                cache.onProgress = (progress: any) => {
                                    const pct = progress.total > 0
                                        ? (progress.processed / progress.total * 100)
                                        : 0;
                                    progressBar.setAttribute('value', String(pct));
                                    progressLabel.textContent =
                                        `Сборка: ${progress.processed}/${progress.total} (${pct.toFixed(1)}%) — ${progress.current}`;

                                    if (progress.errors.length > 0) {
                                        errorsList.empty();
                                        errorsList.createEl('p', {
                                            text: `Ошибки: ${progress.errors.length}`,
                                        });
                                        progress.errors.slice(-5).forEach((e: string) => {
                                            errorsList.createEl('div', {
                                                text: e,
                                                cls: 'error',
                                            });
                                        });
                                    }
                                };

                                try {
                                    await cache.rebuildAll(cache.onProgress);
                                    new Notice(`✅ Кеш перестроен: ${cache.getStatus().filesCount} файлов`);
                                } catch (e) {
                                    new Notice(`❌ Ошибка: ${e instanceof Error ? e.message : String(e)}`);
                                } finally {
                                    btn.setDisabled(false);
                                    btn.setButtonText('🔄 Перестроить');
                                    progressContainer.style.display = 'none';
                                    updateStatus();
                                }
                            });
                    })
                    .addButton(btn => {
                        btn.setButtonText('🗑 Очистить')
                            .onClick(async () => {
                                if (!confirm('Очистить кеш body search? Следующий поиск будет медленнее, пока кеш не перестроен.')) return;
                                await cache.clear();
                                updateStatus();
                                new Notice('🗑 Кеш очищен');
                            });
                    })
                    .addButton(btn => {
                        btn.setButtonText('⏹ Стоп')
                            .onClick(() => {
                                cache.abortBuild();
                                new Notice('⏹ Сборка остановлена');
                            });
                    });

                // Feature flag toggle
                new Setting(body)
                    .setName('Использовать кеш body search')
                    .setDesc('Если включено — body search использует персистентный кеш (быстрее). Если выключено — fallback на TranslationIndex (медленнее, но без кеша).')
                    .addToggle(toggle => {
                        const enabled = this.plugin.settings?.bodySearchCacheEnabled !== false; // [Ф1] типизировано
                        toggle.setValue(enabled);
                        toggle.onChange(async (value) => {
                            this.plugin.settings.bodySearchCacheEnabled = value; // [Ф1] типизировано
                            await this.plugin.saveSettings();
                            new Notice(value ? '✅ Кеш body search включён' : '⚠️ Кеш body search выключен');
                        });
                    });
            })
            .build();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Triggers renderer (shared with Agent via Orchestrator)
    // ═══════════════════════════════════════════════════════════════════════

    private renderOrchestratorTriggers(host: HTMLElement, c: CompanionSettings): void {
        host.empty();
        if (!Array.isArray(c.triggers)) c.triggers = [];

        const redraw = () => this.renderOrchestratorTriggers(host, c);

        c.triggers.forEach((t: OrchestratorTrigger, idx: number) => {
            const card = host.createDiv({ cls: 'nai-card', attr: { style: 'margin-bottom: 8px;' } });
            const head = card.createDiv({ cls: 'nai-card-head' });
            head.createEl('span', { text: `Trigger ${idx + 1}`, cls: 'nai-card-title' });

            new ToggleComponent(head)
                .setValue(t.enabled)
                .onChange(async v => { t.enabled = v; await this.saveCompanion(); });

            new DropdownComponent(head)
                .addOption('chatOpen', 'on chat open')
                .addOption('noteOpen', 'on note open')
                .addOption('interval', 'by interval')
                .addOption('folderWatch', 'on folder add')
                .setValue(t.kind)
                .onChange(async v => {
                    t.kind = v as OrchestratorTrigger['kind'];
                    await this.saveCompanion();
                    redraw();
                });

            new DropdownComponent(head)
                .addOption('fact', 'fact')
                .addOption('prompt', 'prompt')
                .addOption('agent', 'agent')
                .addOption('message', 'message')
                .setValue(t.action)
                .onChange(async v => {
                    t.action = v as OrchestratorTrigger['action'];
                    await this.saveCompanion();
                    redraw();
                });

            const delBtn = new ButtonComponent(head)
                .setIcon('trash-2')
                .setTooltip('Delete trigger')
                .onClick(async () => {
                    c.triggers.splice(idx, 1);
                    await this.saveCompanion();
                    redraw();
                });
            delBtn.buttonEl.style.color = 'var(--nai-color-text-muted)';

            const body = card.createDiv({ cls: 'nai-card-body' });

            new Setting(body)
                .setName('Канал')
                .addDropdown(d => d
                    .addOption('', '(default)')
                    .addOption('chat', 'chat')
                    .addOption('notice', 'notice')
                    .addOption('statusbar', 'status bar')
                    .setValue(t.channel || '')
                    .onChange(async v => {
                        t.channel = (v || undefined) as any;
                        await this.saveCompanion();
                    }));

            new Setting(body)
                .setName('Передать в чат')
                .setDesc('Результат становится продолжаемым сообщением в чате.')
                .addToggle(tg => tg
                    .setValue(!!t.handoffToChat)
                    .onChange(async v => { t.handoffToChat = v; await this.saveCompanion(); }));

            if (t.action === 'message') {
                // [MESSAGE-ACTION] Textarea for static message text.
                const msgSetting = new Setting(body)
                    .setName('Текст сообщения')
                    .setDesc('Статичный текст без LLM. Поддерживает плейсхолдеры: {{file}} (активная заметка), {{date}} (ГГГГ-ММ-ДД), {{time}} (ЧЧ:ММ).');
                msgSetting.addTextArea(ta => {
                    ta
                        .setPlaceholder('Здравствуйте! Я библиотекарь. Чем могу помочь?')
                        .setValue(t.message || '');
                    ta.inputEl.rows = 4;
                    ta.inputEl.style.width = '100%';
                    ta.onChange(async v => {
                        t.message = v;
                        await this.saveCompanion();
                    });
                });
                // [BUDGET-PER-TRIGGER] respectBudget toggle for message triggers.
                new Setting(body)
                    .setName('Уважать бюджет')
                    .setDesc('ВКЛ: message-триггер уважает cooldown/maxPerDay/quietHours (ниже). ВЫКЛ (default): срабатывает каждый раз без ограничений.')
                    .addToggle(tg => tg
                        .setValue(!!t.respectBudget)
                        .onChange(async v => { t.respectBudget = v; await this.saveCompanion(); }));
            }

            if (t.action === 'prompt' || t.action === 'agent') {
                const opts = this.promptsForAction(t.action);
                const ps = new Setting(body).setName('Промпт');
                if (opts.length === 0) {
                    ps.setDesc(`⚠ Нет промптов для "${t.action === 'agent' ? 'агента' : 'библиотекаря'}". Создайте новый промпт во вкладке Prompts и пометьте его чипом ${t.action === 'agent' ? 'Agent' : 'Библиотекарь'} в секции Automation.`);
                } else {
                    ps.addDropdown(d => {
                        d.addOption('', '— выберите промпт —');
                        opts.forEach(o => d.addOption(o.id, o.name));
                        d.setValue(t.promptId || '');
                        d.onChange(async v => { t.promptId = v || undefined; await this.saveCompanion(); });
                    });
                    ps.setDesc('Выберите промпт для запуска. Чтобы добавить новый — создайте его в Prompts и пометьте чипом Librarian или Agent.');
                }
                if (t.action === 'agent') {
                    new Setting(body)
                        .setName('Разрешить запись')
                        .setDesc('По умолчанию agent-триггеры только для чтения. Включайте осознанно.')
                        .addToggle(tg => tg
                            .setValue(!!t.allowWrite)
                            .onChange(async v => { t.allowWrite = v; await this.saveCompanion(); }));
                }
            }

            if (t.kind === 'noteOpen') {
                new Setting(body)
                    .setName('Фильтр по папке (опц.)')
                    .setDesc('Срабатывает только при открытии заметок в этой папке.')
                    .addText(tx => tx
                        .setPlaceholder('Path/To/Folder')
                        .setValue(t.noteFilter || '')
                        .onChange(async v => { t.noteFilter = v.trim() || undefined; await this.saveCompanion(); }));
            }

            if (t.kind === 'interval') {
                new Setting(body)
                    .setName('Интервал (мин)')
                    .addText(tx => tx
                        .setValue(String(t.intervalMinutes ?? 0))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            if (!isNaN(n) && n >= 0) { t.intervalMinutes = n; await this.saveCompanion(); }
                        }));
                new Setting(body)
                    .setName('Разброс ± (мин)')
                    .setDesc('Случайный разброс, чтобы срабатывания не были механическими.')
                    .addText(tx => tx
                        .setValue(String(t.jitterMinutes ?? 0))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            if (!isNaN(n) && n >= 0) { t.jitterMinutes = n; await this.saveCompanion(); }
                        }));
            }

            // [FOLDER-WATCH] Settings for folderWatch trigger kind.
            if (t.kind === 'folderWatch') {
                new Setting(body)
                    .setName('Папка для наблюдения')
                    .setDesc('Путь к папке (с trailing /). Срабатывает при создании файла в этой папке.')
                    .addText(tx => tx
                        .setPlaceholder('Patients/')
                        .setValue(t.folderFilter || '')
                        .onChange(async v => { t.folderFilter = v.trim() || undefined; await this.saveCompanion(); }));
                new Setting(body)
                    .setName('Типы файлов (опц.)')
                    .setDesc('Расширения через запятую. Default: md')
                    .addText(tx => tx
                        .setPlaceholder('md, txt')
                        .setValue((t.folderFileTypes ?? []).join(', '))
                        .onChange(async v => {
                            const types = v.split(',').map(s => s.trim().toLowerCase().replace(/^\./, '')).filter(s => s.length > 0);
                            t.folderFileTypes = types.length > 0 ? types : undefined;
                            await this.saveCompanion();
                        }));
            }

            // [BUDGET-PER-TRIGGER] Per-trigger budget settings.
            // Show for ALL triggers (message triggers see this only if respectBudget=true).
            if (t.action !== 'message' || t.respectBudget) {
                const budgetDesc = t.action === 'message'
                    ? 'Бюджет для message-триггера (уважается т.к. «Уважать бюджет» включено).'
                    : 'Пер-trigger бюджет. Поля пустые = наследует глобальные настройки companion.';
                body.createEl('p', { text: 'Бюджет', cls: 'nai-card-subtitle', attr: { style: 'margin-top: 8px; font-weight: 600;' } });

                new Setting(body)
                    .setName('Cooldown (мин)')
                    .setDesc(budgetDesc)
                    .addText(tx => tx
                        .setPlaceholder('(наследует)')
                        .setValue(t.cooldownMinutes != null ? String(t.cooldownMinutes) : '')
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            t.cooldownMinutes = !isNaN(n) && n >= 0 ? n : undefined;
                            await this.saveCompanion();
                        }));

                new Setting(body)
                    .setName('Макс. в день')
                    .addText(tx => tx
                        .setPlaceholder('(наследует)')
                        .setValue(t.maxPerDay != null ? String(t.maxPerDay) : '')
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            t.maxPerDay = !isNaN(n) && n >= 0 ? n : undefined;
                            await this.saveCompanion();
                        }));

                new Setting(body)
                    .setName('Тихие часы (ЧЧ-ЧЧ)')
                    .setDesc('Напр. 22-8. Пусто = наследует global.')
                    .addText(tx => tx
                        .setPlaceholder('(наследует)')
                        .setValue(t.quietHours ? `${t.quietHours[0]}-${t.quietHours[1]}` : '')
                        .onChange(async v => {
                            if (v.trim()) {
                                const qh = this.parseQuietHours(v);
                                t.quietHours = qh;
                            } else {
                                t.quietHours = undefined;
                            }
                            await this.saveCompanion();
                        }));
            }
        });

        new ButtonComponent(host)
            .setButtonText('+ Add trigger')
            .setCta()
            .onClick(async () => {
                c.triggers.push({ kind: 'noteOpen', enabled: true, action: 'fact' } as OrchestratorTrigger);
                await this.saveCompanion();
                redraw();
            })
            .buttonEl.addClass('nai-btn', 'is-cta');
    }

    private promptsForAction(action: OrchestratorTrigger['action']): { id: string; name: string }[] {
        const role = action === 'agent' ? 'agent' : 'librarian';
        return (this.plugin.settings.customPrompts || [])
            .filter((p: any) => p.id && Array.isArray(p.runnableBy) && p.runnableBy.includes(role))
            .map((p: any) => ({ id: p.id as string, name: p.name || p.id as string }));
    }

    private parseQuietHours(v: string): [number, number] | null {
        const m = v.trim().match(/^(\d{1,2})\s*[-–:]\s*(\d{1,2})$/);
        if (!m) return null;
        const clamp = (n: number) => Math.min(23, Math.max(0, n));
        return [clamp(parseInt(m[1], 10)), clamp(parseInt(m[2], 10))];
    }

    private async saveCompanion(): Promise<void> {
        await this.plugin.saveSettings();
        (this.plugin as any).orchestrator?.reconfigure?.();
    }

    // [R2.3] openTagEditorModal MOVED to PromptsSection.ts → openDomainTagEditor.
    // Tag picker with vault tag incremental search now lives in Prompts tab.

    private get app(): App { return (this.plugin as any).app; }
}

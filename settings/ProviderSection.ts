/**
 * ProviderSection.ts — v3 (merged)
 *
 * Contains: ModelsSection + LibraryRagSection.
 */

import {
    Setting, Notice, DropdownComponent, TextComponent, TextAreaComponent,
    SliderComponent,
} from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type {
    ChatProvider, EmbeddingProvider, ProviderSettingValues, ChatAdvancedSettings,
} from '../types';
import { DEFAULT_PDF_EXTRACTION_SETTINGS } from '../types';
import {
    Card, InfoBox, normalizeLevel, type SettingsLevel,
} from './SettingsBase';
import {
    PROVIDERS, getProviderCatalogEntry, getProviderLabels,
    getEmbeddingCapableProviderIds,
} from '../providers';

export class ModelsSection {
    /** Model cache — shared with other sections via the tab. */
    private modelCache: { [key: string]: { id: string, name: string }[] } = {};

    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: {
            activeTab: string;
            display: () => void;
            debouncedSave?: (delay?: number) => void;
            clearModelCache?: () => void;
            modelCache: { [key: string]: { id: string, name: string }[] };
            getChatModels: (provider?: ChatProvider) => Promise<{ id: string, name: string }[]>;
            renderProviderCredentials: (host: HTMLElement, provider: ChatProvider) => void;
        },
    ) {
        this.modelCache = tab.modelCache;
    }

    static readonly TAB = {
        id: 'models',
        label: 'Модели',
        icon: '⚡',
    };

    render(el: HTMLElement): void {
        const s = this.plugin.settings;
        const a = s.agentSettings;
        const c = (s as any).companion;
        const es = s.embeddingSettings;

        // ── 1. Main chat model (Basic) ───────────────────────
        this.renderModelCard(el, {
            title: 'Основная модель чата',
            level: 'basic',
            kind: 'chat',
            allowInherit: false,
            get: () => ({ provider: s.apiProvider, model: this.getProviderSettings(s.apiProvider).model }),
            set: async ({ provider, model }) => {
                if (provider && provider !== s.apiProvider) {
                    s.apiProvider = provider;
                    // [P2.1-4 FIX] Раньше: this.modelCache = {} — reassings LOCAL ref,
                    // но tab.modelCache (используется getChatModels) всё ещё указывает
                    // на старый объект → Refresh button silently fail после provider change.
                    // Теперь: mutation — очищаем все ключи в existing object, чтобы
                    // reference сохранился. Сравните со строками 101, 301 где delete
                    // используется корректно.
                    Object.keys(this.modelCache).forEach(k => delete this.modelCache[k]);
                    await this.plugin.saveSettings();
                    return;
                }
                this.getProviderSettings(s.apiProvider).model = model || '';
                await this.plugin.saveSettings();
            },
            // chatAdvanced is rendered inside this card (cross-cutting)
            advancedGet: () => s.chatAdvanced || { thinkingMode: 'auto' },
            advancedSet: async (v) => { s.chatAdvanced = v; await this.plugin.saveSettings(); },
        });

        // ── 2. Light / utility model (Advanced) ──────────────
        this.renderModelCard(el, {
            title: 'Лёгкая модель (фон)',
            desc: 'Cheap model for non-interactive background work (batch context-log compression, library rare-term aliasing, bilingual RU↔EN aliases). Empty → inherit main chat model.',
            level: 'advanced',
            kind: 'chat',
            allowInherit: true,
            inheritLabel: 'Inherit (main chat model)',
            get: () => ({ provider: s.utilityProvider, model: s.utilityModel }),
            set: async ({ provider, model }) => {
                s.utilityProvider = provider;
                s.utilityModel = model || '';
                await this.plugin.saveSettings();
            },
        });

        // ── 3. Embeddings model (Advanced) ───────────────────
        this.renderModelCard(el, {
            title: 'Модель эмбеддингов',
            level: 'advanced',
            kind: 'embed',
            allowInherit: false,
            get: () => ({ provider: es.provider as ChatProvider, model: es.model }),
            set: async ({ provider, model }) => {
                if (provider && provider !== (es.provider as ChatProvider)) {
                    es.provider = provider as EmbeddingProvider;
                    delete this.modelCache[`embed-${provider}`];
                    await this.plugin.saveSettings();
                    return;
                }
                es.model = model || '';
                await this.plugin.saveSettings();
            },
        });

        // Link to RAG settings
        const linkRow = el.createDiv({ cls: 'nai-text-sm nai-text-muted', attr: { style: 'margin: -8px 0 14px; padding-left: 2px;' } });
        const link = linkRow.createEl('a', { text: '→ Indexing and chunking in Library & RAG tab' });
        link.style.cursor = 'pointer';
        link.onclick = (e) => { e.preventDefault(); this.tab.activeTab = 'library'; this.tab.display(); };

        // ── 4. Agent model (Advanced) ────────────────────────
        this.renderModelCard(el, {
            title: 'Модель агента',
            desc: 'Empty → inherit main chat model.',
            level: 'advanced',
            kind: 'chat',
            allowInherit: true,
            inheritLabel: 'Inherit (main chat model)',
            get: () => ({ provider: a.agentProvider, model: a.agentModel || undefined }),
            set: async ({ provider, model }) => {
                a.agentProvider = provider;
                a.agentModel = model || '';
                await this.plugin.saveSettings();
            },
        });

        // ── 5. Librarian (companion) model (Advanced) ────────
        this.renderModelCard(el, {
            title: 'Модель библиотекаря (фоновые факты)',
            desc: 'Model for ambient facts. Empty → inherit main chat model.',
            level: 'advanced',
            kind: 'chat',
            allowInherit: true,
            inheritLabel: 'Inherit (main chat model)',
            get: () => ({ provider: c.factProvider, model: c.factModel }),
            set: async ({ provider, model }) => {
                c.factProvider = provider;
                c.factModel = model || '';
                await this.plugin.saveSettings();
                (this.plugin as any).orchestrator?.reconfigure?.();
            },
        });

        // ── 6. Pinned models checklist (Advanced) ───────────
        this.renderPinnedModelsCard(el, 'advanced');

        // ── 7. defaultModel (Technical) ──────────────────────
        Card.builder(el)
            .title('Модель по умолчанию (fallback)')
            .level('technical')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Модель последнего резерва, если никакая другая не указана. Цепочка: запрошенная → override режима → дефолт провайдера → эта → дефолт каталога.')
            .body(body => {
                new Setting(body)
                    .setName('ID модели по умолчанию')
                    .setDesc('Пусто → дефолт каталога для провайдера.')
                    .addText(t => t
                        .setValue(s.defaultModel || '')
                        .setPlaceholder('e.g. openai/gpt-4o-mini')
                        .onChange(async v => {
                            s.defaultModel = v.trim();
                            await this.plugin.saveSettings();
                        }));
            })
            .build();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Model card renderer (unified — used 5 times above)
    // ═══════════════════════════════════════════════════════════════════════

    private renderModelCard(
        el: HTMLElement,
        opts: {
            title: string;
            desc?: string;
            level: SettingsLevel;
            kind: 'chat' | 'embed';
            allowInherit?: boolean;
            inheritLabel?: string;
            get: () => { provider?: ChatProvider; model?: string };
            set: (v: { provider?: ChatProvider; model?: string }) => Promise<void>;
            advancedGet?: () => ChatAdvancedSettings;
            advancedSet?: (v: ChatAdvancedSettings) => Promise<void>;
        },
    ): void {
        const card = Card.builder(el)
            .title(opts.title)
            .level(opts.level)
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc(opts.desc)
            .body(body => {
                this.renderModelCardInternals(body, opts);
            })
            .build();

        // If advancedGet/Set provided, render chatAdvanced section inside the card body
        if (opts.advancedGet && opts.advancedSet) {
            const adv = card.body.createEl('details', { cls: 'nai-subsection', attr: { style: 'margin-top: 12px;' } });
            adv.createEl('summary', {
                text: '⚙ Advanced generation settings (thinking mode, temperature, etc.)',
                cls: 'nai-text-sm nai-text-muted',
                attr: { style: 'cursor: pointer; padding: 6px 0; user-select: none;' },
            });

            const advBody = adv.createDiv({ attr: { style: 'padding: 8px 0 4px;' } });

            // Cross-cutting InfoBox
            InfoBox.appliesTo(advBody, 'Chat + Agent + Commands',
                'Librarian uses its own temperature. Embeddings unaffected.');

            this.renderChatAdvancedFields(advBody, opts.advancedGet, opts.advancedSet);
        }
    }

    private renderModelCardInternals(
        body: HTMLElement,
        opts: {
            kind: 'chat' | 'embed';
            allowInherit?: boolean;
            inheritLabel?: string;
            get: () => { provider?: ChatProvider; model?: string };
            set: (v: { provider?: ChatProvider; model?: string }) => Promise<void>;
        },
    ): void {
        const inheritLabel = opts.inheritLabel || 'Inherit (main chat)';
        let providerList: ChatProvider[];
        if (opts.kind === 'embed') {
            providerList = getEmbeddingCapableProviderIds() as ChatProvider[];
        } else {
            providerList = PROVIDERS.map(p => p.id as ChatProvider);
        }
        const providerLabels = getProviderLabels();

        // ── Provider + Model grid ────────────────────────────
        const grid = body.createDiv({ cls: 'nai-flex', attr: { style: 'gap: 10px; align-items: end;' } });

        // Provider dropdown
        const provWrap = grid.createDiv({ attr: { style: 'flex: 1;' } });
        provWrap.createEl('div', { text: 'Провайдер', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const provDd = new DropdownComponent(provWrap);
        if (opts.allowInherit) provDd.addOption('', inheritLabel);
        providerList.forEach(p => provDd.addOption(p, providerLabels[p] || p));
        provDd.setValue(opts.get().provider || '');
        provDd.selectEl.style.width = '100%';

        // Model dropdown + text input
        const modelWrap = grid.createDiv({ attr: { style: 'flex: 1;' } });
        modelWrap.createEl('div', { text: 'Модель', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const modelHost = modelWrap.createDiv();

        // ── Credentials host ──────────────────────────────────
        const credsHost = body.createDiv({ attr: { style: 'margin-top: 12px;' } });

        // ── Notes host ────────────────────────────────────────
        const notesHost = body.createDiv({ attr: { style: 'margin-top: 6px;' } });

        const effectiveProvider = (): ChatProvider =>
            (opts.get().provider || this.plugin.settings.apiProvider) as ChatProvider;

        const refreshCreds = () => {
            const cur = opts.get();
            if (opts.allowInherit && !cur.provider) {
                credsHost.empty();
                credsHost.createEl('div', {
                    text: 'Provider and API key inherited from main chat model.',
                    cls: 'nai-text-sm nai-text-muted',
                });
                return;
            }
            this.tab.renderProviderCredentials(credsHost, effectiveProvider());
        };

        const refreshModel = async () => {
            modelHost.empty();
            const cur = opts.get();
            const eff = effectiveProvider();
            const entry = getProviderCatalogEntry(eff);

            // Text input for manual model id
            const textRow = modelHost.createDiv({ attr: { style: 'display: flex; gap: 6px; align-items: end;' } });
            const textCol = textRow.createDiv({ attr: { style: 'flex: 1 1 auto;' } });
            const textInput = new TextComponent(textCol)
                .setPlaceholder(entry?.defaultChatModel || 'model-id')
                .setValue(cur.model || '')
                .onChange(v => {
                    void opts.set({ provider: cur.provider, model: v.trim() || undefined });
                });
            textInput.inputEl.style.width = '100%';

            // Refresh button
            if (entry && !entry.requiresEndpoint) {
                const refreshBtn = textRow.createEl('button', { text: '↻', attr: { title: 'Refresh model list' } });
                refreshBtn.addClass('nai-btn');
                refreshBtn.style.padding = '4px 10px';
                refreshBtn.onclick = (e) => {
                    e.preventDefault();
                    delete this.modelCache[`${opts.kind}-${eff}`];
                    refreshBtn.textContent = '…';
                    void refreshModelInternal(true).finally(() => {
                        setTimeout(() => { refreshBtn.textContent = '↻'; }, 300);
                    });
                };
            }

            // Dropdown
            const ddHost = modelHost.createDiv({ attr: { style: 'margin-top: 8px;' } });
            const dd = new DropdownComponent(ddHost);
            dd.selectEl.style.width = '100%';
            dd.setDisabled(true).addOption('', 'Loading models…');

            const refreshModelInternal = async (forceRefresh: boolean) => {
                const models = await this.tab.getChatModels(eff);
                dd.selectEl.empty();
                dd.addOption('', opts.allowInherit ? inheritLabel : '(enter manually above)');

                const popularIds = new Set(entry?.popularModels?.map(m => m.id) || []);
                const inPopular = models.filter(m => popularIds.has(m.id));
                const others = models.filter(m => !popularIds.has(m.id));

                if (inPopular.length > 0) {
                    const grp = dd.selectEl.createEl('optgroup');
                    grp.label = 'Popular';
                    inPopular.forEach(m => grp.createEl('option', { text: m.name, value: m.id }));
                }
                if (others.length > 0) {
                    const grp = dd.selectEl.createEl('optgroup');
                    grp.label = `All (${others.length})`;
                    others.forEach(m => grp.createEl('option', { text: m.name, value: m.id }));
                }

                const curNow = opts.get();
                if (curNow.model) {
                    const exists = Array.from(dd.selectEl.options).some(o => o.value === curNow.model);
                    dd.setValue(exists ? curNow.model : '');
                } else {
                    dd.setValue('');
                }

                dd.setDisabled(false).onChange(async v => {
                    await opts.set({ provider: curNow.provider, model: v || undefined });
                    textInput.setValue(v || '');
                });
            };

            void refreshModelInternal(false);
        };

        provDd.onChange(async v => {
            await opts.set({ provider: (v || undefined) as ChatProvider | undefined, model: undefined });
            refreshCreds();
            void refreshModel();
        });

        refreshCreds();
        void refreshModel();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // chatAdvanced fields (cross-cutting generation params)
    // ═══════════════════════════════════════════════════════════════════════

    private renderChatAdvancedFields(
        body: HTMLElement,
        get: () => ChatAdvancedSettings,
        set: (v: ChatAdvancedSettings) => Promise<void>,
    ): void {
        const update = (patch: Partial<ChatAdvancedSettings>) => {
            void set({ ...get(), ...patch });
        };

        const labelStyle = 'font-size: 10px; font-weight: 600; color: var(--nai-color-text-muted); margin-bottom: 3px;';

        // ── Thinking mode (Advanced) ─────────────────────────
        const thinkWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        thinkWrap.createEl('div', { text: 'Thinking mode', attr: { style: labelStyle } });
        thinkWrap.createEl('div', {
            text: 'auto — model decides. on — extended thinking (Anthropic/Gemini/OpenRouter/OpenAI o-series). off — concise answers only.',
            cls: 'nai-text-xs nai-text-muted',
            attr: { style: 'margin-bottom: 4px;' },
        });
        const thinkDd = new DropdownComponent(thinkWrap)
            .addOption('auto', 'Авто (по умолчанию)')
            .addOption('on', 'Вкл — extended thinking')
            .addOption('off', 'Выкл — кратко')
            .setValue(get().thinkingMode || 'auto');
        thinkDd.selectEl.style.width = '100%';
        thinkDd.onChange(async v => {
            update({ thinkingMode: v as 'auto' | 'on' | 'off' });
            await this.plugin.saveSettings();
        });

        // ── Thinking budget ──────────────────────────────────
        const budgetWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        budgetWrap.createEl('div', { text: 'Thinking budget (tokens)', attr: { style: labelStyle } });
        budgetWrap.createEl('div', {
            text: 'Anthropic: 1024–64000. Gemini: 0–24576. Only for thinking mode = on.',
            cls: 'nai-text-xs nai-text-muted',
            attr: { style: 'margin-bottom: 4px;' },
        });
        const budgetInput = new TextComponent(budgetWrap)
            .setPlaceholder('4096')
            .setValue(String(get().thinkingBudget ?? 4096));
        budgetInput.inputEl.style.width = '100%';
        budgetInput.onChange(async v => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n >= 0) { update({ thinkingBudget: n }); await this.plugin.saveSettings(); }
        });

        // ── Reasoning effort ─────────────────────────────────
        const effortWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        effortWrap.createEl('div', { text: 'Reasoning effort (OpenAI o-series, OpenRouter, Grok 4)', attr: { style: labelStyle } });
        const effortDd = new DropdownComponent(effortWrap)
            .addOption('minimal', 'minimal')
            .addOption('low', 'low')
            .addOption('medium', 'medium')
            .addOption('high', 'high')
            .setValue(get().reasoningEffort || 'medium');
        effortDd.selectEl.style.width = '100%';
        effortDd.onChange(async v => {
            update({ reasoningEffort: v as 'minimal' | 'low' | 'medium' | 'high' });
            await this.plugin.saveSettings();
        });

        // ── Temperature ──────────────────────────────────────
        const tempWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        tempWrap.createEl('div', { text: `Temperature (${get().temperature ?? 0.5})`, attr: { style: labelStyle } });
        const tempSlider = tempWrap.createEl('input', { attr: { type: 'range', min: '0', max: '2', step: '0.05', value: String(get().temperature ?? 0.5) } });
        tempSlider.style.width = '100%';
        tempSlider.onchange = async () => {
            const v = parseFloat(tempSlider.value);
            update({ temperature: v });
            await this.plugin.saveSettings();
        };

        // ── Max tokens ───────────────────────────────────────
        // [C2 / audit F5] Подпись честная: пусто/0 = поле max_tokens вообще не
        // ставится в теле запроса (безлимит/провайдер-дефолт). Кап принудительно
        // ставится только для Anthropic (API требует max_tokens) и reasoner-моделей
        // (maxTokensCapRequired в каталоге) — см. resolveMaxOutputTokens в providers.ts.
        const maxTokWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        maxTokWrap.createEl('div', { text: 'Max output tokens (0/пусто = без лимита; Anthropic и reasoner-модели — всегда с капом)', attr: { style: labelStyle } });
        const maxTokInput = new TextComponent(maxTokWrap)
            .setPlaceholder('4096')
            .setValue(String(get().maxTokens ?? 0));
        maxTokInput.inputEl.style.width = '100%';
        maxTokInput.onChange(async v => {
            const n = parseInt(v, 10);
            update({ maxTokens: (!isNaN(n) && n > 0) ? n : undefined });
            await this.plugin.saveSettings();
        });

        // Note: top_p, top_k, penalties, stop, response_format, seed
        // are Technical level — rendered only when settingsLevel === 'technical'.
        this.renderChatAdvancedTechnicalFields(body, get, set);
    }

    /**
     * Technical-level chatAdvanced fields (top_p, top_k, penalties, stop, response_format, seed).
     * Only rendered when settingsLevel === 'technical'.
     */
    private renderChatAdvancedTechnicalFields(
        body: HTMLElement,
        get: () => ChatAdvancedSettings,
        set: (v: ChatAdvancedSettings) => Promise<void>,
    ): void {
        // Check if technical level is active
        const currentLevel = normalizeLevel((this.plugin.settings as any).settingsLevel);
        if (currentLevel !== 'technical') return;

        const update = (patch: Partial<ChatAdvancedSettings>) => {
            void set({ ...get(), ...patch });
        };

        const labelStyle = 'font-size: 10px; font-weight: 600; color: var(--nai-color-text-muted); margin-bottom: 3px;';
        const sectionBreak = 'margin-top: 16px; padding-top: 12px; border-top: 1px dashed var(--nai-color-border);';

        // ── Section divider ───────────────────────────────────
        body.createEl('div', {
            text: 'Technical generation parameters',
            cls: 'nai-text-xs',
            attr: { style: `${sectionBreak} font-weight: 700; color: var(--nai-level-technical); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;` },
        });

        // ── Top P ────────────────────────────────────────────
        const topPWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        topPWrap.createEl('div', {
            text: `Top P (${get().topP ?? 'default'})`,
            attr: { style: labelStyle },
        });
        const topPSlider = topPWrap.createEl('input', {
            attr: { type: 'range', min: '0', max: '1', step: '0.05', value: String(get().topP ?? 1) },
        });
        topPSlider.style.width = '100%';
        topPSlider.onchange = async () => {
            const v = parseFloat(topPSlider.value);
            update({ topP: v });
            await this.plugin.saveSettings();
            topPWrap.querySelector('div')!.textContent = `Top P (${v.toFixed(2)})`;
        };

        // ── Top K (Gemini/Ollama/Anthropic only) ─────────────
        const topKWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        topKWrap.createEl('div', {
            text: 'Top K (Gemini / Ollama / Anthropic only)',
            attr: { style: labelStyle },
        });
        const topKInput = new TextComponent(topKWrap)
            .setPlaceholder('40')
            .setValue(get().topK != null ? String(get().topK) : '');
        topKInput.inputEl.style.width = '100%';
        topKInput.onChange(async v => {
            const n = parseInt(v, 10);
            update({ topK: (!isNaN(n) && n >= 0) ? n : undefined });
            await this.plugin.saveSettings();
        });

        // ── Frequency penalty (OpenAI only) ──────────────────
        const freqWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        freqWrap.createEl('div', {
            text: `Frequency penalty (${get().frequencyPenalty ?? 0}) — OpenAI only`,
            attr: { style: labelStyle },
        });
        const freqSlider = freqWrap.createEl('input', {
            attr: { type: 'range', min: '-2', max: '2', step: '0.1', value: String(get().frequencyPenalty ?? 0) },
        });
        freqSlider.style.width = '100%';
        freqSlider.onchange = async () => {
            const v = parseFloat(freqSlider.value);
            update({ frequencyPenalty: v });
            await this.plugin.saveSettings();
            freqWrap.querySelector('div')!.textContent = `Frequency penalty (${v.toFixed(1)}) — OpenAI only`;
        };

        // ── Presence penalty (OpenAI only) ───────────────────
        const presWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        presWrap.createEl('div', {
            text: `Presence penalty (${get().presencePenalty ?? 0}) — OpenAI only`,
            attr: { style: labelStyle },
        });
        const presSlider = presWrap.createEl('input', {
            attr: { type: 'range', min: '-2', max: '2', step: '0.1', value: String(get().presencePenalty ?? 0) },
        });
        presSlider.style.width = '100%';
        presSlider.onchange = async () => {
            const v = parseFloat(presSlider.value);
            update({ presencePenalty: v });
            await this.plugin.saveSettings();
            presWrap.querySelector('div')!.textContent = `Presence penalty (${v.toFixed(1)}) — OpenAI only`;
        };

        // ── Stop sequences ───────────────────────────────────
        const stopWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        stopWrap.createEl('div', {
            text: 'Stop sequences (one per line)',
            attr: { style: labelStyle },
        });
        const stopTa = new TextAreaComponent(stopWrap)
            .setPlaceholder('###\n\n---\n\nEND')
            .setValue((get().stopSequences || []).join('\n'));
        stopTa.inputEl.rows = 2;
        stopTa.inputEl.style.width = '100%';
        stopTa.onChange(async v => {
            const stops = v.split('\n').map(s => s.trim()).filter(s => s.length > 0);
            update({ stopSequences: stops });
            await this.plugin.saveSettings();
        });

        // ── Response format (OpenAI only) ────────────────────
        const rfWrap = body.createDiv({ attr: { style: 'margin-bottom: 10px;' } });
        rfWrap.createEl('div', {
            text: 'Response format (OpenAI only)',
            attr: { style: labelStyle },
        });
        new DropdownComponent(rfWrap)
            .addOption('text', 'text (default)')
            .addOption('json', 'json_object (forces valid JSON output)')
            .setValue(get().responseFormat || 'text')
            .onChange(async v => {
                update({ responseFormat: v as 'text' | 'json' });
                await this.plugin.saveSettings();
            })
            .selectEl.style.width = '100%';

        // ── Seed (OpenAI only) ───────────────────────────────
        const seedWrap = body.createDiv({ attr: { style: 'margin-bottom: 6px;' } });
        seedWrap.createEl('div', {
            text: 'Seed (OpenAI only, for determinism)',
            attr: { style: labelStyle },
        });
        const seedInput = new TextComponent(seedWrap)
            .setPlaceholder('empty = random')
            .setValue(get().seed != null ? String(get().seed) : '');
        seedInput.inputEl.style.width = '100%';
        seedInput.onChange(async v => {
            const n = parseInt(v, 10);
            update({ seed: (!isNaN(n) && n >= 0) ? n : undefined });
            await this.plugin.saveSettings();
        });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Pinned models checklist
    // ═══════════════════════════════════════════════════════════════════════

    private renderPinnedModelsCard(el: HTMLElement, level: SettingsLevel): void {
        Card.builder(el)
            .title('Закреплённые модели')
            .level(level)
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Модели, закреплённые в выпадающем списке чата. Управляются из чата, но здесь можно просмотреть и открепить.')
            .body(body => {
                const s = this.plugin.settings as any;
                const pinned: string[] = s.pinnedModels || [];

                if (pinned.length === 0) {
                    body.createEl('div', {
                        text: 'Нет закреплённых моделей. Закрепите из выпадающего списка в чате (иконка pin).',
                        cls: 'nai-text-sm nai-text-muted',
                        attr: { style: 'font-style: italic; padding: 8px 0;' },
                    });
                    return;
                }

                for (const modelId of pinned) {
                    new Setting(body)
                        .setName(modelId)
                        .addButton(b => b
                            .setIcon('x')
                            .setTooltip('Unpin')
                            .onClick(async () => {
                                s.pinnedModels = pinned.filter(m => m !== modelId);
                                await this.plugin.saveSettings();
                                this.tab.display();
                            }));
                }
            })
            .build();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Helpers
    // ═══════════════════════════════════════════════════════════════════════

    private getProviderSettings(provider: ChatProvider): ProviderSettingValues {
        return this.plugin.settings.providerSettings[provider];
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  LibraryRagSection
// ═══════════════════════════════════════════════════════════════════════════

export class LibraryRagSection {
    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: { activeTab: string; display: () => void; debouncedSave?: (delay?: number) => void; clearModelCache?: () => void },
    ) {}

    static readonly TAB = {
        id: 'library',
        label: 'Библиотека & RAG',
        icon: '📚',
    };

    render(el: HTMLElement): void {
        const s = this.plugin.settings;

        // [v1.2 / Phase 4.1] "Имя ассистента" card MOVED to Chat tab (ChatSection).
        // Was here (Библиотека & RAG) due to accidental merge — assistantName
        // controls sidetab header title, has nothing to do with library/RAG.
        // See settings/LibrarianSection.ts ChatSection.render() for the new location.

        // ── Librarian toggle (Basic) ─────────────────────────
        // [v1.2 / Phase 10.3 / D12] Merged librarianEnabled + librarySearch into
        // one toggle. Previously: two toggles (librarianEnabled = master,
        // librarySearch = sub-toggle) but both gated the same retrievalEnabled
        // flag via AND — functionally identical. Now: single toggle.
        // librarySearch field kept in storage for backward compat (orphan key).
        // Companion (ambient facts) has its own separate toggle in Librarian tab.
        Card.builder(el)
            .title('Библиотекарь')
            .level('basic')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Поиск по библиотеке в чате: при каждом вопросе ищет релевантные отрывки в переведённых PDF. Фоновые факты (companion) настраиваются отдельно во вкладке «Библиотекарь».')
            .body(body => {
                new Setting(body)
                    .setName('Поиск по библиотеке')
                    .setDesc('ВКЛ: при каждом вопросе искать релевантные отрывки (главы/страницы) в библиотеке — intent detection + auto-classification + class-based weighting приоритизируют релевантные источники. ВЫКЛ: чат отвечает только из выбранного контекста или общих знаний.')
                    .addToggle(t => t
                        .setValue(s.librarianEnabled)
                        .onChange(async v => {
                            s.librarianEnabled = v;
                            await this.plugin.saveSettings();
                            // [LIB-DEEP-TOGGLE] Open chats: refresh the input-row icon
                            // (paperclip ↔ deep-search) without reopening the tab.
                            // Same duck-typing as LibrarianSection.applyAtticToOpenChats
                            // (no import of ChatView into settings).
                            try {
                                const ws = (this.plugin as any).app?.workspace;
                                for (const leaf of ws?.getLeavesOfType?.('ai-chat-view') ?? []) {
                                    (leaf as any)?.view?.applyAtticVisibility?.();
                                }
                            } catch { /* chat not open */ }
                        }));
            })
            .build();

        // ── Chapter loading (Advanced) ───────────────────────
        Card.builder(el)
            .title('Загрузка глав')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Как загружаются главы библиотеки при нажатии «Вся глава» в чате. Stage 2+3: shelf включает все кандидаты с score > 0 (soft penalty; hard filter на Class-1 концепт заменён на soft filter — кандидаты без Class-1 match получают penalty ×0.3, но остаются в полке); chapter loading prioritizes top-match по relevance.')
            .body(body => {
                new Setting(body)
                    .setName('Загружать всю главу для коротких глав')
                    .setDesc('При поиске: если глава ≤ макс. страниц, загрузить все. Иначе — только 1 страницу.')
                    .addToggle(t => t
                        .setValue(s.wholeChapterMode ?? true)
                        .onChange(async v => {
                            s.wholeChapterMode = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Максимум страниц для whole-chapter')
                    .setDesc('Если глава ≤ этого числа страниц — загружается целиком. По умолчанию: 3.')  // [REGRESSION-2 FIX] Restored v13 default
                    .addText(t => t
                        .setValue(String(s.maxWholeChapterPages ?? 3))  // [REGRESSION-2 FIX] Restored v13 default
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            s.maxWholeChapterPages = (!isNaN(n) && n > 0) ? n : 3;  // [REGRESSION-2 FIX] Restored v13 default
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Максимум символов на главу')
                    .setDesc('Максимум символов при загрузке всей главы. По умолчанию: 50000.')
                    .addText(t => t
                        .setValue(String(s.maxChapterChars ?? 50000))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            s.maxChapterChars = (!isNaN(n) && n > 0) ? n : 50000;
                            await this.plugin.saveSettings();
                        }));

                // FIX: was bound to wholeChapterMode in v1 — now correctly bound to continuationDetection
                new Setting(body)
                    .setName('Проверка границ главы (semantic extraction)')
                    .setDesc('При загрузке глав: semantic extraction определяет начало/конец по заголовкам. Первая и последняя страница проходят semantic extraction; средние — целиком.')
                    .addToggle(t => t
                        .setValue(s.continuationDetection ?? true)
                        .onChange(async v => {
                            s.continuationDetection = v;
                            await this.plugin.saveSettings();
                        }));
            })
            .build();

        // ── Context limits (Advanced) ────────────────────────
        Card.builder(el)
            .title('Лимиты контекста')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Макс. символов на страницу')
                    .setDesc('Макс. размер ОДНОЙ страницы PDF при извлечении. По умолчанию: 50000. Если длиннее — обрезается.')
                    .addText(t => t
                        .setPlaceholder('50000')
                        .setValue(String((s as any).libraryPageMaxChars ?? 50000))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            if (!isNaN(n) && n > 0) {
                                (s as any).libraryPageMaxChars = n;
                                await this.plugin.saveSettings();
                            }
                        }));

                new Setting(body)
                    .setName('Макс. символов всего контекста')
                    .setDesc('Макс. размер ВСЕГО library context. По умолчанию: 200000. Если провайдер возвращает 400 — уменьшите.')
                    .addText(t => t
                        .setPlaceholder('200000')
                        .setValue(String((s as any).libraryContextMaxChars ?? 200000))
                        .onChange(async v => {
                            const n = parseInt(v, 10);
                            if (!isNaN(n) && n > 0) {
                                (s as any).libraryContextMaxChars = n;
                                await this.plugin.saveSettings();
                            }
                        }));
            })
            .build();

        // ── Folder scoping (Advanced) ────────────────────────
        Card.builder(el)
            .title('RAG: папки')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                // [v1.2 / Phase 10.2] InfoBox clarifying RAG vs graph scoping.
                InfoBox.create(body, {
                    text: 'Исключённые и разрешённые папки применяются только к RAG (эмбеддинги). Граф знаний индексирует весь вольт. Library (поиск по PDF) использует reference-папки ниже.',
                    variant: 'info',
                });

                new Setting(body)
                    .setName('RAG: только в разрешённых папках')
                    .setDesc('Эмбеддинги индексируют и ищут только в списке «Разрешённые папки». Граф знаний это НЕ ограничивает.')
                    .addToggle(t => t
                        .setValue(s.ragFoldersOnly ?? false)
                        .onChange(async v => {
                            s.ragFoldersOnly = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Разрешённые папки (RAG)')
                    .setDesc('По одной в строке. Пусто = весь вольт. Применяется когда тумблер выше включён.')
                    .addTextArea(ta => {
                        ta.setValue((s.includedFolders || []).join('\n'));
                        ta.setPlaceholder('Research\nDaily/Work');
                        ta.inputEl.rows = 3;
                        ta.inputEl.style.width = '100%';
                        ta.onChange(v => {
                            s.includedFolders = v.split('\n').map(x => x.trim()).filter(x => x.length > 0);
                            this.tab.debouncedSave?.();
                        });
                    });

                new Setting(body)
                    .setName('Исключённые папки')
                    .setDesc('Пути папок, игнорируемых при индексации (по одной в строке).')
                    .addTextArea(ta => {
                        ta.setValue((s.excludedFolders || []).join('\n'));
                        ta.setPlaceholder('Templates\nArchive\nScripts');
                        ta.inputEl.rows = 4;
                        ta.inputEl.style.width = '100%';
                        ta.onChange(v => {
                            s.excludedFolders = v.split('\n').map(x => x.trim()).filter(x => x.length > 0);
                            this.tab.debouncedSave?.();
                        });
                    });

                new Setting(body)
                    .setName('Папки источников (переведённые PDF)')
                    .setDesc('Папки переведённых PDF (по одной в строке). Файлы *.translations.md распознаются автоматически.')
                    .addTextArea(ta => {
                        ta.setValue((s.referenceFolders || []).join('\n'));
                        ta.setPlaceholder('Books\nPapers');
                        ta.inputEl.rows = 3;
                        ta.inputEl.style.width = '100%';
                        ta.onChange(v => {
                            s.referenceFolders = v.split('\n').map(x => x.trim()).filter(x => x.length > 0);
                            this.tab.debouncedSave?.();
                        });
                    });
            })
            .build();

        // ── Indexing (Advanced) ──────────────────────────────
        Card.builder(el)
            .title('RAG: индексация')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Граф знаний (property-based)')
                    .setDesc('Лёгкий, без эмбеддингов, по всему вольту. Можно держать включённым даже при выключенном RAG.')
                    .addToggle(t => t
                        .setValue(s.useKnowledgeGraph ?? true)
                        .onChange(async v => {
                            s.useKnowledgeGraph = v;
                            await this.plugin.saveSettings();
                            if (v) void (this.plugin as any).ensureGraphReady?.();
                        }));

                new Setting(body)
                    .setName('Авто-поддержка индекса')
                    .setDesc('Включить автоматическую переиндексацию изменённых файлов по таймеру (раз в N минут, см. ниже). Без этого тумблера sweep не запускается ни при загрузке, ни по интервалу.')
                    .addToggle(t => t
                        .setValue(s.autoIndexOnSave)
                        .onChange(async v => {
                            s.autoIndexOnSave = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Период sweep (мин)')
                    .setDesc('Как часто фоновый проход ищет изменённые файлы. Работает пока RAG загружен.')
                    .addSlider(sl => sl
                        .setLimits(1, 60, 1)
                        .setValue(s.ragSweepMinutes ?? 10)
                        .setDynamicTooltip()
                        .onChange(async v => {
                            s.ragSweepMinutes = v;
                            this.tab.debouncedSave?.();
                        }));

                new Setting(body)
                    .setName('Файлов за проход')
                    .setDesc('Кап на проход: большой бэклог разгребается постепенно, без фриза.')
                    .addSlider(sl => sl
                        .setLimits(5, 200, 5)
                        .setValue(s.ragSweepBatch ?? 25)
                        .setDynamicTooltip()
                        .onChange(async v => {
                            s.ragSweepBatch = v;
                            this.tab.debouncedSave?.();
                        }));
            })
            .build();

        // ── Note-level defaults (Advanced) ───────────────────
        Card.builder(el)
            .title('Дефолты note-level RAG')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Порог схожести по умолчанию')
                    .setDesc('Минимальная схожесть для результатов note-level поиска.')
                    .addSlider(sl => sl
                        .setLimits(0.1, 0.95, 0.05)
                        .setValue(s.noteLevelRagDefaults.minSimilarity)
                        .setDynamicTooltip()
                        .onChange(async v => {
                            s.noteLevelRagDefaults.minSimilarity = Number(v.toFixed(2));
                            this.tab.debouncedSave?.();
                        }));

                new Setting(body)
                    .setName('Лимит результатов по умолчанию')
                    .setDesc('Макс. количество результатов note-level поиска.')
                    .addSlider(sl => sl
                        .setLimits(3, 50, 1)
                        .setValue(s.noteLevelRagDefaults.limit)
                        .setDynamicTooltip()
                        .onChange(async v => {
                            s.noteLevelRagDefaults.limit = v;
                            this.tab.debouncedSave?.();
                        }));
            })
            .build();

        // ── PDF extraction (Advanced) — [P1.4-ROLLBACK] RESTORED ───
        // Ранее UI был удалён (P1.4) из-за неверной аудитории «0 runtime readers».
        // На самом деле PdfTranslationHelper.ts импортирует DEFAULT_PDF_EXTRACTION_SETTINGS
        // — сборка падала. UI восстановлен с типизированной привязкой (без `as any`),
        // значения доходят до runtime через main.ts.applyPdfLayoutOptions().
        Card.builder(el)
            .title('Извлечение PDF')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Извлечение текста из .translations.md. Если текст обрывается — попробуйте отключить Chrome Filter или Table Detection.')
            .body(body => {
                // [P1.4-ROLLBACK] Типизированная привязка. Если поле отсутствует
                // (старая установка) — берём DEFAULT_PDF_EXTRACTION_SETTINGS.
                if (!s.pdfExtractionSettings) {
                    s.pdfExtractionSettings = { ...DEFAULT_PDF_EXTRACTION_SETTINGS };
                }
                const pe = s.pdfExtractionSettings;

                new Setting(body)
                    .setName('Фильтр колонтитулов (chrome filter)')
                    .setDesc('Удаляет колонтитулы: заголовки глав, номера страниц.')
                    .addToggle(t => t
                        .setValue(pe.chromeFilterEnabled !== false)
                        .onChange(async v => {
                            pe.chromeFilterEnabled = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Распознавание таблиц')
                    .setDesc('Распознаёт таблицы. Отключите если ложные срабатывания.')
                    .addToggle(t => t
                        .setValue(pe.tableDetectionEnabled !== false)
                        .onChange(async v => {
                            pe.tableDetectionEnabled = v;
                            await this.plugin.saveSettings();
                        }));

                // Reset button
                new Setting(body)
                    .setName('Сбросить настройки PDF')
                    .addButton(b => b
                        .setButtonText('Сбросить')
                        .setWarning()
                        .onClick(async () => {
                            s.pdfExtractionSettings = { ...DEFAULT_PDF_EXTRACTION_SETTINGS };
                            await this.plugin.saveSettings();
                            this.tab.display();
                        }));
            })
            .build();

        // ── PDF layout (Advanced) ────────────────────────────
        Card.builder(el)
            .title('Вёрстка PDF (реверс-инжиниринг)')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Реконструкция layout из переводов PDF. Все опции включены по умолчанию.')
            .body(body => {
                const layoutFields: { key: string; name: string; desc: string }[] = [
                    { key: 'adaptiveHeadingDetection', name: 'Адаптивное определение заголовков', desc: 'K-means кластеризация размеров шрифтов для определения заголовков.' },
                    { key: 'sectionMarkersDetection', name: 'Маркеры разделов', desc: 'Определяет стандартные подразделы («Показания», «Дозировка» и т.д.).' },
                    { key: 'paragraphDetection', name: 'Объединение абзацев', desc: 'Склеивать элементы если предыдущий не заканчивается точкой.' },
                    { key: 'tocCrossReference', name: 'TOC cross-reference', desc: 'Точное совпадение заголовков по расстоянию Левенштейна.' },
                ];

                for (const f of layoutFields) {
                    new Setting(body)
                        .setName(f.name)
                        .setDesc(f.desc)
                        .addToggle(t => t
                            .setValue((s as any)[f.key] ?? true)
                            .onChange(async v => {
                                (s as any)[f.key] = v;
                                await this.plugin.saveSettings();
                            }));
                }
            })
            .build();

        // ── Technical: PDF extraction thresholds — [P1.4-ROLLBACK] RESTORED ───
        // Ранее UI был удалён (P1.4). Восстановлен с типизированной привязкой.
        this.renderPdfThresholds(el, 'technical');
        this.renderPdfLayoutTechnical(el, 'technical');

        // [v1.2 / Phase 4.4] "Шаблон промпта для summary" card MOVED to Prompts tab.
        // Was here (Библиотека & RAG, technical level) — but it's a prompt template,
        // belongs with other prompt templates in Prompts tab → Templates → Library.
        // The Prompts tab now renders librarySummaryPromptTemplate via renderTemplate()
        // in the 'templates-library' sidebar group case (added in this phase).

        // ── [PR-30 / Q22] Advanced library settings (collapsible) ───
        // Управление расширенной логикой ретривера библиотеки:
        //   - thematic boost (включение + множитель) — PR-17
        //   - secondary word search внутри главы — PR-21 / Q6
        //   - перенос предыдущей темы в additional — PR-9 / Q9 / Q15
        // Все поля optional (backward compat) — defaults в DEFAULT_SETTINGS.
        // [v1.2 / Phase 5.1] Was collapsible via <details>, now renders directly
        // in card body — visible at advanced+ level without clicking.
        Card.builder(el)
            .title('Расширенные настройки библиотеки')
            .level('advanced')
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Тонкая настройка поведения ретривера: тематический boost книг, поиск вторичных слов в главе, перенос темы между запросами. Большинству пользователей не требуются — изменяйте только если понимаете последствия.')
            .body(body => {
                // [v1.2 / Phase 5.1] Removed <details> collapsible wrapper.
                // Previously: advanced library settings were hidden behind a collapsed
                // <details> element, even at technical level. Now: settings render
                // directly in the card body, visible at advanced+ level without clicking.

                // 1) Toggle: Поиск вторичных слов в главе (enableSecondaryWordSearch)
                // [THEMATIC-UI] Тематический boost (toggle + multiplier + tag mapping)
                // перенесён в отдельную секцию ThematicBookBoostSection.
                new Setting(body)
                    .setName('Поиск вторичных слов в главе')
                    .setDesc('ВКЛ: при загрузке главы deepExtractPage ищет top-1 страницу с additional word (дозировка, терапия) — PR-19 first + top-1. ВЫКЛ: загружается только first page главы. Default: ВКЛ.')
                    .addToggle(t => t
                        .setValue(s.enableSecondaryWordSearch ?? true)
                        .onChange(async v => {
                            s.enableSecondaryWordSearch = v;
                            await this.plugin.saveSettings();
                        }));

                // 2) Toggle: Перенос предыдущей темы в additional (enablePreviousMainTransfer)
                new Setting(body)
                    .setName('Перенос предыдущей темы в additional')
                    .setDesc('ВКЛ: после выбора новой темы (subject-query) предыдущий main concept переносится в cursor.additionalConcepts для context (cross-query continuity, Q9). ВЫКЛ: каждый fresh search стартует «с нуля». Default: ВКЛ.')
                    .addToggle(t => t
                        .setValue(s.enablePreviousMainTransfer ?? true)
                        .onChange(async v => {
                            s.enablePreviousMainTransfer = v;
                            await this.plugin.saveSettings();
                        }));

                // [v1.2 / Phase 7.1] Toggle: Авто-поиск при промахе Class-1 (autoFreshSearchOnClass1Miss)
                // Previously: setting existed in types + DEFAULT_SETTINGS but had NO UI.
                // Read in ChatView.ts:3507. Now: user can toggle it.
                new Setting(body)
                    .setName('Авто-поиск при промахе Class-1')
                    .setDesc('ВКЛ: если Class-1 термин (главная нозология/препарат) не найден в текущей главе — автоматически запустить свежий поиск. ВЫКЛ: показать подсказку, пользователь сам нажимает «Новая тема». Default: ВКЛ.')
                    .addToggle(t => t
                        .setValue(s.autoFreshSearchOnClass1Miss ?? true)
                        .onChange(async v => {
                            s.autoFreshSearchOnClass1Miss = v;
                            await this.plugin.saveSettings();
                        }));

                // [THEMATIC-UI] Custom tag mapping (JSON textarea) перенесён в
                // ThematicBookBoostSection — там per-class editors + JSON export/import.
            })
            .build();
    }

    // [P1.4-ROLLBACK] renderPdfThresholds восстановлен — UI для тонкой настройки
    // pdfExtractionSettings. Типизированная привязка (без `as any`).
    private renderPdfThresholds(el: HTMLElement, level: SettingsLevel): void {
        Card.builder(el)
            .title('Пороги извлечения PDF (технические)')
            .level(level)
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .desc('Тонкая настройка фильтра колонтитулов и таблиц. Меняйте только если извлечение сломано.')
            .body(body => {
                const s = this.plugin.settings;
                if (!s.pdfExtractionSettings) {
                    s.pdfExtractionSettings = { ...DEFAULT_PDF_EXTRACTION_SETTINGS };
                }
                const pe = s.pdfExtractionSettings;

                const fields: { key: keyof typeof DEFAULT_PDF_EXTRACTION_SETTINGS; name: string; desc: string; placeholder: string; step?: string }[] = [
                    { key: 'chromeLEdge', name: 'Chrome L edge threshold', desc: 'Items with l > this are considered page edge. Default: 0.93.', placeholder: '0.93', step: '0.01' },
                    { key: 'chromeTTop', name: 'Chrome T top threshold', desc: 'Items with t < this AND l > chromeLEdge. Default: 0.10.', placeholder: '0.10', step: '0.01' },
                    { key: 'chromeTBottom', name: 'Chrome T bottom threshold', desc: 'Items with t > this AND l > chromeLEdge. Default: 0.85.', placeholder: '0.85', step: '0.01' },
                    { key: 'tableRowTolerance', name: 'Table row tolerance', desc: 't-tolerance for grouping overlay-items into one table row. Default: 0.015.', placeholder: '0.015', step: '0.005' },
                    { key: 'tableHeaderMinFs', name: 'Table header min font-size', desc: 'Minimum font-size for column header candidates. Default: 8.97.', placeholder: '8.97' },
                    { key: 'tableHeaderMaxLength', name: 'Table header max length', desc: 'Max text length for column header candidates. Default: 60.', placeholder: '60' },
                    { key: 'tableHeaderMaxT', name: 'Table header max T', desc: 't-threshold for column header search (top zone). Default: 0.20.', placeholder: '0.20', step: '0.01' },
                    { key: 'tableMinColumns', name: 'Table min columns', desc: 'Minimum columns to recognize a table. Default: 2.', placeholder: '2' },
                    { key: 'tableMinRows', name: 'Table min rows', desc: 'Minimum rows (after headers) to render flat table. Default: 1.', placeholder: '1' },
                ];

                for (const f of fields) {
                    new Setting(body)
                        .setName(f.name)
                        .setDesc(f.desc)
                        .addText(t => {
                            t.setPlaceholder(f.placeholder);
                            t.setValue(String(pe[f.key] ?? f.placeholder));
                            t.inputEl.style.width = '100%';
                            t.onChange(async v => {
                                const n = f.step ? parseFloat(v) : parseInt(v, 10);
                                if (!isNaN(n)) {
                                    (pe as any)[f.key] = n;
                                    await this.plugin.saveSettings();
                                }
                            });
                        });
                }
            })
            .build();
    }

    private renderPdfLayoutTechnical(el: HTMLElement, level: SettingsLevel): void {
        Card.builder(el)
            .title('Вёрстка PDF (технические)')
            .level(level)
            .currentLevel(normalizeLevel(this.plugin.settings.settingsLevel))
            .body(body => {
                new Setting(body)
                    .setName('Сигнал шрифта для заголовков')
                    .setDesc('Использовать семейство шрифтов как вторичный сигнал заголовков.')
                    .addToggle(t => t
                        .setValue((this.plugin.settings as any).fontFamilyHeadingSignal ?? true)
                        .onChange(async v => {
                            (this.plugin.settings as any).fontFamilyHeadingSignal = v;
                            await this.plugin.saveSettings();
                        }));

                new Setting(body)
                    .setName('Гистограмма высот для заголовков')
                    .setDesc('Использовать гистограмму высот (h) для определения заголовков.')
                    .addToggle(t => t
                        .setValue((this.plugin.settings as any).heightHistogramHeading ?? true)
                        .onChange(async v => {
                            (this.plugin.settings as any).heightHistogramHeading = v;
                            await this.plugin.saveSettings();
                        }));
            })
            .build();
    }
}

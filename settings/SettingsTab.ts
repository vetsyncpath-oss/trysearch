/**
 * SettingsTab.ts — v3 (merged)
 *
 * Entry point for the plugin settings tab.
 * Composition pattern — composes 6 section classes.
 */

import {
    App, PluginSettingTab, Setting, Notice, Modal, ButtonComponent,
    TextComponent, TextAreaComponent, DropdownComponent,
    SliderComponent, ToggleComponent,
    requestUrl, normalizePath, TFile, TFolder,
} from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type {
    ChatProvider, EmbeddingProvider, ProviderSettingValues, ChatAdvancedSettings,
} from '../types';
import {
    PROVIDERS, getProviderCatalogEntry, getProviderLabels,
    getEmbeddingCapableProviderIds,
} from '../providers';

// Components + helpers from SettingsBase
import {
    Card, LevelSelector, InfoBox, normalizeLevel, LucideIcons, DeepLink,
    OnboardingModal, setCurrentLevel, type SettingsLevel,
} from './SettingsBase';

// Section classes from merged files
import { ChatSection, LibrarianSection } from './LibrarianSection';
import { PromptsSection } from './PromptsSection';
import { GrammarTabSection } from './GrammarTab';
import { ModelsSection, LibraryRagSection } from './ProviderSection';
import { AgentSection, TroubleshootingSection } from './AgentSection';
import { ThematicBookBoostSection } from './ThematicBookBoostSection';
// [SEARCH-V2 / Ф0 — Док. 5, V.5] Единая секция настроек поискового движка.
import { SearchEngineSection } from './SearchEngineSection';

// Tab definitions
// ═══════════════════════════════════════════════════════════════════════════

interface TabDef {
    id: string;
    label: string;
    icon: string;
}

const TABS: TabDef[] = [
    ChatSection.TAB,
    PromptsSection.TAB,
    GrammarTabSection.TAB,
    ModelsSection.TAB,
    LibraryRagSection.TAB,
    LibrarianSection.TAB,
    AgentSection.TAB,
    TroubleshootingSection.TAB,
    ThematicBookBoostSection.TAB,
    SearchEngineSection.TAB,
];

// Mini-intro text for each tab (shown under level selector)
const TAB_INTROS: Record<string, string> = {
    chat: 'Настройки чата: аватар, подтверждения, закреплённые модели.',
    prompts: 'Все промпты и команды: встроенные, кастомные, fusion-группы, архив, системные шаблоны. Quick Cook (🍳) — для расширенного создания команд.',
    grammar: 'Слоёная проверка грамматики: подключённые команды (чип «Грамматика»), режимы отображения исправлений (подчёркивания / ghost / панель ревью / быстрый прогон), модель и кэш. Промпты корректора редактируются во вкладке «Промпты» → Системные шаблоны · Грамматика.',
    models: 'Все провайдеры и модели ИИ. Расширенные настройки (thinking mode, temperature) применяются к чату, агенту и командам — но не к библиотекарю и эмбеддингам.',
    library: 'Поиск по библиотеке, индексация RAG, извлечение PDF. Тумблер «Библиотекарь» управляет поиском и фоновыми фактами.',
    librarian: 'Единый Библиотекарь: персона, режим ответов, фоновые факты, триггеры (общие с агентом), доменные промпт-модули.',
    agent: 'Автономный ИИ-агент. ⚠ Может изменять хранилище — используйте только если понимаете, что делаете. Настройка инструментов и памяти.',
    troubleshooting: 'Уровень настроек, лимиты, отладка, сброс кэша, сброс к умолчанию.',
    'thematic-boost': 'Тематический boost книг: книги с тегами, соответствующими классу запроса (drug→фармакология, nosology→патология), получают бонус к score.',
    'search-engine': 'Поисковый движок (V2). Basic: трейс скоринга (debugScoreTrace) + роллаут-флаги верифицированных фаз (Ф1–Ф8 + HOTFIX-11/12/13/14 — родители как концепты, отложенный расширенный пасс, стемминг и буст порядка слов, domain fast path) + golden-прогон базовой линии. Advanced: + калибровка капов бустов и kind-весов. Technical: + пирамида верификации (λ/μ/ν) и состояние движка (runtime) — эффективные значения всех настроек и сброс к дефолтам.',
};

export default class NoteAIAssistantSettingsTab extends PluginSettingTab {
    plugin: NoteAIAssistantPlugin;

    // ── Shared state (was on SettingsBase in v1) ──────────
    protected modelCache: { [key: string]: { id: string, name: string }[] } = {};
    protected isRendering = false;
    protected activeTab: string = 'prompts';
    protected sectionAnchors: Record<string, HTMLElement> = {};
    protected commandAnchorMap: Map<string, { label: string; el: HTMLElement }> = new Map();

    // ── Debounced save ─────────────────────────────────────
    private saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    protected debouncedSave(delay = 600): void {
        if (this.saveDebounceTimer) clearTimeout(this.saveDebounceTimer);
        this.saveDebounceTimer = setTimeout(() => {
            this.saveDebounceTimer = null;
            void this.plugin.saveSettings();
        }, delay);
    }

    // ── Section instances (composition) ────────────────────
    private sections: {
        chat: ChatSection;
        prompts: PromptsSection;
        grammar: GrammarTabSection;
        models: ModelsSection;
        library: LibraryRagSection;
        librarian: LibrarianSection;
        agent: AgentSection;
        troubleshooting: TroubleshootingSection;
        thematicBoost: ThematicBookBoostSection;
        searchEngine: SearchEngineSection;
    };

    constructor(app: App, plugin: NoteAIAssistantPlugin) {
        super(app, plugin);
        this.plugin = plugin;

        // The `this` reference acts as the shared tab context.
        // Each section gets a subset of methods it needs.
        const ctx = this.createSectionContext();

        this.sections = {
            chat: new ChatSection(plugin, ctx),
            prompts: new PromptsSection(plugin, ctx),
            grammar: new GrammarTabSection(plugin, ctx),
            models: new ModelsSection(plugin, ctx),
            library: new LibraryRagSection(plugin, ctx),
            librarian: new LibrarianSection(plugin, ctx),
            agent: new AgentSection(plugin, ctx),
            troubleshooting: new TroubleshootingSection(plugin, ctx),
            thematicBoost: new ThematicBookBoostSection(plugin, ctx),
            searchEngine: new SearchEngineSection(plugin, ctx),
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Section context — the shared API each section receives
    // ═══════════════════════════════════════════════════════════════════════

    private createSectionContext() {
        const self = this;
        return {
            // Tab navigation — getter/setter proxies to SettingsTab.activeTab
            get activeTab() { return self.activeTab; },
            set activeTab(v: string) { self.activeTab = v; },
            display: () => this.display(),

            // Model cache — direct reference to SettingsTab.modelCache
            get modelCache() { return self.modelCache; },
            set modelCache(v: { [key: string]: { id: string, name: string }[] }) { self.modelCache = v; },
            clearModelCache: () => { Object.keys(self.modelCache).forEach(k => delete self.modelCache[k]); },

            // Model fetching (delegated to helpers below)
            getChatModels: (provider?: ChatProvider) => this.getChatModels(provider),
            renderProviderCredentials: (host: HTMLElement, provider: ChatProvider) =>
                this.renderProviderCredentials(host, provider),

            // Agent helpers
            resolveAgentMemoryPaths: () => this.resolveAgentMemoryPaths(),
            resolveCustomToolsFolder: () => this.resolveCustomToolsFolder(),
            extractHeadingSection: (text: string, heading: string) => this.extractHeadingSection(text, heading),
            updateHeadingSection: (text: string, heading: string, content: string, mode: 'replace' | 'append' | 'prepend') =>
                this.updateHeadingSection(text, heading, content, mode),
            generateAsciiTree: (folder: TFolder, currentDepth: number, maxDepth: number) =>
                this.generateAsciiTree(folder, currentDepth, maxDepth),

            // Quick Cook (delegated to plugin — opens QuickCookModal)
            openQuickCook: (promptId: string, promptName: string, initialText?: string, onCompose?: (recipe: string) => Promise<void>) => {
                this.launchQuickCook(promptId, promptName, initialText, onCompose);
            },

            // Debounced save
            debouncedSave: (delay?: number) => this.debouncedSave(delay),
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    // display() — main render entry point
    // ═══════════════════════════════════════════════════════════════════════

    display(): void {
        const { containerEl } = this;

        if (this.isRendering) return;
        this.isRendering = true;
        this.sectionAnchors = {};
        this.commandAnchorMap.clear();

        // ── Consume pending deep-link (from chat or commands) ──
        const pending = DeepLink.consumePending(this.plugin);
        if (pending) {
            this.activeTab = pending.tab;
        }

        // Sync module-level level so Card.create() can gate visibility (fixes #8)
        setCurrentLevel(normalizeLevel((this.plugin.settings as any).settingsLevel));

        containerEl.empty();
        containerEl.createEl('h1', { text: 'Note AI Assistant' });
        containerEl.addClass('nai-settings-root');

        // ── Tab bar (Variant A — top tabs for 7 sections, Lucide icons) ──
        const tabBar = containerEl.createDiv({ cls: 'nai-tab-bar' });

        for (const tab of TABS) {
            const isActive = this.activeTab === tab.id;
            const tabEl = tabBar.createDiv({
                cls: `nai-tab ${isActive ? 'is-active' : ''}`.trim(),
                attr: { 'data-tab': tab.id, role: 'tab', 'aria-selected': isActive ? 'true' : 'false' },
            });

            // Lucide SVG icon (replaces emoji from Phase 2)
            const iconName = LucideIcons.TAB_ICONS[tab.id];
            if (iconName) {
                const iconWrap = tabEl.createDiv({ cls: 'nai-tab-icon' });
                LucideIcons.render(iconWrap, iconName, 14);
            }

            tabEl.createEl('span', { text: tab.label, cls: 'nai-tab-label' });
            tabEl.addEventListener('click', () => {
                this.activeTab = tab.id;
                this.display();
            });
            tabEl.addEventListener('keydown', (e: KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    this.activeTab = tab.id;
                    this.display();
                }
            });
        }

        // ── Tab body ─────────────────────────────────────────
        const tabBody = containerEl.createDiv({ cls: 'nai-tab-body' });

        // ── Level selector ──────────────────────────────────
        // [v1.3.1] Now shown on ALL tabs including Prompts — Prompts tab
        // uses levels to gate sidebar groups (basic = Мои промпты/Fusion/Библиотека,
        // technical = + Дисциплинарные чеклисты/Профили/Системные шаблоны).
        LevelSelector.create(tabBody, {
                currentLevel: () => normalizeLevel((this.plugin.settings as any).settingsLevel),
                onChange: async (level: SettingsLevel) => {
                    (this.plugin.settings as any).settingsLevel = level;
                    await this.plugin.saveSettings();
                    this.display();
                },
                // [v1.3.1] Prompts tab now needs technical level for domain modules/enrich/templates
                hideTechnical: !['librarian', 'agent', 'library', 'troubleshooting', 'models', 'prompts', 'search-engine'].includes(this.activeTab),
            });

        // ── Tab intro ────────────────────────────────────────
        if (TAB_INTROS[this.activeTab]) {
            tabBody.createDiv({ cls: 'nai-tab-intro', text: TAB_INTROS[this.activeTab] });
        }

        // ── Render active section ────────────────────────────
        try {
            switch (this.activeTab) {
                case 'chat':
                    this.sections.chat.render(tabBody);
                    break;
                case 'prompts':
                    // [DEEP-LINK] focusItem lets other tabs land on a specific
                    // prompts group (grammar tab's P15/P16 link rows).
                    this.sections.prompts.render(tabBody, pending?.tab === 'prompts' ? { focusItem: pending.scrollTo } : undefined);
                    break;
                case 'grammar':
                    this.sections.grammar.render(tabBody);
                    break;
                case 'models':
                    this.sections.models.render(tabBody);
                    break;
                case 'library':
                    this.sections.library.render(tabBody);
                    break;
                case 'librarian':
                    this.sections.librarian.render(tabBody);
                    break;
                case 'agent':
                    this.sections.agent.render(tabBody);
                    break;
                case 'troubleshooting':
                    this.sections.troubleshooting.render(tabBody);
                    break;
                case 'thematic-boost':
                    this.sections.thematicBoost.render(tabBody);
                    break;
                case 'search-engine':
                    this.sections.searchEngine.render(tabBody);
                    break;
                default:
                    this.sections.prompts.render(tabBody);
            }
        } catch (e: any) {
            tabBody.createEl('div', {
                text: `Error rendering settings: ${e.message}`,
                cls: 'mod-warning',
            });
            console.error('[SettingsTab] render error:', e);
        } finally {
            this.isRendering = false;
        }

        // ── First-run onboarding (Phase 3) ────────────────────
        // Show once after upgrading to v2. Uses settings._v2OnboardingShown flag.
        OnboardingModal.showIfFirstRun(this.app, this.plugin);

        // ── Handle deep-link scroll-to (after render is complete) ──
        if (pending?.scrollTo && pending.scrollTo !== 'top') {
            setTimeout(() => {
                const target = this.containerEl.querySelector(`[data-jump-id="${pending.scrollTo}"]`) as HTMLElement;
                if (target) {
                    target.scrollIntoView({ behavior: 'auto', block: 'center' });
                    target.addClass('nai-highlight');
                    setTimeout(() => target.removeClass('nai-highlight'), 2000);
                }
            }, 100);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // hide() — flush pending saves
    // ═══════════════════════════════════════════════════════════════════════

    async hide(): Promise<void> {
        if (this.saveDebounceTimer) {
            clearTimeout(this.saveDebounceTimer);
            this.saveDebounceTimer = null;
            await this.plugin.saveSettings();
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Helpers (shared state — was on SettingsBase in v1)
    // ═══════════════════════════════════════════════════════════════════════

    protected async save(): Promise<void> {
        await this.plugin.saveSettings();
    }

    protected getProviderSettings(provider: ChatProvider): ProviderSettingValues {
        return this.plugin.settings.providerSettings[provider];
    }

    // ── Model fetching ─────────────────────────────────────

    protected async getChatModels(providerOverride?: ChatProvider): Promise<{ id: string, name: string }[]> {
        const provider = providerOverride || this.plugin.settings.apiProvider;
        const cacheKey = `chat-${provider}`;
        if (this.modelCache[cacheKey]) return this.modelCache[cacheKey];

        const entry = getProviderCatalogEntry(provider);
        let models: { id: string, name: string }[] = [];
        let realFetched = false;

        if (entry) {
            try {
                if (entry.kind === 'ollama') {
                    const endpoint = (this.plugin.settings.providerSettings.ollama as any)?.apiEndpoint || 'http://localhost:11434';
                    const req = await requestUrl({ url: `${endpoint}/api/tags`, throw: false });
                    if (req.status === 200 && req.json?.models) {
                        models = req.json.models.map((m: any) => ({ id: m.name, name: m.name }));
                        realFetched = models.length > 0;
                    }
                } else if (entry.modelsEndpoint) {
                    const ps: any = this.plugin.settings.providerSettings[provider] || {};
                    if (entry.apiKeyHeader !== 'none' && !ps.apiKey) {
                        // Skip fetch — fall back to popularModels
                    } else {
                        const headers: Record<string, string> = { ...(entry.extraHeaders || {}) };
                        if (entry.apiKeyHeader === 'x-api-key') headers['x-api-key'] = ps.apiKey || '';
                        else if (entry.apiKeyHeader === 'x-goog-api-key') headers['x-goog-api-key'] = ps.apiKey || '';
                        else if (entry.apiKeyHeader !== 'none' && ps.apiKey) {
                            headers['Authorization'] = `Bearer ${ps.apiKey}`;
                        }
                        const req = await requestUrl({ url: entry.modelsEndpoint, headers, throw: false });
                        if (req.status === 200 && req.json) {
                            const path = entry.modelsPath || 'data';
                            const items = (req.json as any)?.[path] || [];
                            const idField = entry.modelsIdField || 'id';
                            const nameField = entry.modelsNameField || 'id';
                            models = items
                                .map((m: any) => ({
                                    id: (typeof m[idField] === 'string' ? m[idField] : String(m[idField] || '')).replace(/^models\//, ''),
                                    name: m[nameField] || m[idField] || '',
                                }))
                                .filter((m: any) => m.id && (!entry.modelsFilter || entry.modelsFilter(m.id)));
                            realFetched = models.length > 0;
                        }
                    }
                }
            } catch (e) {
                console.warn(`[getChatModels] Failed for ${provider}, using popularModels:`, e);
            }

            if (models.length === 0 && entry.popularModels.length > 0) {
                models = [...entry.popularModels];
            }
        }

        if (models.length > 0) models.sort((a, b) => a.name.localeCompare(b.name));
        if (realFetched && models.length > 0) {
            this.modelCache[cacheKey] = models;
        }
        return models;
    }

    // ── Provider credentials renderer ──────────────────────

    protected renderProviderCredentials(host: HTMLElement, provider: ChatProvider): void {
        host.empty();
        // [D3 / audit F11] Раньше: `|| {}` — мутации ВРЕМЕННОГО объекта терялись до
        // сохранения, и ключи «молча пропадали» для провайдеров вне четвёрки
        // DEFAULT_SETTINGS. loadSettings теперь нормализует providerSettings для
        // всех провайдеров каталога, поэтому ps — устойчивая ссылка на реальную
        // запись в settings. Гейт ниже — defensive для id вне каталога.
        const psMap = this.plugin.settings.providerSettings as Record<string, any>;
        let ps: any = psMap[provider];
        if (!ps) {
            console.warn(`[SettingsTab] providerSettings['${provider}'] отсутствует — создаём устойчивую запись (id вне каталога?)`);
            ps = psMap[provider] = {};
        }
        const entry = getProviderCatalogEntry(provider);
        const labelStyle = 'font-size: 10px; font-weight: 600; color: var(--nai-color-text-muted); margin-bottom: 4px;';

        if (!entry) {
            host.createEl('div', {
                text: `Unknown provider '${provider}'. Add it to providers.ts or pick another one.`,
                cls: 'nai-text-sm nai-text-muted',
            });
            return;
        }

        // ── Endpoint field (for local/custom providers) ─────
        if (entry.requiresEndpoint) {
            const wrap = host.createDiv();
            wrap.createEl('div', { text: 'API Endpoint', attr: { style: labelStyle } });
            const t = new TextComponent(wrap)
                .setPlaceholder(entry.endpointPlaceholder || 'https://...')
                .setValue(ps.apiEndpoint || entry.defaultEndpoint || '')
                .onChange((v: string) => {
                    ps.apiEndpoint = v.trim();
                    delete this.modelCache[`chat-${provider}`];
                    delete this.modelCache[`embed-${provider}`];
                    this.debouncedSave();
                });
            t.inputEl.style.width = '100%';
        }

        // ── API key field ────────────────────────────────────
        if (entry.apiKeyHeader !== 'none') {
            const keyWrap = host.createDiv({ attr: { style: 'margin-top: 10px;' } });
            const labelRow = keyWrap.createDiv({ attr: { style: 'display: flex; justify-content: space-between; align-items: baseline;' } });
            labelRow.createEl('div', { text: 'API Key', attr: { style: labelStyle } });
            const hint = labelRow.createEl('span', {
                text: ps.apiKey ? '● key set' : '○ no key',
                attr: { style: `font-size: 10px; color: var(--nai-color-text-${ps.apiKey ? 'accent' : 'muted'});` },
            });
            if (entry.apiKeyUrl) {
                const a = labelRow.createEl('a', { text: 'get key', href: entry.apiKeyUrl });
                a.style.fontSize = '10px';
                a.style.marginLeft = '8px';
            }
            const t = new TextComponent(keyWrap)
                .setPlaceholder(entry.apiKeyPlaceholder || 'sk-...')
                .setValue(ps.apiKey || '')
                .onChange((v: string) => {
                    ps.apiKey = v.trim();
                    hint.setText(ps.apiKey ? '● key set' : '○ no key');
                    hint.style.color = `var(--nai-color-text-${ps.apiKey ? 'accent' : 'muted'})`;
                    delete this.modelCache[`chat-${provider}`];
                    delete this.modelCache[`embed-${provider}`];
                    this.debouncedSave();
                });
            t.inputEl.type = 'password';
            t.inputEl.style.width = '100%';
        }

        // ── Ollama: context window (num_ctx) ──────────────
        // [C4 / audit F17] Раньше num_ctx хардкодился 8192 в AgentManager — контекст
        // бывал меньше многих промптов → молчаливые потери истории. Теперь — настройка.
        if (provider === 'ollama') {
            const ctxWrap = host.createDiv({ attr: { style: 'margin-top: 10px;' } });
            ctxWrap.createEl('div', { text: 'Context window (num_ctx)', attr: { style: labelStyle } });
            ctxWrap.createEl('div', {
                text: 'Размер контекстного окна Ollama в токенах. По умолчанию: 8192. Больше 8192 — если модель и железо позволяют.',
                cls: 'nai-text-xs nai-text-muted',
                attr: { style: 'margin-bottom: 4px;' },
            });
            const ctxInput = new TextComponent(ctxWrap)
                .setPlaceholder('8192')
                .setValue(String(ps.numCtx ?? 8192))
                .onChange((v: string) => {
                    const n = parseInt(v.trim(), 10);
                    ps.numCtx = (!isNaN(n) && n > 0) ? n : 8192;
                    this.debouncedSave();
                });
            ctxInput.inputEl.style.width = '100%';
        }

        // ── Custom: legacy advanced fields ───────────────────
        if (provider === 'custom') {
            const adv = host.createEl('details', { attr: { style: 'margin-top: 10px;' } });
            adv.createEl('summary', {
                text: 'Advanced (headers / body / response path)',
                cls: 'nai-text-sm nai-text-muted',
                attr: { style: 'cursor: pointer;' },
            });

            const headWrap = adv.createDiv({ attr: { style: 'margin-top: 8px;' } });
            headWrap.createEl('div', { text: 'Headers (JSON)', attr: { style: labelStyle } });
            const h = new TextAreaComponent(headWrap)
                .setPlaceholder('{ "x-api-key": "..." }')
                .setValue(ps.headers || '')
                .onChange((v: string) => { ps.headers = v; this.debouncedSave(); });
            h.inputEl.rows = 2; h.inputEl.style.width = '100%';

            const bodyWrap = adv.createDiv({ attr: { style: 'margin-top: 8px;' } });
            bodyWrap.createEl('div', { text: 'Request body template — {userPrompt}, {systemPrompt}', attr: { style: labelStyle } });
            const b = new TextAreaComponent(bodyWrap)
                .setPlaceholder('{ "model": "my-model", "messages": [...] }')
                .setValue(ps.requestBody || '')
                .onChange((v: string) => { ps.requestBody = v; this.debouncedSave(); });
            b.inputEl.rows = 3; b.inputEl.style.width = '100%';

            const rpWrap = adv.createDiv({ attr: { style: 'margin-top: 8px;' } });
            rpWrap.createEl('div', { text: 'Response path', attr: { style: labelStyle } });
            const r = new TextComponent(rpWrap)
                .setPlaceholder('choices.0.message.content')
                .setValue(ps.responsePath || '')
                .onChange((v: string) => { ps.responsePath = v.trim(); this.debouncedSave(); });
            r.inputEl.style.width = '100%';
        }

        // ── RouterAI: provider routing config ────────────────
        if (provider === 'routerai') {
            const routerWrap = host.createDiv({ attr: { style: 'margin-top: 10px;' } });
            routerWrap.createEl('div', {
                text: 'Provider routing (JSON)',
                attr: { style: labelStyle },
            });
            routerWrap.createEl('div', {
                text: 'Приоритетный порядок провайдеров. Примеры: {"order": ["anthropic", "google"]}, {"only": ["openai"]}, {"ignore": ["google"]}, {"allow_fallbacks": false}, {"country": "ru"}',
                cls: 'nai-text-xs nai-text-muted',
                attr: { style: 'margin-bottom: 4px;' },
            });
            const rt = new TextAreaComponent(routerWrap)
                .setPlaceholder('{"order": ["anthropic", "google"]}')
                .setValue((this.plugin.settings as any).routerProviderConfig || '')
                .onChange((v: string) => {
                    (this.plugin.settings as any).routerProviderConfig = v.trim();
                    this.debouncedSave();
                });
            rt.inputEl.rows = 2;
            rt.inputEl.style.width = '100%';
        }
    }

    // ── Agent memory path helpers ──────────────────────────

    protected resolveAgentMemoryPaths() {
        const cfg = this.plugin.settings.agentSettings;
        const folder = (cfg.memoryFolder || 'Agent').trim() || 'Agent';
        const summaryFile = (cfg.memorySummaryFile || 'Agent Memory Summary.md').trim() || 'Agent Memory Summary.md';
        const detailFile = (cfg.memoryDetailFile || 'Agent Memory.md').trim() || 'Agent Memory.md';
        const folderPath = normalizePath(folder);
        return {
            folder: folderPath,
            summaryPath: normalizePath(`${folderPath}/${summaryFile}`),
            detailPath: normalizePath(`${folderPath}/${detailFile}`),
        };
    }

    protected resolveCustomToolsFolder(): string {
        const cfg = this.plugin.settings.agentSettings;
        const baseFolder = (cfg.memoryFolder || 'Agent').trim() || 'Agent';
        const toolsFolder = (cfg.customToolsFolder || `${baseFolder}/Tools`).trim() || `${baseFolder}/Tools`;
        return normalizePath(toolsFolder);
    }

    // ── Heading section helpers (for agent memory) ─────────

    protected extractHeadingSection(text: string, heading: string): string | null {
        const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(^|\\n)#{1,6}\\s+${escaped}\\s*\\n`, 'm');
        const match = re.exec(text);
        if (!match) return null;
        const start = match.index + match[0].length;
        const rest = text.slice(start);
        const next = rest.search(/\n#{1,6}\s+/);
        const end = next === -1 ? text.length : start + next;
        return text.slice(start, end).trim();
    }

    protected updateHeadingSection(text: string, heading: string, content: string, mode: 'replace' | 'append' | 'prepend'): string {
        const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(^|\\n)(#{1,6})\\s+${escaped}\\s*\\n`, 'm');
        const match = re.exec(text);
        if (!match) {
            return `${text.trim()}\n\n## ${heading}\n${content}\n`;
        }
        const start = match.index + match[0].length;
        const rest = text.slice(start);
        const next = rest.search(/\n#{1,6}\s+/);
        const end = next === -1 ? text.length : start + next;
        const current = text.slice(start, end).trim();
        let nextContent = content;
        if (mode === 'append' && current) nextContent = `${current}\n${content}`;
        if (mode === 'prepend' && current) nextContent = `${content}\n${current}`;
        return `${text.slice(0, start)}${nextContent}\n${text.slice(end)}`;
    }

    protected generateAsciiTree(folder: TFolder, currentDepth: number, maxDepth: number): string {
        if (currentDepth > maxDepth) return '';
        const indent = '  '.repeat(currentDepth);
        let result = `${indent}- ${folder.name || '/'}\n`;

        const children = folder.children.slice().sort((a, b) => a.name.localeCompare(b.name));
        for (const child of children) {
            if (child instanceof TFolder) {
                result += this.generateAsciiTree(child, currentDepth + 1, maxDepth);
            } else {
                result += `${'  '.repeat(currentDepth + 1)}- ${child.name}\n`;
            }
        }
        return result;
    }

    // ── Quick Cook launcher ────────────────────────────────

    private launchQuickCook(
        promptId: string,
        promptName: string,
        initialText?: string,
        onCompose?: (recipe: string) => Promise<void>,
    ): void {
        // Delegate to QuickCookModal — lives at src/QuickCookModal.ts (parent of settings/)
        try {
            const { QuickCookModal } = require('../QuickCookModal');
            new QuickCookModal(this.app, this.plugin, {
                mode: 'compose',
                initialText: initialText || '',
                onCompose: async (recipe: string) => {
                    if (onCompose) await onCompose(recipe);
                },
            }).open();
        } catch (e) {
            new Notice('Quick Cook modal not available: ' + (e as any).message, 5000);
            console.error('[SettingsTab] QuickCookModal load error:', e);
        }
    }

    // ── Anchor helpers (for sidebar navigation) ────────────

    protected registerCommandAnchor(id: string, label: string, el: HTMLElement): void {
        this.commandAnchorMap.set(id, { label, el });
    }

    protected scrollToCommand(anchorId: string): void {
        const target = this.commandAnchorMap.get(anchorId);
        if (target) {
            target.el.scrollIntoView({ behavior: 'auto', block: 'center' });
            return;
        }
        const domTarget = this.containerEl.querySelector(`[data-jump-id="${anchorId}"]`) as HTMLElement | null;
        if (domTarget) domTarget.scrollIntoView({ behavior: 'auto', block: 'center' });
    }

    protected scrollToSection(sectionKey: string): void {
        const target = this.sectionAnchors[sectionKey];
        if (target) target.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
}

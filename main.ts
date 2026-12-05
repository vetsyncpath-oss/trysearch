import { trackSearchWorkspaceInteraction } from './library/SearchWorkspaceInteraction';
import type { SearchProgressListener } from './library/SearchExecution';
import { formatSearchNotice } from './library/SearchCopy';
import {
    App,
    Editor,
    Notice,
    Plugin,
    EditorRange,
    TFile,
    MarkdownView,
    moment,
    WorkspaceLeaf
} from 'obsidian';
import NoteAIAssistantSettingsTab from './settings';
import {
    NoteAIAssistantSettings,
    DEFAULT_SETTINGS,
    PromptSetting,
    EditorContext,
    OutputDestination,
    QUIZ_INSTRUCTION_BLOCK,
    ChatProvider,
    DEFAULT_PDF_EXTRACTION_SETTINGS,
} from './types';
import {
    DEFAULT_PROMPT_MODULE_CONFIG,
    normalizePromptModuleConfig,
} from './enrich/promptModules';
import { AIEngine } from './AiEngine';
// [VAM] Гвард системы идентификации (Vault Access Manager) + плагиновый клей.
// vam-guard.ts — ОФИЦИАЛЬНЫЙ вендорский файл из поставки VAM (v0.5.10,
// протокол v4): обновление = замена файла целиком, локальные правки запрещены.
import { vamGuard, type VamGate } from './vam-guard';
import { describeVamStatus, describeVamReason, vamAllowsWork } from './vam-bridge';
import { VamStatusModal } from './VamStatusModal';
// [PATCH] Каталог провайдеров — единый источник правды (используется в миграции).
import { isKnownProvider, getKnownProviderIds, getSafeLibraryContextChars, getSafeLibraryPageChars, getContextWindow } from './providers';
// [REFACTOR] Миграция настроек и обработка вывода вынесены в отдельные модули.
import { migrateSettings } from './SettingsMigrator';
import { buildOutputContent, handleOutput as handleOutputExternal } from './OutputHandler';
import { BatchManager } from './chat/BatchManager';
import { ParaphraseHelper } from './ParaphraseHelper';
// [GRAMMAR] Проверка грамматики: LLM-блоки / CM6-подчёркивания.
import { GrammarModule } from './GrammarModule';
import { RagManager } from './RagManager';
import { RagWorkflow } from './RagWorkflow';
import { ImageManager } from './chat/ImageManager';
import { ChatView, VIEW_TYPE_CHAT } from './chat/ChatView';
import { CompanionService } from './chat/CompanionService';
import { Orchestrator } from './chat/Orchestrator';
import { AgentManager } from './agent/AgentManager';
import { MentionsRetriever } from './MentionsRetriever';
import { LibraryRetriever } from './library/LibraryRetriever';
import { isSearchCancelled } from './library/SearchExecution';
import type { LibraryCursor, LibrarySearchPath } from './library/LibraryRetriever';  // [C1] для типизации resolveLibraryVariable; [Ф1] единый union
// [SEARCH-V2 / Ф0] Настройки поискового движка (Док. 5, Часть V) + верификационный каркас.
import type { SearchEngineSettings } from './types';
import { resolveSearchEngineSettings } from './types';
// [PHASE 0 / G0 — Док. 5, III.1] GoldenRunner — прогон golden-набора для базовой линии.
import { GoldenRunner } from './library/GoldenRunner';
// [LEXICAL-SWEEP] Диагностический прогон лексических кейсов через ЖИВОЙ движок
// (тот же принцип, что GoldenRunner: dev-команда → JSON-отчёт в .library-golden/).
import { LexicalSweepRunner } from './library/LexicalSweepRunner';
// [BODY-SEARCH-CACHE v1.0] Persisted body search cache — replaces TranslationIndex.findRareTerms.
import { BodySearchCache } from './library/BodySearchCache';
// [SAVED-CHATS] Manually saved chat sessions with 3-day TTL.
import { ChatSavesManager } from './chat/ChatSavesManager';
import { PdfTranslationHelper } from './pdf/PdfTranslationHelper';
import { ContextAssembler } from './chat/ContextAssembler';
import { NoteSemanticManager } from './NoteSemanticManager';
import { ReferenceStore } from './ReferenceStore';
import { ReferenceIndexer, classifyFile } from './ReferenceIndexer';
import { isExcalidrawView } from './TextUtils';
import { DebugLogger } from './DebugLogger';
import { installDevLogBridge } from './DevLogBridge';
import { VariableInputModal } from './modals';
import {
    SimilarNotesView,
    VIEW_TYPE_SIMILAR_NOTES,
    registerSimilarNotesView,
    activateSimilarNotesView,
} from './SimilarNotesView';
import {
    registerAllCommands as registerAllPluginCommands,
    registerChainCommands as registerPluginChainCommands,
    registerCustomCommands as registerPluginCustomCommands,
    registerDebugCommands as registerPluginDebugCommands
} from './PluginCommandRegistrars';
import { launchQuizFromText, parseCards } from './QuizLauncher';
// [ENRICH-PATCHSET] imports for unified enrich flow
import { OntologyService } from './enrich/OntologyService';
import { normalizeEnrichPresetConfig } from './enrich/EnrichPresets';

// [FIX] Интерфейс для контекста выполнения промптов — заменяет мок Editor.
// Позволяет выполнять промпты программно без создания хрупкой имитации
// Obsidian Editor API, которая ломается при каждом обновлении ядра.
interface PromptExecutionContext {
    /** Входной текст (аналог selection/content) */
    inputContent: string;
    /** Активный файл (может быть null) */
    file: TFile | null;
    /** Дополнительные переменные для подстановки в prompt */
    variableOverrides?: Record<string, string>;
    /** Коллбэк для захвата вывода вместо записи в редактор */
    onOutput?: (text: string) => void;
}

export default class NoteAIAssistantPlugin extends Plugin {
    settings: NoteAIAssistantSettings;

    // Core Engines
    aiEngine: AIEngine;
    batchManager: BatchManager;
    paraphraseHelper: ParaphraseHelper;
    // [GRAMMAR] Оркестратор грамматики (создаётся в onload после aiEngine,
    // расширение CM6 регистрируется через registerEditorExtension).
    grammarModule: GrammarModule;
    ragManager: RagManager;
    ragWorkflow: RagWorkflow;
    noteSemanticManager: NoteSemanticManager;
    imageManager: ImageManager;
    agentManager: AgentManager;

    // Единый ретривер поверх плагина Mentions (чат / агент / компаньон).
    mentionsRetriever: MentionsRetriever;

    // Ретривер «глав из литературы» поверх плагина Library Search + PDF-резолв.
    libraryRetriever: LibraryRetriever;

    /**
     * [BODY-SEARCH-CACHE v1.0] Persisted body search cache.
     *
     * Initialized AFTER libraryRetriever (needs aliasState from it).
     * Subscribes to TranslationIndex invalidation callbacks.
     * Used by LibraryRetriever.tryBodyFallback as primary body search engine.
     * Falls back to TranslationIndex.findRareTerms if cache miss or disabled.
     */
    bodySearchCache: BodySearchCache;

    /**
     * [SAVED-CHATS] Manually saved chat sessions with 3-day TTL.
     */
    chatSavesManager: ChatSavesManager;

    // [ENRICH-PATCHSET] Единый OntologyService — источник правды для онтологии
    // vault (axes, properties, tagIndex, classifyTag). Заменяет дублирующие
    // кеши в AgentToolRegistry и collectVaultTags/Properties в ChatView.
    ontologyService: OntologyService;

    // [FIX M-1] Единый экземпляр PdfTranslationHelper для всего плагина.
    // Раньше LibraryRetriever создавал свой собственный через back-compat
    // fallback, а ChatView monkey-patch'ил свой на plugin — это означало
    // два независимых кеша translationPlugin. PR-3 контракт требовал один
    // экземпляр: только так reconnect() в одном месте обновляет кеш везде.
    pdfTranslationHelper: PdfTranslationHelper;

    // [FIX M-2] Единый экземпляр ContextAssembler для всего плагина.
    // Раньше создавался лениво в ChatView и monkey-patch'ился на plugin —
    // AgentTools.harvestContextForNote тихо возвращал пустой контекст
    // до первого открытия чата. PR-5 контракт требовал владение на уровне
    // плагина, чтобы agent tools работали сразу после загрузки.
    contextAssembler: ContextAssembler;

    // [REF] Reference collection (translated PDFs) — sidecar + dedicated indexer.
    referenceStore: ReferenceStore;
    referenceIndexer: ReferenceIndexer;

    // [Phase 5] Single plugin-level companion (shared budget/cache/sink) + orchestrator.
    companion: CompanionService;
    orchestrator: Orchestrator;

    // UI Elements
    statusBarItem: HTMLElement;
    private statusTimer: number | null = null;

    // ─── [VAM] Система идентификации ────────────────────────────────────────
    // Гвард создаётся ПЕРВОЙ операцией onload() и освобождается ПЕРВОЙ
    // операцией onunload() (гайд §4.3/§4.5). Публичен: AIEngine читает его
    // через vam-bridge в момент каждого запроса (двойная сверка, §9.3–§9.4).
    public vam: VamGate | null = null;

    /** [VAM] Мягкий режим — сессионный обход гейта (включает владелец через
     *  скрытый бэкдор в статусной модалке: 10 ЛКМ по телу модалки). В data.json
     *  НЕ пишется — после перезапуска Obsidian сбрасывается. Пока включён:
     *  vamAllowsWork=true, события отзыва/погашения фона игнорируются. */
    public vamSoftMode = false;
    /** Обещание тяжёлой инициализации — поднимается РОВНО один раз, только
     *  после granted (отложенный старт без перезапуска Obsidian, гайд §2.4). */
    private vamCoreInit: Promise<void> | null = null;
    /** Ядро поднято и сейчас отозвано (гасим фон, ждём повторного входа). */
    private vamRevoked = false;
    /** Интервал embedding-sweep — храним id, чтобы погасить при отзыве. */
    private vamSweepTimer: number | null = null;

    // State Flags
    public isGenerating: boolean = false;

    // Track command IDs for safe unregistering
    private registeredCustomCommandIds: string[] = [];
    private registeredChainCommandIds: string[] = [];

    // Optimization: Command ID → Prompt lookup map
    private commandIdToPromptMap = new Map<string, PromptSetting>();

    // [FIX] Хранилище активных таймеров из vault listeners.
    // Позволяет корректно очищать их в onunload(), предотвращая
    // утечки памяти и обращения к уничтоженным менеджерам.
    private activeTimers: Set<ReturnType<typeof setTimeout>> = new Set();

    // ─── Lazy RAG init ────────────────────────────────────────────────────────
    private ragInitPromise: Promise<boolean> | null = null;

    // ─── Граф знаний: отдельная (лёгкая) инициализация, без эмбеддингов ─────────
    private graphInitPromise: Promise<void> | null = null;
    // Дебаунс-таймеры обновления графа по файлам (path → timer). Чистятся в onunload.
    private graphTimers: Map<string, number> = new Map();

    // ─── Ленивый sweep эмбеддингов ────────────────────────────────────────────
    private embeddingSweepRunning = false;

    // [SET-Q3 FIX] In-flight lock for saveSettings() — see method body.
    // Holds the currently-running save promise so concurrent callers can
    // attach to it instead of starting a parallel (racing) save.
    private _savePromise: Promise<void> | null = null;
    // [D4 / audit F12] Снапшоты последнего УСПЕШНОГО сохранения — «точка отсчёта»
    // для diff'а в saveSettings. Раньше снапшоты снимались в НАЧАЛЕ saveSettings
    // из уже-мутированного объекта → сравнение всегда давало false → needsAgentReload
    // был мёртв (AgentManager никогда не пересоздавался после смены провайдера/модели).
    private _lastSavedSnapshots: {
        agentSettings: string | null;
        provider: string;
        providerSettings: string | null;
    } | null = null;
    // [D4] Полный снапшот — для проверки «грязности» после ожидания in-flight лока
    // (мутации, сделанные во время чужого save, не должны теряться).
    private _lastSavedFull: string | null = null;

    public get isMobile(): boolean {
        // @ts-ignore – Obsidian internal
        return (window as any).app?.isMobile === true;
    }

    /**
     * Лёгкая/служебная модель для дешёвых фоновых операций (факт компаньона,
     * сжатие контекст-лога батчей). Пустые поля → { undefined, undefined },
     * и AIEngine подставит провайдера и модель основного чата.
     */
    public utilityModel(): { provider?: ChatProvider; model?: string } {
        return {
            provider: this.settings.utilityProvider || undefined,
            model: this.settings.utilityModel || undefined,
        };
    }

    /**
     * Модель компаньона: собственный override (factModel/factProvider) →
     * основной чат. (Лёгкая/utility-модель используется отдельно для батч-лога,
     * чтобы UI компаньона был простым «провайдер → модель, иначе как чат».)
     */
    public companionModel(): { provider?: ChatProvider; model?: string } {
        const c = this.settings.companion;
        if (c?.factModel || c?.factProvider) {
            return { provider: c.factProvider || undefined, model: c.factModel || undefined };
        }
        return { provider: undefined, model: undefined };
    }

    /**
     * [C1] Общий helper для разрешения {{library}} переменной.
     *
     * Используется в:
     *   - ChatView.resolveVariablesLocally (для custom prompts в чате).
     *   - resolvePromptVariables (для programmatic prompt execution).
     *
     * [C2] Всегда deep mode (одна страница целиком + курсор для продолжения).
     * [C3] Возвращает cursor для обновления librarySession в ChatView.
     *
     * @param rawQuestion Чистый пользовательский ввод (БЕЗ template-обвязки).
     * @param anchorFile   Якорный файл (активная заметка) для library-поиска.
     * @param opts         Опции (deepMode всегда true для {{library}}).
     * @returns { text: string; cursor?: LibraryCursor; searchPath?: LibrarySearchPath }
     */
    public async resolveLibraryVariable(
        rawQuestion: string,
        anchorFile: TFile | null,
        opts: { deepMode?: boolean; forceLibraryMode?: boolean; cursor?: LibraryCursor;
            signal?: AbortSignal; cancellationKey?: string; isInteractionActive?: () => boolean;
            onProgress?: SearchProgressListener; showShelfFollowup?: boolean } = {},
    ): Promise<{ text: string; cursor?: LibraryCursor; searchPath?: LibrarySearchPath; navStatus?: string }> {
        const lr = this.libraryRetriever;
        // A missing outline provider does not imply that local body and note
        // searches are unavailable. Let gather choose the usable fallback.
        if (!lr?.gather) return { text: '' };

        const q = (rawQuestion || '').trim();
        // [C-2 FIX] Используем rawQuestion, НЕ finalUserText (без template).
        // Если rawQuestion пустой — используем anchorFile как TFile (gather принимает TFile).
        // [H-1 FIX / ВОЛНА 5] — уже НЕ TFile: см. gatherInput ниже (basename).
        if (!q && !anchorFile) return { text: '' };

        try {
            // [H-1 FIX / ВОЛНА 5] TFile больше не передаётся в gather (контракт
            // сужен — gather(TFile) теперь явная ошибка): пустой вопрос + якорь →
            // basename заметки как строковый запрос (раньше: TFile → молча
            // пустой бандл всегда). Плейсхолдеры {{library}} с якорем начинают
            // работать по basename (фактически вариант 1 ВП-4 без guard —
            // фильтр мусорных имён — вопрос ВП-4 за владельцем).
            const gatherInput: string = q || (anchorFile ? anchorFile.basename : '');
            // [v8/FIX-A] Раньше здесь был ХАРДКОД pageMaxChars: 50000 —
            // настройка libraryPageMaxChars из Settings игнорировалась.
            // Теперь берём из settings (с fallback 50000 для обратной совместимости).
            const pageMaxChars = this.settings.libraryPageMaxChars ?? 50000;
            const bundle = await lr.gather(gatherInput, {
                anchorFile,
                signal: opts.signal,
                cancellationKey: opts.cancellationKey,
                isInteractionActive: opts.isInteractionActive,
                onProgress: opts.onProgress,
                // [C2] Всегда deep mode для {{library}}.
                deepMode: opts.deepMode ?? true,
                deep: { pageMaxChars, nextBookOnOverflow: true },
                // [FORCE-LIBRARY] Пробрасываем forceLibraryMode из ChatView.
                forceLibraryMode: opts.forceLibraryMode === true,
                // [TAIL-MAIN-1 FIX] Пробрасываем cursor из ChatView — без этого
                // пагинация library search была сломана (каждый вызов начинался
                // с начала, cursor return value был dead data).
                cursor: opts.cursor,
            });
            const showSearchNotice = (answeringFromLibrary = false) => {
                if (opts.signal?.aborted) return;
                const message = formatSearchNotice(bundle?.searchPath, bundle?.searchIncomplete, {
                    answeringFromLibrary,
                    cursor: bundle?.cursor,
                });
                if (message) new Notice(message, 6000);
            };
            if (bundle && (bundle.source !== 'none' || (bundle.cursor?.shelfOnly && bundle.cursor.shelf.length > 0))) {
                // [TAIL-MAIN-2 FIX] Используем libraryContextMaxChars из settings,
                // не хардкод 200000.
                // [v8/FIX-B] User setting ВСЕГДА приоритетнее provider-эвристики.
                // Раньше v7/C6 делал Math.min(userMax, providerMax) — provider
                // молча перебивал user setting. Это вызывало "library обрывался
                // на полстраницы" — user поставил 200K, а DeepSeek (64K context)
                // получал только 40K. gather возвращал 10+ страниц по 4K each =
                // 40K total, asGroundingText обрезал ровно на середине page 522.
                //
                // Теперь: user setting = hard limit. Provider-эвристика = только
                // WARNING в console (user сам решает, нужен ли ему больший лимит).
                const maxChars = this.settings.libraryContextMaxChars ?? 200000;

                // [v8] Soft warning — не перебиваем user setting, но предупреждаем.
                const providerSafe = getSafeLibraryContextChars(this.settings.apiProvider, maxChars);
                if (providerSafe < maxChars) {
                    console.warn(
                        `[Library] libraryContextMaxChars=${maxChars} превышает безопасный лимит ` +
                        `для ${this.settings.apiProvider} (contextWindow=${getContextWindow(this.settings.apiProvider)}, ` +
                        `safe=${providerSafe}). Возможен context overflow. ` +
                        `Если нужен больший лимит — уменьшите history budget или system prompt.`
                    );
                }

                // [v9] Детальное логирование для диагностики truncation.
                // БЕЗУСЛОВНОЕ — НЕ зависит от debugMode (чтобы работало сразу,
                // без необходимости включать debug + переоткрывать chat view).
                // Позволяет точно увидеть, ГДЕ обрезается текст:
                //   • Сколько страниц собрано
                //   • Суммарная длина ДО asGroundingText
                //   • Длина ПОСЛЕ asGroundingText (detect truncation)
                //   • Если truncation есть — показывает последние 300 chars
                //     перед обрезкой (чтобы понять, на какой странице cut)
                {
                    const bundlePages = (bundle as any).pages || (bundle as any).hits || [];
                    const pageCount = Array.isArray(bundlePages) ? bundlePages.length : 'unknown';
                    const rawTextBeforeFormat = JSON.stringify(bundle).length;
                    console.log(
                        `%c[Library] gather result: ${pageCount} pages, ` +
                        `raw bundle size=${rawTextBeforeFormat} chars, ` +
                        `pageMaxChars=${pageMaxChars}, ` +
                        `contextMaxChars=${maxChars}, ` +
                        `provider=${this.settings.apiProvider} ` +
                        `(contextWindow=${getContextWindow(this.settings.apiProvider)}, safe=${providerSafe})`,
                        'color:#fa4; font-weight:bold;'
                    );
                }

                const formattedText = lr.asGroundingText(bundle, maxChars);
                showSearchNotice(opts.showShelfFollowup === true && bundle.hits.length > 0 && !!formattedText.trim());

                // [v9 → FIX P1-4 + P3-36 / OVERHAUL] Диагностика усечения:
                // флаг читается с бандла (честный факт среза), контент книг
                // в консоль больше НЕ печатается (P3-36: три безусловных
                // console.log выводили последние 200 симв. реального текста
                // книг в продакшн-консоль без гейта debugMode).
                {
                    const formattedLen = formattedText.length;
                    const isTruncated = (bundle as any).__groundingTruncated === true;
                    console.log(
                        `%c[Library] asGroundingText: result=${formattedLen} chars ` +
                        `(limit=${maxChars}, truncated=${isTruncated})`,
                        'color:#fa4; font-weight:bold;'
                    );
                    if (isTruncated) {
                        console.warn(
                            `[Library] Context truncated at ${maxChars} chars (libraryContextMaxChars) — ` +
                            `уменьшите число контекстных страниц или поднимите лимит.`
                        );
                    }
                }

                return {
                    text: formattedText,
                    cursor: bundle.cursor,
                    // [AUDIT P1-2] Пробрасываем searchPath в ChatView для Notice.
                    searchPath: bundle.searchPath,
                    // [P0-FIX-1 / CUR-3 data-flow] Пробрасываем navStatus в ChatView.
                    // Раньше navStatus терялся здесь — ChatView не мог прокинуть
                    // его в footer, renderStaleFooter был dead code.
                    navStatus: bundle.navStatus,
                };
            }
            showSearchNotice();
            // [P0-FIX-1] Даже при source === 'none' возвращаем navStatus —
            // это критически важно для cursor-version-mismatch / cursor-pdf-missing
            // (когда gather возвращает bundle без hits, но с navStatus).
            if (bundle && bundle.navStatus) {
                return { text: '', cursor: bundle.cursor, navStatus: bundle.navStatus };
            }
        } catch (e) {
            if (isSearchCancelled(e)) throw e;
            console.warn('[Plugin] resolveLibraryVariable failed:', e);
        }
        return { text: '' };
    }

    public async ensureRagReady(): Promise<boolean> {
        if (this.isMobile) {
            new Notice('⚠️ RAG / embedding features are not available on mobile.', 5000);
            return false;
        }

        if (!this.ragInitPromise) {
            this.ragInitPromise = (async (): Promise<boolean> => {
                try {
                    console.log('[Plugin] Lazy-loading RAG subsystem...');
                    await this.ragManager.load();
                    await this.noteSemanticManager.load();

                    // [REF] Load the sidecar and bind it so the retriever hydrates
                    // reference chunks from clean text instead of from disk.
                    await this.referenceStore.load();
                    this.ragManager.retriever.setReferenceStore(this.referenceStore);

                    // [GRAPH] Скан графа вынесен в ensureGraphReady() — он лёгкий,
                    // без эмбеддингов и не должен ждать загрузки тяжёлого вектор-стора.

                    console.log('[Plugin] RAG subsystem ready.');

                    // [SWEEP] Догоночная до-индексация изменённых файлов вскоре после
                    // загрузки — не блокирует, ловит правки, накопившиеся пока RAG был холодным.
                    if (this.settings.useEmbeddings && this.settings.autoIndexOnSave) {
                        setTimeout(() => void this.runEmbeddingSweep(), 3000);
                    }
                    return true;
                } catch (e) {
                    console.error('[Plugin] RAG subsystem failed to load:', e);
                    this.ragInitPromise = null;
                    return false;
                }
            })();
        }

        return this.ragInitPromise;
    }

    /** Лёгкая инициализация property-графа. Эмбеддинги не трогает, не ждёт RAG. */
    public ensureGraphReady(): Promise<void> {
        // [MOBILE-FIX #1] PropertyGraph scanVault сканирует все .md файлы в vault
        // (3979+ файлов). На мобильном это вызывает OOM / main thread block → crash.
        if (this.isMobile) return Promise.resolve();
        if (!this.settings.useKnowledgeGraph) return Promise.resolve();
        if (!this.graphInitPromise) {
            this.graphInitPromise = (async () => {
                try {
                    if (!this.ragManager.contextGraph.hasCompletedFullScan()) {
                        await this.ragManager.contextGraph.scanVault(false);
                    }
                } catch (e) {
                    console.error('[Plugin] Graph scan failed:', e);
                    this.graphInitPromise = null; // позволить повтор
                }
            })();
        }
        return this.graphInitPromise;
    }

    /** Обновление графа по файлу: дебаунс + requestIdleCallback, без блокировки UI. */
    private scheduleGraphUpdate(file: TFile) {
        // [MOBILE-FIX #2] Graph update тяжёлый на мобильном — пропускаем.
        if (this.isMobile) return;
        if (!this.settings.useKnowledgeGraph) return;
        const prev = this.graphTimers.get(file.path);
        if (prev) clearTimeout(prev);
        const t = window.setTimeout(() => {
            this.graphTimers.delete(file.path);
            const run = () => this.ragManager.contextGraph.processFile(file)
                .catch(e => console.error('[Graph] processFile failed:', e));
            if ('requestIdleCallback' in window) (window as any).requestIdleCallback(run);
            else run();
        }, 1500);
        this.graphTimers.set(file.path, t);
    }

    /** Регистрирует периодический ленивый sweep. registerInterval сам очистится в onunload;
     *  [VAM] id хранится отдельно — при отзыве доступа sweep гасится (quiesceForVam). */
    private startEmbeddingSweep() {
        if (this.isMobile) return;
        const minutes = Math.max(1, this.settings.ragSweepMinutes || 10);
        if (this.vamSweepTimer !== null) clearInterval(this.vamSweepTimer); // рестарт-безопасно
        const id = window.setInterval(() => {
            void this.runEmbeddingSweep();
        }, minutes * 60_000);
        this.vamSweepTimer = id;
        this.registerInterval(id);
    }

    /** Один проход ленивого sweep'а. Не форсит загрузку стора — ждёт, пока RAG прогрет.
     *  [VAM] Двойная сверка входа (§9.4): фоновая индексация — работа, требующая входа. */
    public async runEmbeddingSweep(): Promise<void> {
        if (this.isMobile) return;
        if (!this.settings.useEmbeddings || !this.settings.autoIndexOnSave) return;
        if (!vamAllowsWork(this)) return;
        if (this.isGenerating) return;
        if (this.embeddingSweepRunning) return;
        if (!this.ragManager.vectorStore?.isLoaded) return; // лениво: только на «горячем» RAG

        this.embeddingSweepRunning = true;
        try {
            const n = await this.ragManager.sweepChangedFiles(this.settings.ragSweepBatch || 25);
            if (n > 0) console.log(`[Sweep] re-indexed ${n} changed files`);
        } catch (e) {
            console.error('[Sweep] failed:', e);
        } finally {
            this.embeddingSweepRunning = false;
        }
    }

    public async openSimilarNotesForFile(file: TFile): Promise<void> {
        const ready = await this.ensureRagReady();
        if (!ready) return;

        const existingLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SIMILAR_NOTES);
        if (existingLeaves.length > 0) {
            const existingView = existingLeaves[0].view;
            if (existingView instanceof SimilarNotesView) {
                if (existingView.currentFile?.path === file.path) {
                    this.app.workspace.revealLeaf(existingLeaves[0]);
                    return;
                }
                await this.app.workspace.revealLeaf(existingLeaves[0]);
                await existingView.loadForFile(file);
                return;
            }
        }

        await activateSimilarNotesView(this.app);
        await new Promise(r => setTimeout(r, 50));

        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SIMILAR_NOTES);
        if (leaves.length === 0) return;

        const view = leaves[0].view;
        if (view instanceof SimilarNotesView) {
            if (!view.currentFile || view.currentFile.path !== file.path) {
                await view.loadForFile(file);
            }
        }
    }

    // =================================================================================================
    //  QUIZ PUBLIC API
    // =================================================================================================
    public launchQuizFromText(text: string): void {
        launchQuizFromText(this.app, text);
    }

    public parseQuizCards(text: string) {
        return parseCards(text);
    }

    // =================================================================================================
    //  STARTUP
    // =================================================================================================
    async onload() {
        console.log('🚀 Note AI Assistant plugin loaded');

        // [ITER-3 / DEV-LOG-BRIDGE v2 — АВТОСОКРАЩЕНИЕ] Dev-мост для консоли
        // (F12): сжатый лог поиска в буфер обмена ПОСТ-ФАКТУМ, без заранее
        // включённого debugMode. Буфер DebugLogger пишется всегда; мост
        // (DevLogBridge.ts) схлопывает повторы: серии одинаковых событий →
        // { count, first, last, distinctArgs }, повторяющиеся
        // последовательности → cycles[]. Убирается при выгрузке плагина.
        //   __naiSearchLog()            → сжатый JSON в буфер (Promise)
        //   __naiSearchLog('lib')       → только события поиска ([Lib]/[Cache]/[Pdf])
        //   __naiSearchLog('print')     → в консоль (строка), не clipboard
        //   __naiSearchLog('raw')       → серии с полными raw-массивами
        //   __naiSearchLog('full')      → БЕЗ сжатия (сырой вид)
        //   __naiSearchLog('clear')     → очистить буфер
        //   Флаги комбинируются пробелом: 'lib print', 'lib raw'.
        // (this as any) — obsidian.d.ts отсутствует в частичном репо, plain
        // this.register даёт новую TS-диагностику против baseline.
        (this as any).register(
            installDevLogBridge(() => this.settings as any)
        );

        // [VAM] Гвард — ПЕРВОЙ операцией onload (гайд §4.3): до загрузки
        // данных, регистрации команд и подписок на workspace. Хук onChange
        // поднимет ядро, когда вход подтвердится (в т.ч. позже в этой же
        // сессии — без перезапуска Obsidian, гайд §2.4).
        this.initVamGuard();
        this.register(trackSearchWorkspaceInteraction(this.app.workspace, window));

        // [VAM] Локальный минимум: статусная команда не требует входа (§5).
        // Зарегистрирована ДО ветвления — доступна и в «спящем» состоянии.
        this.registerVamStatusCommand();

        // [P3.3] Cleanup старого runtime-injected <style> элемента при загрузке.
        // Если плагин был обновлён без перезапуска Obsidian, старый
        // <style id="ai-chat-selection-styles"> может остаться в <head> из
        // предыдущей версии (когда chatViewStyles.ts инжектировал CSS через
        // injectSelectionStyles()). Удаляем его, чтобы избежать конфликтов
        // с новым static styles.css.
        try {
            const oldStyle = document.getElementById('ai-chat-selection-styles');
            if (oldStyle) {
                oldStyle.remove();
                console.log('[Plugin] Removed stale ai-chat-selection-styles <style> element on load');
            }
        } catch (e) {
            console.warn('[Plugin] Failed to remove stale style element on load:', e);
        }

        try {
            // [VAM] Тяжёлая инициализация — только при granted (гайд §4.4).
            // Вход уже пройден → обычный путь (announce=false: notice не нужен,
            // плагин и так грузится при старте Obsidian).
            if (vamAllowsWork(this)) {
                await this.ensureVamCore(false);
            }
            // [VAM] Не granted (pending/blocked): плагин инертен — ни команд,
            // ни подписок, ни AI-запросов. Ядро поднимет applyVamAvailability
            // по событию входа (см. initVamGuard).
        } catch (e) {
            console.error('Plugin initialization failed:', e);
            new Notice('⚠️ Note AI Assistant: Partial initialization. Some features may be unavailable.', 8000);
        }
    }

    // =================================================================================================
    //  [VAM] LIFECYCLE — тяжёлая инициализация гейтится сигналом входа
    // =================================================================================================

    /** Создание гварда (hook №1 pluginId + hook №2 события). Вызывается
     *  первой операцией onload, один раз за жизнь плагина. */
    private initVamGuard(): void {
        this.vam = vamGuard({
            pluginId: this.manifest.id,          // hook №1: экспонирование в системе
            // hook №2: события входа/отзыва — пересчёт доступности (§4.3)
            onChange: () => this.applyVamAvailability(),
            onRevoked: () => this.quiesceForVam(),   // отзыв ПОСЛЕ granted
            // [v4, permission-ось] политика менеджера запретила ЭТОТ плагин →
            // гасим себя целиком (паттерн из шапки вендорского файла):
            // сначала фоновые задачи (идемпотентно), затем best-effort disable.
            onForbidden: (info) => {
                const note = info?.note ? ` (${info.note})` : '';
                console.warn('[VAM] политика запрещает плагин:', info?.source, note);
                try { new Notice(`⛔ Note AI Assistant: политикой VAM плагин запрещён${note} — отключаюсь`, 7000); } catch { /* UI недоступен */ }
                this.quiesceForVam();
                try { (this.app as any).plugins?.disablePlugin?.(this.manifest.id); }
                catch (e) { console.warn('[VAM] self-disable failed:', e); }
            },
            // [v4, permission-ось] смена вердикта (allowed/regulated/forbidden):
            // пересборки команд не требуется (набор гейтится auth-осью в момент
            // запроса), поэтому достаточно журналирования для диагностики.
            onPermissionChange: (permission) => {
                console.log('[VAM] вердикт политики:', permission);
            },
        });
    }

    /** Локальная команда статуса: не требует входа, не трогает настройки.
     *  Показывает модалку вместо Notice; при отсутствии входа — 10 ЛКМ по
     *  телу модалки открывают мягкий режим (скрытый бэкдор владельца). */
    private registerVamStatusCommand(): void {
        this.addCommand({
            id: 'vam-status',
            name: 'AI: статус доступа (VAM)',
            callback: () => {
                const granted = vamAllowsWork(this);
                console.log('[VAM]', describeVamStatus(this.vam),
                    this.vamSoftMode ? '(мягкий режим)' : '');
                new VamStatusModal(this.app, {
                    granted,
                    softMode: this.vamSoftMode,
                    reasonText: granted ? null : describeVamReason(this.vam?.reason ?? null),
                    onSoftUnlock: () => this.enableVamSoftMode(),
                }).open();
            },
        });
    }

    /** [VAM] Мягкий режим (бэкдор владельца): работа без подтверждения VAM.
     *  Идемпотентен; сессионный — в настройки не пишется. После включения
     *  ядро поднимается как при granted, а погашенный после отзыва фон —
     *  возобновляется. */
    private enableVamSoftMode(): void {
        if (this.vamSoftMode) return;
        this.vamSoftMode = true;
        console.log('[VAM] мягкий режим включён (бэкдор статусной модалки)');
        try { new Notice('🔓 Note AI Assistant: мягкий режим — функции доступны без VAM', 5000); }
        catch { /* UI недоступен */ }
        if (this.vamCoreInit) {
            // ядро уже поднималось: если после отзыва погашено — поднимаем обратно
            if (this.vamRevoked) this.resumeForVam();
            return;
        }
        void this.ensureVamCore(true);
    }

    /** Пересчёт доступности по текущему сигналу (зовётся событиями гварда). */
    private applyVamAvailability(): void {
        if (!this.vam) return;
        if (this.vam.isGranted()) {
            if (this.vamRevoked && this.vamCoreInit) {
                // Повторный вход после отзыва: фон поднимаем обратно, БЕЗ
                // пере-инициализации ядра (оно уже поднято и живо).
                this.resumeForVam();
                return;
            }
            void this.ensureVamCore(true);
        }
        // blocked/pending: если ядро ещё не поднималось — остаёмся инертными;
        // если поднято — отзывающий путь делает onRevoked → quiesceForVam().
    }

    /** Поднять ядро ровно один раз (гонко-безопасно: событие входа может
     *  прилететь и во время onload, и позже — всегда один initCore). */
    private async ensureVamCore(announce: boolean): Promise<void> {
        if (this.vamCoreInit) return this.vamCoreInit;
        this.vamCoreInit = this.initCore();
        await this.vamCoreInit;
        if (announce) {
            new Notice('✅ Note AI Assistant: вход подтверждён — плагин активирован', 4000);
        }
        // [VAM] Отзыв мог прийти, пока шла инициализация (событие обгоняет
        // медленный initCore). Гасим то, что успело подняться в конце пути
        // (orchestrator/sweep стартуют в конце initCore).
        if (!vamAllowsWork(this)) this.quiesceForVam();
        return this.vamCoreInit;
    }

    /** Тело прежнего onload (дословно): loadSettings → менеджеры → команды.
     *  Вызывается ТОЛЬКО после granted. */
    private async initCore(): Promise<void> {
        try {
            await this.loadSettings();

            this.aiEngine = new AIEngine(this);
            this.batchManager = new BatchManager(this, this.aiEngine);
            this.paraphraseHelper = new ParaphraseHelper(this);

            // [GRAMMAR] Инициализация модуля грамматики. Расширение CM6
            // (StateField + декорации + mouse-обработчики) регистрируется для
            // ВСЕХ markdown-редакторов через registerEditorExtension — само по
            // себе оно пассивно (0 задач/запросов), активируется командами
            // «Grammar: check…» / «Grammar: toggle live mode».
            this.grammarModule = new GrammarModule(this);
            this.registerEditorExtension(this.grammarModule.getExtension());
            this.imageManager = new ImageManager(this.app);

            this.ragManager = new RagManager(this.app, this, this.aiEngine);
            this.ragWorkflow = new RagWorkflow(this.app, this);
            this.noteSemanticManager = new NoteSemanticManager(
                this.app,
                this,
                this.aiEngine,
                this.ragManager.contextGraph
            );
            this.agentManager = new AgentManager(this.app, this, this.settings);

            // Единый ретривер Mentions — зависит от ragManager.contextGraph и
            // noteSemanticManager (оба уже созданы выше). Деградирует мягко, если
            // плагин Mentions не установлен.
            this.mentionsRetriever = new MentionsRetriever(this.app, this);

            // [FIX M-1] Единый PdfTranslationHelper — создаётся ДО libraryRetriever,
            // чтобы тот получил его через конструктор (а не создавал свой через
            // back-compat fallback). Это закрывает PR-3 контракт: один кеш
            // translationPlugin на весь плагин. ChatView и ContextAssembler
            // переиспользуют this.pdfTranslationHelper вместо monkey-patching.
            this.pdfTranslationHelper = new PdfTranslationHelper(this.app);

            // [ENRICH-PATCHSET] OntologyService — создаётся ДО libraryRetriever
            // и AgentManager. AgentToolRegistry инжектится через setOntologyService()
            // ниже. ChatView и AgentTools делегируют buildVaultOntology сюда.
            //
            // [HOTFIX Stage 3.5-1] Передаём `this` (plugin) в OntologyService,
            // чтобы listeners регистрировались через plugin.registerEvent() —
            // это даёт Obsidian auto-cleanup при unload/hot-reload. Раньше
            // listeners регистрировались напрямую через this.app.metadataCache.on()
            // без plugin.registerEvent → memory leak при dev-reload (N× events
            // после N reload'ов).
            this.ontologyService = new OntologyService(this.app, this);

            // Ретривер глав из литературы (Library Search + PdfTranslationHelper).
            // Создаётся после mentionsRetriever — переиспользует его resolveNote.
            // [FIX M-1] Передаём общий pdfTranslationHelper третьим аргументом.
            this.libraryRetriever = new LibraryRetriever(this.app, this, this.pdfTranslationHelper);

            // [R-7a / Э1.6 — 2026-09-19] UI-мост: ретривер эмитит текстовые
            // уведомления через onUiNotice (слой данных не знает Obsidian UI);
            // плагин подписывается здесь и показывает Notice. Поведение для
            // пользователя идентично прежнему прямому new Notice в ретривере.
            this.libraryRetriever.onUiNotice((message) => { new Notice(message); });

            // [K-DOMAIN-2 FIX / v1.1] Build domain cache in background on plugin load.
            // This avoids lazy-build delay on first domain-scoped body search.
            //
            // [v1.1 / Fix #10] Раньше вызывал buildDomainChaptersCache() напрямую,
            // минуя _domainBuildPromise. Если параллельно приходил getDomainChapters()
            // (например, от быстрого запроса пользователя) — он видел _domainBuildPromise
            // === null и запускал ВТОРОЙ concurrent build. Теперь вызываем
            // ensureDomainBuildPromise() — единая точка входа, промис шарится.
            //
            // [DOMAIN-BOOST] Сначала ensureAliasStateLoaded() — иначе buildDomainChaptersCache
            // будет работать с пустым domainRegistry (aliasState лениво загружается
            // только при первом gather() запросе). После загрузки aliasState — registry
            // содержит все 22 domain из _domains секции medical-translations.json.
            // Также это делает domainRegistry доступным для Settings UI (ThematicBookBoostSection)
            // — без этого preload UI показывает "loading" при первом открытии.
            if (this.libraryRetriever) {
                void this.libraryRetriever.ensureAliasStateLoaded()
                    .then(() => this.libraryRetriever!.ensureDomainBuildPromise())
                    .then(() => {
                        DebugLogger.lib?.info?.('[DOMAIN] Alias state + domain cache built in background');
                    })
                    .catch(e => {
                        DebugLogger.lib?.warn?.('[DOMAIN] Alias state / domain cache build failed', e);
                    });
            }

            // [BODY-SEARCH-CACHE v2.0] Initialize persisted body search cache (V2 redesigned).
            // Must be AFTER libraryRetriever (needs aliasState from it).
            // V2 subscribes DIRECTLY to vault events — no TranslationIndex dependency.
            try {
                this.bodySearchCache = new BodySearchCache(this.app, this);
                await this.bodySearchCache.load();
                // V2: direct vault event subscription (modify/delete/rename/create)
                // for *.translations.md files. No TranslationIndex coupling.
                this.bodySearchCache.subscribeToVaultEvents();
                DebugLogger.lib?.info?.('[BODY-SEARCH-CACHE V2] initialized', {
                    filesCached: this.bodySearchCache.getStatus().filesCount,
                });
            } catch (e) {
                console.error('[BodySearchCache] initialization failed:', e);
            }

            // [BODY-SEARCH-CACHE v1.0] Background preload on layout ready.
            this.app.workspace.onLayoutReady(() => {
                if (this.bodySearchCache) {
                    void this.bodySearchCache.preloadIfStale();
                }
                // [SAVED-CHATS] Load saves + cleanup expired on startup.
                if (this.chatSavesManager) {
                    void this.chatSavesManager.load().then(() => {
                        return this.chatSavesManager.cleanupExpired();
                    }).catch(e => {
                        console.warn('[ChatSaves] startup cleanup failed:', e);
                    });
                }
            });

            // [SAVED-CHATS] Initialize ChatSavesManager.
            try {
                this.chatSavesManager = new ChatSavesManager(this.app, this);
                await this.chatSavesManager.load();
                DebugLogger.lib?.info?.('[SAVED-CHATS] initialized', {
                    savesCount: this.chatSavesManager.getSaves().length,
                });
            } catch (e) {
                console.error('[ChatSaves] initialization failed:', e);
            }

            // [BODY-SEARCH-CACHE v1.0] Commands for manual cache management.
            this.addCommand({
                id: 'rebuild-body-search-cache',
                name: 'Librarian: Rebuild body search cache',
                callback: async () => {
                    if (!this.bodySearchCache) {
                        new Notice('Body search cache not initialized');
                        return;
                    }
                    new Notice('🔄 Rebuilding body search cache...');
                    try {
                        await this.bodySearchCache.rebuildAll();
                        const status = this.bodySearchCache.getStatus();
                        new Notice(`✅ Body search cache rebuilt: ${status.filesCount} files (${(status.sizeBytes / 1024 / 1024).toFixed(1)} MB)`);
                    } catch (e) {
                        new Notice(`❌ Rebuild failed: ${e instanceof Error ? e.message : String(e)}`);
                    }
                },
            });

            this.addCommand({
                id: 'clear-body-search-cache',
                name: 'Librarian: Clear body search cache',
                callback: async () => {
                    if (!this.bodySearchCache) {
                        new Notice('Body search cache not initialized');
                        return;
                    }
                    await this.bodySearchCache.clear();
                    new Notice('🗑 Body search cache cleared');
                },
            });

            // Diagnostic queries use sequential public gather calls.
            // Results and DebugLogger events: library/golden/run-<timestamp>/.
            // Stable command ID preserves existing hotkeys.
            const addGoldenCommand = this.addCommand.bind(this);
            addGoldenCommand({
                id: 'run-golden-baseline',
                name: 'Librarian: Golden — standard search',
                callback: async () => {
                    if (!this.libraryRetriever) {
                        new Notice('Library retriever не инициализирован');
                        return;
                    }
                    new Notice('⏳ Golden: обычный поиск, подробные логи в library/golden…', 15000);
                    try {
                        const runner = new GoldenRunner(this);
                        const reportPath = await runner.runBaseline(1);
                        console.log('[GoldenRunner] report:', reportPath);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        new Notice(`❌ Golden baseline failed: ${msg}`, 10000);
                        console.error('[GoldenRunner] failed:', e);
                    }
                },
            });

            // Match the deep-mode entry used by the library variable without
            // doubling every standard batch. Both modes remain independently runnable.
            addGoldenCommand({
                id: 'run-golden-batch-deep',
                name: 'Librarian: Golden — deep search',
                callback: async () => {
                    if (!this.libraryRetriever) {
                        new Notice('Library retriever не инициализирован');
                        return;
                    }
                    new Notice('⏳ Golden: глубокий поиск, подробные логи в library/golden…', 15000);
                    try {
                        const reportPath = await new GoldenRunner(this).runBaseline(1, 'deep');
                        console.log('[GoldenRunner] deep report:', reportPath);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        new Notice(`❌ Golden deep failed: ${msg}`, 10000);
                        console.error('[GoldenRunner] deep failed:', e);
                    }
                },
            });

            // [TASK 17 — запрос владельца] Deep-движок golden-набора: Н1–Н7
            // (категория deep-concentration, Task 13-b) через gatherDeep с
            // принудительным deepSearchConcentrationMode (поисковик v6 +
            // CD/G-полка) на время прогона (настройки восстанавливаются).
            // Снапшот полки несёт границы глав (pageFrom/pageTo/спэн, cdScore,
            // chapterTitle) — живая верификация фиксов границ TASK 16 (F1–F6);
            // whole-book-подозрения (спэны/availablePages > 60) маркируются.
            // Отчёт: `.library-golden/deep-<ts>.json`.
            this.addCommand({
                id: 'run-golden-deep-engine',
                name: 'Librarian: Golden deep engine run (dev)',
                callback: async () => {
                    if (!this.libraryRetriever) {
                        new Notice('Library retriever не инициализирован');
                        return;
                    }
                    new Notice('⏳ Deep engine: Н1–Н7 через deep-движок с концентрацией…', 15000);
                    try {
                        const runner = new GoldenRunner(this);
                        const reportPath = await runner.runDeepEngine();
                        console.log('[GoldenRunner] deep report:', reportPath);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        new Notice(`❌ Golden deep engine failed: ${msg}`, 10000);
                        console.error('[GoldenRunner] deep failed:', e);
                    }
                },
            });

            // [Ф8 / III.9.1] Weight sweep — калибровка λ/μ/ν (и других констант)
            // по логам golden: сетка точек → traced-прогоны → отчёт с лучшей
            // точкой. Ворота G8-а требуют sweep с отчётом для КАЖДОЙ константы.
            this.addCommand({
                id: 'run-golden-weight-sweep',
                name: 'Librarian: Golden weight sweep (dev)',
                callback: async () => {
                    if (!this.libraryRetriever) {
                        new Notice('Library retriever не инициализирован');
                        return;
                    }
                    new Notice('⏳ Weight sweep: прогоняю сетку λ/μ/ν по golden-набору…', 15000);
                    try {
                        const runner = new GoldenRunner(this);
                        const reportPath = await runner.runWeightSweep();
                        new Notice(`✅ Sweep готов: ${reportPath}`, 10000);
                        console.log('[GoldenRunner] sweep report:', reportPath);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        new Notice(`❌ Weight sweep failed: ${msg}`, 10000);
                        console.error('[GoldenRunner] sweep failed:', e);
                    }
                },
            });

            // [Э0.5 / кросс-чек §8.2] Golden-решётка режимов (T1): 3 входа
            // (gather/continue/in-chapter) × cache on/off × warm/cold + деферред-
            // фантом-чек (U-8). Карта поведения по режимам — снимается ДО любых
            // изменений Э1+ (overhaul-план, «Первые шаги»).
            this.addCommand({
                id: 'run-golden-mode-lattice',
                name: 'Librarian: Golden mode lattice run (dev)',
                callback: async () => {
                    if (!this.libraryRetriever) {
                        new Notice('Library retriever не инициализирован');
                        return;
                    }
                    new Notice('⏳ Mode lattice: 12 ячеек (3 входа × cache × warm/cold) + фантом-чек…', 15000);
                    try {
                        const runner = new GoldenRunner(this);
                        const reportPath = await runner.runModeLattice();
                        new Notice(`✅ Lattice готов: ${reportPath}`, 10000);
                        console.log('[GoldenRunner] lattice report:', reportPath);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        new Notice(`❌ Mode lattice failed: ${msg}`, 10000);
                        console.error('[GoldenRunner] lattice failed:', e);
                    }
                },
            });

            // [LEXICAL-SWEEP] Прогон 8 лексических кейсов (цистит/меланома/пузырчатка/
            // МЗЛ и др.) через ЖИВОЙ gather() с трейсом: концепты + потерянные
            // токены + полка + трейс-декомпозиция (какой канал/фолбэк доставил
            // хиты). Отчёт в `.library-golden/lexical-sweep-<ts>.json` — прикрепить
            // в чат. Поведение поиска не меняет (только чтение).
            this.addCommand({
                id: 'run-lexical-sweep',
                name: 'Librarian: Lexical cases sweep (dev)',
                callback: async () => {
                    if (!this.libraryRetriever) {
                        new Notice('Library retriever не инициализирован');
                        return;
                    }
                    new Notice('⏳ Lexical sweep: прогоняю 8 кейсов через живой движок…', 15000);
                    try {
                        const runner = new LexicalSweepRunner(this);
                        const reportPath = await runner.runSweep();
                        new Notice(`✅ Lexical sweep готов: ${reportPath}`, 10000);
                        console.log('[LexicalSweepRunner] report:', reportPath);
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        new Notice(`❌ Lexical sweep failed: ${msg}`, 10000);
                        console.error('[LexicalSweepRunner] failed:', e);
                    }
                },
            });

            // [ENRICH-PATCHSET] Связать AgentToolRegistry с OntologyService.
            // AgentToolRegistry.buildVaultOntology() делегирует в OntologyService.
            if (this.agentManager?.registry?.setOntologyService) {
                this.agentManager.registry.setOntologyService(this.ontologyService);
            }

            // [FIX M-2] Единый ContextAssembler — создаётся после libraryRetriever
            // и pdfTranslationHelper. Это закрывает PR-5 контракт: agent tools
            // (AgentTools.harvestContextForNote) получают доступ к assembler
            // сразу после onload, без ожидания первого открытия ChatView.
            // ChatView будет переиспользовать this.contextAssembler.
            this.contextAssembler = new ContextAssembler(this.app, this, this.pdfTranslationHelper);

            // [PDF-LAYOUT] Применяем layout options из settings к pdfTranslationHelper.
            // Это активирует A1-3 (adaptive heading), B4-6 (section markers, paragraph),
            // 9 (continuation), D10 (Levenshtein TOC cross-reference).
            //
            // [P1.3 FIX] Добавлены 3 поля wholeChapterMode/maxWholeChapterPages/maxChapterChars,
            // которые ранее были объявлены в интерфейсе и имели UI, но НЕ передавались в
            // setLayoutOptions — Card «Загрузка глав» в ProviderSection была декорацией.
            this.applyPdfLayoutOptions();

            // [REF] Reference collection wiring. The note pipeline must skip these
            // files (predicate), and a full BM25 rebuild hydrates their text from
            // the sidecar (text provider) since it isn't a file substring.
            const pluginDir = this.manifest.dir
                || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
            this.referenceStore = new ReferenceStore(this.app, `${pluginDir}/reference-store.json`);
            this.referenceIndexer = new ReferenceIndexer(this, this.referenceStore);
            this.ragManager.setReferencePredicate(p => classifyFile(p, this.settings));
            this.ragManager.setReferenceTextProvider(id => {
                const r = this.referenceStore.getRecord(id);
                return r ? `${r.ru}\n${r.en}` : null;
            });

            // [Phase 5] Companion + orchestrator. The orchestrator stays dormant
            // until the chat view becomes active and a chat leaf exists.
            this.companion = new CompanionService(this.app, this);
            this.orchestrator = new Orchestrator(this.app, this, this.companion);
            this.orchestrator.start();

            this.registerView(
                VIEW_TYPE_CHAT,
                (leaf) => new ChatView(leaf, this)
            );

            registerSimilarNotesView(this);
            this.setupStatusBar();
            this.registerVaultListeners();
            this.addSettingTab(new NoteAIAssistantSettingsTab(this.app, this));
            this.buildCommandLookupMap();
            this.registerAllCommands();
            this.registerDebugCommands();
            this.registerQuizCommands();

            // [GRAPH] Лёгкий скан графа отложенно, независимо от RAG.
            this.app.workspace.onLayoutReady(() => {
                void this.ensureGraphReady();
            });

            // [SWEEP] Периодическая ленивая до-индексация изменённых файлов.
            this.startEmbeddingSweep();

            // Ручной триггер sweep'а, не дожидаясь таймера.
            this.addCommand({
                id: 'rag-sweep-now',
                name: 'RAG: проиндексировать изменённые файлы сейчас',
                callback: async () => {
                    const ready = await this.ensureRagReady(); // ручной вызов МОЖЕТ загрузить стор
                    if (!ready) return;
                    const n = await this.ragManager.sweepChangedFiles(1000); // без капа
                    new Notice(n > 0 ? `✅ Проиндексировано: ${n}` : 'Изменений нет.');
                },
            });

        } catch (e) {
            console.error('Plugin initialization failed:', e);
            new Notice('⚠️ Note AI Assistant: Partial initialization. Some features may be unavailable.', 8000);
        }
    }

    /** [VAM] Отзыв ПОСЛЕ поднятия ядра: погасить весь «работающий вход»
     *  плагина — фоновые LLM-задачи, in-flight запросы, живые режимы.
     *  Ядро НЕ выгружается: повторный вход оживляет его через resumeForVam.
     *  Идемпотентен. */
    private quiesceForVam(): void {
        if (!this.vamCoreInit) return;         // ядро не поднималось — гасить нечего
        // Мягкий режим включён владельцем: сознательный обход — события отзыва
        // игнорируем (фон жив, AI-запросы проходят через vamAllowsWork).
        if (this.vamSoftMode) {
            console.log('[VAM] мягкий режим: отзыв проигнорирован');
            return;
        }
        const alreadyRevoked = this.vamRevoked;
        this.vamRevoked = true;

        // 1) Фоновые LLM-триггеры/задачи — стоп (до того, как они уйдут в AIEngine).
        try { this.orchestrator?.stop(); } catch (e) { console.warn('[VAM] orchestrator stop failed:', e); }
        try {
            if (this.vamSweepTimer !== null) {
                clearInterval(this.vamSweepTimer);
                this.vamSweepTimer = null;
            }
        } catch (e) { console.warn('[VAM] sweep stop failed:', e); }

        // 2) In-flight LLM-запросы — отмена (грамматика: свой контроллер;
        // агент: cancelActiveRequest; чат доедет сам, результат discard'ится
        // гейтом AIEngine при двойной сверке §9.4).
        try { this.grammarModule?.suspend(); } catch (e) { console.warn('[VAM] grammar suspend failed:', e); }
        try { this.agentManager?.cancelActiveRequest?.(); } catch (e) { console.warn('[VAM] agent cancel failed:', e); }

        if (!alreadyRevoked) {
            new Notice('⛔ Note AI Assistant: доступ отозван — AI-функции приостановлены (VAM)', 6000);
        }
    }

    /** [VAM] Повторный вход после отзыва: поднять фон обратно без
     *  пере-инициализации (ядро и менеджеры живы, инициализация один раз). */
    private resumeForVam(): void {
        this.vamRevoked = false;
        try { this.orchestrator?.start(); } catch (e) { console.warn('[VAM] orchestrator restart failed:', e); }
        try { this.startEmbeddingSweep(); } catch (e) { console.warn('[VAM] sweep restart failed:', e); }
        new Notice('✅ Note AI Assistant: доступ восстановлен — AI-функции возобновлены', 4000);
    }

    // =================================================================================================
    //  CLEANUP
    // =================================================================================================
    async onunload() {
        console.log('🔌 Note AI Assistant plugin unloaded');

        // [VAM] Гвард — ПЕРВОЙ операцией выгрузки (гайд §4.5): гасит опрос и
        // подписки, чтобы события системы больше не будили выгружаемый плагин
        // (и чтобы quiesceForVam не стартовал во время teardown).
        try {
            this.vam?.dispose();
            this.vam = null;
        } catch (e) {
            console.warn('[VAM] guard dispose failed:', e);
        }

        // [GRAMMAR] Abort in-flight проверок + чистка таймеров live-режима.
        // CM6-расширения снимаются самим Obsidian при unload плагина.
        try {
            this.grammarModule?.dispose();
        } catch (e) {
            console.warn('[Grammar] dispose failed on unload:', e);
        }

        // [BODY-SEARCH-CACHE v2.0] Cleanup on unload.
        // V2 uses unload() — single method that:
        //   1. Cancels pending save/rebuild timers
        //   2. Aborts in-flight rebuildAll (soft)
        //   3. Unsubscribes from vault events
        //   4. Saves if dirty
        //   5. Flushes save queue
        try {
            if (this.bodySearchCache) {
                await this.bodySearchCache.unload();
                console.log('[BodySearchCache V2] unloaded');
            }
        } catch (e) {
            console.warn('[BodySearchCache V2] unload failed:', e);
        }

        // [FIX P1-9/P3-38 / OVERHAUL] Flush miss-report коллектора при выгрузке:
        // дебаунс 10 с не успевал сработать — до 10 с записей (промахи/rescue/
        // zero-hit) терялись при каждой перезагрузке плагина. Петля обучения
        // словаря больше не теряет хвост.
        try {
            if (this.libraryRetriever) {
                await this.libraryRetriever.flushMissReportOnUnload();
            }
        } catch (e) {
            console.warn('[MissReport] flush on unload failed:', e);
        }

        // [P3.3] Cleanup старого runtime-injected <style> элемента.
        // Раньше chatViewStyles.ts инжектировал CSS через injectSelectionStyles()
        // с id="ai-chat-selection-styles". После миграции в styles.css (P3.2)
        // этот элемент больше не создаётся, но если пользователь обновил плагин
        // без перезапуска Obsidian, старый <style> может остаться в <head> и
        // конфликтовать с новым styles.css. Удаляем его при unload.
        try {
            const oldStyle = document.getElementById('ai-chat-selection-styles');
            if (oldStyle) {
                oldStyle.remove();
                console.log('[Plugin] Removed stale ai-chat-selection-styles <style> element');
            }
        } catch (e) {
            console.warn('[Plugin] Failed to remove stale style element:', e);
        }

        // [P0.4] Гарантированно отменяем активные AI-запросы до dispose'а
        // менеджеров. dispose() в AgentManager, по идее, должен это делать
        // сам, но мы не можем полагаться на это без исходников — вызываем
        // явно. cancelActiveRequest должен быть idempotent.
        try {
            this.agentManager?.cancelActiveRequest?.();
        } catch (e) {
            console.warn('[Plugin] agentManager.cancelActiveRequest failed on unload:', e);
        }

        // [P0.4] Очищаем статический ChatView.diskPersistTimer — иначе pending
        // setTimeout может сработать после unload и попытаться записать в
        // уже уничтоженный plugin. ChatView уже импортирован в этом файле
        // (import { ChatView, VIEW_TYPE_CHAT } from './chat/ChatView'); используем
        // static-доступ. Каждое открытое view получит onClose при unload
        // Obsidian'ом, и там мы уже чистим timer — здесь defensive cleanup.
        try {
            // @ts-ignore — diskPersistTimer приватное static-поле; доступ
            // через any безопасен, мы только чистим таймер.
            const CV = ChatView as any;
            if (CV?.diskPersistTimer !== null && CV?.diskPersistTimer !== undefined) {
                window.clearTimeout(CV.diskPersistTimer);
                CV.diskPersistTimer = null;
            }
        } catch (e) {
            console.warn('[Plugin] ChatView.diskPersistTimer cleanup skipped:', e);
        }

        // [Phase 5] Stop background triggers/timers first.
        this.orchestrator?.stop();

        // [FIX] Очищаем все активные таймеры из vault listeners
        // перед тем, как уничтожать менеджеры. Это предотвращает
        // "Cannot read properties of undefined" ошибки при быстром
        // создании файла и немедленной выгрузке плагина.
        for (const timer of this.activeTimers) {
            clearTimeout(timer);
        }
        this.activeTimers.clear();

        // [GRAPH] Гасим дебаунс-таймеры обновления графа.
        for (const t of this.graphTimers.values()) {
            clearTimeout(t);
        }
        this.graphTimers.clear();

        try {
            if (this.noteSemanticManager?.isLoaded) {
                await this.noteSemanticManager.save(true);
            }
        } catch (e) {
            console.warn('[Plugin] Failed to flush note embeddings on unload:', e);
        }

        try {
            if (this.ragManager?.vectorStore?.isLoaded) {
                await this.ragManager.vectorStore.saveStore();
            }
        } catch (e) {
            console.warn('[Plugin] Failed to flush vector store on unload:', e);
        }

        try {
            // [REF] Flush the reference sidecar and the BM25 index on unload.
            await this.referenceStore?.save(true);
            await this.ragManager?.persistBM25Now?.();
        } catch (e) {
            console.warn('[Plugin] Failed to flush reference store / BM25 on unload:', e);
        }

        if (this.statusTimer) {
            clearTimeout(this.statusTimer);
            this.statusTimer = null;
        }

        if (this.statusBarItem) {
            this.statusBarItem.remove();
        }

        if (this.agentManager?.dispose) {
            await this.agentManager.dispose();
        }

        // [ENRICH-PATCHSET] Cleanup OntologyService
        try {
            this.ontologyService?.dispose();
        } catch (e) {
            console.warn('[Plugin] OntologyService dispose failed:', e);
        }

        this.registeredCustomCommandIds.forEach(id => {
            try {
                // @ts-ignore - Obsidian internal API
                if (this.app.commands?.removeCommand) {
                    this.app.commands.removeCommand(id);
                }
            } catch (e) {
                console.warn('Failed to unregister command:', id, e);
            }
        });

        this.registeredChainCommandIds.forEach(id => {
            try {
                // @ts-ignore - Obsidian internal API
                if (this.app.commands?.removeCommand) {
                    this.app.commands.removeCommand(id);
                }
            } catch (e) {
                console.warn('Failed to unregister chain command:', id, e);
            }
        });

        this.app.workspace.detachLeavesOfType(VIEW_TYPE_CHAT);
        this.app.workspace.detachLeavesOfType(VIEW_TYPE_SIMILAR_NOTES);
    }

    // =================================================================================================
    //  QUIZ COMMANDS
    // =================================================================================================
    private registerQuizCommands(): void {
        this.addCommand({
            id: 'start-quiz-from-note',
            name: 'Start Quiz from Current Note',
            checkCallback: (checking: boolean) => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) {
                    if (!checking) {
                        this.startQuizFromFile(activeFile);
                    }
                    return true;
                }
                return false;
            }
        });

        this.addCommand({
            id: 'start-quiz-from-selection',
            name: 'Start Quiz from Selection',
            checkCallback: (checking: boolean) => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (view && view.editor.somethingSelected()) {
                    if (!checking) {
                        const selection = view.editor.getSelection();
                        this.launchQuizFromText(selection);
                    }
                    return true;
                }
                return false;
            }
        });
    }

    private async startQuizFromFile(file: TFile): Promise<void> {
        try {
            const content = await this.app.vault.read(file);
            this.launchQuizFromText(content);
        } catch (e) {
            console.error('[Plugin] Failed to start quiz from file:', e);
            new Notice('Failed to read file for quiz.');
        }
    }

    // =================================================================================================
    //  UI & STATUS BAR
    // =================================================================================================
    private setupStatusBar() {
        this.statusBarItem = this.addStatusBarItem();
        this.statusBarItem.addClass('mod-clickable');
        this.statusBarItem.hide();
        this.statusBarItem.addEventListener('click', () => {
            if (this.ragManager?.indexingStatus?.isIndexing) {
                new Notice("🛑 Stopping Indexing...");
                this.ragWorkflow.stopIndexingCommand();
            }
        });
    }

    async activateChatView() {
        const { workspace } = this.app;
        let leaf: WorkspaceLeaf | null = null;
        const leaves = workspace.getLeavesOfType(VIEW_TYPE_CHAT);
        if (leaves.length > 0) {
            leaf = leaves[0];
        } else {
            leaf = workspace.getRightLeaf(false);
            if (leaf) {
                await leaf.setViewState({ type: VIEW_TYPE_CHAT, active: true });
            }
        }

        if (leaf) {
            workspace.revealLeaf(leaf);
        }
    }

    public setIndexingState(active: boolean, message: string = "") {
        if (this.statusTimer) {
            clearTimeout(this.statusTimer);
            this.statusTimer = null;
        }
        if (!active) {
            if (message) {
                this.statusBarItem.setText(message);
                this.statusBarItem.show();
                this.statusTimer = window.setTimeout(() => {
                    this.statusBarItem.hide();
                    this.statusBarItem.setText("");
                    this.statusTimer = null;
                }, 3000);
            } else {
                this.statusBarItem.hide();
            }
        } else {
            this.statusBarItem.setText(message);
            this.statusBarItem.show();
            this.statusBarItem.title = "Click to Stop Indexing";
        }
    }

    updateStatusBar(text: string) {
        if (this.statusTimer) {
            clearTimeout(this.statusTimer);
            this.statusTimer = null;
        }
        if (!text) {
            this.statusBarItem.hide();
        } else {
            this.statusBarItem.setText(text);
            this.statusBarItem.show();
        }
    }

    // =================================================================================================
    //  VAULT LISTENERS
    // =================================================================================================
    private registerVaultListeners() {
        // ── MODIFY ──────────────────────────────────────────────────────────────
        this.registerEvent(
            this.app.vault.on('modify', (file) => {
                if (!(file instanceof TFile) || file.extension !== 'md') return;
                // Граф — лёгкий, вально-широкий, через idle. Эмбеддинги НЕ трогаем
                // здесь: их обновляет фоновый ленивый sweep по mtime (runEmbeddingSweep).
                this.scheduleGraphUpdate(file);
            })
        );

        // ── CREATE ──────────────────────────────────────────────────────────────
        this.registerEvent(
            this.app.vault.on('create', (file) => {
                if (!(file instanceof TFile) || file.extension !== 'md') return;

                // [FIX] Таймер через Set, чтобы очистить его в onunload.
                // metadataCache для нового файла может быть ещё не готов — небольшая задержка.
                const timer = setTimeout(() => {
                    this.activeTimers.delete(timer);
                    // [MOBILE-FIX #6] scheduleGraphUpdate уже имеет isMobile guard,
                    // но лишний setTimeout тоже не нужен на мобильном.
                    if (this.isMobile) return;
                    this.scheduleGraphUpdate(file);
                    // Эмбеддинги подхватит sweep по mtime — здесь ничего не делаем.
                }, 500);

                this.activeTimers.add(timer);
            })
        );

        // ── DELETE ──────────────────────────────────────────────────────────────
        this.registerEvent(
            this.app.vault.on('delete', async (file) => {
                if (!(file instanceof TFile) || file.extension !== 'md') return;

                if (this.isMobile) return;
                if (!this.ragManager?.vectorStore?.isLoaded) return;

                try {
                    this.noteSemanticManager?.removeByPath(file.path);
                    this.ragManager.vectorStore.removeFile(file.path);
                    await this.ragManager.vectorStore.saveStore();
                    // [REF] Drop any reference sidecar records for this file too.
                    this.referenceStore?.removeFile(file.path);
                    void this.referenceStore?.save();
                } catch (e) {
                    console.error('[Plugin] RAG cleanup failed on delete:', e);
                }
            })
        );

        // ── RENAME ─────────────────────────────────────────────────────────────
        this.registerEvent(
            this.app.vault.on('rename', async (file, oldPath) => {
                if (!(file instanceof TFile) || file.extension !== 'md') return;

                // Граф: точечно снять старый путь и поставить новый в дебаунс —
                // вместо полного scanVault(true) на каждое переименование.
                this.ragManager.contextGraph.removeFile(oldPath);
                this.scheduleGraphUpdate(file);

                if (this.isMobile) return;
                if (!this.ragManager?.vectorStore?.isLoaded) return;

                try {
                    if (this.noteSemanticManager?.isLoaded && !classifyFile(file.path, this.settings)) {
                        this.noteSemanticManager.removeByPath(oldPath);
                        if (this.ragWorkflow?.isIndexable(file)) {
                            await this.noteSemanticManager.indexNote(file, true);
                        }
                    }

                    this.ragManager.vectorStore.removeFile(oldPath);
                    await this.ragManager.vectorStore.saveStore();

                    // [REF] Drop stale sidecar records under the old path.
                    this.referenceStore?.removeFile(oldPath);
                    void this.referenceStore?.save();

                    // Новый путь подхватит фоновый sweep по mtime — очередь не дёргаем.
                } catch (e) {
                    console.error('[Plugin] RAG update failed on rename:', e);
                }
            })
        );

        // ── CLASSIFIER + DOMAIN + CHAPTER CACHE INVALIDATION ────────────────
        // [STAGE 2] Invalidate classifier cache on vault changes.
        // Tier 5 (vault context) results могут стать stale при добавлении/удалении/переименовании .md файлов.
        // Инвалидация заставит classifier пересчитать class при следующем запросе.
        // Defensive: optional chaining — безопасно, если libraryRetriever ещё не создан.
        //
        // [C1 FIX] Also invalidate domainChaptersCache — otherwise domain scoping
        // uses stale file→domain mapping after user adds/renames/deletes outline notes.
        // And invalidate chapter text cache for .translations.md modifications.
        // [N12 FIX / ВОЛНА 6] Дебаунс инвалидации classifier-кеша (3с):
        // 'modify' любого .md срабатывает на КАЖДОМ автосохранении — раньше
        // каждая правка немедленно валила кеш классификации (и доменов —
        // гейт ниже), следующий поиск платил пересборку. Теперь одна
        // отложенная инвалидация на пачку правок.
        let classifierInvalidateTimer: ReturnType<typeof setTimeout> | null = null;
        const scheduleClassifierInvalidation = () => {
            if (classifierInvalidateTimer !== null) clearTimeout(classifierInvalidateTimer);
            classifierInvalidateTimer = setTimeout(() => {
                classifierInvalidateTimer = null;
                this.libraryRetriever?.invalidateClassifierCache();
            }, 3000);
        };
        const invalidateLibCaches = (file: TFile, event: 'create' | 'delete' | 'rename' | 'modify', oldPath?: string) => {
            if (!(file instanceof TFile) || file.extension !== 'md') return;
            // [N12 FIX / ВОЛНА 6] ГЕЙТ домен-кеша по релевантности: правка
            // посторонней заметки больше не валит domainChaptersCache.
            // Инвалидация — только если файл переводческий ИЛИ уже состоит в
            // кеше доменов (обратный индекс domainFilesReverse, DomainIndex).
            // Осознанный размен (ВП-13): заметка, добавленная в домен ПОСЛЕ
            // последней сборки правкой (не create/rename — те безусловны),
            // подхватится при следующей легитимной пересборке.
            const isTranslations = file.path.endsWith('.translations.md');
            if (isTranslations || event !== 'modify'
                || this.libraryRetriever?.isDomainCacheRelevant(file.path) === true
                || (!!oldPath && this.libraryRetriever?.isDomainCacheRelevant(oldPath) === true)) {
                this.libraryRetriever?.invalidateDomainChaptersCache();
            }
            // Chapter text cache: only for .translations.md files
            if (isTranslations) {
                this.libraryRetriever?.invalidateChapterCache();
            }
            // classifierCache — для любого .md, но дебаунсом (см. выше).
            scheduleClassifierInvalidation();
        };
        this.registerEvent(this.app.vault.on('create', (file: TFile) => invalidateLibCaches(file, 'create')));
        // Vault modify fires before metadata is guaranteed to be refreshed.
        // Recheck newly added domain tags and headings after the cache update.
        (this as any).registerEvent((this as any).app.metadataCache.on('changed', (file: TFile) => {
            if (file instanceof TFile && file.extension === 'md'
                && this.libraryRetriever?.isDomainCacheRelevant(file.path) === true)
                this.libraryRetriever.invalidateDomainChaptersCache();
        }));
        // ── MEDICAL-TRANSLATIONS.JSON WATCHER ────────────────────────────────
        // [PHASE 1-Б / В4] medical-translations.json is user-editable, but
        // LibraryRetriever.invalidateAliasCache() had ZERO callers — alias /
        // class / synonym data stayed frozen until a plugin restart. The file
        // lives at <pluginDir>/medical-translations.json (see how
        // LibraryRetriever resolves its private translationsFilePath getter —
        // the filename is NOT configurable in settings), so a hard name check
        // is sufficient. It is a .json file — no overlap with the .md logic
        // above. After invalidation the next gather() lazily reloads
        // medical-translations.json (loadTranslationsFile).
        // Registered on 'modify'/'delete'/'rename' by piggybacking on the
        // existing registrations below (zero extra EventRefs; 'create' is
        // intentionally NOT hooked — a brand-new file has nothing stale).
        //
        // [N13 FIX / ВОЛНА 6] Честная пометка: файл живёт в .obsidian/plugins/…,
        // а vault НЕ индексирует .obsidian/ (HOTFIX-комментарии
        // AliasDictionary:2238/2289/2321 трижды подтверждают) — событие для
        // него почти наверняка НЕ наступает. Фактическая актуальность —
        // mtime-poll в BodySearchCache.ensureDictionarySet (дешёвый stat,
        // расхождение → сброс+перестройка) + resetDictionarySet в
        // invalidateAliasCache (автоприём куратора). Вотчер остаётся как
        // belt-and-suspenders (вдруг Obsidian начнёт индексировать).
        const invalidateMedicalTranslations = (file: TFile) => {
            if (!(file instanceof TFile) || file.name !== 'medical-translations.json') return;
            try {
                this.libraryRetriever?.invalidateAliasCache();
            } catch (e) {
                console.warn('[Librarian] Failed to invalidate alias cache after medical-translations.json change:', e);
            }
        };
        this.registerEvent(this.app.vault.on('delete', (file: TFile) => {
            invalidateLibCaches(file, 'delete');
            invalidateMedicalTranslations(file);
            // [R-1 / Э1.4] kindContentCache — срезы удалённых заметок;
            // mtime-самозаживление не покрывает исчезнувшие ключи.
            this.libraryRetriever?.invalidateKindContentCache(file);
        }));
        this.registerEvent(this.app.vault.on('rename', (file: TFile, oldPath: string) => {
            invalidateLibCaches(file, 'rename', oldPath);
            invalidateMedicalTranslations(file);
            // [R-1 / Э1.4] Старый путь остаётся в kindContentCache навсегда —
            // выкидываем (новый путь перезаймётся лениво с актуальным mtime).
            this.libraryRetriever?.invalidateKindContentCache(file);
        }));
        this.registerEvent(this.app.vault.on('modify', (file: TFile) => {
            invalidateLibCaches(file, 'modify');
            invalidateMedicalTranslations(file);
        }));
    }

    // =================================================================================================
    //  SETTINGS & COMMAND REGISTRATION
    // =================================================================================================
    // [SEARCH-V2 / Ф0 — Док. 5, V.6] Типизированный геттер настроек поискового
    // движка. Чтение из уже нормализованного this.settings.searchEngine
    // (migrateSettings гарантирует группу); defensive-резолвер — на случай
    // частично сконструированного settings. Правило ревью (V.6): никакого
    // (plugin.settings as any) в новом коде — только этот геттер.
    getSearchEngineSettings(): SearchEngineSettings {
        return resolveSearchEngineSettings(this.settings);
    }

    /**
     * [FREEZE-FIX Ф1 / AUDIT_DEEP_FREEZE §7] True, если хоть один чат
     * находится в активном LLM-ходу: от setLoadingState(true) в sendMessage
     * до finally ПОСЛЕ рендера ответа (isProcessing покрывает поиск,
     * LLM-генерацию, агент-раунды и финальный рендер — весь интервал
     * «кандидат отправлен → ответ загружен», окно жалобы владельца).
     *
     * Потребитель — планировщик отложенного расширенного пасса
     * (LibraryExtendedPass.maybeLaunchDeferredExtendedPass): фоновое
     * обогащение полки не должно занимать главный поток, пока идёт ответ.
     * Тот же сигнал занятости использует Orchestrator (defer fire).
     */
    llmBusy(): boolean {
        try {
            return this.app.workspace
                .getLeavesOfType(VIEW_TYPE_CHAT)
                .some(leaf => leaf.view instanceof ChatView && leaf.view.isBusy());
        } catch {
            // workspace недоступен (ранняя загрузка/выгрузка) — фон не блокируем
            return false;
        }
    }

    async loadSettings() {
        // [REFACTOR] Вся логика миграции и нормализации вынесена в SettingsMigrator.migrateSettings().
        // Это pure function — принимает loadedData, возвращает нормализованный settings.
        // Идемпотентна: повторный вызов с теми же данными даёт тот же результат.
        const loadedData = await this.loadData();
        this.settings = migrateSettings(loadedData);
        // [D3 / audit F11] Нормализация providerSettings: записи для ВСЕХ провайдеров
        // каталога. Раньше DEFAULT_SETTINGS инициализировал только 4 провайдера
        // (openai, openrouter, ollama, custom), а SettingsTab-писатель работал с
        // временным объектом через `|| {}` — мутации временного объекта терялись до
        // сохранения, и API-ключи «молча пропадали» для остальных провайдеров.
        // [SPEC] В полном репо эта нормализация логичнее внутри
        // SettingsMigrator.migrateSettings (файл не предоставлен в архиве) —
        // при доступности файла перенести туда (см. chat4-overhaul-plan, D3).
        if (!this.settings.providerSettings) this.settings.providerSettings = {};
        const psAny = this.settings.providerSettings as Record<string, any>;
        let providersNormalized = false;
        for (const id of getKnownProviderIds()) {
            if (psAny[id] === undefined || psAny[id] === null) {
                psAny[id] = {};
                providersNormalized = true;
            }
        }
        // [C4 / audit F17] ollama numCtx — из настроек, а не хардкод 8192 в AgentManager.
        // Поле опционально; при отсутствии — нормализуем дефолтом 8192 (fallback в
        // AgentManager остаётся для случая отсутствия нормализации).
        if (!psAny.ollama) { psAny.ollama = {}; providersNormalized = true; }
        if (psAny.ollama.numCtx === undefined) {
            psAny.ollama.numCtx = 8192;
            providersNormalized = true;
        }
        if (providersNormalized) {
            await this.saveSettings();
        }

        // [v1.3.1] Migrate 'companion' → 'librarian' in runnableBy arrays.
        // Migrate chapterActionPrompts → customPrompts with runnableBy: ['librarian'].
        if (this.settings.customPrompts) {
            let changed = false;
            for (const p of this.settings.customPrompts) {
                if (Array.isArray(p.runnableBy)) {
                    const migrated = p.runnableBy.map(r => r === 'companion' ? 'librarian' : r);
                    if (JSON.stringify(migrated) !== JSON.stringify(p.runnableBy)) {
                        p.runnableBy = migrated as any;
                        changed = true;
                    }
                }
            }
            // Migrate chapterActionPrompts → customPrompts
            const cap = (this.settings as any).chapterActionPrompts;
            if (Array.isArray(cap) && cap.length > 0) {
                for (const cap_item of cap) {
                    // Check if already migrated (idempotent)
                    const existing = this.settings.customPrompts.find(p => p.id === cap_item.id);
                    if (!existing) {
                        this.settings.customPrompts.push({
                            id: cap_item.id,
                            name: cap_item.name,
                            prompt: cap_item.template || '',
                            outputDestination: 'under',
                            outputFormat: 'markdown',
                            ragCitationStyle: 'header',
                            ragWorkflow: 'standard',
                            useEmbeddings: false,
                            temperature: 0.5,
                            reasoningEnabled: true,
                            customBatchSize: 0,
                            openInModal: false,
                            runnableBy: ['manual', 'librarian'],
                            icon: cap_item.icon,
                        } as any);
                        changed = true;
                    }
                }
                // Clear chapterActionPrompts to prevent re-migration
                (this.settings as any).chapterActionPrompts = [];
            }
            if (changed) {
                await this.saveSettings();
            }
        }

        // [D4 / audit F12] Инициализация точки отсчёта для diff-механизма saveSettings:
        // снапшоты «последнего успешного сохранения» = только что загруженное состояние.
        // Без этого первый же saveSettings после старта считал бы всё «изменившимся»
        // и пересоздавал бы AgentManager впустую. Если выше уже случился saveSettings —
        // он сам обновил снапшоты, здесь мы лишь фиксируем итоговое состояние (идемпотентно).
        this.resetSaveSnapshots();
    }

    // [FIX] Умное сохранение настроек с выборочной перезагрузкой AgentManager.
    // Раньше ЛЮБОЕ изменение (даже аватарки или темы) приводило к полному
    // dispose() и пересозданию AgentManager, что вызывало задержки UI.
    // Теперь AgentManager пересоздаётся только при изменении релевантных настроек.
    //
    // [SET-Q3 FIX → D4 / audit F12] In-flight lock + честный diff.
    // Прежняя механика имела два дефекта:
    //   1) Снапшоты prev* снимались в НАЧАЛЕ saveSettings из УЖЕ-мутированного
    //      объекта → сравнение после saveData всегда давало false →
    //      needsAgentReload был мёртв: AgentManager никогда не пересоздавался
    //      после смены провайдера/модели агента.
    //   2) Второй caller при in-flight локе получал resolve ЧУЖОГО промиса —
    //      его собственные мутации, сделанные после начала чужого saveData,
    //      молча терялись (silent data loss).
    // Теперь: diff считается против _lastSavedSnapshots (обновляются в конце
    // УСПЕШНОГО save), а ждущий caller после чужого save проверяет «грязность»
    // полного состояния и при необходимости запускает сохранение повторно
    // (bounded: один повтор, дальше — warn в консоль).
    async saveSettings(): Promise<void> {
        if (this._savePromise) {
            // [D4] Ждём завершения текущего save, но не доверяем его результату:
            // наши мутации могли произойти ПОСЛЕ того, как оно сняло копию для записи.
            await this._savePromise;
            if (this._lastSavedFull !== null && this._lastSavedFull !== JSON.stringify(this.settings)) {
                // Состояние «грязное» относительно последнего успешного сохранения.
                // Один повтор (внутри повторного вызова мы уже не в локе — промис
                // очищен в finally), при повторной гонке — лог и выход, чтобы не
                // уйти в бесконечную рекурсию.
                if ((this as any)._saveSettingsDepth >= 1) {
                    console.warn('[main] saveSettings: состояние всё ещё грязное после повтора — пропускаю, чтобы избежать бесконечного цикла');
                    return;
                }
                (this as any)._saveSettingsDepth = ((this as any)._saveSettingsDepth || 0) + 1;
                try {
                    await this.saveSettings();
                } finally {
                    (this as any)._saveSettingsDepth = Math.max(0, ((this as any)._saveSettingsDepth || 1) - 1);
                }
            }
            return;
        }
        this._savePromise = (async () => {
            try {
                // [D4] Diff теперь сравнивает с последним УСПЕШНО сохранённым
                // состоянием (_lastSavedSnapshots), а не со свежим снапшотом
                // мутированного объекта — старый механизм был мёртв всегда.
                // null = первый save до loadSettings-инициализации (defensive).
                const prevAgentSettings = this._lastSavedSnapshots?.agentSettings ?? null;
                const prevProvider = this._lastSavedSnapshots?.provider ?? this.settings.apiProvider;
                const prevProviderSettings = this._lastSavedSnapshots?.providerSettings ?? null;

                await this.saveData(this.settings);

                if (this.ragManager) {
                    this.ragManager.setExcludedFolders(this.settings.excludedFolders);
                }
                if (this.noteSemanticManager) {
                    this.noteSemanticManager.setExcludedFolders(this.settings.excludedFolders);
                    this.noteSemanticManager.updateNamespace();
                }

                // Определяем, нужно ли пересоздавать AgentManager
                const agentSettingsChanged = prevAgentSettings !== JSON.stringify(this.settings.agentSettings);
                const providerChanged = prevProvider !== this.settings.apiProvider;
                const providerSettingsChanged = prevProviderSettings !== JSON.stringify(this.settings.providerSettings);
                const needsAgentReload = agentSettingsChanged || providerChanged || providerSettingsChanged;

                if (needsAgentReload && this.agentManager?.dispose) {
                    await this.agentManager.dispose();
                    this.agentManager = new AgentManager(this.app, this, this.settings);
                    // [ENRICH-PATCHSET] Реинжектить OntologyService после реконфигурации AgentManager
                    if (this.ontologyService && (this.agentManager as any)?.registry?.setOntologyService) {
                        (this.agentManager as any).registry.setOntologyService(this.ontologyService);
                    }
                }

                // [PATCH v3] Если сменился провайдер или его настройки (ключ/модель) —
                // перезагружаем список моделей в открытом ChatView. Без этого пользователь,
                // введший ключ в Settings, не видел моделей в dropdown до переоткрытия view.
                if (providerChanged || providerSettingsChanged) {
                    try {
                        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT);
                        for (const leaf of leaves) {
                            const view = leaf.view as any;
                            if (view && typeof view.refreshModels === 'function') {
                                view.refreshModels();
                            }
                        }
                    } catch (e) {
                        console.warn('[main] Failed to refresh ChatView models after settings change:', e);
                    }
                }

                this.buildCommandLookupMap();
                this.refreshCustomCommands();
                this.refreshChainCommands();

                // [P1.3] Если сменились PDF layout options (включая wholeChapterMode и др.) —
                // применяем их к pdfTranslationHelper. Без этого пользователь, поменявший
                // настройки в Card «Загрузка глав», не видел эффекта до перезапуска плагина.
                try {
                    this.applyPdfLayoutOptions();
                } catch (e) {
                    console.warn('[main] applyPdfLayoutOptions on saveSettings failed:', e);
                }

                // [D4] Точка отсчёта обновляется ТОЛЬКО после успешного saveData и всех
                // побочных эффектов. При ошибке выше (throw) снапшоты не трогаем —
                // следующий save корректно пересчитает diff и повторит side-эффекты.
                this.resetSaveSnapshots();
                if (this.settings.debugMode) {
                    console.info('[main] saveSettings: snapshots updated (agent-relevant diff point)');
                }
            } finally {
                this._savePromise = null;
            }
        })();
        return this._savePromise;
    }

    /**
     * [D4 / audit F12] Фиксирует «точку отсчёта» diff-механизма saveSettings:
     * снапшоты agent-релевантных полей (для needsAgentReload) и полный
     * снапшот (для проверки «грязности» ждущими caller'ами in-flight лока).
     * Вызывается в конце успешного saveSettings и один раз в loadSettings.
     */
    private resetSaveSnapshots(): void {
        this._lastSavedSnapshots = {
            agentSettings: this.settings.agentSettings !== undefined
                ? JSON.stringify(this.settings.agentSettings)
                : null,
            provider: this.settings.apiProvider,
            providerSettings: this.settings.providerSettings !== undefined
                ? JSON.stringify(this.settings.providerSettings)
                : null,
        };
        this._lastSavedFull = this.settings !== undefined
            ? JSON.stringify(this.settings)
            : null;
    }

    /**
     * [P1.3] Применяет PDF-layout настройки из this.settings к pdfTranslationHelper.
     *
     * Вызывается из:
     *   - onload() при инициализации pdfTranslationHelper
     *   - saveSettings() при любом изменении настроек
     *
     * Idempotent — безопасно вызывать многократно. Defensive: если pdfTranslationHelper
     * ещё не создан или нет метода setLayoutOptions — тихо выходим.
     *
     * До P1.3 этот метод не существовал, и в onload вызывался inline-объект БЕЗ полей
     * wholeChapterMode/maxWholeChapterPages/maxChapterChars. Из-за этого Card
     * «Загрузка глав» в ProviderSection (3 Setting-контрола) была декорацией —
     * пользователь менял значения, но они не доходили до runtime.
     *
     * [P1.4 ROLLBACK] Добавлен also pass pdfExtractionSettings — PdfTranslationHelper
     * читает эти значения (chrome filter, table detection thresholds, и т.д.).
     * UI пока удалён (см. P1.4 в ProviderSection.ts), но defaults должны доходить
     * до runtime. Если пользователь редактировал значения до удаления UI — они
     * сохранены в data.json и продолжают работать.
     */
    private applyPdfLayoutOptions(): void {
        if (!this.pdfTranslationHelper) return;
        const s = this.settings;
        // [BUGFIX PDF-AUDIT-2] setLayoutOptions only accepts LayoutOptions fields.
        // pdfExtractionSettings must go through setExtractionSettings separately.
        // Previously all fields were passed to setLayoutOptions — the 4 extra
        // fields were silently ignored, and setExtractionSettings was never called.
        if (this.pdfTranslationHelper.setLayoutOptions) {
            this.pdfTranslationHelper.setLayoutOptions({
                adaptiveHeadingDetection: s.adaptiveHeadingDetection !== false,
                fontFamilyHeadingSignal: s.fontFamilyHeadingSignal !== false,
                heightHistogramHeading: s.heightHistogramHeading !== false,
                sectionMarkersDetection: s.sectionMarkersDetection !== false,
                paragraphDetection: s.paragraphDetection !== false,
                tocCrossReference: s.tocCrossReference !== false,
                continuationDetection: s.continuationDetection !== false,
            });
        }
        // [BUGFIX PDF-AUDIT-2] Separately apply pdfExtractionSettings (chrome filter,
        // table detection, br conversion, whitespace normalization).
        if (this.pdfTranslationHelper.setExtractionSettings) {
            this.pdfTranslationHelper.setExtractionSettings(
                s.pdfExtractionSettings ?? DEFAULT_PDF_EXTRACTION_SETTINGS,
            );
        }
    }

    private buildCommandLookupMap() {
        this.commandIdToPromptMap.clear();
        this.commandIdToPromptMap.set('summarize', this.settings.summarizePrompt);
        this.commandIdToPromptMap.set('fix-grammar', this.settings.fixGrammarPrompt);
        this.commandIdToPromptMap.set('paraphrase', this.settings.paraphrasePrompt);
        this.settings.customPrompts.forEach(prompt => {
            if (prompt.id) {
                this.commandIdToPromptMap.set(prompt.id, prompt);
            }
        });
    }

    refreshCustomCommands() {
        this.registeredCustomCommandIds.forEach(id => {
            try {
                // @ts-ignore - Obsidian internal API
                if (this.app.commands?.findCommand?.(id)) {
                    // @ts-ignore
                    this.app.commands.removeCommand(id);
                }
            } catch (e) {
                console.warn('Failed to unregister custom command:', id, e);
            }
        });
        this.registeredCustomCommandIds = [];
        this.registerCustomCommands();
    }

    refreshChainCommands() {
        this.registeredChainCommandIds.forEach(id => {
            try {
                // @ts-ignore - Obsidian internal API
                if (this.app.commands?.findCommand?.(id)) {
                    // @ts-ignore
                    this.app.commands.removeCommand(id);
                }
            } catch (e) {
                console.warn('Failed to unregister chain command:', id, e);
            }
        });
        this.registeredChainCommandIds = [];
        this.registerChainCommands();
    }

    registerAllCommands() {
        registerAllPluginCommands(this);
    }

    registerChainCommands() {
        registerPluginChainCommands(this);
    }

    registerCustomCommands() {
        registerPluginCustomCommands(this);
    }

    private registerDebugCommands() {
        registerPluginDebugCommands(this);
        (this as Plugin).addCommand({
            id: 'export-library-search-diagnostics',
            name: 'Librarian: Export search diagnostics',
            callback: async () => {
                const report = this.libraryRetriever?.getSearchDiagnostics();
                if (!report?.searches.length) {
                    new Notice('Сначала выполните поиск по библиотеке.');
                    return;
                }
                const stamp = report.capturedAt.replace(/[:.]/g, '-');
                const path = `trysearch-diagnostics-${stamp}.json`;
                try {
                    await (this as Plugin).app.vault.create(path, JSON.stringify({
                        ...report, pluginVersion: (this as Plugin).manifest.version,
                    }, null, 2));
                    new Notice(`Диагностика поиска сохранена в ${path}`, 8000);
                } catch (error) {
                    new Notice(`Не удалось сохранить диагностику поиска. ${String(error)}`, 8000);
                }
            },
        });
    }

    // =================================================================================================
    //  PROGRAMMATIC PROMPT EXECUTION
    // =================================================================================================

    // [FIX] Полностью переписан без хрупкого mock Editor'а.
    // Вместо создания "dummyEditor" с 25 методами и приведения `as unknown as Editor`,
    // используем чистый `PromptExecutionContext` интерфейс.
    // Это защищает от крашей при обновлении Obsidian API и упрощает тестирование.
    public async runCustomPromptProgrammatically(
        promptName: string,
        inputContent: string,
        contextFile: TFile | null
    ): Promise<string> {
        let setting: PromptSetting | undefined = this.settings.customPrompts.find(p => p.name === promptName);
        if (!setting) {
            if (promptName === 'Summarize') setting = this.settings.summarizePrompt;
            else if (promptName === 'Fix Grammar') setting = this.settings.fixGrammarPrompt;
            else if (promptName === 'Paraphrase') setting = this.settings.paraphrasePrompt;
        }
        if (!setting) {
            throw new Error(`Command '${promptName}' not found in settings.`);
        }

        // Контекстные переменные для подстановки — все ссылаются на inputContent,
        // поскольку программный запуск не имеет доступа к реальному редактору.
        const overrides: Record<string, string> = {
            selection: inputContent,
            content: inputContent,
            paragraph: inputContent,
            sentence: inputContent
        };

        // Передаём null вместо editor — resolvePromptVariables корректно
        // обработает отсутствие editor через блок fallback на contextVars.
        const resolvedVars = await this.resolvePromptVariables(setting.prompt, null, setting, overrides);
        if (!resolvedVars) throw new Error("Variable resolution cancelled or failed.");

        let finalPrompt = setting.prompt;
        for (const [key, value] of Object.entries(resolvedVars)) {
            if (key.startsWith('__')) continue; // Пропускаем служебные переменные
            const regex = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'gi');
            finalPrompt = finalPrompt.replace(regex, value);
        }

        const hadQuizTrigger = resolvedVars['__QUIZ_TRIGGERED__'] === 'true';

        return new Promise<string>((resolve, reject) => {
            let resolved = false;

            const captureOutput = (text: string) => {
                if (!resolved) {
                    resolved = true;
                    resolve(text || "(No content returned)");
                }
            };

            // [FIX] Создаём минимальный mock Editor ТОЛЬКО с методами,
            // которые реально используются в ragWorkflow для захвата вывода.
            // Это гораздо безопаснее, чем мокать 25 методов.
            const minimalMockEditor = {
                getSelection: () => inputContent,
                getValue: () => inputContent,
                somethingSelected: () => !!inputContent.trim(),
                replaceRange: (text: string) => captureOutput(text),
                replaceSelection: (text: string) => captureOutput(text),
                getCursor: () => ({ line: 0, ch: 0 }),
                getLine: () => '',
            } as unknown as Editor;

            const ctx: EditorContext = {
                editor: minimalMockEditor,
                view: null,
                file: contextFile
            };

            this.ragWorkflow.dispatchWorkflow(
                ctx,
                finalPrompt,
                setting!,
                resolvedVars,
                undefined
            ).then((aiResult: string) => {
                if (!resolved) {
                    resolved = true;
                    if (hadQuizTrigger && aiResult) {
                        this.launchQuizFromText(aiResult);
                    }
                    resolve(aiResult || "(No content returned)");
                }
            }).catch(reject);
        });
    }

    // =================================================================================================
    //  CORE CONTROLLER
    // =================================================================================================
    async processEditorAction(
        actionName: string,
        editor: Editor | null,
        settings: PromptSetting,
        imageOverride?: string
    ) {
        if (settings.openInModal && editor) {
            await this.paraphraseHelper.triggerChain(editor, [settings]);
            return;
        }

        const activeLeaf = this.app.workspace.activeLeaf;
        if (!activeLeaf || !activeLeaf.view) {
            new Notice('No active file context found.');
            return;
        }

        const viewType = activeLeaf.view.getViewType?.() || '';
        let file: TFile | null = null;
        let view: MarkdownView | null = null;

        if (viewType === 'pdf') {
            // @ts-ignore - PDF view internal API
            file = activeLeaf.view.file || null;
        } else if (isExcalidrawView(activeLeaf.view)) {
            file = null;
        } else if (editor) {
            view = this.app.workspace.getActiveViewOfType(MarkdownView);
            file = view?.file || null;
        }

        const userInputs = await this.resolvePromptVariables(settings.prompt, editor, settings);
        if (userInputs === null) return;

        let resolvedImage = imageOverride;
        if (userInputs['__IMAGE_BASE64__']) {
            resolvedImage = userInputs['__IMAGE_BASE64__'];
            delete userInputs['__IMAGE_BASE64__'];
        }

        const quizTriggered = userInputs['__QUIZ_TRIGGERED__'] === 'true';
        delete userInputs['__QUIZ_TRIGGERED__'];

        if (!resolvedImage && editor) {
            const imageData = await this.imageManager.resolveImageFromText(editor);
            if (imageData) {
                resolvedImage = imageData.base64;
            }
        }

        let finalPrompt = settings.prompt;
        finalPrompt = finalPrompt.replace(/\{\{\s*image\s*\}\}/gi, '[Image context provided to AI model]');

        for (const [key, value] of Object.entries(userInputs)) {
            if (key.startsWith('__')) continue;
            const regex = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'gi');
            finalPrompt = finalPrompt.replace(regex, value);
        }

        if (this.ragManager && this.ragManager.formatter) {
            this.ragManager.formatter.setConfig({
                outputFormat: settings.outputFormat,
                citationStyle: settings.ragCitationStyle || 'header'
            });
        }

        const ctx: EditorContext = {
            editor: editor as Editor,
            view: view as MarkdownView,
            file: file
        };

        // [FIX] Создаём shallow copy вместо мутации оригинального settings
        const effectiveSettings = quizTriggered
            ? { ...settings, outputDestination: 'quiz' as OutputDestination }
            : settings;

        this.isGenerating = true;
        try {
            await this.ragWorkflow.dispatchWorkflow(
                ctx,
                finalPrompt,
                effectiveSettings,
                userInputs,
                resolvedImage
            );
        } catch (error: any) {
            console.error(`Workflow Error (${actionName}):`, error);
            new Notice(`Error: ${error.message || 'Unknown error'}`, 5000);
        } finally {
            this.isGenerating = false;
        }
    }

    async triggerPdfCaptureWorkflow() {
        const base64 = await this.imageManager.acquireImage();
        if (!base64) return;

        const settings: PromptSetting = {
            id: 'pdf-quick-capture',
            name: 'PDF Analysis',
            prompt: 'Analyze this image and explain the content.',
            outputDestination: 'new-note',
            outputFormat: 'markdown',
            useEmbeddings: false,
            model: this.settings.defaultModel,
            ragCitationStyle: 'header',
            openInModal: false
        } as any;

        const userPrompt = await new VariableInputModal(this.app, ['Prompt']).openAndAwait();
        if (userPrompt && userPrompt['Prompt']) {
            settings.prompt = userPrompt['Prompt'];
        }

        this.processEditorAction('PDF Analysis', null, settings, base64);
    }

    // =================================================================================================
    //  VARIABLE RESOLUTION
    // =================================================================================================
    public async resolvePromptVariables(
        prompt: string,
        editor: Editor | null,
        settings: PromptSetting,
        variableOverrides: Record<string, string> = {}
    ): Promise<Record<string, string> | null> {
        const finalVars: Record<string, string> = { ...variableOverrides };
        const neededVars = new Set<string>();

        // [FIX] КРИТИЧЕСКИЙ БАГ: (.*?) вместо (.?) — теперь захватывает
        // имена переменных любой длины (раньше только 0-1 символ).
        // Также добавлен * после \s для корректной обработки пробелов.
        const variableRegex = /{{\s*(.*?)\s*}}/g;
        let match;
        while ((match = variableRegex.exec(prompt)) !== null) {
            const varName = match[1].trim().toLowerCase();
            if (varName) neededVars.add(varName);
        }

        if (neededVars.has('date')) finalVars['date'] = moment().format("YYYY-MM-DD");
        if (neededVars.has('time')) finalVars['time'] = moment().format("HH:mm");

        // ── {{quiz}} resolution ──────────────────────────────────────────────
        if (neededVars.has('quiz')) {
            finalVars['quiz'] = QUIZ_INSTRUCTION_BLOCK;
            finalVars['__QUIZ_TRIGGERED__'] = 'true';
        }

        if (neededVars.has('clipboard') && finalVars['clipboard'] === undefined) {
            try {
                finalVars['clipboard'] = await navigator.clipboard.readText();
            } catch (e) {
                console.warn('Clipboard access failed:', e);
                finalVars['clipboard'] = '';
                new Notice('⚠️ Clipboard access failed. Using empty value.', 3000);
            }
        }

        if (neededVars.has('current_file_name')) {
            const view = this.app.workspace.getActiveViewOfType(MarkdownView);
            finalVars['current_file_name'] = view?.file?.name || 'Untitled';
        }

        if (neededVars.has('image')) {
            const leaf = this.app.workspace.activeLeaf;
            const isExcalidraw = leaf?.view && isExcalidrawView(leaf.view);

            if (!finalVars['__IMAGE_BASE64__']) {
                let base64: string | null = null;

                if (isExcalidraw) {
                    base64 = await this.imageManager.acquireImageFromExcalidraw();
                }

                if (!base64) {
                    base64 = await this.imageManager.acquireImage(editor);
                }

                if (!base64) {
                    new Notice("Image selection cancelled.");
                    return null;
                }
                finalVars['__IMAGE_BASE64__'] = base64;
            }
        }

        if (editor) {
            const cursor = editor.getCursor();
            const currentLineText = editor.getLine(cursor.line);

            if (neededVars.has('selection') && finalVars['selection'] === undefined) {
                finalVars['selection'] = editor.getSelection();
            }
            if (neededVars.has('content') && finalVars['content'] === undefined) {
                const sel = editor.getSelection();
                finalVars['content'] = sel ? sel : editor.getValue();
            }
            if (neededVars.has('paragraph') && finalVars['paragraph'] === undefined) {
                if (editor.somethingSelected()) {
                    finalVars['paragraph'] = editor.getSelection();
                } else {
                    finalVars['paragraph'] = currentLineText;
                }
            }
            if (neededVars.has('sentence') && finalVars['sentence'] === undefined) {
                if (editor.somethingSelected()) {
                    finalVars['sentence'] = editor.getSelection();
                } else {
                    finalVars['sentence'] = currentLineText.trim();
                }
            }
            if (neededVars.has('text_above') && finalVars['text_above'] === undefined) {
                finalVars['text_above'] = editor.getRange({ line: 0, ch: 0 }, cursor);
            }
        } else {
            // [FIX] Когда editor === null (программный запуск),
            // заполняем контекстные переменные из overrides, если они есть,
            // иначе оставляем пустые значения.
            const contextVars = ['selection', 'content', 'paragraph', 'sentence', 'text_above'];
            for (const varName of contextVars) {
                if (neededVars.has(varName) && finalVars[varName] === undefined) {
                    finalVars[varName] = "";
                }
            }
        }

        // {{library}} → консолидированные главы из библиотеки по теме активной
        // заметки (или по выделению/содержимому, если заметки нет).
        // [FIX P1-5 / OVERHAUL] Блок перенесён ПОСЛЕ `if (editor)`: раньше он
        // стоял выше и читал finalVars['selection'] ДО того, как editor-блок
        // её заполнял → rawQuery всегда '' → фолбэк на basename заметки
        // («Pinned 2024-03-12»), и библиотека искалась по имени заметки, а не
        // по выделению. Порядок блоков в коде (не в промпте) определял вход
        // deep-поиска. Теперь selection/content заполнены к моменту чтения —
        // [FIX M-1] семантика rawQuestion из finalVars работает как заявлено.
        if (neededVars.has('library') && finalVars['library'] === undefined) {
            const rawQuestion = (finalVars['selection'] as string)
                || (finalVars['content'] as string)
                || '';
            const active = this.app.workspace.getActiveFile();
            const result = await this.resolveLibraryVariable(
                rawQuestion || active?.basename || '',
                active,
                { deepMode: true }
            );
            finalVars['library'] = result.text;
        }

        if (settings.useEmbeddings) {
            const mode = settings.ragWorkflow;
            if (mode === 'multi-topic' || mode === 'standard') {
                neededVars.add('topics');
            } else if (mode === 'retrieval' || mode === 'semantic-sort') {
                if (!neededVars.has('topic') && !neededVars.has('query')) {
                    neededVars.add('query');
                }
            }
        }

        const reservedVars = new Set([
            'selection', 'date', 'time', 'content', 'image', 'clipboard',
            'paragraph', 'sentence', 'text_above', 'current_file_name', 'quiz'
        ]);

        const varsToAskUser = new Set<string>();
        for (const varName of neededVars) {
            if (finalVars[varName] !== undefined && finalVars[varName] !== null) continue;
            if (reservedVars.has(varName)) continue;

            let foundFixed = false;
            if (settings.fixedInputs) {
                const fixedKey = Object.keys(settings.fixedInputs).find(k => k.toLowerCase() === varName);
                if (fixedKey && settings.fixedInputs[fixedKey].trim() !== '') {
                    finalVars[varName] = settings.fixedInputs[fixedKey];
                    foundFixed = true;
                }
            }
            if (foundFixed) continue;

            varsToAskUser.add(varName);
        }

        if (varsToAskUser.size > 0) {
            try {
                const uiList = Array.from(varsToAskUser);
                const userValues = await new VariableInputModal(this.app, uiList).openAndAwait();
                Object.assign(finalVars, userValues);
            } catch {
                return null;
            }
        }

        return finalVars;
    }

    // =================================================================================================
    //  OUTPUT HANDLING
    // =================================================================================================
    public async handleOutput(
        editor: Editor | null,
        aiResult: string,
        settings: PromptSetting,
        originalText: string,
        range: EditorRange | null,
        ragContextString: string = "",
        // [FIX Q4/Q17] `quizTriggered` parameter is now IGNORED.
        // Previously it caused a second launchQuiz path in OutputHandler that
        // could double-launch the modal (when outputDestination was also 'quiz'
        // via the effectiveSettings override). Now the ONLY way to launch a quiz
        // from handleOutput is `settings.outputDestination === 'quiz'`, which
        // is set by the `__QUIZ_TRIGGERED__` effectiveSettings override above.
        // The parameter is kept for back-compat with external callers (RagWorkflow)
        // that still pass it — silently ignored.
        quizTriggered: boolean = false,
    ) {
        // [REFACTOR] Логика вывода делегирована в OutputHandler.handleOutput.
        // [FIX P0.8] await createFolder + .catch на vault.create (исправлено в OutputHandler).
        const aiOutputFolder = (this.settings as any).aiOutputFolder || 'AI Outputs';
        await handleOutputExternal(
            this.app,
            editor,
            aiResult,
            settings,
            originalText,
            range,
            ragContextString,
            aiOutputFolder,
            (text: string) => this.launchQuizFromText(text),
        );
    }

    private buildOutputContent(
        editor: Editor | null,
        aiResult: string,
        settings: PromptSetting,
        ragContextString: string = ""
    ): { outputDestination: OutputDestination; finalContent: string } {
        // [REFACTOR] Делегирует в OutputHandler.buildOutputContent.
        return buildOutputContent(editor, aiResult, settings, ragContextString);
    }

    private async processWithImagePicker(editor: Editor) {
        const base64 = await this.imageManager.pickImageFromVault();
        if (!base64) return;

        const settings: PromptSetting = {
            prompt: 'Describe this image in detail.',
            outputDestination: 'under',
            outputFormat: 'markdown',
            useEmbeddings: false,
            id: 'image-picker-temp',
            name: 'Image Analysis',
            model: this.settings.defaultModel,
            openInModal: false
        } as any;

        await this.processEditorAction("Image Analysis", editor, settings, base64);
    }
}

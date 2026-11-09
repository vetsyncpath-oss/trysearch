import {
    ItemView,
    WorkspaceLeaf,
    Notice,
    MarkdownRenderer,
    TFile,
    requestUrl,
    FileView,
    setIcon,
    ButtonComponent,
    MarkdownView,
    Component,
    Menu,
    Modal  // [UX-4 FIX] для showConfirmDialog в clearConversation
} from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import { AIChatMessage, QUIZ_INSTRUCTION_BLOCK } from '../types';
import { DEFAULT_PROMPT_TEMPLATES } from '../types';
import { launchQuizFromText, parseCards } from '../QuizLauncher';
import { PdfTranslationHelper } from '../pdf/PdfTranslationHelper';
// [PATCH] Каталог провайдеров — для populateModelDropdown.
import { getProviderCatalogEntry, getSafeChatHistoryChars, extractCacheStats } from '../providers';
import { ContextRouter, RouterState, ContextScope } from './ContextRouter';
import { ContextAssembler, type AssemblerState } from './ContextAssembler';
import { CompanionService } from './CompanionService';
import { CompanionSettings, DEFAULT_COMPANION_SETTINGS } from '../types';
// [B2] DEFAULT_PROMPT_TEMPLATES уже импортирован выше (строка 18) — используется
// теперь и для plain-персоны в getter persona.
// [Stage 4-avatars] Импортируем canonical avatar options для cycleAvatar.
import { DEFAULT_AI_AVATAR } from '../types/companion';
import { renderAssistantIcon } from '../types/assistantIcon';
import { renderAvatarValue, avatarToText, nextAvatar, normalizeAvatarValue } from '../types/avatars';
import {
    buildStableHead,
    buildVolatileTail,
    buildEmptyTail,
    GroundingMode,
    type GroundingOptions,
} from './GroundingPrompt';
import type { SourceRef } from '../types';
import type { PromptTemplates } from '../types';
// [ENRICH-PATCHSET] imports for unified enrich flow
import { EnrichReviewModal } from '../enrich/EnrichReviewModal';
import { buildEnrichPrompt } from '../enrich/EnrichPrompts';
import {
    selectEnrichPreset,
    getActivePresets,
} from '../enrich/EnrichPresets';
import type { EnrichPreset } from '../enrich/EnrichPresets';
import type {
    EnrichProposal,
    EnrichTagProposal,
    EnrichPropertyProposal,
    ApprovedEnrich,
    EnrichMode,
} from '../enrich/EnrichTypes';
import { isProposalAllGreen } from '../enrich/EnrichTypes';
import type { LibraryCursor, ShelfEntry, ConceptLike } from '../library/LibraryRetriever';
import { LIBRARY_CURSOR_VERSION, isSameCursorTarget } from '../library/LibraryRetriever';
import { syncExpandedShelf } from '../library/ShelfNavigation';
// [RSVP] Мост к RSVP Reading Flow (контракт v1): скорочтение глав библиотеки
// и ответов ИИ. Ленивое обнаружение — в момент вызова, не при загрузке (§2.2).
import { projectToRsvpWithNotice } from '../RsvpBridge';
// [PR-25 / Q31] buildConcepts — для post-resolveIntent step:
// классификация subjectWord (Class-1 → fresh search; subsubject → in-chapter).
import { buildConcepts } from '../concepts/ConceptBuilder';
// [A3 v4] wbContainsStem/isStop/isVerbWord removed — were only used in A3 v3
// within-cursor topic-prefix handler, which is now removed (тема: always fresh search).
// [Phase 7 / NEW FEATURE] Search offer detection — «хотите, поищу X?» → button.
import { detectSearchOffers, type SearchOffer } from './SearchOfferDetector';
// [P3.2 UNIFY] chatViewStyles.ts удалён — CSS мигрирован в styles.css (static).
// Runtime-injection больше не нужна — Obsidian загружает styles.css автоматически.
import { LibraryUIController } from '../library/LibraryUIController';
import {
    resolveIntent,
    shouldResetCursor,
    shouldUseDeepMode,
    type ResolvedIntent,
    type IntentContext,
    type LibrarySessionState,
    type LibraryFooter,
    createEmptySession,
    buildFooterFromCursor,
    // [FIX CV-1] Восстановлены 3 helpers для миграции LibrarySession:
    updateSessionFromAssembled,
    updateSessionFromBundle,
    resetSession,
    // [LC-5] setSessionForChapterSummary, isSessionActive, canSwitchBook удалены (deadcode).
} from '../library/LibraryCore';
import { DebugLogger } from '../DebugLogger';
import { checkSearchSignal, isSearchCancelled } from '../library/SearchExecution';
import { searchIncompleteNotice } from '../library/SearchIncomplete';
import { resolveBookQueryFromApp, type BookQuery } from '../library/BookSearch';
// [REFACTOR] normalizePromptModuleConfig is still used by the
// assembleTagRoutedSystemMessage wrapper to read promptModuleConfig
// from settings before forwarding to the pure helper.
import { normalizePromptModuleConfig } from '../enrich/promptModules';
// [REFACTOR] Pure helpers & types extracted into separate modules.
// ChatViewTypes — interfaces (UIMessage, PersistedChatState) + class-level
// const arrays (ROTATION_TIPS, NOT_FOUND_PATTERNS) + soft-cap const
// (CHAT_HISTORY_CHAR_BUDGET). Previously inline / static on the class.
import type { UIMessage, PersistedChatState } from './ChatViewTypes';
import { CHAT_HISTORY_CHAR_BUDGET } from './ChatViewTypes';
// ChatViewCitations — pure citation repair, footer derivation, JSON
// extraction, context slicing, message budgeting. Previously class methods
// (`this.fixBrokenCitations`, `this.deriveFooterFromResponse`, etc.).
// (pdfNameToBookName is exported by ChatViewCitations but is only used
// internally by deriveFooterFromResponse — not directly by ChatView.)
import {
    isStaleNavStatus,
    fixBrokenCitations,
    deriveFooterFromResponse,
    sliceContext,
    budgetMessages,
    // [Task 32 / PROMPTS-FORMAT] экранирование «|» в wikilinks внутри таблиц
    // (вызывается в renderMarkdown перед MarkdownRenderer).
    escapeWikilinkPipesInTableRows,
} from '../ChatViewCitations';
// ChatViewEnrich — pure parser for the unified enrich flow.
// Previously `this.parseEnrichProposal`.
import { parseEnrichProposal } from './ChatViewEnrich';
// ChatViewTopics — pure helpers for the v9-topics feature and the
// QoL-4 notice rotation. Previously `this.parseRecommendedTopics`,
// `this.findPrecedingUserQuestion`, and inline pattern matching in
// `checkNotFoundAndAddNotice`.
import {
    parseRecommendedTopics,
    findPrecedingUserQuestion,
    isNotFoundResponse,
    pickRotationTip,
    buildTopicsUserPrompt,
} from './ChatViewTopics';
// ChatViewSystemPrompts — pure helpers for assembling system message
// head/tail and filling prompt templates. The class methods
// `assembleTagRoutedSystemMessage` and `buildStableSystemMessage` now
// delegate to the imported helpers.
import {
    assembleTagRoutedSystemMessage as assembleTagRoutedSystemMessageHelper,
    buildStableSystemMessageContent,
    fillContinuationInstruction,
    fillSummaryStructureNote,
    fillLibrarySummaryUserText,
    fillTopicsUserPrompt,
} from './ChatViewSystemPrompts';
// ChatHeaderBuilder — UI Builder for the chat header (Pattern D).
// Extracted from buildHeader(). ChatView passes deps (callbacks + state
// readers), builder handles DOM construction and event wiring.
import { ChatHeaderBuilder } from './ChatHeaderBuilder';
// ChatControlsBuilder — UI Builder for the controls panel (Pattern D).
// Extracted from buildControlsPanel(). ChatView passes deps (callbacks +
// state readers), builder handles DOM construction and event wiring.
import { ChatControlsBuilder } from './ChatControlsBuilder';
// ModelDropdownService — Collaborator Service for model dropdown (Pattern B).
// Extracted from ChatView: populateModelDropdown, toggleModelDropdown,
// openModelDropdown, closeModelDropdown, renderModelList, renderModelFetchHint,
// createModelItem, toggleModelPin, updateModelSelectorLabel, updateModelHighlight,
// toggleModelDropdownMobile, refreshModels.
// ChatView retains: modelSelectorContainer/Trigger/Label (DOM), selectedModel (state).
import { ModelDropdownService } from '../ModelDropdownService';
// LibraryNavigator — Collaborator Service for library navigation (Pattern B).
// Extracted from ChatView: stepLibrary, handleLibraryWholeChapter,
// handleLibrarySwitchToShelfIndex, handleLibraryCompareSelected,
// handleLibraryNextContextPart, continuationSysMsgFromBundle,
// applyBundleNavStatusToFooter, buildLibrarySummarySystemMessage.
import { LibraryNavigator } from '../library/LibraryNavigator';
// ChatVariableResolver — pure helper for {{quiz}}, {{selection}}, {{content}},
// {{library}} variable resolution. Extracted from resolveVariablesLocally().
import { resolveChatVariables } from './ChatVariableResolver';
// EnrichFlow — Method Object for enrich flow (Pattern A) + bugfix B7.
// Extracted from handleEnrichFromContext + runHandleEnrichFromContext.
import { EnrichFlow } from '../enrich/EnrichFlow';
// MessageRenderer — Collaborator Service for message DOM rendering (Pattern B).
// Extracted from renderMessageRowInto, renderMessageRow, rerenderMessageRow.
import { MessageRenderer, cleanWikilinksForCopy } from '../MessageRenderer';

export const VIEW_TYPE_CHAT = 'ai-chat-view';

// [REFACTOR] UIMessage and PersistedChatState interfaces now live in
// ./ChatViewTypes — imported above. They are visible to all code in this
// file through that import.


export class ChatView extends ItemView {
    plugin: NoteAIAssistantPlugin;
    
    // UI Elements
    private messagesContainer: HTMLElement;
    private controlsPanel: HTMLElement;
    private inputTextArea: HTMLTextAreaElement;
    private contextIndicator: HTMLElement;
    private stopButton: HTMLElement;
    private sendButton: HTMLElement;
    private imagePreviewContainer: HTMLElement;

    // Toggle buttons (kept so their highlight can be re-synced after restore)
    private agentToggleBtn: ButtonComponent | null = null;
    private historyToggleBtn: ButtonComponent | null = null;
    
    // Dropdowns
    private commandDropdown: HTMLSelectElement;
    private contextDropdown: HTMLSelectElement;
    private avatarDropdown: HTMLSelectElement;

    // Searchable Model Selector
    private modelSelectorContainer: HTMLElement;
    private modelSelectorTrigger: HTMLElement;
    private modelSelectorLabel: HTMLElement;
    // [ВОЛНА 14 / UI-ЧЕРДАК] Ссылки для тумблеров видимости «чердака»:
    // строка 1 панели управления, mobile-кнопки модели/команд из шапки.
    // Прячутся/показываются только в applyAtticVisibility() (единая точка).
    private controlsRow1: HTMLElement | null = null;
    private mobileModelBtn: HTMLElement | null = null;
    private mobileCommandBtn: HTMLElement | null = null;
    // [REFACTOR] Model dropdown state + logic moved to ModelDropdownService.
    // ChatView retains DOM elements (container/trigger/label) and selectedModel.
    private modelDropdown: ModelDropdownService | null = null;
    // [REFACTOR] Library navigation delegated to LibraryNavigator.
    private libraryNavigator: LibraryNavigator | null = null;
    // [REFACTOR] Enrich flow delegated to EnrichFlow.
    private enrichFlow: EnrichFlow | null = null;
    // [REFACTOR] Message rendering delegated to MessageRenderer.
    private messageRenderer: MessageRenderer | null = null;
    
    // State
    private messages: UIMessage[] = [];
    private apiHistory: AIChatMessage[] = []; 
    private isProcessing: boolean = false;

    /**
     * [BUG-27 FIX] ID of the currently active bot message being processed.
     *
     * Set when sendMessage() creates a new assistant message. Used to guard
     * against stale-result corruption: if user clicks Stop, then immediately
     * sends a new message, the OLD processUserRequest Promise may still
     * resolve. Without this guard, the old response would be processed
     * (because isProcessing is true again from the new send), corrupting
     * the old message's content and pushing stale data into apiHistory.
     *
     * Check: after processUserRequest resolves, verify botMsgId === activeBotMsgId
     * before calling processSendResponse. If mismatch → stale response, discard.
     */
    private activeBotMsgId: string | null = null;

    /**
     * [P0.4] AbortController для активного запроса этого ChatView.
     *
     * Создаётся в sendMessage() перед await'ом AI-вызова; abort'ится в
     * onClose() и в onclick handler'е stopButton (через agentManager).
     *
     * ВАЖНО: Obsidian requestUrl нельзя прервать на HTTP-уровне — abort
     * только прекращает ожидание ответа. Caller должен дополнительно
     * проверять signal.aborted перед тем, как мутировать DOM/state.
     */
    private activeRequestController: AbortController | null = null;
    // Searches from different chat panes must not cancel one another.
    private readonly librarySearchChannel = `chat-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    private activeLibraryRollback: (() => void) | null = null;

    private cancelChatSearch(restore: boolean): void {
        this.activeRequestController?.abort();
        this.plugin.libraryRetriever?.cancelSearch?.(this.librarySearchChannel);
        if (restore) this.activeLibraryRollback?.();
        this.activeLibraryRollback = null;
        if (this.chapterMapReadyUnsubscribe) {
            this.chapterMapReadyUnsubscribe();
            this.chapterMapReadyUnsubscribe = null;
        }
        if (this.chapterMapReCheckTimer != null) {
            window.clearTimeout(this.chapterMapReCheckTimer);
            this.chapterMapReCheckTimer = null;
        }
        if (this.expansionReadyUnsubscribe) {
            this.expansionReadyUnsubscribe();
            this.expansionReadyUnsubscribe = null;
        }
    }

    /**
     * [P0.6] Токены рендеринга для предотвращения race condition в стриминге.
     *
     * Проблема: updateUIMessage вызывает contentDiv.empty() синхронно, затем
     * запускает MarkdownRenderer.renderMarkdown (async, fire-and-forget). Если
     * приходит следующий чанк стрима, empty() снова очищает контейнер, а
     * предыдущий рендер дописывает свой HTML в уже очищенный контейнер —
     * дублированный/перемешанный вывод.
     *
     * Фикс: каждый вызов updateUIMessage для одного message id инкрементирует
     * токен. После await'а renderMarkdown проверяем, что токен всё ещё
     * актуален; если нет — discard результата (DOM уже очищен и заполнен
     * более свежим рендером).
     */
    private renderTokens: Map<string, number> = new Map();

    /**
     * [P2.1-7] Throttle для streaming markdown render.
     *
     * Во время стриминга renderMarkdown вызывается на каждом чанке (50-100 раз/сек).
     * MarkdownRenderer.renderMarkdown — тяжёлая операция (парсинг + DOM nodes).
     * Throttle ограничивает рендер до ~5 раз/сек (каждые 200ms).
     *
     * Между throttle'ами: предыдущий markdown остаётся visible (не мигает).
     * При финальном рендере (isLoading=false): всегда renderMarkdown, без throttle.
     *
     * P0.6 token protection предотвращает race condition — устаревшие рендеры
     * discard'ятся.
     */
    private lastStreamRenderTs: number = 0;
    private readonly STREAM_RENDER_THROTTLE_MS = 200;

    // [Phase 9 / v24] Monotonic counter for message IDs — Date.now() (ms resolution)
    // can collide on rapid sends. Combined with Date.now() for sortability.
    private static msgSeq: number = 0;
    
    // Settings State
    private selectedContext: string = 'selection'; // 'selection' | 'content' | 'none'

    // ── Phase 2/3/4 wiring ───────────────────────────────────────────────
    private contextRouter: ContextRouter;
    private contextAssembler: ContextAssembler;
    private companion: CompanionService;
    private companionBtn: HTMLElement | null = null;
    private lastRoutedSources: SourceRef[] = [];
    // [v6] Library UI controller — extracted from ChatView for modularity.
    private libraryUI!: LibraryUIController;
    private groundingMode: GroundingMode = 'strict';
    private selectedScope: ContextScope = 'auto';
    // [REFACTOR] CHAT_HISTORY_CHAR_BUDGET moved to ./ChatViewTypes (imported).
    // [Batch 3] Soft cap on the characters sent per turn (history + context).
    // Older turns are dropped (system prompt + newest turns always kept).
    // [v8.1] Поднят с 24000 до 48000 — chapter summary (3-5 страниц × 6-8К
    // символов) плюс history могут не влезать в 24000, и budgetMessages
    // обрезает history, но не system. 48000 даёт запас для глав среднего размера.
    private selectedCommand: string = 'custom';
    private selectedModel: string = '';
    private isHistoryEnabled: boolean = true;
    private isAgentMode: boolean = false;
    private pendingImage: string | null = null;
    // [AVATARS] эмодзи ИЛИ токен ('img:face' / 'img:custom') — см. types/avatars.ts
    private selectedAiAvatar: string = DEFAULT_AI_AVATAR;
    // [REFACTOR] highlightIndex moved to ModelDropdownService.
    // [DEEP] Единый state library-сессии (cursor + footer + sources).
    // Заменяет 3 рассинхронизированных поля: libraryCursor, lastLibraryFooter, lastRoutedSources.
    // lastRoutedSources остаётся для fixBrokenCitations (вне session).
    private librarySession: LibrarySessionState = createEmptySession();

    /**
     * [a1/N4] Overflow-части контекста (summary/compare, не уместившиеся в лимит).
     * Ортогонально курсору-страницам: это контекстная ось, а не страничная.
     * null = нечего листать по частям. Сбрасывается при:
     *   - любом перелистывании страниц (stepLibrary)
     *   - свежем обычном ходе (buildSystemMessage → updateSessionFromAssembled)
     *   - переключении главы через полку (handleLibrarySwitchToShelfIndex)
     */
    private libraryContextParts:
        { slices: string[]; index: number; userText: string; sourceName: string } | null = null;

    /**
     * [v9-topics] Флаг идущей фоновой генерации тем.
     */
    private topicsGenerating: boolean = false;

    // [Phase 4.5a] pinnedCursor field REMOVED — was dead state.
    // Previously: cleared in 6 places, read in 1 place (LibraryNavigator sync-on-nav),
    // never consulted by routing logic. Coordinated removal across 4 files.

    // [C-2] Чистый пользовательский ввод для {{library}} (без template-обвязки).
    // Сохраняется в sendMessage ДО вызова resolveVariablesLocally.
    private lastRawQuestion: string = '';

    // [FIX deep-search] Последний РЕАЛЬНЫЙ запрос пользователя (набранный вручную).
    // lastRawQuestion может содержать auto-generated текст (например «Переключись на главу...»
    // при switch-book). handleForceDeepSearch должен использовать ЭТО поле, а не lastRawQuestion,
    // чтобы deep search искал по исходному запросу, а не по auto-generated navigation text.
    private lastUserQuery: string = '';

    // [FORCE-LIBRARY] Одноразовый флаг: следующий вызов {{library}} должен
    // использовать forceLibraryMode (ослабленные рамки, без body fallback).
    // Устанавливается handleLibraryForceMode, сбрасывается после использования.
    private _forceLibraryModeNext: boolean = false;

    // [P0-FIX-2] Transient-флаг для текущего sendMessage-вызова.
    // _forceLibraryModeNext захватывается в самом начале sendMessage (до guards)
    // и копируется сюда. resolveVariablesLocally читает ЭТОТ флаг, а не
    // _forceLibraryModeNext. Это гарантирует, что даже если sendMessage
    // ранний return'ит на guard'ах или prepareSendInput выбрасывает exception,
    // флаг _forceLibraryModeNext уже сброшен — нет утечки в следующий send.
    //
    // Без этого фикса: handleLibraryForceMode ставит _forceLibraryModeNext=true,
    // но если sendMessage выходит на guard (isProcessing/topicsGenerating) или
    // prepareSendInput throws — флаг остаётся true. Следующий регулярный send
    // (без force) с {{library}} в шаблоне получит forceLibraryMode=true и
    // проведёт ослабленный gather без body fallback — молчаливая регрессия.
    private _forceLibThisSend: boolean = false;

    // [Stage 6A / FORCE-DEEP-SEARCH] Одноразовый флаг: следующий вызов library
    // search должен пропустить Phase 1 и сразу вызвать tryBodyFallback.
    // Устанавливается handleForceDeepSearch, сбрасывается после использования.
    // Паттерн такой же как _forceLibraryModeNext / _forceLibThisSend —
    // capture-and-reset предотвращает утечку в следующий send.
    private _forceBodySearchNext: boolean = false;

    /**
     * [STICKY-MODE] Режим липкости курсора (per-leaf persisted).
     * Default: 'sticky' (после реализации Этапа 2).
     * - 'sticky': курсор сбрасывается только при явных действиях
     *   (тема:, поищи, найди, «Новая тема», clearConversation).
     *   LIBRARY_INTENT_RE сужен, autoFreshSearchOnClass1Miss=false.
     * - 'mobile': текущее поведение v1.3.1 — курсор сбрасывается чаще.
     *
     * Переключается через ПКМ на кнопке «Новая тема» (toggleStickiness — прямой toggle без меню).
     * Сохраняется в PersistedChatState.cursorStickiness.
     */
    private cursorStickiness: 'sticky' | 'mobile' = 'sticky';

    // [Stage 6A] Transient-флаг для текущего sendMessage-вызова.
    // _forceBodySearchNext захватывается в самом начале sendMessage (вместе с
    // _forceLibraryModeNext) и копируется сюда. buildSystemMessage читает
    // ЭТОТ флаг, а не _forceBodySearchNext. Атомарный capture-and-reset
    // гарантирует, что даже при guard early-return или prepareSendInput throw
    // флаг _forceBodySearchNext уже сброшен — нет утечки в следующий send.
    private _forceBodySearchThisSend: boolean = false;

    // [PHASE 2-А / Б1] Одноразовый флаг ручного RAG («явный спрос»).
    // Устанавливается кнопкой «RAG» в строке управления чатом
    // (ChatControlsBuilder → toggleRag). ПОЛИТИКА: RAG-стейдж (ragManager,
    // embeddings) — крайняя мера и запускается ТОЛЬКО по явному запросу:
    // эта кнопка ИЛИ текстовые маркеры «в библиотеке» (→ forceGlobalRag).
    // Авто-фолбэк «library пусто → RAG» отключён в ContextAssembler.
    // Паттерн — как у _forceLibraryModeNext/_forceBodySearchNext.
    private _forceRagNext: boolean = false;
    // [PHASE 2-А] Transient-копия для текущего sendMessage (capture-and-reset,
    // читается buildSystemMessage → AssemblerState.ragManual).
    private _forceRagThisSend: boolean = false;

    // [LIB-DEEP-TOGGLE] Кнопка «RAG по базе» (для управления видимостью из
    // настроек «Чердак чата») и кнопка слева от поля ввода (скрепка / глубокий
    // поиск — зависит от library mode, см. updateInputActionBtn).
    private ragBtn: HTMLElement | null = null;
    // [ASSISTANT-ICON] Элементы заголовка чата (иконка + имя) для live-обновления.
    private headerTitleIconEl: HTMLElement | null = null;
    private headerTitleTextEl: HTMLElement | null = null;
    private attachBtn: HTMLElement | null = null;
    // [LIB-DEEP-TOGGLE] Режим «Force Deep Search на каждое отправляемое
    // сообщение». ПЕРСИСТЕНТНЫЙ тумблер (в отличие от одноразовых
    // _forceRagNext/_forceBodySearchNext): остаётся включённым, пока пользователь
    // его не выключит; подсветка is-active всегда показывает состояние.
    // Эффективен только при librarianOn — иначе иконка снова скрепка, а флаг
    // игнорируется (см. sendMessage → capture).
    private _deepSearchArmed: boolean = false;

    // [PR-18 / PHASE-1] Transient-буфер для previous mainConcepts.
    //
    // Захватывается в buildSystemMessageForSend ДО reset'а librarySession
    // (при detectNewSearchQuery) — сохраняем oldCursor.mainConcept.
    //
    // Применяется в buildSystemMessage ПОСЛЕ updateSessionFromAssembled —
    // если новый cursor имеет mainConcept, проверяем какие oldMain не попали
    // в новый main, и переносим их в additionalConcepts с isPrevious: true.
    //
    // Лимит: 3 previous mains (FIFO) + 2 новых additional → slice(0, 5).
    // isPrevious marker нужен для LLM context (PR-22 prompt: "previously we
    // discussed X, now focus on Y").
    //
    // Паттерн такой же как _forceLibThisSend — capture-and-reset предотвращает
    // утечку между вызовами sendMessage. Если sendMessage прерывается на guard
    // или exception — _previousMainForTransfer уже null, нет stale-переноса.
    private _previousMainForTransfer: ConceptLike[] | null = null;

    // [PR-22 / Q32] Transient-флаг: pill click ожидает IN-PAGE TOPIC SEARCH.
    //
    // Устанавливается в handleTopicClick (и same-page и different-page paths)
    // ПЕРЕД вызовом sendMessage. Когда флаг установлен:
    //   - sendMessage НЕ делает fresh search (PR-13 Path 3)
    //   - sendMessage НЕ делает secondary word search (PR-23)
    //   - sendMessage НЕ делает intent detection (subject-query etc.)
    //   - sendMessage использует уже загруженную страницу как context
    //     (buildInPageTopicSearchSystemMessage)
    //
    // Это предотвращает infinite loop:
    //   pill click → sendMessage → intent detection → fresh search →
    //   new bundle → new pills → user clicks pill → ...
    //
    // capture-and-reset в buildSystemMessageForSend (Path 0, перед Path 1):
    // флаг читается и сразу обнуляется, даже если sysMsg построить не удалось
    // (fall-through в Path 1/2/3 — anti-leak).
    private _pillClickPending: string | null = null;
    // [Phase 4.5b / R8 FIX] Desired page for pill click — set together with
    // _pillClickPending. Cursor advancement happens in Path 0 (after guards pass),
    // NOT in handleTopicClick — prevents cursor advancement race when sendMessage
    // early-returns on guards.
    private _pillClickPage: number | null = null;

    // [v1.2.1] Pending whole chapter with query — set when user clicks
    // "Вся глава с доп. вопросом" from context menu. Chapter is NOT loaded
    // immediately. Instead: input is focused, user types question, sends.
    // On send, sendMessage() checks this flag and loads chapter + applies
    // user's question as the query.
    private _pendingWholeChapterQuery: { msgId: string; heading: string } | null = null;

    /** [S1-streamline] Типизированные геттеры для часто используемых настроек.
     * Убирают 36+ `(this.plugin.settings as any)` casts по коду. */
    private get settings() { return this.plugin.settings; }
    /** [B1 / audit F14] Единственный ридер флага «Библиотекарь» (SSOT).
     * Раньше `(this.settings as any).librarianEnabled` дублировался по коду
     * (buildSystemMessage, updateCompanionBtn, toggleLibrarian ×2) с одинаковым
     * fallback `?? true` — точка дрейфа. Все читатели обязаны использовать этот
     * геттер; пишут флаг только UI-toggle'ы и настройки. */
    private get librarianOn(): boolean {
        return (this.settings as any).librarianEnabled ?? true;
    }
    /** [ВОЛНА 14 / UI-ИМЯ] Отображаемое имя ассистента для UI-строк чата
     * (aria-метки, нотисы, меню) = getDisplayText() = Settings → Чат →
     * «Имя ассистента». Единая замена хардкода «Библиотекарь»: название
     * чата у пользователя может быть переименовано. */
    private get assistantDisplayName(): string {
        return this.plugin?.settings?.assistantName || 'AI Assistant';
    }
    private get persona(): string {
        // [B2 / audit F14] При выключенном библиотекаре возвращаем НЕПУСТУЮ
        // нейтральную персону (plain-профиль). Пустая строка означала бы fallback
        // в GroundingPrompt.buildStableHead на библиотекарскую defaultPersona
        // («ассистент для библиотеки PDF-переводов») — библиотечная персона
        // просачивалась бы в plain-чат при выключенном библиотекаре.
        if (this.librarianOn) return this.settings.companionPersona || '';
        return this.settings.companionPersona
            || this.promptTemplates.plainPersona
            || DEFAULT_PROMPT_TEMPLATES.plainPersona
            || '';
    }
    private get groundingModeEffective(): GroundingMode {
        return (this.settings as any).groundingMode || this.groundingMode;
    }
    private get pageMaxChars(): number {
        return (this.settings as any).libraryPageMaxChars ?? 50000;
    }
    private get contextMaxChars(): number {
        return (this.settings as any).libraryContextMaxChars ?? 200000;
    }
    /** [S4-streamline] Количество непосещённых глав в полке (для IntentContext). */
    private get unvisitedShelfCount(): number {
        return this.libraryCursor?.shelf?.filter(s => !s.visited).length ?? 0;
    }

    /** [v5-prompts] Геттер для шаблонов промптов из settings. */
    private get promptTemplates(): Partial<PromptTemplates> {
        return (this.settings as any).promptTemplates ?? {};
    }

    /** [CLEAN] Геттер для совместимости со старым кодом. Возвращает cursor из session. */
    private get libraryCursor(): LibraryCursor | null { return this.librarySession.cursor; }
    private set libraryCursor(v: LibraryCursor | null) {
        // Обновляем session.cursor. Footer/sources обновляются отдельно.
        // [A6 FIX] Clear chapter map re-check timer on cursor change —
        // old re-check was for old cursor, no longer relevant.
        if (this.chapterMapReCheckTimer !== null && v !== this.librarySession.cursor) {
            window.clearTimeout(this.chapterMapReCheckTimer);
            this.chapterMapReCheckTimer = null;
        }
        this.librarySession = { ...this.librarySession, cursor: v };
    }

    /** [CLEAN] Геттер для совместимости со старым кодом. Возвращает footer из session. */
    private get lastLibraryFooter(): LibraryFooter | null { return this.librarySession.footer; }
    private set lastLibraryFooter(v: LibraryFooter | null) {
        this.librarySession = { ...this.librarySession, footer: v };
    }

    /**
     * [SPRINT-3 FIX] Cached reference to the last .ai-lib-footer DOM element.
     * Avoids querySelectorAll('.ai-lib-footer') on every rerenderLastLibraryFooter
     * call (O(N) scan of all messages). Invalidated when footer is removed
     * (in rerenderLastLibraryFooter itself) or when view closes.
     */
    private lastFooterEl: HTMLElement | null = null;

    /** [S2-streamline] Helper для построения GroundingOptions.
     * Убирает 7 повторяющихся `const opts = { persona: ..., mode: ..., ... }`. */
    private makeGroundingOpts(
        contextText: string,
        sourceName: string,
        sources: SourceRef[] = [],
    ): GroundingOptions {
        return {
            persona: this.persona,
            mode: this.groundingModeEffective,
            contextText,
            sourceName,
            sources,
            // [B1 / audit F14] Профиль чата: 'librarian' | 'plain'. GroundingPrompt
            // выбирает наборы правил/хвостов по профилю (SPEC для полного репо);
            // поле доставляется всем вызовам сборки промпта, включая агент-голову (B5).
            profile: this.librarianOn ? 'librarian' : 'plain',
        };
    }

    // ── [PHASE 1 / prompt-system] Tag-routed prompt assembly ────────────

    /**
     * [PHASE 1 / prompt-system] Собрать system message с доменными модулями.
     *
     * ВНИМАНИЕ: имя `buildSystemMessage` уже занято существующим async-методом
     * (принимает rawQuestion: string). Поэтому этот метод называется
     * `assembleTagRoutedSystemMessage` — синхронный, принимает GroundingOptions.
     *
     * Заменяет 4 вызова вида:
     *   `{ role: 'system', content: buildStableHead(opts, t) + '\n\n' + buildVolatileTail(opts, t) }`
     *
     * Дополнительно к базовому промпту (buildStableHead + buildVolatileTail)
     * добавляет доменные модули (фармакология, гистопатология, и т.д.)
     * на основе тегов текущего library cursor'а и/или сигнатуры запроса.
     *
     * Если cursor или lastRawQuestion отсутствуют — модули не добавляются
     * (только базовый промпт), что preserves backward compat для non-library
     * chat modes (document, folder, general knowledge).
     *
     * [REFACTOR] Pure assembly logic now lives in
     * ChatViewSystemPrompts.assembleTagRoutedSystemMessage. This class
     * method is a thin wrapper that supplies `this.*` state.
     */
    private assembleTagRoutedSystemMessage(
        opts: GroundingOptions,
        useVolatileTail: boolean = true,
    ): { role: 'system'; content: string } {
        return assembleTagRoutedSystemMessageHelper(
            opts,
            useVolatileTail,
            this.promptTemplates,
            this.librarySession?.cursor?.outlineTags,
            !!this.librarySession?.cursor,
            this.lastRawQuestion ?? '',
            normalizePromptModuleConfig(
                (this.plugin.settings as any)?.promptModuleConfig,
            ),
        );
    }

    // [STREAMLINE-3] Guards — устраняют дублирование isProcessing / draft checks.
    // Раньше 14× одинаковый `if (this.isProcessing) { new Notice(...); return; }`
    // и 6× `if (this.inputTextArea.value.trim()) { new Notice(...); return; }`.

    /**
     * Guard: проверить, не идёт ли сейчас генерация.
     * @returns true если занято (caller должен return), false если можно продолжать.
     */
    private guardBusy(action?: string): boolean {
        if (this.isProcessing) {
            new Notice(
                action
                    ? `Подождите завершения текущего запроса (${action})`
                    : 'Подождите завершения текущего запроса',
                3000
            );
            return true;
        }
        return false;
    }

    /**
     * Guard: проверить, есть ли черновик в input.
     * @returns true если есть черновик (caller должен return), false если поле пустое.
     */
    private guardDraft(): boolean {
        if (this.inputTextArea.value.trim()) {
            new Notice('Черновик не отправлен — сохраните или очистите поле', 3000);
            return true;
        }
        return false;
    }

    /** Add a source to the current draft without overwriting its topic. */
    private prepareBookSearch(outlinePath: string, bookName: string): void {
        if (this.guardBusy('поиск в книге')) return;
        if (!outlinePath || outlinePath.includes(']]')) {
            new Notice('Не удалось определить заметку этой книги.', 5000);
            return;
        }
        const draft = this.inputTextArea.value;
        const existing = resolveBookQueryFromApp((this as any).app, draft);
        const topic = existing.kind !== 'none' ? existing.query : draft.trimEnd();
        this.inputTextArea.value = `${topic} в [[${outlinePath}]]`;
        this.inputTextArea.dispatchEvent(new Event('input', { bubbles: true }));
        this.inputTextArea.focus();
        this.inputTextArea.setSelectionRange(topic.length, topic.length);
        new Notice(`Поиск в книге «${bookName}»: введите тему и отправьте запрос.`, 5000);
    }

    // Context Tracking
    private lastActiveFileView: FileView | null = null;
    private lastActiveFile: TFile | null = null;

    // ── {{quiz}} Trigger State ────────────────────────────────────────────
    private quizTriggered: boolean = false;

    // ── PDF Translation Helper ────────────────────────────────────────────
    private pdfTranslationHelper: PdfTranslationHelper;

    // ── Markdown rendering component (lifecycle management) ──────────────
    private markdownComponent: Component;

    // ── Persisted chat state (survives view close/reopen) ────────────────
    // Keyed by workspace leaf id so multiple chat panes don't overwrite each
    // other's history (the old single set of static fields was shared by every
    // ChatView instance, so closing one pane clobbered the others).
    //
    // [FIX Audit-7] Уточнение: librarySession инкапсулирует cursor + footer.
    // lastRoutedSources остаётся отдельным полем (вне session) — он нужен для
    // fixBrokenCitations и обновляется вручную в 3 pill handlers. После CV-1
    // lastRoutedSources синхронизируется с librarySession.sources после каждого
    // helper-вызова, но в pill handlers остаётся прямое присваивание.
    private static persistedStateByLeaf: Map<string, PersistedChatState> = new Map();

    // [FIX §3.4 → A2 / audit F2] Disk-persistence: chat state сохраняется не только
    // в static Map (живущей в памяти класса), но и на диск — в
    // settings.chatPersistedState через plugin.saveSettings() (единый писатель
    // в data.json с in-flight локом). Это закрывает баг: после перезапуска
    // Obsidian терялись ВСЕ сообщения, apiHistory, libraryCursor (включая shelf).
    //
    // Структура на диске: settings.chatPersistedState = { [leafId]: PersistedChatState }
    // (без base64-изображений — см. stripImagesForDisk). Загружается в onOpen
    // через plugin.loadData(), сохраняется debounced (1 секунда) после каждого
    // persistChatState().
    private static diskPersistTimer: number | null = null;
    private static readonly DISK_PERSIST_DEBOUNCE_MS = 1000;

    // [A6 FIX] Chapter map re-check timer — for late-arriving chapterMap builds.
    // Cleared in onClose and on cursor change.
    private chapterMapReCheckTimer: number | null = null;
    // [SPRINT-3] Debounce timer for slash-command autocomplete + rAF handle
    // for textarea autoresize. Cleared in onClose to prevent leaks.
    private slashCommandTimer: number | null = null;
    private autoResizeRaf: number | null = null;
    // [SPRINT-4.3] chapterMapReCheckSeq + CHAPTER_MAP_RECHECK_* constants removed —
    // poll-based re-check replaced by event-driven subscribeChapterMapReady.
    // chapterMapReCheckTimer is now reused as safety-timeout for the event subscription.

    constructor(leaf: WorkspaceLeaf, plugin: NoteAIAssistantPlugin) {
        super(leaf);
        this.plugin = plugin;
        // [PR-3] Единый PdfTranslationHelper на плагине. Если плагин уже создал
        // его — переиспользуем; иначе создаём свой и кладём в plugin для
        // остальных потребителей (LibraryRetriever, ContextAssembler).
        // Это закрывает Риск 5 из PR-4: ранее ChatView и LibraryRetriever
        // имели по 2 независимых кеша translationPlugin, и reconnect() в одном
        // не распространялся на другой.
        if ((plugin as any).pdfTranslationHelper) {
            this.pdfTranslationHelper = (plugin as any).pdfTranslationHelper;
        } else {
            this.pdfTranslationHelper = new PdfTranslationHelper(this.app);
            (plugin as any).pdfTranslationHelper = this.pdfTranslationHelper;
        }
        this.contextRouter = new ContextRouter(this.app, this.plugin, this.pdfTranslationHelper);
        // [PR-4] Единый владелец блока `=== КОНТЕКСТ ===`. Схлопывает прежние
        // два канала (getActiveContextText + getRetrievedContext) в один
        // детерминированный конвейер с дедупом, провенансом и alternatives.
        // [PR-3] Передаём общий pdfHelper, чтобы ContextRouter внутри
        // ContextAssembler использовал тот же кеш translationPlugin.
        // [PR-5] Если плагин уже создал contextAssembler — переиспользуем; иначе
        // создаём и кладём в plugin для AgentTools.harvestContextForNote.
        if ((plugin as any).contextAssembler) {
            this.contextAssembler = (plugin as any).contextAssembler;
        } else {
            this.contextAssembler = new ContextAssembler(this.app, this.plugin, this.pdfTranslationHelper);
            (plugin as any).contextAssembler = this.contextAssembler;
        }
        // [Phase 5] Use the shared plugin-level companion so budget/cache/sink are
        // unified with the orchestrator. Fallback keeps older call sites working.
        this.companion = this.plugin.companion ?? new CompanionService(this.app, this.plugin);
        this.markdownComponent = new Component();

        // [v6] Initialize LibraryUIController with this view.
        // Controller accesses ChatView fields/methods via this.view.xxx.
        this.libraryUI = new LibraryUIController(this as any);

        // [PR-7] Включаем DebugLogger, если в настройках включён debugMode.
        // Это позволит видеть в консоли полный путь запроса: какой контекст
        // собран, какой ИИ использовался, какие источники найдены.
        DebugLogger.setEnabled(!!(this.plugin.settings as any).debugMode);
    }

    /** Stable per-leaf key so each chat pane persists its own conversation. */
    private get persistKey(): string {
        return (this.leaf as any)?.id || 'default';
    }

    getViewType(): string { return VIEW_TYPE_CHAT; }
    // [SPRINT-3] Read assistant name from settings (customizable via Settings → Chat tab).
    // Falls back to 'AI Assistant' if settings not yet loaded or field missing.
    getDisplayText(): string { return this.plugin?.settings?.assistantName || 'AI Assistant'; }
    getIcon(): string { return 'bot'; }

    async onOpen(): Promise<void> {
        const container = this.containerEl.children[1];
        container.empty();
        container.addClass('ai-chat-view');

        // [P3.2 UNIFY] CSS injection удалён — стили теперь в styles.css (static).
        // Obsidian загружает styles.css автоматически при старте плагина,
        // раньше и с большей надёжностью чем runtime-injection.

        // 1. Context Detection
        this.detectContext();
        this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
            this.handleLeafChange(leaf);
        }));

        // 2. Build UI
        this.buildUI(container);
        
        // 3. Register delegated click handler for link navigation in rendered markdown
        this.registerLinkHandler();

        // 4. Init Data
        // [REFACTOR] ModelDropdownService initialized here — after buildUI creates
        // modelSelectorTrigger + modelSelectorLabel. Service owns all model
        // dropdown state + logic.
        this.modelDropdown = new ModelDropdownService({
            plugin: this.plugin,
            getSelectedModel: () => this.selectedModel,
            setSelectedModel: (id) => { this.selectedModel = id; },
            modelSelectorTrigger: this.modelSelectorTrigger,
            modelSelectorLabel: this.modelSelectorLabel,
        });
        void this.modelDropdown.populate();

        // [REFACTOR] LibraryNavigator initialized — owns library navigation logic.
        this.libraryNavigator = new LibraryNavigator({
            getLibraryCursor: () => this.libraryCursor,
            getLibrarySession: () => this.librarySession,
            getLibraryContextParts: () => this.libraryContextParts,
            getMessages: () => this.messages,
            getPageMaxChars: () => this.pageMaxChars,
            getContextMaxChars: () => this.contextMaxChars,
            getPromptTemplates: () => this.promptTemplates,
            getSettings: () => this.settings,
            setLibraryCursor: (c) => { this.libraryCursor = c; },
            setLibrarySession: (s) => { this.librarySession = s; },
            setLastRoutedSources: (s) => { this.lastRoutedSources = s; this.librarySession = { ...this.librarySession, sources: [...s] }; },
            setLastLibraryFooter: (f) => { this.lastLibraryFooter = f; },
            setLibraryContextParts: (p) => { this.libraryContextParts = p; },
            setLastRawQuestion: (q) => { this.lastRawQuestion = q; },
            setInputTextAreaValue: (v) => { this.inputTextArea.value = v; },
            guardBusy: (action) => this.guardBusy(action),
            guardDraft: () => this.guardDraft(),
            getLibraryRetriever: () => this.plugin.libraryRetriever,
            rerenderLastLibraryFooter: () => this.rerenderLastLibraryFooter(),
            sendMessage: (retry, img, sys) => this.sendMessage(retry, img, sys),
            // [BUGFIX CV-AUDIT-1] Delegate applyBundleNavStatusToFooter to ChatView's full implementation.
            applyBundleNavStatusToFooter: (bundle) => this.applyBundleNavStatusToFooter(bundle),
            makeGroundingOpts: (ctx, src, sources) => this.makeGroundingOpts(ctx, src, sources),
            assembleTagRoutedSystemMessage: (opts, useTail) => this.assembleTagRoutedSystemMessage(opts, useTail),
            updateLastLibraryContext: (bundle, label) => this.updateLastLibraryContext(bundle, label),
        });

        // [REFACTOR] EnrichFlow initialized — owns enrich flow + bugfix B7.
        this.enrichFlow = new EnrichFlow({
            getMessages: () => this.messages,
            getLastActiveFile: () => this.lastActiveFile,
            getSelectedModel: () => this.selectedModel,
            getSettings: () => this.settings,
            getPlugin: () => this.plugin,
            getApp: () => this.app,
            getLibrarySession: () => this.librarySession,
            getLibraryRetriever: () => this.plugin.libraryRetriever,
            getContextMaxChars: () => this.contextMaxChars,
            getLastLibraryText: () => (this as any)._lastLibraryText || '',
            getLastLibraryLabel: () => (this as any)._lastLibraryLabel || '',
            getOntologyService: () => (this.plugin as any).ontologyService,
            setLastRoutedSources: (s) => { this.lastRoutedSources = s; this.librarySession = { ...this.librarySession, sources: [...s] }; },
            setActiveRequestController: (c) => { this.activeRequestController = c; },
            getActiveRequestController: () => this.activeRequestController,
            setLoadingState: (v) => this.setLoadingState(v),
            guardBusy: () => this.guardBusy(),
            isTopicsGenerating: () => this.topicsGenerating,
            getCurrentNoteTags: (file) => this.getCurrentNoteTags(file),
            collectConversationLibraryContext: () => this.collectConversationLibraryContext(),
        });

        // [REFACTOR] MessageRenderer initialized — owns message DOM rendering.
        this.messageRenderer = new MessageRenderer({
            getAiAvatar: () => this.getAiAvatar(),
            getUserAvatar: () => this.getUserAvatar(),
            // [AVATARS] Рендер аватара ИИ (эмодзи / лицо плагина / кастомная иконка).
            renderAiAvatar: (el) => renderAvatarValue(el, this.selectedAiAvatar, this.plugin?.settings),
            getMessages: () => this.messages,
            getMessagesContainer: () => this.messagesContainer,
            isTopicsGenerating: () => this.topicsGenerating,
            guardBusy: () => this.guardBusy(),
            // [B3 / audit F14] Гейт библиотекарского UI-хвоста (💡, pills, нотисы,
            // footer) — см. MessageRenderer.
            isLibrarianOn: () => this.librarianOn,
            renderMarkdown: (content, el, msgId, token) => this.renderMarkdown(content, el, msgId, token),
            renderLibraryFooter: (div, footer, msgId) => this.renderLibraryFooter(div, footer, msgId),
            addQuizActionButton: (msgId, text) => this.addQuizActionButton(msgId, text),
            scrollToBottom: () => this.scrollToBottom(),
            onTopicClick: (topic) => this.handleTopicClickSearch(topic),
            onGenerateTopics: (msgId) => this.handleGenerateTopics(msgId),
            onCopy: (content) => {
                const text = cleanWikilinksForCopy(content);
                navigator.clipboard.writeText(text);
                new Notice('Copied');
            },
            onEdit: (msg) => this.handleEditMessage(msg),
            onRetry: (msg) => this.handleRetryMessage(msg),
            // [RSVP] Кнопка ⚡ в ряду действий сообщения: спроецировать ответ ИИ
            // в RSVP Reading Flow. Тот же клинап wikilink-цитат, что у Copy
            // ([[file.pdf#page=32|p.8]] → «p.8 (стр. 32)») — читаем чистый текст.
            onRsvp: (msg) => {
                void projectToRsvpWithNotice(this.app, cleanWikilinksForCopy(msg.content), {
                    label: '💬 Ответ ИИ',
                    autoPlay: true,
                });
            },
        });

        this.updateContextIndicator();

        // Load avatar from plugin settings. buildUI вызывается ДО этой загрузки, поэтому
        // mobile-кнопку и аватары сообщений перерисовываем после (refreshAvatarVisuals).
        this.syncAvatarFromSettings();

        // Load the markdown component into the view lifecycle
        this.markdownComponent.load();

        // ── RESTORE: Rebuild chat from persisted state ──
        // [FIX §3.4] restoreChatState теперь async — загружает с диска если нужно.
        // [FIX Audit-6] .catch — иначе unhandled rejection при повреждённых данных.
        void this.restoreChatState().catch(e => {
            console.error('[ChatView] restoreChatState failed:', e);
            new Notice('Не удалось восстановить чат — см. консоль (данные могли повредиться)');
        });

        // ── Phase 4/5: register delivery sink, then ambient greeting ──────────
        this.registerCompanionSink();
        void this.maybeShowCompanionGreeting();
    }

    /** [Phase 5] True while a turn is streaming — orchestrator defers fires. */
    public isBusy(): boolean { return this.isProcessing; }

    /** [Phase 5] Companion/orchestrator deliveries render here while the chat is open. */
    private companionSinkFn:
        ((text: string, channel: 'chat' | 'statusbar' | 'notice', opts?: { file?: TFile | null; handoffToChat?: boolean }) => void)
        | null = null;

    private registerCompanionSink(): void {
        this.companionSinkFn = (text, channel, opts) => {
            try {
                if (channel === 'chat') {
                    // UI-only by default (no token cost); handoff makes it continuable.
                    this.addUIMessage('assistant', text);
                    if (opts?.handoffToChat && this.isHistoryEnabled) {
                        this.apiHistory.push({ role: 'assistant', content: text });
                    }
                } else {
                    // statusbar has no dedicated host here yet → notice fallback.
                    new Notice(text, 6000);
                }
            } catch (e) {
                console.error('[Companion] sink render failed:', e);
            }
        };
        this.companion.registerSink(this.companionSinkFn);
    }

    onClose(): Promise<void> {
        // ── PERSIST: Save chat state before closing ──
        this.persistChatState();
        this.modelDropdown?.close();
        this.markdownComponent.unload();

        // [P0.4] Отменяем активный AI-запрос этого view, чтобы его .then()
        // обработчик не мутировал DOM/state уже закрытого view и не вызывал
        // MarkdownRenderer.renderMarkdown на unloaded Component.
        //
        // Сначала.abort'им локальный controller (прекращает ожидание AiEngine),
        // затем просим agentManager отменить активный запрос — это покрывает
        // случай, когда controller не был создан (запрос идёт через agent
        // pipeline, не через прямой AiEngine.chat).
        this.cancelChatSearch(false);
        this.activeRequestController = null;
        try {
            this.plugin.agentManager?.cancelActiveRequest?.();
        } catch (e) {
            console.warn('[ChatView] agentManager.cancelActiveRequest failed on close:', e);
        }

        this.isProcessing = false;

        // [P0.4] Очищаем статический diskPersistTimer, если он активен именно
        // для этого view. Поскольку timer статический, возможны гонки между
        // множественными view; безусловно очистить безопасно — persistChatState
        // в flight может завершиться, но новый таск не запустится, а getData
        // на unloaded plugin безопасно возвращает кэш.
        // [C-3 FIX] Synchronous flush before clearing — prevents loss of pending
        // debounced save from another pane. [A2 / audit F2] Flush идёт тем же
        // механизмом, что и scheduleDiskPersist (settings.chatPersistedState +
        // штатный saveSettings), а не saveData() без аргумента, как раньше.
        if (ChatView.diskPersistTimer !== null) {
            window.clearTimeout(ChatView.diskPersistTimer);
            ChatView.diskPersistTimer = null;
            try {
                const allStates: Record<string, PersistedChatState> = {};
                for (const [key, val] of ChatView.persistedStateByLeaf) {
                    allStates[key] = ChatView.stripImagesForDisk(val);
                }
                this.plugin.settings.chatPersistedState = allStates;
                void this.plugin.saveSettings();
            } catch (e) {
                console.warn('[ChatView] disk-persist flush on close failed:', e);
            }
        }

        // [A6 FIX] Clear chapter map re-check timer to prevent leak after close.
        // [SPRINT-4.3] Also unsubscribe from chapterMapReady event.
        if (this.chapterMapReCheckTimer !== null) {
            window.clearTimeout(this.chapterMapReCheckTimer);
            this.chapterMapReCheckTimer = null;
        }
        if (this.chapterMapReadyUnsubscribe) {
            this.chapterMapReadyUnsubscribe();
            this.chapterMapReadyUnsubscribe = null;
        }
        // [HOTFIX-11] Clear expansion-ready subscription (same lifecycle point).
        if (this.expansionReadyUnsubscribe) {
            this.expansionReadyUnsubscribe();
            this.expansionReadyUnsubscribe = null;
        }

        // [SPRINT-3] Clear slash-command debounce + autoresize rAF timers.
        if (this.slashCommandTimer !== null) {
            window.clearTimeout(this.slashCommandTimer);
            this.slashCommandTimer = null;
        }
        if (this.autoResizeRaf !== null) {
            cancelAnimationFrame(this.autoResizeRaf);
            this.autoResizeRaf = null;
        }
        // [SPRINT-3] Clear cached footer element reference (DOM is going away).
        this.lastFooterEl = null;

        // [P0.6] Очищаем токены рендеринга — любой in-flight renderMarkdown
        // после этой точки увидит пустой Map и не сможет повредить DOM
        // (хотя el уже удалён из messagesContainer, но MarkdownRenderer всё
        // ещё может держать ссылку на него).
        this.renderTokens.clear();

        // [Phase 5] Detach sink + let the orchestrator pause if this was the last chat.
        if (this.companionSinkFn) { this.companion.unregisterSink(this.companionSinkFn); this.companionSinkFn = null; }
        this.plugin.orchestrator?.onChatViewClosed(this);
        return super.onClose();
    }

    // [P3.2 UNIFY] injectSelectionStyles() удалён.
    // Раньше: создавал <style> элемент, заполнял CHAT_VIEW_STYLES (из chatViewStyles.ts),
    // и добавлял в document.head при каждом onOpen().
    // Теперь: все ChatView стили находятся в styles.css (static), который Obsidian
    // загружает автоматически при старте плагина. Это даёт:
    //   - Единый источник истины (styles.css)
    //   - Более раннюю загрузку (CSS доступен до первого onOpen)
    //   - Нет duplicate <style> elements в <head>
    //   - Нет conflicting specificity между static и runtime-injected CSS

    // =========================================================================
    //  LINK HANDLING — Make rendered markdown links navigable
    // =========================================================================

    private registerLinkHandler(): void {
        this.registerDomEvent(this.messagesContainer, 'click', (evt: MouseEvent) => {
            const target = evt.target as HTMLElement;
            const anchor = target.closest('a') as HTMLAnchorElement | null;
            if (!anchor) return;

            evt.preventDefault();
            evt.stopPropagation();

            const href = anchor.getAttribute('href') || '';
            const dataHref = anchor.getAttribute('data-href') || '';

            if (dataHref || (href && !href.startsWith('http') && !href.startsWith('mailto:'))) {
                const linkText = dataHref || href;
                const sourcePath = this.lastActiveFile?.path || '';

                if (evt.ctrlKey || evt.metaKey) {
                    const leaf = this.app.workspace.getLeaf('tab');
                    this.app.workspace.openLinkText(linkText, sourcePath, false, { active: true });
                } else {
                    this.app.workspace.openLinkText(linkText, sourcePath);
                }
                return;
            }

            if (href.startsWith('http://') || href.startsWith('https://')) {
                // [FIX] Guard against crash on mobile where Electron's require is unavailable.
                // On mobile, fall back to window.open.
                try {
                    const electron = (window as any).require('electron');
                    if (electron?.shell?.openExternal) {
                        electron.shell.openExternal(href);
                    } else {
                        window.open(href, '_blank');
                    }
                } catch {
                    window.open(href, '_blank');
                }
                return;
            }

            if (href.startsWith('mailto:')) {
                window.open(href);
                return;
            }
        });
    }

    // =========================================================================
    //  CONTEXT TRACKING
    // =========================================================================

    private detectContext() {
        // [BUGFIX] Use getActiveFile() instead of activeLeaf.view.file —
        // activeLeaf may point to a file that was already closed but still
        // highlighted in the file manager. getActiveFile() is the authoritative
        // source for the truly active file.
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile) {
            this.lastActiveFile = activeFile;
            const activeLeaf = this.app.workspace.activeLeaf;
            if (activeLeaf?.view instanceof FileView) {
                this.lastActiveFileView = activeLeaf.view;
            }
        }
    }

    private handleLeafChange(leaf: WorkspaceLeaf | null) {
        if (!leaf || leaf.view.getViewType() === VIEW_TYPE_CHAT) return;

        // [BUGFIX] Use getActiveFile() for the same reason as detectContext.
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile) {
            this.lastActiveFile = activeFile;
        }
        if (leaf.view instanceof FileView) {
            this.lastActiveFileView = leaf.view;
        }
        this.updateContextIndicator();
    }

    // =========================================================================
    //  UI CONSTRUCTION
    // =========================================================================

    private buildUI(container: HTMLElement): void {
        this.buildHeader(container);
        this.buildControlsPanel(container);
        this.messagesContainer = container.createDiv({ cls: 'ai-chat-messages' });
        this.buildInputArea(container);
    }

    private buildHeader(container: HTMLElement) {
        // [REFACTOR] DOM construction delegated to ChatHeaderBuilder (Pattern D).
        // ChatView retains state management via deps callbacks.
        const elements = ChatHeaderBuilder.build(container, {
            getAvatar: () => this.selectedAiAvatar,
            isHistoryEnabled: () => this.isHistoryEnabled,
            // [v1.2 / Phase 4.3] Pass assistantName from settings to header builder.
            getAssistantName: () => this.plugin?.settings?.assistantName || 'AI Assistant',
            getAssistantIcon: () => this.plugin?.settings,
            renderAvatarInto: (el) => renderAvatarValue(el, this.selectedAiAvatar, this.plugin?.settings),
            cycleAvatar: () => {
                // [AVATARS] Круг: лицо плагина → эмодзи → (кастомный, если иконка задана).
                const next = nextAvatar(this.selectedAiAvatar, this.plugin?.settings);
                this.selectedAiAvatar = next;
                if (this.avatarDropdown) this.avatarDropdown.value = next;
                if (this.plugin.settings) {
                    (this.plugin.settings as any).aiAvatar = next;
                    this.plugin.saveSettings();
                }
                // Аватары уже показанных сообщений — в соответствие (mobile-кнопку
                // перерисовывает сам билдер после cycleAvatar).
                this.refreshMessageAvatars();
                return next;
            },
            toggleHistory: () => {
                this.isHistoryEnabled = !this.isHistoryEnabled;
                return this.isHistoryEnabled;
            },
            toggleAgent: () => {
                this.isAgentMode = !this.isAgentMode;
                return this.isAgentMode;
            },
            toggleLibrarian: async () => {
                // [v9 FIX] Кнопка «Библиотекарь» теперь toggles librarianEnabled
                // (master toggle для library search), а НЕ companion.enabled (ambient facts).
                // Раньше: кнопка toggles companion.enabled → library search продолжал работать
                // независимо от toggle. Теперь: toggle выключает library search в чате.
                // [B1] Чтение — через librarianOn-геттер (SSOT), запись — только здесь.
                const s = this.plugin.settings as any;
                s.librarianEnabled = !this.librarianOn;
                await this.plugin.saveSettings();
                this.updateCompanionBtn();
                return s.librarianEnabled;
            },
            onMobileModel: (btn) => this.modelDropdown?.toggleMobile(btn),
            onMobileCommand: (e) => this.showCommandMenuMobile(e),
            onMobileContext: (e) => this.showContextMenuMobile(e),
            onLibrarianMenu: (e) => this.openCompanionMenu(e),
            onExport: () => this.exportConversation(),
            onClear: () => { void this.clearConversation(); },
        });

        this.contextIndicator = elements.contextIndicator;
        this.headerTitleIconEl = elements.titleIconEl;
        this.headerTitleTextEl = elements.titleTextEl;
        this.companionBtn = elements.companionBtn;
        this.agentToggleBtn = { buttonEl: elements.agentToggleBtn } as any;
        // [ВОЛНА 14 / UI-ЧЕРДАК] mobile-кнопки модели/команд — для тумблеров видимости.
        this.mobileModelBtn = elements.mobileModelBtn;
        this.mobileCommandBtn = elements.mobileCommandBtn;

        this.updateCompanionBtn();
    }

    private buildControlsPanel(container: HTMLElement) {
        // [REFACTOR] DOM construction delegated to ChatControlsBuilder (Pattern D).
        const el = ChatControlsBuilder.build(container, {
            getSelectedCommand: () => this.selectedCommand,
            getSelectedContext: () => this.selectedContext,
            getAvatar: () => this.selectedAiAvatar,
            isHistoryEnabled: () => this.isHistoryEnabled,
            // [ВОЛНА 14 / UI-ИМЯ] Имя ассистента для тултипа/нотисов кнопки
            // библиотекаря — вместо хардкода «Библиотекарь».
            getAssistantName: () => this.assistantDisplayName,
            onCommandChange: (value) => {
                this.selectedCommand = value;
                this.updateInputPlaceholder();
            },
            onContextChange: (value) => {
                this.selectedContext = value;
                this.updateContextIndicator();
            },
            onAvatarChange: (value) => {
                this.selectedAiAvatar = value;
                if (this.plugin.settings) {
                    (this.plugin.settings as any).aiAvatar = value;
                    this.plugin.saveSettings();
                }
                this.refreshAvatarVisuals();
            },
            toggleLibrarian: async () => {
                // [v9 FIX] Кнопка «Библиотекарь» теперь toggles librarianEnabled
                // (master toggle для library search), а НЕ companion.enabled (ambient facts).
                // [B1] Чтение — через librarianOn-геттер (SSOT), запись — только здесь.
                const s = this.plugin.settings as any;
                s.librarianEnabled = !this.librarianOn;
                await this.plugin.saveSettings();
                this.updateCompanionBtn();
                return s.librarianEnabled;
            },
            toggleHistory: () => {
                this.isHistoryEnabled = !this.isHistoryEnabled;
                return this.isHistoryEnabled;
            },
            // [PHASE 2-А / Б1] Кнопка «RAG» — вооружить ручной RAG для СЛЕДУЮЩЕГО
            // запроса (toggle: повторный клик снимает). Возвращает состояние.
            isRagArmed: () => this._forceRagNext,
            toggleRag: () => {
                this._forceRagNext = !this._forceRagNext;
                return this._forceRagNext;
            },
            onModelSelectorClick: () => this.modelDropdown?.toggle(),
            onCompanionMenu: (e) => this.openCompanionMenu(e),
            onHistoryDisabled: () => this.updateContextIndicator(),
            populateCommandDropdown: (select) => {
                this.commandDropdown = select;
                this.populateCommandDropdown();
            },
        });

        this.controlsPanel = el.controlsPanel;
        // [ВОЛНА 14 / UI-ЧЕРДАК] строка 1 — для коллапса при скрытых обоих элементах.
        this.controlsRow1 = el.controlsRow1;
        this.modelSelectorContainer = el.modelSelectorContainer;
        this.modelSelectorTrigger = el.modelSelectorTrigger;
        this.modelSelectorLabel = el.modelSelectorLabel;
        this.commandDropdown = el.commandDropdown;
        this.contextDropdown = el.contextDropdown;
        this.avatarDropdown = el.avatarDropdown;
        this.companionBtn = el.companionBtn;
        this.historyToggleBtn = el.historyToggleBtn;
        this.ragBtn = el.ragBtn;

        this.updateCompanionBtn();
        this.syncToggleButtonStates();
        // [ВОЛНА 14 / UI-ЧЕРДАК] Применить тумблеры видимости к уже построенному
        // DOM (и панель, и шапка с mobile-кнопками построены к этому моменту).
        this.applyAtticVisibility();
    }

    /**
     * [ВОЛНА 14 / UI-ЧЕРДАК] Применить тумблеры видимости «чердака» чата
     * (Settings → Чат → «Чердак чата»). Единая точка для всех DOM-узлов:
     *   · desktop: селектор модели + выпадающий список команд (строка 1
     *     панели управления; сама строка прячется целиком, если скрыты оба);
     *   · mobile: кнопки 🖥/⌨ в шапке (desktop-варианты скрыты CSS-медиа);
     *   · кнопка 🤖 режима агента в шапке (desktop).
     * Вызывается: (1) из buildControlsPanel при построении; (2) тумблерами
     * настроек — live, без переоткрытия вкладки. Дефолт true — до первого
     * захода в настройки вид чата не меняется.
     * Скрытие — только display:none: состояние (selectedModel/selectedCommand/
     * isAgentMode) не трогаем — повторное включение восстанавливает элемент
     * с прежним значением. Слэш-подстановка «/» в поле ввода остаётся
     * доступной всегда (не зависит от тумблера «Команды»).
     */
    applyAtticVisibility(): void {
        const s = this.settings as any;
        const showModel = s.chatShowModelSelector ?? true;
        const showCommands = s.chatShowCommands ?? true;
        const showAgent = s.chatShowAgentButton ?? true;
        // [LIB-DEEP-TOGGLE] RAG-кнопка: дефолт OFF (единственный тумблер «чердака»
        // с дефолтом false — RAG это крайняя мера).
        const showRag = s.chatShowRagButton ?? false;

        // Кнопка «RAG по базе». Скрытая кнопка не должна молча влиять на отправку:
        // если RAG был вооружён — снимаем вооружение вместе со скрытием.
        if (this.ragBtn) {
            this.ragBtn.style.display = showRag ? '' : 'none';
            if (!showRag) {
                this._forceRagNext = false;
                this.ragBtn.toggleClass('is-active', false);
            }
        }
        // [ASSISTANT-ICON] Иконка и имя в заголовке — live из настроек
        // (Settings → «Имя ассистента» / «Иконка ассистента»).
        if (this.headerTitleIconEl) {
            renderAssistantIcon(this.headerTitleIconEl, this.plugin?.settings);
        }
        if (this.headerTitleTextEl) {
            this.headerTitleTextEl.setText(this.assistantDisplayName);
        }
        // [AVATARS] Аватар/кастомная иконка могли измениться в настройках.
        this.syncAvatarFromSettings();
        // Library mode мог быть переключён из настроек (Провайдеры → «Поиск по
        // библиотеке») — этот метод вызывается live, заодно синхронизируем иконку.
        this.updateInputActionBtn();

        // Desktop: строка 1 панели управления.
        if (this.modelSelectorContainer) {
            this.modelSelectorContainer.style.display = showModel ? '' : 'none';
        }
        if (this.commandDropdown) {
            this.commandDropdown.style.display = showCommands ? '' : 'none';
        }
        // Пустая .controls-row (оба скрыты) держала бы margin-bottom — прячем целиком.
        if (this.controlsRow1) {
            this.controlsRow1.style.display = (showModel || showCommands) ? '' : 'none';
        }

        // Mobile: кнопки в шапке (дубли desktop-элементов).
        if (this.mobileModelBtn) {
            this.mobileModelBtn.style.display = showModel ? '' : 'none';
        }
        if (this.mobileCommandBtn) {
            this.mobileCommandBtn.style.display = showCommands ? '' : 'none';
        }

        // Кнопка агента — desktop-кнопка в шапке.
        const agentBtnEl = this.agentToggleBtn?.buttonEl;
        if (agentBtnEl) {
            agentBtnEl.style.display = showAgent ? '' : 'none';
        }
    }

    private buildInputArea(container: HTMLElement) {
        const wrapper = container.createDiv({ cls: 'ai-chat-input-area' });
        
        this.imagePreviewContainer = wrapper.createDiv({ cls: 'ai-chat-image-preview' });
        this.imagePreviewContainer.hide();

        const inputRow = wrapper.createDiv({ cls: 'ai-chat-input-row' });

        // [LIB-DEEP-TOGGLE] Левая кнопка поля ввода: скрепка (вложение
        // изображения) в обычном режиме; при включённом library mode
        // (librarianOn) — тумблер «Глубокий поиск» (авто-Force Deep Search для
        // отправляемых сообщений). Один элемент, меняются иконка и обработчик.
        this.attachBtn = inputRow.createDiv({ cls: 'ai-chat-input-action' });
        this.attachBtn.onclick = () => this.onInputActionClick();
        this.updateInputActionBtn();

        this.inputTextArea = inputRow.createEl('textarea', {
            cls: 'ai-chat-textarea',
            attr: { placeholder: 'Ask a question...', rows: '1' }
        });
        
        // [SPRINT-3 FIX] Debounce handleSlashCommand + use requestAnimationFrame
        // for autoresize to avoid layout thrashing (write height='auto' + read
        // scrollHeight in same tick forces sync reflow on every keystroke).
        this.inputTextArea.addEventListener('input', () => {
            // Autoresize via requestAnimationFrame — batches layout reads/writes
            // across multiple keystrokes into one frame, avoiding forced reflow.
            if (this.autoResizeRaf !== null) cancelAnimationFrame(this.autoResizeRaf);
            this.autoResizeRaf = requestAnimationFrame(() => {
                this.autoResizeRaf = null;
                this.inputTextArea.style.height = 'auto';
                this.inputTextArea.style.height = Math.min(this.inputTextArea.scrollHeight, 150) + 'px';
            });
            // Debounce slash command — was running full basename-index scan
            // on every keystroke (O(N) for large vaults). 150ms debounce.
            if (this.slashCommandTimer !== null) window.clearTimeout(this.slashCommandTimer);
            this.slashCommandTimer = window.setTimeout(() => {
                this.slashCommandTimer = null;
                this.handleSlashCommand();
            }, 150);
        });

        this.inputTextArea.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                this.sendMessage();
            }
            // [v1.2 / Phase 11.3 / A8] Keyboard nav for slash command dropdown.
            // ArrowDown/Up: highlight next/prev item. Enter: select. Escape: close.
            if (this.slashDropdown) {
                const items = this.slashDropdown.querySelectorAll('.ai-slash-item');
                if (items.length === 0) return;
                const currentHighlight = this.slashDropdown.querySelector('.ai-slash-item.is-highlighted');
                let currentIdx = -1;
                if (currentHighlight) {
                    const arr = Array.from(items);
                    currentIdx = arr.indexOf(currentHighlight as HTMLElement);
                }

                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (currentHighlight) currentHighlight.removeClass('is-highlighted');
                    const nextIdx = (currentIdx + 1) % items.length;
                    items[nextIdx].addClass('is-highlighted');
                    (items[nextIdx] as HTMLElement).scrollIntoView({ block: 'nearest' });
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (currentHighlight) currentHighlight.removeClass('is-highlighted');
                    const prevIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
                    items[prevIdx].addClass('is-highlighted');
                    (items[prevIdx] as HTMLElement).scrollIntoView({ block: 'nearest' });
                } else if (e.key === 'Enter' && currentHighlight) {
                    e.preventDefault();
                    (currentHighlight as HTMLElement).click();
                } else if (e.key === 'Escape') {
                    e.preventDefault();
                    this.closeSlashDropdown();
                }
            }
        });

        // [v1.2 / Phase 11.4 / A7] Drag-drop + paste image support.
        // Extends existing image attachment (paperclip button) with:
        //   - drag-drop: drag image file onto input area → attach
        //   - paste: Ctrl+V screenshot from clipboard → attach
        // Same single-image limit as paperclip button.
        const handleImageFile = (file: File) => {
            if (!file.type.startsWith('image/')) return;
            const reader = new FileReader();
            reader.onload = () => {
                const base64 = reader.result as string;
                this.pendingImage = base64;
                this.imagePreviewContainer.empty();
                this.imagePreviewContainer.show();
                const wrapper = this.imagePreviewContainer.createDiv({ cls: 'img-preview-wrapper' });
                wrapper.createEl('img', { attr: { src: base64 } });
                const closeBtn = wrapper.createDiv({ cls: 'img-close-btn' });
                setIcon(closeBtn, 'x');
                closeBtn.onclick = (e) => {
                    e.stopPropagation();
                    this.pendingImage = null;
                    this.imagePreviewContainer.empty();
                    this.imagePreviewContainer.hide();
                };
            };
            reader.readAsDataURL(file);
        };

        // Drag-drop on input area
        wrapper.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (e.dataTransfer?.types.includes('Files')) {
                wrapper.addClass('is-drag-over');
            }
        });
        wrapper.addEventListener('dragleave', () => {
            wrapper.removeClass('is-drag-over');
        });
        wrapper.addEventListener('drop', (e) => {
            e.preventDefault();
            wrapper.removeClass('is-drag-over');
            const files = e.dataTransfer?.files;
            if (files && files.length > 0) {
                handleImageFile(files[0]);
            }
        });

        // Paste on textarea
        this.inputTextArea.addEventListener('paste', (e) => {
            const items = e.clipboardData?.items;
            if (!items) return;
            for (const item of items) {
                if (item.type.startsWith('image/')) {
                    const file = item.getAsFile();
                    if (file) {
                        e.preventDefault();
                        handleImageFile(file);
                        break;
                    }
                }
            }
        });

        const rightActions = inputRow.createDiv({ cls: 'ai-chat-input-actions-right' });

        this.stopButton = rightActions.createDiv({ cls: 'ai-chat-input-action is-stop' });
        setIcon(this.stopButton, 'square');
        this.stopButton.style.display = 'none';
        this.stopButton.onclick = () => {
            this.isProcessing = false;
            this.plugin.agentManager?.cancelActiveRequest?.();
            // [CHAT-P0-1 FIX] Abort the active HTTP request to stop token consumption.
            // Without this, the API call continues consuming tokens even after Stop.
            this.cancelChatSearch(true);
            if (this.activeBotMsgId) this.updateUIMessage(this.activeBotMsgId, '_Остановлено пользователем._', false);
            // [BUGFIX CV-AUDIT-6] Cancel topics generation — without this,
            // topicsGenerating stays true and blocks all subsequent sends
            // with no UI way to cancel it.
            if (this.topicsGenerating) {
                this.topicsGenerating = false;
                new Notice('Topics generation stopped');
            }
            this.setLoadingState(false);
            new Notice("Processing stopped");
        };

        this.sendButton = rightActions.createDiv({ cls: 'ai-chat-input-action is-send' });
        setIcon(this.sendButton, 'send');
        this.sendButton.onclick = () => this.sendMessage();
    }

    // [REFACTOR] populateModelDropdown moved to ModelDropdownService.
    // populate(), refresh(), toggle(), open(), close(), toggleMobile(),
    // updateSelectorLabel() — all on this.modelDropdown.

    /**
     * [PATCH v3] Public entry point для main.ts: вызвать, когда пользователь
     * сменил провайдера или ввёл API-ключ в Settings. Перечитывает список
     * моделей и обновляет UI (trigger label + открытый dropdown, если есть).
     */
    public refreshModels(): void {
        // [REFACTOR] Delegated to ModelDropdownService.
        this.modelDropdown?.refresh();
    }

    // [REFACTOR] toggleModelDropdownMobile moved to ModelDropdownService.toggleMobile().

    /**
     * [MOBILE-FIX] Command selector через Obsidian Menu API.
     * Нативный <select> не открывается через .click() на мобильном.
     */
    private showCommandMenuMobile(evt: Event): void {
        const menu = new Menu();
        const options = this.commandDropdown.querySelectorAll('option');
        options.forEach(opt => {
            const value = opt.value;
            const text = opt.textContent || opt.value;
            const isSelected = this.commandDropdown.value === value;
            menu.addItem(item => {
                item.setTitle(text)
                    .setChecked(isSelected)
                    .onClick(() => {
                        this.commandDropdown.value = value;
                        this.selectedCommand = value;
                        this.updateInputPlaceholder();
                    });
            });
        });
        menu.showAtMouseEvent(evt as MouseEvent);
    }

    /**
     * [MOBILE-FIX] Context selector через Obsidian Menu API.
     */
    private showContextMenuMobile(evt: Event): void {
        const menu = new Menu();
        const options = this.contextDropdown.querySelectorAll('option');
        options.forEach(opt => {
            const value = opt.value;
            const text = opt.textContent || opt.value;
            const isSelected = this.contextDropdown.value === value;
            menu.addItem(item => {
                item.setTitle(text)
                    .setChecked(isSelected)
                    .onClick(() => {
                        this.contextDropdown.value = value;
                        this.selectedContext = value;
                        this.updateContextIndicator();
                    });
            });
        });
        menu.showAtMouseEvent(evt as MouseEvent);
    }

    // [REFACTOR] Searchable model dropdown methods moved to ModelDropdownService:
    //   toggleModelDropdown → modelDropdown.toggle()
    //   openModelDropdown → modelDropdown.open()
    //   closeModelDropdown → modelDropdown.close()
    //   renderModelList → (internal to service)
    //   renderModelFetchHint → (internal to service)
    //   createModelItem → (internal to service)
    //   toggleModelPin → (internal to service)
    //   updateModelSelectorLabel → modelDropdown.updateSelectorLabel()
    //   updateModelHighlight → (internal to service)

    private populateCommandDropdown() {
        const previousValue = this.commandDropdown?.value || 'custom';
        this.commandDropdown.empty();
        this.commandDropdown.createEl('option', { text: 'Custom Prompt', value: 'custom' });
        this.commandDropdown.createEl('option', { text: 'Summarize', value: 'summarize' });
        this.commandDropdown.createEl('option', { text: 'Fix Grammar', value: 'fix-grammar' });
        this.commandDropdown.createEl('option', { text: 'Paraphrase', value: 'paraphrase' });
        
        if (this.plugin.settings.customPrompts) {
            this.plugin.settings.customPrompts.forEach(p => {
                this.commandDropdown.createEl('option', { text: p.name, value: p.id });
            });
        }

        // Preserve previously selected command if it still exists
        const optionValues = Array.from(this.commandDropdown.options).map(o => o.value);
        if (optionValues.includes(previousValue)) {
            this.commandDropdown.value = previousValue;
        }
    }

    // =========================================================================
    //  {{quiz}} VARIABLE RESOLUTION
    // =========================================================================

    private async resolveVariablesLocally(text: string, signal?: AbortSignal): Promise<string> {
        // [REFACTOR] Variable resolution delegated to resolveChatVariables
        // (./ChatVariableResolver). Pure function — takes context object.
        return resolveChatVariables(text, {
            getEditorSelection: () => this.getEditorSelection(),
            getActiveContextText: (type) => this.getActiveContextText(type),
            getLastRawQuestion: () => this.lastRawQuestion,
            getForceLibThisSend: () => this._forceLibThisSend === true,
            getLibrarySession: () => this.librarySession,
            resolveLibraryVariable: async (q, f, opts) => {
                const result = await this.plugin.resolveLibraryVariable(q, f, {
                    ...opts, signal, cancellationKey: this.librarySearchChannel,
                });
                checkSearchSignal(signal);
                return result;
            },
            setQuizTriggered: (v) => { this.quizTriggered = v; },
            setForceLibThisSend: (v) => { this._forceLibThisSend = v; },
            setLibrarySession: (s) => { this.librarySession = s; },
            setLastRoutedSources: (s) => { this.lastRoutedSources = s; this.librarySession = { ...this.librarySession, sources: [...s] }; },
            applyBundleNavStatusToFooter: (r) => this.applyBundleNavStatusToFooter(r),
            updateLastLibraryContext: (b, l) => this.updateLastLibraryContext(b, l),
            lastActiveFile: this.lastActiveFile,
        });
    }

    // =========================================================================
    //  [DEEP v5] CITATION FIXER — алгоритмическое восстановление ссылок
    // =========================================================================

    /**
     * [v5] Post-process LLM response: исправить битые wikilinks на PDF.
     *
     * LLM часто «ломает» ссылки: пишет [[pdf-Book.pdf#page=32]] вместо
     * дословного [[pdf-Book.pdf#page=32&offset=311,479,0|p.718]].
     *
     * Алгоритм:
     *   1. Сканируем ответ на [[...pdf#page=N...]] паттерны.
     *   2. Для каждого найденного — ищем matching SourceRef в lastRoutedSources
     *      по (pdfName, page).
     *   3. Заменяем битую ссылку на sourceRef.raw (дословный wikilink).
     *   4. Если LLM не включил НИ ОДНОЙ ссылки, но lastRoutedSources есть —
     *      добавляем блок «Источники:» в конец ответа.
     */
    // [REFACTOR] fixBrokenCitations moved to ./ChatViewCitations.

    /**
     * [FIX FOOTER] Извлечь ОСНОВНОЙ процитированный источник из ответа LLM
     * и перестроить footer, чтобы он отражал РЕАЛЬНО процитированный источник.
     *
     * Алгоритм:
     *   1. Сканируем ответ на ВСЕ wikilinks (с #page= и без).
     *   2. Считаем частоту каждого pdfName.
     *   3. Выбираем НАИБОЛЕЕ ЧАСТЫЙ источник (основной).
     *   4. Ищем matching SourceRef в lastRoutedSources.
     *   5. Перестраиваем footer на основе этого источника.
     *   6. Если в ответе нет цитат — оставляем текущий footer.
     *
     * Это решает проблему "footer показывает источник из предыдущего хода"
     * и "footer показывает не тот источник".
     *
     * @param responseContent Ответ LLM (после fixBrokenCitations).
     * @returns Новый LibraryFooter или null (если не удалось определить).
     */
    // [REFACTOR] deriveFooterFromResponse moved to ./ChatViewCitations.

    /**
     * [FIX] Извлечь читаемое имя книги из pdfName.
     * "pdf-withrow and macewens small animal clinical oncology, 6th edition" →
     * "Withrow and MacEwens Small Animal Clinical Oncology, 6th Edition"
     */
    // [REFACTOR] pdfNameToBookName moved to ./ChatViewCitations.

    // =========================================================================
    //  [DEEP] LIBRARY FOOTER — подложка + pills
    // =========================================================================
    // [CLEAN] buildLibraryFooter перенесён в LibraryCore.ts (buildFooterFromCursor).
    // [FIX Audit-5] buildLibraryFooterFromHit удалён — мёртвый метод, ноль callers.
    //   Импорт buildFooterFromHit также удалён.

    // [S5-streamline] buildLibraryFooter удалён — thin wrapper без добавленной логики.
    // Используем buildFooterFromCursor напрямую (уже импортирован из LibraryCore).

    /**
     * Рендерит footer-блок под сообщением ИИ:
     *   ─────────────────────────────────────
     *   📖 Источник: [[pdf-Book.pdf#page=32]] стр. 32
     *   Книга: Book A · Глава: Equine Sarcoid · стр. 32/36 (осталось 4)
     *   [⏭ Следующая] [📖 Вся глава] [📚 Книги ▾]
     *   ─────────────────────────────────────
     *
     * [v6] Если footer.cursor отсутствует — pills не рендерятся (simple footer).
     */
    private renderLibraryFooter(msgDiv: HTMLElement, footer: LibraryFooter, msgId: string): void {
        this.libraryUI.renderLibraryFooter(msgDiv, footer, msgId);
    }

    /**
     * [SHELF-E] Раскрыть/скрыть полку — полный список глав-кандидатов.
     *
     * Группировка по книге (outlinePath). Каждая глава — кликабельный пункт:
     *   • [visited] BookName — Heading  (текущая подсвечена)
     *   • [current] BookName — Heading  (current = currentPage в этой книге)
     *   • [unvisited] BookName — Heading
     *
     * Клик вызывает handleLibrarySwitchToShelfIndex(msgId, shelfIndex).
     */
    private toggleBooksDropdown(footerEl: HTMLElement, footer: LibraryFooter, msgId: string): void {
        this.libraryUI.toggleBooksDropdown(footerEl, footer, msgId);
    }

    /**
     * [NEW v6] Рендеринг одного shelf entry — вынесен из toggleBooksDropdown,
     * чтобы переиспользовать в Top matches секции и обычной группировке по книгам.
     *
     * Добавлена поддержка:
     *   - isTopMatch — визуальное выделение (★ иконка, accent border)
     *   - matchedTerms — подсветка совпавших терминов через <mark>
     */
    private renderShelfEntry(
        container: HTMLElement, entry: any, index: number,
        footer: LibraryFooter, msgId: string,
        dropdown: HTMLElement, footerEl: HTMLElement,
    ): void {
        this.libraryUI.renderShelfEntry(container, entry, index, footer, msgId, dropdown, footerEl);
    }

    /**
     * [NEW v6] Рендеринг heading с подсветкой matchedTerms через <mark>.
     *
     * Использует stem matching: находит вхождения терминов (включая склонения)
     * и оборачивает их в <mark class="ai-lib-shelf-entry-mark">.
     *
     * Алгоритм:
     *   1. Для каждого термина — находим все позиции (exact + stem prefix)
     *   2. Сортируем по start, удаляем перекрытия
     *   3. Рендерим: текст до match → <mark>match</mark> → текст после
     */
    private renderHighlightedHeading(container: HTMLElement, heading: string, matchedTerms: string[]): void {
        this.libraryUI.renderHighlightedHeading(container, heading, matchedTerms);
    }

    /**
     * [SHELF-SEL] Toggle выделение главы для сравнения.
     * Не отправляет сообщение — только обновляет флаг selected в cursor.shelf.
     *
     * [FIX §3.3] Прежний код мутировал entry.selected IN-PLACE, что приводило
     * к рассинхрону: после gatherSwitchToShelfIndex новый cursor имеет НОВЫЙ
     * shelf (shallow-copy), а старый msg.libraryFooter.shelf остаётся указывать
     * на СТАРЫЙ массив. Мутация in-place меняла старый массив, а не текущий cursor.
     *
     * Теперь: клонируем shelf через .map(s => ({ ...s })), мутируем клон,
     * заменяем cursor полностью через setter (который обновляет librarySession).
     * Это гарантирует, что lastLibraryFooter.shelf и libraryCursor.shelf
     * указывают на один и тот же (новый) массив — нет рассинхрона.
     */
    private toggleShelfSelection(_msgId: string, shelfIndex: number): void {
        // [overhaul-1] shelf — это shared state сессии (полка кандидатов), не
        // привязан к конкретному сообщению. Выделение глав для сравнения — это
        // действие над полкой в целом. Поэтому используем глобальный cursor.
        // Если в будущем потребуется per-message shelf snapshot — нужно будет
        // хранить shelf в msg.libraryContext.
        if (!this.libraryCursor?.shelf) return;
        if (shelfIndex < 0 || shelfIndex >= this.libraryCursor.shelf.length) return;
        // [FIX §3.3] Клонируем shelf + мутируем клон.
        const newShelf = this.libraryCursor.shelf.map(s => ({ ...s }));
        const entry = newShelf[shelfIndex];
        entry.selected = !entry.selected;
        // Заменяем cursor полностью — setter обновляет librarySession.cursor.
        this.libraryCursor = { ...this.libraryCursor, shelf: newShelf };
        // Обновляем footer (чтобы shelfSelectedCount был актуален).
        this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
        // [HOTFIX-14 / SEL-KEEP-DROPDOWN] БЫЛО: rerenderLastLibraryFooter() —
        // он УДАЛЯЛ весь footer из DOM (вместе с открытым shelf-dropdown!) и
        // рендерил заново; последующий toggleBooksDropdown(footerEl, …) в
        // контроллере вызывался с уже ОТКРЕПЛЁННЫМ старым footerEl — новый
        // dropdown создавался в отсоединённом дереве и был невидим. Итог:
        // dropdown «закрывался» на каждой выбранной главе, приходилось
        // переоткрывать его для каждого следующего выделения.
        // ТЕПЕРЬ: (1) модель последнего сообщения синхронизируется без
        // пересоздания DOM; (2) footer обновляется ИНКРЕМЕНТАЛЬНО —
        // libraryUI.onShelfSelectionChanged перерисовывает список открытого
        // dropdown'а (⊕-иконки, is-selected) и бейдж полки на месте.
        const lastMsg = this.messages[this.messages.length - 1];
        if (lastMsg && this.lastLibraryFooter) {
            lastMsg.libraryFooter = structuredClone(this.lastLibraryFooter);
        }
        const footerEl = this.resolveLastFooterEl();
        if (footerEl) {
            this.libraryUI?.onShelfSelectionChanged(footerEl);
        }
        DebugLogger.chat.debug('toggleShelfSelection', {
            index: shelfIndex,
            heading: entry.heading.slice(0, 50),
            selected: entry.selected,
        });
    }

    /**
     * [SHELF-SEL] Очистить все выделения в shelf.
     *
     * [FIX §3.3] Клонируем shelf (как в toggleShelfSelection), не мутируем in-place.
     * [FIX Audit-UI-1] После очистки перерисовываем footer в DOM — иначе кнопка
     * «⚖ Сравнить (N)» остаётся видимой, хотя selectedCount стал 0.
     */
    private clearShelfSelection(_msgId: string): void {
        if (!this.libraryCursor?.shelf) return;
        const newShelf = this.libraryCursor.shelf.map(s => ({ ...s, selected: false }));
        this.libraryCursor = { ...this.libraryCursor, shelf: newShelf };
        this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
        // [HOTFIX-14 / SEL-KEEP-DROPDOWN] Инкрементальное обновление (как в
        // toggleShelfSelection): dropdown НЕ закрывается — выделение снимается
        // в открытом списке, счётчик «Сравнить выбранные (N)» обновляется.
        const lastMsg = this.messages[this.messages.length - 1];
        if (lastMsg && this.lastLibraryFooter) {
            lastMsg.libraryFooter = structuredClone(this.lastLibraryFooter);
        }
        const footerEl = this.resolveLastFooterEl();
        if (footerEl) {
            this.libraryUI?.onShelfSelectionChanged(footerEl);
        }
    }

    /**
     * [HOTFIX-14 / SEL-KEEP-DROPDOWN] Последний footer-элемент в DOM (из кеша,
     * с fallback-сканом messagesContainer). НЕ пересоздаёт footer — только
     * находит его для инкрементальных обновлений (onShelfSelectionChanged).
     */
    private resolveLastFooterEl(): HTMLElement | null {
        let lastFooter = this.lastFooterEl;
        if (!lastFooter || !document.contains(lastFooter)) {
            // Cache miss or stale — fall back to full scan.
            const footers = this.messagesContainer.querySelectorAll('.ai-lib-footer');
            lastFooter = footers[footers.length - 1] as HTMLElement | null;
        }
        return lastFooter;
    }

    /**
     * [HOTFIX-14 / ABORT-CONTEXT-ROLLBACK] Откат библиотечного состояния к
     * снимку, сделанному в sendMessage ДО поисковой фазы.
     *
     * Сценарий: пользователь отправил запрос с опечаткой → поиск нашёл главы →
     * LLM начал генерацию → пользователь заметил опечатку и нажал Stop →
     * набрал исправленный запрос и отправил заново. Без отката новый запрос
     * проходил intent-разрешение С КУРСОРОМ прерванного поиска (sticky-режим:
     * subject-query → in-chapter, «ещё» → continuation) — ИИ получал «прошлый»
     * контекст вместо свежего поиска.
     *
     * Детали:
     *   - Откат только если состояние реально изменилось (identity-check —
     *     дешёво и достаточно: все мутаторы заменяют объект целиком).
     *   - Подписки chapterMapReady/expansionReady, созданные прерванным
     *     запросом, отписываются — их колбэки ссылаются на курсор отменённого
     *     обмена (бот-сообщение уже «Остановлено пользователем.»).
     *   - Footer перерисовывается, чтобы UI отражал открученное состояние.
     */
    private rollbackLibraryStateAfterAbort(snap: {
        cursor: LibraryCursor | null;
        session: any;
        footer: LibraryFooter | null;
        sources: any[];
        parts: any;
        lastText?: string;
        lastLabel?: string;
        rawQuestion?: string;
        userQuery?: string;
    }): void {
        try {
            if (this.libraryCursor === snap.cursor
                && this.librarySession === snap.session
                && this.lastLibraryFooter === snap.footer
                && (this as any)._lastLibraryText === snap.lastText
                && (this as any)._lastLibraryLabel === snap.lastLabel
                && this.lastRawQuestion === snap.rawQuestion
                && this.lastUserQuery === snap.userQuery) {
                // Состояние не менялось (поиск не успел/не нашёл) — откатывать нечего.
                return;
            }
            this.libraryCursor = snap.cursor;
            this.librarySession = snap.session;
            this.lastLibraryFooter = snap.footer;
            this.lastRoutedSources = snap.sources;
            this.libraryContextParts = snap.parts;
            (this as any)._lastLibraryText = snap.lastText;
            (this as any)._lastLibraryLabel = snap.lastLabel;
            this.lastRawQuestion = snap.rawQuestion ?? '';
            this.lastUserQuery = snap.userQuery ?? '';
            if (this.chapterMapReadyUnsubscribe) {
                this.chapterMapReadyUnsubscribe();
                this.chapterMapReadyUnsubscribe = null;
            }
            if (this.expansionReadyUnsubscribe) {
                this.expansionReadyUnsubscribe();
                this.expansionReadyUnsubscribe = null;
            }
            this.rerenderLastLibraryFooter();
            new Notice('Запрос прерван — контекст поиска сброшен к состоянию до запроса.', 3000);
            DebugLogger.chat?.info?.('[HOTFIX-14] library state rolled back after abort', {
                hadCursor: !!snap.cursor,
                rolledBackToBook: snap.cursor?.bookName ?? null,
            });
        } catch (e) {
            console.warn('[HOTFIX-14] rollbackLibraryStateAfterAbort failed (non-fatal)', e);
        }
    }

    /**
     * [FIX Audit-UI-1] Перерисовать footer последнего assistant-сообщения.
     * Находим последний .ai-lib-footer в messagesContainer, удаляем его и
     * рендерим заново с актуальным lastLibraryFooter.
     *
     * [overhaul-5] Переписано: метод больше НЕ перезаписывает msg.libraryFooter
     * во всех сообщениях чата. Раньше цикл `for (const msg of this.messages)`
     * заменял footer каждого сообщения на глобальный lastLibraryFooter — это
     * затирало индивидуальные footer'ы (напр. сообщение со стр. 524 получало
     * footer «стр. 527» после листания).
     *
     * Теперь: обновляется только LAST footer в DOM + его msg.libraryFooter
     * (чтобы DOM-рендер консистентен с моделью). Старые сообщения сохраняют
     * свои footer'ы нетронутыми — пользователь видит корректный источник под
     * каждым сообщением.
     *
     * Все 3 caller'а (toggleShelfSelection, clearShelfSelection, stepLibrary
     * при navStatus='end-of-book') работают с ТЕКУЩИМ footer'ом — им нужен
     * именно последний, не все.
     */
    private rerenderLastLibraryFooter(): void {
        if (!this.lastLibraryFooter) return;
        // [SPRINT-3 FIX] Use cached lastFooterEl if still in DOM; otherwise
        // fall back to querySelectorAll (cache miss). Cache is invalidated
        // when footer is removed below, and on next rerender it will be
        // repopulated by renderLibraryFooter (called at the end).
        let lastFooter = this.lastFooterEl;
        if (!lastFooter || !document.contains(lastFooter)) {
            // Cache miss or stale — fall back to full scan.
            const footers = this.messagesContainer.querySelectorAll('.ai-lib-footer');
            lastFooter = footers[footers.length - 1] as HTMLElement | null;
            if (!lastFooter) return;
        }
        // [overhaul-5 FIX] Класс msg-row — ai-msg-row (не ai-chat-message, как было
        // раньше). Прежний closest('.ai-chat-message') всегда возвращал null, и
        // DOM-перерисовка не происходила — это маскировалось циклом по всем
        // msg.libraryFooter в модели. Теперь цикла нет, поэтому селектор критичен.
        const msgDiv = lastFooter.closest('.ai-msg-row');
        if (!msgDiv) return;
        const lastMsg = this.messages[this.messages.length - 1];
        if (!lastMsg) return;
        // [overhaul-5] Обновляем msg.libraryFooter ТОЛЬКО для последнего сообщения.
        // Глубокая копия — чтобы не было shared references с lastLibraryFooter.
        lastMsg.libraryFooter = structuredClone(this.lastLibraryFooter);
        // msg.libraryContext НЕ трогаем — он остаётся привязанным к сообщению
        // (contextParts, cursor snapshot). Кнопки работают через libraryContext.
        lastFooter.remove();
        // [SPRINT-3] Invalidate cache before render — renderLibraryFooter will
        // create a new footer element; we re-cache it below.
        this.lastFooterEl = null;
        this.renderLibraryFooter(msgDiv as HTMLElement, this.lastLibraryFooter, lastMsg.id);
        // [SPRINT-3] Re-cache the newly rendered footer element.
        const newFooter = (msgDiv as HTMLElement).querySelector('.ai-lib-footer') as HTMLElement | null;
        this.lastFooterEl = newFooter;
        // [STICKY-MODE] Footer перерисован → кнопка «Новая тема» пересоздана.
        // Обновляем badge и tooltip, чтобы отразить текущий режим липкости.
        this.updateStickinessBadge();
        this.updateStickinessTooltip();
    }

    /**
     * [BUG-1 FIX] Incrementally refresh ONLY the chapter-map section of a
     * specific message's footer. Does NOT destroy the footer element itself —
     * this preserves any open shelf dropdown.
     *
     * [SPRINT-4.3] Used by subscribeChapterMapReady event handler (replaced
     * the old checkChapterMap retry-loop + scheduleChapterMapReCheck). The
     * old poll-based approach called rerenderMessageRow which destroyed the
     * entire msgDiv → dropdown disappeared for ~10s during retry loop.
     */
    private refreshChapterMapForMessage(msgId: string): void {
        if (!this.libraryUI) return;
        const msgDiv = this.messagesContainer.querySelector(`[data-id="${msgId}"]`) as HTMLElement | null;
        if (!msgDiv) return;
        const footerEl = msgDiv.querySelector('.ai-lib-footer') as HTMLElement | null;
        if (!footerEl) return;
        // Update model footer for this message.
        const msg = this.messages.find(m => m.id === msgId);
        const footer = msg?.libraryFooter ?? this.lastLibraryFooter;
        if (!footer) return;
        // Incrementally refresh chapter-map section only.
        this.libraryUI.refreshChapterMapInFooter(footerEl, footer, msgId);
    }

    /**
     * [SHELF-SEL] Сравнить выбранные главы — собирает контекст из всех
     * selected-глав и отправляет как одно сообщение с расширенным промптом
     * для сравнительного анализа.
     */
    private async handleLibraryCompareSelected(msgId: string): Promise<void> {
        // [REFACTOR] Delegated to LibraryNavigator.
        await this.libraryNavigator?.compareSelected(msgId);
    }

    /**
     * [SHELF-E] Переключение на конкретную главу из shelf по индексу.
     * Lazy-resolve PDF-ссылки, fetch первой непустой страницы.
     *
     * [FIX SHELF-F1] Прежний код передавал userText как retryContent в sendMessage —
     * это воспринималось как isRetry=true, из-за чего:
     *   - user-сообщение не добавлялось в UI и apiHistory
     *   - inputTextArea не очищался
     *   - у пользователя складывалось впечатление, что "сообщение приходит
     *     с пустым контекстом" и приходится отправлять вручную.
     * Теперь: кладём userText в inputTextArea, вызываем sendMessage() без
     * retryContent — это нормальный full send, который корректно обрабатывает
     * UI, apiHistory и очищает input.
     */
    private async handleLibrarySwitchToShelfIndex(msgId: string, shelfIndex: number): Promise<void> {
        // [REFACTOR] Delegated to LibraryNavigator.
        await this.libraryNavigator?.switchToShelfIndex(msgId, shelfIndex);
    }

    /** [a1] System-msg из готового continuation-bundle (без повторного gather). */
    private continuationSysMsgFromBundle(bundle: any): AIChatMessage {
        // [REFACTOR] Delegated to LibraryNavigator.
        // [BUGFIX CV-AUDIT-5] Guard against null libraryNavigator (early lifecycle).
        if (!this.libraryNavigator) {
            return { role: 'system', content: '[Library navigator not initialized]' };
        }
        return this.libraryNavigator.continuationSysMsgFromBundle(bundle);
    }

    /**
     * [a1] Один шаг листания. dir=+1 следующая, -1 предыдущая.
     * Граница книги НЕ убивает сессию — показывается нотис, footer/полка живы.
     *
     * [FIX audit-1] НЕ требуем lr.available() — gatherContinue/stepInBook зависят
     * только от pdfHelper, не от library-плагина. Раньше при недоступном library-плагине
     * (например, сразу после перезапуска Obsidian) листание молча умирало.
     *
     * [overhaul-1] Курсор берётся из сообщения msgId (msg.libraryContext.cursor),
     * а не из глобального this.libraryCursor. Это корректно обрабатывает сценарий
     * «вернулся к старому сообщению, нажал ⏭». Если msgId не передан или в сообщении
     * нет libraryContext — fallback на глобальный курсор.
     */
    private async stepLibrary(dir: 1 | -1, msgId?: string): Promise<void> {
        // [REFACTOR] Delegated to LibraryNavigator.
        await this.libraryNavigator?.step(dir, msgId);
    }

    /**
     * [a1/N4] Нарезать контекст на части по лимиту. Чистая функция — тестируется в изоляции.
     * Режет по границам страниц [стр. N], упаковывая страницы в части ≤ лимита;
     * одиночную сверхбольшую страницу — по символам с откатом к переносу.
     */
    // [REFACTOR] sliceContext moved to ./ChatViewCitations.

    /** [PILL] Следующая страница. */
    private async handleLibraryNextPage(msgId: string): Promise<void> { await this.stepLibrary(1, msgId); }

    /** [PILL] Предыдущая страница. */
    private async handleLibraryPrevPage(msgId: string): Promise<void> { await this.stepLibrary(-1, msgId); }

    /** [PILL] Вся глава — summary-режим. */
    private async handleLibraryWholeChapter(msgId: string): Promise<void> {
        // [REFACTOR] Delegated to LibraryNavigator.
        await this.libraryNavigator?.wholeChapter(msgId);
    }

    /**
     * [PR-24 / Q11] Вся глава с дополнительным вопросом.
     *
     * Вызывается из ПКМ-меню на кнопке "Вся глава" (LibraryUIController
     * показывает Modal с input, затем вызывает этот метод).
     *
     * Делегирует в LibraryNavigator.wholeChapterWithQuery — он использует
     * тот же chapter loading pipeline, но с userQuery в userText и
     * cursor.secondaryWords.
     */
    private async handleLibraryWholeChapterWithQuery(msgId: string, userQuery: string): Promise<void> {
        await this.libraryNavigator?.wholeChapterWithQuery(msgId, userQuery);
    }

    /**
     * [v1.2.1 / D18 rework] Whole chapter with question — focus input, DON'T load chapter yet.
     * Sets a pending flag. When user sends their message, sendMessage() checks
     * the flag and loads the chapter + applies user's question.
     */
    private async handleLibraryWholeChapterWithQueryFocusInput(msgId: string): Promise<void> {
        // [v1.2.1] DON'T load chapter immediately. Set pending flag + focus input.
        const heading = this.libraryCursor?.heading ?? '';
        this._pendingWholeChapterQuery = { msgId, heading };
        // Focus input + show hint
        this.inputTextArea.focus();
        if (heading) {
            new Notice(`💡 Введите ваш вопрос — он будет отправлен с контекстом главы «${heading.slice(0, 50)}».`, 5000);
        } else {
            new Notice('💡 Введите ваш вопрос — он будет отправлен с контекстом всей главы.', 5000);
        }
    }

    /**
     * [v1.2 / Phase 14.5 / D6/D20] Whole chapter with custom Chapter Action Prompt.
     * Called from unified context menu → chapter action prompts (whole chapter variant).
     */
    private async handleLibraryWholeChapterWithPrompt(
        msgId: string,
        prompt: { id: string; name: string; template: string; icon?: string },
    ): Promise<void> {
        const cursor = this.libraryCursor;
        if (!cursor) return;
        const lr = this.plugin.libraryRetriever;
        if (!lr) return;
        // Load whole chapter
        const bundle = await lr.gatherChapterSummary(cursor, { pageMaxChars: this.pageMaxChars });
        if (!bundle || !bundle.hits?.length) {
            new Notice('Не удалось загрузить главу');
            return;
        }

        this.libraryCursor = bundle.cursor ?? null;
        if (bundle.cursor) {
            this.lastLibraryFooter = buildFooterFromCursor(bundle.cursor);
        }
        this.applyBundleNavStatusToFooter(bundle);
        this.updateLastLibraryContext(bundle, `Whole chapter with prompt: ${prompt.name}`);

        // Build chapter text + apply template
        const chapterText = lr.asGroundingText(bundle, this.contextMaxChars);
        const heading = bundle.hits[0]?.heading ?? '';
        const bookName = bundle.hits[0]?.noteName ?? '';
        const chapterPlaceholder = chapterText.slice(0, 200000);

        // [v1.3.1] Migrated prompts have `prompt` field, not `template`.
        const templateText = prompt.template || (prompt as any).prompt || '';
        const renderedTemplate = templateText
            .replace(/\{\{chapter\}\}/g, chapterPlaceholder)
            .replace(/\{\{heading\}\}/g, heading)
            .replace(/\{\{question\}\}/g, '');

        // Build sysMsg
        const groundOpts = this.makeGroundingOpts(renderedTemplate, `Литература: ${bookName}`, []);
        const { buildStableHead, buildVolatileTail } = require('./GroundingPrompt');
        const sysMsg = {
            role: 'system' as const,
            content: buildStableHead(groundOpts, this.promptTemplates) + '\n\n' + buildVolatileTail(groundOpts, this.promptTemplates),
        };
        this.inputTextArea.value = prompt.name;
        await this.sendMessage(undefined, undefined, sysMsg);
    }

    /**
     * [RSVP] Спроецировать текст главы в RSVP Reading Flow (скорочтение).
     *
     * Вызывается из unified chapter context menu (LibraryUIController,
     * showChapterContextMenu):
     *   - ПКМ на shelf entry → index задан → gatherSwitchToShelfIndex (эта глава);
     *   - ПКМ на кнопке «Вся глава» → index === undefined → gatherChapterSummary
     *     (текущая глава курсора этого сообщения).
     *
     * Side-effect-free: gather* мутирует переданный cursor (visited,
     * shelfCurrentIndex, availablePages) — клонируем, чтобы НЕ менять позицию
     * чтения пользователя. Сессия RSVP всегда читает с начала (контракт v1
     * не сохраняет позиции внешних сессий) — «начать с данной главы» =
     * передать текст, начинающийся с неё.
     */
    private async handleLibraryRsvpChapter(msgId: string, index?: number): Promise<void> {
        // [SHELF-CTX-CURSOR] Cursor из сообщения msgId (а не глобальный) — тот же
        // паттерн, что в handleLibrarySwitchWithQuery: ПКМ может быть открыто
        // из старого сообщения, а глобальный курсор уже указывает на другое.
        const msg = this.messages.find(m => m.id === msgId);
        const source = msg?.libraryContext?.cursor ?? this.libraryCursor;
        if (!source) {
            new Notice('RSVP: нет library-контекста для этой главы');
            return;
        }
        const lr = this.plugin.libraryRetriever;
        if (!lr) return;

        // Клон cursor: shallow + мутируемые коллекции (shelf, availablePages,
        // mainConcept). Проекция НЕ должна двигать курсор чтения пользователя.
        const cursor: LibraryCursor = {
            ...source,
            shelf: (source.shelf ?? []).map(s => ({ ...s })),
            availablePages: source.availablePages ? [...source.availablePages] : source.availablePages,
            mainConcept: source.mainConcept ? source.mainConcept.map(m => ({ ...m })) : source.mainConcept,
        };

        const bundle = index !== undefined
            ? await lr.gatherSwitchToShelfIndex(cursor, index, { deep: { pageMaxChars: this.pageMaxChars } })
            : await lr.gatherChapterSummary(cursor, { pageMaxChars: this.pageMaxChars });
        if (!bundle || !bundle.hits?.length) {
            new Notice('Не удалось загрузить главу для RSVP');
            return;
        }

        // Чистый читабельный текст (НЕ asGroundingText — это LLM-формат с
        // cursor-info, cross-book mentions и safeguards). Заголовок секции
        // выводим только при его смене: страницы одной главы имеют одинаковый
        // heading, а wikilink-хвосты ([[...#page=...|p.N]]) вычищаем.
        const parts: string[] = [];
        let lastHeading = '';
        for (const h of bundle.hits) {
            const heading = (h.heading || '')
                .replace(/\[\[[^\]]*\]\]/g, '')
                .replace(/\s+/g, ' ')
                .trim();
            if (heading && heading !== lastHeading) parts.push(heading);
            lastHeading = heading;
            if (h.text && h.text.trim()) parts.push(h.text.trim());
        }
        const text = parts.join('\n\n').trim();
        if (!text) {
            new Notice('RSVP: глава пуста (нет перевода?)');
            return;
        }

        // Label в шапке сцены ридера: книга — глава (из bundle, а не из cursor:
        // shelf entry может быть из ДРУГОЙ книги, чем текущая).
        const firstHeading = (bundle.hits[0]?.heading || '')
            .replace(/\[\[[^\]]*\]\]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        const bookName = bundle.hits[0]?.noteName ?? cursor.bookName ?? '';
        const label = `📖 ${bookName ? bookName + ' — ' : ''}${firstHeading || 'Глава'}`.slice(0, 80);

        await projectToRsvpWithNotice(this.app, text, { label, autoPlay: true });
    }

    /**
     * [PR-23 / Q12] Force fresh search — clears cursor + mainConcept.
     * Bound to "fresh search" button in footer (LibraryUIController).
     *
     * Сбрасывает весь library state — следующий запрос пойдёт через
     * ContextAssembler.assemble → lr.gather → fresh search.
     *
     * Q12: Даже если subjectWord классифицируется как subsubject (нет isMain),
     * после сброса cursor → hasLibraryCursor=false → resolveIntent НЕ вернёт
     * subject-query path с cursor → PR-25 post-step НЕ сработает →
     * fresh search через ContextAssembler.
     */
    private async handleLibraryFreshSearch(): Promise<void> {
        await this.forceFreshSearch();
    }

    /**
     * [F4 FIX] Switch to shelf entry with a custom query.
     * Called from shelf entry context menu → "Открыть с доп. вопросом".
     *
     * [SHELF-CTX-CURSOR FIX] Cursor берётся из сообщения msgId
     * (msg.libraryContext.cursor), а не из this.libraryCursor. Раньше, если
     * пользователь открыл shelf-dropdown из старого сообщения X, но к моменту
     * клика по пункту меню this.libraryCursor уже указывал на сообщение Y
     * (другой shelf, другие индексы) — gatherSwitchToShelfIndex брал индекс
     * из ЧУЖОГО shelf и открывал не ту главу. Теперь: msg-cursor с fallback
     * на global (как в LibraryNavigator.switchToShelfIndex).
     */
    private async handleLibrarySwitchWithQuery(msgId: string, index: number): Promise<void> {
        // Show query modal, then switch with the query
        const query = await this.promptForText({
            title: 'Открыть главу с вопросом',
            message: 'Введите вопрос — он будет отправлен вместе с контекстом выбранной главы:',
            placeholder: 'Например: какие препараты применяются?',
            confirmLabel: 'Открыть',
        });
        if (!query) return;

        // [SHELF-CTX-CURSOR] msg-cursor first, global as fallback.
        const msg = this.messages.find(m => m.id === msgId);
        const cursor = msg?.libraryContext?.cursor ?? this.libraryCursor;
        if (!cursor) return;
        const lr = this.plugin.libraryRetriever;
        if (!lr) return;

        const bundle = await lr.gatherSwitchToShelfIndex(cursor, index, { deep: { pageMaxChars: this.pageMaxChars } });
        if (!bundle || !bundle.hits?.length) {
            new Notice('Не удалось загрузить главу');
            return;
        }

        this.libraryCursor = bundle.cursor ?? null;
        if (bundle.cursor) {
            this.lastLibraryFooter = buildFooterFromCursor(bundle.cursor);
        }
        this.applyBundleNavStatusToFooter(bundle);
        this.updateLastLibraryContext(bundle, `Switch with query: ${query}`);

        // Build sysMsg with chapter text + user query
        const chapterText = lr.asGroundingText(bundle, this.contextMaxChars);
        const userText = `Открой главу «${bundle.hits[0]?.heading ?? ''}» и ответь: ${query}`;
        const sysMsg = this.libraryNavigator?.buildLibrarySummarySystemMessage?.(
            chapterText, userText, undefined, bundle.cursor ?? undefined,
        );
        if (sysMsg) {
            this.inputTextArea.value = userText;
            await this.sendMessage(undefined, undefined, sysMsg);
        }
    }

    /**
     * [G8 FIX] Switch to shelf entry with a custom Chapter Action Prompt.
     * Called from shelf entry context menu → custom prompt items.
     *
     * [SHELF-CTX-CURSOR FIX] Тот же фикс, что и в handleLibrarySwitchWithQuery:
     * cursor берётся из сообщения msgId (msg.libraryContext.cursor), а не из
     * this.libraryCursor. Раньше, если dropdown открыт из сообщения X, а
     * this.libraryCursor уже указывал на Y — индекс `index` искался в ЧУЖОМ
     * shelf и открывалась не та глава. Теперь: msg-cursor → fallback на global.
     */
    private async handleLibrarySwitchWithPrompt(
        msgId: string,
        index: number,
        prompt: { id: string; name: string; template: string; icon?: string },
    ): Promise<void> {
        // [SHELF-CTX-CURSOR] msg-cursor first, global as fallback.
        const msg = this.messages.find(m => m.id === msgId);
        const cursor = msg?.libraryContext?.cursor ?? this.libraryCursor;
        if (!cursor) return;
        const lr = this.plugin.libraryRetriever;
        if (!lr) return;

        const bundle = await lr.gatherSwitchToShelfIndex(cursor, index, { deep: { pageMaxChars: this.pageMaxChars } });
        if (!bundle || !bundle.hits?.length) {
            new Notice('Не удалось загрузить главу');
            return;
        }

        this.libraryCursor = bundle.cursor ?? null;
        if (bundle.cursor) {
            this.lastLibraryFooter = buildFooterFromCursor(bundle.cursor);
        }
        this.applyBundleNavStatusToFooter(bundle);
        this.updateLastLibraryContext(bundle, `Switch with prompt: ${prompt.name}`);

        // Build chapter text + apply template
        const chapterText = lr.asGroundingText(bundle, this.contextMaxChars);
        const heading = bundle.hits[0]?.heading ?? '';
        const bookName = bundle.hits[0]?.noteName ?? '';
        const chapterPlaceholder = chapterText.slice(0, 200000);

        // [v1.3.1] Migrated prompts have `prompt` field, not `template`.
        const templateText = prompt.template || (prompt as any).prompt || '';
        const renderedTemplate = templateText
            .replace(/\{\{chapter\}\}/g, chapterPlaceholder)
            .replace(/\{\{heading\}\}/g, heading)
            .replace(/\{\{question\}\}/g, '');

        // Build sysMsg
        const groundOpts = this.makeGroundingOpts(renderedTemplate, `Литература: ${bookName}`, []);
        const { buildStableHead, buildVolatileTail } = require('./GroundingPrompt');
        const sysMsg = {
            role: 'system' as const,
            content: buildStableHead(groundOpts, this.promptTemplates) + '\n\n' + buildVolatileTail(groundOpts, this.promptTemplates),
        };
        this.inputTextArea.value = prompt.name;
        await this.sendMessage(undefined, undefined, sysMsg);
    }

    // [SPRINT-3] handleLibraryRefreshCursor removed — 0 callers. Was a button
    // handler for "refresh chapter range" but the button was removed (recomputeChapterRange
    // is now called automatically). Method was dead code.

    /**
     * [a1/N4] Догрузить следующую часть нарезанного контекста (summary/compare).
     *
     * [overhaul-2] Берёт parts из msg.libraryContext.contextParts (привязано к
     * сообщению, где была нажата «Вся глава» / «Сравнить»). Это позволяет:
     *   - Перейти к другой странице (⏭), а потом вернуться к этому сообщению и
     *     продолжить слайсы — index сохранится.
     *   - Не сбрасывать parts при листании страниц (contextParts живёт в сообщении).
     */
    private async handleLibraryNextContextPart(msgId: string): Promise<void> {
        // [REFACTOR] Delegated to LibraryNavigator.
        await this.libraryNavigator?.nextContextPart(msgId);
    }

    // =========================================================================
    //  [v9-topics] РЕКОМЕНДУЕМЫЕ ТЕМЫ — генерация по запросу пользователя
    // =========================================================================

    /**
     * [v9-topics] Сгенерировать темы для продолжения поиска по конкретному сообщению.
     *
     * Отдельный LLM-запрос (не загрязняет основной ответ). Использует:
     *   - lastRawQuestion (вопрос, на который отвечает сообщение)
     *   - msg.content (сам ответ, обрезанный до ~2000 символов)
     *   - msg.libraryContext.cursor.heading (если есть — текущая глава)
     *
     * Возвращает темы как JSON-массив, парсит, сохраняет в msg.recommendedTopics.
     * Регенерация разрешена — кнопка остаётся «🔄 Обновить» после первой генерации.
     *
     * Блокирует основной чат (isProcessing) на время генерации — избегаем race
     * с apiHistory. Пользователь видит «💡 Генерация...» в actions.
     */
    private async handleGenerateTopics(msgId: string): Promise<void> {
        if (this.guardBusy('генерации тем')) return;
        if (this.topicsGenerating) {
            new Notice('Генерация тем уже идёт — подождите');
            return;
        }
        const msg = this.messages.find(m => m.id === msgId);
        if (!msg || msg.role !== 'assistant') {
            new Notice('Темы можно генерировать только для ответов ИИ');
            return;
        }
        const am = this.plugin.agentManager;
        if (!am?.processUserRequest) {
            new Notice('AI Engine не инициализирован');
            return;
        }

        // [audit-fix] Флаг topicsGenerating — предотвращает параллельные генерации.
        this.topicsGenerating = true;

        const prevTopics = msg.recommendedTopics;
        msg.topicsLoading = true;
        msg.recommendedTopics = undefined;
        this.rerenderMessageRow(msgId);

        try {
            // [REFACTOR] User-prompt construction delegated to buildTopicsUserPrompt
            // (./ChatViewTopics). Pure function — takes messages + msgId + template.
            const userPromptTmpl = this.promptTemplates.topicsUserPrompt
                || DEFAULT_PROMPT_TEMPLATES.topicsUserPrompt;
            const result = buildTopicsUserPrompt(this.messages, msgId, userPromptTmpl);
            if (!result) {
                throw new Error('Не удалось построить промпт для генерации тем');
            }

            const systemPrompt = this.promptTemplates.topicsSystemPrompt
                || DEFAULT_PROMPT_TEMPLATES.topicsSystemPrompt;
            const llmMessages: AIChatMessage[] = [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: result.userPrompt },
            ];

            DebugLogger.chat?.debug?.('[v9-topics] handleGenerateTopics: calling processUserRequest', {
                msgId,
                userQuestion: result.userQuestion.slice(0, 60),
                model: this.selectedModel,
            });

            const response = await am.processUserRequest(
                'standard',
                llmMessages,
                this.lastActiveFile,
                this.selectedModel,
                () => {},  // без partial updates — короткий ответ
            );

            DebugLogger.chat?.debug?.('[v9-topics] handleGenerateTopics: response received', {
                responseLength: response?.length ?? 0,
            });

            if (!response || typeof response !== 'string') {
                throw new Error('Пустой ответ от LLM');
            }

            const topics = parseRecommendedTopics(
                response,
                result.userQuestion,
                msg.libraryContext?.cursor?.heading,  // [R-T3] не предлагать тему открытой главы
            );
            if (topics.length === 0) {
                msg.recommendedTopics = undefined;
                msg.topicsLoading = false;
                this.rerenderMessageRow(msgId);
                new Notice('LLM не предложил тем для продолжения поиска');
                return;
            }

            msg.recommendedTopics = topics;
            msg.topicsLoading = false;
            this.rerenderMessageRow(msgId);
            new Notice(`Сгенерировано тем: ${topics.length}`);
        } catch (e: any) {
            console.error('[ChatView] handleGenerateTopics failed:', e);
            msg.topicsLoading = false;
            msg.recommendedTopics = prevTopics;
            this.rerenderMessageRow(msgId);
            new Notice(`Ошибка генерации тем: ${e?.message || e}`);
        } finally {
            this.topicsGenerating = false;
        }
    }

    /**
     * [v9-topics] Парсинг тем из ответа LLM.
     *
     * Ожидает JSON-массив строк: ["тема1", "тема2", ...]
     * Defensively: ищет [ ... ] в тексте, парсит, валидирует.
     * Фильтрует: дедуп, пустые, слишком длинные (>50 символов), совпадающие с
     * текущим вопросом.
     */
    // [REFACTOR] parseRecommendedTopics moved to ./ChatViewTopics.

    /**
     * [v9-topics] Найти вопрос пользователя, который предшествует данному assistant-сообщению.
     * Используется для контекста генерации тем.
     */
    // [REFACTOR] findPrecedingUserQuestion moved to ./ChatViewTopics.

    /**
     * [v9-topics] Клик по pill темы — запускает стандартный поиск.
     * Кладёт `тема: <topic>` в input и вызывает sendMessage — это переиспользует
     * весь pipeline (ContextAssembler → Library → Mentions → RAG → footer).
     */
    private async handleTopicClickSearch(topic: string): Promise<void> {
        if (this.isProcessing) {
            new Notice('Подождите завершения текущего запроса');
            return;
        }
        if (this.topicsGenerating) {
            new Notice('Дождитесь окончания генерации тем');
            return;
        }
        if (this.inputTextArea.value.trim()) {
            new Notice('Черновик не отправлен — сохраните или очистите поле');
            return;
        }
        // Префикс "тема:" — ContextAssembler использует topic как explicit theme
        // (как при /-команде), без попыток резолва длинного запроса.
        this.inputTextArea.value = `тема: ${topic}`;
        await this.sendMessage();
    }

    // =========================================================================
    //  [Phase 7 / NEW FEATURE] SEARCH OFFER BUTTONS
    //  «Хотите, поищу X?» → 3 отдельные кнопки под сообщением.
    //  Click → inject `тема: X` + sendMessage (использует A3 `тема:` override).
    // =========================================================================

    /**
     * Render up to 3 search offer buttons below the message.
     * Buttons are appended to the message's content div (after library footer if any).
     * Each button — отдельный search offer (по решению пользователя Q2, не dropdown).
     */
    private renderSearchOfferButtons(msgId: string, offers: SearchOffer[]): void {
        try {
            // [CRIT-2 FIX / ВОЛНА 0] Атрибут сообщений называется data-id
            // (все 6 остальных лукапов ChatView: :1919/:4594/:5049/:5144/:5927/:5947);
            // data-msg-id нигде не устанавливался → кнопки SearchOffer не
            // рендерились никогда (querySelector возвращал null, ранний выход).
            const msgDiv = this.messagesContainer?.querySelector(`[data-id="${msgId}"]`) as HTMLElement | null;
            if (!msgDiv) return;
            // Remove existing offers container (re-render case).
            const existing = msgDiv.querySelector('.ai-search-offers');
            if (existing) existing.remove();
            if (offers.length === 0) return;

            const wrap = msgDiv.createDiv({ cls: 'ai-search-offers' });
            for (const offer of offers) {
                const btn = wrap.createEl('button', {
                    cls: 'ai-search-offer-btn',
                    attr: {
                        'data-topic': offer.topic,
                        'aria-label': `Запустить поиск: ${offer.topic}`,
                    },
                });
                setIcon(btn, 'search');
                btn.createSpan({ text: ` Запустить поиск: ${offer.topic}` });
                btn.onclick = (e: MouseEvent) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.handleSearchOfferClick(offer.topic, msgId);
                };
            }
        } catch (e) {
            console.warn('[Phase 7] renderSearchOfferButtons failed:', e);
        }
    }

    /**
     * Click handler for search offer button.
     * Guard busy + draft, inject `тема: <topic>` into input, send.
     */
    private async handleSearchOfferClick(topic: string, _msgId: string): Promise<void> {
        if (this.isProcessing) {
            new Notice('Подождите завершения текущего запроса');
            return;
        }
        if (this.topicsGenerating) {
            new Notice('Дождитесь окончания генерации тем');
            return;
        }
        if (this.inputTextArea.value.trim()) {
            new Notice('Черновик не отправлен — сохраните или очистите поле');
            return;
        }
        // [A3 FIX] Используем `тема:` prefix — resolveIntent вернёт new-search
        // с reason 'topic-prefix'. ChatView.buildSystemMessageForSend обработает:
        // сначала within cursor, потом fresh search по библиотеке.
        this.inputTextArea.value = `тема: ${topic}`;
        await this.sendMessage();
    }

    // =========================================================================
    //  [QoL-4 / notice] CALLOUT-LIKE NOTICES
    // =========================================================================

    // [REFACTOR] ROTATION_TIPS and NOT_FOUND_PATTERNS moved to ./ChatViewTypes
    // (imported). Pure helpers `isNotFoundResponse` and `pickRotationTip`
    // (from ./ChatViewTopics) now drive checkNotFoundAndAddNotice below.
    private noticeCounter = 0;

    /**
     * [QoL-4] Добавить notice к сообщению и перерендерить.
     * @param msgId     ID сообщения
     * @param text      Текст notice
     * @param type      'info' | 'tip' | 'warning'
     */
    addNoticeToMessage(msgId: string, text: string, type: 'info' | 'tip' | 'warning' = 'info'): void {
        const msg = this.messages.find(m => m.id === msgId);
        if (!msg) return;
        if (!msg.notices) msg.notices = [];
        msg.notices.push({ text, type });
        this.rerenderMessageRow(msgId);
    }

    /**
     * [QoL-4] Добавить notice к последнему assistant-сообщению.
     * Используется orchestrator facts и external callers.
     */
    addNoticeToLastAssistantMessage(text: string, type: 'info' | 'tip' | 'warning' = 'info'): void {
        const lastAssistant = [...this.messages].reverse().find(m => m.role === 'assistant' && !m.isLoading);
        if (!lastAssistant) return;
        this.addNoticeToMessage(lastAssistant.id, text, type);
    }

    /**
     * [QoL-4] Проверить ответ LLM на "не нашёл" и добавить tooltip notice.
     * Вызывается после завершения стриминга ответа.
     *
     * [REFACTOR] Pattern matching (NOT_FOUND_PATTERNS) and rotation tip
     * selection (ROTATION_TIPS) are now done by pure helpers in
     * ./ChatViewTopics. This method only owns the mutable noticeCounter
     * and the call to addNoticeToMessage.
     */
    private checkNotFoundAndAddNotice(msgId: string, responseText: string): void {
        // [B3 / audit F14/F15] Весь not-found-механизм — библиотекарский UI-хвост
        // (совет «нажмите 📖/📚/💡» и rotation-tips про оглавления книг).
        // При выключенном библиотекаре: не показываем. Это заодно разрывает
        // порочный круг F15 (empty-tail → паттерн → совет) в plain-профиле.
        if (!this.librarianOn) return;
        if (!responseText || responseText.trim().length === 0) return;
        if (isNotFoundResponse(responseText)) {
            this.addNoticeToMessage(msgId,
                `${this.assistantDisplayName} старается как может, но может ошибаться. Попробуйте нажать «📖 Вся глава», «📚 Полка», 💡 для новых тем, или 🔍 для углублённого поиска по файлам переводов.`,
                'tip'
            );
            return;
        }
        // Rotation tip — 1 раз на 4 ответа (не каждый раз, чтобы не раздражать).
        this.noticeCounter++;
        const tip = pickRotationTip(this.noticeCounter);
        if (tip) {
            this.addNoticeToMessage(msgId, tip, 'tip');
        }
    }

    // =========================================================================
    //  [pin-context] PIN CONTEXT — закрепление источника для серии запросов
    // =========================================================================

    /**
     * [#1 FIX] Новая тема — сбросить контекст библиотеки.
     *
     * Заменяет togglePinContext. Вместо закрепления контекста (pin),
     * кнопка теперь СБРАСЫВАЕТ контекст — форсирует fresh search.
     *
     * Default behavior (без кнопки): cursor сохраняется, subject-query
     * идёт через PR-25 auto-detect (subsubject → in-chapter, Class-1 → fresh).
     * Кнопка "новая тема" — явный force fresh search.
     */
    private forceNewTopic(): void {
        if (this.libraryCursor) {
            const prevBook = this.libraryCursor.bookName ?? '?';
            const prevPage = this.libraryCursor.currentPage ?? '?';
            // Capture previous main for transfer (PR-18)
            const oldMainConcept = this.libraryCursor?.mainConcept;
            const transferEnabled = (this.settings as any)?.enablePreviousMainTransfer !== false;
            this._previousMainForTransfer = (transferEnabled && oldMainConcept && oldMainConcept.length > 0)
                ? oldMainConcept.map(c => ({ ...c }))
                : null;
            // Reset cursor + session + footer
            this.libraryCursor = null;
            this.librarySession = resetSession();
            this.lastLibraryFooter = null;
            this.lastRoutedSources = [];
            // [CHAT-P0-2 FIX] Clear chapterMapReady subscription — prevents stale
            // callback from updating footer with old cursor's chapterMap.
            if (this.chapterMapReadyUnsubscribe) {
                this.chapterMapReadyUnsubscribe();
                this.chapterMapReadyUnsubscribe = null;
            }
            // [HOTFIX-11] Clear expansion-ready subscription (same lifecycle point).
            if (this.expansionReadyUnsubscribe) {
                this.expansionReadyUnsubscribe();
                this.expansionReadyUnsubscribe = null;
            }
            new Notice(`Новая тема. Контекст «${prevBook}» стр. ${prevPage} сброшен.`, 4000);
        } else {
            new Notice('Нет активного контекста для сброса');
        }
        this.rerenderLastLibraryFooter();
    }

    // =========================================================================
    //  [STICKY-MODE] Stickiness mode toggle (ПКМ на «Новая тема»)
    // =========================================================================

    /**
     * [STICKY-MODE] Прямое переключение режима липкости курсора.
     * Вызывается по ПКМ на кнопке «Новая тема» — БЕЗ меню, toggle напрямую.
     *
     * Режимы:
     *   - 'sticky' (default): курсор сбрасывается только при явных действиях
     *     (тема:, поищи, найди, «Новая тема», clearConversation).
     *     LIBRARY_INTENT_RE сужен, autoFreshSearchOnClass1Miss=false.
     *   - 'mobile': текущее поведение v1.3.1 — курсор сбрасывается чаще
     *     (library-intent широкий, autoFreshSearchOnClass1Miss=true).
     *
     * Persisted per-leaf в PersistedChatState.cursorStickiness.
     */
    private toggleStickiness(): void {
        this.cursorStickiness = this.cursorStickiness === 'sticky' ? 'mobile' : 'sticky';
        this.updateStickinessBadge();
        this.updateStickinessTooltip();
        this.scheduleDiskPersist();
        const label = this.cursorStickiness === 'sticky'
            ? 'Липкий курсор 📌\nКурсор не сбрасывается при subject-query.'
            : 'Подвижный курсор 🔄\nКурсор сбрасывается чаще (текущее поведение).';
        new Notice(`Режим: ${label}`, 3000);
    }

    /**
     * [STICKY-MODE] Обновляет badge на кнопке «Новая тема».
     * Показывает 📌 для sticky режима, 🔄 для mobile.
     */
    private updateStickinessBadge(): void {
        const btnEl = this.containerEl.querySelector('.ai-new-topic-btn') as HTMLElement | null;
        if (!btnEl) return;
        btnEl.querySelector('.nai-stickiness-badge')?.remove();
        btnEl.createEl('span', {
            cls: 'nai-stickiness-badge',
            text: this.cursorStickiness === 'sticky' ? '📌' : '🔄',
        });
    }

    /**
     * [STICKY-MODE] Обновляет tooltip на кнопке «Новая тема».
     *
     * ВАЖНО: Tooltip задаётся через HTML-атрибут `title` (нативный браузерный tooltip).
     * Obsidian Menu API и setTooltip на ButtonComponent НЕ применяются к этой кнопке,
     * т.к. она создаётся через createEl('button') в LibraryUIController (не через
     * Obsidian ButtonComponent). Поэтому используем единый `title` атрибут —
     * это устраняет дублирование tooltip'ов.
     *
     * Tooltip включает:
     *   - Основное действие (ЛКМ = Новая тема)
     *   - Текущий режим липкости (Sticky/Mobile)
     *   - ПКМ = переключить режим
     */
    private updateStickinessTooltip(): void {
        const btnEl = this.containerEl.querySelector('.ai-new-topic-btn') as HTMLElement | null;
        if (!btnEl) return;
        const cursor = this.libraryCursor;
        const cursorInfo = cursor
            ? `Текущий: ${cursor.bookName}, стр. ${cursor.currentPage}.`
            : 'Нет активного контекста.';
        const stickinessInfo = this.cursorStickiness === 'sticky'
            ? 'Режим: 📌 Липкий (курсор не сбрасывается при subject-query)'
            : 'Режим: 🔄 Подвижный (текущее поведение v1.3.1)';
        btnEl.setAttribute('title',
            `Новая тема (сбросить контекст библиотеки).\n` +
            `${cursorInfo}\n\n` +
            `ЛКМ: Новая тема\n` +
            `ПКМ: Переключить режим липкости\n` +
            stickinessInfo
        );
        btnEl.setAttribute('aria-label', 'Новая тема. ЛКМ — сброс контекста. ПКМ — переключить режим липкости курсора.');
    }

    // =========================================================================
    //  [PHASE-2-CHAPTER-MAP] Topic pill click — load specific page
    // =========================================================================

    /**
     * [PHASE-2-CHAPTER-MAP] Handle topic pill click.
     * Loads a single specific page as context — instead of loading all pages
     * or searching by term, we directly load the page that the chapter map
     * identified as containing that topic.
     *
     * This is the most efficient context loading path: 1 page (~4000 chars)
     * instead of 11 pages (~44000 chars).
     */
    handleTopicClick(topic: string, page: number, msgId: string): void {
        const cursor = this.libraryCursor;
        if (!cursor) {
            new Notice('Нет активного контекста библиотеки');
            return;
        }
        if (this.isProcessing) {
            new Notice('Дождитесь завершения текущей операции');
            return;
        }
        // [Phase 7 / v24] B1-5: explicit topicsGenerating guard — avoids
        // setting _pillClickPending right before sendMessage early-returns.
        if (this.topicsGenerating) {
            new Notice('Дождитесь окончания генерации тем');
            return;
        }

        // [PR-22 / Q7, Q8, Q32] Pill click behavior (unified via _pillClickPending):
        //   - Если pill на ДРУГОЙ странице (≠ cursor.currentPage):
        //     → NAV (cursor.currentPage = page) + pre-load page into cache +
        //       REQUEST (topic как query через sendMessage)
        //   - Если pill на ТЕКУЩЕЙ странице (== cursor.currentPage):
        //     → REQUEST ONLY (cursor.currentPage не меняется, страница уже загружена)
        //
        // ОБА пути устанавливают _pillClickPending = topic перед sendMessage.
        // В buildSystemMessageForSend (Path 0, перед Path 1) flag проверяется:
        //   - Если установлен → skip intent detection, использовать уже загруженную
        //     страницу как context (IN-PAGE TOPIC SEARCH via
        //     buildInPageTopicSearchSystemMessage).
        //   - Flag очищается (capture-and-reset) — anti-leak.
        //
        // Раньше (PR-20): different-page path строил sysMsg синхронно в .then()
        // и передавал как overrideSysMsg. same-page path вызывал sendMessage без
        // override, попадая в normal intent detection → мог уйти в fresh search
        // (PR-13) или secondary word search (PR-23). Это противоречило ожиданию:
        // клик на pill = запрос про конкретную тему на конкретной странице.
        //
        // [PR-22 / Q32] Теперь: единый flow через _pillClickPending — sendMessage
        // сам загружает cursor.currentPage через loadSinglePage (cache hit если
        // different-page pre-load уже закешировал).
        const isSamePage = cursor.currentPage === page;

        const lr = this.plugin.libraryRetriever;
        if (!lr) return;

        if (isSamePage) {
            // [PR-22] REQUEST ONLY — страница уже загружена, просто отправить topic.
            DebugLogger.chat?.info?.('[pill click] REQUEST ONLY (same page, _pillClickPending)', {
                page, topic,
            });
        } else {
            // [Phase 4.5b / R8 FIX] NAV deferred to Path 0 — cursor advancement
            // happens in buildSystemMessageForSend AFTER guards pass. Previously
            // cursor was advanced here (synchronously), but if sendMessage
            // early-returned on guards, cursor was advanced without system message.
            // Now: only set _pillClickPage, Path 0 will advance cursor + footer sync.
            DebugLogger.chat?.info?.('[pill click] NAV + REQUEST deferred (_pillClickPending + _pillClickPage)', {
                fromPage: cursor.currentPage, toPage: page, topic,
            });
            new Notice(`Загружаю стр. ${page}: ${topic}…`, 2000);
        }

        // [PR-22 / Q32] Устанавливаем flags ПЕРЕД sendMessage.
        // buildSystemMessageForSend проверит _pillClickPending в Path 0 и:
        //   - If _pillClickPage !== null && !== cursor.currentPage → advance cursor
        //     + footer sync + pre-load page (R8 fix: deferred from handleTopicClick).
        //   - Use already-loaded page as context (IN-PAGE TOPIC SEARCH).
        //   - Flags cleared (capture-and-reset) — anti-leak.
        this._pillClickPending = topic;
        this._pillClickPage = isSamePage ? null : page;
        this.inputTextArea.value = topic;
        // [Phase 7 / v24] B1-5: reset _pillClickPending via .finally() — even
        // if sendMessage() early-returns on guards (isProcessing/topicsGenerating),
        // the flag is cleared so the next regular send isn't hijacked.
        void this.sendMessage().finally(() => {
            this._pillClickPending = null;
        });
    }

    /**
     * [PR-22 / Q32] Build system message for IN-PAGE TOPIC SEARCH.
     *
     * Вызывается из buildSystemMessageForSend когда _pillClickPending flag
     * установлен (handleTopicClick). Загружает cursor.currentPage через
     * loadSinglePage (cache-aware) и строит sysMsg с этой страницей как context.
     *
     * Это НЕ делает fresh search (PR-13) и НЕ делает secondary word search
     * (PR-23) — используется уже загруженная страница (cache hit если pill
     * click pre-load уже закешировал, или fresh load если cache miss).
     *
     * @param topic  Тема pill'а (query пользователя).
     * @returns      sysMsg (role=system) или null если cursor потерян / страница
     *               не загрузилась.
     */
    private async buildInPageTopicSearchSystemMessage(topic: string, signal?: AbortSignal): Promise<AIChatMessage | null> {
        if (!this.libraryCursor) return null;
        const cursor = this.libraryCursor;
        const lr = this.plugin.libraryRetriever;
        if (!lr) return null;

        const page = cursor.currentPage;
        const pageText = await lr.loadSinglePage(cursor, page);
        checkSearchSignal(signal);
        if (!pageText) {
            new Notice(`Не удалось загрузить стр. ${page}`);
            return null;
        }

        const maxChars = this.pageMaxChars;
        const clipped = pageText.length > maxChars
            ? pageText.slice(0, maxChars) + '\n\n…[обрезано]'
            : pageText;

        // Build a fake bundle for updateLastLibraryContext (enrich cache).
        const bundle = {
            note: null,
            hits: [{
                noteName: cursor.bookName,
                filePath: cursor.outlinePath,
                heading: cursor.heading,
                text: clipped,
                source: 'pdf' as const,
                pdfName: cursor.pdfLinktext,
                pdfPage: page,
                rawCite: cursor.rawCite,
            }],
            source: 'library' as const,
            cursor: cursor,
            alternatives: [],
        };
        this.updateLastLibraryContext(bundle, `Тема: ${topic} (стр. ${page})`);

        // Update lastRoutedSources so citation fix + footer derivation work.
        this.lastRoutedSources = [{
            path: cursor.outlinePath,
            page: page,
            raw: cursor.rawCite,
            label: cursor.heading,
        }];
        this.librarySession = { ...this.librarySession, sources: [...this.lastRoutedSources] };

        const text = `[стр. ${page}]\n${clipped}`;
        const sourceName = `Литература (${topic}, стр. ${page}): ${cursor.bookName}`;
        const opts = this.makeGroundingOpts(text, sourceName, this.lastRoutedSources);
        return this.assembleTagRoutedSystemMessage(opts, true);
    }

    // =========================================================================
    //  [ENRICH] ENRICH FROM LIBRARY — unified enrich flow (properties + tags)
    //  Один LLM-вызов: properties (arrays) + tags (existing + new-branch).
    //  Контекст: накопленный library-контекст беседы.
    //  Пресет: авто-выбор по тегам заметки или ручной через ПКМ-меню.
    // =========================================================================

    /**
     * [ENRICH] Унифицированный обогатитель: properties + tags за один LLM-вызов.
     *
     * ЛКМ на кнопке "Обогатить" → авто-выбор пресета по тегам заметки.
     * ПКМ → контекстное меню с ручным выбором пресета (см. showEnrichPresetMenu).
     *
     * Контекст: накопленный library-контекст беседы (msg.libraryContext.libraryText).
     * Fallback: если контекста нет — используем noteContent с предупреждением.
     *
     * Regenerate: кнопка "🔄 Другой вариант" в EnrichReviewModal.
     *   ЛКМ — regenerate в mode='full'.
     *   ПКМ — dropdown: Всё / Только теги / Только свойства.
     *
     * Skip-review: если settings.enrichSkipReviewIfAllGreen=true и proposal
     * полностью "зелёный" (все теги existing/new-leaf, все properties canonical) —
     * модал пропускается, применяется автоматически.
     */
    private async handleEnrichFromContext(msgId: string, manualPresetId?: string): Promise<void> {
        // [REFACTOR] Delegated to EnrichFlow. Bugfix B7: abort-controller
        // now stored in activeRequestController — Stop button works for enrich.
        await this.enrichFlow?.run(msgId, manualPresetId);
    }

    /**
     * [P2.0-3] Тело handleEnrichFromContext, вынесенное в отдельный метод,
     * чтобы обернуть в try/finally с isProcessing и AbortController.
     *
     * signal передаётся в processUserRequest через options.signal (если AgentManager
     * его поддерживает — см. AiEngine.GenerationOptions.signal). Если AgentManager
     * НЕ прокидывает signal в AiEngine, abort всё равно прервёт ожидание на уровне
     * ChatView через finally + последующий discard результата.
     */
    // [REFACTOR] runHandleEnrichFromContext moved to EnrichFlow.runEnrich().

    /**
     * [ENRICH] Контекстное меню выбора пресета (ПКМ на кнопке Обогатить).
     */
    showEnrichPresetMenu(msgId: string, e: MouseEvent): void {
        const menu = new Menu();

        const config = this.plugin.settings.enrichPresetConfig;
        if (!config) {
            new Notice('EnrichPresetConfig не сконфигурирован');
            return;
        }

        const presets = getActivePresets(config);
        const noteFile = this.lastActiveFile;
        const noteTags = noteFile ? this.getCurrentNoteTags(noteFile) : [];
        const autoSelected = selectEnrichPreset(noteTags, config);

        // Заголовок меню — как обычный пункт без onClick (disabled через setDisabled если есть, иначе просто без onClick)
        menu.addItem((item: any) => {
            item.setTitle('Выберите пресет обогащения');
            item.setIcon('info');
            // [FIX] setEnabled не существует на MenuItem — используем setDisabled
            try { item.setDisabled?.(true); } catch {}
        });
        menu.addSeparator();

        // Каждый пресет — пункт с галочкой на auto-selected
        for (const preset of presets) {
            menu.addItem((item: any) => {
                const checked = preset.id === autoSelected.id;
                item.setTitle(preset.displayName);
                try { item.setChecked(checked); } catch {}
                item.setIcon(checked ? 'check-circle' : 'circle');
                if (preset.description) {
                    try { (item as any).setTooltip?.(preset.description); } catch {}
                }
                item.onClick(() => {
                    this.handleEnrichFromContext(msgId, preset.id);
                });
            });
        }

        menu.addSeparator();
        menu.addItem((item: any) => {
            item.setTitle('⚙ Открыть настройки пресетов…');
            item.setIcon('settings');
            item.onClick(() => {
                (this.app as any).setting.open();
                try { (this.app as any).setting.openTabById('note-ai-assistant'); } catch {}
            });
        });

        // [FIX] showAtMouseEvent должен быть после всех addItem — иначе краш на setEnabled
        // прерывал выполнение до этого момента.
        menu.showAtMouseEvent(e);
    }

    /**
     * [ENRICH] Получить теги текущей заметки (frontmatter + inline).
     */
    private getCurrentNoteTags(file: TFile): string[] {
        const cache = this.app.metadataCache.getFileCache(file);
        if (!cache) return [];
        const all: string[] = [];
        if (cache.frontmatter?.tags) {
            const raw = cache.frontmatter.tags;
            if (Array.isArray(raw)) all.push(...raw.map(String));
            else if (typeof raw === 'string') all.push(raw);
        }
        for (const t of (cache.tags || [])) all.push(t.tag.replace(/^#/, ''));
        return all;
    }

    /**
     * [ENRICH] Собрать все library-фрагменты, показанные в этой беседе, в один текст.
     *
     * Источник: msg.libraryContext.libraryText (заполняется при library delivery).
     *
     * [FIX] Если libraryText пуст (continuation/summary/switch-book paths не
     * обновляют _lastLibraryText) — fallback на текущую librarySession:
     * если у msg есть cursor и он совпадает с текущим librarySession.cursor —
     * используем librarySession (там footer + sources, можно построить текст).
     *
     * Также fallback: если НЕТ ни одного msg с libraryText, но ЕСТЬ текущий
     * librarySession.cursor — используем его (это покрывает случай, когда
     * пользователь сделал library-запрос, потом continuum, и нажал enrich
     * на последнем сообщении без libraryText).
     */
    private collectConversationLibraryContext(): {
        text: string;
        sourceRefs: SourceRef[];
        labels: string[];
    } {
        const parts: { label: string; text: string; refs: SourceRef[] }[] = [];

        for (const msg of this.messages) {
            if (msg.role !== 'assistant') continue;
            const ctx = (msg as any).libraryContext;
            if (!ctx) continue;

            if (typeof ctx.libraryText === 'string' && ctx.libraryText.trim()) {
                parts.push({
                    label: ctx.label || `Library (${msg.id.slice(0, 4)})`,
                    text: ctx.libraryText,
                    refs: ctx.sourceRefs || [],
                });
            }
        }

        // [FIX] Fallback: если ни одного msg с libraryText не нашлось,
        // но есть текущий librarySession с cursor — построить текст из
        // текущего librarySession.sources (там raw-цитаты) + libraryText
        // из _lastLibraryText (если есть).
        if (parts.length === 0 && this.librarySession?.cursor) {
            const lr = this.plugin.libraryRetriever;
            const lastText = (this as any)._lastLibraryText || '';
            if (lastText.trim()) {
                parts.push({
                    label: (this as any)._lastLibraryLabel
                        || `${this.librarySession.cursor.bookName} · ${this.librarySession.cursor.heading}`,
                    text: lastText,
                    refs: this.librarySession.sources || [],
                });
            } else if (lr && this.librarySession.sources.length > 0) {
                // Построить текст из sources (raw wikilinks)
                const srcText = this.librarySession.sources
                    .map(s => s.raw || `[[${s.path}${s.page ? `#page=${s.page}` : ''}]]`)
                    .join('\n\n');
                parts.push({
                    label: `${this.librarySession.cursor.bookName} · ${this.librarySession.cursor.heading}`,
                    text: srcText,
                    refs: this.librarySession.sources,
                });
            }
        }

        return {
            text: parts.length > 0
                ? parts.map(p => `=== ${p.label} ===\n${p.text}`).join('\n\n')
                : '',
            sourceRefs: parts.flatMap(p => p.refs),
            labels: parts.map(p => p.label),
        };
    }

    /**
     * [ENRICH] Обновить кеш libraryText из свежего bundle.
     *
     * Вызывается из ВСЕХ handler'ов, где есть свежий bundle:
     *   - stepLibrary (continuation)
     *   - handleLibraryWholeChapter (summary)
     *   - handleLibrarySwitchToShelfIndex (switch book)
     *   - handleLibraryWithinCursor (subject query)
     *   - handleLibraryCompareSelected (multi-select)
     *   - resolveLibraryVariable ({{library}} placeholder)
     *   - buildSystemMessage (основной chat path — уже обновляется)
     *
     * Без этого — enrich получает только контекст из первого сообщения
     * (которое шло через ContextAssembler), а continuation/summary пути
     * дают пустой libraryText.
     */
    private updateLastLibraryContext(bundle: any, label?: string): void {
        if (!bundle || bundle.source === 'none') return;
        const lr = this.plugin.libraryRetriever;
        if (!lr) return;
        try {
            const text = lr.asGroundingText(bundle, this.contextMaxChars);
            if (text && text.trim()) {
                (this as any)._lastLibraryText = text;
                (this as any)._lastLibraryLabel = label
                    || `${bundle.note?.basename ?? bundle.cursor?.bookName ?? 'Library'} · ${bundle.cursor?.heading ?? ''}`;
            }
        } catch (e) {
            // non-fatal
        }
    }

    /**
     * [ENRICH] Парсер ответа LLM с структурной пере-классификацией тегов.
     *
     * LLM может ошибаться в поле "classification" — мы переопределяем её
     * через OntologyService (проверка по tagIndex/axes).
     *
     * Также нормализуем property keys через aliases (consolidated properties).
     *
     * [FIX] Robust JSON extraction:
     *   1. ```json ... ``` code block (preferred)
     *   2. ``` ... ``` (any code block)
     *   3. Balanced brace matching (largest valid {...} block)
     *   4. Greedy regex fallback
     *   5. Loose parse (single quotes, trailing commas, unquoted keys)
     *   6. Field-by-field extraction as last resort
     */
    // [REFACTOR] parseEnrichProposal moved to ./ChatViewEnrich.

    /**
     * [ENRICH] Извлечь сбалансированный JSON-объект из текста.
     * Находит первый `{` и matching `}` с учётом вложенности и строк.
     */
    // [REFACTOR] extractBalancedJson moved to ./ChatViewCitations.

    /**
     * [ENRICH] Последнее средство: извлечь fields по-одному через regex.
     * Возвращает { properties: [...], tags: [...], summary: "..." } или null.
     */
    // [REFACTOR] extractFieldsManually moved to ./ChatViewCitations.

    /**
     * [v9-topics] Перерендерить конкретное сообщение (после изменения msg-полей).
     * Находим DOM-элемент по data-id, создаём replacement, удаляем старый —
     * сохраняем позицию в списке. Делегирует рендер содержимого в renderMessageRowInto.
     */
    private rerenderMessageRow(msgId: string): void {
        // [REFACTOR] Delegated to MessageRenderer.
        this.messageRenderer?.rerenderMessageRow(msgId);
        this.renderBookSearchAllAction(msgId);
    }

    private renderBookSearchAllAction(msgId: string): void {
        const query = this.messages.find(m => m.id === msgId)?.bookSearchQuery;
        if (!query) return;
        const row = this.messagesContainer?.querySelector(`[data-id="${msgId}"]`) as any;
        if (!row || row.querySelector('.ai-lib-search-all-books')) return;
        const button = row.createEl('button', { cls: 'ai-lib-search-all-books', text: 'Искать во всей библиотеке',
            attr: { type: 'button', title: 'Повторить этот запрос без ограничения книгой' } });
        button.onclick = () => {
            if (this.guardBusy('поиск во всей библиотеке') || this.guardDraft()) return;
            this.inputTextArea.value = /^тема:\s/iu.test(query) ? query : `тема: ${query}`;
            this.inputTextArea.focus();
            if (!this.librarianOn) {
                new Notice('Включите библиотекаря и отправьте запрос.', 6000);
                return;
            }
            void this.sendMessage();
        };
    }

    /**
     * [v9-topics] Рендерит содержимое сообщения в указанный div.
     *
     * Используется:
     *   - из renderMessageRow (создаёт msgDiv в messagesContainer, делегирует сюда)
     *   - из rerenderMessageRow (создаёт newDiv, заменяет старый, делегирует сюда)
     *
     * Единая точка рендеринга содержимого сообщения — устраняет дублирование
     * между initial render и re-render (раньше логика была в двух местах).
     */
    private renderMessageRowInto(msg: UIMessage, container: HTMLElement): void {
        // [REFACTOR] Delegated to MessageRenderer.
        this.messageRenderer?.renderMessageRowInto(msg, container);
    }

    /**
     * Сборка system message для summary-режима (вся глава / сравнение / переключение).
     *
     * [overhaul-3] Добавлена явная инструкция о структуре контекста:
     *   - Каждая страница помечена [стр. N] — это номер в PDF.
     *   - Цитируй как [[pdfLinktext#page=N|стр. N]].
     *   - Не объединяй информацию с разных страниц — указывай источник каждого тезиса.
     *   - Фокусируйся на теме главы, не на соседних разделах.
     *
     * [overhaul-3] cursor параметр позволяет передать курсор из сообщения
     * (msg.libraryContext.cursor), а не из глобального state.
     */
    private buildLibrarySummarySystemMessage(
        contextText: string,
        userText: string,
        sourceName?: string,
        cursor?: LibraryCursor,
    ): AIChatMessage | null {
        // [REFACTOR] Delegated to LibraryNavigator.
        // [PHASE 5-А / Д2] Метод публичный — as any-доступ (пережиток private
        // эры, компилируемый только transpile-only) заменён прямым вызовом.
        return this.libraryNavigator?.buildLibrarySummarySystemMessage(contextText, userText, sourceName, cursor)
            ?? null;
    }

    // =========================================================================
    //  [CLEAN] LIBRARY CONTINUATION DETECTION
    //  Все 5 детекторов заменены на resolveIntent() из LibraryCore.ts.
    //  Оставлены только thin wrappers для совместимости с существующим кодом.
    // =========================================================================

    /**
     * [B5 FIX] Build IntentContext with classifierCtx for medical-term priority.
     * Safe-fail: if libraryRetriever not available, returns context without classifierCtx
     * (findSubjectWord falls back to old logic).
     *
     * [v1.1 / TODO-FIX] Заменён (lr as any).aliasState каст на публичный
     * lr.getAliasState() метод. Раньше поле было private, и unsafe cast был
     * единственным способом достучаться. Теперь — proper public accessor.
     */
    private makeIntentCtx(): IntentContext {
        const ctx: IntentContext = {
            hasLibraryCursor: !!this.libraryCursor,
            cursorStickiness: this.cursorStickiness,
        };
        try {
            const lr = this.plugin.libraryRetriever;
            if (lr) {
                // [v1.1] Use public accessor — no more (lr as any) cast.
                // getAliasState() returns null if state not yet initialized.
                const aliasState = lr.getAliasState?.();
                const cache = lr.getClassifierCache();
                if (aliasState && cache) {
                    ctx.classifierCtx = { aliasState, cache };
                }
            }
        } catch {
            // safe-fail: no classifier context, fallback to old findSubjectWord logic
        }
        return ctx;
    }

    /** [CLEAN] Thin wrapper к resolveIntent — для существующего кода. */
    private detectLibraryContinuation(text: string): boolean {
        if (!this.libraryCursor) return false;
        return resolveIntent(text, {
            hasLibraryCursor: true,
            classifierCtx: this.makeIntentCtx().classifierCtx,
        }).kind === 'continuation';
    }

    // [a2] detectNextBookIntent удалён — авто-смена книги убрана (книга меняется
    // через полку/dropdown). Теперь «другая книга» → switch-book-hint в sendMessage
    // (через resolveIntent), без отдельного детектора.

    private detectNewSearchQuery(text: string): boolean {
        if (!this.libraryCursor) return false;
        const intent = resolveIntent(text, {
            hasLibraryCursor: true,
            classifierCtx: this.makeIntentCtx().classifierCtx,
        });
        return shouldResetCursor(intent);
    }

    private detectSubjectQuery(text: string): boolean {
        const intent = resolveIntent(text, this.makeIntentCtx());
        return shouldUseDeepMode(intent);
    }

    /**
     * [FIX CV-2] detectLibraryIntent — теперь thin wrapper к resolveIntent.
     *
     * Прежний код содержал inline regex, который РАСХОДИЛСЯ с LIBRARY_INTENT_RE
     * в LibraryCore.ts: ChatView добавлял `look\s+.*\bin\s+the\s+(library|vault)`,
     * которого нет в LibraryCore. Две реализации одного детектора с разным
     * поведением — это источник будущих багов.
     *
     * Теперь: вызываем resolveIntent(text) и проверяем, что kind === 'new-search'
     * с reason 'library-intent'. Это соответствует LIBRARY_INTENT_RE в LibraryCore.
     *
     * detectLibraryIntent используется в buildSystemMessage для определения
     * forceGlobal (поиск по всей библиотеке, а не только по активному файлу).
     */
    private detectLibraryIntent(text: string): boolean {
        const t = (text || '').trim();
        if (!t) return false;
        const intent = resolveIntent(t, this.makeIntentCtx());
        return intent.kind === 'new-search' && intent.reason === 'library-intent';
    }

    /**
     * [PR-21 / Q10] Detect if query is a secondary word search.
     * Secondary words = subsubject terms (дозировка, терапия, прогноз, морфология, etc.)
     * Эти слова не Class-1, но релевантны в контексте текущей главы.
     *
     * Эвристика: query length < 30 chars и содержит одно из secondary words.
     * Если query длиннее — это скорее всего полноценный subject-query, не secondary.
     */
    private isSecondaryWordQuery(text: string): boolean {
        const t = (text || '').toLowerCase().trim();
        if (!t || !this.libraryCursor) return false;
        if (t.length > 30) return false;
        const secondaryWords = [
            'дозировка', 'доза', 'доз', 'терапия', 'лечение', 'прогноз',
            'морфология', 'диагностика', 'симптомы', 'клинические', 'признаки',
            'патогенез', 'этиология', 'эпидемиология', 'профилактика',
            'противопоказания', 'побочные', 'осложнения', 'дифференциальная',
            'хирургия', 'хирургическое', 'консервативное', 'патология',
        ];
        return secondaryWords.some(w => t.includes(w));
    }

    /**
     * [PR-23 / Q10, Q17] Build system message for in-chapter word search.
     *
     * Использует searchWithinChapter (PR-23) — concepts + aliases +
     * stemming + bilingual expansion. [Э1.3 / D-3] линейный предшественник
     * (plain includes(), без aliases/стемминга) удалён из ретривера
     * вместе с его миграционной typeof-веткой ниже.
     *
     * Алгоритм:
     *   1. Вызывает lr.searchWithinChapter(cursor, rawQuestion) — возвращает
     *      { found: true, page, pageText } | { found: false }.
     *   2. Если found:
     *      - Обновляет cursor.currentPage (если page изменился) + footer sync.
     *      - Добавляет rawQuestion в cursor.secondaryWords (для PR-24 prompt).
     *      - Строит sysMsg с найденной страницей как context.
     *   3. Если НЕ found:
     *      - Notice "Не найдено в этой главе. Выберите другую книгу на полке." (Q10).
     *      - НЕ whole chapter (user wants specific aspect, not full chapter).
     *      - Возвращает empty-tail sysMsg с инструкцией LLM предложить полку.
     */
    private async buildInChapterWordSearchSystemMessage(rawQuestion: string, signal?: AbortSignal): Promise<AIChatMessage | null> {
        if (!this.libraryCursor) return null;
        const cursor = this.libraryCursor;
        const lr = this.plugin.libraryRetriever;
        if (!lr) return null;

        // [PR-23] Используем searchWithinChapter (concepts + aliases + stemming).
        // [Э1.3 / D-3] Миграционная defensive-ветка «typeof searchWithinChapter ===
        // 'function' → иначе legacy-линейный поиск» удалена: метод определён в том
        // же классе ретривера, проверка была всегда true (остаток перехода PR-23).
        const searchResult: { found: boolean; page?: number; pageText?: string; allMatchingPages?: number[] } =
            await lr.searchWithinChapter(cursor, rawQuestion);
        checkSearchSignal(signal);

        if (searchResult.found && searchResult.page !== undefined) {
            const foundPage = searchResult.page;
            // [Phase 12 / v26] If searchWithinChapter returned allMatchingPages,
            // load ALL of them (not just best) — "дозировка" may appear on
            // pages 1, 3, 5. Concatenate pageTexts with page markers so LLM
            // sees all relevant context.
            const allPages = searchResult.allMatchingPages ?? [foundPage];
            // Update cursor.currentPage + secondaryWords + footer (если страница изменилась).
            if (foundPage !== cursor.currentPage) {
                DebugLogger.chat?.info?.('[in-chapter word search] found page', {
                    term: rawQuestion, foundPage, prevPage: cursor.currentPage,
                    allMatchingPages: allPages,
                });
                this.libraryCursor = {
                    ...cursor,
                    currentPage: foundPage,
                    secondaryWords: [...new Set([rawQuestion, ...(cursor.secondaryWords ?? [])])].slice(0, 5),
                };
                // Footer sync (Q17)
                this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
                this.rerenderLastLibraryFooter();
            } else {
                // Same page — просто добавляем в secondaryWords.
                DebugLogger.chat?.info?.('[in-chapter word search] found on current page', {
                    term: rawQuestion, page: foundPage,
                    allMatchingPages: allPages,
                });
                this.libraryCursor = {
                    ...cursor,
                    secondaryWords: [...new Set([rawQuestion, ...(cursor.secondaryWords ?? [])])].slice(0, 5),
                };
                this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
                this.rerenderLastLibraryFooter();
            }

            // [Phase 12 / v26] If multiple matching pages — load ALL of them
            // (not just best). This prevents "дозировка" on pages 1,3,5 from
            // being truncated to just page 1.
            if (searchResult.pageText && allPages.length === 1) {
                // Single page — use pageText directly (existing fast path).
                const maxChars = this.pageMaxChars;
                const clipped = searchResult.pageText.length > maxChars
                    ? searchResult.pageText.slice(0, maxChars) + '\n\n…[обрезано]'
                    : searchResult.pageText;
                const text = `[стр. ${foundPage}]\n${clipped}`;
                const sourceName = `Литература (${rawQuestion}, стр. ${foundPage}): ${cursor.bookName}`;
                const opts = this.makeGroundingOpts(text, sourceName, this.librarySession.sources);
                return this.assembleTagRoutedSystemMessage(opts, true);
            }
            // [Phase 12 / v26] Multiple pages — load all and concatenate.
            if (allPages.length > 1) {
                try {
                    if (typeof lr.loadMultiplePages === 'function') {
                        const pageTextMap = await lr.loadMultiplePages(cursor, allPages);
                        checkSearchSignal(signal);
                        if (pageTextMap.size > 0) {
                            const maxChars = this.pageMaxChars;
                            const perPageMax = Math.max(2000, Math.floor(maxChars / allPages.length));
                            const parts: string[] = [];
                            for (const p of allPages) {
                                const txt = pageTextMap.get(p);
                                if (!txt || !txt.trim()) continue;
                                const clipped = txt.length > perPageMax
                                    ? txt.slice(0, perPageMax) + '\n…[обрезано]'
                                    : txt;
                                parts.push(`--- стр. ${p} ---\n${clipped}`);
                            }
                            if (parts.length > 0) {
                                const text = parts.join('\n\n');
                                const pagesStr = allPages.join(', ');
                                const sourceName = `Литература (${rawQuestion}, стр. ${pagesStr}): ${cursor.bookName}`;
                                const opts = this.makeGroundingOpts(text, sourceName, this.librarySession.sources);
                                DebugLogger.chat?.info?.('[in-chapter word search] loaded multiple pages', {
                                    term: rawQuestion,
                                    pages: allPages,
                                    totalChars: text.length,
                                });
                                return this.assembleTagRoutedSystemMessage(opts, true);
                            }
                        }
                    }
                } catch (e) {
                    if (isSearchCancelled(e) || signal?.aborted) throw e;
                    DebugLogger.chat?.warn?.('[in-chapter word search] multi-page load failed, falling back to single', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
                // Fallback to single page if multi-page load failed.
                if (searchResult.pageText) {
                    const maxChars = this.pageMaxChars;
                    const clipped = searchResult.pageText.length > maxChars
                        ? searchResult.pageText.slice(0, maxChars) + '\n\n…[обрезано]'
                        : searchResult.pageText;
                    const text = `[стр. ${foundPage}]\n${clipped}`;
                    const sourceName = `Литература (${rawQuestion}, стр. ${foundPage}): ${cursor.bookName}`;
                    const opts = this.makeGroundingOpts(text, sourceName, this.librarySession.sources);
                    return this.assembleTagRoutedSystemMessage(opts, true);
                }
            }
            // Fallback: page text не возвращён — используем continuation path
            // (gatherWithinCursor / buildLibraryContinuationSystemMessage).
            return this.buildLibraryContinuationSystemMessage(rawQuestion, false);
        }

        // Not found → Notice + suggest shelf (Q10).
        // НЕ whole chapter — user wants specific aspect, not full chapter.
        new Notice('Не найдено в этой главе. Выберите другую книгу на полке (📚).', 5000);
        DebugLogger.chat?.info?.('[in-chapter word search] NOT found, suggesting shelf', {
            term: rawQuestion,
            cursorBookName: cursor.bookName,
            pagesSearched: cursor.availablePages.length,
        });

        // Build empty-tail sysMsg с инструкцией LLM предложить полку.
        const o = this.makeGroundingOpts(
            `[В текущей главе «${cursor.heading}» книги «${cursor.bookName}» не найдено информации по запросу «${rawQuestion}». Сообщи пользователю, что термин не найден в этой главе, и предложи выбрать другую книгу на полке (📚) или нажать 📋 «Новая тема» для свежего поиска.]`,
            `Литература (в «${cursor.bookName}»): не найдено`,
        );
        return { role: 'system', content: buildStableHead(o, this.promptTemplates) + '\n\n' + buildEmptyTail(o, this.promptTemplates) };
    }

    /**
     * [PR-23 / Q12] Force fresh search — clears cursor + mainConcept.
     * Bound to "fresh search" button in footer.
     */
    private async forceFreshSearch(): Promise<void> {
        if (this.isProcessing) {
            new Notice('Дождитесь завершения текущей операции');
            return;
        }
        this.cancelChatSearch(false);
        // [PR-23] Clear all cursor state — mainConcept, additionalConcepts, secondaryWords
        this.libraryCursor = null;
        this.lastLibraryFooter = null;
        this.librarySession = resetSession();
        this.lastRoutedSources = [];
        // [CHAT-P0-2 FIX] Clear chapterMapReady subscription — prevents stale
        // callback from updating footer with old cursor's chapterMap.
        if (this.chapterMapReadyUnsubscribe) {
            this.chapterMapReadyUnsubscribe();
            this.chapterMapReadyUnsubscribe = null;
        }
        // [HOTFIX-11] Clear expansion-ready subscription (same lifecycle point).
        if (this.expansionReadyUnsubscribe) {
            this.expansionReadyUnsubscribe();
            this.expansionReadyUnsubscribe = null;
        }
        new Notice('Контекст сброшен. Следующий запрос — свежий поиск по библиотеке.', 3000);
        // Focus input for user to type new query
        this.inputTextArea?.focus();
    }

    /**
     * [a1] Собрать системный промпт для продолжения библиотеки.
     *
     * Boundary-aware: при достижении границы книги НЕ сбрасывает сессию,
     * а отдаёт LLM короткую инструкцию сообщить пользователю о конце и
     * предложить выбрать другую книгу на полке. Курсор/footer остаются живы.
     *
     * isNextBook параметр оставлен для back-compat, но авто-смена книги убрана
     * (книга меняется только через полку/dropdown) — значение игнорируется.
     */
    private async buildLibraryContinuationSystemMessage(
        userText: string,
        _isNextBook: boolean,
    ): Promise<AIChatMessage | null> {
        // [PHASE 5-А / Д2] ЕДИНАЯ реализация перенесена в LibraryNavigator
        // .buildContinuationSystemMessage (владелец навигации). Эта обёртка —
        // делегат; семантика границ/пустого результата идентична прежней
        // локальной копии (parity проверен на сценариях smoke-теста).
        return this.libraryNavigator?.buildContinuationSystemMessage(userText, 1) ?? null;
    }

    // =========================================================================
    //  [HYBRID-CONTEXT] Sticky-mode hybrid context (page + history)
    // =========================================================================

    /**
     * [HYBRID-CONTEXT] Build system message for follow-up questions in sticky mode.
     *
     * Алгоритм:
     *   1. Пытаемся найти релевантную страницу по словам follow-up
     *      (через gatherWithinCursorMultiPage).
     *   2. Если найдена — используем как основной контекст.
     *   3. Если не найдена — оставляем пустой контекст, бот использует историю.
     *   4. В ЛЮБОМ случае добавляем в volatile tail инструкцию:
     *      «можешь использовать ранее загруженный материал из истории
     *       с пометкой „по ранее загруженному материалу"».
     *
     * Не перезагружает всю главу — экономия токенов.
     * История используется как rich fallback, а не как единственный источник.
     *
     * Вызывается ТОЛЬКО в sticky режиме (в mobile — buildLibraryContinuationSystemMessage).
     */
    private async buildHybridContextSystemMessage(rawQuestion: string, signal?: AbortSignal): Promise<AIChatMessage | null> {
        if (!this.libraryCursor) return null;
        const cursor = this.libraryCursor;
        const lr = this.plugin.libraryRetriever;
        if (!lr) return null;

        // 1. Пытаемся найти релевантную страницу по словам follow-up
        let contextText = '';
        let sources: SourceRef[] = [];
        let loadedPage: number | null = null;

        if (typeof lr.gatherWithinCursorMultiPage === 'function') {
            try {
                const multiBundle = await lr.gatherWithinCursorMultiPage(
                    cursor, rawQuestion,
                    { pageMaxChars: this.pageMaxChars },
                );
                checkSearchSignal(signal);
                if (multiBundle.source === 'library' && multiBundle.hits.length > 0) {
                    const hit = multiBundle.hits[0];
                    contextText = hit.text;
                    loadedPage = hit.pdfPage ?? cursor.currentPage;
                    sources = [{ path: cursor.outlinePath, page: loadedPage, raw: cursor.rawCite }];
                    // Обновляем viewedPages
                    if (multiBundle.cursor) {
                        const oldViewed = cursor.viewedPages ?? [];
                        const newPages = multiBundle.cursor.viewedPages ?? [loadedPage];
                        const merged = [...new Set([...oldViewed, ...newPages])].sort((a, b) => a - b).slice(-10);
                        this.libraryCursor = {
                            ...multiBundle.cursor,
                            viewedPages: merged,
                            chapterLoadedInHistory: cursor.chapterLoadedInHistory,
                        };
                    }
                    DebugLogger.chat?.info?.('[HYBRID-CONTEXT] relevant page found', {
                        loadedPage,
                        textChars: contextText.length,
                    });
                } else {
                    DebugLogger.chat?.info?.('[HYBRID-CONTEXT] no relevant page, falling back to history', {
                        query: rawQuestion.slice(0, 60),
                    });
                }
            } catch (e) {
                if (isSearchCancelled(e) || signal?.aborted) throw e;
                DebugLogger.chat?.debug?.('[HYBRID-CONTEXT] multi-page search failed', { error: String(e) });
            }
        }

        // 2. Если не нашли — fallback: loadedPage = currentPage (для source name)
        if (!contextText && cursor.viewedPages?.length) {
            loadedPage = cursor.currentPage;
        }

        return this.buildHistoryAwareSystemMessage(rawQuestion, contextText, sources, loadedPage);
    }

    /**
     * [HYBRID-CONTEXT] Build system message with context + history permission.
     *
     * Контекст (если есть) + инструкция использовать историю как fallback.
     * История используется ТОЛЬКО если isHistoryEnabled = true.
     *
     * Если contextText пустой — бот отвечает только из истории (с пометкой).
     * Если contextText есть — бот отвечает в первую очередь по нему, но
     * может дополнять из истории.
     */
    private buildHistoryAwareSystemMessage(
        rawQuestion: string,
        contextText: string,
        sources: SourceRef[],
        loadedPage: number | null,
    ): AIChatMessage {
        const cursor = this.libraryCursor!;
        const historyEnabled = this.isHistoryEnabled;

        // История доступна?
        let historyInstruction = '';
        if (historyEnabled && (cursor.chapterLoadedInHistory || (cursor.viewedPages?.length ?? 0) > 0)) {
            const pagesList = cursor.viewedPages?.length
                ? `стр. ${cursor.viewedPages.join(', ')}`
                : `стр. ${cursor.chapterFrom}–${cursor.chapterTo}`;

            historyInstruction =
                '\n\n[ИНСТРУКЦИЯ ПО ИСТОРИИ:\n' +
                `• Ранее просмотренные страницы: ${pagesList}.\n` +
                '• Если нужная информация есть в ранее загруженном материале (история диалога) — используй её.\n' +
                '• При цитировании из истории добавляй пометку «по ранее загруженному материалу» ' +
                `с указанием страницы: [[${cursor.pdfLinktext}#page=N|стр. N]] «...».\n` +
                '• Это предпочтительнее, чем отказываться от ответа.\n' +
                '• Если информации нет ни в текущем отрывке, ни в истории — скажи об этом и предложи нажать «Новая тема» или «Сгенерировать темы».]';
        }

        const fullContext = contextText
            ? `=== КОНТЕКСТ (Литература: ${cursor.bookName}) ===\n${contextText}${historyInstruction}`
            : `[Ранее просмотрены страницы: ${cursor.viewedPages?.join(', ') ?? 'нет данных'}.${historyInstruction}]`;

        const sourceName = loadedPage
            ? `Литература: ${cursor.bookName} (стр. ${loadedPage})`
            : `Литература (история): ${cursor.bookName}`;

        const opts: GroundingOptions = {
            persona: this.persona,
            mode: this.groundingModeEffective,
            contextText: fullContext,
            sourceName,
            sources,
            // [B1] Ручной литерал (не через makeGroundingOpts — курсорная логика
            // выше специфична), но профиль доставляем и здесь: AC B1 — все точки
            // сборки промпта получают profile. Путь библиотекарский, фактически
            // profile всегда 'librarian', но mid-session переключение флага
            // должно корректно отражаться и тут.
            profile: this.librarianOn ? 'librarian' : 'plain',
        };

        const head = buildStableHead(opts, this.promptTemplates);
        const hasContext = !!contextText.trim();
        const tail = hasContext
            ? buildVolatileTail(opts, this.promptTemplates)
            : buildEmptyTail(opts, this.promptTemplates);

        return { role: 'system', content: head + '\n\n' + tail };
    }

    /**
     * [HYBRID-CONTEXT] Добавляет инструкцию истории в уже собранный sysMsg.
     * Используется когда sysMsg уже содержит контекст страницы (из
     * buildInChapterWordSearchSystemMessage или gatherWithinCursorMultiPage),
     * но мы хотим разрешить боту использовать историю как fallback.
     *
     * Применяется в sticky режиме к результатам:
     *   - buildInChapterWordSearchSystemMessage (in-chapter-word-search)
     *   - assembleTagRoutedSystemMessage (Spec C2 multi-page within cursor)
     */
    private augmentWithHistoryPermission(sysMsg: AIChatMessage): AIChatMessage {
        if (!this.libraryCursor) return sysMsg;
        if (!this.isHistoryEnabled) return sysMsg;

        const cursor = this.libraryCursor;
        const pagesList = cursor.viewedPages?.length
            ? `стр. ${cursor.viewedPages.join(', ')}`
            : `стр. ${cursor.chapterFrom}–${cursor.chapterTo}`;

        const historyInstruction =
            '\n\n[ИНСТРУКЦИЯ ПО ИСТОРИИ:\n' +
            `• Ранее просмотренные страницы: ${pagesList}.\n` +
            '• Если нужной информации нет в текущем отрывке, но есть в ранее загруженном материале — используй её.\n' +
            '• При цитировании из истории добавляй пометку «по ранее загруженному материалу» ' +
            `с указанием страницы: [[${cursor.pdfLinktext}#page=N|стр. N]] «...».\n` +
            '• Это предпочтительнее, чем отказываться от ответа.]';

        return {
            ...sysMsg,
            content: sysMsg.content + historyInstruction,
        };
    }

    // =========================================================================
    //  [v5 PROTOTYPE] SLASH COMMAND — явный выбор темы
    // =========================================================================

    private slashDropdown: HTMLElement | null = null;

    /**
     * [v5 PROTOTYPE] Обработка /-команды: при вводе "/" в начале строки —
     * показать dropdown с темами (basename index) для явного выбора.
     *
     * После выбора темы (non-destructive replacement, [Phase 6 / v24]):
     *   - в input вставляется ИМЯ выбранной заметки — БЕЗ префикса "тема:"
     *     (курсор ставится сразу после имени). [ВОЛНА 13 / TOPIC-FULLFIX]
     *     документация выровнена с фактом: префикс "тема:" /-командой НЕ
     *     производится, его продьюсеры — handleTopicClickSearch и
     *     handleSearchOfferClick, оба кладут топик целиком (см. F-1 у
     *     themeMatch).
     *
     * Это решает баг "гистопатология → ГИСТ": пользователь явно выбирает
     * тему из списка, не полагаясь на substring-match.
     */
    private handleSlashCommand(): void {
        const val = this.inputTextArea.value;

        // [B2 FIX] Показываем dropdown если "/" в начале ИЛИ после пробела.
        // Раньше: только val.startsWith('/') — не работало для "текст /запрос".
        // Теперь: находим позицию слэша, который начинает команду.
        // Slash command pattern: ведущий слэш (в начале или после пробела), не "и/или".
        const slashMatch = val.match(/(?:^|\s)(\/)(?!\s|$)/);
        if (!slashMatch) {
            this.closeSlashDropdown();
            return;
        }

        // Извлекаем query: всё после позиции слэша.
        const slashIdx = slashMatch.index !== undefined
            ? slashMatch.index + slashMatch[0].length - 1  // позиция самого '/'
            : val.indexOf('/');
        const query = val.slice(slashIdx + 1).toLowerCase().trim();

        // Получаем basename index из MentionsRetriever (через plugin).
        const mr = (this.plugin as any).mentionsRetriever;
        if (!mr?.getBasenameIndexLower) {
            this.closeSlashDropdown();
            return;
        }

        // Делаем public метод getBasenameIndexLower в MentionsRetriever.
        // Если его нет — fallback на getMarkdownFiles().
        let entries: Array<[string, TFile]> = [];
        try {
            const index = mr.getBasenameIndexLower();
            entries = [...index.entries()];
        } catch {
            this.closeSlashDropdown();
            return;
        }

        // Фильтруем по запросу.
        const filtered = query
            ? entries.filter(([name]) => name.includes(query)).slice(0, 10)
            : entries.slice(0, 10);

        this.renderSlashDropdown(filtered);
    }

    private renderSlashDropdown(items: Array<[string, TFile]>): void {
        this.closeSlashDropdown();

        if (items.length === 0) return;

        const dropdown = this.inputTextArea.parentElement!.createDiv({ cls: 'ai-slash-dropdown' });
        dropdown.createDiv({ cls: 'ai-slash-dropdown-title', text: 'Темы:' });

        for (const [name, file] of items) {
            const item = dropdown.createDiv({ cls: 'ai-slash-item' });
            item.createSpan({ text: '📝 ' });
            item.createSpan({ cls: 'ai-slash-item-name', text: name });
            item.onclick = () => {
                // [Phase 6 / v24] Non-destructive replacement: replace only the
                // /token (slash + word(s) after it), NOT the whole input.
                // Allows: "сравни /jubb's- и /tumors по нефропатии" → click "Jubb..."
                // → "сравни Jubb, Kennedy & Palmer's... и /tumors по нефропатии"
                const val = this.inputTextArea.value;
                const slashMatch = val.match(/(?:^|\s)(\/)(?!\s|$)/);
                if (slashMatch) {
                    const slashIdx = slashMatch.index !== undefined
                        ? slashMatch.index + slashMatch[0].length - 1
                        : val.indexOf('/');
                    if (slashIdx >= 0) {
                        const before = val.slice(0, slashIdx);
                        const afterStart = slashIdx + 1;
                        // Match the token after /: sequence of non-whitespace chars
                        const afterMatch = val.slice(afterStart).match(/^\S*/);
                        const after = afterMatch ? val.slice(afterStart + afterMatch[0].length) : '';
                        this.inputTextArea.value = before + name + ' ' + after;
                        this.inputTextArea.focus();
                        // Position cursor right after inserted name + space
                        const cursorPos = (before + name + ' ').length;
                        this.inputTextArea.setSelectionRange(cursorPos, cursorPos);
                    }
                }
                this.inputTextArea.style.height = 'auto';
                this.inputTextArea.style.height = Math.min(this.inputTextArea.scrollHeight, 150) + 'px';
                this.closeSlashDropdown();
            };
        }

        this.slashDropdown = dropdown;
    }

    private closeSlashDropdown(): void {
        if (this.slashDropdown) {
            this.slashDropdown.remove();
            this.slashDropdown = null;
        }
    }

    // =========================================================================
    //  SEND MESSAGE — Core Chat Loop
    // =========================================================================

    /**
     * [STREAMLINE-2.17] Prepare final user text from raw input.
     * Applies command template (if any) + resolves {{variables}}.
     * @returns { rawQuestion, finalUserText } or null if should abort.
     */
    private async prepareSendInput(
        text: string,
        isRetry: boolean,
        signal?: AbortSignal,
        bookSearch = false,
    ): Promise<{ rawQuestion: string; finalUserText: string } | null> {
        const rawQuestion = text;
        let finalUserText = text;
        if (this.selectedCommand !== 'custom' && !isRetry) {
            const promptTemplate = this.getCommandPromptText(this.selectedCommand);
            if (promptTemplate) {
                const instructions = text ? `\n\nAdditional Instructions: ${text}` : '';
                finalUserText = `${promptTemplate}${instructions}`;
            }
        }
        if (bookSearch) {
            // These template variables otherwise resolve unrelated vault text
            // before the selected-book search has even started.
            finalUserText = finalUserText.replace(/\{\{\s*(?:selection|content|library)\s*\}\}/gi, '');
        }
        finalUserText = await this.resolveVariablesLocally(finalUserText, signal);
        checkSearchSignal(signal);
        return { rawQuestion, finalUserText };
    }

    /**
     * [STREAMLINE-2.18] Initialize or update the stable system prompt head in apiHistory.
     * Called at the start of each send.
     */
    private async buildApiHistoryHead(): Promise<void> {
        if (this.apiHistory.length === 0 || !this.isHistoryEnabled) {
            await this.initializeSystemPrompt();
        } else {
            this.apiHistory[0] = this.buildStableSystemMessage();
        }
    }

    /**
     * [STREAMLINE-2.19] Build and inject the system message into messagesToSend.
     * Handles 3 paths:
     *   1. overrideSysMsg (from stepLibrary/handleLibraryWholeChapter etc.)
     *   2. Library continuation / within-cursor / switch-book-hint
     *   3. Normal path (ContextAssembler)
     * Mutates messagesToSend[0] or unshifts.
     */
    /**
     * [Phase 4.8 / B3 FIX] Build system message for meta-query intent
     * ("какие книги есть", "покажи все учебники", "список источников").
     *
     * Lists all library outline files (books/articles available for search)
     * via LibraryRetriever.listOutlineFiles(). Returns a system message
     * instructing the LLM to list available books to the user.
     *
     * Does NOT reset library cursor — meta-query is informational, not a search.
     */
    private async buildMetaQuerySystemMessage(): Promise<AIChatMessage> {
        const lr = this.plugin.libraryRetriever;
        let fileList = '';
        let count = 0;
        if (lr && typeof lr.listOutlineFiles === 'function') {
            try {
                const files = await lr.listOutlineFiles();
                count = files.length;
                if (count > 0) {
                    const lines = files.slice(0, 50).map((f, i) => `${i + 1}. ${f.basename}`);
                    fileList = lines.join('\n');
                    if (count > 50) fileList += `\n... и ещё ${count - 50} книг`;
                }
            } catch (e) {
                DebugLogger.chat?.warn?.('[meta-query] listOutlineFiles failed', { error: String(e) });
            }
        }
        const text = count > 0
            ? `Пользователь спрашивает, какие книги доступны в библиотеке. Вот список из ${count} книг/источников:\n\n${fileList}\n\nПеречисли эти книги пользователю в удобном формате (по分组ам если их много). Предложи задать вопрос по конкретной теме для поиска по библиотеке.`
            : 'Пользователь спрашивает, какие книги доступны в библиотеке. К сожалению, в библиотеке пока нет загруженных книг. Попросите пользователя добавить PDF файлы с переводами в хранилище и убедиться, что плагин Library Search установлен.';

        const o = this.makeGroundingOpts(text, 'Библиотека (список книг)');
        return { role: 'system', content: buildStableHead(o, this.promptTemplates) + '\n\n' + buildEmptyTail(o, this.promptTemplates) };
    }

    private async buildSystemMessageForSend(
        rawQuestion: string,
        overrideSysMsg: AIChatMessage | undefined,
        messagesToSend: AIChatMessage[],
        signal?: AbortSignal,
        selectedBook?: BookQuery,
    ): Promise<void> {
        // Helper: replace or insert system message at position 0.
        const injectSystemMsg = (sysMsg: AIChatMessage, debugLabel: string, extra?: any) => {
            checkSearchSignal(signal);
            if (messagesToSend.length > 0 && messagesToSend[0].role === 'system') {
                messagesToSend[0] = sysMsg;
            } else {
                messagesToSend.unshift(sysMsg);
            }
            DebugLogger.chat.debug(debugLabel, {
                systemChars: sysMsg.content.length,
                sourcesCount: this.lastRoutedSources.length,
                ...extra,
            });
        };

        // [HOTFIX-14 / TEMA-RESET] «тема: …» — БЕЗУСЛОВНЫЙ сигнал сброса
        // библиотечного курсора (правило пользователя: тема-префикс = явный
        // сигнал сброса). Проверяется РАНЬШЕ Path 0 (_pillClickPending) и
        // Path 1 (overrideSysMsg): раньше сброс жил НИЖЕ их ранних return'ов —
        // любой «перехваченный» путь (устаканившийся pending-флаг chapter-map
        // pill, override-канал) ПРОГЛАТЫВАЛ сигнал — тема-запрос через topics
        // pills ИНОГДА не сбрасывал курсор. Теперь сброс происходит всегда,
        // до построения системного сообщения любым путём:
        //   - при _pillClickPending (in-page) сброшенный курсор → sysMsg не
        //     строится → fall-through в Path 3 fresh search — корректно для
        //     тема-запроса;
        //   - при override — навигационные sendMessage не используют тема-
        //     префикс в rawQuestion (синтетический текст без «тема:»).
        const temaIntentEarly = resolveIntent(rawQuestion || '', this.makeIntentCtx());
        if (temaIntentEarly.kind === 'new-search' && temaIntentEarly.reason === 'topic-prefix' && this.libraryCursor) {
            DebugLogger.chat.info('[HOTFIX-14] topic-prefix: unconditional early cursor reset', {
                topic: rawQuestion.slice(0, 60),
                hadCursor: true,
                prevBook: this.libraryCursor.bookName,
            });
            // Capture previous mainConcept for PR-18 transfer (как в detectNewSearchQuery).
            const transferEnabled = (this.settings as any)?.enablePreviousMainTransfer !== false;
            const oldMainConcept = this.libraryCursor.mainConcept;
            this._previousMainForTransfer = (transferEnabled && oldMainConcept && oldMainConcept.length > 0)
                ? oldMainConcept.map(c => ({ ...c }))
                : null;
            this.librarySession = resetSession();
            this.libraryCursor = null;
            this.lastLibraryFooter = null;
            this.lastRoutedSources = [];
        }

        // [PR-22 / Q32] Path 0: _pillClickPending — IN-PAGE TOPIC SEARCH.
        //
        // Проверяется ПЕРВЫМ (перед Path 1 overrideSysMsg, перед intent detection).
        // Когда handleTopicClick устанавливает flag — sendMessage НЕ делает fresh
        // search (PR-13 Path 3), НЕ делает secondary word search (PR-23), НЕ
        // делает intent detection. Использует уже загруженную страницу.
        //
        // Это предотвращает infinite loop:
        //   pill click → sendMessage → intent detection → fresh search →
        //   new bundle → new pills → user clicks pill → ...
        //
        // capture-and-reset: flag обнуляется сразу (даже если sysMsg не построился
        // — fall-through в Path 1/2/3). Это anti-leak: если cursor потерян или
        // loadSinglePage упала, следующий sendMessage НЕ унаследует stale flag.
        if (this._pillClickPending) {
            const pillTopic = this._pillClickPending;
            const pillPage = this._pillClickPage;
            this._pillClickPending = null; // capture-and-reset (anti-leak).
            this._pillClickPage = null;
            // [Phase 4.5b / R8 FIX] Deferred cursor advancement — happens HERE
            // (after sendMessage guards passed), NOT in handleTopicClick.
            // If pillPage !== null && !== cursor.currentPage → advance cursor,
            // footer sync, pre-load page (fire-and-forget for cache).
            if (pillPage !== null && this.libraryCursor && this.libraryCursor.currentPage !== pillPage) {
                const lr = this.plugin.libraryRetriever;
                // [HYBRID-CONTEXT] Track viewed pages (FIFO, max 10).
                // Сохраняем chapterLoadedInHistory — глава остаётся в истории.
                const oldViewed = this.libraryCursor.viewedPages ?? [];
                const mergedViewed = [...new Set([...oldViewed, this.libraryCursor.currentPage, pillPage])]
                    .sort((a, b) => a - b).slice(-10);
                this.libraryCursor = {
                    ...this.libraryCursor,
                    currentPage: pillPage,
                    viewedPages: mergedViewed,
                };
                this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
                this.rerenderLastLibraryFooter();
                if (lr) {
                    void lr.loadSinglePage(this.libraryCursor, pillPage).catch(e => {
                        console.error('[pill click] deferred pre-load failed (will retry in buildInPageTopicSearchSystemMessage)', e);
                    });
                }
            }
            if (!this.isAgentMode) {
                const pillSysMsg = await this.buildInPageTopicSearchSystemMessage(pillTopic, signal);
                if (pillSysMsg) {
                    injectSystemMsg(pillSysMsg, 'pill click: in-page topic search (PR-22/Q32)', {
                        topic: pillTopic.slice(0, 60),
                        currentPage: this.libraryCursor?.currentPage,
                    });
                    return;
                }
                // Fall through if sysMsg null (cursor lost / page load failed).
                DebugLogger.chat?.warn?.('[pill click] _pillClickPending set but no sysMsg built — falling through', {
                    topic: pillTopic.slice(0, 60),
                    hasCursor: !!this.libraryCursor,
                });
            }
        }

        // Path 1: overrideSysMsg — used by stepLibrary, handleLibraryWholeChapter, etc.
        if (!this.isAgentMode && overrideSysMsg) {
            injectSystemMsg(overrideSysMsg, 'override system message used', {
                rawQuestionEmpty: !rawQuestion?.trim(),
            });
            return;
        }

        // Path 2+3: only when not agent mode AND rawQuestion is non-empty
        if (this.isAgentMode || !rawQuestion?.trim()) {
            DebugLogger.chat.debug('system message NOT rebuilt', {
                reason: this.isAgentMode ? 'agent mode (skipped)' : 'no rawQuestion',
            });
            return;
        }

        const bookQuery = selectedBook ?? resolveBookQueryFromApp((this as any).app, rawQuestion);
        if (bookQuery.kind === 'matched' && bookQuery.query) {
            this._previousMainForTransfer = null;
            this.librarySession = resetSession();
            this.libraryCursor = null;
            this.lastLibraryFooter = null;
            this.lastRoutedSources = [];
            const scoped = await this.buildSystemMessage(bookQuery.query, signal,
                { outlinePath: bookQuery.book.path, bookName: bookQuery.book.name });
            injectSystemMsg(scoped, 'selected book search');
            // Prior chat turns may contain passages from other books.
            if (messagesToSend.length > 2) messagesToSend.splice(1, messagesToSend.length - 2);
            return;
        }

        // [DEEP v3] Сброс курсора при новом поисковом запросе.
        // [A3 v4 / BUG FIX] тема: prefix — ВСЕГДА полный новый поиск по library.
        // Раньше (A3 v3): тема: сначала пытался найти внутри текущего cursor
        // (within-cursor + Class-1 coverage check), и только при miss → fresh search.
        // Проблема: пользователь ожидает, что "тема:" = явный новый поиск, но
        // получал результаты из текущей главы вместо глобального поиска.
        // Теперь: тема: всегда сбрасывает cursor и идёт в Path 3 (fresh search
        // через ContextAssembler → lr.gather с deepMode=true).
        // [HOTFIX-14 / TEMA-RESET] Сам сброс теперь выполняется РАНЬШЕ — в
        // начале метода (до Path 0/Path 1), безусловно. Этот блок остаётся
        // как safety-net: между ранним сбросом и этой точкой курсор мог быть
        // восстановлен (например, Path 0 с _pillClickPage продвинул курсор) —
        // тогда дословно повторяем сброс.
        let sysMsg: AIChatMessage | null = null;
        const topicPrefixIntent = resolveIntent(rawQuestion, this.makeIntentCtx());
        const isTopicPrefix = topicPrefixIntent.kind === 'new-search' && topicPrefixIntent.reason === 'topic-prefix';

        if (isTopicPrefix && this.libraryCursor) {
            // [A3 v4] тема: — always fresh search. Reset cursor, fall through to Path 3.
            DebugLogger.chat.info('[A3 v4] topic-prefix: always fresh search (safety-net)', {
                topic: rawQuestion.slice(0, 60),
                hadCursor: !!this.libraryCursor,
            });
            // Capture previous mainConcept for PR-18 transfer (same as detectNewSearchQuery).
            const transferEnabled = (this.settings as any)?.enablePreviousMainTransfer !== false;
            const oldMainConcept = this.libraryCursor.mainConcept;
            this._previousMainForTransfer = (transferEnabled && oldMainConcept && oldMainConcept.length > 0)
                ? oldMainConcept.map(c => ({ ...c }))
                : null;
            this.librarySession = resetSession();
            this.libraryCursor = null;
            this.lastLibraryFooter = null;
            this.lastRoutedSources = [];
        }

        // [Phase 4.8 / B3 FIX] meta-query handler — "какие книги есть" / "покажи все учебники".
        // Before this fix, meta-query intent was declared in LibraryCore.resolveIntent
        // but had NO dedicated handler in ChatView. It fell through to detectNewSearchQuery
        // → shouldResetCursor (true for meta-query) → cursor reset → Path 3 fresh library
        // search by token "книги" (meaningless). Now: dedicated handler lists outline files.
        if (!sysMsg) {
            const metaIntent = resolveIntent(rawQuestion, this.makeIntentCtx());
            if (metaIntent.kind === 'meta-query') {
                DebugLogger.chat?.info?.('[Phase 4.8] meta-query — listing library outline files', {
                    query: rawQuestion.slice(0, 60),
                });
                sysMsg = await this.buildMetaQuerySystemMessage();
            }
        }

        if (!sysMsg && this.detectNewSearchQuery(rawQuestion)) {
            DebugLogger.chat.info('resetting library cursor (new search query)', {
                prevBook: this.libraryCursor?.bookName ?? null,
                newQuery: rawQuestion.slice(0, 60),
            });
            // [PR-18 / PHASE-1] Capture previous mainConcept ДО reset'а —
            // после resetSession() this.libraryCursor станет null, и oldCursor
            // будет недоступен. Сохраняем в transient _previousMainForTransfer,
            // который будет применён в buildSystemMessage после получения
            // нового cursor'а (transfer old mains → new additionalConcepts).
            //
            // Только если oldCursor.mainConcept существует (Q23 migration:
            // старые cursors без mainConcept → undefined → skip transfer).
            // [A-1] Respect enablePreviousMainTransfer setting — if false,
            // don't capture previous main, just reset cursor.
            const transferEnabled = (this.settings as any)?.enablePreviousMainTransfer !== false;
            const oldMainConcept = this.libraryCursor?.mainConcept;
            this._previousMainForTransfer = (transferEnabled && oldMainConcept && oldMainConcept.length > 0)
                ? oldMainConcept.map(c => ({ ...c }))
                : null;
            if (this._previousMainForTransfer) {
                DebugLogger.chat.debug('[PR-18] captured previous mainConcept for transfer', {
                    previousMains: this._previousMainForTransfer.map(c => c.source),
                });
            }
            this.librarySession = resetSession();
            // [PR-12 FIX B-BUG-1] Сбрасываем this.libraryCursor тоже — иначе
            // hasLibraryCursor: !!this.libraryCursor в buildSystemMessage
            // остаётся true, и subject-query уходит в within-cursor вместо
            // свежего search через ContextAssembler.
            this.libraryCursor = null;
            // Footer тоже сбрасываем — иначе UI показывает stale информацию
            // о старом курсоре до получения нового bundle.
            this.lastLibraryFooter = null;
            this.lastRoutedSources = [];
        }

        // [a2] Продолжение листания — голые маркеры «ещё» / «дальше».
        const wantsContinue = this.detectLibraryContinuation(rawQuestion);

        if (wantsContinue) {
            sysMsg = await this.buildLibraryContinuationSystemMessage(rawQuestion, false);
        }

        // [a2/N4/N6] Активная сессия: предметный вопрос → within-cursor;
        // «другая книга» → подсказка про полку.
        if (!sysMsg && this.libraryCursor) {
            const intentNow = resolveIntent(rawQuestion, this.makeIntentCtx());
            if (intentNow.kind === 'switch-book-hint') {
                // [Spec C4 / Q-3B] Auto-switch to named book if exact substring match in shelf.
                const queryLower = rawQuestion.toLowerCase();
                const shelf = this.libraryCursor?.shelf ?? [];
                const matchedIdx = shelf.findIndex(s =>
                    s.bookName && queryLower.includes(s.bookName.toLowerCase())
                );
                if (matchedIdx >= 0 && matchedIdx !== this.libraryCursor!.currentIndex) {
                    // Auto-switch to the matched book
                    DebugLogger.chat?.info?.('[Spec C4] Auto-switching to book by name match', {
                        query: rawQuestion.slice(0, 60),
                        bookName: shelf[matchedIdx].bookName,
                        shelfIndex: matchedIdx,
                    });
                    new Notice(`Переключаюсь на «${shelf[matchedIdx].bookName}»...`, 3000);
                    const lr = this.plugin.libraryRetriever;
                    if (lr) {
                        // [C-1 FIX] opts was undefined in this scope — caused ReferenceError.
                        // Use {} as default deep options. Also use public API
                        // gatherSwitchToShelfIndex (which routes to gatherBodySwitchToIndex
                        // internally for body-shelf cursors).
                        const bundle = await lr.gatherSwitchToShelfIndex(
                            this.libraryCursor, matchedIdx, { deep: { pageMaxChars: this.pageMaxChars } },
                        );
                        checkSearchSignal(signal);
                        if (bundle && bundle.hits?.length > 0) {
                            const sysMsgContent = lr.asGroundingText(bundle, this.pageMaxChars);
                            const sourceName = `Литература: ${shelf[matchedIdx].bookName}`;
                            const groundOpts = this.makeGroundingOpts(sysMsgContent, sourceName, bundle.cursor ? this.librarySession.sources : []);
                            sysMsg = { role: 'system', content: buildStableHead(groundOpts, this.promptTemplates) + '\n\n' + buildEmptyTail(groundOpts, this.promptTemplates) };
                            if (bundle.cursor) {
                                this.libraryCursor = bundle.cursor;
                                this.lastLibraryFooter = buildFooterFromCursor(bundle.cursor);
                            }
                        }
                    }
                }
                if (!sysMsg) {
                    new Notice('Книгу можно выбрать на «Полке» (📚) под последним ответом.', 5000);
                    const o = this.makeGroundingOpts(
                        '[Пользователь хочет другую книгу. Подскажи, что её выбирают на «Полке» под ответом — менять книгу автоматически нельзя.]',
                        'Литература',
                    );
                    sysMsg = { role: 'system', content: buildStableHead(o, this.promptTemplates) + '\n\n' + buildEmptyTail(o, this.promptTemplates) };
                }
            // [#1 FIX] pinnedCursor branch убран — within-cursor больше не работает через pin.
            // subject-query при active cursor → PR-25 post-step (ниже).
            // Кнопка "новая тема" (forceNewTopic) сбрасывает cursor → fresh search.
            // [PR-23 / PR-25 / Q31] subject-query при active cursor
            // → POST-RESOLVEINTENT STEP: classify subjectWord via buildConcepts.
            //   - Если ВСЕ concepts НЕ isMain (subsubject/species/generic) →
            //     convert to 'in-chapter-word-search' → buildInChapterWordSearchSystemMessage.
            //   - Если хотя бы один isMain (Class-1) → fall through to Path 3
            //     (fresh search via ContextAssembler).
            //
            // Q31: НЕ меняем resolveIntent signature. Post-step здесь.
            // Q12: Кнопка "fresh search" → forceFreshSearch() сбрасывает cursor,
            //      поэтому hasLibraryCursor=false → resolveIntent не вернёт
            //      subject-query с cursor → этот branch не сработает → fresh search.
            } else if (intentNow.kind === 'subject-query'
                    && this.libraryCursor) {
                const subjectWord = intentNow.subjectWord;
                // [PR-25 / Q31] Classify subjectWord via buildConcepts.
                // hasMain = true  → subject-query → Path 3 fresh search.
                // hasMain = false → in-chapter-word-search (PR-23 path).
                // [A-1] Respect enableSecondaryWordSearch setting — if false,
                // skip in-chapter-word-search entirely, fall through to fresh search.
                const secondaryWordEnabled = (this.settings as any)?.enableSecondaryWordSearch !== false;
                let effectiveIntent: ResolvedIntent = intentNow;
                // [1.3c REGRESSION FIX / hasMain scope bug] hasMain / hasSubsubjectOrSpecies /
                // hasTier6Default объявляются ДО try-блока — они используются ВНЕ try
                // в `else if (this.libraryCursor && hasMain)` ниже. Тот же scope-bug,
                // что и botMsgId (1.3a): переменные, объявленные const/let внутри try,
                // не видны за его пределами → ReferenceError при попытке использовать
                // их в branch'ах ниже.
                let hasMain = false;
                let hasSubsubjectOrSpecies = false;
                let hasTier6Default = false;
                // [CRIT-1 FIX / ВОЛНА 5] Флаг сбоя классификации: при throw в
                // try ниже флаги остаются false — и catch-ветка (г) «без
                // классификации» сейчас сваливается в continuation. Для
                // неразобранного предметного запроса continuation — худший из
                // исходов (молчаливая подмена поиска текущей страницей).
                let classificationFailed = false;
                if (secondaryWordEnabled) {
                try {
                    const lr = this.plugin.libraryRetriever;
                    if (lr) {
                        // buildConcepts expects aliasState + classifierCache + plugin.
                        // LibraryRetriever has these as private fields, but exposes
                        // getClassifierCache(). aliasState is reachable via the same
                        // path (read-only access through plugin.libraryRetriever).
                        const concepts = await buildConcepts(
                            subjectWord,
                            (lr as any).aliasState,
                            lr.getClassifierCache(),
                            this.plugin,
                            { useVaultContext: true, useIntentResolver: true },
                        );
                        checkSearchSignal(signal);
                        hasMain = concepts.some(c => c.isMain === true);
                        // [FIX] Only trigger in-chapter-word-search for ACTUAL subsubject
                        // or species — NOT for generic conversational words.
                        // "Что еще можешь сказать про него?" → concepts = [generic 'сказать']
                        // → это conversational follow-up, НЕ secondary word search.
                        // "Дозировка" → concepts = [subsubject] → in-chapter-word-search ✅
                        hasSubsubjectOrSpecies = concepts.some(c =>
                            c.class === 'subsubject' || c.class === 'species' ||
                            c.class === 'anatomy' || c.class === 'procedure'
                        );
                        // [FIX cursor-stickiness] If concept came from tier6-default
                        // (uncertain classification) AND cursor is active → treat as
                        // in-chapter-word-search. "Эпидемиология", "прогноз", "морфология"
                        // are subsubject-like words that Tier 6 wrongly classifies as
                        // nosology (isMain=true) → fresh search. User expects them to
                        // stay in current chapter.
                        hasTier6Default = concepts.some(c =>
                            (c as any).source === 'tier6-default' ||
                            (c as any).classificationSource === 'tier6-default'
                        );
                        DebugLogger.chat?.info?.('[PR-25] post-resolveIntent classification', {
                            subjectWord,
                            conceptCount: concepts.length,
                            conceptClasses: concepts.map(c => `${c.class}${c.isMain ? '(main)' : ''}`),
                            hasMain,
                            hasSubsubjectOrSpecies,
                            hasTier6Default,
                        });
                        if (!hasMain && hasSubsubjectOrSpecies && concepts.length > 0) {
                            // Has subsubject/species/anatomy/procedure but NO Class-1 →
                            // in-chapter-word-search (secondary word like "дозировка").
                            effectiveIntent = {
                                kind: 'in-chapter-word-search',
                                subjectWord,
                            };
                        }
                        // [FIX hanging] tier6-default Class-1 — НЕ in-chapter-word-search.
                        // Раньше: tier6-default → in-chapter-word-search → searchWithinChapter
                        // загружает ВСЕ страницы → + LLM expansion → ещё search → зависание.
                        // Теперь: tier6-default Class-1 идёт в Spec C2 path (один поиск,
                        // page limit, если не найдено → autoFreshSearch).
                        // If only generic concepts → conversational follow-up
                        // ("что еще можешь сказать", "расскажи подробнее") →
                        // fall through to Path 3 (fresh search via ContextAssembler).
                    }
                } catch (e) {
                    if (isSearchCancelled(e) || signal?.aborted) throw e;
                    classificationFailed = true; // [CRIT-1 FIX / ВОЛНА 5]
                    DebugLogger.chat?.warn?.('[PR-25] classification failed, defaulting to subject-query', {
                        subjectWord,
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
                } // end if (secondaryWordEnabled)

                if (effectiveIntent.kind === 'in-chapter-word-search') {
                    // [PR-23] In-chapter word search path.
                    sysMsg = await this.buildInChapterWordSearchSystemMessage(rawQuestion, signal);
                    // [HYBRID-CONTEXT] В sticky режиме — augment с разрешением истории
                    if (sysMsg && this.cursorStickiness === 'sticky') {
                        sysMsg = this.augmentWithHistoryPermission(sysMsg);
                    }
                } else if (this.libraryCursor && hasMain) {
                    // [Spec C2 / Q-3A] Class-1 (dict-confirmed OR tier6-default) + cursor active.
                    // 1. Сначала поиск в текущей главе (page limit: 5, чтобы не зависнуть).
                    // 2. Если не найдено → LLM sub-query для расширенных aliases → повторный поиск.
                    // 3. Если всё равно не найдено → tooltip + опционально fresh search.
                    const lr = this.plugin.libraryRetriever;
                    if (lr && typeof lr.searchWithinChapter === 'function') {
                        // [FIX hanging] Page limit — НЕ загружать все страницы главы.
                        // [v28] Increased from 5 to 10 — chapter может быть 6+ страниц.
                        const limitedCursor = {
                            ...this.libraryCursor,
                            availablePages: this.libraryCursor.availablePages.slice(0, 10),
                        };
                        let searchResult = await lr.searchWithinChapter(limitedCursor, rawQuestion);
                        checkSearchSignal(signal);
                        if (!searchResult.found) {
                            // [Q-3A step 1] LLM sub-query для расширенных aliases
                            DebugLogger.chat?.info?.('[Spec C2] Class-1 not found in chapter, trying LLM expanded aliases', {
                                subjectWord,
                            });
                            // generateEnglishAliases может дать дополнительные термины.
                            // [R-3 / Э1.5] (lr as any)-каст снят: метод публичный
                            // (типизированный контракт LibraryRetriever).
                            try {
                                const expanded = await lr.generateEnglishAliases(subjectWord);
                                checkSearchSignal(signal);
                                if (expanded && expanded.length > 0) {
                                    const expandedQuery = [rawQuestion, ...expanded].join(' ');
                                    searchResult = await lr.searchWithinChapter(limitedCursor, expandedQuery);
                                    checkSearchSignal(signal);
                                }
                            } catch (e) {
                                if (isSearchCancelled(e) || signal?.aborted) throw e;
                                DebugLogger.chat?.debug?.('[Spec C2] LLM alias expansion failed', { error: String(e) });
                            }
                        }
                        if (searchResult.found) {
                            // [v28 / Spec C2 fix] Found main concept in chapter →
                            // load first page + top-3 additional pages (like deepExtractPage).
                            // Previously: buildInChapterWordSearchSystemMessage returned
                            // only 1 best page — user missed "дозировка" on other pages.
                            if (typeof lr.gatherWithinCursorMultiPage === 'function') {
                                const multiBundle = await lr.gatherWithinCursorMultiPage(
                                    this.libraryCursor, rawQuestion,
                                    { pageMaxChars: this.pageMaxChars },
                                );
                                checkSearchSignal(signal);
                                if (multiBundle.source === 'library' && multiBundle.hits.length > 0) {
                                    const hit = multiBundle.hits[0];
                                    const sourceName = `Литература (${rawQuestion}): ${this.libraryCursor.bookName}`;
                                    const opts = this.makeGroundingOpts(hit.text, sourceName, this.librarySession.sources);
                                    sysMsg = this.assembleTagRoutedSystemMessage(opts, true);
                                    // [HYBRID-CONTEXT] В sticky режиме — augment с разрешением истории
                                    if (sysMsg && this.cursorStickiness === 'sticky') {
                                        sysMsg = this.augmentWithHistoryPermission(sysMsg);
                                    }
                                    // Update cursor if returned.
                                    if (multiBundle.cursor) {
                                        // [HYBRID-CONTEXT] Merge viewedPages from old + new cursor.
                                        // Сохраняем chapterLoadedInHistory — не сбрасываем.
                                        const oldViewed = this.libraryCursor.viewedPages ?? [];
                                        const newPages = multiBundle.cursor.viewedPages ?? [];
                                        const mergedViewed = [...new Set([...oldViewed, ...newPages])]
                                            .sort((a, b) => a - b).slice(-10);
                                        this.libraryCursor = {
                                            ...multiBundle.cursor,
                                            viewedPages: mergedViewed,
                                            chapterLoadedInHistory: this.libraryCursor.chapterLoadedInHistory,
                                        };
                                        this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
                                        this.rerenderLastLibraryFooter();
                                    }
                                    DebugLogger.chat?.info?.('[Spec C2] multi-page within cursor', {
                                        pagesLoaded: hit.text.split('--- стр.').length - 1,
                                        textChars: hit.text.length,
                                    });
                                } else {
                                    // Fallback: multi-page failed → single page (old behavior).
                                    sysMsg = await this.buildInChapterWordSearchSystemMessage(rawQuestion, signal);
                                }
                            } else {
                                // Fallback: gatherWithinCursorMultiPage not available.
                                sysMsg = await this.buildInChapterWordSearchSystemMessage(rawQuestion, signal);
                            }
                        } else {
                            // [Q-3A step 3 + STICKY-MODE] Not found in chapter
                            // В sticky режиме — НЕ auto-fresh (sticky by default).
                            // В mobile режиме — уважает настройку autoFreshSearchOnClass1Miss
                            // (default true — текущее поведение v1.3.1).
                            const autoFresh = this.cursorStickiness === 'mobile'
                                && (this.settings as any)?.autoFreshSearchOnClass1Miss !== false;
                            if (autoFresh) {
                                // Tooltip + automatic fresh search
                                new Notice(
                                    `Похоже, вы захотели выбрать новую тему. ` +
                                    `Ищу «${subjectWord}» по всей библиотеке...`,
                                    4000
                                );
                                // Fall through to Path 3 (fresh search via ContextAssembler)
                            } else {
                                // [STICKY-MODE] Notice с 3 вариантами действий,
                                // курсор НЕ сбрасывается.
                                new Notice(
                                    `В текущей главе не найдено: «${subjectWord}».\n\n` +
                                    `• Нажмите «Новая тема» (📋) для свежего поиска\n` +
                                    `• Нажмите «Сгенерировать темы» для подсказок\n` +
                                    `• Выберите другую книгу на полке (📚)`,
                                    8000
                                );
                                // Build empty continuation message — LLM gets current context
                                // [HYBRID-CONTEXT] В sticky режиме — hybrid context (page + history)
                                if (this.cursorStickiness === 'sticky') {
                                    sysMsg = await this.buildHybridContextSystemMessage(rawQuestion, signal);
                                } else {
                                    sysMsg = await this.buildLibraryContinuationSystemMessage(rawQuestion, false);
                                }
                            }
                        }
                    } else {
                        // searchWithinChapter not available → fall through to Path 3
                    }
                } else if (this.libraryCursor
                    && secondaryWordEnabled
                    && !classificationFailed
                    && !hasMain && !hasSubsubjectOrSpecies && !hasTier6Default) {
                    // [CRIT-1 FIX / ВОЛНА 5] Ветка continuation — ТОЛЬКО для
                    // класса (а): generic-фоллоу-апы («что еще можешь сказать
                    // про него?» — ни Class-1, ни subsubject/species, ни
                    // tier6-неуверенности). Раньше ветка была catch-all и
                    // ловила ВСЁ, что не поймали ветки 1–2:
                    //   (б) реальные предметные запросы без Class-1 (drug-
                    //       фрагменты, редкие классы) — теперь уходят ниже в
                    //       Path 3 (fresh search), а не «текущая страница»;
                    //   (в) secondaryWordEnabled=false — комментарий A-1
                    //       (:4155) обещал «fall through to fresh search» —
                    //       теперь правда;
                    //   (г) сбой классификации (classificationFailed) —
                    //       fresh: continuation для неразобранного запроса —
                    //       худший исход.
                    // [FIX] Conversational follow-up ("что еще можешь сказать про него?")
                    // при active cursor → дать LLM текущую страницу как context.
                    // НЕ fresh search (пользователь не ищет новое — он уточняет).
                    // НЕ in-chapter-word-search (нет медицинского subsubject).
                    // [HYBRID-CONTEXT] В sticky режиме — hybrid context (page + history):
                    //   ищем релевантную страницу через gatherWithinCursorMultiPage,
                    //   всегда разрешаем историю как fallback.
                    if (this.cursorStickiness === 'sticky') {
                        sysMsg = await this.buildHybridContextSystemMessage(rawQuestion, signal);
                    } else {
                        sysMsg = await this.buildLibraryContinuationSystemMessage(rawQuestion, false);
                    }
                }
                // else: subject-query (has Class-1) → fall through to Path 3
                // (fresh search via ContextAssembler, existing PR-13 behavior).
                // НЕ устанавливаем sysMsg здесь — Path 3 below сработает.
            // [PR-21 legacy] Secondary word heuristic — preserved as fallback
            // если buildConcepts недоступен (plugin/libraryRetriever не init).
            // Когда PR-25 classification срабатывает, этот branch не нужен —
            // но оставляем для robustness.
            } else if (intentNow.kind === 'subject-query'
                    && this.libraryCursor
                    && (this.settings as any)?.enableSecondaryWordSearch !== false
                    && this.isSecondaryWordQuery(rawQuestion)) {
                sysMsg = await this.buildInChapterWordSearchSystemMessage(rawQuestion, signal);
            }
        }

        if (sysMsg) {
            injectSystemMsg(sysMsg, 'library continuation/within-cursor system message built', {
                cursorPresent: !!this.libraryCursor,
            });
        } else {
            // Path 3: normal — assemble through ContextAssembler.
            const normalSysMsg = await this.buildSystemMessage(rawQuestion, signal);
            injectSystemMsg(normalSysMsg, 'system message built', {
                mode: this.isAgentMode ? 'agent' : 'standard',
            });
        }
    }

    /**
     * [STREAMLINE-2.20] Process AI response: fix citations, update UI, derive footer,
     * snapshot library context, rerender message row, handle quiz.
     *
     * [FIX Q3] `quizTriggered` is now an explicit parameter instead of reading
     * `this.quizTriggered` at the bottom. The `finally` block in `sendMessage`
     * resets `this.quizTriggered = false`, which previously created a fragile
     * ordering dependency — any future `await` added between the read and the
     * call would silently break quiz launching. Passing the value explicitly
     * makes the intent clear and immune to finally-block reordering.
     */

    /**
     * [SPRINT-4.3] Subscribe to chapterMap-ready event for a specific cursor + message.
     *
     * Replaces the old poll-based checkChapterMap retry-loop (5×1.5s) +
     * scheduleChapterMapReCheck (3×30s) with a single event subscription.
     *
     * Behavior:
     *   1. Subscribe to LibraryRetriever.onChapterMapReady.
     *   2. When event fires: check if cursor matches snapshot (ignore stale).
     *      - If match: update footer + refresh chapter-map, unsubscribe, clear timeout.
     *      - If no match: ignore (newer send superseded this one).
     *   3. Safety timeout (30s): if no event, set chapterMap=[] (stop spinner),
     *      unsubscribe. This covers edge cases where buildChapterMapInBackground
     *      fails silently or cursor becomes invalid.
     *
     * State cleanup:
     *   - On unsubscribe: clear this.chapterMapReCheckTimer (reused for safety timeout).
     *   - On cursor change (new sendMessage): new subscribe call overwrites the
     *     previous subscription's stored unsubscribe fn.
     *   - On onClose: unsubscribe + clear timer.
     */
    private chapterMapReadyUnsubscribe: (() => void) | null = null;
    private static readonly CHAPTER_MAP_READY_TIMEOUT_MS = 30000;

    private subscribeChapterMapReady(
        cursorSnapshot: LibraryCursor,
        botMsgId: string,
    ): void {
        // Clean up any previous subscription (from a prior send).
        if (this.chapterMapReadyUnsubscribe) {
            this.chapterMapReadyUnsubscribe();
            this.chapterMapReadyUnsubscribe = null;
        }
        if (this.chapterMapReCheckTimer !== null) {
            window.clearTimeout(this.chapterMapReCheckTimer);
            this.chapterMapReCheckTimer = null;
        }

        const lr = this.plugin.libraryRetriever;
        if (!lr) return;

        const sameChapter = (a: LibraryCursor | null | undefined, b: LibraryCursor): boolean =>
            !!a && isSameCursorTarget(a, b) && a.outlinePath === b.outlinePath
            && a.pdfLinktext === b.pdfLinktext && a.heading === b.heading
            && a.chapterFrom === b.chapterFrom && a.chapterTo === b.chapterTo;
        // Subscribe to chapterMap-ready events.
        this.chapterMapReadyUnsubscribe = lr.onChapterMapReady((readyCursor) => {
            // Ignore stale events (cursor replaced by a newer send).
            // [PHASE 5-В / Д4] Сравнение по cursorId (переживает shallow-копии
            // вида {...cursor, secondaryWords} в «вся глава с вопросом»),
            // с fallback на ссылочную идентичность для курсоров без id
            // (старые сохранённые сессии). ДО: строгое `!==` — фон-билд карты
            // стартовал на оригинале, копия никогда не получала событие →
            // вечный спиннер «Загружаю карту главы…» (Ф5-В аудита).
            if (!sameChapter(readyCursor, cursorSnapshot)) return;
            // Карта построена на (возможно) другом объекте той же сессии —
            // переносим результат в снапшот, на который подписан футер.
            cursorSnapshot.chapterMap = readyCursor.chapterMap;
            // chapterMap is now set (even if empty []) — update footer.
            const msg = this.messages.find(m => m.id === botMsgId);
            if (msg) {
                if (sameChapter(msg.libraryContext?.cursor, cursorSnapshot)) {
                    msg.libraryContext.cursor.chapterMap = cursorSnapshot.chapterMap;
                }
                msg.libraryFooter = buildFooterFromCursor(cursorSnapshot);
                this.refreshChapterMapForMessage(botMsgId);
            }
            if (sameChapter(this.libraryCursor, cursorSnapshot) && this.libraryCursor) {
                this.libraryCursor.chapterMap = cursorSnapshot.chapterMap;
                this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
            }
            // Unsubscribe + clear safety timeout.
            if (this.chapterMapReadyUnsubscribe) {
                this.chapterMapReadyUnsubscribe();
                this.chapterMapReadyUnsubscribe = null;
            }
            if (this.chapterMapReCheckTimer !== null) {
                window.clearTimeout(this.chapterMapReCheckTimer);
                this.chapterMapReCheckTimer = null;
            }
        });

        // Safety timeout: if no event in 30s, set chapterMap=[] and unsubscribe.
        // Covers edge cases: buildChapterMapInBackground failed silently,
        // cursor became invalid, or event was missed.
        this.chapterMapReCheckTimer = window.setTimeout(() => {
            this.chapterMapReCheckTimer = null;
            // Unsubscribe (no more events needed).
            if (this.chapterMapReadyUnsubscribe) {
                this.chapterMapReadyUnsubscribe();
                this.chapterMapReadyUnsubscribe = null;
            }
            // Check if cursor is still active and chapterMap still undefined.
            if (this.libraryCursor === cursorSnapshot && cursorSnapshot.chapterMap === undefined) {
                cursorSnapshot.chapterMap = [];
                const msg = this.messages.find(m => m.id === botMsgId);
                if (msg?.libraryContext?.cursor) {
                    msg.libraryContext.cursor.chapterMap = [];
                }
                this.lastLibraryFooter = buildFooterFromCursor(cursorSnapshot);
                if (msg) {
                    msg.libraryFooter = this.lastLibraryFooter;
                    this.refreshChapterMapForMessage(botMsgId);
                }
            }
        }, ChatView.CHAPTER_MAP_READY_TIMEOUT_MS);
    }

    // ══════════════════════════════════════════════════════════════════════
    //  [HOTFIX-11 / Ф3] Подписка на фоновую подгрузку расширенного пасса
    //  («дополнительный шанс при <5 результатов на полке»).
    //
    //  Паттерн — subscribeChapterMapReady: событие expansionReady из
    //  LibraryRetriever (полка мутируется in-place фоновым проходом) →
    //  обновить footer/модель сообщения → инкрементально обновить полку
    //  (refreshShelfForMessage). Несколько волн могут обновлять одну полку;
    //  подписка живёт до смены запроса / закрытия представления.
    //  Stale-события (пользователь уже отправил новый запрос) фильтруются
    //  по isSameCursorTarget; replay-буфер покрывает подгрузку, случившуюся
    //  ДО подписки (окно assemble→updateSessionFromAssembled).
    // ══════════════════════════════════════════════════════════════════════
    private expansionReadyUnsubscribe: (() => void) | null = null;

    private subscribeExpansionReady(cursorSnapshot: LibraryCursor, botMsgId: string): void {
        // Clean up any previous subscription (from a prior send).
        if (this.expansionReadyUnsubscribe) {
            this.expansionReadyUnsubscribe();
            this.expansionReadyUnsubscribe = null;
        }
        const lr = this.plugin.libraryRetriever;
        if (!lr?.onExpansionReady) return;

        this.expansionReadyUnsubscribe = lr.onExpansionReady((readyCursor, addedCount) => {
            // Ignore stale events (cursor replaced by a newer send) —
            // та же защита, что и в chapterMapReady-подписке.
            if (!isSameCursorTarget(readyCursor, cursorSnapshot)) return;
            this.applyExpansionToCursor(readyCursor, cursorSnapshot, botMsgId, addedCount);
        });
        // Subscribe before replay so future waves are still observed. A zero
        // count can mean an existing row gained stronger evidence.
        const replay = lr.getLastExpansionFor?.(cursorSnapshot.cursorId);
        if (replay) {
            if (replay.shelf) syncExpandedShelf(cursorSnapshot, { ...cursorSnapshot, shelf: replay.shelf });
            this.applyExpansionToCursor(cursorSnapshot, cursorSnapshot, botMsgId, replay.addedCount);
        }
    }

    /** [HOTFIX-11] Применить подгрузку к снапшоту курсора + модели + UI. */
    private applyExpansionToCursor(
        readyCursor: LibraryCursor,
        cursorSnapshot: LibraryCursor,
        botMsgId: string,
        addedCount: number,
    ): void {
        // Полка мутирована in-place в readyCursor.shelf; снапшот может быть
        // копией ({...cursor} в «вся глава с вопросом») — переносим ссылку на
        // актуальный массив, чтобы footer/msg видели подгруженные записи.
        syncExpandedShelf(cursorSnapshot, readyCursor);
        const msg = this.messages.find(m => m.id === botMsgId);
        if (msg) {
            if (msg.libraryContext?.cursor && msg.libraryContext.cursor !== cursorSnapshot) {
                syncExpandedShelf(msg.libraryContext.cursor, readyCursor);
            }
            msg.libraryFooter = buildFooterFromCursor(msg.libraryContext?.cursor ?? cursorSnapshot);
        }
        // A user may already have switched to another chapter of the same
        // search. Update its shelf, but never restore the old chapter/footer.
        if (isSameCursorTarget(this.libraryCursor, cursorSnapshot) && this.libraryCursor) {
            syncExpandedShelf(this.libraryCursor, readyCursor);
            this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
        }
        // Инкрементальное обновление полки в футере (открытый dropdown +
        // бейдж «+N»); сообщения без отрендеренного футера — просто модель.
        this.refreshShelfForMessage(botMsgId, addedCount);
    }

    /**
     * [HOTFIX-11] Инкрементальное обновление секции полки конкретного
     * сообщения (по образцу refreshChapterMapForMessage): НЕ пересоздаёт
     * футер, обновляет только shelf-бейдж и открытый dropdown.
     */
    private refreshShelfForMessage(msgId: string, addedCount: number): void {
        if (!this.libraryUI) return;
        const msgDiv = this.messagesContainer.querySelector(`[data-id="${msgId}"]`) as HTMLElement | null;
        if (!msgDiv) return;
        const footerEl = msgDiv.querySelector('.ai-lib-footer') as HTMLElement | null;
        if (!footerEl) return; // футер ещё не отрендерен — модель уже обновлена
        const msg = this.messages.find(m => m.id === msgId);
        const footer = msg?.libraryFooter ?? this.lastLibraryFooter;
        if (!footer) return;
        this.libraryUI.refreshShelfInFooter(footerEl, footer, msgId, addedCount);
    }

    private async processSendResponse(
        responseContent: string,
        botMsgId: string,
        overrideSysMsg: AIChatMessage | undefined,
        quizTriggered: boolean,
        bookSearchQuery?: string,
    ): Promise<void> {
        const fixedContent = fixBrokenCitations(responseContent, this.lastRoutedSources);
        const botMsg = this.messages.find(m => m.id === botMsgId);
        if (botMsg) { botMsg.content = fixedContent; botMsg.isLoading = false; }
        if (this.isHistoryEnabled) {
            this.apiHistory.push({ role: 'assistant', content: fixedContent });
            // [TAIL-CV-3 FIX] Запоминаем индекс assistant message в apiHistory.
            if (botMsg) botMsg.apiHistoryIdx = this.apiHistory.length - 1;
        }

        // [QoL-4 / notice] Проверить ответ на "не нашёл" + rotation tip.
        if (botMsg) {
            this.checkNotFoundAndAddNotice(botMsgId, fixedContent);
        }

        // [FIX FOOTER] Footer reflects REAL cited source.
        // [FIX audit-10] Skip derive when overrideSysMsg — footer already correct.
        if (this.lastLibraryFooter && !overrideSysMsg) {
            const derivedFooter = deriveFooterFromResponse(fixedContent, this.lastLibraryFooter, this.lastRoutedSources, this.libraryCursor);
            if (derivedFooter) {
                this.lastLibraryFooter = derivedFooter;
            }
        }

        if (botMsg) {
            if (!overrideSysMsg && bookSearchQuery) botMsg.bookSearchQuery = bookSearchQuery;
            if (this.lastLibraryFooter) {
                botMsg.libraryFooter = this.lastLibraryFooter;
            }
            // [overhaul-1] Snapshot context into message for button handlers.
            // [ENRICH-PATCHSET] Также кешируем libraryText + sourceRefs для
            // последующего enrich (collectConversationLibraryContext).
            if (this.libraryCursor) {
                const libraryText = (this as any)._lastLibraryText || '';
                const libraryLabel = (this as any)._lastLibraryLabel
                    || `${this.libraryCursor.bookName} · ${this.libraryCursor.heading}`;
                const sourceRefs = this.lastRoutedSources.map(s => ({ ...s }));
                botMsg.libraryContext = {
                    cursor: structuredClone(this.libraryCursor),
                    sources: sourceRefs,
                    // [ENRICH] Кеш текста для последующего enrich
                    libraryText,
                    sourceRefs,
                    label: libraryLabel,
                    contextParts: this.libraryContextParts
                        ? { ...this.libraryContextParts, slices: [...this.libraryContextParts.slices] }
                        : null,
                };
            }
            this.rerenderMessageRow(botMsgId);

            // [Phase 7 / NEW FEATURE] Detect «хотите, поищу X?» offers in LLM response.
            // Render up to 3 buttons below the message. Click → inject `тема: X` + send.
            try {
                const offers = detectSearchOffers(fixedContent);
                if (offers.length > 0) {
                    const msg = this.messages.find(m => m.id === botMsgId);
                    if (msg) {
                        (msg as any).searchOffers = offers;
                        this.renderSearchOfferButtons(botMsgId, offers);
                    }
                }
            } catch (e) {
                console.warn('[Phase 7] detectSearchOffers failed:', e);
            }

            // [PHASE-2-CHAPTER-MAP] After rendering, subscribe to chapterMap-ready
            // event instead of poll-based retry loop.
            // [SPRINT-4.3] Replaced 5×1.5s retry loop + 3×30s re-check with a
            // single event subscription. buildChapterMapInBackground emits
            // 'chapterMapReady' when done — subscriber updates footer instantly.
            // Safety timeout: if no event in 30s, set chapterMap=[] (stop spinner).
            const cursorSnapshot = this.libraryCursor;
            if (cursorSnapshot) {
                // Check if chapterMap is already set (synchronous build, e.g. wholeChapter).
                if (cursorSnapshot.chapterMap !== undefined && cursorSnapshot.chapterMap !== null) {
                    this.lastLibraryFooter = buildFooterFromCursor(cursorSnapshot);
                    const msg = this.messages.find(m => m.id === botMsgId);
                    if (msg) {
                        msg.libraryFooter = this.lastLibraryFooter;
                        if (msg.libraryContext?.cursor) {
                            msg.libraryContext.cursor.chapterMap = cursorSnapshot.chapterMap;
                        }
                        this.refreshChapterMapForMessage(botMsgId);
                    }
                } else {
                    // chapterMap still building — subscribe to event.
                    this.subscribeChapterMapReady(cursorSnapshot, botMsgId);
                }
            }
        }

        // [FIX Q3] Use the explicit parameter — not this.quizTriggered (which
        // may already be false if finally-block in sendMessage ran first).
        if (quizTriggered) {
            this.handleQuizResponse(fixedContent, botMsgId);
        }
    }

    private async sendMessage(retryContent?: string, retryImage?: string, overrideSysMsg?: AIChatMessage): Promise<void> {
        // [v1.2.1] Create mutable copy for pending whole chapter override.
        let overrideSys = overrideSysMsg;
        // [P0-FIX-2] Capture and reset force-library flag IMMEDIATELY — before any
        // guards or async operations. _forceLibraryModeNext is the "intent" flag
        // set by handleLibraryForceMode; _forceLibThisSend is the "active" flag
        // read by resolveVariablesLocally.
        //
        // This atomic capture-and-reset prevents flag leak via ALL exit paths:
        //   - Guard early-return (isProcessing / topicsGenerating / empty text)
        //   - prepareSendInput exception (before inner try block at line ~3550)
        //   - Normal success (resolveVariablesLocally reads _forceLibThisSend)
        //   - clearConversation (already resets _forceLibraryModeNext, see P0-FIX-5)
        //
        // Without this: if sendMessage early-returns after handleLibraryForceMode
        // set the flag, _forceLibraryModeNext stays true. Next regular send (without
        // force) with {{library}} in template would incorrectly run in force mode.
        this._forceLibThisSend = this._forceLibraryModeNext;
        this._forceLibraryModeNext = false;
        // [PHASE 2-А / Б1] Capture-and-reset ручного RAG-флага — тем же
        // атомарным паттерном (до guards/async), чтобы guard early-return не
        // протекал флагом в следующий send.
        this._forceRagThisSend = this._forceRagNext;
        this._forceRagNext = false;

        // [Stage 6A] Capture-and-reset force-body-search flag — атомарно, до
        // guards и async operations. Паттерн идентичен _forceLibThisSend выше:
        // _forceBodySearchNext — intent flag (set by handleForceDeepSearch);
        // _forceBodySearchThisSend — active flag (read by buildSystemMessage).
        // Атомарный capture-and-reset предотвращает утечку через ВСЕ exit paths:
        // guard early-return, prepareSendInput exception, normal success,
        // clearConversation (сбрасывает _forceBodySearchNext тоже).
        this._forceBodySearchThisSend = this._forceBodySearchNext;
        this._forceBodySearchNext = false;
        // [LIB-DEEP-TOGGLE] Авто-Force Deep Search от тумблера слева от поля ввода.
        // Условия: library mode ВКЛ, тумблер включён, это РЕАЛЬНОЕ сообщение
        // пользователя (не синтетика навигации по библиотеке — overrideSysMsg:
        // «Переключись на главу…» не должна уходить в глубокий поиск).
        // Ручная кнопка в footer (_forceBodySearchNext) имеет приоритет и не
        // затрагивается. fromDeepToggle используется ниже, после guards.
        const fromDeepToggle = !this._forceBodySearchThisSend
            && this._deepSearchArmed && this.librarianOn && !overrideSysMsg;
        if (fromDeepToggle) this._forceBodySearchThisSend = true;

        const text = retryContent ?? this.inputTextArea.value.trim();
        const image = retryImage ?? this.pendingImage;

        // Guards
        if (!text && !image && this.selectedCommand === 'custom' && !overrideSysMsg) return;
        if (this.isProcessing) return;
        if (this.topicsGenerating) { new Notice('Дождитесь окончания генерации тем'); return; }

        const requestedBook = !overrideSysMsg && text ? resolveBookQueryFromApp((this as any).app, text) : { kind: 'none' as const };
        if (requestedBook.kind === 'ambiguous') {
            new Notice(`Найдено несколько заметок с таким именем. Укажите полный путь: ${requestedBook.candidates.map(c => `[[${c.path}]]`).join(', ')}`, 12000);
            return;
        }
        if (requestedBook.kind === 'missing') {
            new Notice(`Заметка книги не найдена: ${requestedBook.reference}`, 8000);
            return;
        }
        if (requestedBook.kind === 'matched' && !requestedBook.query) {
            new Notice('Введите тему перед названием книги.', 6000);
            this.inputTextArea.focus();
            return;
        }
        if (requestedBook.kind === 'matched' && this.isAgentMode) {
            new Notice('Поиск в выбранной книге доступен в обычном режиме чата.', 6000);
            return;
        }
        if (requestedBook.kind === 'matched') {
            this._pendingWholeChapterQuery = null;
            this._pillClickPending = null;
            this._pillClickPage = null;
        }
        // Keep this source identity stable across asynchronous template
        // resolution, note renames and changes to the metadata cache.
        const bookSearch = requestedBook.kind === 'matched' ? requestedBook : undefined;

        const isRetry = !!retryContent;
        // A finished answer may still have a deferred expansion in flight.
        this.cancelChatSearch(false);
        const libStateBeforeRequest = {
            cursor: this.libraryCursor,
            session: this.librarySession,
            footer: this.lastLibraryFooter,
            sources: this.lastRoutedSources,
            parts: this.libraryContextParts,
            lastText: (this as any)._lastLibraryText,
            lastLabel: (this as any)._lastLibraryLabel,
            rawQuestion: this.lastRawQuestion,
            userQuery: this.lastUserQuery,
        };
        const requestController = new AbortController();
        this.activeRequestController = requestController;
        this.activeLibraryRollback = overrideSysMsg ? null : () => this.rollbackLibraryStateAfterAbort(libStateBeforeRequest);
        // [LIB-DEEP-TOGGLE] Адаптация handleForceDeepSearch для авто-режима
        // (guards уже пройдены — состояние можно менять безопасно):
        //   · сбрасываем pinned cursor — глубокий поиск стартует «с чистого листа»,
        //     иначе sticky-курсор мог бы обслужить сообщение без нового gather;
        //   · Notice о длительности (5–15 с, findRareTerms по файлам переводов).
        // Отличия от кнопки в footer: запрос берётся из поля ввода (его и так читает
        // sendMessage), promptForText не нужен; guardBusy/guardDraft не дублируем —
        // у sendMessage свои guards выше.
        if (fromDeepToggle) {
            this.libraryCursor = null;
            new Notice('Глубокий поиск по содержимому PDF… это может занять 5–15 секунд');
        }
        this.quizTriggered = false;
        this.setLoadingState(true);

        const endGroup = DebugLogger.chat.group(`sendMessage() — "${text.slice(0, 60)}"`);
        DebugLogger.chat.info('start', {
            isRetry, isAgentMode: this.isAgentMode, isHistoryEnabled: this.isHistoryEnabled,
            selectedContext: this.selectedContext, selectedCommand: this.selectedCommand,
            selectedModel: this.selectedModel || '(default)',
            activeFile: this.lastActiveFile?.path ?? null, hasImage: !!image,
        });

        // [BUG-G4-2 FIX / 1.3a REGRESSION FIX] Обернуть ВСЁ тело sendMessage
        // после setLoadingState(true) в try/finally. Раньше prepareSendInput
        // был ВНЕ try → при throw isProcessing оставалось true навсегда (soft-lock).
        //
        // [1.3a REGRESSION FIX] botMsgId ОБЯЗАТЕЛЬНО объявляется ДО try-блока,
        // т.к. используется в catch (для updateUIMessage с текстом ошибки).
        // Раньше botMsgId был объявлен внутри try → ReferenceError в catch →
        // бесконечный "Thinking..." без Notice об ошибке.
        //详见: audit-findings 1.3a / 1.3b.
        let botMsgId: string | null = null;
        // [HOTFIX-14 / ABORT-CONTEXT-ROLLBACK] Снапшот библиотечного состояния
        // ДО поисковой фазы запроса. Пользователь, прервавший запрос (кнопка
        // Stop — заметил опечатку в терме и т.п.), ожидает, что СЛЕДУЮЩИЙ поиск
        // начнётся с чистого листа, а не с «прошлого» контекста прерванного
        // запроса. Раньше cursor/session/footer/sources/contextParts, собранные
        // прерванным поиском, оставались активными — новый запрос шёл через
        // intent-разрешение С СТАРЫМ курсором (in-chapter/continuation) и ИИ
        // получал контекст прошлой (опечатанной) выдачи.
        // Откат — только для запросов с СОБСТВЕННОЙ поисковой фазой (без
        // overrideSysMsg: навигация по полке/«Вся глава»/сравнение меняют
        // курсор намеренно — их откатывать нельзя).
        // [CRIT-3 FIX / ВОЛНА 0] Флаг «push в apiHistory выполнен» — объявлен
        // ДО try-блока (как botMsgId выше), чтобы catch видел его независимо
        // от того, в каком месте try произошёл throw. Раньше catch делал
        // безусловный pop(): исключение ДО push (подготовка send-пайплайна)
        // удаляло последнее сообщение ПРЕДЫДУЩЕГО хода — история молча теряла
        // реплику. С флагом pop откатывает только собственный push.
        let historyPushed: AIChatMessage | null = null;
        try {
        // [STREAMLINE-2.17] Prepare user text (command template + variable resolution)
        // [TAIL-CV-1 FIX] lastRawQuestion должен быть установлен ДО prepareSendInput,
        // т.к. resolveVariablesLocally (внутри prepareSendInput) читает this.lastRawQuestion
        // для {{library}} resolution. Раньше assignment был после — library search получал
        // предыдущий вопрос вместо текущего.
        this.lastRawQuestion = text;
        // [FIX deep-search] Save real user query (not auto-generated navigation text).
        // overrideSysMsg is set when sendMessage is called from library navigation
        // (switchToShelfIndex, wholeChapter, etc.) — those generate synthetic user text
        // like "Переключись на главу...". We only save real user queries for deep search.
        if (!overrideSysMsg) {
            this.lastUserQuery = text;
        }
        const prepared = await this.prepareSendInput(text, isRetry, requestController.signal, !!bookSearch);
        checkSearchSignal(requestController.signal);
        if (!prepared) { return; }
        const { rawQuestion, finalUserText } = prepared;
        // Обновляем очищенным rawQuestion (после command template processing).
        this.lastRawQuestion = rawQuestion;
        // [FIX deep-search] Also update lastUserQuery with cleaned rawQuestion
        // (only for real user input, not auto-generated).
        if (!overrideSysMsg) {
            this.lastUserQuery = rawQuestion;
        }

        // Add user message to UI + clear input (skip on retry)
        if (!isRetry) {
            this.addUIMessage('user', finalUserText, image || undefined, false, this.nextMsgId('user'));
            // [TAIL-CV-3 FIX] Запоминаем индекс user message в apiHistory.
            // Используется в retry/edit для корректной truncation.
            const userMsgIdx = this.isHistoryEnabled ? this.apiHistory.length : 0;
            const userMsgObj = this.messages[this.messages.length - 1];
            if (userMsgObj) userMsgObj.apiHistoryIdx = userMsgIdx;
            this.inputTextArea.value = '';
            this.inputTextArea.style.height = 'auto';
            this.pendingImage = null;
            this.imagePreviewContainer.hide();
            this.imagePreviewContainer.empty();
            this.commandDropdown.value = 'custom';
            this.selectedCommand = 'custom';
            this.updateInputPlaceholder();
        }

        botMsgId = this.nextMsgId('assistant');
        // [v1.2.2] Two-phase loading text: "Ищу информацию..." during library/RAG
        // search phase, "Генерирую ответ..." during LLM generation phase.
        // Lets user distinguish retrieval from generation.
        this.addUIMessage('assistant', 'Ищу информацию...', undefined, true, botMsgId);
        // [BUG-27 FIX] Track the active bot message ID to guard against
        // stale-result corruption after Stop+new-send sequence.
        this.activeBotMsgId = botMsgId;

        // [BUG-G4-2 FIX] Убран отдельный try — теперь ВСЁ тело в одном try/finally.
            // [STREAMLINE-2.18] Initialize/update system prompt head
            await this.buildApiHistoryHead();
            checkSearchSignal(requestController.signal);

            // Build user message + messagesToSend
            // [D7] Маркер [Image Attached] остаётся как ДОПОЛНЕНИЕ к реальной
            // картинке (не замена, как раньше): сам base64 уходит в LLM через
            // opts.image → attachImage. Модели без vision получают хоть текстовый
            // контекст, vision-модели — и маркер, и картинку.
            const imgSuffix = image ? '\n\n[Image Attached]' : '';
            const userMsg: AIChatMessage = { role: 'user', content: finalUserText + imgSuffix };

            let messagesToSend: AIChatMessage[] = [];
            if (this.isHistoryEnabled) {
                if (!isRetry) { this.apiHistory.push(userMsg); historyPushed = userMsg; }
                messagesToSend = [...this.apiHistory];
            } else {
                messagesToSend = [this.apiHistory[0] ?? this.buildStableSystemMessage(), userMsg];
            }

            // [STREAMLINE-2.19] Build and inject system message
            // [v1.2.1 / D18 rework] If pending whole chapter with query flag is set,
            // load the chapter NOW (after user typed their question and hit send),
            // then build a whole-chapter system message with the user's question.
            if (this._pendingWholeChapterQuery) {
                const pending = this._pendingWholeChapterQuery;
                this._pendingWholeChapterQuery = null; // clear immediately (anti-leak)
                try {
                    const cursor = this.libraryCursor;
                    const lr = this.plugin.libraryRetriever;
                    if (cursor && lr) {
                        const bundle = await lr.gatherChapterSummary(cursor, { pageMaxChars: this.pageMaxChars });
                        checkSearchSignal(requestController.signal);
                        if (bundle && bundle.hits?.length) {
                            // [HYBRID-CONTEXT] Mark cursor as chapter loaded in history.
                            // gatherChapterSummary уже устанавливает viewedPages и
                            // chapterLoadedInHistory на bundle.cursor (см. LibraryRetriever.ts),
                            // но здесь явно страхуемся на случай если cursor вернулся без полей.
                            this.libraryCursor = bundle.cursor
                                ? {
                                    ...bundle.cursor,
                                    chapterLoadedInHistory: bundle.cursor.chapterLoadedInHistory ?? true,
                                    viewedPages: bundle.cursor.viewedPages ?? [...(bundle.cursor.availablePages ?? [])].sort((a, b) => a - b),
                                }
                                : null;
                            if (bundle.cursor) {
                                this.lastLibraryFooter = buildFooterFromCursor(bundle.cursor);
                            }
                            this.applyBundleNavStatusToFooter(bundle);
                            this.updateLastLibraryContext(bundle, `Whole chapter with user query: ${rawQuestion.slice(0, 60)}`);
                            // Build whole chapter system message with user's question
                            const chapterText = lr.asGroundingText(bundle, this.contextMaxChars);
                            const heading = bundle.hits[0]?.heading ?? pending.heading;
                            const bookName = bundle.hits[0]?.noteName ?? '';
                            const userText = `Открой главу «${heading}» книги «${bookName}» и ответь: ${rawQuestion}`;
                            const sysMsg = this.libraryNavigator?.buildLibrarySummarySystemMessage?.(
                                chapterText, userText, undefined, bundle.cursor ?? undefined,
                            );
                            if (sysMsg) {
                                this.inputTextArea.value = userText;
                                overrideSys = sysMsg;
                            }
                        }
                    }
                } catch (e) {
                    if (isSearchCancelled(e) || requestController.signal.aborted) throw e;
                    console.error('[sendMessage] pending whole chapter load failed:', e);
                }
            }

            await this.buildSystemMessageForSend(rawQuestion, overrideSys, messagesToSend, requestController.signal, requestedBook);
            checkSearchSignal(requestController.signal);

            // [HOTFIX-11 / Ф3] Подписка на фоновую подгрузку расширенного пасса:
            // The background task may be scheduled but not yet running, so
            // neither activeExpansionCursorId nor replay proves it exists.
            // Subscribe for every library cursor; the next send/close removes it.
            {
                const lr = this.plugin.libraryRetriever as any;
                if (this.libraryCursor && botMsgId && lr?.onExpansionReady) {
                    this.subscribeExpansionReady(this.libraryCursor, botMsgId);
                }
                if (this.libraryCursor && this.libraryCursor.chapterMap == null
                    && this.libraryCursor.availablePages?.length > 1) {
                    // Continuing an existing chapter cancels the previous
                    // turn's work; restart its unfinished map for this turn.
                    void lr?.buildChapterMapInBackground?.(this.libraryCursor, requestController.signal);
                }
            }

            // [v1.2.2] Search phase complete — switch loading text to "Генерирую ответ..."
            this.updateUIMessage(botMsgId, 'Генерирую ответ...', true);

            // Budget messages
            // [v7/C6] Dynamic budget based on provider's context window.
            // [v8/FIX-B] History budget = SOFT cap. User's CHAT_HISTORY_CHAR_BUDGET
            // (48000) используется как is — provider-эвристика только WARNING.
            // History budget менее критичен чем library — если history обрежется,
            // потеряются старые turns, но не текущий контекст. Поэтому оставляем
            // мягкий cap: берём min(userBudget, providerSafe), но user может
            // увеличить userBudget через CHAT_HISTORY_CHAR_BUDGET если захочет.
            // (Это internal constant, не setting — но если нужно, можно вынести
            // в settings.)
            const historyBudget = getSafeChatHistoryChars(
                this.plugin.settings.apiProvider,
                CHAT_HISTORY_CHAR_BUDGET
            );
            const beforeBudget = messagesToSend.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
            messagesToSend = budgetMessages(messagesToSend, historyBudget);
            const afterBudget = messagesToSend.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
            DebugLogger.chat.debug('messagesToSend prepared', {
                count: messagesToSend.length, totalChars: afterBudget,
                budget: historyBudget, trimmed: beforeBudget - afterBudget,
                roles: messagesToSend.map(m => m.role),
            });

            // Call AI
            DebugLogger.chat.info('calling AI', {
                mode: this.isAgentMode ? 'agent' : 'standard',
                model: this.selectedModel || '(default)',
                messagesCount: messagesToSend.length, totalChars: afterBudget,
            });

            // [CHAT-P0-1 FIX → D8 / audit F13] AbortController создаётся и его
            // signal ПЕРЕДАЁТСЯ в processUserRequest (opts.signal — обработчик
            // вшит в AgentManager со времён V6, но до сих пор сюда не передавался:
            // кнопка Stop фактически не отменяла LLM-запрос, а комментарий врал).
            // [D7 / audit F16] image — base64 текущего хода; attachImage в callLLM
            // доставляет его в LLM по формату kind'а (раньше — только текстовый
            // маркер '[Image Attached]').
            const aiT0 = Date.now();
            const responseContent = await this.plugin.agentManager.processUserRequest(
                this.isAgentMode ? 'agent' : 'standard',
                messagesToSend,
                bookSearch ? null : this.lastActiveFile,
                this.selectedModel,
                (partialResponse) => {
                    // [v1.2 / Phase 12.1 / A4 / Q1] Buffer streaming — do NOT
                    // update DOM on each partial. Show "thinking..." indicator
                    // (already set via isLoading=true on the bot message) until
                    // the full response arrives. This gives a clean UX: user
                    // sees "thinking..." then the complete answer appears.
                    //
                    // The partial callback is still called by AgentManager (it
                    // may emit chunks internally), but we intentionally ignore
                    // them here. The full response is returned as the resolved
                    // value of the Promise (responseContent below).
                    //
                    // Cancel/abort still works: if user clicks Stop, the
                    // AbortController fires, processUserRequest rejects, and
                    // we fall into the catch block.
                },
                {
                    signal: requestController.signal,
                    image: image || undefined,
                }
            );
            checkSearchSignal(requestController.signal);
            DebugLogger.chat.info('AI response received', {
                responseChars: responseContent?.length ?? 0,
                aiDurationMs: Date.now() - aiT0,
            });

            // [STREAMLINE-2.20] Process response
            // [BUG-27 FIX] Check both isProcessing AND activeBotMsgId — if the
            // user clicked Stop then immediately sent a new message, isProcessing
            // would be true again (from the new send), but botMsgId !== activeBotMsgId
            // means this response is STALE and must be discarded.
            if (this.isProcessing && botMsgId === this.activeBotMsgId) {
                // [FIX Q3] Pass quizTriggered explicitly — capture BEFORE the
                // finally block resets it to false. We read this.quizTriggered
                // here (still true at this point) and pass as parameter.
                await this.processSendResponse(responseContent, botMsgId, overrideSysMsg, this.quizTriggered, bookSearch?.query);
            } else {
                this.updateUIMessage(botMsgId, '_Stopped by user._', false);
            }

        } catch (error: any) {
            const msg = error?.message || String(error);
            const isCancelled = requestController.signal.aborted || isSearchCancelled(error) || /cancelled|aborted/i.test(msg);
            // [1.3a REGRESSION FIX] Guard botMsgId (он может быть null, если
            // exception произошёл ДО создания assistant message — например, в
            // prepareSendInput). Также оборачиваем updateUIMessage/apiHistory.pop
            // в собственный try/catch, чтобы ошибка в recovery-коде не маскировала
            // исходную ошибку (как было с ReferenceError: botMsgId is not defined).
            try {
                if (botMsgId && this.activeRequestController === requestController) {
                    if (isCancelled) {
                        this.updateUIMessage(botMsgId, '_Остановлено пользователем._', false);
                        // [HOTFIX-14 / ABORT-CONTEXT-ROLLBACK] Прерванный запрос
                        // не должен «протекать» в следующий: откатываем
                        // библиотечное состояние к снимку ДО поисковой фазы.
                        // Прерывается только генерация ответа — сам поиск уже
                        // отработал, но его результат принадлежит ОТМЕНЁННОМУ
                        // обмену (apiHistory уже pop'нут выше по catch-ветке).
                        if (!overrideSysMsg) this.activeLibraryRollback?.();
                    } else {
                        // [v1.2 / Phase 12.2 / A5] Inline error + retry button.
                        // Show error message + a "🔄 Повторить" button that
                        // re-sends the original user message.
                        this.updateUIMessage(botMsgId, `**⚠ Ошибка:** ${msg}\n\n*Нажмите «Повторить» для повторной отправки.*`, false);
                        // Add retry button to the message
                        const msgDiv = this.messagesContainer.querySelector(`[data-id="${botMsgId}"]`);
                        if (msgDiv) {
                            const contentDiv = msgDiv.querySelector('.ai-msg-content');
                            if (contentDiv && !contentDiv.querySelector('.ai-msg-error-retry')) {
                                const retryBtn = contentDiv.createEl('button', {
                                    cls: 'ai-msg-error-retry nai-btn is-cta',
                                    text: '🔄 Повторить',
                                });
                                retryBtn.style.marginTop = '8px';
                                retryBtn.onclick = () => {
                                    // Find the original user message that triggered this
                                    const botIdx = this.messages.findIndex(m => m.id === botMsgId);
                                    if (botIdx > 0) {
                                        const userMsg = this.messages[botIdx - 1];
                                        if (userMsg && userMsg.role === 'user') {
                                            // Remove the error message + retry button
                                            this.removeMessagesFrom(botIdx);
                                            // Re-send the original user text
                                            this.inputTextArea.value = userMsg.content;
                                            void this.sendMessage();
                                        }
                                    }
                                };
                            }
                        }
                    }
                }
            } catch (innerErr) {
                console.error('[sendMessage] failed to update bot message with error text:', innerErr);
            }
            if (!isCancelled) new Notice("AI Error: " + msg);
            // [CRIT-3 FIX / ВОЛНА 0] pop только если push этого хода выполнен
            // (раньше — безусловно: throw до push удалял чужую реплику).
            if (historyPushed) {
                const index = this.apiHistory.indexOf(historyPushed);
                if (index >= 0) this.apiHistory.splice(index, 1);
            }
        } finally {
            if (this.activeRequestController === requestController) {
            this.setLoadingState(false);
            this.updateContextIndicator();
            this.quizTriggered = false;
            // [CHAT-P0-1 FIX] Clear activeRequestController — request completed or aborted.
            this.activeRequestController = null;
            this.activeLibraryRollback = null;
            // [BUG-27 FIX] Clear activeBotMsgId ONLY if it still belongs to
            // this sendMessage call. In the Stop+new-send race, msg1's finally
            // block may run AFTER msg2 has already set activeBotMsgId='msg2'.
            // Clearing it unconditionally would break msg2's stale-response guard.
            if (botMsgId && this.activeBotMsgId === botMsgId) {
                this.activeBotMsgId = null;
            }
            // [PR-22 / Q32] Anti-leak: clear _pillClickPending. Normal path
            // (buildSystemMessageForSend) already captures-and-resets, but
            // finally-block is safety net for early returns / exceptions
            // after the flag was set but before buildSystemMessageForSend ran.
            this._pillClickPending = null;
            // [Phase 4.5b / R8 FIX] Also clear _pillClickPage.
            this._pillClickPage = null;
            // [v1.2.1] Anti-leak: clear pending whole chapter query flag.
            this._pendingWholeChapterQuery = null;
            // Normal path (buildSystemMessage Path 3 apply at line ~4142) already
            // resets, but finally-block is safety net for early returns / exceptions
            // after the buffer was captured (line ~3143) but before Path 3 apply ran.
            // Without this, stale previous-mains leak to the next send →
            // additionalConcepts polluted → coverage scoring distorted.
            this._previousMainForTransfer = null;
            }
            endGroup();
        }
    }

    // =========================================================================
    //  {{quiz}} RESPONSE HANDLER
    // =========================================================================

    private handleQuizResponse(aiResponse: string, botMsgId: string): void {
        const cards = parseCards(aiResponse);

        if (cards.length > 0) {
            launchQuizFromText(this.app, aiResponse);

            const msg = this.messages.find(m => m.id === botMsgId);
            if (msg) {
                msg.quizAvailable = true;
                this.addQuizActionButton(botMsgId, aiResponse);
            }

            new Notice(`Quiz started with ${cards.length} question${cards.length > 1 ? 's' : ''}!`);
        } else {
            new Notice('AI response did not contain valid quiz format. You can try again with clearer instructions.', 5000);

            // [FIX Q16] Previously this still added `quizAvailable = true` and a
            // "Start Quiz" button — but clicking it would re-parse the SAME
            // aiResponse, get 0 cards again, and show the SAME notice. Useless
            // cycle. Now: do NOT add the button when there's nothing to launch.
            // The Notice above is enough feedback.
        }
    }

    private addQuizActionButton(msgId: string, quizText: string): void {
        const msgDiv = this.messagesContainer.querySelector(`[data-id="${msgId}"]`);
        if (!msgDiv) return;

        const actionsDiv = msgDiv.querySelector('.ai-msg-actions');
        if (!actionsDiv) return;

        if (actionsDiv.querySelector('.quiz-action-btn')) return;

        const quizBtn = actionsDiv.createEl('button', {
            cls: 'msg-action-btn quiz-action-btn',
            attr: { title: 'Start Quiz' }
        });
        setIcon(quizBtn, 'brain-circuit');
        quizBtn.onclick = () => {
            launchQuizFromText(this.app, quizText);
        };
    }

    // =========================================================================
    //  HELPERS (Context, System Prompt, Actions)
    // =========================================================================

    /**
     * [PR-4] Инициализация стабильной головы системного промпта в apiHistory.
     *
     * В apiHistory[0] хранится ТОЛЬКО стабильная голова (персона + правила) —
     * без контекста. Контекст (волатильный хвост) добавляется в отправляемую
     * копию (messagesToSend[0]) на каждом ходу через buildSystemMessage.
     *
     * Преимущества:
     *   • Голова кэшируется провайдером (prompt caching) — экономия токенов.
     *   • apiHistory остаётся компактной (контекст не дублируется на каждом ходу).
     *   • Смена файла/PDF-страницы mid-conversation не требует инвалидации lock.
     *   • Lock-механика (lockedContextFile/lockedContextContent) больше не нужна.
     */
    private async initializeSystemPrompt() {
        const msg = this.buildStableSystemMessage();
        if (this.isHistoryEnabled) this.apiHistory.push(msg);
    }

    /**
     * [PR-4] Стабильная голова системного промпта: персона + memory-line + правила.
     * НЕ зависит от per-turn контекста — побайтово одинакова между ходами, пока
     * persona/mode не изменились. Кэшируется провайдером.
     *
     * [v6] sources НЕ передаём — buildStableHead их не использует, передача — dead code.
     *
     * [REFACTOR] Pure content assembly lives in
     * ChatViewSystemPrompts.buildStableSystemMessageContent. This class
     * method is a thin wrapper that supplies `this.*` state.
     */
    private buildStableSystemMessage(): AIChatMessage {
        const opts = this.makeGroundingOpts('', '');
        return buildStableSystemMessageContent(opts, this.promptTemplates);
    }

    /**
     * [PR-4] Полный системный промпт для текущего хода: стабильная голова +
     * волатильный хвост (контекст, собранный ContextAssembler-ом).
     *
     * Вызывает ContextAssembler.assemble с СЫРЫМ вопросом (не finalUserText) —
     * шаблон команды больше не загрязняет ретрив.
     *
     * Обновляет lastRoutedSources непустыми, raw-процитированными источниками.
     */
    private async buildSystemMessage(rawQuestion: string, signal?: AbortSignal,
        bookScope?: { outlinePath: string; bookName: string }): Promise<AIChatMessage> {
        // [v12-librarian] librarySearch доступен только если librarianEnabled=true.
        // [v1.2 / Phase 10.3 / D12] Merged librarianEnabled + librarySearch into
        // one toggle. Previously: librarySearchEnabled = librarianEnabled && librarySearch.
        // Now: librarySearchEnabled = librarianEnabled (librarySearch removed from UI,
        // kept in storage as orphan for backward compat).
        const librarianEnabled = this.librarianOn;
        const librarySearchEnabled = librarianEnabled;
        // Авто-режим «библиотека»: ключевые слова в вопросе → форсируем global scope.
        const libIntent = this.detectLibraryIntent(rawQuestion || '');
        // [DEEP v3] Авто-deepMode для предметных запросов: «саркоид лошадей» → deep.
        // Прежний код требовал явного «в библиотеке» для deep mode. Теперь любой
        // предметный запрос (без continuation-триггеров) запускает deep.
        const isSubject = this.detectSubjectQuery(rawQuestion || '');

        // [ВОЛНА 13 / TOPIC-FULLFIX · F-1] `тема: X` — полный захват темы.
        // Прежний [v5]-регекс с ленивым (.+?) и опциональным хвостом резал
        // многословную тему по первому слову: «тема: инородное тело желудка»
        // → explicitTheme «инородное» (forceTerms/extraTerms), концепты — из
        // «тело желудка»; ломались forceTerms/mainConcept/расширенные пассы/
        // rescue (аудит topics-pipeline §4, P-B1). Продьюсеры префикса
        // (handleTopicClickSearch / handleSearchOfferClick) кладут топик
        // целиком; split-сценарий «тема: <заметка> <вопрос>» /-командой больше
        // не производится. Полный топик — и в концепты, и в поиск, как
        // задокументировано в [A3 FIX] ниже и в докблоке
        // LibraryGatherOptions.forceSearchTerms.
        const themeMatch = rawQuestion.match(/^тема:\s+(.+)$/i);
        let explicitTheme: string | null = null;
        let questionForRetrieve = rawQuestion;
        if (themeMatch) {
            explicitTheme = themeMatch[1].trim();
            questionForRetrieve = explicitTheme;
        }

        // [S7-streamline] isContinuation и libraryCursor больше не передаём в
        // AssemblerState — ContextAssembler их не читает (после a2). Continuation
        // обрабатывается в sendMessage до вызова assemble.
        const intent = resolveIntent(questionForRetrieve, this.makeIntentCtx());

        const state: AssemblerState = {
            signal,
            libraryCancellationKey: this.librarySearchChannel,
            rawQuestion: questionForRetrieve,
            activeFile: this.lastActiveFile,
            activeView: this.lastActiveFileView,
            selection: this.getEditorSelection(),
            selectedContext: this.selectedContext as AssemblerState['selectedContext'],
            selectedScope: this.selectedScope,
            anchorFile: this.lastActiveFile,
            bookScope,
            // [G2] Разделение forceGlobal.
            forceGlobalLibrary: libIntent || isSubject || !!explicitTheme,
            forceGlobalRag: libIntent,  // только при явном library intent
            // [PHASE 2-А / Б1] Ручной RAG — «явный спрос» кнопкой. Единственные
            // два способа запустить RAG-стейдж: этот флаг и forceGlobalRag выше.
            ragManual: this._forceRagThisSend === true,
            retrievalEnabled: (librarySearchEnabled || !!bookScope) && !this.isAgentMode,
            // [DEEP] deepMode для стандартного чата:
            //   - При library-intent (явное «в библиотеке»), или
            //   - При предметном запросе (существительное, не continuation).
            //   - [v5→13] При явной теме «тема: X» (pills тем / search offers).
            libraryDeepMode: !!bookScope || libIntent || isSubject || !!explicitTheme,
            // [v5] Явная тема — передаётся как extraTerms.
            libraryExtraTerms: explicitTheme ? [explicitTheme.toLowerCase()] : undefined,
            // [A3 FIX] libraryForceSearchTerms — для `тема: X` передаём полный текст topic
            // + individual tokens (≥3 chars) как force search terms, минуя classification.
            // Без этого Phase 1 ищет только Class-1 концепты — "инородного тела" классифицируется
            // как generic (adjective ending) и не ищется. С forceTerms Phase 1 найдёт главу
            // "Инородные тела желудка" по "инородного" (stem match).
            libraryForceSearchTerms: explicitTheme
                ? [explicitTheme.toLowerCase(), ...explicitTheme.toLowerCase().split(/\s+/).filter(t => t.length >= 3)]
                : undefined,
            // [P0-FIX-18] Пробрасываем forceLibraryMode в ContextAssembler.
            // Раньше этот флаг работал только для {{library}} placeholder path
            // (через resolveVariablesLocally). Основной путь library search
            // (через ContextAssembler) его НЕ получал — кнопка «Force Library»
            // была no-op для большинства пользователей.
            // Теперь: _forceLibThisSend (captured at sendMessage start) →
            // AssemblerState.forceLibraryMode → runLibraryStage → lr.gather.
            forceLibraryMode: this._forceLibThisSend === true,
            // [Stage 6A] Пробрасываем forceBodySearch в ContextAssembler.
            // _forceBodySearchThisSend (captured at sendMessage start) →
            // AssemblerState.forceBodySearch → runLibraryStage → lr.gather.
            // Кнопка «🔍 Force Deep Search» пропускает Phase 1 (library search
            // по outline notes) и сразу уходит в tryBodyFallback (поиск по
            // полному тексту переводов PDF).
            forceBodySearch: this._forceBodySearchThisSend === true,
        };
        const assembled = await this.contextAssembler.assemble(state);
        checkSearchSignal(signal);
        const incompleteNotice = searchIncompleteNotice(assembled.searchIncomplete);
        if (incompleteNotice) new Notice(incompleteNotice, 6000);

        // [P0-FIX-20] Notice при переходе на body search или Obsidian search.
        // Раньше Notice показывался только для {{library}} placeholder path
        // (в resolveVariablesLocally). Основной путь (ContextAssembler) его
        // НЕ показывал — пользователь не знал, что сработал body fallback.
        if (assembled.searchPath === 'body') {
            new Notice(
                'Источник найден в содержимом переводов. Дополнительные результаты могут подгружаться.',
                4000
            );
        } else if (assembled.searchPath === 'obsidian') {
            new Notice(
                assembled.searchIncomplete
                    ? 'Поиск также проверил заметки хранилища; часть источников остаётся непроверенной.'
                    : 'Термин не найден ни в оглавлениях, ни в переводах PDF. Поиск по заметкам vault завершён.',
                4000
            );
        }

        // [FIX CV-1] Заменяем 3 ручных обновления (lastRoutedSources, lastLibraryFooter,
        // libraryCursor) на единый вызов updateSessionFromAssembled. Это закрывает
        // CV-1: единый сайт обновления state вместо 3 разрозненных.
        // Helper сам обрабатывает: coverage='empty' → reset; cursor → active state;
        // firstHit без cursor → simple state; иначе → reset footer.
        this.librarySession = updateSessionFromAssembled(this.librarySession, assembled);
        // lastRoutedSources синхронизируем с librarySession.sources.
        this.lastRoutedSources = this.librarySession.sources;

        // [Spec A2] Notice если additional word не найден в главе
        if ((assembled as any).additionalNotFound || (this.libraryCursor as any)?.additionalNotFound) {
            const addTerms = this.libraryCursor?.additionalConcepts
                ?.flatMap(c => c.terms).slice(0, 3).join(', ') ?? '';
            new Notice(
                `Тема "${addTerms}" не найдена в этой главе. ` +
                `Попробуйте выбрать другую книгу на полке (📚) или загрузить «Вся глава» (📖).`,
                6000
            );
            // Clean up flag from cursor to avoid repeat Notices
            if (this.libraryCursor) {
                delete (this.libraryCursor as any).additionalNotFound;
            }
        }

        // [PR-18 / PHASE-1] Previous mainConcept transfer.
        //
        // Если buildSystemMessageForSend захватил _previousMainForTransfer (при
        // detectNewSearchQuery reset) — переносим старые mains в новый cursor's
        // additionalConcepts (с isPrevious: true marker). Лимит: 3 previous
        // mains FIFO + 2 новых additional → slice(0, 5).
        //
        // Условия:
        //   1. _previousMainForTransfer !== null (захват произошёл в buildSystemMessageForSend)
        //   2. Новый cursor существует (assembled.coverage === 'grounded' с cursor)
        //   3. Новый cursor.mainConcept существует (Q23 migration: undefined → skip)
        //   4. Старый main concept действительно изменился — если newMain содержит
        //      все oldMain по source → нечего переносить (тот же поиск, no-op)
        //
        // После применения footer перестраивается (buildFooterFromCursor), т.к.
        // additionalConcepts изменились — footer cursor ref должен быть актуальным.
        if (this._previousMainForTransfer && this.libraryCursor?.mainConcept) {
            const previousMain = this._previousMainForTransfer;
            const newMain = this.libraryCursor.mainConcept;
            const newMainSources = newMain.map(c => c.source);
            // Найти oldMain, которых НЕТ в newMain (по source).
            const oldMainNotInNew = previousMain.filter(c => !newMainSources.includes(c.source));
            if (oldMainNotInNew.length > 0) {
                // Перенести старые mains в additionalConcepts с isPrevious: true.
                // Лимит 3 previous mains (FIFO — берём первые 3, т.к. previousMain
                // уже в порядке давности: последний reset добавил свежие в начало).
                const previousEntries = oldMainNotInNew.slice(0, 3).map(c => ({
                    ...c,
                    isPrevious: true,
                }));
                // Объединить с существующими additionalConcepts (если есть),
                // ограничить 5 (3 previous + 2 new additional).
                const existingAdditional = this.libraryCursor.additionalConcepts ?? [];
                // [BUG-G4-12 FIX] Dedup by source before slice.
                const seenSources = new Set<string>();
                const mergedAdditional = [...previousEntries, ...existingAdditional]
                    .filter(c => {
                        const key = c.source || JSON.stringify(c);
                        if (seenSources.has(key)) return false;
                        seenSources.add(key);
                        return true;
                    })
                    .slice(0, 5);
                const updatedCursor: LibraryCursor = {
                    ...this.libraryCursor,
                    additionalConcepts: mergedAdditional,
                };
                this.libraryCursor = updatedCursor;
                // Footer rebuild — cursor ref изменился, footer должен быть
                // построен из нового cursor (footer.cursor embeds the cursor ref).
                this.lastLibraryFooter = buildFooterFromCursor(updatedCursor);
                DebugLogger.chat.info('[PR-18] transferred previous mainConcept to additionalConcepts', {
                    previousMainsTransferred: previousEntries.map(c => c.source),
                    newMainConcepts: newMain.map(c => c.source),
                    newAdditionalConcepts: mergedAdditional.map(c => ({
                        source: c.source,
                        isPrevious: c.isPrevious === true,
                    })),
                });
            } else {
                DebugLogger.chat.debug('[PR-18] no previous mains to transfer (all old mains are in new mainConcept)', {
                    previousMainSources: previousMain.map(c => c.source),
                    newMainSources,
                });
            }
        }
        // [PR-18 / PHASE-1] Reset transient buffer после применения (или skip).
        // ВАЖНО: reset должен происходить ВСЕГДА — даже если transfer не сработал
        // (например, новый cursor без mainConcept). Иначе _previousMainForTransfer
        // утечёт в следующий sendMessage и применится к неправильному cursor'у.
        // Паттерн такой же как _forceLibraryModeNext reset в sendMessage.
        this._previousMainForTransfer = null;

        // [ENRICH-PATCHSET] Кешируем libraryText + label для последующего enrich.
        // Используем assembled.contextText — это уже готовый grounding text.
        if (assembled.coverage === 'grounded' && assembled.contextText) {
            (this as any)._lastLibraryText = assembled.contextText;
            (this as any)._lastLibraryLabel = assembled.sourceName;
        } else {
            (this as any)._lastLibraryText = '';
            (this as any)._lastLibraryLabel = '';
        }
        // [a1] Свежий обычный ход отменяет overflow-части — это новый поиск, не
        // продолжение summary/compare.
        this.libraryContextParts = null;

        const opts = this.makeGroundingOpts(
            assembled.contextText,
            assembled.sourceName,
            assembled.sources,
        );
        // [PHASE 1 / prompt-system] assembleTagRoutedSystemMessage добавляет доменные модули
        // (фармакология, гистопатология и т.д.) на основе тегов cursor'а и запроса.
        const useVolatileTail = assembled.coverage === 'grounded';
        const message = this.assembleTagRoutedSystemMessage(opts, useVolatileTail);
        if (assembled.searchIncomplete) {
            message.content += '\n\n[Поиск по библиотеке охватил не все источники. Не делай вывод об отсутствии материала во всей библиотеке.]';
        }
        if (bookScope) {
            message.content += `\n\n[По запросу пользователя поиск ограничен книгой «${bookScope.bookName}». Используй для ответа только найденные в ней фрагменты. Не используй знания из других источников и не приписывай книге сведения без подтверждения.]`;
            if (assembled.searchIncomplete) message.content += `\n[Причина неполноты: ${searchIncompleteNotice(assembled.searchIncomplete)}]`;
            if (assembled.coverage !== 'grounded') {
                message.content += assembled.searchIncomplete
                    ? '\n[Поиск в этой книге не завершён. Сообщи об ограничении и не утверждай, что материала в книге нет.]'
                    : '\n[Проверенные фрагменты по запросу в этой книге не найдены. Сообщи об этом и не выдумывай содержание книги.]';
            }
        }
        return message;
    }

    // =========================================================================
    //  CONTEXT TEXT RESOLUTION — PDF-AWARE (via Translation Plugin Engine)
    // =========================================================================

    /**
     * Resolves the active context text based on the selected context type.
     * PDF files resolve via the translation plugin's engine (pdfToMdMap +
     * parseMarkdownOverlay), ensuring only verified translation files are used
     * and content is extracted using the same parser as the overlay renderer.
     */
    /**
     * Returns the current selection from the active markdown editor.
     *
     * Chat lives in its own leaf, so when the user focuses the chat pane the
     * "active" leaf becomes the chat — but the markdown editor keeps its
     * selection (just visually blurred). We read it from the last active file
     * view (tracked by detectContext/handleLeafChange), falling back to the
     * live active MarkdownView, and only then to the DOM selection (which
     * covers text selected inside a PDF or other non-editor view).
     */
    private getEditorSelection(): string {
        const view = this.lastActiveFileView;
        if (view instanceof MarkdownView) {
            const sel = view.editor.getSelection();
            if (sel) return sel;
        }

        const activeMd = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (activeMd) {
            const sel = activeMd.editor.getSelection();
            if (sel) return sel;
        }

        return window.getSelection()?.toString() || '';
    }

    private async getActiveContextText(type: 'selection' | 'content' | 'library'): Promise<string> {
        // [PR-4] Этот метод теперь используется ТОЛЬКО для {{content}}-плейсхолдера
        // в resolveVariablesLocally. Сборка контекста для системного промпта
        // переехала в ContextAssembler.assemble.
        //
        // 'library' → активную заметку НЕ инжектим: это режим поиска, контекст
        // собирается per-turn ассемблером (library → mentions → rag).
        if (type === 'library') return '';

        if (type === 'selection') {
            // Read the selection from the active editor (covers the common case
            // where the user selected text in a note then focused the chat pane).
            const sel = this.getEditorSelection();
            if (sel) {
                this.lastRoutedSources = this.lastActiveFile ? [{ path: this.lastActiveFile.path }] : [];
                return sel;
            }
            // Nothing selected → fall back to the full note content.
            return this.getActiveContextText('content');
        }

        // 'content' → Phase 2 router. Ambient (no query) preserves prior behaviour:
        // notes resolve to the whole file, PDFs to the current translated page.
        // It also populates lastRoutedSources for Phase-3 citations.
        const state: RouterState = {
            activeFile:    this.lastActiveFile,
            activeView:    this.lastActiveFileView,
            selection:     '',
            scopeOverride: this.selectedScope ?? 'auto',
        };
        const routed = await this.contextRouter.resolve(null, state);
        this.lastRoutedSources = routed.sources;
        return routed.contextText;
    }

    // ── Companion quick controls (header button → menu) ──────────────────────

    private getCompanionCfg(): CompanionSettings {
        const s = this.plugin.settings as any;
        if (!s.companion) s.companion = { ...DEFAULT_COMPANION_SETTINGS };
        return s.companion as CompanionSettings;
    }

    /**
     * [LIB-DEEP-TOGGLE] Клик по левой кнопке поля ввода.
     * library mode ВКЛ → переключить авто-Force Deep Search;
     * library mode ВЫКЛ → прежнее поведение (вложение изображения).
     */
    private onInputActionClick(): void {
        if (!this.librarianOn) {
            this.handleImageAttachment();
            return;
        }
        this._deepSearchArmed = !this._deepSearchArmed;
        this.updateInputActionBtn();
        new Notice(this._deepSearchArmed
            ? 'Глубокий поиск ВКЛ: каждое сообщение будет искать по полному тексту PDF (5–15 с). Повторный клик — выключить'
            : 'Глубокий поиск выкл');
    }

    /**
     * [LIB-DEEP-TOGGLE] Синхронизировать вид левой кнопки поля ввода с library
     * mode: иконка (paperclip ↔ telescope), подсказка и подсветка is-active.
     * Идемпотентен; вызывается из updateCompanionBtn / applyAtticVisibility /
     * buildInputArea. Сам флаг _deepSearchArmed при выходе из library mode НЕ
     * сбрасывается (вернёмся в library mode — состояние сохранится), но в
     * sendMessage он учитывается только при librarianOn.
     */
    private updateInputActionBtn(): void {
        const btn = this.attachBtn;
        if (!btn) return;
        const libMode = this.librarianOn;
        const mode = libMode ? 'deep' : 'attach';
        // Не перерисовываем SVG без нужды (вызывается часто).
        if (btn.dataset.mode !== mode) {
            btn.dataset.mode = mode;
            setIcon(btn, libMode ? 'telescope' : 'paperclip');
        }
        const armed = libMode && this._deepSearchArmed;
        btn.toggleClass('is-active', armed);
        btn.setAttribute('aria-label', libMode
            ? (armed
                ? 'Глубокий поиск: ВКЛ (каждое сообщение — поиск по полному тексту PDF, 5–15 с). Клик — выключить'
                : 'Глубокий поиск: выкл. Клик — включить авто-Force Deep Search для отправляемых сообщений')
            : 'Прикрепить изображение');
    }

    private updateCompanionBtn(): void {
        // [LIB-DEEP-TOGGLE] Library mode изменился → обновить левую кнопку ввода
        // (до раннего return: кнопка ввода может существовать и без companionBtn).
        this.updateInputActionBtn();
        if (!this.companionBtn) return;
        // [v9 FIX] Кнопка «Библиотекарь» показывает состояние librarianEnabled
        // (master toggle для library search), а НЕ companion.enabled (ambient facts).
        // Раньше: is-active зависел от companion.enabled → кнопка показывала вкл/выкл
        // для ambient facts, а не для library search.
        // [B1] Чтение — через librarianOn-геттер (SSOT).
        const on = this.librarianOn;
        // [QoL-fix] Используем is-active class (как History toggle) для consistent стиля.
        this.companionBtn.toggleClass('is-active', on);
        // [ВОЛНА 14 / UI-ИМЯ] Имя из настроек вместо хардкода «Библиотекарь».
        this.companionBtn.setAttribute('aria-label', on
            ? `${this.assistantDisplayName}: вкл`
            : `${this.assistantDisplayName}: выкл`);
    }

    private async saveCompanion(): Promise<void> {
        await this.plugin.saveSettings();
        // [FIX] Re-arm orchestrator timers/gating so companion changes made from
        // the in-chat menu apply immediately (mirrors SettingsTab.saveCompanion).
        this.plugin.orchestrator?.reconfigure?.();
        this.updateCompanionBtn();
    }

    private openCompanionMenu(evt: MouseEvent): void {
        const cfg = this.getCompanionCfg();
        const menu = new Menu();

        // [ВОЛНА 14 / UI-ИМЯ] Заголовок меню — имя ассистента из настроек
        // (раньше хардкод «Библиотекарь»). ЛКМ-кнопка = librarianEnabled,
        // этот пункт — companion.enabled (ambient facts).
        menu.addItem(i => i.setIcon('book-open').setTitle(this.assistantDisplayName).setDisabled(true));
        menu.addSeparator();

        menu.addItem(i => i
            .setTitle('Включён')
            .setChecked(cfg.enabled)
            .onClick(async () => {
                cfg.enabled = !cfg.enabled;
                await this.saveCompanion();
                new Notice(cfg.enabled
                    ? `${this.assistantDisplayName}: вкл`
                    : `${this.assistantDisplayName}: выкл`);
            }));

        menu.addItem(i => i
            .setTitle('Факт при открытии чата')
            .setChecked(cfg.onChatOpen)
            .setDisabled(!cfg.enabled)
            .onClick(async () => { cfg.onChatOpen = !cfg.onChatOpen; await this.saveCompanion(); }));

        menu.addSeparator();

        // Mode: structural (0 tokens) vs llm (1 small call)
        menu.addItem(i => i
            .setTitle('Режим: без токенов')
            .setChecked(cfg.mode === 'structural')
            .setDisabled(!cfg.enabled)
            .onClick(async () => { cfg.mode = 'structural'; await this.saveCompanion(); }));
        menu.addItem(i => i
            .setTitle('Режим: LLM-фраза')
            .setChecked(cfg.mode === 'llm')
            .setDisabled(!cfg.enabled)
            .onClick(async () => { cfg.mode = 'llm'; await this.saveCompanion(); }));

        menu.addSeparator();

        // Channel: chat bubble vs notice toast
        menu.addItem(i => i
            .setTitle('Канал: в чат')
            .setChecked(cfg.channel === 'chat')
            .setDisabled(!cfg.enabled)
            .onClick(async () => { cfg.channel = 'chat'; await this.saveCompanion(); }));
        menu.addItem(i => i
            .setTitle('Канал: уведомление')
            .setChecked(cfg.channel === 'notice')
            .setDisabled(!cfg.enabled)
            .onClick(async () => { cfg.channel = 'notice'; await this.saveCompanion(); }));

        menu.addSeparator();

        // Answer grounding discipline (affects chat replies, not the companion).
        // [v1.2 / Phase 10.4 / D13] Renamed: strict → Строгий, companion → Расширенный.
        // Difference: strict = library facts only, extended = library + general knowledge.
        const gm = (this.plugin.settings as any).groundingMode || 'strict';
        menu.addItem(i => i
            .setTitle('Ответы: строгий (только библиотека)')
            .setChecked(gm === 'strict')
            .onClick(async () => { (this.plugin.settings as any).groundingMode = 'strict'; await this.saveCompanion(); }));
        menu.addItem(i => i
            .setTitle('Ответы: расширенный (библиотека + общие знания)')
            .setChecked(gm === 'companion')
            .onClick(async () => { (this.plugin.settings as any).groundingMode = 'companion'; await this.saveCompanion(); }));

        menu.addSeparator();
        menu.addItem(i => i
            .setIcon('settings')
            .setTitle('Все настройки…')
            .onClick(() => {
                const st = (this.app as any).setting;
                st?.open?.();
                st?.openTabById?.(this.plugin.manifest.id);
            }));

        menu.showAtMouseEvent(evt);
    }

    /** Phase 4: surface a configurable ambient fact when the chat opens. */
    private async maybeShowCompanionGreeting(): Promise<void> {
        try {
            // [Phase 5] If an enabled chatOpen trigger exists, the orchestrator owns
            // chat-open delivery (fires when the chat becomes active). Avoid double.
            const cfg: any = (this.plugin.settings as any).companion;
            const hasChatOpenTrigger = Array.isArray(cfg?.triggers)
                && cfg.triggers.some((t: any) => t.enabled && t.kind === 'chatOpen');
            if (hasChatOpenTrigger && this.plugin.orchestrator) return;

            const res = await this.companion.onChatOpen(this.lastActiveFile);
            if (!res) return;
            if (res.channel === 'chat') {
                // UI-only message — NOT pushed to apiHistory, so it costs no
                // tokens on subsequent turns.
                this.addUIMessage('assistant', res.text);
            } else {
                new Notice(res.text, 6000);
            }
        } catch (e) {
            console.error('[Companion] greeting failed:', e);
        }
    }

    // [CLEAN] detectLibraryIntent перенесён в раздел LIBRARY CONTINUATION DETECTION
    // (thin wrapper к resolveIntent). Старая реализация удалена.

    /**
     * [Batch 3] Trim a message array to a character budget for sending. Always keeps
     * the leading system message and the most-recent messages; drops the oldest
     * conversational turns first. Never drops the final (current) message.
     */
    // [REFACTOR] budgetMessages moved to ./ChatViewCitations.

    // =========================================================================
    //  UI MESSAGE RENDERING (Improved Markdown, Avatars + Selection)
    // =========================================================================

    /** Строковый вид аватара (для мест, где нужен текст; рендерер использует renderAiAvatar). */
    private getAiAvatar(): string {
        return avatarToText(this.selectedAiAvatar, this.plugin?.settings);
    }

    // ── [AVATARS] Аватар ИИ: эмодзи / «лицо» плагина / кастомная иконка ──────
    // Значение selectedAiAvatar — эмодзи или токен (types/avatars.ts). Источник
    // правды — settings.aiAvatar (его пишут и чат, и Settings).

    /** Подтянуть аватар из настроек и перерисовать все места показа. */
    private syncAvatarFromSettings(): void {
        const v = normalizeAvatarValue((this.plugin?.settings as any)?.aiAvatar);
        this.selectedAiAvatar = v;
        if (this.avatarDropdown) this.avatarDropdown.value = v;
        this.refreshAvatarVisuals();
    }

    /** Перерисовать mobile-кнопку и аватары уже отрисованных сообщений ИИ. */
    private refreshAvatarVisuals(): void {
        const mob = this.containerEl?.querySelector('.ai-mobile-avatar');
        if (mob instanceof HTMLElement) {
            renderAvatarValue(mob, this.selectedAiAvatar, this.plugin?.settings);
        }
        this.refreshMessageAvatars();
    }

    private refreshMessageAvatars(): void {
        this.messagesContainer?.querySelectorAll<HTMLElement>('.ai-msg-avatar.is-ai-avatar').forEach(el => {
            renderAvatarValue(el, this.selectedAiAvatar, this.plugin?.settings);
        });
    }

    private getUserAvatar(): string {
        return '👤';
    }

    private addUIMessage(role: 'user' | 'assistant', content: string, image?: string, isLoading: boolean = false, id?: string) {
        // [Phase 9 / v24] Use monotonic seq to disambiguate Date.now() collisions.
        const msgId = id || this.nextMsgId('msg');
        const msgObj: UIMessage = { id: msgId, role, content, image, isLoading, timestamp: Date.now() };
        this.messages.push(msgObj);
        this.renderMessageRow(msgObj);
    }

    /**
     * [Phase 9 / v24] Generate a unique message ID. Combines Date.now() (sortable)
     * with a process-wide monotonic counter to disambiguate sub-millisecond sends.
     */
    private nextMsgId(prefix: string): string {
        return `${prefix}-${Date.now()}-${ChatView.msgSeq++}`;
    }

    /**
     * Renders a single message row (avatar + bubble + action buttons) into the
     * messages container. Single source of truth used by both live sends and
     * state restore — previously this was duplicated across addUIMessage() and
     * renderUIMessage(), which let the two drift.
     */
    private renderMessageRow(msg: UIMessage): void {
        // [REFACTOR] Delegated to MessageRenderer.
        this.messageRenderer?.renderMessageRow(msg);
        this.renderBookSearchAllAction(msg.id);
    }

    /**
     * Re-runs the user turn that produced a given assistant message.
     *
     * Resolves the assistant's position at click time (not capture time) and
     * discards everything from that assistant turn onward in BOTH the UI and
     * apiHistory, keeping the two in lockstep. The old code did a positional
     * apiHistory.pop(), which only happened to be correct for the most recent
     * turn and silently corrupted history when retrying any earlier message.
     */
    /**
     * [chat-fix] Восстановить library context из сообщения.
     * DRY helper — используется в retryFromAssistant, edit, retry, removeMessagesFrom.
     * Клонирует cursor, sources, contextParts из msg.libraryContext в глобальный state.
     */
    private restoreLibraryContextFrom(msg: UIMessage | undefined): void {
        if (!msg?.libraryContext) return;
        this.libraryCursor = structuredClone(msg.libraryContext.cursor);
        // [G4 FIX] Sync librarySession.sources with lastRoutedSources.
        // Without this, enrich (which reads librarySession.sources) sees empty
        // sources after retry/edit — same bug pattern as the load-state path.
        const sources = msg.libraryContext.sources.map(s => ({ ...s }));
        this.lastRoutedSources = sources;
        this.librarySession = {
            cursor: this.libraryCursor,
            footer: buildFooterFromCursor(this.libraryCursor),
            sources,
        };
        this.libraryContextParts = msg.libraryContext.contextParts
            ? { ...msg.libraryContext.contextParts, slices: [...msg.libraryContext.contextParts.slices] }
            : null;
        this.lastLibraryFooter = this.librarySession.footer;
    }

    /**
     * [P0-FIX-1 / P0-FIX-9 / CUR-3 data-flow] Прокинуть bundle.navStatus в lastLibraryFooter.
     *
     * Проблема: LibraryRetriever выставляет `bundle.navStatus` в 9 местах
     * (cursor-version-mismatch, end-of-book, start-of-book, cursor-pdf-*,
     * cursor-translation-missing, ok), но LibraryUIController.renderLibraryFooter
     * читает `footer.navStatus`. Раньше никто не копировал bundle→footer —
     * `renderStaleFooter` был dead code, кнопка «Переоткрыть источник»
     * никогда не отрисовывалась.
     *
     * Решение: единая точка прокидки. Вызывается во ВСЕХ местах ChatView, где
     * получен bundle из lr.gather()/gatherContinue()/stepInBook (напрямую или
     * через updateSessionFromBundle). Если footer ещё не построен — сначала
     * строим его из текущего libraryCursor (иначе renderStaleFooter не будет
     * иметь footerEl для отрисовки).
     *
     * [P0-FIX-9] Раньше использовался `as any` cast, т.к. поле `navStatus` НЕ
     * было объявлено в интерфейсе LibraryFooter. Теперь поле объявлено — cast
     * убран, запись type-safe: `this.lastLibraryFooter.navStatus = navStatus`.
     *
     * @param bundle Бандл из LibraryRetriever (или null/undefined — no-op)
     */
    private applyBundleNavStatusToFooter(bundle: any): void {
        if (!bundle) return;
        // [P0-FIX-9] navStatus теперь объявлен в LibraryFooter interface — cast не нужен.
        const navStatus = bundle.navStatus as string | undefined;
        if (!navStatus) return;
        // Если footer ещё не существует (например, первый {{library}} call
        // без предшествующего stepLibrary) — строим его из текущего курсора.
        // Если курсора тоже нет — строим минимальный stub footer, чтобы
        // renderStaleFooter хотя бы мог отрисовать notice (footerEl уже
        // создан в renderLibraryFooter через msgDiv).
        if (!this.lastLibraryFooter) {
            if (this.libraryCursor) {
                this.lastLibraryFooter = buildFooterFromCursor(this.libraryCursor);
            } else {
                // [P0-FIX-9] Минимальный stub — все обязательные поля LibraryFooter.
                // renderStaleFooter использует только navStatus, но TS требует
                // чтобы объект соответствовал interface. Раньше был `as any` cast
                // с несуществующим полем sourceName — теперь proper stub.
                this.lastLibraryFooter = {
                    bookName: '',
                    heading: '',
                    page: 0,
                    pagesTotal: 0,
                    pagesRemaining: 0,
                    shelfSize: 0,
                    shelfCurrentIndex: -1,
                    shelfVisitedCount: 0,
                    shelfSelectedCount: 0,
                    rawCite: '',
                    pdfLinktext: '',
                    outlinePath: '',
                    chapterFrom: 0,
                    chapterTo: 0,
                };
            }
        }
        // [P0-FIX-9] navStatus объявлен в LibraryFooter — cast не нужен.
        this.lastLibraryFooter.navStatus = navStatus;
        // [P0-FIX-9] Также прокидываем searchPath, если есть.
        if (bundle.searchPath) {
            this.lastLibraryFooter.searchPath = bundle.searchPath;
        }
    }

    /**
     * [P0-FIX-1 / CUR-3 data-flow] Локальная проверка stale navStatus.
     *
     * Дублирует LibraryUIController.isStaleNavStatus (private), чтобы ChatView
     * мог решить: показывать ли generic Notice поверх notice из renderStaleFooter.
     * См. stepLibrary no-hits path — там мы НЕ показываем generic Notice, если
     * navStatus уже stale (renderStaleFooter отрисовал конкретное сообщение).
     *
     * Держим в sync с LibraryUIController.isStaleNavStatus (lines 784-789).
     */
    // [REFACTOR] isStaleNavStatusLocal moved to ./ChatViewCitations (renamed isStaleNavStatus).

    /**
     * [REFACTOR] Handle edit button click — extracted from renderMessageRowInto.
     * Restores library context, removes message + subsequent, puts text in input.
     */
    private handleEditMessage(msg: UIMessage): void {
        if (this.guardBusy()) return;
        if (this.topicsGenerating) { new Notice('Дождитесь окончания генерации тем'); return; }

        const msgIdx = this.messages.findIndex(m => m.id === msg.id);
        if (msgIdx < 0) return;

        if (msgIdx > 0) {
            this.restoreLibraryContextFrom(this.messages[msgIdx - 1]);
        } else {
            this.librarySession = resetSession();
            this.lastRoutedSources = [];
            this.libraryContextParts = null;
        }

        this.removeMessagesFrom(msgIdx);

        if (this.isHistoryEnabled && this.apiHistory.length > 0 && this.apiHistory[0]?.role === 'system') {
            const targetIdx = msg.apiHistoryIdx ?? msgIdx + 1;
            this.apiHistory.length = Math.min(this.apiHistory.length, targetIdx);
        }

        this.inputTextArea.value = msg.content;
        this.inputTextArea.focus();
        this.inputTextArea.style.height = 'auto';
        this.inputTextArea.style.height = Math.min(this.inputTextArea.scrollHeight, 150) + 'px';
    }

    /**
     * [REFACTOR] Handle retry button click — extracted from renderMessageRowInto.
     * For user messages: remove + resend. For assistant: retryFromAssistant.
     */
    private handleRetryMessage(msg: UIMessage): void {
        if (this.guardBusy()) return;
        if (this.topicsGenerating) { new Notice('Дождитесь окончания генерации тем'); return; }

        if (msg.role === 'user') {
            const msgIdx = this.messages.findIndex(m => m.id === msg.id);
            if (msgIdx < 0) return;

            if (msgIdx > 0) {
                this.restoreLibraryContextFrom(this.messages[msgIdx - 1]);
            } else {
                this.librarySession = resetSession();
                this.lastRoutedSources = [];
                this.libraryContextParts = null;
            }

            this.removeMessagesFrom(msgIdx);

            if (this.isHistoryEnabled && this.apiHistory.length > 0 && this.apiHistory[0]?.role === 'system') {
                // [D6 / audit F8] +1: усечение до targetIdx ВКЛЮЧАЕТ user-ход.
                // Раньше `Math.min(length, targetIdx)` вырезал сам вопрос, а
                // sendMessage(msg.content, msg.image) с isRetry=true его НЕ
                // re-пушил → история заканчивалась system/чужим ответом — модель
                // получала «нет вопроса».
                const targetIdx = (msg.apiHistoryIdx ?? msgIdx + 1) + 1;
                this.apiHistory.length = Math.min(this.apiHistory.length, targetIdx);
            }

            this.sendMessage(msg.content, msg.image);
        } else {
            this.retryFromAssistant(msg.id);
        }
    }

    /**
     * [chat-fix] Re-runs the user turn that produced a given assistant message.
     *
     * Восстанавливает libraryContext из удаляемого assistant-сообщения —
     * чтобы retry использовал тот же источник, что и оригинал.
     */
    private retryFromAssistant(assistantId: string): void {
        if (this.guardBusy()) return;
        if (this.topicsGenerating) { new Notice('Дождитесь окончания генерации тем'); return; }

        const idx = this.messages.findIndex(m => m.id === assistantId);
        if (idx <= 0) return;

        const prevUserMsg = this.messages[idx - 1];
        if (prevUserMsg.role !== 'user') return;

        // [chat-fix] Сохраняем libraryContext из assistant-сообщения ДО удаления.
        const savedContext = this.messages[idx]?.libraryContext;

        // Remove the assistant response (and any later turns) from the UI/state,
        // leaving the user message in place so the retry resends it.
        this.removeMessagesFrom(idx);

        // [chat-fix] Восстанавливаем libraryContext — retry использует тот же
        // источник, что и оригинальный ответ. removeMessagesFrom не смог
        // восстановить из prevUserMsg (user-сообщения не имеют libraryContext).
        this.restoreLibraryContextFrom({ libraryContext: savedContext } as UIMessage);

        // apiHistory carries a leading system message, so the user turn that maps
        // to this.messages[idx-1] sits at apiHistory[targetIdx]. Truncate everything
        // AFTER it (the assistant reply and any later turns) so the resend starts
        // from a history that ends with the user message — now FOR REAL:
        // [D6 / audit F8 / TAIL-CV-3] `length = targetIdx` удалял и сам user-ход,
        // а sendMessage(..., isRetry=true) его не пушит обратно (ChatView:4386
        // `if (!isRetry) push`). Комментарий ниже исторически обещал «history ends
        // with the user message» — код делал обратное. Фикс: +1 (ход сохраняется).
        if (this.isHistoryEnabled && this.apiHistory.length > 0 && this.apiHistory[0]?.role === 'system') {
            // [TAIL-CV-3 FIX] Используем apiHistoryIdx вместо позиционного idx+1.
            // Старый код ломался при UI-only сообщениях (companion greeting).
            const targetIdx = (prevUserMsg.apiHistoryIdx ?? idx + 1) + 1;
            if (this.apiHistory.length > targetIdx) {
                this.apiHistory.length = targetIdx;
            }
        }

        this.sendMessage(prevUserMsg.content, prevUserMsg.image);
    }

    /** Removes this.messages[index..end] and their DOM nodes.
     *  [chat-fix] Восстанавливает library state из последнего оставшегося сообщения. */
    private removeMessagesFrom(index: number): void {
        for (let i = this.messages.length - 1; i >= index; i--) {
            const node = this.messagesContainer.querySelector(`[data-id="${this.messages[i].id}"]`);
            if (node) node.remove();
        }
        this.messages.splice(index);

        // [chat-fix] Восстанавливаем library state из последнего оставшегося
        // сообщения. Если не осталось сообщений с libraryContext — сбрасываем.
        const lastRemaining = this.messages[this.messages.length - 1];
        if (lastRemaining?.libraryContext) {
            this.restoreLibraryContextFrom(lastRemaining);
        } else if (this.messages.length === 0) {
            this.librarySession = resetSession();
            this.lastRoutedSources = [];
            this.libraryContextParts = null;
        }
        // Если есть сообщения, но без libraryContext — не меняем state.
        // Caller (retry/edit) установит его явно.
    }

    private updateUIMessage(id: string, newContent: string, isLoading: boolean = true) {
        const msgDiv = this.messagesContainer.querySelector(`[data-id="${id}"]`);
        if (!msgDiv) return;
        const contentDiv = msgDiv.querySelector('.ai-msg-content');
        if (contentDiv) {
            // [P0.6] Инкрементируем токен рендера для этого message id —
            // любой предыдущий in-flight renderMarkdown после await'а увидит,
            // что токен устарел, и не будет мутировать DOM.
            const currentToken = (this.renderTokens.get(id) ?? 0) + 1;
            this.renderTokens.set(id, currentToken);

            // [P2.1-7 FIX] Раньше при isLoading=true использовался setText —
            // markdown НЕ рендерился во время стриминга. Пользователь видел
            // raw **bold**, # heading, [link](url) до завершения стрима.
            // Теперь: throttled renderMarkdown для стриминга (раз в 200ms),
            // immediate renderMarkdown для финального рендера.
            // P0.6 token protection предотвращает race condition.
            if (isLoading) {
                // Throttle: не рендерим чаще чем раз в STREAM_RENDER_THROTTLE_MS.
                // Между рендерами — предыдущий markdown остаётся visible (не мигает).
                const now = Date.now();
                const shouldRender = (now - this.lastStreamRenderTs) >= this.STREAM_RENDER_THROTTLE_MS;

                if (shouldRender) {
                    this.lastStreamRenderTs = now;
                    contentDiv.empty();
                    contentDiv.addClass('is-loading');
                    this.renderMarkdown(newContent, contentDiv as HTMLElement, id, currentToken);
                }
                // Обновляем m.content даже если throttled — для retry/export/persist
                const m = this.messages.find(m => m.id === id);
                if (m) { m.content = newContent; }
            } else {
                // Финальный рендер — всегда, без throttle
                contentDiv.empty();
                contentDiv.removeClass('is-loading');
                this.renderMarkdown(newContent, contentDiv as HTMLElement, id, currentToken);
                const m = this.messages.find(m => m.id === id);
                if (m) { m.content = newContent; m.isLoading = false; }
                // Сбрасываем throttle ts для следующего стрима
                this.lastStreamRenderTs = 0;
            }
        }
        // [SPRINT-3 FIX] Use instant scroll during streaming (isLoading=true)
        // to avoid smooth-scroll jank from 5+ competing scroll requests per second.
        // Final render (isLoading=false) uses smooth scroll.
        this.scrollToBottom(isLoading);
    }

    /**
     * Renders markdown content into the given element using Obsidian's
     * full-featured `MarkdownRenderer.renderMarkdown()`.
     *
     * [P0.6] Добавлены опциональные параметры messageId и token — для защиты
     * от race condition при стриминге. Если после await'а renderMarkdown
     * токен устарел (пришёл новый чанк, начался новый рендер) — мы НЕ
     * очищаем контейнер и НЕ перезаписываем результат: более свежий рендер
     * уже всё сделал. Без этой проверки старый рендер дописал бы свой HTML
     * поверх нового, вызывая дублирование/перемешивание.
     *
     * Если messageId/token не переданы (старые call-сайты) — работаем как
     * раньше, без проверки (backward-compat).
     */
    private async renderMarkdown(
        content: string,
        el: HTMLElement,
        messageId?: string,
        token?: number
    ) {
        const sourcePath = this.lastActiveFile ? this.lastActiveFile.path : '';
        try {
            await MarkdownRenderer.renderMarkdown(
                // [Task 32 / PROMPTS-FORMAT] «|» внутри [[...|стр. N]] в ячейке
                // markdown-таблицы рвёт таблицу на лишний столбец — экранируем
                // (как это делает сам Obsidian при вставке ссылки в таблицу).
                // Идемпотентно; строки вне таблиц не трогает.
                escapeWikilinkPipesInTableRows(content),
                el,
                sourcePath,
                this.markdownComponent
            );
        } catch (e) {
            // [P0.6] MarkdownRenderer может бросить на unloaded Component
            // (если view закрыли во время рендера). Логируем и тихо выходим —
            // нет смысла показывать пользователю ошибку для уже закрытого view.
            console.warn('[ChatView] renderMarkdown failed:', e);
            return;
        }

        // [P0.6] Если токен устарел — НИЧЕГО не делаем. DOM уже обновлён
        // более свежим вызовом updateUIMessage (который сделал empty() и
        // запустил новый renderMarkdown). Любая мутация здесь испортила бы
        // результат.
        if (messageId !== undefined && token !== undefined) {
            const latestToken = this.renderTokens.get(messageId);
            if (latestToken !== token) {
                // Устаревший рендер — discard. Не логируем, это нормальный
                // сценарий при активном стриминге.
                return;
            }
        }
    }

    /**
     * [SPRINT-3 FIX] Scroll messages container to bottom.
     *
     * @param instant  If true, use behavior:'auto' (instant jump) — used during
     *                 streaming to avoid smooth-scroll jank when 5+ throttled
     *                 renders per second each queue a competing smooth-scroll.
     *                 Default: false (smooth) for final/initial scrolls.
     */
    private scrollToBottom(instant: boolean = false) {
        const behavior: ScrollBehavior = instant ? 'auto' : 'smooth';
        setTimeout(() => this.messagesContainer.scrollTo({ top: this.messagesContainer.scrollHeight, behavior }), 50);
    }

    private setLoadingState(isLoading: boolean) {
        this.isProcessing = isLoading;
        if (isLoading) {
            this.sendButton.hide();
            this.stopButton.show();
            this.stopButton.style.display = 'flex';
            this.inputTextArea.disabled = true;
        } else {
            this.stopButton.hide();
            this.sendButton.show();
            this.sendButton.style.display = 'flex';
            this.inputTextArea.disabled = false;
            setTimeout(() => this.inputTextArea.focus(), 50);
        }
    }

    private handleImageAttachment = async () => {
        const base64 = await this.plugin.imageManager.pickImageFromVault();
        if (base64) {
            this.pendingImage = base64;
            this.imagePreviewContainer.empty();
            this.imagePreviewContainer.show();
            const wrapper = this.imagePreviewContainer.createDiv({cls: 'img-preview-wrapper'});
            wrapper.createEl('img', { attr: { src: base64 } });
            const closeBtn = wrapper.createDiv({cls: 'img-close-btn'});
            setIcon(closeBtn, 'x');
            closeBtn.onclick = (e) => {
                e.stopPropagation();
                this.pendingImage = null;
                this.imagePreviewContainer.empty();
                this.imagePreviewContainer.hide();
            };
        }
    };

    // [UX-4 FIX] Опциональное подтверждение очистки чата.
    // Default: false (settings.confirmClearChat) — не раздражать опытных
    // пользователей, часто очищающих чат. При true — Modal с подтверждением.
    //
    // [P0-FIX-5 / clearConversation state reset] Полный сброс состояния + guards.
    // Проблема (из аудита §2.4): clearConversation недосбрасывал состояние:
    //   - pinnedCursor — переживал очистку, конвертировал new-search в within-cursor
    //     без UI-индиции (footer уже очищен).
    //   - libraryContextParts — multi-part summary переживал очистку.
    //   - lastRawQuestion — stale значение использовалось следующим {{library}}
    //     если send успевал дойти до resolveVariablesLocally до перезаписи.
    //   - _forceLibraryModeNext — утечка флага force-library в следующий chat.
    //   - нет guardBusy() — Clear во время стриминга → orphan assistant message
    //     в apiHistory (processSendResponse всё ещё работал, но messages уже []).
    //   - нет topicsGenerating guard — Clear во время генерации тем → soft-lock,
    //     finally в handleGenerateTopics не отрабатывал (msg не существует),
    //     topicsGenerating оставалось true навсегда → каждый следующий sendMessage
    //     упирался в guard :3419.
    private async clearConversation(): Promise<void> {
        // [P0-FIX-5] Guards ПЕРВЫМИ — не трогаем состояние, если нельзя.
        if (this.topicsGenerating) {
            new Notice('Дождитесь окончания генерации тем перед очисткой чата', 4000);
            return;
        }

        if (this.settings.confirmClearChat) {
            const confirmed = await this.showConfirmDialog({
                title: 'Очистить чат',
                message: 'Вся история переписки, библиотечный курсор и persisted-состояние будут удалены. Это действие нельзя отменить.',
                confirmLabel: 'Очистить',
                cancelLabel: 'Отмена',
                confirmStyle: 'danger',
            });
            if (!confirmed) return;
        }

        const hadActiveRequest = !!this.activeRequestController;
        this.cancelChatSearch(false);
        this.activeRequestController = null;
        this.activeBotMsgId = null;
        if (hadActiveRequest) this.plugin.agentManager?.cancelActiveRequest?.();
        if (this.isProcessing) this.setLoadingState(false);
        (this as any)._lastLibraryText = '';
        (this as any)._lastLibraryLabel = '';
        // [P0-FIX-5] Полный сброс library state.
        // resetSession() сбрасывает cursor + footer + sources, но НЕ трогает
        // поля, живущие вне librarySession (libraryContextParts,
        // lastRawQuestion, _forceLibraryModeNext, _previousMainForTransfer).
        // Сбрасываем их явно.
        this.libraryContextParts = null;
        this.lastRawQuestion = '';
        // [FIX deep-search] Also clear lastUserQuery on chat clear.
        this.lastUserQuery = '';
        this._forceLibraryModeNext = false;
        // [Stage 6A] Также сбрасываем intent-флаг force-body-search — иначе
        // после clear+reload первый запрос мог бы ошибочно уйти в tryBodyFallback
        // без Phase 1 (поиск по outline notes). Аналогично _forceLibraryModeNext.
        this._forceBodySearchNext = false;
        // [PR-18 / PHASE-1] Также сбрасываем transient buffer для previous
        // mainConcept transfer — иначе после clear+reload stale-перенос мог
        // бы примениться к первому новому cursor'у.
        this._previousMainForTransfer = null;
        // [PR-22 / Q32] Также сбрасываем _pillClickPending — иначе после
        // clear+reload первый запрос мог бы ошибочно уйти в IN-PAGE TOPIC
        // SEARCH path (using stale cursor).
        this._pillClickPending = null;
        // [Phase 4.5b / R8 FIX] Also clear _pillClickPage.
        this._pillClickPage = null;
        // [CHAT-P0-2 FIX] Clear chapterMapReady subscription — prevents stale
        // callback from updating footer with old cursor's chapterMap.
        if (this.chapterMapReadyUnsubscribe) {
            this.chapterMapReadyUnsubscribe();
            this.chapterMapReadyUnsubscribe = null;
        }
        // [HOTFIX-11] Clear expansion-ready subscription (same lifecycle point).
        if (this.expansionReadyUnsubscribe) {
            this.expansionReadyUnsubscribe();
            this.expansionReadyUnsubscribe = null;
        }

        this.messages = [];
        this.apiHistory = [];
        // [FIX CV-1] Заменяем 3 ручных сброса (lastRoutedSources, libraryCursor,
        // lastLibraryFooter) на единый resetSession(). Helper возвращает empty state.
        this.librarySession = resetSession();
        this.lastRoutedSources = this.librarySession.sources;
        this.quizTriggered = false;
        // [H-1 FIX] Очищаем input draft — ранее черновик выживал после Clear,
        // и следующий send использовал stale text.
        if (this.inputTextArea) {
            this.inputTextArea.value = '';
        }
        this.messagesContainer.empty();
        this.updateContextIndicator();
        // Clear persisted state for this pane too
        ChatView.persistedStateByLeaf.delete(this.persistKey);
        // [FIX §3.4] Также очищаем на диске — иначе после reload чат восстановится.
        this.scheduleDiskPersist();
        new Notice('Chat cleared');
    }

    /**
     * [UX-4 FIX] Helper для confirmation dialog через Obsidian's Modal.
     * Возвращает Promise<boolean>: true — подтверждено, false — отменено.
     */
    private showConfirmDialog(opts: {
        title: string;
        message: string;
        confirmLabel: string;
        cancelLabel: string;
        confirmStyle?: 'default' | 'danger';
    }): Promise<boolean> {
        return new Promise((resolve) => {
            const modal = new Modal(this.app);
            modal.titleEl.setText(opts.title);
            modal.contentEl.createEl('p', { text: opts.message });

            const buttonContainer = modal.contentEl.createDiv({ cls: 'modal-button-container' });
            const cancelBtn = buttonContainer.createEl('button', { text: opts.cancelLabel });
            const confirmBtn = buttonContainer.createEl('button', {
                text: opts.confirmLabel,
                cls: opts.confirmStyle === 'danger' ? 'mod-warning' : 'mod-cta',
            });

            let resolved = false;
            const safeResolve = (value: boolean) => {
                if (!resolved) { resolved = true; resolve(value); }
            };

            // [P2.1-1 FIX] Раньше порядок был `modal.close(); safeResolve(...)`.
            // Но modal.close() триггерит onClose → safeResolve(false) ПЕРЕД
            // safeResolve(true) → confirm button всегда ресолвил false.
            // Теперь: сначала safeResolve (set resolved=true), потом modal.close
            // (onClose вызовет safeResolve(false), но уже проигнорирует).
            cancelBtn.onclick = () => { safeResolve(false); modal.close(); };
            confirmBtn.onclick = () => { safeResolve(true); modal.close(); };
            modal.onClose = () => safeResolve(false);  // Esc / клик вне

            modal.open();
        });
    }

    /**
     * [CUR-3 FIX] Recovery path для stale cursors.
     * Вызывается из LibraryUIController при navStatus:
     *   - 'cursor-version-mismatch'
     *   - 'cursor-pdf-unavailable'
     *   - 'cursor-pdf-missing'
     *   - 'cursor-translation-missing'
     *
     * Сбрасывает pinned/session курсоры и переоткрывает исходный запрос —
     * заново запускает gather с нуля, без устаревшего курсора.
     */
    async handleLibraryReopen(msgId: string): Promise<void> {
        // [P0-FIX-4] Guards ПЕРВЫМИ — не разрушаем состояние, если нельзя продолжать.
        // Раньше pinnedCursor/libraryCursor обнулялись ДО guards — если sendMessage
        // потом ранний return'ил (isProcessing/topicsGenerating), сессия уже была
        // уничтожена без выполнения reopen. Также не было guardDraft() — draft
        // молчаливо перезаписывался userText из истории.
        if (this.guardBusy('переоткрытии источника')) return;
        if (this.topicsGenerating) { new Notice('Дождитесь окончания генерации тем'); return; }
        if (this.guardDraft()) return;

        // Теперь безопасно сбросить pinned cursor и session cursor.
        this.libraryCursor = null;

        // Находим исходный запрос пользователя из msgId.
        const msgIdx = this.messages.findIndex(m => m.id === msgId);
        if (msgIdx < 0) {
            new Notice('Не удалось найти исходное сообщение');
            return;
        }

        // Идём назад к ближайшему user message.
        for (let i = msgIdx; i >= 0; i--) {
            if (this.messages[i].role === 'user') {
                const userText = this.messages[i].content;
                this.inputTextArea.value = userText;
                new Notice('Переоткрываю источник...');
                await this.sendMessage();
                // [H4 FIX] После reopen — обновить botMsg.libraryContext.cursor новым cursor'ом
                // из bundle. Раньше botMsg.libraryContext оставался stale (устаревший cursor),
                // что приводило к некорректной навигации при последующих действиях.
                try {
                    const botMsg = this.messages.find(m => m.id === msgId);
                    if (botMsg && botMsg.libraryContext && this.libraryCursor) {
                        botMsg.libraryContext.cursor = this.libraryCursor;
                        this.rerenderMessageRow(msgId);
                    }
                } catch (e) {
                    console.warn('[H4] Failed to update botMsg.libraryContext.cursor after reopen:', e);
                }
                return;
            }
        }
        new Notice('Не удалось найти исходный запрос');
    }

    /**
     * [Stage 6A / FORCE-DEEP-SEARCH] Принудительный body search — перезапускает
     * gather с skip Phase 1 (library search по outline notes) и сразу уходит
     * в tryBodyFallback (TranslationIndex.findRareTerms — поиск по полному
     * тексту переводов PDF).
     *
     * Точка входа: кнопка «🔍» в footer actionbar (sourceGroup). Видна всегда,
     * когда есть cursor — пользователь видит, что обычный library search дал
     * нерелевантные результаты (или вообще ничего), и явно просит глубокий поиск.
     *
     * Что меняется (см. LibraryGatherOptions.forceBodySearch):
     *   1. Phase 1 (executeLibrarySearch) ПРОПУСКАЕТСЯ — экономит 200-500ms.
     *   2. tryBodyFallback вызывается напрямую с теми же concepts/scoreTokens.
     *   3. Если body fallback что-то нашёл — возвращается body-bundle с
     *      searchPath='body', shelf из BodyMatch'ей. Если null — пустой bundle.
     *   4. UI отображает результаты через стандартный footer без изменений.
     *
     * Паттерн флага: _forceBodySearchNext (intent) → capture-and-reset в
     * sendMessage → _forceBodySearchThisSend (active) → AssemblerState.
     * forceBodySearch → runLibraryStage → lr.gather({ forceBodySearch: true }).
     *
     * @param msgId ID сообщения, к которому привязан footer (для логирования).
     */
    async handleForceDeepSearch(msgId: string): Promise<void> {
        // [Stage 6A] Guards ПЕРВЫМИ — аналогично handleLibraryForceMode.
        // Не разрушаем состояние, если нельзя продолжать.
        if (this.guardBusy('Force Deep Search')) return;
        if (this.topicsGenerating) { new Notice('Дождитесь окончания генерации тем'); return; }
        if (this.guardDraft()) return;

        // [Stage 6A / spec step 2] Берём lastUserQuery — это последний РЕАЛЬНЫЙ
        // запрос пользователя (набранный вручную). lastRawQuestion может содержать
        // auto-generated текст (например «Переключись на главу...» при switch-book).
        // [FIX deep-search] Используем lastUserQuery вместо lastRawQuestion.
        let rawQuestion = (this.lastUserQuery ?? '').trim();
        if (!rawQuestion) {
            // Fallback: если lastUserQuery пуст, пробуем lastRawQuestion.
            rawQuestion = (this.lastRawQuestion ?? '').trim();
        }
        if (!rawQuestion) {
            rawQuestion = await this.promptForText({
                title: 'Глубокий поиск',
                message: 'Введите запрос для глубокого поиска по содержимому PDF:',
                placeholder: 'Например: редкий диагноз или препарат',
                confirmLabel: 'Искать',
            });
            if (!rawQuestion) return;  // user cancelled
        }

        // Теперь безопасно сбросить pinned cursor — мы начинаем свежий поиск.
        this.libraryCursor = null;

        // [Stage 6A / spec step 3] Notice to user — глубокий поиск может
        // занять 5-15 секунд (findRareTerms по ~200 translation files).
        new Notice('Похоже, вы ищете редкий термин. Начинаю глубокий поиск, пожалуйста, немного подождите');

        // Кладём rawQuestion в inputTextArea — sendMessage reads from there.
        this.inputTextArea.value = rawQuestion;
        // [Stage 6A / spec step 4] Устанавливаем флаг перед sendMessage.
        // sendMessage в самом начале захватит его в _forceBodySearchThisSend
        // и сбросит _forceBodySearchNext — даже если sendMessage потом ранний
        // return'ит, флаг не утекает.
        this._forceBodySearchNext = true;
        // [Stage 6A / spec steps 4-6] sendMessage → buildSystemMessage →
        // AssemblerState.forceBodySearch → runLibraryStage → lr.gather({
        // forceBodySearch: true }). В gather(): skip Phase 1, directly call
        // tryBodyFallback. Результаты в том же формате что library search
        // (shelf + hits) — UI отображает стандартный footer без изменений.
        await this.sendMessage();
    }

    /**
     * [Stage 6A] Helper: показать Modal с текстовым input'ом.
     * Возвращает введённый текст или null если пользователь отменил.
     *
     * Используется handleForceDeepSearch когда lastRawQuestion пуст (новый чат,
     * после clearConversation, и т.д.). Паттерн как в showConfirmDialog, но
     * с textarea вместо yes/no buttons.
     */
    private promptForText(opts: {
        title: string;
        message: string;
        placeholder: string;
        confirmLabel: string;
    }): Promise<string | null> {
        return new Promise((resolve) => {
            const modal = new Modal(this.app);
            modal.titleEl.setText(opts.title);
            const content = modal.contentEl;
            content.createEl('p', {
                text: opts.message,
                cls: 'ai-modal-desc',
            });
            const inputEl = content.createEl('textarea', {
                cls: 'ai-modal-input',
                attr: { placeholder: opts.placeholder, rows: '3' },
            });
            inputEl.style.width = '100%';
            inputEl.style.marginBottom = '12px';
            const btnRow = content.createDiv({ cls: 'ai-modal-btn-row' });
            btnRow.style.display = 'flex';
            btnRow.style.justifyContent = 'flex-end';
            btnRow.style.gap = '8px';
            const cancelBtn = btnRow.createEl('button', { text: 'Отмена' });
            const submitBtn = btnRow.createEl('button', {
                text: opts.confirmLabel,
                cls: 'mod-cta',
            });

            let resolved = false;
            const safeResolve = (value: string | null) => {
                if (!resolved) { resolved = true; resolve(value); }
            };

            const submit = () => {
                const q = inputEl.value.trim();
                if (!q) {
                    new Notice('Введите запрос или нажмите «Отмена»');
                    inputEl.focus();
                    return;
                }
                safeResolve(q);
                modal.close();
            };
            submitBtn.onclick = (ev: MouseEvent) => { ev.preventDefault(); submit(); };
            cancelBtn.onclick = (ev: MouseEvent) => {
                ev.preventDefault();
                safeResolve(null);
                modal.close();
            };
            inputEl.addEventListener('keydown', (ev: KeyboardEvent) => {
                if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
                    ev.preventDefault();
                    submit();
                } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    safeResolve(null);
                    modal.close();
                }
            });
            modal.onClose = () => safeResolve(null);
            modal.open();
            // Focus input after modal opens.
            setTimeout(() => inputEl.focus(), 50);
        });
    }

    // =========================================================================
    //  CHAT STATE PERSISTENCE — Survives view close/reopen
    // =========================================================================

    /**
     * Saves the current chat state to static fields so it survives
     * the view being closed and reopened in the same session.
     *
     * [FIX §3.4 → A2] Также debounced-сохранение на диск (settings.chatPersistedState
     * через plugin.saveSettings), чтобы state переживал перезапуск Obsidian.
     */
    private persistChatState(): void {
        // [FIX audit-5] navNote — транзиентный, не персистим. Если его оставить,
        // после reopen чата старый navNote (напр. «за пределами главы») всплывёт
        // в footer как свежий. Чистим и в курсоре, и в footer.cursor, и в
        // msg.libraryContext.cursor (overhaul-1).
        const cleanCursor = (c: LibraryCursor | null): LibraryCursor | null => {
            if (!c) return null;
            const cc = structuredClone(c);
            delete cc.navNote;
            return cc;
        };
        const cleanFooter = (f: LibraryFooter | null): LibraryFooter | null => {
            if (!f) return null;
            const ff = structuredClone(f);
            if (ff.cursor) delete ff.cursor.navNote;
            return ff;
        };
        const state: PersistedChatState = {
            messages: this.messages.map(m => ({
                ...m,
                // [F1] Глубокая копия libraryFooter (включая shelf), navNote очищен.
                libraryFooter: m.libraryFooter ? cleanFooter(m.libraryFooter) : undefined,
                // [overhaul-1] Глубокая копия libraryContext, navNote в cursor очищен.
                libraryContext: m.libraryContext
                    ? {
                        cursor: cleanCursor(m.libraryContext.cursor) ?? m.libraryContext.cursor,
                        sources: m.libraryContext.sources.map(s => ({ ...s })),
                        contextParts: m.libraryContext.contextParts
                            ? { ...m.libraryContext.contextParts, slices: [...m.libraryContext.contextParts.slices] }
                            : null,
                    }
                    : undefined,
            })),
            apiHistory: this.apiHistory.map(m => ({ ...m })),
            selectedModel: this.selectedModel,
            isAgentMode: this.isAgentMode,
            isHistoryEnabled: this.isHistoryEnabled,
            // [STICKY-MODE] Persist cursor stickiness per-leaf
            cursorStickiness: this.cursorStickiness,
            lastRoutedSources: this.lastRoutedSources.map(s => ({ ...s })),
            // [F1] Глубокая копия cursor и footer, navNote очищен.
            libraryCursor: cleanCursor(this.libraryCursor),
            lastLibraryFooter: cleanFooter(this.lastLibraryFooter),
        };
        ChatView.persistedStateByLeaf.set(this.persistKey, state);
        // [FIX §3.4] Debounced disk-persist.
        this.scheduleDiskPersist();
    }

    /**
     * [FIX §3.4 → A2 / audit F2] Debounced сохранение chat state на диск.
     * Все leaf'ы из persistedStateByLeaf записываются в
     * plugin.settings.chatPersistedState и сохраняются штатным
     * plugin.saveSettings() → saveData(this.settings) — единый поток записи
     * в data.json с in-flight локом. Раньше здесь был `(plugin as any)`-cast
     * и saveData() БЕЗ аргумента — чаты не переживали рестарт, а безаргументный
     * saveData рисковал перезаписать data.json мусором.
     */
    private scheduleDiskPersist(): void {
        if (ChatView.diskPersistTimer !== null) {
            window.clearTimeout(ChatView.diskPersistTimer);
        }
        ChatView.diskPersistTimer = window.setTimeout(async () => {
            ChatView.diskPersistTimer = null;
            try {
                // Собираем все leaf'ы в один объект (без base64-изображений).
                const allStates: Record<string, PersistedChatState> = {};
                for (const [key, val] of ChatView.persistedStateByLeaf) {
                    allStates[key] = ChatView.stripImagesForDisk(val);
                }
                this.plugin.settings.chatPersistedState = allStates;
                // [A2] saveSettings (а не saveData) — единый писатель в data.json.
                // Дифф-механизм saveSettings не сравнивает chatPersistedState,
                // поэтому обычный чат не вызывает пересоздания AgentManager.
                await this.plugin.saveSettings();
            } catch (e) {
                console.warn('[ChatView] disk-persist failed:', e);
            }
        }, ChatView.DISK_PERSIST_DEBOUNCE_MS);
    }

    /**
     * [A2 / audit F2] Копия состояния для диска без base64-изображений:
     * UIMessage.image может раздуть data.json на мегабайты (каждое приложение
     * картинки = новый мегабайтный base64). Вместо image сериализуется флаг
     * hadImage. In-memory копия (persistedStateByLeaf) image сохраняет —
     * reopen чата в той же сессии показывает картинку.
     */
    private static stripImagesForDisk(state: PersistedChatState): PersistedChatState {
        const copy: PersistedChatState = { ...state };
        copy.messages = state.messages.map(m => (
            m.image
                ? { ...m, image: undefined, hadImage: true }
                : m
        ));
        return copy;
    }

    /**
     * [FIX §3.4] Загрузка chat state с диска при первом открытии чата
     * (когда static Map пуста — после перезапуска Obsidian).
     * Возвращает true если данные были загружены, false если ничего нет.
     *
     * [FIX Audit-7] diskStateLoaded устанавливается ПОСЛЕ успешного try —
     * иначе transient-ошибка loadData блокирует retry до рестарта Obsidian.
     */
    private static diskStateLoaded = false;
    private static async loadDiskStateIfNeeded(plugin: NoteAIAssistantPlugin): Promise<void> {
        if (ChatView.diskStateLoaded) return;
        try {
            const data = await plugin.loadData();
            const diskStates = (data as any)?.chatPersistedState;
            if (diskStates && typeof diskStates === 'object') {
                for (const [key, val] of Object.entries(diskStates)) {
                    if (val && typeof val === 'object') {
                        ChatView.persistedStateByLeaf.set(key, val as PersistedChatState);
                    }
                }
                console.info(`[ChatView] disk-persist: loaded ${Object.keys(diskStates).length} leaf state(s)`);
            }
            // [FIX Audit-7] Флаг только при успехе — при ошибке возможен retry.
            ChatView.diskStateLoaded = true;
        } catch (e) {
            console.warn('[ChatView] loadDiskStateIfNeeded failed (will retry on next open):', e);
        }
    }

    /**
     * Restores chat state from per-leaf persistence.
     * Rebuilds the UI messages from the saved state.
     *
     * [FIX §3.4] Сначала пробуем static Map (быстро, для reopen в той же сессии).
     * Если пусто — загружаем с диска через loadDiskStateIfNeeded (после reload).
     * Если и там пусто — показываем Notice, что предыдущая сессия не сохранилась.
     */
    private async restoreChatState(): Promise<void> {
        let saved = ChatView.persistedStateByLeaf.get(this.persistKey);
        // [FIX §3.4] Если в static Map пусто — пробуем диск.
        if (!saved || saved.messages.length === 0) {
            await ChatView.loadDiskStateIfNeeded(this.plugin);
            saved = ChatView.persistedStateByLeaf.get(this.persistKey);
        }
        if (!saved || saved.messages.length === 0) {
            // [FIX §3.4] Notice если state потерян (после reload без сохранения).
            // Не показываем на самом первом открытии (когда чата ещё не было).
            // Только если diskStateLoaded=true (т.е. мы пытались загрузить) и ничего нет.
            if (ChatView.diskStateLoaded) {
                // Тихо — это нормальное состояние для первого открытия.
                // Notice только если ранее было сохранение (см. chatPersistedState в data).
            }
            return;
        }

        // Restore state variables
        this.selectedModel = saved.selectedModel;
        // [QoL-2] Agent Mode принудительно OFF при restore — кнопка спрятана,
        // включение может навредить поиску с Библиотекарем.
        this.isAgentMode = false;
        this.isHistoryEnabled = saved.isHistoryEnabled;
        // [STICKY-MODE] Restore cursor stickiness (default 'sticky' for old saved states)
        if (saved.cursorStickiness === 'sticky' || saved.cursorStickiness === 'mobile') {
            this.cursorStickiness = saved.cursorStickiness;
        } else {
            this.cursorStickiness = 'sticky';  // default for old persisted states
        }
        this.updateStickinessBadge();
        this.updateStickinessTooltip();
        this.apiHistory = saved.apiHistory.map(m => ({ ...m }));
        this.lastRoutedSources = (saved.lastRoutedSources ?? []).map(s => ({ ...s }));
        // [BUGFIX CV-AUDIT-3] Sync librarySession.sources from lastRoutedSources.
        // Without this, collectConversationLibraryContext (used by enrich) gets
        // empty sources after restore — enrich fails to find library context.
        if (this.lastRoutedSources.length > 0) {
            this.librarySession = {
                ...this.librarySession,
                sources: [...this.lastRoutedSources],
            };
        }
        // [a1] Reset курсора при несовместимой версии формата (решение №9).
        // Старые курсоры (без cursorVersion или с другой версией) сбрасываются —
        // иначе после изменения формата footer рендерит мёртвые pills, а gatherContinue
        // падает на новых полях (beyondChapter, hasMoreInBook, navNote).
        // [Spec K5] При reload Obsidian — cursor ВСЕГДА сбрасывается.
        // Пользователь начинает заново.
        this.libraryCursor = null;
        if (saved.libraryCursor) {
            console.info('[ChatView] library cursor reset on reload (Spec K5)');
        }
        this.lastLibraryFooter = null;

        // Rebuild UI messages
        this.messages = [];
        for (const msg of saved.messages) {
            const msgObj: UIMessage = {
                id: msg.id,
                role: msg.role,
                content: msg.content,
                image: msg.image,
                isLoading: false,
                timestamp: msg.timestamp,
                quizAvailable: msg.quizAvailable,
                // [TAIL-CV-2 FIX] Восстанавливаем per-message libraryFooter и
                // libraryContext. Раньше они молча терялись — после рестарта все
                // старые сообщения теряли pills, а retry на старом сообщении
                // использовал глобальный курсор вместо per-message snapshot.
                libraryFooter: msg.libraryFooter ?? null,
                libraryContext: msg.libraryContext ?? null,
                bookSearchQuery: msg.bookSearchQuery,
                recommendedTopics: msg.recommendedTopics,
                topicsLoading: false,  // никогда не восстанавливаем in-flight state
            };
            this.messages.push(msgObj);
            this.renderMessageRow(msgObj);
        }

        this.modelDropdown?.updateSelectorLabel();
        this.syncToggleButtonStates();

        new Notice('Chat restored');
    }

    /** Aligns the Agent / History toggle button highlights with internal state. */
    private syncToggleButtonStates(): void {
        if (this.agentToggleBtn) {
            this.agentToggleBtn.buttonEl.toggleClass('is-active', this.isAgentMode);
        }
        if (this.historyToggleBtn) {
            this.historyToggleBtn.buttonEl.toggleClass('is-active', this.isHistoryEnabled);
        }
        // [BUGFIX CV-AUDIT-7] Also sync companion button state — without this,
        // mobile librarian button (and desktop one if state changed externally)
        // doesn't reflect the actual companion.enabled state after restore.
        this.updateCompanionBtn();
    }

    private exportConversation() {
        if (this.messages.length === 0) return;
        const content = this.messages.map(m => `### ${m.role}\n${m.content}\n`).join('\n');
        this.app.vault.create(`Chat Export ${Date.now()}.md`, content).then(() => new Notice('Exported'));
    }

    /**
     * [PR-4] Контекст-индикатор без lock-механики.
     *
     * Показывает:
     *   • 'General' (globe) — если selectedContext='none' и нет активного файла.
     *   • Имя файла (file-text) — если есть активный файл и selectedContext != 'none'.
     *   • Имя PDF (languages) — если активный файл PDF и translation доступен.
     *   • 'Library' (book-open) — если selectedContext='library'.
     *
     * Контекст теперь пересобирается каждый ход через ContextAssembler,
     * поэтому понятие «locked» больше не нужно — индикатор всегда отражает
     * ТЕКУЩЕЕ состояние, а не зафиксированный на момент первого сообщения файл.
     */
    private updateContextIndicator() {
        if (!this.contextIndicator) return;
        let text = "General";
        let icon = "globe";

        if (this.selectedContext === 'library') {
            text = "Library";
            icon = "book-open";
        } else if (this.selectedContext !== 'none' && this.lastActiveFile) {
            const isPdf = this.lastActiveFile.extension.toLowerCase() === 'pdf';
            if (isPdf) {
                const hasTranslation = this.pdfTranslationHelper.isAvailable();
                text = this.lastActiveFile.basename + (hasTranslation ? ' (Translation)' : '');
                icon = hasTranslation ? "languages" : "file-text";
            } else {
                text = this.lastActiveFile.basename;
                icon = "file-text";
            }
        }
        this.contextIndicator.empty();
        setIcon(this.contextIndicator.createSpan(), icon);
        this.contextIndicator.createSpan({ text: ` ${text}` });
        // is-locked класс больше не нужен (lock удалён), но оставляем toggleClass
        // с false для back-compat со старыми CSS-правилами.
        this.contextIndicator.toggleClass('is-locked', false);
    }

    private getCommandPromptText(id: string): string {
        if (id === 'summarize') return this.plugin.settings.summarizePrompt.prompt;
        if (id === 'fix-grammar') return this.plugin.settings.fixGrammarPrompt.prompt;
        if (id === 'paraphrase') return this.plugin.settings.paraphrasePrompt.prompt;
        
        const custom = this.plugin.settings.customPrompts.find(p => p.id === id);
        if (custom) return custom.prompt;
        
        return '';
    }

    private updateInputPlaceholder() {
        if (this.selectedCommand === 'custom') {
            this.inputTextArea.placeholder = 'Ask a question...';
        } else {
            this.inputTextArea.placeholder = 'Additional instructions (optional)...';
        }
    }
}

// ============================================================================
//  ContextAssembler.ts
//
//  Единый владелец блока `=== КОНТЕКСТ ===`. Схлопывает два прежних канала
//  (ChatView.getActiveContextText + ChatView.getRetrievedContext) в один
//  детерминированный конвейер.
//
//  КОНВЕЙЕР (дёшево → дорого, общий `seen` для дедупа между стадиями):
//    1. selection / page / note     — из ContextRouter как пре-стадии
//    2. library                     — LibraryRetriever.gather + ранкер (раздел B)
//    3. mentions                     — MentionsRetriever.gather
//    4. rag                          — только если контекста мало (порог по длине, до P4)
//
//  ПРИНЦИПЫ:
//    • Контекст максимально из Library и Mentions; RAG — последним.
//    • Цитаты — дословные (SourceRef.raw хранит оригинальный wikilink).
//    • На промахе — честный fallback: coverage='empty' ⇒ ответ из общих
//      знаний с обязательной пометкой «вне библиотеки».
//    • Единый потолок символов на contextText с гарантированным ≥1 хитом
//      от library и mentions, если они были (пропорциональное.clip с floor 100).
//    • Сквозной провенанс: каждый SourceRef имеет trueSource-ярлык, отличающий
//      semantic от mentions, rag от library, file от page.
//
//  СТРАТЕГИЯ ВЫЗОВА:
//    Caller (ChatView) передаёт rawQuestion — сырой вопрос пользователя
//    (БЕЗ шаблона команды). Шаблон идёт только в apiHistory/UI; ретрив
//    работает по чистому вопросу, чтобы не загрязнять поиск.
// ============================================================================

import type { SearchProgressListener } from '../library/SearchExecution';
import { resolveSearchEngineSettings } from '../types/searchEngine';
import type { App, TFile } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type { RagScope, SourceRef } from '../types';
import type { ContextScope, RouterState } from './ContextRouter';
import { checkSearchSignal, isSearchCancelled } from '../library/SearchExecution';
import type { LibraryBundle } from '../library/LibraryRetrieverTypes';
import { DebugLogger } from '../DebugLogger';
import { ContextRouter } from './ContextRouter';
import type { LibraryCursor, LibrarySearchPath } from '../library/LibraryRetriever';
import type { Retriever, ChapterReader } from '../library/LibraryRetrieverInterfaces';
// [a2] resolveIntent больше НЕ нужен в ContextAssembler — continuation/within-cursor
// обрабатываются в ChatView.sendMessage (канонический путь короткого замыкания).
// Сюда assemble попадает только для СВЕЖЕГО поиска, и libraryCursor не передаётся.

// ── публичные типы ──────────────────────────────────────────────────────────

/**
 * Честный ярлык источника: отличает semantic-соседей от точных упоминаний,
 * RAG от Library, файл-инъекцию от поиска. Используется для ярлыков в
 * подсказке и для отладки.
 */
export type TrueSource =
    | 'selection'   // выделение пользователя
    | 'page'        // перевод текущей страницы PDF
    | 'note'        // активная заметка целиком
    | 'library'     // глава из литературы (Library Search + PDF-резолв)
    | 'mentions'    // точные упоминания (linked/unlinked) через Mentions
    | 'semantic'    // семантические соседи (recall) — НЕ путать с mentions
    | 'rag'         // RAG-чанк (notes или reference)
    | 'file';       // файловый fallback (heading-only и т.п.)

export type ContextPartKind =
    | 'selection' | 'page' | 'note' | 'library' | 'mentions' | 'rag';

export interface AssembledPart {
    kind: ContextPartKind;
    /** Человеческий ярлык для подсказки (например, "Литература: Панлейкопения"). */
    label: string;
    /** Сколько символов этот блок добавил в contextText. */
    chars: number;
    /** Честный ярлык провенанса — отличает semantic от mentions, rag от library. */
    trueSource: TrueSource;
}

export interface AltSource {
    /** Имя книги / заметки-кандидата вне выборки. */
    book: string;
    /** Дословная цитата лучшего заголовка из этой книги. */
    cite: string;
    /** Почему книга попала в кандидаты (тег-оверлап k/n, совпало токенов: m). */
    why: string;
}

export interface AssembledContext {
    /** Единый дедуплицированный блок (selection/page/note → library → mentions → rag). */
    contextText: string;
    /** Составной честный ярлык («Литература: X + Mentions + RAG (Папка)»). */
    sourceName: string;
    /** Сквозной провенанс, raw-цитаты. */
    sources: SourceRef[];
    /** grounded — есть хоть что-то из library/mentions/page/note; empty — ничего. */
    coverage: 'grounded' | 'empty';
    /** Разбивка с честными ярлыками + отладка. */
    parts: AssembledPart[];
    libraryText?: string;
    librarySources?: SourceRef[];
    searchIncomplete?: LibraryBundle['searchIncomplete'];
    /** Книги-кандидаты вне выборки (пассивно, без авто-парса PDF). */
    alternatives?: AltSource[];
    /**
     * [DEEP] Курсор library для продолжения (next page / next book).
     * Заполняется только в deep mode. ChatView хранит его и передаёт обратно.
     */
    libraryCursor?: LibraryCursor;
    /**
     * [v6] Первый library hit (если есть) — для footer'а без cursor.
     * Заполняется всегда, когда library stage нашёл хотя бы один hit,
     * даже без deep mode. ChatView строит из него "simple" footer.
     */
    libraryFirstHit?: {
        noteName: string;
        filePath: string;
        heading: string;
        pdfName?: string;
        pdfPage?: number;
        rawCite?: string;
    };
    /**
     * [P0-FIX-20] searchPath из library bundle — для Notice в ChatView.
     * 'library' — обычный Library Search path.
     * 'body' — TranslationIndex fallback (редкий термин не в оглавлениях).
     * 'obsidian' — Obsidian search fallback (термин не найден нигде).
     * 'mixed' — использовано несколько путей.
     *
     * ChatView проверяет это поле и показывает Notice при переходе на
     * body/obsidian — раньше Notice показывался только для {{library}}
     * placeholder path, основной путь (ContextAssembler) его не показывал.
     */
    searchPath?: LibrarySearchPath;
    /** [Spec A2] True когда additional word не найден в главе — для Notice в ChatView */
    additionalNotFound?: boolean;
}

export interface AssemblerState {
    librarySearchScope?: AbortSignal;
    onLibrarySearchStart?: () => void;
    onLibraryProgress?: SearchProgressListener;
    isLibraryInteractionActive?: () => boolean;
    /** Сырой вопрос пользователя (НЕ finalUserText — без шаблона команды). */
    rawQuestion: string;
    /** Активный файл (заметка или PDF). */
    activeFile: TFile | null;
    /** Активный leaf view (для PDF page detection / editor). */
    activeView: any;
    /** Текущее выделение ('' если нет). */
    selection: string;
    /** Режим контекста из UI (selection | content | library | none). */
    selectedContext: 'selection' | 'content' | 'library' | 'none';
    /** Scope для RAG-фолбэка (auto | document | folder | library). */
    selectedScope: ContextScope;
    /** Якорный файл для library-поиска, если тема не привязалась к заметке. */
    anchorFile?: TFile | null;
    /** The owning chat turn and its independent search channel. */
    signal?: AbortSignal;
    libraryCancellationKey?: string;
    /** A deliberate search in exactly one outline and its PDF translation. */
    bookScope?: { outlinePath: string; bookName: string };

    /**
     * [G2] Force global для library stage (всегда global по library notes).
     * Если undefined — back-compat: использовать forceGlobal.
     */
    forceGlobalLibrary?: boolean;
    /**
     * [G2] Force global для RAG stage (уважает selectedScope по умолчанию).
     * Если undefined — back-compat: использовать forceGlobal.
     */
    forceGlobalRag?: boolean;
    /**
     * [PHASE 2-А / Б1] Ручной RAG — «явный спрос» пользователя (кнопка «RAG»
     * в строке управления чатом). ПОЛИТИКА: RAG — крайняя мера и запускается
     * по явному запросу: forceGlobalRag или этот флаг. Автоматический
     * RAG-фолбэк «library ничего не нашла → запускать RAG» ОТКЛЮЧЁН.
     * Body search / Force Deep Search — НЕ RAG и этой политикой не затронуты.
     */
    ragManual?: boolean;
    /** [LEGACY] Если задано — используется для обоих stages (back-compat). */
    forceGlobal?: boolean;

    /**
     * [P0-FIX-18 / FORCE-LIBRARY for ContextAssembler] Принудительный library
     * mode — не уходить в body fallback, ослабленные рамки coverage filter
     * и penalties.
     *
     * Когда срабатывать: пользователь уже попал в body search (searchPath='body')
     * и видит, что результаты нерелевантные. Кнопка «Force Library» перезапускает
     * gather с этим флагом.
     *
     * Раньше этот флаг работал ТОЛЬКО для `{{library}}` placeholder path (через
     * resolveVariablesLocally). Основной путь library search (через
     * ContextAssembler.runLibraryStage → lr.gather) его НЕ получал — кнопка
     * «Force Library» была no-op для большинства пользователей.
     *
     * Теперь: ChatView передаёт forceLibraryMode через AssemblerState →
     * runLibraryStage пробрасывает в lr.gather({ forceLibraryMode: true }).
     */
    forceLibraryMode?: boolean;

    /**
     * [Stage 6A / FORCE-DEEP-SEARCH] Принудительный body search — пропустить
     * Phase 1 (library search) и сразу вызвать tryBodyFallback.
     *
     * Когда срабатывать: пользователь видит, что обычный library search
     * вернул нерелевантные результаты, и явно просит глубокий поиск через
     * кнопку «🔍 Force Deep Search» в footer actionbar.
     *
     * ChatView передаёт forceBodySearch через AssemblerState → runLibraryStage
     * пробрасывает в lr.gather({ forceBodySearch: true }). См.
     * LibraryGatherOptions.forceBodySearch для деталей поведения.
     *
     * Взаимодействие с forceLibraryMode: эти флаги взаимоисключающие по смыслу.
     * Если оба true — forceBodySearch побеждает (в gather() очищаем
     * forceLibraryMode перед вызовом tryBodyFallback).
     */
    forceBodySearch?: boolean;

    /**
     * Если false — пропустить стадии library/mentions/rag (например, agent mode
     * или выключенная настройка librarySearch). Pre-stages (selection/page/note)
     * остаются — это ambient, не retrieval.
     */
    retrievalEnabled?: boolean;
    /**
     * [PR-5] Доп. термины для library-поиска (напр. алиасы заметки при
     * бутстрапе пустой записи). OR'ятся в LibraryGatherOptions.extraTerms,
     * не загрязняя rawQuestion (который идёт в Mentions/RAG).
     */
    libraryExtraTerms?: string[];
    /**
     * [A3 FIX] Force search terms — добавляются к Phase 1 search terms напрямую,
     * минуя classification. Используется для `тема: X` — полный текст topic
     * + individual tokens ищутся в outline headings.
     */
    libraryForceSearchTerms?: string[];
    /**
     * [DEEP] Форсировать deep mode для library-стадии:
     * одна страница целиком из лучшей главы + курсор для продолжения.
     * Default: следует из forceGlobal (library intent).
     */
    libraryDeepMode?: boolean;
    /**
     * [DEEP] Курсор от предыдущего library-gather.
     * @deprecated [a2] Больше НЕ используется в runLibraryStage — continuation
     * обрабатывается в ChatView.sendMessage до вызова assemble. Поле оставлено
     * для back-compat со старыми callers (ChatView ещё его проставляет, это
     * безвредно). Убрать присваивание можно при отдельной чистке.
     */
    libraryCursor?: LibraryCursor | null;
    /**
     * @deprecated [a2] Явный continuation-флаг больше НЕ используется в
     * ContextAssembler — канонический путь короткого замыкания живёт в
     * ChatView.sendMessage. Поле оставлено для back-compat.
     */
    isContinuation?: boolean;
}

export interface AssembleOptions {
    /** Потолок символов на contextText (режется пропорционально с floor 100). */
    maxChars?: number;
    /** Потолок числа глав library. */
    libraryMaxHits?: number;
    /** Потолок числа упоминаний. */
    mentionsMaxHits?: number;
    /** Чанк-лимит RAG. */
    ragLimit?: number;
    /** Порог длины, ниже которого зовётся RAG (до P4 — confidence-based). */
    ragFallbackThreshold?: number;
    /** Макс. символов для инъекции активной заметки (long-note truncation). */
    noteMaxChars?: number;
}

// ── ассемблер ───────────────────────────────────────────────────────────────

export class ContextAssembler {
    // [DEEP FIX] Временно снят лимит — было 12000, теперь 200000.
    // В deep mode library уже контролирует свой лимит через pageMaxChars.
    private readonly DEFAULT_MAX_CHARS = 200000;
    // [FIX] Поднят с 600 до 50000 — RAG запускается ТОЛЬКО если library+mentions
    // дали меньше 50000 символов (т.е. почти ничего). Раньше порог 600 означал,
    // что RAG запускался почти всегда, вызывая lazy indexing.
    // Если library нашёл хотя бы одну PDF-страницу (50000 символов) — RAG не нужен.
    private readonly DEFAULT_RAG_FALLBACK_THRESHOLD = 50000;
    private readonly DEFAULT_LIB_HITS = 6;
    private readonly DEFAULT_MENTIONS_HITS = 8;
    private readonly DEFAULT_RAG_LIMIT = 6;
    private readonly DEFAULT_NOTE_MAX_CHARS = 8000;
    private readonly MIN_PART_CHARS = 100;  // floor при пропорциональном clip

    private contextRouter: ContextRouter;

    /**
     * [PR-3] Конструктор принимает общий PdfTranslationHelper (один инстанс на
     * плагине). Раньше брал (plugin as any).pdfTranslationHelper и создавал
     * ContextRouter с ним — это работало, но если у плагина не было хелпера,
     * ContextRouter получал undefined и PDF page-mode молча падал.
     *
     * Если pdfHelper не передан — пробуем (plugin as any).pdfTranslationHelper
     * (back-compat), иначе создаём свой.
     */
    constructor(
        private app: App,
        private plugin: NoteAIAssistantPlugin,
        pdfHelper?: any,
    ) {
        const helper = pdfHelper ?? (plugin as any).pdfTranslationHelper;
        this.contextRouter = new ContextRouter(app, plugin, helper);
    }

    /**
     * Сборка единого контекста по вопросу и состоянию.
     *
     * Конвейер:
     *   1. Pre-stages (selection/page/note) через ContextRouter — ambient,
     *      не зависят от запроса.
     *   2. Library (если retrievalEnabled и есть rawQuestion).
     *   3. Mentions (если retrievalEnabled и есть rawQuestion).
     *   4. RAG — fallback по длине (до P4).
     *
     * Дедуп через общий `seen` (по path или pdfPath#page) между ВСЕМИ стадиями.
     * Это закрывает двойной счёт reference-PDF между Library и RAG-reference-
     * chunk (узел 6-дедуп) — частично; полный дедуп требует от RAG отдавать
     * sourcePath чанка, что пока не реализовано.
     */
    async assemble(
        state: AssemblerState,
        opts: AssembleOptions = {},
    ): Promise<AssembledContext> {
        const endGroup = DebugLogger.ctx.group(`assemble() — q="${(state.rawQuestion || '').slice(0, 60)}"`);
        const t0 = Date.now();
        try {
            const seen = new Set<string>();  // дедуп по path или pdfPath#page
            const parts: AssembledPart[] = [];
            const textParts: { text: string; part: AssembledPart }[] = [];
            const sources: SourceRef[] = [];
            const alternatives: AltSource[] = [];
            const labels: string[] = [];
            let coverage: 'grounded' | 'empty' = 'empty';
            // [DEEP] Курсор library, заполнится в runLibraryStage.
            let libraryCursor: LibraryCursor | undefined;
            // [v6] Первый library hit для footer'а (даже без cursor).
            let libraryFirstHit: AssembledContext['libraryFirstHit'] | undefined;
            // [P0-FIX-20] searchPath из library bundle — для Notice в ChatView.
            // [Ф1 / контракт] единый union LibrarySearchPath (синхронизирован с типом бандла).
            let librarySearchPath: LibrarySearchPath | undefined;
            let libraryAdditionalNotFound = false;

            const maxChars = opts.maxChars ?? this.DEFAULT_MAX_CHARS;
            const noteMaxChars = opts.noteMaxChars ?? this.DEFAULT_NOTE_MAX_CHARS;
            const rawQuestion = (state.rawQuestion || '').trim();
            const retrievalEnabled = state.retrievalEnabled !== false;
            // [FIX] Проверяем forceGlobalLibrary и forceGlobalRag (не только legacy forceGlobal).
            // Это критично для subject-query: selectedContext может быть 'none',
            // но forceGlobalLibrary=true → retrieval должен запуститься.
            const hasForceGlobal = !!state.forceGlobal
                || !!state.forceGlobalLibrary
                || !!state.forceGlobalRag;
            const wantRetrieval = retrievalEnabled && rawQuestion.length > 0
                && (state.selectedContext !== 'none' || hasForceGlobal
                    // [PHASE 2-А / Б1] Явный ручной RAG — тоже «спрос»: работает
                    // даже при selectedContext='none' (кнопка = явное намерение).
                    || !!state.ragManual);
            // [FIX C-1] Раньше wantRetrieval=false полностью отключал Library
            // (а значит, и body search) при selectedContext='none'. Это структурно
            // ломало body search — пользователь думал, что «body search не работает»,
            // хотя на самом деле он был выключен контекстным флагом. Теперь вводим
            // отдельный флаг allowLibrary, который разрешает library (а значит, и
            // body search) даже при selectedContext='none', если есть запрос и
            // retrievalEnabled. RAG остаётся под wantRetrieval (он дорогой и шумный).
            const allowLibrary = retrievalEnabled && rawQuestion.length > 0;
            const allowVaultNotes = !state.bookScope && !state.forceLibraryMode
                && resolveSearchEngineSettings(this.plugin.settings).vaultNotesFallbackEnabled;

            DebugLogger.ctx.debug('config', {
                selectedContext: state.selectedContext,
                selectedScope: state.selectedScope,
                retrievalEnabled,
                wantRetrieval,
                forceGlobal: state.forceGlobal,
                forceGlobalLibrary: state.forceGlobalLibrary,
                forceGlobalRag: state.forceGlobalRag,
                hasForceGlobal,
                isMobile: this.plugin.isMobile,
                maxChars,
                activeFile: state.activeFile?.path ?? null,
            });

            // ── 1. Pre-stages: selection / page / note (через ContextRouter) ──────
            if (!state.bookScope) await this.runPreStages(state, opts, seen, parts, textParts, sources, labels);
            checkSearchSignal(state.signal);
            if (parts.length > 0) coverage = 'grounded';
            DebugLogger.ctx.debug('pre-stage done', {
                parts: parts.filter(p => p.kind === 'selection' || p.kind === 'page' || p.kind === 'note').length,
                chars: textParts.filter(tp => ['selection','page','note'].includes(tp.part.kind)).reduce((n, tp) => n + tp.text.length, 0),
            });

            // ── 2. Library ─────────────────────────────────────────────────────────
            // [FIX C-1] Раньше condition было `wantRetrieval`, которое ложно при
            // selectedContext='none' — это полностью отключало library (а значит,
            // и body search). Теперь — `allowLibrary || wantRetrieval`, что
            // разрешает library даже при 'none', если есть запрос.
            const librarySources: SourceRef[] = [];
            let librarySearchIncomplete: LibraryBundle['searchIncomplete'];
            if (allowLibrary || wantRetrieval) {
                const libResult = await this.runLibraryStage(state, opts, rawQuestion, seen, parts, textParts, sources, labels, alternatives, librarySources);
                checkSearchSignal(state.signal);
                if (libResult?.cursor) libraryCursor = libResult.cursor;
                if (libResult?.firstHit) libraryFirstHit = libResult.firstHit;
                // [P0-FIX-20] Сохраняем searchPath для Notice в ChatView.
                if (libResult?.searchPath) librarySearchPath = libResult.searchPath;
                if (libResult?.additionalNotFound) libraryAdditionalNotFound = true;
                if (allowVaultNotes && libResult?.additionalNotes?.length) {
                    const notes = libResult.additionalNotes;
                    const label = 'Дополнительные заметки';
                    const text = label + '\n' + notes.map(n => `[[${n.path}]] · ${n.heading}\n${n.text}`).join('\n\n');
                    this.addPart(parts, textParts, sources, labels, seen, {
                        kind: 'note', trueSource: 'note', label, text,
                        sourceRefs: notes.map(n => ({ path: n.path, label: `${label} · ${n.heading}` })),
                        dedupKey: s2 => s2.path,
                    });
                    coverage = 'grounded';
                }
                librarySearchIncomplete = libResult?.searchIncomplete;
                if (parts.some(p => p.kind === 'library')) coverage = 'grounded';
                DebugLogger.ctx.debug('library stage done', {
                    hit: parts.some(p => p.kind === 'library'),
                    chars: textParts.filter(tp => tp.part.kind === 'library').reduce((n, tp) => n + tp.text.length, 0),
                    alternatives: alternatives.length,
                    hasCursor: !!libResult?.cursor,
                    hasFirstHit: !!libResult?.firstHit,
                });
            }

            // ── 3. Mentions ────────────────────────────────────────────────────────
            if (wantRetrieval && allowVaultNotes && !parts.some(part => part.kind === 'library')) {
                state.onLibraryProgress?.({ stage: 'notes' });
                await this.runMentionsStage(state, opts, rawQuestion, seen, parts, textParts, sources, labels);
                if (parts.some(p => p.kind === 'mentions')) coverage = 'grounded';
                DebugLogger.ctx.debug('mentions stage done', {
                    hit: parts.some(p => p.kind === 'mentions'),
                    chars: textParts.filter(tp => tp.part.kind === 'mentions').reduce((n, tp) => n + tp.text.length, 0),
                });
            }

            // ── 4. RAG (фолбэк по длине, до P4 confidence-based) ──────────────────
            // A library query does not itself request retrieval from the RAG index.
            const ragAsked = state.forceGlobalRag === true || state.ragManual === true;
            const haveSoFar = textParts.reduce((n, tp) => n + tp.text.length, 0);
            const threshold = opts.ragFallbackThreshold ?? this.DEFAULT_RAG_FALLBACK_THRESHOLD;
            // [FIX] Не запускать RAG если library или mentions уже дали контент.
            const hasLibraryContent = parts.some(p => p.kind === 'library');
            const hasMentionsContent = parts.some(p => p.kind === 'mentions');
            const ragWillRun = !state.bookScope && ragAsked && wantRetrieval && haveSoFar < threshold
                && !hasLibraryContent && !hasMentionsContent;
            DebugLogger.ctx.debug('rag decision', {
                ragAsked,                                  // [PHASE 2-А] явный спрос?
                ragManual: !!state.ragManual,              // [PHASE 2-А] кнопка
                haveSoFar, threshold, willRun: ragWillRun,
                hasLibraryContent, hasMentionsContent,
            });
            if (ragWillRun) {
                state.onLibraryProgress?.({ stage: 'rag' });
                await this.runRagStage(state, opts, rawQuestion, seen, parts, textParts, sources, labels);
                if (parts.some(p => p.kind === 'rag')) coverage = 'grounded';
                DebugLogger.ctx.debug('rag stage done', {
                    chars: textParts.filter(tp => tp.part.kind === 'rag').reduce((n, tp) => n + tp.text.length, 0),
                });
            }

            // ── Финальная сборка ──────────────────────────────────────────────────
            const contextText = this.joinAndClip(textParts, maxChars);
            const sourceName = labels.filter(Boolean).join(' + ') || 'Vault';

            const result: AssembledContext = {
                contextText,
                sourceName,
                sources,
                coverage,
                parts,
                alternatives: alternatives.length > 0 ? alternatives : undefined,
                // [DEEP] Прокидываем курсор library для продолжения.
                libraryCursor,
                // [v6] Прокидываем первый library hit для footer'а.
                libraryFirstHit,
                // [P0-FIX-20] Прокидываем searchPath для Notice в ChatView.
                searchPath: librarySearchPath,
                additionalNotFound: libraryAdditionalNotFound,
                libraryText: textParts.filter(tp => tp.part.kind === 'library' && tp.text).map(tp => tp.text).join('\n\n'),
                librarySources,
                searchIncomplete: librarySearchIncomplete,
            };

            DebugLogger.ctx.info('assemble() complete', {
                coverage,
                sourceName,
                parts: parts.map(p => `${p.kind}(${p.trueSource},${p.chars})`).join(' '),
                sourcesCount: sources.length,
                contextChars: contextText.length,
                durationMs: Date.now() - t0,
            });

            return result;
        } finally {
            endGroup();
        }
    }

    // =========================================================================
    //  СТАДИИ
    // =========================================================================

    /**
     * Pre-stages: selection / page / note через ContextRouter.
     * Map'ит selectedContext → scopeOverride для ContextRouter.
     */
    private async runPreStages(
        state: AssemblerState,
        opts: AssembleOptions,
        seen: Set<string>,
        parts: AssembledPart[],
        textParts: { text: string; part: AssembledPart }[],
        sources: SourceRef[],
        labels: string[],
    ): Promise<void> {
        try {
            const scopeOverride = this.mapToRouterScope(state.selectedContext);
            // [FIX] Передаём реальное выделение, а не '' (как делал прежний
            // ChatView.getActiveContextText). ContextRouter использует его
            // в режиме 'selection'.
            const routerState: RouterState = {
                activeFile: state.activeFile,
                activeView: state.activeView,
                selection: state.selection,
                scopeOverride,
            };
            const routed = await this.contextRouter.resolve(null, routerState);
            const noteMaxChars = opts.noteMaxChars ?? this.DEFAULT_NOTE_MAX_CHARS;

            if (!routed.contextText) return;

            // Map router mode → AssembledPart.
            if (routed.mode === 'selection') {
                this.addPart(parts, textParts, sources, labels, seen, {
                    kind: 'selection', label: 'Selection',
                    text: routed.contextText, trueSource: 'selection',
                    sourceRefs: routed.sources.map(s => ({ ...s, label: 'Selection' })),
                    dedupKey: (s) => s.path,
                });
            } else if (routed.mode === 'page') {
                this.addPart(parts, textParts, sources, labels, seen, {
                    kind: 'page', label: routed.sourceName,
                    text: routed.contextText, trueSource: 'page',
                    sourceRefs: routed.sources.map(s => ({ ...s, label: 'Page' })),
                    dedupKey: (s) => s.page != null ? `${s.path}#${s.page}` : s.path,
                });
            } else if (routed.mode === 'document' && state.selectedContext === 'content') {
                // Whole active note injected (short note or no query).
                // [Batch 3] Truncate long notes — библиотечный поиск подаёт
                // остальное релевантными фрагментами по каждому вопросу.
                let t = routed.contextText;
                let labelSuffix = '';
                if (t.length > noteMaxChars) {
                    t = t.slice(0, noteMaxChars)
                        + '\n\n[…документ длинный — остальное подаётся релевантными фрагментами по каждому вопросу…]';
                    labelSuffix = ' (фрагменты по запросу)';
                }
                this.addPart(parts, textParts, sources, labels, seen, {
                    kind: 'note', label: routed.sourceName + labelSuffix,
                    text: t, trueSource: 'note',
                    sourceRefs: routed.sources.map(s => ({ ...s, label: 'Note' })),
                    dedupKey: (s) => s.path,
                });
            }
            // 'folder' / 'library' / 'none' → no pre-stage; rely on retrieval stages.
        } catch (e) {
            console.warn('[ContextAssembler] pre-stage failed:', e);
        }
    }

    /** Library stage: LibraryRetriever.gather + сбор SourceRef с raw-цитатами. */
    private async runLibraryStage(
        state: AssemblerState,
        opts: AssembleOptions,
        rawQuestion: string,
        seen: Set<string>,
        parts: AssembledPart[],
        textParts: { text: string; part: AssembledPart }[],
        sources: SourceRef[],
        labels: string[],
        alternatives: AltSource[],
        librarySources: SourceRef[] = [],
    ): Promise<{ additionalNotes?: LibraryBundle['additionalNotes']; cursor: LibraryCursor | undefined; firstHit: AssembledContext['libraryFirstHit'] | undefined; searchPath?: LibrarySearchPath; additionalNotFound?: boolean; searchIncomplete?: LibraryBundle['searchIncomplete'] }> {
        try {
            const lr: Retriever & ChapterReader = this.plugin.libraryRetriever;  // [Э3.3 / 3.x] сегрегация + R-3 (без as any)
            if (!lr?.gather) {
                return { cursor: undefined, firstHit: undefined, searchIncomplete: state.bookScope
                    ? { reason: 'book-unavailable', total: 1, remaining: 1 } : undefined };
            }

            // [B2/a2] Continuation/within-cursor больше НЕ обрабатываются здесь —
            // канонический путь короткого замыкания живёт в ChatView.sendMessage.
            // Сюда assemble попадает только для СВЕЖЕГО поиска: курсор не передаём.
            const forceGlobalLibrary = state.forceGlobalLibrary ?? state.forceGlobal ?? false;
            const deepMode = state.libraryDeepMode === true
                || (state.libraryDeepMode === undefined && forceGlobalLibrary);

            DebugLogger.ctx.debug('library stage config', {
                deepMode,
                forceGlobalLibrary,
            });

            // [PR-5] libraryExtraTerms — доп. термины (напр. алиасы) OR'ятся
            // в library-поиск, не загрязняя rawQuestion для Mentions/RAG.
            // [P0-FIX-18] Пробрасываем forceLibraryMode из AssemblerState.
            // Раньше этот флаг НЕ доходил до ContextAssembler path — кнопка
            // «Force Library» работала только для {{library}} placeholder.
            // [Stage 6A] Пробрасываем forceBodySearch из AssemblerState —
            // кнопка «🔍 Force Deep Search» пропускает Phase 1 и сразу
            // уходит в tryBodyFallback (TranslationIndex.findRareTerms).
            if (state.librarySearchScope?.aborted) return { cursor: undefined, firstHit: undefined };
            state.onLibrarySearchStart?.();
            const libBundle = await lr.gather(rawQuestion, {
                isInteractionActive: state.isLibraryInteractionActive,
                onProgress: state.onLibraryProgress,
                signal: state.signal,
                cancellationKey: state.libraryCancellationKey,
                maxHits: opts.libraryMaxHits ?? this.DEFAULT_LIB_HITS,
                anchorFile: state.bookScope ? null : (state.anchorFile ?? state.activeFile ?? null),
                bookSearch: !!state.bookScope,
                forceBook: state.bookScope?.outlinePath,
                extraTerms: state.libraryExtraTerms,
                // [A3 FIX] Пробрасываем forceSearchTerms — для `тема: X` это
                // полный текст topic + individual tokens, минуя classification.
                forceSearchTerms: state.libraryForceSearchTerms,
                deepMode,
                forceLibraryMode: !state.bookScope && state.forceLibraryMode === true,
                forceBodySearch: state.forceBodySearch === true,
                // [Phase 4.7 / B-SEC FIX] Propagate enableSecondaryWordSearch
                // setting so deepExtractPage can skip findBestPagesForTerms
                // when user disabled secondary word search.
                enableSecondaryWordSearch: (this.plugin as any).settings?.enableSecondaryWordSearch !== false,
                deep: {
                    pageMaxChars: 50000,
                    nextBookOnOverflow: true,
                    // [D-Э3-1 / Э3.3-3.x — ЛАТЕНТНЫЙ БАГ, вскрыт сегрегацией]
                    // wholeChapterMode / maxWholeChapterPages / maxChapterChars
                    // ранее передавались ВНУТРИ deep — но deep: LibraryDeepOptions
                    // этих полей не содержит, а deepExtractPage читает их с
                    // ВЕРХНЕГО уровня opts. Распространение «PR-7 FIX B» было
                    // иллюзорным (поля молча игнорировались), поведение всегда
                    // определялось fallback'ами deepExtractPage (?? settings ?? 5).
                    // Поля удалены (поведение бит-в-бит то же); реальное
                    // распространение опций — решение для Э5 (замечен дрейф
                    // дефолта 3-vs-5, в runtime никогда не действовал).
                },
            });
            if (state.librarySearchScope?.aborted) return { cursor: undefined, firstHit: undefined };
            const shelfOnly = libBundle?.cursor?.shelfOnly ? libBundle.cursor : undefined;
            if (!libBundle || libBundle.source === 'none') return {
                additionalNotes: libBundle?.additionalNotes, cursor: shelfOnly,
                firstHit: undefined, searchIncomplete: libBundle?.searchIncomplete,
            };

            const t = lr.asGroundingText(libBundle);
            if (!t) return { additionalNotes: libBundle.additionalNotes, cursor: shelfOnly, firstHit: undefined, searchIncomplete: libBundle.searchIncomplete };

            const label = `Литература${libBundle.note ? `: ${libBundle.note.basename}` : ''}`;
            const part: AssembledPart = {
                kind: 'library', label, chars: t.length, trueSource: 'library',
            };
            parts.push(part);
            textParts.push({ text: t, part });
            labels.push(label);

            // Сбор SourceRef с raw-цитатами (A4 — дословные wikilinks).
            // [v7 FIX M1] Унифицированный дедуп-ключ: ${pdfPath}#${page}.
            // Прежний код использовал pdfName (из wikilink) для library и
            // full path для RAG — ключи не совпадали, дедуп не работал.
            // Теперь: если есть pdfName — резолвим в pdfPath через metadataCache.
            for (const h of (libBundle.hits || [])) {
                if (h.source === 'pdf' && h.pdfName) {
                    // Резолвим pdfName в реальный путь для консистентного ключа.
                    const pdfFile = this.app.metadataCache.getFirstLinkpathDest(h.pdfName, h.filePath);
                    const pdfPath = (pdfFile && typeof (pdfFile as any).path === 'string')
                        ? (pdfFile as any).path : h.pdfName;
                    const key = `${pdfPath}#${h.pdfPage}`;
                    const ref = {
                        path: h.filePath,
                        page: h.pdfPage,
                        raw: h.rawCite,
                        label: h.heading,
                    };
                    librarySources.push(ref);
                    if (seen.has(key)) continue;
                    seen.add(key);
                    sources.push(ref);
                } else {
                    // [CA-5] Дедуп section-hits по filePath#heading (не только filePath).
                    const key = `${h.filePath}#${h.heading}`;
                    librarySources.push({ path: h.filePath, label: h.heading });
                    if (seen.has(key)) continue;
                    seen.add(key);
                    sources.push({ path: h.filePath, label: h.heading });
                }
            }

            // Альтернативы (B.5 пассивно) — только если нет курсора (не deepMode).
            if (!libBundle.cursor && libBundle.alternatives) {
                alternatives.push(...libBundle.alternatives);
            }

            // [v6] Извлекаем первый hit для footer'а (даже без cursor).
            const firstHit = libBundle.hits && libBundle.hits.length > 0
                ? {
                    noteName: libBundle.hits[0].noteName,
                    filePath: libBundle.hits[0].filePath,
                    heading: libBundle.hits[0].heading,
                    pdfName: libBundle.hits[0].pdfName,
                    pdfPage: libBundle.hits[0].pdfPage,
                    rawCite: libBundle.hits[0].rawCite,
                }
                : undefined;

            // [DEEP] Возвращаем курсор для продолжения.
            // [P0-FIX-20] Также возвращаем searchPath из libBundle — для Notice.
            // [Phase 9 / v24] LibraryBundle.additionalNotFound is now declared in the interface (no `as any` cast).
            return { additionalNotes: libBundle.additionalNotes, cursor: libBundle.cursor, firstHit, searchPath: libBundle.searchPath, additionalNotFound: libBundle.additionalNotFound === true, searchIncomplete: libBundle.searchIncomplete };
        } catch (e) {
            if (isSearchCancelled(e) || state.signal?.aborted) {
                checkSearchSignal(state.signal);
                throw e;
            }
            console.warn('[ContextAssembler] library stage failed:', e);
            return { cursor: undefined, firstHit: undefined, searchPath: undefined, additionalNotFound: false,
                searchIncomplete: state.bookScope ? { reason: 'book-unavailable', total: 1, remaining: 1 } : undefined };
        }
    }

    /** Mentions stage: MentionsRetriever.gather + честный trueSource. */
    private async runMentionsStage(
        state: AssemblerState,
        opts: AssembleOptions,
        rawQuestion: string,
        seen: Set<string>,
        parts: AssembledPart[],
        textParts: { text: string; part: AssembledPart }[],
        sources: SourceRef[],
        labels: string[],
    ): Promise<void> {
        try {
            const mr = (this.plugin as any).mentionsRetriever;
            if (!mr?.available?.()) return;

            const mrBundle = await mr.gather(rawQuestion, {
                hybrid: true,
                maxHits: opts.mentionsMaxHits ?? this.DEFAULT_MENTIONS_HITS,
            });
            if (!mrBundle || mrBundle.source === 'none') return;

            const t = mr.asGroundingText(mrBundle);
            if (!t) return;

            // [CA-2/MR-3] Честный провенанс: учитываем type в hits.
            const hasSemantic = mrBundle.hits.some((h: any) => h.type === 'related');
            const hasMentions = mrBundle.hits.some((h: any) => h.type !== 'related');
            const trueSource: TrueSource =
                hasSemantic && !hasMentions ? 'semantic' :
                hasMentions ? 'mentions' :
                'semantic';  // fallback (не должно случиться после source check)
            const label = mrBundle.note?.basename ?? 'Mentions';
            const part: AssembledPart = {
                kind: 'mentions', label, chars: t.length, trueSource,
            };
            parts.push(part);
            textParts.push({ text: t, part });
            labels.push(label);

            for (const h of (mrBundle.hits || [])) {
                if (seen.has(h.path)) continue;
                seen.add(h.path);
                sources.push({ path: h.path, label: h.heading });
            }
        } catch (e) {
            console.warn('[ContextAssembler] mentions stage failed:', e);
        }
    }

    /**
     * RAG stage: fallback по длине (до P4 confidence-based).
     *
     * [PR-3] Использует getContextWithSources — обёртку, возвращающую
     * { text, sources }. Когда sources появятся (PR-8: RagRetriever
     * отдаёт метаданные чанков), дедуп reference-PDF между Library и RAG
     * заработает автоматически через общий `seen` (по `pdfPath#page`).
     *
     * Сейчас sources=[] — дедуп не работает, но RAG-текст всё равно
     * добавляется в contextText. Это известное ограничение.
     */
    private async runRagStage(
        state: AssemblerState,
        opts: AssembleOptions,
        rawQuestion: string,
        seen: Set<string>,
        parts: AssembledPart[],
        textParts: { text: string; part: AssembledPart }[],
        sources: SourceRef[],
        labels: string[],
    ): Promise<void> {
        try {
            const rag = (this.plugin as any).ragManager;
            if (!rag) return;

            // [FIX] На mobile RAG недоступен — пропускаем stage без Notice.
            // ensureRagReady() показывает Notice "RAG not available on mobile" —
            // но RAG это лишь fallback, library/mentions работают независимо.
            if (this.plugin.isMobile) {
                DebugLogger.ctx.debug('rag stage: skipped on mobile');
                return;
            }

            // [G1] Если vectorStore не загружен — async lazy-init, пропускаем stage.
            if (!rag?.vectorStore?.isLoaded) {
                DebugLogger.ctx.info('rag stage: vectorStore not loaded, scheduling ensureRagReady');
                // Асинхронно запускаем — не ждём. RAG будет готов для следующего turn.
                void this.plugin.ensureRagReady?.().then(ready => {
                    if (ready) DebugLogger.ctx.info('rag ready for next turn');
                    else DebugLogger.ctx.warn('rag ensureRagReady failed');
                }).catch(e => {
                    DebugLogger.ctx.warn('rag ensureRagReady error', e);
                });
                return;
            }

            // [G2] forceGlobalRag (с back-compat).
            const forceGlobalRag = state.forceGlobalRag ?? state.forceGlobal ?? false;
            const scope: RagScope = forceGlobalRag ? 'global' : this.resolveScope(state);
            const current = scope === 'global' ? null : state.activeFile;

            // [PR-3] Используем getContextWithSources — заглушка, пока RAG
            // не отдаёт метаданные. Когда sources появятся — дедуп сработает.
            const ragResult = rag.getContextWithSources
                ? await rag.getContextWithSources(
                    rawQuestion, current, scope, null,
                    opts.ragLimit ?? this.DEFAULT_RAG_LIMIT,
                  )
                : { text: await rag.getContext(
                    rawQuestion, current, scope, null,
                    opts.ragLimit ?? this.DEFAULT_RAG_LIMIT,
                  ), sources: [] as SourceRef[] };

            if (!ragResult.text || !ragResult.text.trim()) return;

            const label = scope === 'local'
                ? (state.activeFile?.basename ?? 'Документ')
                : scope === 'folder'
                    ? (state.activeFile?.parent?.path ?? 'Папка')
                    : 'Библиотека (RAG)';
            const part: AssembledPart = {
                kind: 'rag', label, chars: ragResult.text.length, trueSource: 'rag',
            };
            parts.push(part);
            textParts.push({ text: ragResult.text, part });
            labels.push(label);

            // [PR-3] Дедуп reference-PDF между Library и RAG (узел 6-дедуп).
            // Когда RAG начнёт отдавать sources (PR-8), общий seen по
            // `pdfPath#page` исключит двойной счёт одного и того же разворота.
            for (const s of (ragResult.sources || [])) {
                const key = s.page != null ? `${s.path}#${s.page}` : s.path;
                if (!seen.has(key)) {
                    seen.add(key);
                    sources.push(s);
                }
            }
        } catch (e) {
            console.warn('[ContextAssembler] rag stage failed:', e);
        }
    }

    // =========================================================================
    //  HELPERS
    // =========================================================================

    /** Map chat selectedContext → ContextRouter scopeOverride. */
    private mapToRouterScope(selectedContext: string): ContextScope {
        switch (selectedContext) {
            case 'selection': return 'selection';  // router falls through to 'auto' if empty
            case 'content':   return 'auto';        // wholeFile / page
            case 'library':   return 'none';        // no ambient — retrieval only
            case 'none':      return 'none';
            default:          return 'auto';
        }
    }

    private resolveScope(state: AssemblerState): RagScope {
        switch (state.selectedScope) {
            case 'document': return 'local';
            case 'folder':   return 'folder';
            case 'library':  return 'global';
            default:         return 'global';
        }
    }

    /** Универсальный add-part: текст, ярлык, провенанс, дедуп. */
    private addPart(
        parts: AssembledPart[],
        textParts: { text: string; part: AssembledPart }[],
        sources: SourceRef[],
        labels: string[],
        seen: Set<string>,
        args: {
            kind: ContextPartKind;
            label: string;
            text: string;
            trueSource: TrueSource;
            sourceRefs: SourceRef[];
            dedupKey: (s: SourceRef) => string;
        },
    ): void {
        if (!args.text) return;
        const part: AssembledPart = {
            kind: args.kind, label: args.label,
            chars: args.text.length, trueSource: args.trueSource,
        };
        parts.push(part);
        textParts.push({ text: args.text, part });
        labels.push(args.label);
        for (const s of args.sourceRefs) {
            const key = args.dedupKey(s);
            if (!seen.has(key)) {
                seen.add(key);
                sources.push(s);
            }
        }
    }

    /**
     * Пропорциональное clip'ание текстовых частей под общий потолок символов.
     * Floor 100 на каждую часть — чтобы малые части не исчезали при сильном
     * превышении. Гарантия: каждая часть, попавшая в textParts, получит ≥100
     * символов в contextText.
     */
    private joinAndClip(
        textParts: { text: string; part: AssembledPart }[],
        maxChars: number,
    ): string {
        if (textParts.length === 0) return '';
        const total = textParts.reduce((n, tp) => n + tp.text.length, 0);
        if (total <= maxChars) {
            return textParts.map(tp => tp.text).join('\n\n');
        }
        const floor = this.MIN_PART_CHARS;
        const n = textParts.length;
        // Сначала резервируем floor на каждую часть, потом распределяем остаток
        // пропорционально исходной длине.
        const reserved = floor * n;
        // [FIX CA-13] Раньше при reserved >= maxChars (например maxChars=300,
        // n=5) remaining=0, target=100 для каждой части, итог = 5×100 + 4×4 (\n\n)
        // = 516 символов — превышало maxChars. Теперь — hard cap: если reserved
        // больше или равен maxChars, делим maxChars поровну.
        if (reserved >= maxChars) {
            const per = Math.max(20, Math.floor(maxChars / n));
            return textParts.map(tp =>
                tp.text.length <= per ? tp.text : tp.text.slice(0, per).trimEnd() + '…'
            ).join('\n\n');
        }
        const remaining = Math.max(0, maxChars - reserved);
        const scaleBase = Math.max(1, total - reserved);
        const out = textParts.map(tp => {
            const target = floor + Math.floor(remaining * (tp.text.length / scaleBase));
            if (tp.text.length <= target) return tp.text;
            return tp.text.slice(0, target).trimEnd() + '…';
        });
        return out.join('\n\n');
    }
}

// ============================================================================
//  LibraryRetrieverTypes.ts
//
//  Типы и интерфейсы, используемые LibraryRetriever.
//
//  Этот модуль содержит ВСЕ публичные типы LibraryRetriever:
//    - LibraryHit, LibraryBundle, LibraryCursor, ShelfEntry,
//      LibraryDeepOptions, LIBRARY_CURSOR_VERSION, AltSource,
//      LibraryGatherOptions, OutlineMatch
//
//  А также внутренние типы, общие для нескольких модулей:
//    - LibraryPluginLike (interface для Library Search plugin API)
//    - Candidate (внутренний тип collectCandidates / gatherDeep)
//
//  LibraryRetriever.ts реэкспортирует всё из этого файла через
//  `export * from './LibraryRetrieverTypes'` — preserves backward compatibility.
// ============================================================================

import type { TFile } from 'obsidian';
// [PHASE 0 / G0] Тип трейса для LibraryBundle.trace (Док. 5, III.1).
// Type-only import — стирается при компиляции, цикла на runtime нет
// (SearchTrace.ts импортирует только types/searchEngine, не этот файл).
import type { QueryTrace } from './SearchTrace';

// [PR-15/PR-31] Concept type needed for cursor.mainConcept field.
// ConceptLike is a structural subset of Concept (ConceptBuilder.ts) —
// used for cursor serialization without importing ConceptBuilder
// (avoids circular dependency).
export interface ConceptLike {
    terms: string[];
    source: string;
    class: string;
    weight: number;
    synonyms?: string[];
    /** [PR-31/Q14] True if this is a previous main concept transferred to additionalConcepts
     * during fresh search. Used for context — LLM knows this was previously discussed. */
    isPrevious?: boolean;
}

export interface LibraryHit {
    /** The text is the outline note itself, not a PDF translation. */
    outlineNoteFallback?: boolean;
    /** Real note section that supported this hit during validation. */
    outlineEvidenceHeading?: string;
    /** Heading ancestry was derived from this exact local Markdown section. */
    markdownSectionVerified?: boolean;
    /** Participants independently supported by this source in a comparison. */
    comparisonParticipants?: string[];
    proximityContext?: import('./SearchProximity').ProximityContext;
    headingChain?: string[];
    retrievalScore?: number;
    retrievalQuality?: import('./RetrievalQuality').RetrievalQuality;
    noteName: string;
    filePath: string;
    heading: string;
    /** Original chapter heading/link, preserved as a stable source identity. */
    headingRaw?: string;
    text: string;
    source: 'pdf' | 'section';
    pdfName?: string;
    pdfPage?: number;
    rawCite?: string;
    /**
     * [PHASE 1 / prompt-system] Теги источника (lowercase), из outline-заметки
     * или translation-файла. Используются для tag-routed prompts: если в
     * контексте несколько источников с разными тегами, к system prompt
     * добавляется MULTI-SOURCE блок с инструкцией применять правила per-source.
     */
    tags?: string[];
}

export interface SearchIncompleteDetail {
    reason: 'unindexed-files' | 'linear-files' | 'provider-timeout' | 'provider-error'
        | 'translation-error' | 'parent-incomplete' | 'book-unavailable' | 'book-missing-outline'
        | 'book-missing-pdf' | 'book-ambiguous-pdf' | 'book-no-translation';
    total: number;
    remaining: number;
}

export type SearchIncomplete = SearchIncompleteDetail & { additional?: SearchIncompleteDetail[] };

export interface LibraryBundle {
    /** At least one body-search pass left part of its scope unchecked. */
    searchIncomplete?: SearchIncomplete;
    additionalNotes?: { path: string; heading: string; text: string }[];
    /** The two original participants; the instruction is added only at formatting time. */
    comparisonParticipants?: [string, string];
    qualityDiagnostics?: {
        requirements: import('./RetrievalQuality').SearchRequirement[];
        rejected: Array<{ key: string; heading: string } & import('./RetrievalQuality').RetrievalQuality>;
        distinctHits: number; switchable: number; target: number; relevance: 'unjudged';
    };
    note: TFile | null;
    hits: LibraryHit[];
    source: 'library' | 'none';
    alternatives?: AltSource[];
    cursor?: LibraryCursor;
    // [FIX L-17] Добавлен 'cursor-version-mismatch' — выставляется при
    // несовпадении LIBRARY_CURSOR_VERSION в gather().
    // [CUR-3 FIX] Расширенный набор navStatus для granular error surfacing.
    // Раньше stepInBook молчаливо no-op'ил при missing PDF/transFile —
    // пользователь видел пустой результат без объяснения. Теперь UI получает
    // конкретную причину и может показать notice + кнопку «Переоткрыть».
    navStatus?: 'ok'
        | 'end-of-book'
        | 'start-of-book'
        | 'cursor-version-mismatch'
        // [CUR-3] Новые статусы для ошибок навигации:
        | 'cursor-pdf-unavailable'     // плагин перевода не загружен
        | 'cursor-pdf-missing'          // PDF не найден в vault (rename/delete)
        | 'cursor-translation-page-empty' // файл есть, текст страницы не извлечён
        | 'cursor-translation-missing'  // .translations.md отсутствует
        | 'start-of-chapter';           // [CUR-12] зарезервировано для будущего
    /**
     * [AUDIT P1-2] Какой поисковый path сработал — для UI notice.
     * - 'library'  → обычный Library Search path
     * - 'body'     → TranslationIndex.findRareTerms fallback
     * - 'obsidian' → gatherDeepViaObsidianSearch fallback
     * - 'mixed'    → использовано несколько путей (D7, Ф1: назначается в
     *               pushBodyFallbackHit при добавлении body-hit в library-бандл)
     * - 'domain'   → domain-scoped body search
     * - 'chapter-explosion' → кандидаты порождены explosion-сканом заголовков
     *   [Ф1 / контракт] добавлен в union: код назначал его (:2395 базовой
     *   линии), но типа не было — P2. Синхронизировано с LibraryCore:434/588
     *   и ContextAssembler:122/328.
     *
     * ChatView проверяет это поле и показывает Notice при переходе на body/obsidian.
     */
    searchPath?: 'library' | 'body' | 'obsidian' | 'mixed' | 'domain' | 'chapter-explosion';
    /** [Phase 9 / v24] True if additional concepts were not found in chapter text. */
    additionalNotFound?: boolean;
    // [Э1.1 / D-1] Поле withinCursorFallback удалено вместе с мёртвым
    // gatherWithinCursor (0 вызывателей): единственный сеттер был внутри
    // удалённого метода, читателей не было вовсе. Сигнал whole-chapter
    // fallback живёт в navNote (строковый контракт ChatView не менялся).
    /**
     * [PHASE 0 / G0 — Док. 5, III.1] Трейс запроса: тайминги стадий, воронка
     * кандидатов, счётчики пассов, декомпозиция скора каждого кандидата,
     * снапшот searchEngine на старте запроса.
     *
     * Заполняется ТОЛЬКО когда searchEngine.debugScoreTrace=true или
     * opts.collectTrace=true (GoldenRunner). Аддитивное опциональное поле —
     * читатели без него не меняются; сериализуется в JSON снапшотов golden-набора.
     * Инвариант G0: трейс не меняет поведение (снапшоты с трейсом и без
     * идентичны — проверяется прогоном GoldenRunner).
     */
    trace?: QueryTrace;
}

// [HYBRID-CONTEXT] — extensions to LibraryCursor below were merged into the
// interface further down (after all existing fields). See lines marked
// "[HYBRID-CONTEXT]" inside LibraryCursor.

export interface LibraryCursor {
    /** Runtime progress of the background corpus scan for this cursor. */
    searchCoverage?: {
        status: 'running' | 'complete' | 'partial' | 'cancelled';
        filesFinished: number;
        filesTotal: number;
        bodyUnavailable: number;
        parentRemaining?: number;
    };
    /** This shelf belongs to one explicit, source-scoped book search. */
    bookSearch?: boolean;
    /** Candidate shelf is available but no source has been opened yet. */
    shelfOnly?: boolean;
    comparisonParticipants?: [string, string];
    searchRequirements?: import('./RetrievalQuality').SearchRequirement[];
    originalQuery?: string;
    resolvedHitShelf?: boolean;
    /** [PHASE 5-В / Д4] Стабильный id сессии (переживает shallow-копии). */
    cursorId?: string;
    outlinePath: string;
    pdfLinktext: string;
    pdfPath: string;
    chapterFrom: number;
    chapterTo: number;
    availablePages: number[];
    currentPage: number;
    rawCite: string;
    heading: string;
    bookName: string;
    shelf: ShelfEntry[];
    currentIndex: number;
    kind: 'book' | 'article';
    articleChunkIndex?: number;
    cursorVersion?: number;
    beyondChapter?: boolean;
    /**
     * [Phase 7 / v24 / B1-3] Snapshot of `availablePages` at the moment of the
     * FIRST beyond-chapter transition. Preserved across subsequent beyond→back
     * transitions so that returning from beyond restores the original chapter
     * page set (instead of using `bookPages` or the post-beyond shrunk set).
     *
     * Set once by stepBuildResult when `actualBeyond` is true and the field is
     * not yet populated. Cleared implicitly when a brand-new cursor is built
     * (i.e. on a fresh library search, not on pagination).
     */
    originalChapterPages?: number[];
    hasMoreInBook?: boolean;
    navNote?: string;
    /** [NEW] true если shelf содержит body-matches из TranslationIndex.
     * В этом случае shelf entries уже имеют pdfLinktext+page (lazy не нужен),
     * и переключение идёт через gatherBodySwitchToIndex (а не gatherSwitchBook). */
    isBodyShelf?: boolean;
    /** [STREAMLINE] true если cursor построен через Obsidian search fallback.
     * В этом случае нет PDF-источника — только markdown-файлы. UI может
     * показывать badge «Obsidian Search» вместо «PDF стр. N». */
    isObsidianSearch?: boolean;
    /**
     * [AUDIT P1-2/UX-4] Какой поисковый path сработал для этого cursor.
     * Берётся из bundle.searchPath при создании cursor.
     * UI использует для badge в footer.
     */
    searchPath?: 'library' | 'body' | 'obsidian' | 'domain' | 'chapter-explosion';

    /**
     * [PHASE 1 / prompt-system] Теги из outline-заметки (lowercase).
     *
     * Заполняется при создании cursor из outline-заметки (readTags(outlinePath)).
     * Для body-shelf cursor'ов без outline — из translation-файла.
     *
     * Используется в ChatView/ContextAssembler для tag-routed prompts:
     * selectPromptModules(cursor.outlineTags, query, config) выбирает
     * доменные модули (фармакология, гистопатология и т.д.) и добавляет
     * их к system prompt.
     *
     * См. promptModules.ts для деталей.
     */
    outlineTags?: string[];

    /**
     * [PHASE-2-CHAPTER-MAP] Карта ключевых тем по страницам главы.
     *
     * Строится в background после первого library search — извлекает
     * структурные ключевые слова (диагностика, лечение, УЗИ, etc.)
     * и semantic headings из сырого текста страниц.
     *
     * Используется для:
     *   1. Topic pills в footer ("На других страницах") — кликабельные,
     *      загружают конкретную страницу
     *   2. Точечный subject-query — вместо загрузки всех страниц, грузим 1-2
     *   3. System prompt — "стр. 7: УЗИ, стр. 8: лечение" для навигации LLM
     */
    chapterMap?: ChapterMapEntry[];

    /**
     * [PR-15 / Q14] Главные концепты запроса (Class-1: drug/nosology/entity).
     *
     * Сохраняются при создании cursor'а в deepExtractPage. Используются:
     *   - PR-17: thematic book preference (drug → фармакология books)
     *   - PR-22: whole chapter prompt ("focus on [mainConcept.terms]")
     *   - PR-21: secondary word search context
     *
     * Multi-concept Class-1 ("лимфома саркома") → оба в mainConcept (Q26).
     *
     * Migration (Q23): старые cursors без этого поля → undefined.
     * Consumers используют `cursor.mainConcept ?? []`.
     */
    mainConcept?: ConceptLike[];

    /**
     * [PR-15 / Q14] Дополнительные концепты (subsubject/species/generic/anatomy/procedure).
     *
     * Сохраняются для context (не для thematic preference).
     * Используются в PR-18: page selection — искать additionalConcepts.terms в главе.
     */
    additionalConcepts?: ConceptLike[];

    /**
     * [PR-15 / Q14] Последние secondary queries пользователя (дозировка, терапия, прогноз).
     *
     * Накапливаются при IN-CHAPTER WORD SEARCH (PR-21).
     * Используются в PR-22: whole chapter prompt — soft focus на secondaryWords.
     *
     * Migration: старые cursors → undefined → [].
     */
    secondaryWords?: string[];

    /**
     * [REGRESSION-FIX v3.1 / D4 page-focus] Непокрытые концептами токены
     * ИСХОДНОГО запроса (qs.uncoveredTokens на момент создания курсора:
     * «солидная» в «солидная карцинома молочной железы собаки» — не словарное
     * слово, концептом не стало, но именно оно дискриминирует секцию
     * «Солидная карцинома» внутри главы).
     *
     * Потребитель: gatherSwitchToShelfIndex (переключение главы через полку) —
     * фокус-страницы внутри переключаемой главы ищутся и по main-словам, и по
     * этим токенам (карта главы + body-скан); прежде switch искал ТОЛЬКО
     * additionalConcepts («собака») — запросный фокус терялся.
     *
     * Migration: старые cursors → undefined → деградация к прежнему поведению
     * (main-слова всё равно ищутся); LIBRARY_CURSOR_VERSION не поднимается
     * (поле данных, скоринг/порядок не затрагивает — паритет аргументации
     * волны 8 matchExcerpt).
     */
    uncoveredTokens?: string[];

    /**
     * [HYBRID-CONTEXT] Список страниц, просмотренных в текущей сессии работы
     * с этой главой. Заполняется при:
     *   - gatherChapterSummary (все страницы главы)
     *   - loadSinglePage (одна страница при перелистывании)
     *   - gatherWithinCursorMultiPage (несколько страниц по ключевым словам)
     *
     * Используется в buildHybridContextSystemMessage для инструкции боту:
     * «ранее просмотрены стр. N, M, K — можешь использовать их с пометкой
     *  „по ранее загруженному материалу"».
     *
     * Сбрасывается при: new-search, «Новая тема», clearConversation
     * (т.к. эти операции создают новый cursor).
     *
     * Limit: последние 10 страниц (FIFO, чтобы tail не разрастался).
     */
    viewedPages?: number[];

    /**
     * [HYBRID-CONTEXT] True если для этого cursor'а была загружена вся глава
     * через gatherChapterSummary. В этом случае history-based подход
     * имеет приоритет — бот может использовать любой материал из истории.
     *
     * Set by: gatherChapterSummary, _pendingWholeChapterQuery handler.
     * Cleared by: new-search (cursor reset), «Новая тема» button, clearConversation.
     */
    chapterLoadedInHistory?: boolean;
}

/**
 * [PHASE-2-CHAPTER-MAP] Одна запись в карте главы — ключевые слова на странице.
 *
 * keywords: структурные термины (из STRUCTURAL_TERMS Set) — "УЗИ", "лечение",
 *   "диагностика". Используются для match при subject-query.
 * topics: тексты semantic headings (подзаголовки крупным шрифтом) —
 *   "УЗИ-диагностика", "Нейтрофильный холангит". Используются для pill labels.
 */
export interface ChapterMapEntry {
    page: number;
    /** Структурные ключевые слова (lowercase) — для match. */
    keywords: string[];
    /** Тексты подзаголовков (original case) — для pill labels. */
    topics: string[];
}

/**
 * [Ф1 / контракт — Док. 5, III.2.3] ЕДИНЫЙ union поисковых путей.
 * До Ф1 существовало ТРИ рассинхронизированных union'а:
 *   LibraryRetrieverTypes (5 значений), LibraryCore (:434/:588 — 4),
 *   ContextAssembler (:122/:328 — 4); 'chapter-explosion' назначался кодом,
 *   но не имел типа (P2). Теперь все потребители импортируют этот alias.
 */
export type LibrarySearchPath =
    | 'library'            // каскад по outline-заметкам (внешний плагин)
    | 'body'               // TranslationIndex / BodySearchCache fallback
    | 'obsidian'           // прямой скан .md (deep-only)
    | 'domain'             // domain-scoped body search
    | 'mixed'              // D7: выдача из ≥2 путей (назначается с Ф1)
    | 'chapter-explosion'; // кандидаты из explosion-скана заголовков

export interface ShelfEntry {
    /** Specific broader heading awaiting original-query proof. */
    relatedTopic?: boolean;
    /** A fallback candidate shown only to fill a small shelf. */
    isWeakAlternative?: boolean;
    /** Candidate was not yet checked against the actual source. */
    needsSourceCheck?: boolean;
    markdownSectionVerified?: boolean;
    /** Participants that this particular comparison source must support. */
    comparisonParticipants?: string[];
    retrievalQuality?: import('./RetrievalQuality').RetrievalQuality;
    originalBodyEvidence?: import('./OriginalBodyEvidence').OriginalBodyEvidence;
    chapterEvidence?: import('./ChapterSearch').ChapterEvidence;
    queryEvidence?: import('./SearchEvidence').QueryEvidence;
    outlinePath: string;
    bookName: string;
    heading: string;
    headingRaw?: string;
    /**
     * [TS-1 FIX] Parent heading chain — array of ancestor section headings.
     * Example: heading="5.2.1. Алопеция" → headingChain=["5. Кожные заболевания", "5.2. Алопеция и гипотрихоз"]
     * Used by UI to show parent section in tooltip on hover.
     * Empty array for flat outlines (no hierarchy).
     */
    headingChain?: string[];
    /** Closest outline ancestor for display only; does not affect relevance. */
    displayParentHeading?: string;
    score: number;
    pdfLinktext?: string;
    page?: number;
    rawCite?: string;
    visited?: boolean;
    selected?: boolean;
    pageCount?: number;
    pageFrom?: number;
    pageTo?: number;
    currentPage?: number;
    /** [NEW] Какие термины из запроса совпали в heading (для подсветки в dropdown) */
    matchedTerms?: string[];
    /** [NEW] true для top-N matches по score (для visual distinction в dropdown) */
    isTopMatch?: boolean;
    /**
     * [Волна 8 / SHELF-CONTEXT] Tooltip-готовая выдержка текста, где найдено
     * совпадение: ±10 слов вокруг первого вхождения терма запроса, совпавшие
     * слова в [скобках], строки ≤78 симв., ≤3 строк (buildMatchContextExcerpt).
     * Источники: body-полка (BodyMatch.snippet), deep top-3
     * (ConfirmedHit.bodySnippet), obsidian-фолбэк (excerpt). undefined →
     * tooltip без строки контекста (базовое поведение). Дисплей-поле:
     * скоринг/порядок/данные поиска не затрагивает; нормализация и дедуп
     * мутируют записи in-place — поле выживает. Опциональность сохраняет
     * обратную совместимость старых курсоров (версия курсора не поднимается).
     */
    matchExcerpt?: string;
    /**
     * [Волна 11 / SHELF-CTX-BODY] Путь .translations.md, который body-движок
     * РЕАЛЬНО читал при поиске (источник сниппета matchExcerpt). Проставляется
     * bodyBuildShelf для всех body-каналов (body-полка, domain-полка раунда 2
     * расширенного пасса). Это источник истины для загрузки контекса главы по
     * клику: gatherBodyChapterSwitch читает файл напрямую, минуя повторный
     * вывод PDF/границ из outline-заметки и frontmatter-pdf-source. undefined
     * (outline-каналы, раунд 1, старые курсоры) → прежний outline-путь
     * switch-а. Опциональное поле данных: скоринг/порядок/UI не затрагивает,
     * LIBRARY_CURSOR_VERSION не поднимается (паритет аргументации волны 8).
     */
    transFilePath?: string;
    /**
     * [Ф1 / единая шкала 0–100 — Док. 5, III.2.4] Сырой балл ДО нормализации
     * (BM25 для body-полки, «концепты×10 + термины» для obsidian-полки).
     * Заполняется только при нормализации; для дебага/трейса (R11 — потери
     * сырых значений нет). Library-полка: score уже нормализован в
     * collectCoverageFilter, rawScore не пишется (evidence-декомпозиция —
     * в ScoredCandidateData).
     */
    rawScore?: number;
    /**
     * [Ф2 / Док. 5, III.3.3] Kind записи полки (из Candidate.kind / kind-кэша).
     * undefined → запись попадает в общую (книжную) группу — обратная
     * совместимость старых курсоров. UI группирует «Книги»/«Статьи» только
     * когда хотя бы у одной записи есть kind (флаг OFF → секций нет).
     */
    kind?: 'book' | 'article';
    /** [Ф3 / III.4.5] Кандидат расширенного пасса — метка на полке. */
    parentCandidate?: boolean;
    /** [Ф4 / III.5.3] Доменный приоритет — метка на полке (по образцу is-no-translation). */
    domainPriority?: boolean;
    /** [Ф7 / III.8.5] Тег #приоритет — метка на полке. */
    priority?: boolean;
    /** [Ф7 / III.8.5] Якорная книга — метка на полке. */
    anchorNote?: boolean;
    /**
     * [Ф1c / Р5-3] Якорная страница записи — список литературы
     * (ConfirmedHit.isReferences ← isLikelyReferences: плотность годов
     * ≥ 3/КБ). Дисплей-метка «[литература]» (бейдж + строка статуса в
     * tooltip); скоринг/порядок/данные поиска НЕ затрагивает. Поле
     * опционально — обратная совместимость старых курсоров сохраняется
     * (версия курсора не поднимается, по аргументации matchExcerpt).
     */
    isReferences?: boolean;
    /**
     * [Ф2b / Р4-2] Подзаголовок записи — объемлющая L-пилюля (заголовок =
     * resolvedTopic, пилюля окна [L, L+2]). Заполняется только в
     * bodyBuildShelf за флагом deepSearchConcentrationMode; UI показывает
     * серой строкой под заголовком («CHAPTER 117 · Гематология лагоморфов»
     * рядом с «LEUKON»). undefined → без подзаголовка (базовое поведение,
     * обратная совместимость старых курсоров — версия не поднимается).
     */
    chapterTitle?: string;
    /**
     * [Ф2b / Р3-1] Концентрационный скор ЯКОРНОЙ страницы записи (CD;
     * диагностика/трейс — ранжирование по score = normalize(G)). Только при
     * deepSearchConcentrationMode и только у кеш-движка (линейный фолбэк
     * поле не пишет).
     */
    cdScore?: number;
    /**
     * [Ф2b / §4-8] Агрегат главы G = max CD × (1 + ln(1 + coPages)) —
     * сырое значение ДО нормализации (паритет rawScore; диагностика).
     */
    chapterScore?: number;
    /**
     * [KM-14 / P0-d / Спринт 1 §3.6] Запись порождена ЛИНЕЙНЫМ движком-
     * фолбэком (findRareTerms), а не кеш-движком v6: сырая шкала
     * (matchedConcepts × 10 + бонусы) несоизмерима с CD/G каскада, поэтому
     * полка держит ДВЕ ПОЛОСЫ (каскадные G-якоря выше линейных записей —
     * якорь главы не вытесняется сырым скором одной страницы, D-3).
     * Телеметрия: доля isLinear в топ-полке (debug-лог/GoldenRunner —
     * наблюдаемое, а не молчаливое понижение). Обратная совместимость
     * старых курсоров — версия не поднимается (опциональное поле).
     */
    isLinear?: boolean;
    /** Body score before lane scaling; comparable across background batches. */
    bodyRawScore?: number;
    /** Class/domain tag multiplier applied to this body result. */
    thematicBoost?: number;
    /** Configured priority-tag multiplier applied to a body result. */
    priorityTagBoost?: number;
    /**
     * [HOTFIX-11] Глава подгружена ФОНОВЫМ расширенным пассом (после старта
     * ответа). true только у записей, добавленных через deferred-подгрузку;
     * «родные» записи каскада не помечены. UI может подсветить группу
     * «подгруженных» записей и бейдж «+N» на кнопке полки.
     */
    extendedPass?: boolean;
    /**
     * [HOTFIX-16 / С1] Body-полка: сколько СТРАНИЦ этой главы совпало с
     * запросом (1 + свёрнутые при chapter-dedup). Заполняется только в
     * bodyBuildShelf (dedupeBodyShelfByChapter); для library-полки поле
     * не пишется. UI может показывать «×N страниц» в dropdown/трейсе.
     */
    pageHits?: number;
    /**
     * [REGRESSION-FIX v3.1 / D4 page-focus] Страницы map-хитов (B1 map-rescue
     * T1/T2 + topics-pass) для этой главы — «строка „Солидная карцинома"
     * живёт на стр. N». Переживают конверсию кандидат → запись полки;
     * потребитель — gatherSwitchToShelfIndex: при переключении на эту главу
     * курсор и загружаемый текст стартуют с фокус-страниц (прежде switch
     * грузил первую страницу главы + additional-страницы — запросный фокус
     * терялся, «pill явно существует, а ИИ контент не получил»).
     * Дисплей-поле данных: скоринг/порядок/UI-группировка не затрагивает;
     * нормализация и дедуп мутируют записи in-place — поле выживает.
     */
    mapRescuePages?: number[];
    /** [Э2 / волна 2 — C-1] Канал-источник скора (проставляет ShelfScoreNormalizer). */
    scoreOrigin?: import('./LibraryShelfFinalizer').ShelfScoreOrigin;
    /**
     * [AUDIT UX-7] true если для PDF есть .translations.md файл (можно прочитать страницы).
     * false — перевод отсутствует, fallback на содержимое outline-заметки.
     * undefined — статус ещё не проверен (UI трактует как "возможно есть").
     *
     * Устанавливается:
     *   - В gatherDeep после preResolveShelfTranslations() — для всех shelf entries.
     *   - В gatherSwitchBook при первой попытке чтения — если transFile не найден.
     */
    hasTranslation?: boolean;
}

export interface LibraryDeepOptions {
    /** @internal Shared search lifecycle for fallback/navigation. */
    execution?: import('./SearchExecution').SearchExecution;
    pageMaxChars?: number;
    pageOffset?: number;
    nextBookOnOverflow?: boolean;
    direction?: 1 | -1;
}

export const LIBRARY_CURSOR_VERSION = 3;

/**
 * [PHASE 5-В / Д4] Стабильный идентификатор сессии-курсора. Не сериализуется
 * отдельно от курсора и НЕ требует bump'а LIBRARY_CURSOR_VERSION (старые
 * сохранённые сессии остаются валидными — просто без id).
 * Назначение: shallow-копии курсора (например, {...cursor, secondaryWords})
 * сохраняют id → подписчики событий (chapterMapReady) матчат по id, а не по
 * ссылке — гонка «спиннер карты главы навсегда» (Ф5-В аудита) устранена.
 */
export function newCursorId(): string {
    return `cur-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** [PHASE 5-В] Тот же целевой курсор? По id при наличии, иначе по ссылке. */
export function isSameCursorTarget(
    a: { cursorId?: string } | null | undefined,
    b: { cursorId?: string } | null | undefined,
): boolean {
    if (!a || !b) return false;
    if (a.cursorId && b.cursorId) return a.cursorId === b.cursorId;
    return a === b;
}

export interface AltSource {
    book: string;
    cite: string;
    why: string;
}

export interface LibraryGatherOptions {
    /** Maximum time to wait for one external outline search; default 30 seconds. */
    providerTimeoutMs?: number;
    /** Abort the current request; cancellation rejects with AbortError. */
    signal?: AbortSignal;
    /** Calls in the same channel supersede each other. Independent callers use different keys. */
    cancellationKey?: string;
    /** Recent interaction in the view that owns this search. */
    isInteractionActive?: () => boolean;
    /** Progress before the foreground result is returned. */
    onProgress?: import('./SearchExecution').SearchProgressListener;
    /** @internal Shared lifecycle propagated to round/helper calls. */
    execution?: import('./SearchExecution').SearchExecution;
    /** @internal True only while the parent queue actually runs in background. */
    backgroundParentPass?: boolean;
    maxHits?: number;
    resolvePdf?: boolean;
    extraTerms?: string[];
    /** Validated, query-local alias hypotheses for uncovered requirements. */
    rescueAliases?: Record<string, string[]>;
    anchorFile?: TFile | null;
    wBook?: number;
    forceBook?: string;
    /** Search the entire explicitly selected source, never other books. */
    bookSearch?: boolean;
    /** @internal Verified exact translation paths for this book search. */
    bookTranslationPaths?: string[];
    /** @internal PDF identity checked against the selected outline. */
    bookPdfPath?: string;
    deepMode?: boolean;
    deep?: LibraryDeepOptions;
    cursor?: LibraryCursor;
    /**
     * [A3 FIX] Force search terms — добавляются к Phase 1 search terms напрямую,
     * минуя classification. Используется для `тема: X` — полный текст topic
     * ищется как phrase в outline headings, плюс все individual tokens.
     *
     * Без этого: "тема: рентген инородного тела" → class1Terms=['рентген'] (nosology),
     * "инородного тела" классифицируется как generic → Phase 1 не находит главу
     * "Инородные тела желудка" → уходит в body search.
     *
     * С этим: Phase 1 ищет ['рентген', 'инородного тела', 'инородного', 'тела'] →
     * находит главу по "инородного" (stem match с "Инородные").
     */
    forceSearchTerms?: string[];
    /**
     * [FORCE-LIBRARY] Принудительный library mode — не уходить в body fallback,
     * ослабленные рамки coverage filter и penalties.
     *
     * Когда срабатывать: пользователь уже попал в body search (searchPath='body')
     * и видит, что результаты нерелевантные. Кнопка «Force Library» в body
     * dropdown перезапускает gather с этим флагом.
     *
     * Что меняется:
     *   1. Coverage filter: 50% → 25% (более мягкий порог)
     *   2. BODY-14 penalty: ×0.4 → ×0.7, ×0.25 → ×0.5 (слабее штраф)
     *   3. BODY-DIVERSITY penalty: ×0.5 → ×0.8 (слабее штраф за 0 heading match)
     *   4. filterAndFallbackCandidates: НЕ запускает body fallback даже при
     *      только body-matches — использует существующих кандидатов
     *   5. gatherDeep: НЕ запускает body fallback на exhausted candidates
     *
     * Цель: дать пользователю control над тем, доверять ли body search или
     * попробовать вытянуть релевантные главы из library с ослабленным filter.
     */
    forceLibraryMode?: boolean;

    /**
     * [HOTFIX-11 / Ф3 — 2026-09-11] Пер-вызов override для deferredExtendedPass
     * (настройка searchEngine.deferredExtendedPass, default ON).
     *
     * - undefined → решение по настройкам (поведение чата);
     * - false → расширенный пасс при 1..N-1 кандидатах выполняется СИНХРОННО
     *   ДО ответа (прежняя семантика) — так GoldenRunner/LexicalSweepRunner
     *   исключают недетерминизм фоновой подгрузки полки из замеров
     *   (детерминизм G0: фоновая мутация shelf после возврата gather
     *   зависит от таймингов);
     * - true → форсировать отложенный режим независимо от настроек.
     *
     * На случай 0 кандидатов флаг не влияет: синхронная цепочка сохраняется
     * всегда (ответу не на чем стоять).
     */
    deferredExtendedPass?: boolean;

    /**
     * [RS / волна 6] Флаг карантинного rescue-раунда (rs-rescue-wave6-spec,
     * K22): устанавливается LibraryRescueStage при повторном gatherInner —
     * анти-вложенность (глубина ≤ 1: gather-обёртка пропускает стейдж) и
     * INT-6 (внутренний раунд не пишет miss-промахи). Пользовательский
     * вызов gather() этот флаг не передаёт.
     */
    rescueRound?: boolean;

    /**
     * [PDF-FIX-7] Whole-chapter mode: загрузить всю главу целиком, если
     * количество страниц ≤ maxWholeChapterPages. Default: true (из settings).
     *
     * Если true и глава ≤ 3 страниц → загрузить все страницы главы, склеить
     * с разделителями «--- стр. N ---», применить semantic extraction к каждой.
     * LLM видит главу целиком, без обрывов.
     *
     * Если глава > 3 страниц → fallback к текущему поведению (1 страница +
     * PDF-FIX-3 neighbors).
     */
    wholeChapterMode?: boolean;

    /**
     * [PDF-FIX-7] Максимум страниц главы для whole-chapter mode. Default: 5
     * (F3 FIX: было 3, увеличено — vet-учебники часто имеют главы 10-20 стр.).
     * Если глава больше — fallback к одной странице.
     */
    maxWholeChapterPages?: number;

    /**
     * [PDF-FIX-8] Максимум символов на главу (token budget). Default: 50000.
     * Если суммарный текст страниц главы превышает бюджет — берём только
     * ближайшие к текущей странице.
     */
    maxChapterChars?: number;

    /**
     * [Phase 4.7 / B-SEC FIX] Enable secondary word search (PR-21) в deepExtractPage.
     *
     * Когда true (default): deepExtractPage ищет top-1 страницу с additional word
     * в пределах chapterPages (PR-19 first + top-1 additional).
     *
     * Когда false: загружается только first page главы (no additional page search).
     *
     * ChatView передаёт this.plugin.settings.enableSecondaryWordSearch.
     * Если undefined — defaults to true (backward compat).
     */
    enableSecondaryWordSearch?: boolean;

    /**
     * [Stage 6A / FORCE-DEEP-SEARCH] Принудительный body search — пропустить
     * Phase 1 (library search по outline-заметкам) и сразу вызвать
     * tryBodyFallback (TranslationIndex.findRareTerms — поиск по полному
     * тексту переводов PDF).
     *
     * Когда срабатывать: пользователь видит, что обычный library search
     * вернул нерелевантные результаты (или вообще ничего), и явно просит
     * глубокий поиск. Кнопка «🔍 Force Deep Search» в footer actionbar
     * перезапускает gather с этим флагом.
     *
     * Что меняется в gather():
     *   1. resolveGatherInput выполняется как обычно (нужны concepts +
     *      scoreTokens для body search).
     *   2. executeLibrarySearch ПРОПУСКАЕТСЯ — нет поиска по outline notes.
     *   3. Сразу вызывается tryBodyFallback(concepts, opts, bundle, scoreTokens).
     *   4. Если body fallback что-то нашёл — возвращается body-bundle с
     *      searchPath='body', shelf из BodyMatch'ей (как при обычном body
     *      fallback). Если ничего не нашёл — пустой bundle (source='none').
     *
     * Взаимодействие с forceLibraryMode: эти флаги взаимоисключающие по
     * смыслу (forceLibraryMode запрещает body fallback, forceBodySearch
     * форсирует body fallback). Если оба true — forceBodySearch побеждает
     * (он более специфичный, пользователь явно запросил body path).
     *
     * Результаты в том же формате что library search (shelf + hits) —
     * UI отображает их через стандартный footer без изменений.
     */
    forceBodySearch?: boolean;

    /**
     * [PHASE 0 / G0 — Док. 5, III.1] Собрать трейс запроса (bundle.trace +
     * retriever.lastTrace) независимо от settings.searchEngine.debugScoreTrace.
     * Используется GoldenRunner'ом для снапшотов/метрик; обычные вызовы не
     * передают его. Не влияет на поведение поиска (инвариант G0).
     */
    collectTrace?: boolean;
}

// ============================================================================
//  Внутренние типы (не входят в публичный API, но нужны в нескольких модулях).
// ============================================================================

export interface LibraryPluginLike {
    searchLibrary(activeFile: TFile | null, extraTerms?: string[], termsOverride?: string[]): Promise<any[]>;
    searchByTerms?(terms: string[]): Promise<any[]>;
    searchTermsUnion?(file: TFile): string[];
}

export interface Candidate {
    relatedTopic?: boolean;
    indexPageHints?: { translationPath: string; from: number; to: number; pages: number[] };
    resolvedPageProof?: { pdfPath: string; translationPath: string; page: number; text: string; current: () => boolean };
    headingChain?: string[];
    retrievalQuality?: import('./RetrievalQuality').RetrievalQuality;
    originalBodyEvidence?: import('./OriginalBodyEvidence').OriginalBodyEvidence;
    queryEvidence?: import('./SearchEvidence').QueryEvidence;
    filePath: string;
    noteName: string;
    heading: string;
    headingRaw: string;
    sectionText: string;
    bookPrior: number;
    chapterEvidence: number;
    score: number;
    matchKind: string;
    /**
     * [Ф2 / kindAwareCollection — Док. 5, I.5] Kind файла, известный ДО
     * скоринга (из kind-кэша каскада V2). undefined — флаг OFF / старые
     * пути (kind детектируется пост-поиском, как в базовой линии).
     * Не «статья» принудительно для obsidian-кандидатов — P14 (см. Ф6).
     */
    kind?: 'book' | 'article';
    /**
     * [Ф3 / Док. 5, III.4.5] Кандидат расширенного пасса (порождён матчингом
     * заголовков по parents, верифицирован в главе). Тег даёт bypass L0-
     * префильтра пирамиды (Ф5) и метку на полке.
     */
    /** Priority for original-query verification within the parent round. */
    parentRoutePriority?: 0 | 1 | 2;
    parentCandidate?: boolean;
    /**
     * [Ф4 / domainPriorityMode — Док. 5, III.5.3] Доменный приоритет: буст
     * применён к score (D4-клэмп), тег — на полку + bypass L0 (Ф5).
     * Ставится расширенным (E6-подпасс) и body-путём (полный обход).
     */
    domainPriority?: boolean;
    /**
     * [Ф7 / H1+H2 — Док. 5, III.8.3-4] Тег #приоритет (frontmatter книги или
     * строка заголовка): bypass L0 + priorityTagBoost (CAP 1.3) + метка на полке.
     */
    priority?: boolean;
    /** [Ф7 / A2+A3] Книга поднята якорными сигналами (теги/ссылки якоря). */
    anchorNote?: boolean;
    /**
     * [COVERAGE-FILTER] Доля концептов запроса, найденных в heading + chain
     * (parent-child headings считаются за одну связку).
     * 0.0 — ни один концепт не найден, 1.0 — все найдены.
     * Используется для фильтрации: candidates с coverage < 0.5 отбрасываются.
     * Устраняет шум при длинных запросах (например, "образование молочной железы
     * у кошек" — 4 концепта, нужно ≥2 в heading+chain).
     */
    conceptCoverage?: number;
    /**
     * [BODY-14 FIX] Множитель score за single-concept match в multi-concept
     * запросе. 1.0 = без штрафа. 0.4 = N=2, match=1. 0.25 = N≥3, match=1.
     * Используется для debug-логов и potential future tuning.
     */
    coveragePenalty?: number;
    /**
     * [BODY-14 FIX] Сколько концептов сматчилось (0..concepts.length).
     * Используется для debug-логов и для применения штрафа.
     */
    matchedConceptCount?: number;
    /**
     * [BODY-DIVERSITY FIX] Сколько РАЗНЫХ концептов сматчилось в самом heading
     * (без chain, без body). 0 = ни один концепт не в heading, N = все N в heading.
     * Ключевой сигнал: heading «dogs vaccination schedule» → 2, heading
     * «ринит (dogs and cats)» → 1 (только «dogs»). Используется для bonus.
     */
    headingMatchedConcepts?: number;
    /**
     * [BODY-DIVERSITY FIX] Множитель score за diversity концептов в heading.
     * 0 концептов → ×0.5 (штраф за отсутствие heading match)
     * 1 концепт  → ×1.0 (baseline)
     * 2 концепта → ×3.0 (сильный бонус)
     * 3+ концепта → ×5.0 (очень сильный — почти всегда top-1)
     */
    headingDiversityBonus?: number;
    /**
     * [Э2 / волна 2 — C-1] Сырой балл ДО нормализации — только у каналов с
     * raw-семантикой (explosion: формула 50+30p+15b / verificationScore).
     * Каскад НЕ пишет поле (evidence-декомпозиция — в ScoredCandidateData,
     * см. ShelfEntry.rawScore). Диагностика/трейс (R11).
     */
    rawScore?: number;
    /** [Э2 / волна 2 — C-1] Канал-источник скора (проставляет ShelfScoreNormalizer). */
    scoreOrigin?: import('./LibraryShelfFinalizer').ShelfScoreOrigin;
}

/**
 * [AUDIT P1-1] Reverse-lookup match: outline-глава, соответствующая
 * (pdfPath, page) из BodyMatch. Используется для связывания body search
 * с library UI — чтобы shelf entries получали реальные heading/bookName.
 */
export interface OutlineMatch {
    outlinePath: string;
    bookName: string;
    heading: string;
    headingRaw: string;
    /** Closest enclosing outline heading, used only by the shelf tooltip. */
    displayParentHeading?: string;
    chapterFrom: number;
    chapterTo: number;
    /** False means chapterTo is only the latest observed page, not a proven end. */
    chapterEndKnown?: boolean;
    /** Стартовая страница heading-ссылки (для выбора ближайшего при нескольких) */
    headingPage: number;
}

/**
 * [S2-B / KH-6 — fix] ЕДИНАЯ конвенция границ главы (раньше сосуществовали
 * три конкурирующие семантики «конца главы»):
 *   1. chapterPageRange: to = it.page — ИНКЛЮЗИВНАЯ (страница старта след.
 *      главы включается: верх страницы принадлежит текущей главе);
 *   2. findParentSectionRange: toPage = headings[i].page − 1 — на страницу
 *      короче инклюзивной;
 *   3. checkNextChapterStart: ожидал следующую главу на to+1…to+3 — т.е.
 *      трактовал to как «последняя страница текущей».
 * Следствие (TX3): чекер ищет заголовок следующей главы на to+1…to+3, но по
 * инклюзивной модели он уже НА to → «не найден» → слепое расширение до 3
 * страниц СЛЕДУЮЩЕЙ главы. Данный тип фиксирует одну конвенцию —
 * инклюзивную — для всех производителей и потребителей диапазонов.
 */
export interface ChapterRange {
    from: number;
    /**
     * Последняя страница, чей ВЕРХ принадлежит главе; страница старта
     * следующей главы входит, если её заголовок в середине/низу страницы.
     */
    toInclusive: number;
    /** Следующий heading (источник границы), если известен. */
    nextHeading?: { heading: string; page: number; level: number };
    /**
     * true — toInclusive получен из клампа from + maxChapterSpan, а не из
     * реального заголовка outline (граница не подтверждена данными).
     */
    fallback?: boolean;
}

/**
 * [S2-B / KH-6 — fix] Результат проверки границы checkNextChapterStart
 * (двухфазная честность): расширение только подтверждённое текстом.
 */
export interface NextChapterCheckResult {
    /** Страницы для расширения (пустой = не расширять). */
    extendedPages: number[];
    /**
     * [KH-6, фаза 1] Заголовок следующей главы в самом ВЕРХУ toInclusive
     * (t < 0.15) → глава фактически кончается на toInclusive − 1: потребитель
     * сужает базовый диапазон. undefined — коррекция не нужна.
     */
    correctedTo?: number;
}

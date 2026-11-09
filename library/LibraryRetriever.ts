import { completeSearchBundle, freshSearchBundle, validateSearchBundle, resultKey } from './RetrievalQuality';
import { SearchExecutionRegistry, awaitSearch } from './SearchExecution';
import { collectBookHeadings, resolveBookTranslationScope } from './BookSearch';
import { mergeSearchIncomplete, removeIncompleteReasons } from './SearchIncomplete';
import { LibraryQueryIntake } from './LibraryQueryIntake';
import { LibraryCascadeSearch } from './LibraryCascadeSearch';
import { LibraryExtendedPass } from './LibraryExtendedPass';
// [ВОЛНА 18-d / COMPARISON-ROUNDS] Обособленный пайплайн сравнения: два
// почти параллельных раунда (один на участника) + консолидация двух глав.
import { LibraryComparisonSearch } from './LibraryComparisonSearch';
// [ВОЛНА 19 / ARTICLE-ROUTINE] Обособленная рутина статей: отбор только
// article-кандидатов (книги → альтернативы) на границе S5/S6.
import { LibraryArticleSearch } from './LibraryArticleSearch';
export type { ScoredCandidateData } from './LibraryCandidateCollector';
import type { ScoredCandidateData } from './LibraryCandidateCollector';
import { LibraryCandidateCollector } from './LibraryCandidateCollector';
import { LibraryDomainIndex } from './LibraryDomainIndex';
import { LibraryShelfAssembly } from './LibraryShelfAssembly';
import { LibraryDeepSearch } from './LibraryDeepSearch';
import { LibraryCursorNavigator } from './LibraryCursorNavigator';
import { LibraryInChapterSearch } from './LibraryInChapterSearch';
import { LibraryChapterMapIndex } from './LibraryChapterMapIndex';
import { LibraryBodyContour } from './LibraryBodyContour';
import { LibraryChapterSummary } from './LibraryChapterSummary';
import { LibraryObsidianFallback } from './LibraryObsidianFallback';
// ============================================================================
//  LibraryRetriever.ts
//
//  Ретривер «глав из литературы» поверх плагина Library Search.
//
//  ОБНОВЛЕНО (concept-based search + body confirmation + rare term fallback):
//    1. ConceptBuilder — разбиение запроса на концепты (ru + en aliases)
//    2. Концепты передаются в searchLibrary (раньше только noteSearchTerms)
//    3. BodyConfirmer — пере-ранжировка top-N кандидатов через body evidence
//    4. TranslationIndex — fallback для редких терминов («желчная пробка»)
//    5. computeChapterEvidence — heading-weight × 10, word-boundary, co-occurrence
//    6. matchKind boost — heading × 5, callout × 2, body × 1
//
//  [STAGE 2.5] Overhauled интеграция с classifier + shelf redesign:
//    7.  aliasState init через createEmptyAliasState() — Stage 1 поля
//        (aliasMetadata, synonymForwardMap) доступны с самого начала.
//    8.  classifierCache field + getClassifierCache()/invalidateClassifierCache()
//        accessors — shared cache с ConceptBuilder и ConceptClassifier.
//    9.  ConceptBuilder constructor принимает classifierCache + plugin —
//        позволяет Stage 1.5 classifier'у работать (Tier 5 vault context).
//    10. концептообразование: gather() делегирует LibraryQueryIntake,
//        который вызывает buildConcepts() с опциями { useVaultContext,
//        useIntentResolver } (реальная цепочка — не прямой вызов из gather).
//    11. runObsidianSearch удалён — магия adapter.exists(query) + global search
//        pane открывание ломали UX на Android («сверхбыстрое листание»).
//        Теперь obsidianScanMarkdownFiles — primary fallback (O(n×m) scan).
//    12. tryObsidianSearchFallback вызывает obsidianScanMarkdownFiles напрямую.
//    13. Shelf включает ВСЕ кандидаты с score > 0 (coverage soft-penalty
//        вместо drop; body-matches сохраняются для browsing).
//
//  [REFACTOR] Pure helpers extracted into separate modules:
//    - LibraryRetrieverTypes.ts: типы и интерфейсы
//    - LibraryAliasDictionary.ts: alias dictionary logic
//    - LibraryOutlineIndex.ts: outline parsing + chapter resolution
//    - LibraryScoring.ts: scoring + evidence computation (pure)
//    - LibraryPdfResolution.ts: PDF file resolution + page extraction
//  Этот файл содержит сам класс LibraryRetriever и его god-methods
//  (gatherDeep, gather, gatherSwitchBook, stepInBook, и т.д.).
//  Helper-методы класса делегируют в импортированные функции.
// ============================================================================

import { App, TFile } from 'obsidian'; // [R-7a / Э1.6] Notice убран: UI-события — через onUiNotice
import { PdfTranslationHelper } from '../pdf/PdfTranslationHelper';
import type NoteAIAssistantPlugin from '../main';
import { DebugLogger } from '../DebugLogger';
// [PHASE 0 / G0 — Док. 5, III.1] Верификационный каркас: трейс запроса
// (TraceCollector) + снапшот настроек searchEngine на старте запроса (V.6).
// Оба модуля — без зависимостей от ретривера (анти-цикл).
import { TraceCollector } from './SearchTrace';
import type { QueryModeVector, QueryTrace, TraceFunnel } from './SearchTrace';
import { resolveSearchEngineSettings } from '../types/searchEngine';
// [ВОЛНА 5 / MISS-REPORT] Триагетта промахов + кураторский этап (тумблер
// searchEngine.missReportCuratorEnabled — дополнение владельца 2026-09-23:
// включён → при выполненных условиях запускается; отключён → пропускается).
import {
    createMissReportCollector, runMissReportCurator as runMissReportCuratorJob,
    makeAtomicStorageFromDataAdapter, // [N16 FIX / ВОЛНА 6]
} from './MissReport';
import type { MissReportCollector, CuratorStageReport, MissRescueRecord, MissZeroHitRecord } from './MissReport';
// [ВОЛНА 6 / RS] LLM-страховка слабого покрытия — делегат (host-паттерн).
import { LibraryRescueStage } from './LibraryRescueStage';
import type { QueryRoleTelemetry } from '../concepts/RoleTelemetry';
import { wbContains, wbContainsStem, wbContainsStemLoose, isVerbWord, tokenize as textUtilsTokenize, checkConceptsCoverage, cleanHeadingForScoring, extractPdfWikilink, stripPdfWikilinks, normalizePdfPath, MIN_TERM_LEN, phraseIntersectPages, dedupeBodyShelfByChapter } from '../TextUtils';
// [HOTFIX P0-1] BodySearch.ts is now a barrel file that re-exports Concept type
// from './ConceptBuilder' and provides stub TranslationIndex + BodyConfirmer classes.
// ConceptBuilder class import removed — we use module-level buildConcepts() directly (P0-3).
import { TranslationIndex, BodyConfirmer } from './BodySearch';
// [STAGE 3.1 / CF-7] Concept type now imported from ConceptBuilder (canonical source).
// Previously imported from './TextUtils' (only `terms: string[]` field) — this was
// CF-4 type duality: LibraryScoring functions expect ConceptBuilder.Concept with
// `class`, `weight`, `source`, `canonicalSubsubject?` fields. Structural typing
// still allows passing ConceptBuilder.Concept to TextUtils.checkConceptsCoverage
// (which only accesses `.terms`).
import type { Concept } from '../concepts/ConceptBuilder';
import { STRUCTURAL_TERMS, FALLBACK_MEDICAL_TRANSLATIONS } from './LibraryAliasDictionary';
import type { ConceptClass } from './LibraryAliasDictionary';
// [PR-17] Thematic book soft boost — tag mapping + matcher extracted to dedicated module.
// [DOMAIN-BOOST] Also imports domain boost constants + getEffectiveDomainTags helper.
import {
    matchBookTags,
    getEffectiveDomainTags,
    resolveThematicBoostConfig,
    computeThematicBoostByKind,
} from './LibraryThematicTags';
import type { TagMatchResult } from './LibraryThematicTags';
import type { BodyMatch, ConfirmedHit } from './BodySearch';
// [FIX-3.2] BodySearchCache type for getTermPages / getTransPathForPdf in findBestPagesForTerms.
import type { BodySearchCache } from './BodySearchCache';
// [HOTFIX P0-3] Use module-level buildConcepts function directly instead of
// legacy ConceptBuilder class. The class-based API is deprecated (see
// ConceptBuilder.ts:621-694 shim) — it constructs a synthetic AliasState that
// drops aliasMetadata/synonymForwardMap, breaking Tier 1 dictionary lookup.
// The defensive cast on the old constructor (lines 291-302 in pre-hotfix)
// bypassed TypeScript arity check but caused runtime crash in
// extractMultiWordPhrases: aliasState.aliasCache.keys() was called on a
// non-Map object (the whole AliasState was passed where Map was expected).
// [FIX M1.6 / OVERHAUL] Мёртвый импорт-блок УДАЛЁН: buildConcepts,
// mergeAnchorAliasesIntoConcepts, buildParentRoundConcepts,
// isTokenCoveredByConcept — 0 реальных вызовов в теле Retriever (реальный
// пайплайн: gather → LibraryQueryIntake → buildConcepts, импорт живёт в
// Intake:206). Ложные комментарии «buildConcepts() is called directly in
// gather()» (5 шт.) переписаны под фактическую цепочку. Единственный живой
// импорт отсюда — isLowConfidenceMainAnchor (FIX P1-10/C2.1).
import { isLowConfidenceMainAnchor } from '../concepts/ConceptBuilder';

// [STAGE 2.5] Imports for classifier cache + alias state factory.
// - createEmptyAliasState: replaces inline AliasState literal so the
//   object always includes the Stage 1 fields (aliasMetadata,
//   synonymForwardMap) required by ConceptClassifier Tier 1.
// - ClassifierCache: shared between LibraryRetriever ↔ ConceptBuilder ↔
//   ConceptClassifier to cache per-token class lookups (Tier 1-6).
import { createEmptyAliasState } from './LibraryAliasDictionary';
import type { ClassifierCache } from '../concepts/ConceptClassifier';

// Re-export types from LibraryRetrieverTypes — preserves backward compatibility
// (existing `import { LibraryHit, ... } from './LibraryRetriever'` keeps working).
export * from './LibraryRetrieverTypes';

// [Э3.3 / 3.3.0] QueryState/DeferredPassCtx выделены в LibraryQueryState.ts;
// реэкспорт сохраняет обратную совместимость импортёров фасада.
export type { QueryState, DeferredPassCtx } from './LibraryQueryState';
import type { QueryState, DeferredPassCtx } from './LibraryQueryState';
// [Э3.3 / 3.x] Сегрегация интерфейсов (audit №4 P1-6)
import type { Retriever, ShelfNavigator, ChapterReader, CacheAdmin } from './LibraryRetrieverInterfaces';

// Internal types used by class methods (not part of public API but exposed via class).
import type {
    LibraryHit,
    LibraryBundle,
    LibraryCursor,
    ShelfEntry,
    LibraryDeepOptions,
    AltSource,
    LibraryGatherOptions,
    OutlineMatch,
    LibraryPluginLike,
    Candidate,
    ChapterMapEntry,
} from './LibraryRetrieverTypes';
import { LIBRARY_CURSOR_VERSION, newCursorId, isSameCursorTarget } from './LibraryRetrieverTypes';

// Alias dictionary helpers
import {
    type AliasState,
    expandBilingualTokens as expandBilingualTokensHelper,
    loadTranslationsFile as loadTranslationsFileHelper,
    generateEnglishAliases as generateEnglishAliasesHelper,
    ANATOMY_INDICATORS,
    SUBSUBJECT_DOMAIN_MAP,
} from './LibraryAliasDictionary';

// Outline index helpers
import {
    type OutlineIndexState,
    ensurePdfToOutlineIndexBuilt as ensurePdfToOutlineIndexBuiltHelper,
    parseOutlineFile as parseOutlineFileHelper,
    resolveOutlineChapterDirect as resolveOutlineChapterDirectHelper,
    findOutlineViaLibrarySearch as findOutlineViaLibrarySearchHelper,
    resolveOutlineFromPaths as resolveOutlineFromPathsHelper,
    resolveOutlineChapterForPdfPage as resolveOutlineChapterForPdfPageHelper,
    bodyMatchHeading,
    extractSectionFromOutline,
    buildHeadingChain,
    findParentSectionRange as findParentSectionRangeHelper,
    extractHeadingsWithPages,
} from './LibraryOutlineIndex';

// Scoring + evidence helpers (pure)
import {
    computeBookPrior,
    // [HOTFIX P0-2] LibraryScoring.computeChapterEvidence signature changed in
    // Stage 2.4 from (tokens, heading, sectionText, chain) → number
    // to (scored: ScoredCandidate, concepts: Concept[], forceLibrary?: boolean) → number.
    // The OLD formula is preserved as computeRawChapterEvidence (returns
    // RawChapterEvidence struct; .evidence field is the numeric score).
    // We import computeRawChapterEvidence and use it in the private
    // computeChapterEvidence wrapper to preserve existing behavior.
    //
    // [STAGE 3.1 / CF-7] Migrated to LibraryScoring soft-penalty API:
    //   - computeWeightedCoverage       — replaces count-based conceptCoverage
    //   - computeSoftFilterPenalty      — ×0.3 SOFT if no Class-1 match (was inline ×0.4/×0.25)
    //   - computeCoveragePenalty        — ×1.0/×0.7/×0.3 SOFT (was inline ×1.0/×0.3/×0.1)
    //   - computeSubjectSubsubjectBoost — ×2.0/×1.3/×1.5/×1.0 (NEW — was not implemented)
    //   - computeHeadingDiversityBonus  — replaces inline headingDiversityBonus
    //   - computeMatchKindBoost         — replaces MATCH_KIND_WEIGHT constant
    //   - ScoredCandidate / ChapterMapSection — types for passing candidates to scoring
    computeRawChapterEvidence,
    // [PHASE 4-А/Б/В] Единый источник правды скоринга + сатурация + компаратор
    applySoftPenalties,
    combineHeadingBlock,
    candidateOrderComparator,
    HEADING_BLOCK_CAP,
    // [HOTFIX 5.1] Species agreement
    computeSpeciesMismatchPenalty,
    computeWeightedCoverage,
    computeSoftFilterPenalty,
    computeCoveragePenalty,
    // [FIX-5.A] Coverage bonus applied AFTER totalPenalty to differentiate 50% vs 100%.
    computeCoverageBonus,
    // [BODY-CHECK] Body match bonus based on count of pages with main concept in body.
    computeBodyMatchBonus,
    computeSubjectSubsubjectBoost,
    computeHeadingDiversityBonus,
    // [1.3d RELEVANCE FIX] Heading concentration bonus — fraction of unique
    // query concepts matched in heading. Усиливает heading-concentrated
    // кандидаты над body-heavy matches (см. LibraryScoring.computeHeadingConcentrationBonus).
    computeHeadingConcentrationBonus,
    computeMatchKindBoost,
    // [Ф3 / unifiedExtendedPass — Док. 5, III.4.4-5] Расширенный пасс:
    // 2-of-N матчинг + ранжирующая верификация.
    countParentsInHeading,
    extendedPassParentThreshold,
    // [HOTFIX-13 / PARENTS-AS-CONCEPTS] Сочетание родителей в заголовке/цепочке
    // (двухуровневый матчинг: wbContainsStem + все-слова-по-стему) + число
    // разных сматченных концептов-родителей.
    countParentConceptsInText,
    extendedPassVerificationScore,
    // [HOTFIX-11] Отложенный расширенный пасс (дополнительный шанс при
    // <N результатов на полке) + дедуп подгружаемых записей.
    resolveExtendedPassTrigger,
    filterNewShelfEntries,
    shelfEntryKey,
    // [HOTFIX-12 / TOKEN-STEM-ORDER] Буст порядка слов запроса в заголовке:
    // «бактериального цистита» (токен + словарное слово) → глава «острый
    // бактериальный цистит» → ×1.3/×1.5 к evidence. Юниты строятся в
    // buildQueryOrderUnits, применяются внутри computeRawChapterEvidence.
    type QueryOrderUnit,
    // [Ф5 / pyramidVerification] Пирамида L0–L3 + inChapterScore.
    computeInChapterScore,
    idfFile,
    type InChapterPresenceEntry,
    // [Ф7 / anchorSignals + priorityTags] Якорные бусты A2/A3 + теги H1/H2.
    hasPriorityTag,
    hasPriorityMarkerInHeading,
    computePriorityTagBoost,
    // [PRIORITY-V2] Настраиваемые имена тегов + буст (settings.priorityTagNames /
    // settings.priorityTagBoost).
    resolvePriorityTagNames,
    PRIORITY_TAG_BOOST_DEFAULT,
    computeAnchorBoost,
    type ScoredCandidate,
    computeMatchedTerms,
    markTopMatches,
    computeArticleChunk as computeArticleChunkHelper,
    clip,
    makeCiteWithAlias,
    headingForExtraction,
    noteName,
    readTags as readTagsHelper,
    readTagsByPath as readTagsByPathHelper,
    readAliases as readAliasesHelper,
} from './LibraryScoring';
// [Ф6 / III.7.4] Kind-intent детект («статья|article|publication|обзор»).
import { detectKindIntent } from '../concepts/IntentResolver';
// [Ф6 / III.7.6 — Изм. E] BM25 page-level скоринг для searchWithinChapter.
import { scorePage as scorePageBm25 } from './BodySearchScoring';
// [Э2 / волна 2 — C-1, U-4] Единая шкала полки [0.01, 100] — нормализатор
// всех каналов (каскад/body/obsidian/explosion). pure-модуль без зависимостей.
// Константы шкалы и isWithinShelfScale — в GoldenRunner (датчик) и юнит-тестах.
import { finalizeShelfScores } from './LibraryShelfFinalizer';
// [P0-b / Спринт 1 §10.2] S0.5 Планировщик rare-first (чистая функция).
import { buildSearchPlan } from './LibrarySearchPlanner';

// PDF resolution helpers
import {
    type PdfResolutionState,
    resolvePdfFile as resolvePdfFileHelper,
    resolvePdfFileCached as resolvePdfFileCachedHelper,
    extractPdfLink as extractPdfLinkHelper,
    detectLibraryFileKind as detectLibraryFileKindHelper,
    detectLibraryFileKindV2,
    type LibraryFileKindResult,
    type LibraryFileKindConfidence,
    resolvePdfPage as resolvePdfPageHelper,
    resolveChapterRelevantPages as resolveChapterRelevantPagesHelper,
    chapterPageRange as chapterPageRangeHelper,
    checkNextChapterStart as checkNextChapterStartHelper,
} from './LibraryPdfResolution';



// [PHASE 1-A / Г1] Phrase-intersection lookup for multi-word aliases.
// termPages (built in BodySearchCache.buildFileIndex) has SINGLE-TOKEN keys
// only, so a multi-word alias like «дисплазия тазобедренного сустава»,
// «аспирационная пневмония» or "aspiration pneumonia" can never be found via
// a direct termPages.get(alias) — the lookup silently fails and bodyCheckPass
// does not see the phrase on the page (historical note: formerly the miss led
// collectCoverageFilter to drop valid chapters via the [SHELF-FILTER] branch;
// that branch was unreachable and removed in Э1.2 / D-2 / U-1 — the upgrade
// path itself is unaffected). This helper approximates phrase presence:
// the phrase is considered present on a page only if EVERY word of it
// (each >= 3 chars) is present on that page within [rangeStart, rangeEnd].
// Words shorter than 3 chars are skipped (they are unindexed noise); if no
// valid words remain, returns []. Pure function: no side effects.
//
// [HOTFIX-15] Каноническая реализация переехала в TextUtils.phraseIntersectPages
// (её теперь используют и BodySearchCache.searchInFiles — сборка candidate
// pages в deep search, и BodySearchScoring.computeBM25 — DF для фраз). Здесь —
// реэкспорт импортированного биндинга (см. import выше) для обратной
// совместимости внешних импортёров; сигнатура и семантика идентичны.
export { phraseIntersectPages };

export class LibraryRetriever implements Retriever, ShelfNavigator, ChapterReader, CacheAdmin {
    // [Э3.3 / 3.x] Сегрегация: compile-time проверка поверхности четырёх
    // контуров (LibraryRetrieverInterfaces.ts); потребители зависят от узких типов.

    // [Э3.3] Реестр модулей-делегатов (host-паттерн, план гигиены §5.2).
    public readonly intake!: LibraryQueryIntake;

    public readonly cascade!: LibraryCascadeSearch;

    // [ВОЛНА 18-d / COMPARISON-ROUNDS] Обособленный пайплайн сравнения
    // («разница между X и Y» → раунд на X + раунд на Y + merge).
    public readonly comparisonSearch!: LibraryComparisonSearch;
    // [ВОЛНА 19 / ARTICLE-ROUTINE] Рутина статей — обособленный отбор
    // article-кандидатов на границе S5/S6 (guard-ветка gatherInner).
    public readonly articleSearch!: LibraryArticleSearch;

    public readonly extendedPass!: LibraryExtendedPass;

    public readonly collector!: LibraryCandidateCollector;

    public readonly domainIndex!: LibraryDomainIndex;

    public readonly shelfAssembly!: LibraryShelfAssembly;

    public readonly deep!: LibraryDeepSearch;

    public readonly cursorNav!: LibraryCursorNavigator;

    public readonly inChapter!: LibraryInChapterSearch;

    public readonly chapterMap!: LibraryChapterMapIndex;

    public readonly bodyContour!: LibraryBodyContour;

    public readonly summary!: LibraryChapterSummary;

    public readonly obsidianFallback!: LibraryObsidianFallback;

    // ── Константы и состояние (хост-члены, план гигиены §5.2: на фасаде) ──
    public readonly DEFAULT_MAX_HITS = 6;
    public readonly DEFAULT_MAX_CHARS = 200000;
    public readonly PDF_PAGE_MAX_CHARS = 50000;
    public readonly SECTION_MAX_CHARS = 1200;
    public readonly MAX_CHAPTER_SPAN = 30;
    public readonly RELEVANT_PAGES_K = 5;
    public readonly DEEP_PAGE_DEFAULT_MAX_CHARS = 50000;
    /** [STREAMLINE-2.1] Article chunk size — единая константа для всех article-режимов. */
    public readonly ARTICLE_CHUNK_SIZE = 15;

    /**
     * [PR-17 / Q3] Thematic tag mapping REMOVED — migrated to dedicated module
     * `LibraryThematicTags.ts` (CLASS_TAG_MAPPING). The mapping was expanded:
     *   - drug: + 'фармакотерапия', 'фармакология и токсикология'
     *   - nosology: + 'инфекции', 'infectious', 'патологическая анатомия',
     *               'внутренние болезни', 'внутренняя медицина', 'internal medicine'
     *   - anatomy: + 'гистология', 'histology'
     *   - procedure: + 'диагностика', 'diagnostics', 'клиническая патология',
     *                'clinical pathology'
     *   - species: + 'feline', 'canine', 'мелкие животные', 'small animal'
     *
     * Tag matching logic (was inline preferredTags.some + bookTagsLower.some)
     * is now in `matchBookTags()` — bidirectional includes() to handle both
     * bookTag longer than preferred ("фармакология и токсикология" includes
     * "фармакология") and preferred longer than bookTag.
     *
     * Multi-class (Q27): matchBookTags checks tags for ALL mainConcept classes
     * (инсулин = drug + entity → both tag sets merged).
     *
     * The `THEMATIC_BOOST_MULTIPLIER` constant (was `private static readonly`)
     * also migrated to `LibraryThematicTags.THEMATIC_BOOST_MULTIPLIER` (2.0).
     * Callers within this class use the imported binding directly (see line ~1103).
     *
     * See LibraryThematicTags.ts for canonical implementation.
     */

    // [STAGE 3.1 / CF-7] MATCH_KIND_WEIGHT constant REMOVED — replaced by
    // LibraryScoring.computeMatchKindBoost(matchKind) (see LibraryScoring.ts:580).
    // The values are preserved verbatim (callout=2.0, frontmatter=1.5,
    // heading=1.0, body=1.0) — see [BODY-8 INTENTIONAL] comment below for
    // rationale (curated veterinary vault: callouts and frontmatter are
    // high-signal, heading gets ×10 boost in computeRawChapterEvidence).
    //
    // НЕ ПЕРЕУПОРЯДОЧИВАТЬ без анализа реальных query→result пар на vault.
    private readonly HEADING_WEIGHT = 10;
    private readonly BODY_WEIGHT = 1;

    public pdfHelper: PdfTranslationHelper;

    // [REFACTOR] Alias dictionary state — bundled in AliasState object.
    // ConceptBuilder holds a reference to aliasState.aliasCache (Map is reference type).
    //
    // [STAGE 2.5] Используем createEmptyAliasState() — единый source of truth
    // для структуры AliasState. Раньше inline literal содержал только 3 поля
    // (aliasCache, aliasCacheLoaded, bilingualReverseMap), без Stage 1 полей
    // aliasMetadata и synonymForwardMap. ConceptClassifier Tier 1 (dictionary
    // lookup) обращается к aliasMetadata — без этого fix'а классификация
    // падает на TypeError. LibraryAliasDictionary.ensureAliasStateFields()
    // делал defensive init в runtime, но это лишний branching в hot path.
    public aliasState: AliasState = createEmptyAliasState();

    // [STAGE 2.5] Classifier cache — shared с ConceptBuilder и ConceptClassifier.
    // Кеширует результаты classifyConcept() (Tier 1-6) для избежания повторной
    // классификации одного и того же токена в одном запросе (queries часто
    // переиспользуют термины — например, 'дозировка' в нескольких concept'ах).
    //
    // Инвалидация: main.ts регистрирует vault listeners (create/delete/rename
    // .md) и вызывает invalidateClassifierCache() — Tier 5 (vault context)
    // результаты могут стать stale.
    public classifierCache: ClassifierCache = {
        conceptClassCache: new Map(),
    };

    // [REFACTOR] Outline index state — bundled in OutlineIndexState object.
    public outlineIndexState: OutlineIndexState = {
        pdfToOutlineFileIndex: null,
        pdfToOutlineIndexBuilt: false,
        pdfToOutlineListenersRegistered: false,
        outlineParseCache: new Map(),
    };

    // [REFACTOR] PDF resolution cache — bundled in PdfResolutionState object.
    public pdfResolutionState: PdfResolutionState = {
        cache: new Map(),
        listenersRegistered: false,
    };

    // [NEW] Components для concept-based search + body confirmation + fallback
    public translationIndex: TranslationIndex;
    public bodyConfirmer: BodyConfirmer;
    // [HOTFIX P0-3] conceptBuilder field removed — концептообразование идёт
    // модульной функцией buildConcepts(). Легаси-класс ConceptBuilder
    // (deprecated shim — REMOVED from ConceptBuilder.ts in a later cleanup)
    // конструировал синтетический AliasState без aliasMetadata/
    // synonymForwardMap (ломал Tier 1 dictionary lookup), а defensive cast на
    // его конструкторе ронял runtime в extractMultiWordPhrases.
    // [FIX M1.6 / OVERHAUL] Актуальная цепочка: gather() → LibraryQueryIntake
    // (контекст/токены/стем-запрос) → buildConcepts(aliasState,
    // classifierCache, plugin) — Intake импортирует её сам (Intake:206).
    // Прямого вызова из gather() НЕТ (прежде — 5 ложных комментариев).

    // [PHASE-1-CACHE] Chapter text cache — avoids re-reading translation file
    // when a cursor-scoped search (gatherWithinCursorMultiPage / searchWithinChapter)
    // runs after gatherChapterSummary. [Э1.1 / D-1] плоский gatherWithinCursor
    // (единственный исторический потребитель из комментария) удалён.
    // Without this, "Вся глава" loads 11 pages (~44000 chars), then the next
    // subject-query re-reads the SAME 11 pages from the translation file —
    // wasting 2-5 seconds of I/O for identical content.
    // Cache key: pdfPath + availablePages + heading → uniquely identifies chapter content.
    // [FIX Cache] Multi-entry chapter cache (LRU, max 5). Раньше был single-entry —
    // при переключении между книгами cache skip'ал загрузку, вызывая
    // "NO heading found" и mixed chapters.
    public _cachedChapterText: Map<string, Map<number, string>> = new Map();
    public readonly CHAPTER_CACHE_MAX = 5;

    // [DOMAIN] Cache для domain → chapter paths map. Lazy build.
    public domainChaptersCache: Map<string, string[]> = new Map();
    public domainChaptersCacheBuilt: boolean = false;
    // [K-DOMAIN-3 FIX] In-flight promise — concurrent callers share one build.
    public _domainBuildPromise: Promise<void> | null = null;

    /**
     * [SPRINT-4.3] Event subscribers for chapterMap readiness.
     * Called from buildChapterMapInBackground's `finally` block when chapterMap
     * is set on the cursor. Subscribers check if the cursor matches their
     * snapshot before updating UI — stale events are ignored.
     *
     * Replaces the poll-based checkChapterMap retry-loop (5×1.5s + 3×30s)
     * with instant event-driven notification.
     */
    public chapterMapReadyCallbacks = new Set<(cursor: LibraryCursor) => void>();

    // ══════════════════════════════════════════════════════════════════════
    //  [HOTFIX-11 / Ф3 — 2026-09-11] Отложенный расширенный пасс
    //  («дополнительный шанс при <N результатов на полке»).
    //
    //  Жизненный цикл одного отложенного прохода:
    //    1. filterAndFallbackCandidates: 1..N-1 каскадных кандидатов и
    //       deferredExtendedPass=ON → цепочка НЕ запускается; контекст
    //       (concepts/opts/scoreTokens/minHits) складывается в
    //       _deferredPassCtx (answer по найденным кандидатам стартует сразу);
    //    2. gather() после gatherInner: полка построена → если shelf < minHits
    //       → launch фонового прохода (НЕ await — gather возвращает бандл как есть);
    //    3. runDeferredExtendedPass: ядро explosion (БЕЗ query-state:
    //       _extendedPassTried/_trace не трогает) → кандидаты → ShelfEntry[]
    //       (дедуп, matchedTerms, kind, parentCandidate, extendedPass:true)
    //       → push в cursor.shelf → notifyExpansionReady;
    //    4. ChatView (подписка по cursorId, как chapterMapReady): Notice
    //       «подгружено N глав», бейдж «+N» на кнопке полки, re-render
    //       открытого dropdown. Событие пассивное: без подписчиков полка
    //       просто мутирует (следующее открытие dropdown увидит записи).
    // ══════════════════════════════════════════════════════════════════════
    // [Э3.1 / R-5] Поле _deferredPassCtx УДАЛЕНО: решение об отложенном
    // проходе живёт в qs.deferredCtx (DeferredPassCtx, ссылка на qs исходного
    // запроса) — наконец больше не теряется при завершении gather().
    /** Подписчики готовности фоновой подгрузки (аналог chapterMapReadyCallbacks). */
    public expansionReadyCallbacks = new Set<(cursor: LibraryCursor, addedCount: number) => void>();
    /** Replay-буфер: последняя подгрузка (покрывает событие до подписки). */
    public _lastExpansion: { cursorId: string | number | undefined; addedCount: number; shelf: ShelfEntry[]; at: number } | null = null;
    /** Активная (выполняющаяся) фоновая подгрузка — для UI-индикатора «идёт расширение». */
    public _activeExpansionCursorId: string | number | undefined = undefined;

    /**
     * [HOTFIX-11] Подписка на готовность фоновой подгрузки расширенного пасса.
     * Возвращает отписку. Событие пассивное (без подписчиков — просто мутация
     * полки); подписчик сам фильтрует stale-курсоры (cursorId).
     */
    onExpansionReady(cb: (cursor: LibraryCursor, addedCount: number) => void): () => void {
        this.expansionReadyCallbacks.add(cb);
        return () => { this.expansionReadyCallbacks.delete(cb); };
    }

    // [R-7a / Э1.6 — 2026-09-19] UI-уведомления из слоя данных — через
    // коллбэк (паттерн onExpansionReady), а не прямой new Notice: ретривер
    // больше не зависит от UI-класса Obsidian; UI-слой (main.ts на старте)
    // подписывается и решает, как показать сообщение. Без подписчиков
    // (юнит-контексты, GoldenRunner) — деградация в debug-лог, не в UI.
    /** Подписчики UI-уведомлений ретривера (Notice-класс сообщений). */
    private uiNoticeCallbacks = new Set<(message: string) => void>();

    /** [R-7a / Э1.6] Подписка на UI-уведомления; возвращает отписку. */
    onUiNotice(cb: (message: string) => void): () => void {
        this.uiNoticeCallbacks.add(cb);
        return () => { this.uiNoticeCallbacks.delete(cb); };
    }

    /** [R-7a / Э1.6] Эмиссия UI-уведомления (без подписчиков — debug-лог). */
    public notifyUiNotice(message: string): void {
        if (this.uiNoticeCallbacks.size === 0) {
            DebugLogger.lib?.debug?.('uiNotice (без подписчика)', { message: message.slice(0, 80) });
            return;
        }
        for (const cb of this.uiNoticeCallbacks) {
            try { cb(message); } catch (e) {
                DebugLogger.lib?.debug?.('uiNotice subscriber failed', { error: e instanceof Error ? e.message : String(e) });
            }
        }
    }

    /** [HOTFIX-11] Replay-буфер: подгрузка, уже случившаяся для этого курсора.
     * shelf — ссылка на мутированный массив (подписчик копий курсора
     * переносит её в свой снапшот). */
    getLastExpansionFor(cursorId: string | number | undefined): { addedCount: number; shelf: ShelfEntry[] } | null {
        if (!this._lastExpansion || this._lastExpansion.cursorId !== cursorId) return null;
        return { addedCount: this._lastExpansion.addedCount, shelf: this._lastExpansion.shelf };
    }

    /** [HOTFIX-11] Идёт ли сейчас фоновый проход для этого курсора (UI-индикатор). */
    get activeExpansionCursorId(): string | number | undefined {
        return this._activeExpansionCursorId;
    }

    // [PHASE 0 / G0 — Док. 5, III.1] Активный трейс запроса (null — трейс не
    // собирается: debugScoreTrace=false и opts.collectTrace не задан). Все
    // точки инструметрации — через optional chaining (this._trace?.mark()),
    // т.е. при выключенном трейсе — нулевой оверхед и нулевое влияние.
    // Re-entrancy: параллельные gather() в одном ретривере помечаются
    // overlapped (см. beginTrace) — метрики таких запросов недостоверны
    // по таймингам, GoldenRunner гоняет запросы последовательно.
    // [Э3.1 / R-6] Поле _trace сохранено ТОЛЬКО для механики begin/endTrace
    // (детектор перекрытия параллельных gather(): помечает ОБА трейса).
    // Конвейер его НЕ читает — активный трейс запроса живёт в qs.trace.
    public _trace: TraceCollector | null = null;
    // [F8 FIX / ВОЛНА 7] Множество активных трейсов + счётчик активных
    // gather(): одиночное поле _trace давало ЛОЖНЫЕ ОТРИЦАНИЯ — сценарий
    // A→B→C (A старт; B старт — оба overlapped; B завершился РАНЬШЕ A →
    // _trace=null; C старт — A и C НЕ помечаются, хотя исполняются concurrently;
    // прогон V2 подтвердил построчно; противоречие с PA S2 №5 «узко верна» —
    // тот же паттерн, что PA №6 против F1). Запросы с выключенным трейсом
    // (debugScoreTrace=false, collectTrace=false) в Set-детекции не видны —
    // их покрывает счётчик gather'ов: overlapped = _activeGathers > 1 ||
    // непустое множество при старте.
    private _activeTraces = new Set<TraceCollector>();
    private _activeGathers = 0;
    /** [PHASE 0 / G0] Последний завершённый трейс (GoldenRunner читает после await gather()). */
    private _lastTrace: QueryTrace | null = null;

    // [ВОЛНА 5 / MISS-REPORT] Коллектор промахов (ленивая инициализация —
    // первым строковым запросом через recordMissReportEntry) + анти-дубль
    // планирования кураторского этапа (один отложенный прогон на очередь).
    private missReportCollector: MissReportCollector | null = null;
    private missReportJobScheduled = false;
    // [N16 FIX / ВОЛНА 6] Мьютекс прогона кураторского этапа: ручной и авто-
    // вызовы сериализуются (раньше missReportJobScheduled=false выполнялся ДО
    // запуска — окно между сбросом и стартом пускало второй куратор ПАРАЛЛЕЛЬНО,
    // S4/L-61; сам runMissReportCurator публичный — двойной прогон гонкился за
    // словарём).
    private missReportCuratorRunning = false;
    // [ВОЛНА 6 / RS] Стейдж rescue (делегат; создаётся в конструкторе
    // рядом с остальными делегатами — паттерн Э3.3).
    private rescue!: LibraryRescueStage;

    // [Ф2 / kindAwareCollection — Док. 5, III.3.2] Kind-кэш: per-file свойство
    // 'book'|'article', заполняется лениво на уникальный transPath в
    // collectCandidates (первая точка потока) и переиспользуется deep-резолвами
    // (двойной детект и лишний I/O исчезают — P10). Инвалидация — по mtime
    // заметки. Записи с confidence='translated-low' НЕ считаются окончательными:
    // повторный вызов с реальным availPagesCount (deep-резолв) обновляет их.
    public kindCache = new Map<string, { kind: 'book' | 'article'; confidence: LibraryFileKindConfidence; mtime: number; availPagesCount: number }>();
    /** [Ф2 / шаг (в)] Кеш бинарного подсчёта страниц PDF (по pdf.path). */
    private pdfBinaryPageCache = new Map<string, number>();

    // [FIX M1.4/M1.5 / OVERHAUL] Кепы эвикции вечнорастущих кешей (см.
    // точки вставки в detectFileKindCached): kindCache — записи малые, но
    // их источники (заметки) удаляются из vault, оставляя мёртвые ключи;
    // pdfBinaryPageCache — монотонный рост с числом открытых PDF.
    private static readonly KIND_CACHE_MAX = 2000;
    private static readonly PDF_BINARY_PAGE_CACHE_MAX = 1000;

    /**
     * [Ф2] Kind файла через кеш (flag ON). Логирует смены kind против legacy-
     * эвристики при ПЕРВОМ заполнении (Док. 5, III.3.6 — «файлы, сменившие kind»).
     */
    public async resolveFileKindCached(
        filePath: string,
        link: { linktext: string; page: number } | null,
        availPagesCount: number,
    ): Promise<{ kind: 'book' | 'article'; confidence: LibraryFileKindConfidence }> {
        let mtime = 0;
        try {
            const f = this.app.vault.getAbstractFileByPath(filePath);
            if (f instanceof TFile) mtime = f.stat.mtime;
        } catch { /* mtime недоступен — считаем запись валидной */ }
        const cached = this.kindCache.get(filePath);
        if (cached && cached.mtime === mtime
            && (cached.confidence !== 'translated-low' || cached.availPagesCount === availPagesCount)) {
            return { kind: cached.kind, confidence: cached.confidence };
        }
        const result: LibraryFileKindResult = await detectLibraryFileKindV2(
            this.app, filePath, link, availPagesCount,
            this.kindContentCache, this.pdfBinaryPageCache,
        );
        // Лог смены kind против legacy-эвристики (outline → availPages<30 → book)
        // — только при первом заполнении/смене значения (не спамим).
        if (cached?.kind !== result.kind) {
            const legacyKind = cached === undefined ? '(не было)' : cached.kind;
            DebugLogger.lib?.info?.('[Ф2] kind cache: файл сменил kind', {
                filePath,
                legacyKind,
                newKind: result.kind,
                confidence: result.confidence,
                maxReferencedPage: result.maxReferencedPage ?? null,
                binaryPageCount: result.binaryPageCount ?? null,
                availPagesCount,
            });
        }
        this.kindCache.set(filePath, { ...result, mtime, availPagesCount });
        // [FIX M1.4 / OVERHAUL] Эвикция kindCache (монотонный рост: записи
        // удалённых/переименованных файлов оставались навсегда — grep
        // invalidateKindCache/clear/delete = 0). Порядок вставок Map = LRU:
        // при превышении капа вылетает САМОЕ СТАРОЕ (первый ключ).
        // mtime-self-heal работает по обращению и после эвикции (запись
        // просто пересчитается при следующем обращении).
        if (this.kindCache.size > LibraryRetriever.KIND_CACHE_MAX) {
            const oldest = this.kindCache.keys().next().value;
            if (oldest !== undefined && oldest !== filePath) this.kindCache.delete(oldest);
        }
        // [FIX M1.5 / OVERHAUL] Эвикция pdfBinaryPageCache: чистый set/get без
        // очистки вовсе (grep clear/delete = 0) — тяжёлый режим (много PDF)
        // растил память без предела на длинных сессиях. Значения — число
        // страниц (малые), но число ключей монотонно; кап достаточно щедрый.
        if (this.pdfBinaryPageCache.size > LibraryRetriever.PDF_BINARY_PAGE_CACHE_MAX) {
            const oldestPdf = this.pdfBinaryPageCache.keys().next().value;
            if (oldestPdf !== undefined) this.pdfBinaryPageCache.delete(oldestPdf);
        }
        return { kind: result.kind, confidence: result.confidence };
    }
    /** [Ф2 / R-1 / Э1.4] Кеш содержимого для каскада kind (shared с
     * detectLibraryFileKindV2). [R-1 FIX — 2026-09-19] Значение = { mtime, head }:
     * — mtime: изменённая заметка перечитывается (устраняет противоречие с
     *   kindCache-mtime — «свежий» kind больше НЕ вычисляется из устаревшего
     *   текста, аудит №4 R-1);
     * — head: срез первых ~8 КБ (frontmatter + заголовки + первые page-ссылки
     *   — всё, что нужно шагам каскада (а)–(в)) вместо полного текста заметки
     *   (раньше Map<string, string> хранил ПОЛНЫЙ cachedRead каждой заметки
     *   навсегда — устойчивый рост памяти на весь сеанс).
     * Очистка ключей удалённых файлов — invalidateKindContentCache(file)
     * из main.ts-листенеров. */
    private kindContentCache = new Map<string, { mtime: number; head: string }>();

    /** [R-1 / Э1.4] Публичная инвалидация для main.ts-листенеров (удаление/
     * переименование заметки — mtime-самозаживление не покрывает исчезнувшие
     * ключи). Без аргумента — полная очистка. */
    public invalidateKindContentCache(file?: { path: string }): void {
        if (!file) { this.kindContentCache.clear(); return; }
        this.kindContentCache.delete(file.path);
    }

    // [Э3.1 / R-6] Восемь query-scoped instance-полей УДАЛЕНЫ
    // (_querySE, _extendedPassTried, _queryDomains, _queryPreferKind,
    // _queryAnchorInfo, _uncoveredQueryTokens, _queryWordSequence,
    // _queryOrderUnits): их полностью заменил QueryState (qs), прошиваемый
    // по конвейеру параметром. Сбросы/finally-блоки gather() не нужны —
    // каждый вход получает свежий объект. Историю значений см. в докблоках
    // QueryState и CHANGES_E3 (коммит 3.1).

    /**
     * [Ф3 / III.4.1] getChapterRange — общий хелпер границ главы (Док. 5, I.6:
     * «НОВЫЙ»). Из outline: следующий заголовок → конец; последняя глава →
     * конец доступных страниц; нет outline → PR-21-фолбэк «вперёд 5 стр.».
     * Используется верификацией расширенного пасса (Ф3) и L1-окном пирамиды (Ф5).
     *
     * @returns { from, to, fallback } или null (глава не локализуема).
     */
    public async getChapterRange(
        outlinePath: string,
        heading: string,
        headingPage: number,
        linktext?: string | null,
    ): Promise<{ from: number; to: number; fallback: 'chapter-range' | 'forward-5'; verified: boolean; evidenceTo?: number } | null> {
        // Основной путь — существующий chapterPageRange (переводческий плагин:
        // границы по PDF-структуре, точнее outline-эвристики).
        if (linktext) {
            try {
                // [C-1 FIX / ВОЛНА 0] Убран лишний первый аргумент `this.app`:
                // обёртка ShelfAssembly.chapterPageRange(outlinePath, link, cache, headingText?)
                // не принимает App (ShelfAssembly:178). С app первым аргументом
                // параметры сдвигались → getChapterRange тихо откатывался на
                // эвристику (tsc-сигнал TS2345). Спутники: N4-фикс (ВОЛНА 0,
                // Collector/ExtendedPass) передаёт linktext — этот основной
                // путь оживает для L1-пирамиды.
                // [C-1 FIX, часть 2] cache — это кеш КОНТЕНТА outline-файла
                // (Map<path, string>), а не pdfResolutionState.cache (кеш
                // PDF-резолюции, Map<string, TFile|null>): прежний аргумент
                // дал бы helper'у TFile вместо строки. Свежая Map на вызов —
                // эталонный паттерн корректных caller'ов; повторные чтения
                // гасит vault.cachedRead.
                const range = await this.shelfAssembly.chapterPageRange(
                    outlinePath,
                    { linktext, page: headingPage },
                    new Map<string, string>(),
                );
                if (range && Number.isFinite(range.from)) {
                    // [S2-B / KH-6] range — ChapterRange (toInclusive — всегда
                    // число, инклюзивная конвенция).
                    return { from: range.from, to: range.toInclusive, fallback: 'chapter-range',
                        verified: range.fallback !== true && !!range.nextHeading,
                        evidenceTo: range.nextHeading ? Math.min(range.toInclusive, range.nextHeading.page - 1) : undefined };
                }
            } catch { /* fallthrough to outline heuristic */ }
        }
        // Outline-эвристика: страница заголовка известна (headingPage — из
        // ссылки [[PDF#page=N]] строки заголовка, extractHeadingsWithPages);
        // точная граница «следующий заголовок» требует чтения файла — для
        // ранжирующей верификации достаточно окна до +30 стр. (типичная глава);
        // точные границы даёт основной путь (chapterPageRange) выше.
        try {
            const file = this.app.vault.getAbstractFileByPath(outlinePath);
            if (file instanceof TFile && headingPage > 0) {
                const cache = this.app.metadataCache.getFileCache(file);
                const headings = cache?.headings ?? [];
                const idx = headings.findIndex(h =>
                    h.heading === heading || h.heading.toLowerCase() === heading.toLowerCase(),
                );
                if (idx >= 0) {
                    // [TASK 16 / F6 — AUDIT M-2] Эвристика «+30 стр.» не выходит
                    // за последнюю связанную страницу outline: викилинки
                    // [[PDF#page=N]] читаются из metadataCache (без чтения
                    // файла); прежний «headingPage+30» выступал за конец
                    // книги → ложные окна map-rescue (T1/T2-бусты).
                    let lastLinkedPage = 0;
                    for (const l of cache?.links ?? []) {
                        const m = /#page=(\d+)/i.exec(l.link ?? '');
                        if (m) {
                            const p = parseInt(m[1], 10);
                            if (Number.isFinite(p) && p > lastLinkedPage) lastLinkedPage = p;
                        }
                    }
                    const to = lastLinkedPage > 0
                        ? Math.max(headingPage, Math.min(headingPage + 30, lastLinkedPage))
                        : headingPage + 30;
                    // Последняя глава → конец доступных страниц (+30 — эвристика
                    // типичной главы; уточнение в Ф5 через termPages).
                    return { from: headingPage, to, fallback: 'chapter-range', verified: false };
                }
            }
        } catch { /* fallthrough */ }
        // PR-21-фолбэк: окно «вперёд 5 стр.» — консервативная оценка без outline.
        if (headingPage > 0) {
            return { from: headingPage, to: headingPage + 5, fallback: 'forward-5', verified: false };
        }
        return null;
    }

    // [Э3.1 / R-6] Метод se() и instance-поле _querySE УДАЛЕНЫ: единственная
    // точка чтения настроек конвейера — qs.se (снапшот на старте запроса).
    // Вне запроса (валидаторы, UI-входы) — getSearchEngineSnapshot() напрямую.
    // Правило ревью сохраняется: никаких `(plugin.settings as any)` в новом
    // коде — только qs.se внутри конвейера и getSearchEngineSnapshot() на входах.

    /** [Э3.1] Свежее состояние запроса для входов ВНЕ gather()-конвейера
     * (continuation/switch/index-входы): SE-снапшот на старте, трейса нет
     * (паритет: раньше эти пути читали this._trace === null → меток нет). */
    public newQueryState(): QueryState {
        return {
            se: this.getSearchEngineSnapshot(),
            trace: null,
            domains: null,
            preferKind: null,
            anchorInfo: null,
            uncoveredTokens: [],
            wordSequence: [],
            orderUnits: [],
            extendedPassTried: false,
            deferredCtx: null,
        };
    }

    /** [PHASE 0 / G0] Последний завершённый трейс запроса (или null). */
    get lastTrace(): QueryTrace | null {
        return this._lastTrace;
    }

    /**
     * [PHASE 0 / G0] Снапшот настроек поискового движка НА СТАРТЕ запроса
     * (Док. 5, V.6): gather() копирует группу в локальный конфиг — смена
     * настроек mid-запрос не рвёт инварианты; изменения действуют со
     * следующего запроса. Снапшот фиксируется в трейсе.
     */
    public getSearchEngineSnapshot(): ReturnType<typeof resolveSearchEngineSettings> {
        // plugin.getSearchEngineSettings() — типизированный геттер (main.ts);
        // fallback на чистый резолвер — на случай сконструированного без
        // полной инициализации плагина (юнит-контексты).
        const pluginAny = this.plugin as unknown as {
            getSearchEngineSettings?: () => ReturnType<typeof resolveSearchEngineSettings>;
        };
        return pluginAny.getSearchEngineSettings?.() ?? resolveSearchEngineSettings((this.plugin as any)?.settings);
    }

    /**
     * [PHASE 0 / G0] Начать трейс запроса. Возвращает null, если трейс не
     * нужен (обычный путь — нулевые издержки). Обёртка gather() вызывает это
     * ДО входа в gatherInner, чтобы покрыть все пути выхода.
     */
    public beginTrace(input: TFile | string, opts: LibraryGatherOptions): TraceCollector | null {
        opts.execution?.check();
        try {
            const se = this.getSearchEngineSnapshot();
            const want = se.debugScoreTrace === true || opts.collectTrace === true;
            if (!want) return null;
            const trace = new TraceCollector({
                query: typeof input === 'string' ? input : (input?.basename ?? ''),
                inputType: typeof input === 'string' ? 'string' : 'TFile',
                settings: se,
            });
            // [F8 FIX / ВОЛНА 7] Пометка ВСЕХ активных трейсов (не только
            // «последнего» — прежнее одиночное _trace теряло A в A→B→C):
            // новый трейс помечается, если (а) уже есть активные трейсы ИЛИ
            // (б) конкурентные БЕСТРЕЙСОВЫЕ запросы (видит только счётчик).
            const hasActiveTraces = this._activeTraces.size > 0;
            if (hasActiveTraces || this._activeGathers > 0) trace.overlapped = true;
            for (const other of this._activeTraces) {
                opts.execution?.check();
                other.overlapped = true;
            }
            this._activeTraces.add(trace);
            this._trace = trace;
            return trace;
        } catch {
            opts.execution?.check();
            return null; // трейс не имеет права ломать поиск
        }
    }

    /**
     * [PHASE 0 / G0] Завершить трейс: снять сводку бандла, положить снимок в
     * _lastTrace и bundle.trace, при debugScoreTrace — вывести декомпозицию
     * в СУЩЕСТВУЮЩИЙ канал [Lib] (DebugLogger.lib — «расширение DebugLogger,
     * не новый канал», Док. 5, III.1).
     */
    public endTrace(
        trace: TraceCollector | null,
        bundle: LibraryBundle | null,
        error?: unknown,
    ): void {
        if (!trace) return;
        try {
            const snapshot = trace.finalize(
                bundle ? {
                    source: bundle.source,
                    searchPath: bundle.searchPath,
                    navStatus: bundle.navStatus,
                    hitsCount: bundle.hits?.length ?? 0,
                    shelfCount: bundle.cursor?.shelf?.length ?? 0,
                    alternativesCount: bundle.alternatives?.length ?? 0,
                } : null,
                error,
            );
            this._lastTrace = snapshot;
            if (bundle) bundle.trace = snapshot;
            if (trace.settings.debugScoreTrace) {
                DebugLogger.lib?.debug?.('[PHASE 0] score trace', snapshot);
            }
        } catch (e) {
            DebugLogger.lib?.warn?.('trace finalize failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
        } finally {
            // [F8 FIX / ВОЛНА 7] Свой трейс удаляется из множества активных
            // (finally идемпотентен: повторный endTrace — no-op).
            this._activeTraces.delete(trace);
            if (this._trace === trace) this._trace = null;
        }
    }

    /**
     * [Э0.2 / кросс-чек §8.3] Режим-вектор запроса: срез осей режима на старте
     * (точка входа, флаги, настройки выбора пути, теплота кешей). ЧИСТОЕ чтение
     * состояния — ни одной записи; в трейс попадает через TraceCollector.setMode,
     * в снапшоты — через trace.mode. Кеши без публичной инвалидации (kind /
     * kindContent / pdfBinaryPage / pdfResolve — аудиты R-1/R-2) фиксируются
     * «как есть»: golden-решётка честно показывает, что «холодный» прогон
     * холоден лишь частично (публичные инвалидаторы: chapter/classifier/domain).
     */
    public buildQueryModeVector(
        qs: QueryState,
        entry: QueryModeVector['entry'],
        opts?: LibraryGatherOptions,
    ): QueryModeVector {
        qs.execution?.check();
        const se = qs.se;
        let bodySearchReady = false;
        try {
            const bsc = (this.plugin as any)?.bodySearchCache;
            if (bsc && typeof bsc.getStatus === 'function') {
                bodySearchReady = bsc.getStatus()?.ready === true;
            }
        } catch { qs.execution?.check(); /* диагностика не имеет права падать */ }
        return {
            entry,
            flags: {
                matchKindChannels: se.matchKindChannels === true,
                kindAwareCollection: se.kindAwareCollection === true,
                unifiedExtendedPass: se.unifiedExtendedPass === true,
                domainPriorityMode: se.domainPriorityMode === true,
                pyramidVerification: se.pyramidVerification === true,
                perConceptEvidence: se.perConceptEvidence === true,
                kindDispatchOrder: se.kindDispatchOrder === true,
                anchorSignals: se.anchorSignals === true,
                priorityTags: se.priorityTags === true,
                tokenOrderBoost: se.tokenOrderBoost === true,
                deferredExtendedPass: se.deferredExtendedPass === true,
                parentsAsConcepts: se.parentsAsConcepts === true,
                domainFastPath: se.domainFastPath === true,
                // [ВОЛНА 16 / R-6] Ранее в трейс-дамп не входили (дрейф
                // settings-overlap §6 F-6): ворота волн 5-10 не были видны по
                // дамту настроек; + thematicCapEnabled — новый гейт капа (R-4).
                deferredDomainRound2: se.deferredDomainRound2 === true,
                multiWordParentSoloPass: se.multiWordParentSoloPass === true,
                missReportCuratorEnabled: se.missReportCuratorEnabled === true,
                rescueEnabled: se.rescueEnabled === true,
                thematicCapEnabled: se.thematicCapEnabled === true,
            },
            settings: {
                bodySearchCacheEnabled: this.plugin.settings?.bodySearchCacheEnabled !== false,
                maxHits: typeof opts?.maxHits === 'number' ? opts.maxHits : null,
                extendedPassMinCandidates: se.extendedPassMinCandidates,
            },
            caches: {
                alias: this.aliasState?.aliasCacheLoaded === true,
                classifier: (this.classifierCache?.conceptClassCache?.size ?? 0) > 0,
                chapterText: this._cachedChapterText.size > 0,
                kind: this.kindCache.size > 0,
                kindContent: this.kindContentCache.size > 0,
                pdfBinaryPage: this.pdfBinaryPageCache.size > 0,
                pdfResolve: (this.pdfResolutionState?.cache?.size ?? 0) > 0,
                domainChapters: this.domainChaptersCacheBuilt || this.domainChaptersCache.size > 0,
                pdfToOutline: this.outlineIndexState?.pdfToOutlineIndexBuilt === true,
                bodySearch: bodySearchReady,
            },
        };
    }

    public get translationsFilePath(): string {
        const pluginDir = (this.plugin as any).manifest?.dir
            || `${this.app.vault.configDir}/plugins/${(this.plugin as any).manifest?.id || 'note-ai-assistant'}`;
        return `${pluginDir}/medical-translations.json`;
    }

    // ── [ВОЛНА 5 / MISS-REPORT] Артефакты петли — рядом со словарём ────────
    /** Персистентный лог промахов (missreport-log.json). */
    public get missReportLogPath(): string {
        return this.translationsFilePath.replace(/medical-translations\.json$/i, 'missreport-log.json');
    }
    /** Пакет куратору (missreport-curator-package.md; пишется ТОЛЬКО этапом). */
    public get missReportPackagePath(): string {
        return this.translationsFilePath.replace(/medical-translations\.json$/i, 'missreport-curator-package.md');
    }
    /** Коллектор (лениво; storage = app.vault.adapter — форма saveAliasToFile). */
    private get missReport(): MissReportCollector {
        if (!this.missReportCollector) {
            this.missReportCollector = createMissReportCollector(
                this.app.vault.adapter, this.missReportLogPath);
        }
        return this.missReportCollector;
    }

    /** [FIX P1-9/P3-38 / OVERHAUL] Финальный flush при выгрузке (main.onunload):
     * лениво созданный коллектор НЕ форсируется — пустой лог не пишем;
     * существующий флешим (до 10 с дебаунс-записей больше не теряются). */
    public async flushMissReportOnUnload(): Promise<void> {
        if (!this.missReportCollector) return;
        try { await this.missReportCollector.flush(); } catch { /* I3: деградация персиста */ }
    }

    // [NEW] Конструктор инициализирует новые компоненты
    //
    // [HOTFIX P0-3] ConceptBuilder instance creation removed from constructor.
    // [FIX M1.6 / OVERHAUL] Концептообразование — модульной функцией
    // buildConcepts() из Intake (см. поле translationIndex/комментарий выше):
    // легаси-класс ConceptBuilder deprecated, его defensive cast ронял runtime.
    //
    // aliasState, classifierCache, plugin — инициализируются полями выше и
    // передаются в Intake → buildConcepts параметрами.
    constructor(
        public app: App,
        public plugin: NoteAIAssistantPlugin,
        pdfHelper?: PdfTranslationHelper,
    ) {
        this.pdfHelper = pdfHelper ?? new PdfTranslationHelper(app);
        this.translationIndex = new TranslationIndex(app, plugin);
        this.bodyConfirmer = new BodyConfirmer(app, this.pdfHelper);
        // [KS-3 / Спринт 1 §5.3] L2-warm-up словаря линейного движка — только
        // по явной настройке bodyLinearWarmup='idle' (default 'off': no-op).
        // Отменяется первым пользовательским запросом (warmupAborted).
        this.translationIndex.scheduleLinearWarmup();
        // [HOTFIX P0-3] No ConceptBuilder instance creation here.
        // buildConcepts() is called directly in gather() with:
        //   - this.aliasState          (real AliasState with aliasMetadata etc.)
        //   - this.classifierCache     (shared with ConceptClassifier)
        //   - this.plugin              (for Tier 5 vault context + LLM aliases)
        //   - { useVaultContext: true, useIntentResolver: true }
        // This avoids the synthetic AliasState construction in the legacy
        // ConceptBuilder class shim, which dropped aliasMetadata and broke
        // Tier 1 dictionary classification.
        // [Э3.3] Модули-делегаты (host-паттерн).
        this.obsidianFallback = new LibraryObsidianFallback(this);
        this.summary = new LibraryChapterSummary(this);
        this.bodyContour = new LibraryBodyContour(this);
        this.chapterMap = new LibraryChapterMapIndex(this);
        this.inChapter = new LibraryInChapterSearch(this);
        this.cursorNav = new LibraryCursorNavigator(this);
        this.deep = new LibraryDeepSearch(this);
        this.shelfAssembly = new LibraryShelfAssembly(this);
        this.domainIndex = new LibraryDomainIndex(this);
        this.collector = new LibraryCandidateCollector(this);
        this.extendedPass = new LibraryExtendedPass(this);
        this.cascade = new LibraryCascadeSearch(this);
        this.intake = new LibraryQueryIntake(this);
        // [ВОЛНА 18-d / COMPARISON-ROUNDS] Делегат обособленного пайплайна
        // сравнения (host = this; guard-ветка — в gatherInner до каскада).
        this.comparisonSearch = new LibraryComparisonSearch(this);
        // [ВОЛНА 19 / ARTICLE-ROUTINE] Конструируется всегда (дешёвый объект);
        // срабатывание — только через guard qs.articleIntent + флаг.
        this.articleSearch = new LibraryArticleSearch(this);
        // [ВОЛНА 6 / RS] Делегат rescue-стейджа (host = this).
        this.rescue = new LibraryRescueStage(this);
    }

    // ── [STAGE 2.5] Classifier cache accessors ──────────────────────────────

    /**
     * [STAGE 2.5] Public accessor для classifier cache.
     *
     * ConceptBuilder и ConceptClassifier держат reference на этот же cache —
     * результаты классификации переиспользуются в пределах одного запроса и
     * между запросами (пока не инвалидирован).
     *
     * @returns ClassifierCache (mutable Map). Caller может читать/писать
     *          напрямую — Map is reference type.
     */
    public getClassifierCache(): ClassifierCache {
        return this.classifierCache;
    }

    /**
     * [STAGE 2.5] Invalidate classifier cache.
     *
     * Вызывается из main.ts vault listeners (create/delete/rename .md файлов):
     * Tier 5 (vault context) классификация зависит от содержимого vault —
     * после изменения файлов старые результаты могут быть нерелевантны.
     *
     * Defensive: если cache ещё не инициализирован (например, вызов до
     * constructor'а) — тихо no-op.
     */
    public invalidateClassifierCache(): void {
        if (this.classifierCache?.conceptClassCache) {
            this.classifierCache.conceptClassCache.clear();
        }
    }

    /**
     * [v1.1 / TODO-FIX] Public accessor для aliasState — заменяет (lr as any).aliasState
     * каст в ChatView.makeIntentCtx(). Раньше поле было private, и ChatView
     * использовал unsafe cast, чтобы достучаться. Теперь — публичный метод.
     *
     * @returns AliasState (mutable). Caller должен использовать read-only
     *          (запись только через saveAliasToFile / loadTranslationsFile).
     *          Defensive: если state ещё не инициализирован — возвращает null.
     */
    public getAliasState(): AliasState | null {
        return this.aliasState ?? null;
    }

    /**
     * [DOMAIN-BOOST] Ensure aliasState is fully loaded (aliasCache + aliasMetadata
     * + synonymForwardMap + domainRegistry + stemPrefixIndex + bilingualReverseMap).
     *
     * Use this BEFORE accessing aliasState.domainRegistry from UI or any code that
     * runs outside the normal gather() pipeline. The aliasState starts empty
     * (createEmptyAliasState()) and is populated lazily inside resolveGatherInput()
     * on the first gather() call. Settings UI needs domainRegistry to render
     * per-domain tag editors — without this method, registry is empty on first
     * settings open (before any search has been performed).
     *
     * Idempotent + Promise-dedup:
     *   - If aliasCacheLoaded === true → returns immediately (no I/O)
     *   - If a load is already in-flight (via _aliasLoadPromise) → awaits it
     *   - Otherwise → triggers fresh load (reads medical-translations.json)
     *
     * Safe to call from UI render — non-blocking after first await.
     *
     * @returns Promise that resolves when aliasState is fully loaded.
     *          Never rejects (errors logged, aliasState stays at FALLBACK only).
     */
    public async ensureAliasStateLoaded(): Promise<void> {
        // Fast path: already loaded
        if (this.aliasState?.aliasCacheLoaded) return;
        // Trigger lazy load (has internal Promise-dedup via _aliasLoadPromise)
        await this.loadTranslationsFile();
    }

    /**
     * [C-2] Invalidate chapter text cache.
     * Called when a .translations.md file is modified (vault modify listener).
     */
    public chapterCacheGeneration = 0;

    public invalidateChapterCache(): void {
        this.chapterCacheGeneration++;
        this._cachedChapterText.clear();
        DebugLogger.lib?.debug?.('invalidateChapterCache: cleared all chapter text cache entries');
    }

    /**
     * [C-2] Invalidate alias cache + classifier cache.
     * Called when medical-translations.json is modified (vault modify listener).
     */
    public invalidateAliasCache(): void {
        // [Phase 9 / v24] Bump generation BEFORE clearing maps — in-flight
        // loadTranslationsFile builds capture the gen at start and check before
        // committing aliasCacheLoaded = true, so they abort instead of writing
        // stale data into half-cleared maps.
        this.aliasState._aliasCacheGen = (this.aliasState._aliasCacheGen ?? 0) + 1;
        this.aliasState.aliasCacheLoaded = false;
        this.aliasState.aliasCache.clear();
        if (this.aliasState.aliasMetadata) this.aliasState.aliasMetadata.clear();
        if (this.aliasState.synonymForwardMap) this.aliasState.synonymForwardMap.clear();
        this.aliasState.bilingualReverseMap = null;
        // [SPRINT-4.2] Clear prefix index — will be rebuilt on next loadTranslationsFile.
        if (this.aliasState.stemPrefixIndex) this.aliasState.stemPrefixIndex.clear();
        // [WAVE-1 / FS2] Синонимный стем-индекс — тот же жизненный цикл, что у
        // stemPrefixIndex: очищается здесь, перестраивается следующим
        // loadTranslationsFile (LibraryAliasDictionary).
        if (this.aliasState.synonymStemIndex) this.aliasState.synonymStemIndex.clear();
        // [WAVE-3 / G4-phraseHead] Индекс голов фраз — тот же жизненный цикл.
        if (this.aliasState.phraseHeadIndex) this.aliasState.phraseHeadIndex.clear();
        // [PHASE 1-В / C5] domainRegistry was the ONE map not cleared here.
        // processParsedJson() only .set()s domains (never removes), so domains
        // deleted/renamed in the JSON's _domains section survived invalidation
        // forever and kept scoping domain searches to non-existent domains.
        if ((this.aliasState as any).domainRegistry) (this.aliasState as any).domainRegistry.clear();
        this.invalidateClassifierCache();
        // [N13 FIX / ВОЛНА 6] Словарное множество body-индекса сбрасывается
        // ВМЕСТЕ с alias-кешем: автоприём синонимов куратором честно звал
        // этот метод, но BodySearchCache.dictionarySet (private) нигде не
        // занулялся — ensureDictionarySet выходил досрочно, и новые синонимы
        // не попадали в termPages до перезапуска (комментарий выше по цепочке
        // «видны со следующего запроса» лгал). Defensive-паттерн — как весь файл.
        try {
            (this.plugin as any)?.bodySearchCache?.resetDictionarySet?.();
        } catch { /* диагностика ниже */ }
        DebugLogger.lib?.debug?.('invalidateAliasCache: cleared alias cache + classifier cache + prefix index + domain registry'
            + ' + bodySearchCache.dictionarySet [N13]');
    }

    // ── [ВОЛНА 5 / MISS-REPORT] Сбор + кураторский этап ────────────────────
    /**
     * Запись miss-записи запроса (вызывает Intake после финализации
     * телеметрии — INT-5). Чистое наблюдение (инвариант I1 спеки волны 5):
     * сбой коллектора не рвёт разбор (I3). При включённом кураторском этапе
     * и накопленных actionable-промахах планирует офлайн-прогон (дебаунс
     * 10 c — вне пути запроса); сам этап решает запуск по свежим данным.
     */
    public recordMissReportEntry(
        query: string,
        telemetry: QueryRoleTelemetry,
        se: ReturnType<typeof resolveSearchEngineSettings>,
    ): void {
        try {
            if (this.missReport.record(query, telemetry)) {
                this.maybeScheduleMissReportJob(se);
            }
        } catch { /* no-op — деградация коллектора (I3) */ }
    }

    /**
     * [ВОЛНА 6 / RS] Запись исхода rescue-раунда в miss-report (K21):
     * петля амортизации — раздел «Rescue-рецепты» пакета куратора
     * (высший приоритет; автоприёма НЕТ — PR-10: термы LLM в словарь
     * пишет только человек). Чистое наблюдение: сбой коллектора не
     * рвёт раунд (I3); вызывается стейджем в try/catch.
     */
    public recordRescueOutcome(rec: MissRescueRecord): void {
        try {
            this.missReport.recordRescueOutcome(rec);
        } catch { /* no-op — деградация (I3) */ }
    }

    /**
     * [ВОЛНА 20 / ZERO-HIT CASCADE — F5] Запись zero-hit исхода в
     * miss-report: финально пустой бандл после ВСЕХ слоёв каскада (кеш →
     * линейный стем → obsidian) с тегом причины последнего слоя.
     * Различает «терм вне словарного индекса» (layer0-blindzone — рецепт
     * для словаря) и «нет нигде в корпусе» (not-in-corpus — честный miss).
     * Чистое наблюдение: сбой коллектора не рвёт выдачу (I3); вызывается
     * терминалом gather-обёртки в try/catch (прецедент recordRescueOutcome).
     */
    public recordZeroHitOutcome(rec: MissZeroHitRecord): void {
        try {
            this.missReport.recordZeroHitOutcome(rec);
        } catch { /* no-op — деградация (I3) */ }
    }

    /**
     * Триггер кураторского этапа (только при ON): условия — actionableCount
     * >= 1 по in-memory логу (дёшево, без ре-валидации словаря); полный
     * прогон перечитывает лог/настройки заново.
     */
    private maybeScheduleMissReportJob(se: ReturnType<typeof resolveSearchEngineSettings>): void {
        if (this.missReportJobScheduled) return;
        if (!se || se.missReportCuratorEnabled !== true) return; // OFF → этап не запускается никогда
        void this.missReport.actionableCount(se.missReportHysteresisMin).then((n) => {
            if (n < 1 || this.missReportJobScheduled) return; // условия не выполнены
            this.missReportJobScheduled = true;
            setTimeout(() => {
                // [N16 FIX / ВОЛНА 6] Флаг НЕ снимается здесь: сброс перенесён в
                // конец прогона (finally runMissReportCurator ниже) — иначе окно
                // между сбросом и запуском пускало второй параллельный прогон.
                // [FIX P1-9 / OVERHAUL] Сначала flush дебаунс-коллектора: куратор
                // читает лог с диска — без флеша он не видел свежих кандидатов
                // (тот же 10-с интервал, что и дебаунс, — гонка чтения была
                // штатной, 'no-candidates'-скип при честно сработавшем триггере).
                void this.missReport.flush().catch(() => { /* I3 */ }).then(() =>
                    this.runMissReportCurator());
            }, 10000);
        }).catch(() => { /* no-op — деградация планирования */ });
    }

    /**
     * Ручной/авто запуск кураторского этапа (дополнение владельца):
     * missReportCuratorEnabled=true → при выполненных условиях этап
     * выполняется (автоприём A с провенансом/откатом + пакет куратору B/C);
     * false → ПРОПУСКАЕТСЯ (skipped: 'disabled', словарь не тронут).
     * После автоприёма — invalidateAliasCache: синонимы видны со следующего
     * запроса (существующий lifecycle; gen-check безопасен для in-flight).
     */
    public async runMissReportCurator(): Promise<CuratorStageReport | null> {
        // [N16 FIX / ВОЛНА 6] Мьютекс: параллельный вызов — no-op (null);
        // флаг планирования снимается в КОНЦЕЦЕ прогона (finally) — вместе
        // с мьютексом, окно двойного запуска закрыто.
        if (this.missReportCuratorRunning) {
            DebugLogger.lib?.debug?.('runMissReportCurator: уже выполняется — no-op [N16]');
            return null;
        }
        this.missReportCuratorRunning = true;
        try {
            // [S2-E / Р5-3 — Спринт 2] Сессионная статистика REFERENCES-гейта
            // (bodyReferencesPolicy='exclude') — из BodySearchCache в пакет
            // куратора: счётчик исключений + журнал заголовков (ручная
            // проверка владельцем на ложные срабатывания). Кеш выключен/
            // отсутствует → раздел не рендерится (deps без поля).
            const bsc = (this.plugin as any)?.bodySearchCache;
            const referencesStats = bsc && typeof bsc.getReferenceStats === 'function'
                ? bsc.getReferenceStats() : undefined;
            const report = await runMissReportCuratorJob({
                // [N16 FIX / ВОЛНА 6] Атомарная обёртка над vault.adapter:
                // writeTmp через .tmp-путь (реальный DataAdapter не имеет
                // writeTmp) — запись словаря идёт tmp→bak→remove→rename.
                storage: makeAtomicStorageFromDataAdapter(this.app.vault.adapter),
                logPath: this.missReportLogPath,
                dictionaryPath: this.translationsFilePath,
                packagePath: this.missReportPackagePath,
                aliasState: this.aliasState,
                settings: this.getSearchEngineSnapshot(),
                referencesStats,
            });
            if (report && report.batchId) {
                this.invalidateAliasCache();
            }
            if (report) {
                DebugLogger.lib?.info?.('runMissReportCurator: кураторский этап', {
                    ran: report.ran,
                    skipped: report.skippedReason,
                    batchId: report.batchId,
                    accepted: report.accepted.length,
                    rejected: report.rejected.length,
                    packageWritten: report.packageWritten,
                    error: report.error,
                });
            }
            return report;
        } catch (e) {
            DebugLogger.lib?.warn?.('runMissReportCurator: non-fatal', {
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        } finally {
            // [N16 FIX / ВОЛНА 6] Сюда — конец прогона: мьютекс и флаг
            // планирования снимаются только здесь.
            this.missReportCuratorRunning = false;
            this.missReportJobScheduled = false;
        }
    }

    /**
     * [SPRINT-4.3] Subscribe to chapterMap-ready events.
     * Callback is invoked (synchronously) when buildChapterMapInBackground
     * completes and sets cursor.chapterMap. Subscriber should check that
     * the cursor matches its snapshot before updating UI.
     *
     * @returns unsubscribe function — call to remove the callback.
     */
    public onChapterMapReady(cb: (cursor: LibraryCursor) => void): () => void {
        this.chapterMapReadyCallbacks.add(cb);
        return () => { this.chapterMapReadyCallbacks.delete(cb); };
    }

    // ── доступность ──────────────────────────────────────────────────────────

    /**
     * [STREAMLINE-3] Ensure pdfHelper is available — reconnect if needed.
     * Заменяет 8× дублирующий паттерн "if (!isAvailable) reconnect()".
     * @returns true если available, false если недоступен.
     */
    public ensurePdfHelper(): boolean {
        if (!this.pdfHelper.isAvailable()) this.pdfHelper.reconnect();
        return this.pdfHelper.isAvailable();
    }

    available(): boolean {
        return !!this.libraryApi();
    }

    public libraryApi(): LibraryPluginLike | null {
        try {
            const plugins = (this.app as any).plugins?.plugins;
            if (!plugins) return null;
            // [Э5.11 / R-8 — 2026-09-20] Детерминированный порядок: sorted id
            // вместо нестабильного Object.keys — при двух плагинах с
            // searchLibrary выбор больше не зависит от порядка ключей
            // движка/сессии (аудит R-8). manifest.id Library Search плагина
            // в кодовой базе не известен (контракт LibraryPluginLike чисто
            // duck-typed), поэтому приоритет по id не задан; когда id станет
            // известен — добавить предпочтение по образцу
            // findTranslationPluginFast ('openrouter-pdf-translator'
            // в PdfTranslationHelper.ts).
            for (const id of Object.keys(plugins).sort()) {
                const p = plugins[id];
                if (p && typeof p.searchLibrary === 'function') return p as LibraryPluginLike;
            }
        } catch (e) { DebugLogger.lib?.debug?.('non-fatal error suppressed', { error: e instanceof Error ? e.message : String(e) }); }
        return null;
    }

    // ── загрузка словаря переводов ───────────────────────────────────────────
    //
    // [REFACTOR] Реализации extracted в LibraryAliasDictionary.ts.
    // Класс делегирует в импортированные функции, передавая App/Plugin/state
    // как параметры. AliasState (aliasCache + aliasCacheLoaded +
    // bilingualReverseMap) — единый mutable holder, shared с ConceptBuilder
    // (через aliasState.aliasCache reference).

    public async loadTranslationsFile(): Promise<void> {
        await loadTranslationsFileHelper(this.app, this.translationsFilePath, this.aliasState);
    }

    public expandBilingualTokens(tokens: string[]): string[] {
        return expandBilingualTokensHelper(tokens, this.aliasState);
    }

    /** [R-3 / Э1.5 — 2026-09-19] public: типизированный контракт для
     * ConceptBuilder.getAliases / ChatView (Spec C2) — вызовы больше не
     * идут через (lr as any). */
    public async generateEnglishAliases(term: string): Promise<string[]> {
        return generateEnglishAliasesHelper(
            this.app, this.plugin, this.translationsFilePath, this.aliasState, term,
        );
    }

    // ── главный метод ────────────────────────────────────────────────────────

    /**
     * [UPDATED] Собрать главы по теме. Добавлено:
     *   1. Concept-based search: запрос разбивается на концепты, все термины
     *      передаются в searchLibrary (раньше только noteSearchTerms).
     *   2. TranslationIndex fallback: если Library вернул 0 кандидатов —
     *      ищем редкие термины в translations файлах.
     */
    // =========================================================================
    // [STREAMLINE-2B] gather() helpers — разбивка god function на 7 parts
    // =========================================================================

    /**
     * [STREAMLINE-2.1] Validate cursor version + check API availability.
     * @returns { shouldReturn: true, bundle } если нужно вернуть сразу, иначе { api, bundle }.
     */
    private validateGatherPreconditions(
        opts: LibraryGatherOptions,
    ): { shouldReturn: boolean; bundle?: LibraryBundle; api?: LibraryPluginLike | null } {
        opts.execution?.check();
        const bundle: LibraryBundle = { note: null, hits: [], source: 'none', alternatives: [] };

        if (opts.cursor) {
            if (opts.cursor.cursorVersion !== LIBRARY_CURSOR_VERSION) {
                DebugLogger.lib?.warn?.('gather: cursor version mismatch', {
                    expected: LIBRARY_CURSOR_VERSION, got: opts.cursor.cursorVersion,
                });
                bundle.navStatus = 'cursor-version-mismatch';
                return { shouldReturn: true, bundle };
            }
            // Cursor valid — delegate to gatherContinue
            return { shouldReturn: true, bundle: undefined };  // caller calls gatherContinue
        }

        const api = this.libraryApi();
        if (!api && opts.forceLibraryMode === true && opts.forceBodySearch !== true) {
            // [Э0.1 / R-7b] optional-chaining: единственный нечейн'нутый вызов
            // канала на фоне сотен lib?.warn?. — при неинициализированном
            // [Lib] кидал исключение прямо в предусловии.
            DebugLogger.lib?.warn?.('library plugin not available');
            return { shouldReturn: true, bundle };
        }

        return { shouldReturn: false, api, bundle };
    }

    /** [Э3.3] Делегат → LibraryDomainIndex.invalidateDomainChaptersCache (перенос, карта §5.1); тип возврата выводится. */
    public invalidateDomainChaptersCache() {
        return this.domainIndex.invalidateDomainChaptersCache();
    }

    /** [Э3.3] Делегат → LibraryDomainIndex.ensureDomainBuildPromise (перенос, карта §5.1); тип возврата выводится. */
    public ensureDomainBuildPromise() {
        return this.domainIndex.ensureDomainBuildPromise();
    }

    /** [N12 FIX / ВОЛНА 6] Делегат → LibraryDomainIndex.isDomainCacheRelevant (гейт инвалидации для main.ts). */
    public isDomainCacheRelevant(path: string): boolean {
        return this.domainIndex.isDomainCacheRelevant(path);
    }


    /**
     * [STREAMLINE-2B] Собрать главы по теме. Разбито на 7 helpers.
     *
     * [F10 FIX / ВОЛНА 7] Докблок переписан под ФАКТИЧЕСКИЕ поля: прежний
     * ссылался на _queryDomains/_queryPreferKind/_queryAnchorInfo — поля
     * УДАЛЕНЫ (комментарий :662-668 сам описывает удаление; grep реальных
     * полей — пусто). S0-состояние живёт в qs (QueryState, Э3.1):
     *   qs.domains / qs.preferKind / qs.anchorInfo — домены, kind-интент
     *   и якорные сигналы, заполняются Intake.resolveGatherInput.
     *
     * Конвейер S0–S6 (Док. 5, I.2; стадии — заголовками в коде ниже):
     *   S0 Анализ запроса — resolveGatherInput (концепты/алиасы; qs.domains,
     *      qs.preferKind (kind-intent), qs.anchorInfo);
     *   S1 Сбор кандидатов — collectCandidates: каналы MatchKind (Ф1), kind
     *      до скоринга (Ф2), L0-префильт очереди пирамиды (Ф5);
     *   S2 Heading-поиск + расширенный пасс — executeMultiPassSearch (PASS 1/2)
     *      + runExtendedPass (2-of-N+chain, Ф3; E6-подпасс, Ф4);
     *   S3 Domain-ранжирование — thematic/domain буст с D4-клэмпом (Ф4);
     *   S4 Пирамида body-верификации — bodyCheckPassV2 L1/L2 (Ф5);
     *   S5 Единый скоринг — applySoftPenalties: inChapterScore (Ф5),
     *      kindGroupWeight (Ф6), priorityTagBoost (Ф7);
     *   S6 Презентация — groupAndSelectByBook (book-first, Ф6) →
     *      resolvePdfAndAlternatives → gatherDeep (полка с секциями и тегами).
     */
    private searchExecutions = new SearchExecutionRegistry();

    public cancelSearch(channel?: string): void { this.searchExecutions.cancel(channel); }

    public deferredBodyStatus(cursorId?: string): 'running' | 'paused' | undefined {
        return this.extendedPass.deferredBodyStatus(cursorId);
    }

    public resumeDeferredBodySearch(cursorId?: string): boolean {
        return this.extendedPass.resumeDeferredBodySearch(cursorId);
    }

    private async finalizeQueryQuality(bundle: LibraryBundle, qs: QueryState): Promise<LibraryBundle> {
        const cursor = bundle.cursor;
        const original = bundle;
        bundle = completeSearchBundle(bundle, qs.resolvedConcepts ?? [], qs);
        if (bundle.hits.some(h => h.retrievalQuality?.status === 'direct') || !cursor
            || (bundle.hits.length > 0 && qs.deferredBodySearch)) return bundle;
        // A rejected top page must not hide other verified chapters already found.
        // Opening is bounded, shares cancellation, and is validated again on actual text.
        for (let index = 0; index < Math.min(3, cursor.shelf.length); index++) {
            const quality = cursor.shelf[index].retrievalQuality;
            const row = cursor.shelf[index];
            if (bundle.hits.some(hit => resultKey(hit.filePath, hit.heading, hit.headingRaw)
                === resultKey(row.outlinePath, row.heading, row.headingRaw))) continue;
            // A matching title is worth opening, but becomes a result only
            // after its actual passage passes the same validation below.
            if (quality?.status !== 'direct' && quality?.reason !== 'heading-only') continue;
            const next = await awaitSearch(qs.execution, () => this.cursorNav.gatherSwitchToShelfIndex(cursor, index, { execution: qs.execution }));
            const checked = completeSearchBundle(next, qs.resolvedConcepts ?? [], qs);
            DebugLogger.lib.info('quality refill', { target: cursor.shelf[index]?.heading, hits: checked.hits.length });
            if (checked.hits.some(h => h.retrievalQuality?.status === 'direct')) {
                if (checked.qualityDiagnostics && original.qualityDiagnostics)
                    checked.qualityDiagnostics.rejected.unshift(...original.qualityDiagnostics.rejected);
                return checked;
            }
        }
        return bundle;
    }

    async gather(input: TFile | string, opts: LibraryGatherOptions = {}): Promise<LibraryBundle> {
        const execution = this.searchExecutions.begin(opts.cancellationKey, opts.signal);
        opts = { ...opts, signal: execution.signal, execution };
        // [FIX C1.2 / OVERHAUL = noteGatherViaBasename, ВП-4] TFile-вход
        // мапится на basename заметки и идёт обычным строковым конвейером —
        // публичный контракт gather(TFile | string) (RetrieverInterfaces:33)
        // больше не лжёт. Гарантия H-1 FIX сохранена другим способом: TFile
        // больше НЕ возвращает молча пустой бандл (queryStr='' → концепты не
        // строились) и НЕ бросает H-1-ошибку вопреки контракту — теперь TFile
        // даёт ровно тот же результат, что явный вызов gather(file.basename):
        // честный поиск по имени заметки либо честный miss. Caller'ы,
        // передающие строку (main.ts resolveLibraryVariable,
        // CompanionService.gatherLibraryFact), не затронуты.
        if (input instanceof TFile) {
            opts = { ...opts, resolvedInputNote: input };
            const noteQuery: string = input.basename || input.name || input.path;
            DebugLogger.lib?.info?.('[LibraryRetriever] gather(TFile): вход мапится на basename '
                + `(«${noteQuery}») — контракт TFile|string честен (C1.2/ВП-4)`);
            input = noteQuery;
        }
        // [PHASE 0 / G0 — Док. 5, III.1] Обёртка жизненного цикла трейса.
        // Оригинальное тело gather() без изменений перенесено в gatherInner()
        // (переименована только сигнатура — diff тела нулевой). Обёртка нужна
        // ЕДИНСТВЕННО для гарантированного финализирования трейса на ЛЮБОМ
        // пути выхода (early-return предусловий, forceBodySearch-ветка,
        // body/deep fallback, исключение) — иначе пришлось бы дублировать
        // endTrace в ~8 точках возврата. Поведение не меняется: трейс только
        // читает уже вычисленные значения; инвариант G0 — снапшоты с трейсом
        // и без трейса идентичны (проверяется GoldenRunner).
        const trace = this.beginTrace(input, opts);
        // [FIX M1.1/M1.2 / OVERHAUL] (1) Счётчик конкурентности инкрементится
        // ДО beginTrace-проверки других вызовов и ДО try: прежний порядок
        // (beginTrace → qs → setMode → counter++ → try) давал ДВА дефекта:
        // off-by-one — проверка `_activeGathers > 1` внутри beginTrace не
        // видела текущий gather (одиночный конкурентный не помечался
        // overlapped); утечка трейса — throw в зазоре (~20 строк qs/setMode
        // до try) оставлял трейс в _activeTraces навсегда, все будущие
        // трейсы помечались overlapped. (2) try теперь покрывает весь зазор.
        this._activeGathers++;
        try {
        // [Э3.1 / R-6] QueryState: снапшот настроек (Ф1/V.6) и трейс — ЛОКАЛЬНО
        // в объекте запроса, далее по конвейеру параметром. Восемь instance-
        // полей и их сбросы/finally удалены: свежий qs на каждый вызов —
        // перекрывающиеся запросы не затирают состояние друг друга (R-4/R-5).
        const qs: QueryState = {
            execution,
            forceBook: opts.forceBook,
            bookSearch: opts.bookSearch === true,
            se: this.getSearchEngineSnapshot(),
            trace,
            domains: null,
            preferKind: null,
            anchorInfo: null,
            uncoveredTokens: [],
            wordSequence: [],
            orderUnits: [],
            extendedPassTried: false,
            deferredCtx: null,
        };
        // [Э0.2 / кросс-чек §8.3] Режим-вектор: снапшот осей режима на старте
        // (вход/флаги/настройки/теплота кешей) — только чтение, поведение то же.
        trace?.setMode(this.buildQueryModeVector(qs, opts.cursor ? 'continue' : 'gather', opts));
        // [F8 FIX / ВОЛНА 7] Счётчик активных gather(): честный подсчёт
        // конкурентности для бестрейсовых запросов (see beginTrace).
            const initial = await awaitSearch(execution, () => this.gatherInner(input, opts, qs));
            // Continuing a validated chapter is navigation, not a fresh search:
            // a later page need not repeat every original query term. Preserve the
            // cursor's requirements and don't run search/rescue on this page.
            if (opts.cursor) {
                execution.check();
                this.endTrace(trace, initial);
                return initial;
            }
            let bundle0 = await this.finalizeQueryQuality(initial, qs);
            if (opts.bookSearch) {
                // A selected source is a hard boundary. The normal rescue,
                // vault fallback and deferred expansion below search globally.
                if (qs.searchIncomplete) bundle0.searchIncomplete = mergeSearchIncomplete(bundle0.searchIncomplete, qs.searchIncomplete);
                execution.check();
                this.endTrace(trace, bundle0);
                return bundle0;
            }
            if (opts.deepMode && qs.provisionalCandidateFirst && !qs.deferredBodySearch
                && !opts.forceLibraryMode && !bundle0.hits.some(hit => hit.retrievalQuality?.status === 'direct')) {
                // The provisional title did not produce a verified source.
                // Do not let the fast path suppress the normal recovery chain.
                const { scoreTokens } = qs.provisionalCandidateFirst;
                qs.provisionalCandidateFirst = undefined;
                const chain = await awaitSearch(execution, () => this.extendedPass.runQueryFallbackChain(
                    qs.resolvedConcepts ?? [], opts, freshSearchBundle(bundle0), scoreTokens, 'deep-extraction-unresolved', qs,
                    { baselineExplosion: true },
                ));
                if (chain.bodyBundle?.hits.length) {
                    const recovered = await this.finalizeQueryQuality(chain.bodyBundle, qs);
                    if (recovered.hits.some(hit => hit.retrievalQuality?.status === 'direct') || !bundle0.hits.length) bundle0 = recovered;
                }
                if (chain.extendedCandidates.length && !bundle0.hits.some(hit => hit.retrievalQuality?.status === 'direct')) {
                    const recovered = await awaitSearch(execution, () => this.deep.gatherDeep(input, opts,
                        chain.extendedCandidates, scoreTokens, [], freshSearchBundle(bundle0), qs.resolvedConcepts ?? [], qs));
                    const checked = await this.finalizeQueryQuality(recovered, qs);
                    if (checked.hits.some(hit => hit.retrievalQuality?.status === 'direct') || !bundle0.hits.length) bundle0 = checked;
                }
            }
            // A shortened parent pass must not be abandoned when body/other
            // channels fail to create a usable result and shelf. In that case
            // finish the same queue synchronously, then resolve its confirmed
            // candidates through the ordinary deep extraction and quality gate.
            // With a usable shelf the continuation is launched after return.
            if (opts.deepMode === true && opts.rescueRound !== true && qs.parentBodyContinuation
                && (!bundle0.hits.length || !bundle0.cursor)) {
                const continuation = qs.parentBodyContinuation;
                qs.parentBodyContinuation = undefined;
                try {
                    const resumed = await awaitSearch(execution, () => continuation.resume({ synchronous: true }));
                    const incomplete = continuation.getIncomplete?.();
                    qs.searchIncomplete = mergeSearchIncomplete(removeIncompleteReasons(qs.searchIncomplete, ['parent-incomplete']), incomplete);
                    if (resumed?.length) {
                        const recovered = await awaitSearch(execution, () => this.deep.gatherDeep(
                            input, opts, resumed, continuation.scoreTokens, [], freshSearchBundle(bundle0), continuation.concepts, qs));
                        const checked = await this.finalizeQueryQuality(recovered, qs);
                        if (checked.hits.length && (!bundle0.hits.length
                            || checked.hits.some(hit => hit.retrievalQuality?.status === 'direct'))) bundle0 = checked;
                    }
                    DebugLogger.lib.info('parents: unfinished queue completed before empty result', {
                        resumed: resumed?.length ?? 0, hits: bundle0.hits.length,
                    });
                } catch (error) {
                    execution.check();
                    qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'parent-incomplete', total: 1, remaining: 1 });
                    DebugLogger.lib.warn('parents: synchronous continuation failed', { error: String(error) });
                }
            }
            // [ВОЛНА 6 / RS] Точка схождения всех путей (rs-rescue-wave6-spec
            // §2): пост-rescue полку видит endTrace (воронка честна) и
            // deferred-пасс (двойного расширения нет). Guard обёртки — первая
            // линия отката (rescueEnabled OFF → RS-код не выполняется вовсе,
            // поведение байт-в-байт); внутренние guard'ы/try/catch — в стейдже
            // (K24: раунд 2 — замыкание в gatherInner МИМО обёртки).
            let bundle = bundle0;
            // A source-backed partial body result is useful immediately. Keep
            // its delivered context stable; run an initial body wave, then
            // recovery, before continuing the remaining body queue.
            // Explicit full search, scoped searches and empty results retain
            // their synchronous semantics.
            const progressivePartial = opts.deepMode === true && opts.forceBodySearch !== true
                && !opts.forceBook && opts.rescueRound !== true && !!qs.deferredBodySearch
                && !!bundle0.cursor && bundle0.hits.some(h => h.retrievalQuality?.status === 'partial');
            if (progressivePartial) {
                const bodyTask = qs.deferredBodySearch!;
                const retriever = this;
                const snapshot: LibraryBundle = { ...bundle0, hits: bundle0.hits.map(hit => ({ ...hit })),
                    alternatives: bundle0.alternatives?.map(alt => ({ ...alt })),
                    cursor: bundle0.cursor ? { ...bundle0.cursor, shelf: bundle0.cursor.shelf.map(entry => ({ ...entry })) } : undefined,
                    qualityDiagnostics: bundle0.qualityDiagnostics ? { ...bundle0.qualityDiagnostics,
                        rejected: [...bundle0.qualityDiagnostics.rejected] } : undefined };
                qs.deferredBodySearch = async function* () {
                    const bodyIterator = bodyTask()[Symbol.asyncIterator]();
                    let bodyDone = false;
                    const parentRounds: Array<{ qs: QueryState; options: LibraryGatherOptions;
                        continuation: NonNullable<QueryState['parentBodyContinuation']> }> = [];
                    const failedBodyWave = (error: unknown) => {
                        qs.execution?.check();
                        bodyDone = true;
                        qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'linear-files', total: 1, remaining: 1 });
                        bundle0.searchIncomplete = mergeSearchIncomplete(bundle0.searchIncomplete, qs.searchIncomplete);
                        DebugLogger.lib.warn('progressive body waves failed', { error: String(error) });
                    };
                    try {
                        try {
                            const first = await bodyIterator.next();
                            bodyDone = first.done === true;
                            if (!first.done) yield first.value;
                        } catch (error) {
                            // A failed body wave is incomplete, not proof of absence;
                            // still allow independently useful rescue/terminal work.
                            failedBodyWave(error);
                        }
                        qs.execution?.check();
                        const backgroundQs: QueryState = { ...qs, trace: null, deferredBodySearch: undefined,
                            deferredCtx: null, parentBodyContinuation: undefined, deferredPassScheduled: false,
                            supplementalBundle: undefined };
                        if (backgroundQs.se.rescueEnabled === true) {
                            const rescued = await retriever.rescue.maybeRescue(input, opts, backgroundQs, snapshot,
                                (roundOpts: LibraryGatherOptions) => {
                                    const roundQs: QueryState = { ...backgroundQs, extendedPassTried: false, deferredCtx: null,
                                        parentBodyContinuation: undefined, deferredBodySearch: undefined,
                                        deferredPassScheduled: false, supplementalBundle: undefined };
                                    (roundQs as any).rescueRound = true;
                                    const options: LibraryGatherOptions = { ...roundOpts, backgroundParentPass: false,
                                        allowRescueContinuation: true };
                                    return retriever.gatherInner(input, options, roundQs).then(result => {
                                        if (roundQs.parentBodyContinuation) parentRounds.push({ qs: roundQs, options,
                                            continuation: roundQs.parentBodyContinuation });
                                        return retriever.finalizeQueryQuality(result, roundQs);
                                    });
                                });
                            if (rescued.cursor?.shelf.length) yield rescued.cursor.shelf;
                        }
                        qs.execution?.check();
                        if (backgroundQs.se.obsidianTerminalFallbackEnabled !== false && backgroundQs.resolvedConcepts?.length
                            && !(opts.forceLibraryMode === true && opts.forceBodySearch !== true)
                            && !isLowConfidenceMainAnchor(backgroundQs.resolvedConcepts)) {
                            const fallback = await retriever.obsidianFallback.tryObsidianSearchFallback(
                                backgroundQs.resolvedConcepts, opts, freshSearchBundle(snapshot), backgroundQs);
                            if (fallback.hits.length) {
                                const checked = await retriever.finalizeQueryQuality(fallback, backgroundQs);
                                if (checked.cursor?.shelf.length) yield checked.cursor.shelf;
                            }
                        }
                        // Rescue parents are resumed one small turn per emitted
                        // wave, with the same cancellation and user-controlled budget.
                        for (const round of parentRounds) {
                            try {
                                while (round.continuation.hasPending?.()) {
                                    qs.execution?.check();
                                    const candidates = await round.continuation.resume({ maxTurns: 1 });
                                    if (!candidates?.length) { yield []; continue; }
                                    const recovered = await retriever.deep.gatherDeep(input, round.options, candidates,
                                        round.continuation.scoreTokens, [], freshSearchBundle(snapshot),
                                        round.continuation.concepts, round.qs);
                                    const checked = await retriever.finalizeQueryQuality(recovered, round.qs);
                                    yield checked.cursor?.shelf ?? [];
                                }
                            } catch (error) {
                                qs.execution?.check();
                                bundle0.searchIncomplete = mergeSearchIncomplete(bundle0.searchIncomplete, { reason: 'parent-incomplete', total: 1, remaining: 1 });
                                DebugLogger.lib.warn('progressive rescue parents failed', { error: String(error) });
                            }
                        }
                        try {
                            while (!bodyDone) {
                                qs.execution?.check();
                                const next = await bodyIterator.next();
                                bodyDone = next.done === true;
                                if (!next.done) yield next.value;
                            }
                        } catch (error) { failedBodyWave(error); }
                    } finally {
                        if (!bodyDone) await bodyIterator.return?.();
                    }
                };
                DebugLogger.lib.info('progressive search: partial result ready; remaining body and recovery deferred');
            }
            if (!progressivePartial && qs.se.rescueEnabled === true && opts.rescueRound !== true
                && bundle0 && Array.isArray(bundle0.hits)) {
                // [F1 FIX / ВОЛНА 5] Раунд 2 работает с КЛОНОМ per-round полей qs
                // (эталон: ComparisonSearch:135-136, InChapterSearch:288; общий qs
                // по ссылке — корневая причина F1). Per-query поля (se-снапшот,
                // trace, domains) остаются общими — раунд 2 честно пишет в тот
                // же трейс. Закрывает: (а) extendedPassTried течёт между
                // раундами — расширенный пасс раунда 2 был блокирован
                // (Scoring:1536-1551 'skip'); (б) deferredCtx раунда 1
                // затирался раундом 2 при его поражении (Collector:1797
                // перезапись) — фоновая полка расширялась не тем контекстом;
                // (в) yardstick-асимметрия coverage0/coverage1 (RescueStage:471
                // считал coverage1 по телеметрии раунда 2 с LLM-термами; с
                // клоном maybeRescue читает оригинальный qs — одна линейка).
                let rescueQs: QueryState | null = null;
                bundle = await this.rescue.maybeRescue(input, opts, qs, bundle0,
                    (roundOpts: LibraryGatherOptions) => {
                        // F1-fix: клон per-round полей (см. блок комментариев выше).
                        // [FIX M2.7 / OVERHAUL] Маркер раунда на клона qs:
                        // deepComparisonConsolidation читает его и НЕ
                        // консолидирует comparison повторно (раунд 1 уже
                        // слил вторую главу — дубль-слияние в одном трейсе).
                        rescueQs = { ...qs, extendedPassTried: false, deferredCtx: null,
                            parentBodyContinuation: undefined, deferredPassScheduled: false, supplementalBundle: undefined };
                        (rescueQs as any).rescueRound = roundOpts.rescueRound === true;
                        return this.gatherInner(input, roundOpts, rescueQs).then(result =>
                            this.finalizeQueryQuality(result, rescueQs!));
                    });
                // [F1 FIX] Sync-back победителя: `bundle !== bundle0` — детектор
                // победы раунда 2 (bundle1 — свежий объект gatherInner, ссылочно
                // ≠ bundle0; ранние выходы maybeRescue — безвызовно → rescueQs
                // === null → пропускаем). Победил раунд 1 — состояние qs уже
                // корректно (клон его не трогал).
                if (rescueQs && bundle !== bundle0) {
                    qs.rescueAliases = rescueQs.rescueAliases;
                    qs.supplementalBundle = rescueQs.supplementalBundle;
                    qs.extendedPassTried = rescueQs.extendedPassTried;
                    qs.deferredCtx = rescueQs.deferredCtx;
                    qs.parentBodyContinuation = rescueQs.parentBodyContinuation;
                    // [FIX P3-39 / OVERHAUL] Концепты победителя: терминальный
                    // zero-hit слой ниже ищет по qs.resolvedConcepts — прежде
                    // оставались концепты ПРОИГРАВШЕГО раунда 1 (LLM-термины
                    // раунда 2 не участвовали в терминальном miss-анализе;
                    // miss-запись описывала не тот запрос).
                    if (rescueQs.resolvedConcepts) qs.resolvedConcepts = rescueQs.resolvedConcepts;
                }
            }
            // [ВОЛНА 20 / ZERO-HIT CASCADE — Layer 1→2 ТЕРМИНАЛ] Конвейер
            // (включая rescue — но rescue требует hits>0, на пустом бандле
            // no-op) вернул ПУСТОЙ результат → последний слой: obsidian
            // substring-скан по обычным заметкам vault. Терминальная точка
            // на выходе gather-обёртки закрывает ВСЕ мёртвые концы конвейера
            // (аудит §3: forceBodySearch-возврат, gather-step3-zero-results,
            // deep-entry-no-candidates, filterAndFallback, runQueryFallbackChain
            // терминал, second-pass forceBodySearch — включая жалобный путь
            // 🔍 Force Deep Search, для которого «глубокий» поиск раньше был
            // детерминированно менее полным, чем обычный).
            //   Условия: бандл пуст ∧ концепты засташены Intake-ом ∧ НЕ
            // forceLibraryMode (намерение «только аутлайны» — не нарушать,
            // симметрия tryBodyFallback) ∧ флаг ON (дефолт).
            //   Гейт ненадёжного якоря — тот же, что в deep-точках
            // (tryObsidianSearchFallback :689/:1234): полный O(vault)-скан
            // по шумовому слову не оправдан; явный forceBodySearch обходит
            // (ручное действие = полная глубина, конвенция Ф4).
            //   Идемпотентность: guard hits>0 внутри tryObsidianSearchFallback
            // — повторный вызов после deep-точек no-op; существующие 2 вызова
            // в deep остаются ранним доступом к тому же слою.
            // post-терминальная полка видна endTrace (воронка честна — паттерн
            // волны 6); maybeLaunchDeferredExtendedPass ниже не конфликтует
            // (guard deferredCtx/source — §5.5 дизайна).
            if (!progressivePartial && bundle && Array.isArray(bundle.hits)
                    && !bundle.hits.some(h => h.retrievalQuality?.status === 'direct')
                    && qs.resolvedConcepts && qs.resolvedConcepts.length > 0
                    // [FIX P3-37 / OVERHAUL] forceBodySearch побеждает
                    // forceLibraryMode (документированная семантика ветки):
                    // прежде терминал скипался по ИСХОДНОМУ opts.forceLibraryMode,
                    // хотя forceBodySearch-ветка чистит флаг только в ЛОКАЛЬНОЙ
                    // копии bodyOpts — при обеих галках и пустом body терминал
                    // не запускался. Теперь скип — только при ЧИСТОМ
                    // forceLibraryMode (без forceBodySearch).
                    && !(opts.forceLibraryMode === true && opts.forceBodySearch !== true)
                    && qs.se.obsidianTerminalFallbackEnabled !== false) {
                // [FIX P1-10 + C2.1 / OVERHAUL] Единый предикат (every над
                // main-концептами) вместо some — и главное: якорный гейт
                // гейтит ТОЛЬКО obsidian-скан (анти-O(vault)-обход по шумовому
                // слову), но НЕ miss-запись. Раньше terminalConcepts=[]
                // отменял и запись: «слепые» low-conf запросы (неспециалистская
                // лексика, опечатки, жаргон) — ГЛАВНЫЕ клиенты петли обучения,
                // а автоприём синонимов не пополнял статистику именно там, где
                // покрытие хуже всего.
                const anchorLow = isLowConfidenceMainAnchor(qs.resolvedConcepts);
                const scanConcepts = (anchorLow && opts.forceBodySearch !== true)
                    ? [] : qs.resolvedConcepts;
                const tTerminal = Date.now();
                if (scanConcepts.length > 0) {
                    DebugLogger.lib?.info?.('[Lib] terminal zero-result → obsidian scan fallback', {
                        concepts: scanConcepts.length,
                        searchPath: bundle.searchPath ?? 'none',
                    });
                    qs.trace?.pass('obsidianTerminalFallback'); // [Э0.3] счётчик фолбэк-цепочки
                    // Keep a partial answer while searching independently for a
                    // fully supported one. The fallback itself ignores nonempty
                    // bundles, so passing the original would silently skip it.
                    const fallback = await this.obsidianFallback.tryObsidianSearchFallback(
                        scanConcepts, opts, freshSearchBundle(bundle), qs,
                    );
                    if (fallback.hits.length) {
                        const checked = await this.finalizeQueryQuality(fallback, qs);
                        if (checked.hits.some(h => h.retrievalQuality?.status === 'direct') || !bundle.hits.length)
                            bundle = checked;
                    }
                } else if (anchorLow) {
                    DebugLogger.lib?.info?.('[Lib] terminal zero-result: obsidian-скан пропущен (ненадёжный якорь), miss-запись сохраняется', {
                        concepts: qs.resolvedConcepts.length,
                    });
                }
                // [ВОЛНА 20 / F5] Всё ещё пусто после ВСЕХ слоёв → честный
                // miss: zero-hit запись в miss-report с тегом причины
                // (layer0-blindzone — ни один алиас не был ключом словарного
                // индекса; not-in-corpus — индексирован/искался, но нигде нет).
                // [FIX P1-10 / OVERHAUL] Запись — БЕЗУСЛОВНО (не зависит от
                // гейта скана); причина not-in-corpus — только при наличии
                // диагностики (diag есть и что-то индексировалось), иначе
                // честный 'unmeasured' (диагностика не проводилась).
                if (Array.isArray(bundle.hits) && bundle.hits.length === 0) {
                    const diag = qs.bodyCacheAliasDiag ?? null;
                    const reason: MissZeroHitRecord['reason'] =
                        qs.searchIncomplete || bundle.cursor?.shelfOnly ? 'unmeasured'
                        : (diag && diag.total > 0 && diag.indexed === 0)
                            ? 'layer0-blindzone'
                            : (diag && diag.total > 0 ? 'not-in-corpus' : 'unmeasured');
                    try {
                        this.recordZeroHitOutcome({
                            query: typeof input === 'string'
                                ? input : (input as TFile)?.basename ?? '',
                            reason,
                            ts: Date.now(),
                        });
                    } catch { /* диагностика не рвёт выдачу (I3) */ }
                    DebugLogger.lib?.info?.('[Lib] zero-hit cascade: terminal miss', {
                        reason,
                        aliasesInDictIndex: diag ? `${diag.indexed}/${diag.total}` : 'n/a',
                        durationMs: Date.now() - tTerminal,
                    });
                }
            }
            execution.check();
            bundle = await this.finalizeQueryQuality(bundle, qs);
            if (qs.searchIncomplete) bundle.searchIncomplete = mergeSearchIncomplete(bundle.searchIncomplete, qs.searchIncomplete);
            if (bundle.cursor?.resolvedHitShelf) {
                const c = bundle.cursor;
                const range = await awaitSearch(execution, () => this.getChapterRange(c.outlinePath, c.heading, c.currentPage, c.pdfLinktext));
                if (range) {
                    c.chapterFrom = range.from; c.chapterTo = range.to;
                    c.availablePages = Array.from({ length: Math.max(0, Math.min(200, range.to - range.from + 1)) }, (_, i) => range.from + i);
                    c.hasMoreInBook = c.currentPage < range.to;
                }
            }
            DebugLogger.lib?.debug?.('Search execution complete', execution.stats());
            this.endTrace(trace, bundle);
            // [HOTFIX-11] Дополнительный шанс при малой полке: НЕ await —
            // ответ по найденным кандидатам уже можно отдавать; расширение
            // подгрузится в cursor.shelf в фоне и оповестит подписчиков
            // (expansionReady). Полка проверяется ПОСЛЕ её построения
            // (deep и не-deep пути оба возвращают бандл через gatherInner).
            // [Э3.1 / R-5] qs передаётся ссылкой: фоновая цепочка продолжает
            // работать с снапшотом/контекстом ИСХОДНОГО запроса.
            if (qs.deferredBodySearch) this.extendedPass.maybeLaunchDeferredBodySearch(qs, bundle);
            this.extendedPass.maybeLaunchDeferredExtendedPass(qs, bundle);
            return bundle;
        } catch (e) {
            DebugLogger.lib?.debug?.(execution.signal.aborted ? 'Search cancelled' : 'Search failed', execution.stats());
            this.endTrace(trace, null, e);
            throw e;
        } finally {
            // [F8 FIX / ВОЛНА 7] Счётчик сборки: декремент на ЛЮБОМ выходе
            // (ранний return выше — тоже: endTrace-механика сработала в теле).
            this._activeGathers--;
        }
    }

    // ══════════════════════════════════════════════════════════════════════
    //  [HOTFIX-11 / Ф3] Отложенный расширенный пасс: «дополнительный шанс»
    //  при <N результатов на полке, БЕЗ блокировки ответа.
    // ══════════════════════════════════════════════════════════════════════

    public prepareSearchPlan(concepts: Concept[], qs: QueryState): void {
        qs.execution?.check();
        let statistics = null;
        try {
            statistics = (this.plugin as any).bodySearchCache?.getDfCorpus?.() ?? null;
        } catch (error) {
            qs.execution?.check();
            DebugLogger.lib?.debug?.('Search statistics unavailable; using cold-start plan', { error: String(error) });
        }
        qs.plan = buildSearchPlan(concepts, statistics);
        qs.trace?.funnel?.({
            planDriver: qs.plan.driver ? `${qs.plan.driver.concept.source}@${qs.plan.driver.r.toFixed(4)}` : 'none',
            planHard: qs.plan.R_hard.length,
            planSoft: qs.plan.R_soft.length,
            planColdStart: qs.plan.coldStart ? 1 : 0,
        });
    }

    private async gatherInner(input: TFile | string, opts: LibraryGatherOptions, qs: QueryState): Promise<LibraryBundle> {
        qs.execution?.check();
        if (opts.forceBook) qs.forceBook = opts.forceBook;
        const endGroup = DebugLogger.lib.group(`gather() — input="${(typeof input === 'string' ? input : input?.basename || '').slice(0, 60)}"`, true);
        const t0 = Date.now();
        try {
            // [H2 FIX] Заменено console.log на DebugLogger.lib?.debug?.
            // [V6-VERSION-MARKER] Версия кода — для проверки что применён правильный zip
            DebugLogger.lib?.debug?.('[V6] LibraryRetriever.gather() — V6 code version', {
                hasCursor: !!opts.cursor,
                forceLibraryMode: opts.forceLibraryMode,
                deepMode: opts.deepMode,
                hasAnchor: !!opts.anchorFile,
            });
            // [STREAMLINE-2.1] Validate preconditions (cursor, API)
            const { shouldReturn, bundle: preBundle, api } = this.validateGatherPreconditions(opts);
            if (shouldReturn) {
                if (opts.cursor && opts.cursor.cursorVersion === LIBRARY_CURSOR_VERSION) {
                    return await awaitSearch(qs.execution, () => this.cursorNav.gatherContinue(opts.cursor, opts, { note: null, hits: [], source: 'none', alternatives: [] }));
                }
                if (!opts.cursor && !api) qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'provider-error', total: 1, remaining: 1 });
                return preBundle ?? { note: null, hits: [], source: 'none', alternatives: [] };
            }

            const bundle: LibraryBundle = { note: null, hits: [], source: 'none', alternatives: [] };

            // [STREAMLINE-2.2] Resolve input
            const tStResolveInput = qs.trace?.mark(); // [PHASE 0 / G0] тайминг стадии
            const { note, tokens, concepts, scoreTokens, noteTags, noteAliases, noteSearchTerms, wBook, maxHits, resolvePdf } =
                await awaitSearch(qs.execution, () => this.intake.resolveGatherInput(input, opts, qs));
            bundle.note = note;
            qs.trace?.measure('resolveInput', tStResolveInput); // [PHASE 0 / G0]
            // [Ф4 / III.5.1 — S0] Домен запроса на разборе (QueryPlan-домен):
            // вычисляем ОДИН раз — fallback/E6/BM25-буст читают _queryDomains,
            // дублирующих вызовов detectDomainsFromConcepts больше нет.
            qs.domains = this.intake.detectDomainsFromConcepts(concepts);
            if (qs.domains.length > 0) {
                DebugLogger.lib?.debug?.('[Ф4] S0: домен запроса определён', { domains: qs.domains });
            }
            // [Ф6 / III.7.4] Kind-intent на разборе (detectKindIntent — IntentResolver):
            // «статья о мастоцитомах» → article-pool первым; «мастоцитома у собак» → null.
            if (typeof input === 'string') {
                qs.preferKind = detectKindIntent(input);
                if (qs.preferKind) {
                    DebugLogger.lib?.info?.('[Ф6] S0: kind-intent определён', {
                        preferKind: qs.preferKind, input: input.slice(0, 60),
                    });
                }
            }
            // [Э0.2 / кросс-чек §8.3] Контент-оси запроса — в режим-вектор
            // (presence-флаги до multi-pass: объясняют выбор пути).
            qs.trace?.setAxes({
                domains: qs.domains.length > 0,
                anatomy: concepts.some(c => c.class === 'anatomy'),
                lowConfidenceAnchor: isLowConfidenceMainAnchor(concepts),
                preferKind: qs.preferKind != null,
            });
            // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Роли — в трейс (K10: продакшн
            // живёт в qs.roleTelemetry для RS волны 6 / miss-report волны 5;
            // трейс — JSON-снимок для golden/дебага, только при collectTrace).
            qs.trace?.setRoles(qs.roleTelemetry ?? undefined);

            this.prepareSearchPlan(concepts, qs);
            if (opts.bookSearch) {
                qs.trace?.pass('bookScopedSearch');
                if (!opts.forceBook) {
                    qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete,
                        { reason: 'book-missing-outline', total: 1, remaining: 1 });
                    return bundle;
                }
                // Explicit source searches are local and source-scoped. Headings
                // are navigation candidates; translated pages provide evidence.
                const scope = await resolveBookTranslationScope(this, opts.forceBook, qs.execution);
                DebugLogger.lib?.info?.('book search scope resolved', { outlinePath: opts.forceBook, status: scope.status });
                if ('pdfPath' in scope) {
                    try {
                        qs.shelfCandidates = await collectBookHeadings(this, opts.forceBook, concepts, qs, scope.pdfPath);
                    } catch (error) {
                        qs.execution?.check();
                        qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete,
                            { reason: 'book-unavailable', total: 1, remaining: 1 });
                    }
                }
                if (scope.status !== 'ready') {
                    const reason = scope.status === 'missing-outline' ? 'book-missing-outline'
                        : scope.status === 'missing-pdf' ? 'book-missing-pdf'
                        : scope.status === 'ambiguous-pdf' ? 'book-ambiguous-pdf'
                        : scope.status === 'no-translation' ? 'book-no-translation' : 'book-unavailable';
                    qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason, total: 1, remaining: 1 });
                    return bundle;
                }
                const result = await awaitSearch(qs.execution, () => this.extendedPass.runBodyFallback(
                    concepts, { ...opts, forceLibraryMode: false, forceBodySearch: true,
                        bookTranslationPaths: scope.paths, bookPdfPath: scope.pdfPath },
                    bundle, scoreTokens, 'book-search', qs,
                ));
                return result ?? bundle;
            }
            // [Ф7 / III.8.1 — S0] Сигналы якорной заметки (A2: теги; A3: [[Book.pdf]]
            // outlinks). Активная заметка чаще всего нерелевантна запросу — бусты
            // мягкие, с потолком anchorBoostCap и трейсом источника (R1-митигация).
            if (qs.se.anchorSignals === true && opts.anchorFile instanceof TFile) {
                try {
                    const tags = this.readTagsByPath(opts.anchorFile.path) ?? [];
                    const outlinks: string[] = [];
                    const cache = this.app.metadataCache.getFileCache(opts.anchorFile);
                    for (const l of cache?.links ?? []) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        if (l.link && /\.pdf$/i.test(l.link)) outlinks.push(l.link);
                    }
                    qs.anchorInfo = { tags, outlinks };
                    DebugLogger.lib?.info?.('[Ф7] S0: якорные сигналы собраны', {
                        anchorFile: opts.anchorFile.path,
                        tags: tags.slice(0, 6), pdfOutlinks: outlinks.slice(0, 6),
                    });
                } catch (e) {
                    qs.execution?.check();
                    DebugLogger.lib?.debug?.('[Ф7] anchor-сбор failed (non-fatal)', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }

            // Force Deep shares the full query plan and bypasses only the outline pass.
            if (opts.forceBodySearch === true) {
                qs.trace?.pass('forceBodySearch');
                const started = qs.trace?.mark();
                const result = await awaitSearch(qs.execution, () => this.extendedPass.runBodyFallback(
                    concepts, { ...opts, forceLibraryMode: false }, bundle,
                    scoreTokens, 'forceBodySearch', qs,
                ));
                qs.trace?.measure('forceBodyFallback', started);
                return result ?? bundle;
            }

            // An unavailable outline provider is a degraded mode, not a reason
            // to discard independently available translated text and notes.
            if (!api) {
                qs.trace?.pass('libraryProviderUnavailable');
                qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'provider-error', total: 1, remaining: 1 });
                const result = await awaitSearch(qs.execution, () => this.extendedPass.runBodyFallback(
                    concepts, opts, bundle, scoreTokens, 'library-provider-unavailable', qs,
                ));
                return result ?? bundle;
            }

            // [ВОЛНА 18-d / COMPARISON-ROUNDS] Сравнение — особое состояние +
            // обособленный пайплайн: ДВА почти параллельных раунда (один на
            // участника, каждый со своим скоупом концептов/скор-токенов — без
            // перекрёстных coverage-штрафов) вместо одного смешанного раунда.
            // Guards: только comparison; флаг relationComparisonRounds;
            // НЕ rescue-раунд (дешевле одиночным); БЕЗ курсора (курсорная
            // семантика не трогается). null/сбой пайплайна → прежний
            // одиночный раунд + консолидация B волны 18 (полный канал
            // отката; прочие запросы не задеты вовсе — см. спеку 18-d §1.5).
            if (qs.queryRelation?.kind === 'comparison'
                && qs.se.relationComparisonRounds === true
                && opts.rescueRound !== true
                && !opts.cursor) {
                try {
                    const cmpBundle = await awaitSearch(qs.execution, () => this.comparisonSearch.gatherComparisonRounds(
                        input, opts, qs, {
                            api: api!, note, tokens, concepts, scoreTokens, noteTags,
                            noteAliases, noteSearchTerms, wBook, maxHits, resolvePdf,
                        },
                    ));
                    // [S2-D / KM-18] Контракт null расширен: null теперь и
                    // «оба раунда пусты» (не только guard-сбой) — вызывающий
                    // проваливается в стандартный путь ниже: каскад по ПОЛНОМУ
                    // запросу → при пустоте та же zero-results-цепочка
                    // (extended → domain → body), что у одиночного запроса
                    // (паритет последнего шанса, инвариант 11 Спринта 2).
                    if (cmpBundle) return cmpBundle;
                } catch (e) {
                    qs.execution?.check();
                    DebugLogger.lib?.warn?.('[Relation] cmp: rounds pipeline failed — fallback to single-round path', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }

            // [STREAMLINE-2.3] Execute search — multi-pass с fallback hierarchy.
            const tStMultiPass = qs.trace?.mark(); // [PHASE 0 / G0]
            const { results, shouldReturn: searchEmpty, searchFailed, searchTimedOut, searchPartialFailure } = await awaitSearch(qs.execution, () => this.cascade.executeMultiPassSearch(
                api!, note, tokens, noteAliases, noteSearchTerms, opts, concepts, input, qs
            ));
            qs.trace?.measure('multiPassSearch', tStMultiPass); // [PHASE 0 / G0]
            qs.trace?.funnel({ pluginResults: Array.isArray(results) ? results.length : 0 }); // [PHASE 0 / G0] воронка
            if (searchTimedOut) {
                qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'provider-timeout', total: 1, remaining: 1 });
                qs.trace?.pass('libraryProviderTimeout');
                // Do not wait for more outline-provider calls after the first
                // pass times out. Local body/notes may still serve the query.
                if (searchFailed) {
                    if (opts.forceLibraryMode) return bundle;
                    const result = await awaitSearch(qs.execution, () => this.extendedPass.runBodyFallback(
                        concepts, opts, bundle, scoreTokens, 'library-provider-timeout', qs,
                    ));
                    return result ?? bundle;
                }
            }
            if ((searchFailed && !searchTimedOut) || searchPartialFailure) {
                qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'provider-error', total: 1, remaining: 1 });
            }
            // [KM-10 / P0-d / Спринт 1 §3.1] Сбой плагина (searchFailed) — НЕ
            // терминал: концепты построены, кеш тела доступен. Первая ошибка в
            // сессии → продолжаем в фолбэк-цепочку через zero-results блок ниже
            // (topics → explosion → domain → body; единственный честный терминал
            // — obsidian-фолбэк в конце цепочки). Вторая ошибка (шторм-гейт
            // qs.searchFailedOnce) — без повторных попыток заголовков, сразу
            // body-путь (не зацикливаем повторные броски).
            if (searchFailed === true) {
                qs.trace?.pass('cascadeSearchFailed');
                DebugLogger.lib?.warn?.('[KM-10] cascade: ошибка плагина — фолбэк вместо пустого бандла', {
                    conceptsCount: concepts.length,
                    stormGate: qs.searchFailedOnce === true,
                });
                if (qs.searchFailedOnce === true) {
                    const stormBundle = await awaitSearch(qs.execution, () => this.extendedPass.runBodyFallback(
                        concepts, { ...opts, forceLibraryMode: false }, bundle, scoreTokens,
                        'cascade-search-failed-storm', qs,
                    ));
                    return stormBundle ?? bundle;
                }
                qs.searchFailedOnce = true;
                // results = [] → продолжение в zero-results блоке ниже
                // (runQueryFallbackChain с reason 'cascade-search-failed').
            }
            if (searchEmpty && searchFailed !== true) return bundle;

            // [Ф3 / III.4.2] Кандидаты расширенного пасса с шага [3] (если
            // плагин дал 0 результатов, а heading-скан по parents — нашёл).
            let earlyCandidates: Candidate[] | null = null;

            // Body fallback if 0 results
            if (!Array.isArray(results) || results.length === 0) {
                // [Ф3 / III.4.2 — шаг (а) триггеров] Симметрия срабатывания:
                // ДО Ф3 при 0 результатов explosion НЕ пытался вовсе (асимметрия
                // базовой линии — только «результаты>0, кандидаты=0» запускал его
                // в filterAndFallback). Теперь query-level цепочка: расширенный
                // пасс → (пусто) → domain → body. Флаг OFF → цепочка деградирует
                // до прежнего поведения (сразу tryDomainThenBodyFallback).
                // [KM-10 / P0-d] При сбое плагина — та же цепочка, честный
                // reason (трейс/диагностика различает «пусто» и «сбой»).
                if (concepts.length >= 1) {
                    const zeroReason = searchFailed === true
                        ? 'cascade-search-failed' : 'gather-step3-zero-results';
                    const chain = await awaitSearch(qs.execution, () => this.extendedPass.runQueryFallbackChain(concepts, opts, bundle, scoreTokens, zeroReason, qs));
                    if (chain.extendedCandidates.length > 0) {
                        // Расширенный пасс дал кандидатов → конвейер продолжается
                        // с ними (collect по пустым results пропускается ниже).
                        earlyCandidates = chain.extendedCandidates;
                        bundle.searchPath = 'chapter-explosion';
                        DebugLogger.lib?.info?.('[Ф3] шаг [3]: расширенный пасс дал кандидатов', {
                            count: chain.extendedCandidates.length,
                        });
                    } else if (chain.bodyBundle) {
                        return chain.bodyBundle;
                    } else {
                        return bundle;
                    }
                } else {
                    return bundle;
                }
            }

            // [Ф3] Кандидаты расширенного пасса с шага [3] — минуя collect
            // (результатов плагина нет); базовый collect — только когда есть results.
            let candidates: Candidate[];
            if (earlyCandidates) {
                candidates = earlyCandidates;
                qs.trace?.funnel({ candidates: candidates.length }); // [PHASE 0 / G0] воронка
            } else {
                // [STREAMLINE-2.4] Collect candidates (with heading chains + coverage)
                // [FORCE-LIBRARY] Передаём forceLibraryMode для ослабленных penalties.
                const tStCollect = qs.trace?.mark(); // [PHASE 0 / G0]
                candidates = await awaitSearch(qs.execution, () => this.collector.collectCandidates(results, scoreTokens, noteTags, concepts, wBook, opts.forceLibraryMode === true, qs));
                qs.trace?.measure('collectCandidates', tStCollect); // [PHASE 0 / G0]
                qs.trace?.funnel({ candidates: candidates.length }); // [PHASE 0 / G0] воронка
            }

            // [H2 FIX] Заменено console.log на DebugLogger.lib?.debug?.
            DebugLogger.lib?.debug?.('[V6] collectCandidates done', {
                resultsCount: results.length,
                candidatesCount: candidates.length,
                topCandidates: candidates.slice(0, 8).map(c => ({
                    heading: c.heading.slice(0, 50),
                    book: c.noteName.slice(0, 30),
                    score: c.score,
                    matchKind: c.matchKind,
                })),
            });

            // [STREAMLINE-2.5] Filter body-matches + body fallback
            const tStFilter = qs.trace?.mark(); // [PHASE 0 / G0]
            const { candidates: filteredCandidates, fallbackBundle } = await awaitSearch(qs.execution, () => this.collector.filterAndFallbackCandidates(
                candidates, concepts, opts, bundle, scoreTokens, qs
            ));
            qs.trace?.measure('filterAndFallback', tStFilter); // [PHASE 0 / G0]
            if (fallbackBundle) return fallbackBundle;
            candidates = filteredCandidates;
            // [PHASE 0 / G0] Воронка после фильтров + декомпозиция скоров кандидатов
            // (включая explosion-кандидатов — они инъекцируются внутри filterAndFallback).
            qs.trace?.funnel({ afterFilters: candidates.length });
            qs.trace?.harvestCandidates(candidates);
            if (candidates.length === 0) {
                DebugLogger.lib.info('no candidates after phase 1 + fallback');
                return bundle;
            }

            // [ВОЛНА 19 / ARTICLE-ROUTINE] Статья-запрос — особое состояние +
            // обособленная рутина: маркеры вида («статья») уже дропнуты
            // Intake'ом (концепты/поиск чисты), здесь — отбор ТОЛЬКО
            // article-кандидатов на границе S5/S6 (книги → альтернативы).
            // Второго поиска НЕТ (отличие от сравнения 18-d): S2 прошёл теми
            // же очищенными концептами, меняется только отбор. Guards: только
            // articleIntent; флаг articleRoutine; НЕ rescue-раунд; БЕЗ курсора
            // и forceBook (явные навигации не трогаем). null/статей нет/не
            // резолвятся/сбой → прежний отбор из полного списка (полный канал
            // отката; прочие запросы не задеты вовсе — см. спеку волны 19 §4).
            if (qs.articleIntent === true
                && qs.se.articleRoutine === true
                && opts.rescueRound !== true
                && !opts.cursor
                && !opts.forceBook) {
                try {
                    const articleBundle = await awaitSearch(qs.execution, () => this.articleSearch.gatherArticleShelf(
                        input, opts, qs, candidates, {
                            api: api!, note, tokens, scoreTokens, noteTags,
                            concepts, wBook, maxHits, resolvePdf,
                        },
                    ));
                    if (articleBundle) return articleBundle;
                } catch (e) {
                    qs.execution?.check();
                    DebugLogger.lib?.warn?.('[Article] routine failed — fallback to status quo', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }

            // Deep mode branch
            if (opts.deepMode) {
                const tStDeep = qs.trace?.mark(); // [PHASE 0 / G0]
                try {
                    return await awaitSearch(qs.execution, () => this.deep.gatherDeep(input, opts, candidates, scoreTokens, noteTags, bundle, concepts, qs));
                } finally {
                    qs.trace?.measure('gatherDeep', tStDeep); // [PHASE 0 / G0]
                }
            }

            // [STREAMLINE-2.6] Group by book + select
            const tStGroup = qs.trace?.mark(); // [PHASE 0 / G0]
            const { selected, unselected } = this.shelfAssembly.groupAndSelectByBook(candidates, opts, maxHits, qs);
            qs.trace?.measure('groupAndSelect', tStGroup); // [PHASE 0 / G0]
            qs.trace?.funnel({ selected: selected.length, unselected: unselected.length }); // [PHASE 0 / G0]

            // [DEBUG] Log shelf before PDF resolution
            DebugLogger.lib?.info?.('gather: shelf before PDF resolution', {
                totalCandidates: candidates.length,
                selectedCount: selected.length,
                unselectedCount: unselected.length,
                selectedTop: selected.slice(0, 8).map(c => ({
                    heading: c.heading.slice(0, 50),
                    book: c.noteName.slice(0, 30),
                    score: c.score,
                    matchKind: c.matchKind,
                })),
                unselectedTop: unselected.slice(0, 5).map(c => ({
                    heading: c.heading.slice(0, 50),
                    book: c.noteName.slice(0, 30),
                    score: c.score,
                })),
            });

            // [STREAMLINE-2.7] Resolve PDF + build hits + alternatives
            const tStResolvePdf = qs.trace?.mark(); // [PHASE 0 / G0]
            await awaitSearch(qs.execution, () => this.shelfAssembly.resolvePdfAndAlternatives(selected, unselected, resolvePdf, scoreTokens, bundle, concepts, qs));
            qs.trace?.measure('resolvePdfAndAlternatives', tStResolvePdf); // [PHASE 0 / G0]
            // A supported title is only a candidate until real source text has
            // been resolved. If extraction yielded no direct hit, continue the
            // remaining cascade on an isolated bundle instead of stopping at a
            // heading that could not actually be delivered.
            const needsRecovery = bundle.hits.length === 0 || bundle.hits.every(h =>
                h.retrievalQuality && h.retrievalQuality.status !== 'direct');
            if (needsRecovery && !opts.forceLibraryMode && concepts.length > 0) {
                const chain = await awaitSearch(qs.execution, () => this.extendedPass.runQueryFallbackChain(
                    concepts, opts, freshSearchBundle(bundle), scoreTokens, 'ordinary-extraction-unresolved', qs,
                    { baselineExplosion: true },
                ));
                let bodyBundle = chain.bodyBundle;
                let recovered: LibraryBundle | null = null;
                if (chain.extendedCandidates.length) {
                    recovered = freshSearchBundle(bundle);
                    const selection = this.shelfAssembly.groupAndSelectByBook(chain.extendedCandidates, opts, maxHits, qs);
                    await awaitSearch(qs.execution, () => this.shelfAssembly.resolvePdfAndAlternatives(
                        selection.selected, selection.unselected, resolvePdf, scoreTokens, recovered!, concepts, qs,
                    ));
                    if (recovered.hits.length) {
                        recovered.source = 'library';
                        recovered.searchPath = 'chapter-explosion';
                        if (recovered.hits.some(h => h.retrievalQuality?.status === 'direct')) return recovered;
                    }
                    bodyBundle = await awaitSearch(qs.execution, () => this.extendedPass.runBodyFallback(
                        concepts, opts, freshSearchBundle(bundle), scoreTokens, 'ordinary-expanded-extraction-unresolved', qs,
                    ));
                }
                if (bodyBundle?.hits.length) {
                    if (!bundle.hits.length) return bodyBundle;
                    qs.supplementalBundle = bodyBundle;
                } else if (recovered?.hits.length && !bundle.hits.length) {
                    return recovered;
                }
            }
            // [PHASE 0 / G0] финальные счётчики воронки
            qs.trace?.funnel({
                hits: bundle.hits.length,
                shelf: bundle.cursor?.shelf?.length ?? 0,
            });

            if (bundle.hits.length > 0) {
                bundle.source = 'library';
                if (!bundle.searchPath) bundle.searchPath = 'library';
            }

            // [PHASE-2-CHAPTER-MAP] Build chapter map in background (non-blocking).
            // Uses buildChapterMapInBackground (unified method) — populates both
            // cursor.chapterMap AND chapter text cache in one pass.
            if (bundle.cursor && bundle.source === 'library') {
                void this.buildChapterMapInBackground(bundle.cursor, qs.execution?.signal);
            }

            DebugLogger.lib.info('gather() complete', {
                source: bundle.source, searchPath: bundle.searchPath,
                hitsCount: bundle.hits.length, alternativesCount: bundle.alternatives!.length,
                totalChars: bundle.hits.reduce((n, h) => n + h.text.length, 0),
                durationMs: Date.now() - t0,
                // [DEBUG] Final hits summary
                hits: bundle.hits.map(h => ({
                    heading: String(h.heading ?? '').slice(0, 50),
                    book: String(h.noteName ?? '').slice(0, 30),
                    source: h.source,
                    pdfPage: h.pdfPage,
                    textLength: String(h.text ?? '').length,
                })),
                alternatives: (bundle.alternatives ?? []).slice(0, 5).map(a => ({
                    heading: String(a.heading ?? '').slice(0, 50),
                    book: String(a.noteName ?? '').slice(0, 30),
                })),
            });
            return bundle;
        } finally {
            endGroup();
        }
    }

    // ── резолв темы → заметка ─────────────────────────────────────────────────

    public async resolveNote(query: string): Promise<TFile | null> {
        const mr = (this.plugin as any).mentionsRetriever;
        if (mr?.resolveNote) {
            try {
                const f = await mr.resolveNote(query);
                if (f instanceof TFile) return f;
            } catch (e) { DebugLogger.lib?.debug?.('non-fatal error suppressed', { error: e instanceof Error ? e.message : String(e) }); }
        }

        const ql = (query || '').trim().toLowerCase();
        if (!ql) return null;

        const files = this.app.vault.getMarkdownFiles();

        const exact = files.find(f => f.basename.toLowerCase() === ql);
        if (exact) return exact;

        // [AUDIT P3-5] Используем wbContains из TextUtils вместо локальной копии.
        // Локальная wbContainsLocal была дубликатом, расходилась с canonical
        // реализацией (хотя в данном случае логика идентична — лучше один источник).
        let bestMatch: TFile | null = null;
        let bestLen = 0;
        for (const f of files) {
            const bn = f.basename.toLowerCase();
            if (bn.length < ql.length) continue;
            if (!wbContains(bn, ql)) continue;
            if (bestLen === 0 || bn.length < bestLen) {
                bestMatch = f;
                bestLen = bn.length;
            }
        }
        return bestMatch;
    }

    // [AUDIT P2-4] Удалён собственный tokenize() с рассинхронизированными
    // STOP_EXACT/STOP_PREFIXES. Используем canonical tokenize из TextUtils.ts,
    // который уже импортирован как textUtilsTokenize.
    // Был regression: локальный STOP_PREFIXES содержал 'хранилищ' (жадный, матчит
    // «хранилищное»), хотя TextUtils.TU-4 fix заменил на 'хранилище'/'хранилища'.
    // Также отсутствовали 'её', 'наш', 'ваш', которые есть в canonical RU_STOP_WORDS.
    //
    // textUtilsTokenize фильтрует stop words, но НЕ verbs — поэтому добавляем
    // isVerbWord фильтр отдельно (в оригинале verbs были в STOP_PREFIXES).
    public async extractPdfLink(
        filePath: string, heading: string, headingRaw: string, cache: Map<string, string>
    ): Promise<{ linktext: string; page: number; raw: string } | null> {
        return extractPdfLinkHelper(this.app, filePath, heading, headingRaw, cache);
    }

    public async detectLibraryFileKind(
        filePath: string, link: { linktext: string; page: number },
        availPagesCount: number, cache: Map<string, string>,
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<'book' | 'article'> {
        qs.execution?.check();
        // [Ф2 / kindAwareCollection] Флаг ON → kind-кэш (каскад V2, Док. 5,
        // I.5.2): двойной детект исчезает, эвристика не зависит от полноты
        // перевода. Флаг OFF → базовый вызов дословно (обратимость G2).
        if (qs.se.kindAwareCollection === true) {
            const r = await awaitSearch(qs.execution, () => this.resolveFileKindCached(filePath, link, availPagesCount));
            return r.kind;
        }
        return detectLibraryFileKindHelper(this.app, filePath, link, availPagesCount, cache);
    }

    public async resolvePdfPage(sourcePath: string, linktext: string, page: number): Promise<string | null> {
        return resolvePdfPageHelper(
            this.app, this.plugin, this.pdfHelper, this.pdfResolutionState,
            sourcePath, linktext, page,
        );
    }

    /** [Э3.3] Делегат → LibraryInChapterSearch.gatherWithinCursorMultiPage (перенос, карта §5.1); тип возврата выводится. */
    public async gatherWithinCursorMultiPage(cursor: LibraryCursor, query: string, opts: LibraryDeepOptions = {},) {
        return this.inChapter.gatherWithinCursorMultiPage(cursor, query, opts);
    }

    /** [Э3.3] Делегат → LibraryInChapterSearch.loadSinglePage (перенос, карта §5.1); тип возврата выводится. */
    public async loadSinglePage(cursor: LibraryCursor, page: number) {
        return this.inChapter.loadSinglePage(cursor, page);
    }

    /** [Э3.3] Делегат → LibraryChapterMapIndex.buildChapterMapInBackground (перенос, карта §5.1); тип возврата выводится. */
    public async buildChapterMapInBackground(cursor: LibraryCursor, signal?: AbortSignal) {
        return this.chapterMap.buildChapterMapInBackground(cursor, signal);
    }

    /** [Э3.3] Делегат → LibraryChapterMapIndex.listOutlineFiles (перенос, карта §5.1); тип возврата выводится. */
    public async listOutlineFiles() {
        return this.chapterMap.listOutlineFiles();
    }

    /**
     * [Э3.3] Делегат → LibraryCursorNavigator.gatherSwitchToShelfIndex (перенос, карта §5.1); тип возврата выводится.
     * [ВОЛНА 11 / SHELF-CTX-BODY] Единая точка входа всех UI-путей клика по
     * полке (ЛКМ-свитч, ПКМ «с вопросом»/«с промптом», RSVP-проекция, auto-
     * switch по имени книги). Body-качественная запись в НЕ-body курсоре
     * (deep-полка + доменный раунд 2 расширенного пасса) маршрутизируется к
     * прямому загрузчику ГЛАВЫ gatherBodyChapterSwitch: прежний путь
     * (gatherSwitchBook) выводит PDF/границы заново из outline-заметки, а
     * page body-записи = страница МЭТЧА (середина главы) — chapterPageRange
     * приоритеты 0–3 (page ===) не матчатся → wrong chapter/outline-фолбэк.
     * Гейт по ДАННЫМ записи (transFilePath + pageFrom), не по меткам: раунд 1
     * (заголовочные записи) и обычная outline-полка идут прежним путём
     * дословно; body-полка (isBodyShelf) не тронута.
     */
    public async gatherSwitchToShelfIndex(cursor: LibraryCursor, targetIndex: number, opts: LibraryDeepOptions = {},) {
        const target = cursor?.shelf?.[targetIndex];
        const result = cursor?.isBodyShelf !== true && this.isBodyChapterSwitchTarget(target)
            ? await this.bodyContour.gatherBodyChapterSwitch(cursor, targetIndex, opts)
            : await this.cursorNav.gatherSwitchToShelfIndex(cursor, targetIndex, opts);
        for (const hit of result.hits) if (target && hit.filePath === target.outlinePath && hit.heading === target.heading)
            hit.headingRaw = target.headingRaw;
        if (cursor.comparisonParticipants && target?.comparisonParticipants?.length) {
            result.comparisonParticipants = cursor.comparisonParticipants;
            for (const hit of result.hits) hit.comparisonParticipants = target.comparisonParticipants;
        }
        if (result.cursor) {
            result.cursor.searchRequirements = cursor.searchRequirements;
            result.cursor.originalQuery = cursor.originalQuery;
        }
        // A user-selected outline note can contain useful but incomplete
        // evidence even when the earlier shelf entry was rated direct.
        return validateSearchBundle(result, [], {}, { allowPartialHit:
            target?.retrievalQuality?.status === 'partial' || result.hits.some(h => h.outlineNoteFallback === true),
            allowWeakHitFor: target?.isWeakAlternative ? { path: target.outlinePath, heading: target.heading, headingRaw: target.headingRaw } : undefined });
    }

    /**
     * [ВОЛНА 11 / SHELF-CTX-BODY] Гейт маршрутизации body-качественной записи:
     * непустой transFilePath (файл, который body-движок реально читал —
     * источник matchExcerpt) + определённый pageFrom (глава из outline-резолва
     * body-канала). Данные, а не метки: покрывает раунд 2 (domain) и любые
     * будущие body-каналы; записи раунда 1 / outline-каналов (без transFilePath)
     * и старые курсоры из сессий идут прежним outline-путём (A-1/A-2/A-8).
     */
    private isBodyChapterSwitchTarget(entry: ShelfEntry | undefined): boolean {
        return !!entry
            && typeof entry.transFilePath === 'string'
            && entry.transFilePath.length > 0
            && entry.pageFrom !== undefined;
    }

    /** [Э3.3] Делегат → LibraryBodyContour.gatherBodySwitchToIndex (перенос, карта §5.1); тип возврата выводится. */
    public async gatherBodySwitchToIndex(cursor: LibraryCursor, targetIndex: number, opts: LibraryDeepOptions = {}, qs: QueryState = this.newQueryState(),) {
        qs.execution?.check();
        const result = await this.bodyContour.gatherBodySwitchToIndex(cursor, targetIndex, opts, qs);
        const target = cursor.shelf[targetIndex];
        for (const hit of result.hits) if (target && hit.filePath === target.outlinePath && hit.heading === target.heading)
            hit.headingRaw = target.headingRaw;
        if (cursor.comparisonParticipants && target?.comparisonParticipants?.length) {
            result.comparisonParticipants = cursor.comparisonParticipants;
            for (const hit of result.hits) hit.comparisonParticipants = target.comparisonParticipants;
        }
        if (result.cursor) {
            result.cursor.searchRequirements = cursor.searchRequirements;
            result.cursor.originalQuery = cursor.originalQuery;
        }
        return validateSearchBundle(result, [], {}, { allowPartialHit:
            target?.retrievalQuality?.status === 'partial' || result.hits.some(h => h.outlineNoteFallback === true),
            allowWeakHitFor: target?.isWeakAlternative ? { path: target.outlinePath, heading: target.heading, headingRaw: target.headingRaw } : undefined });
    }

    /** [Э3.3] Делегат → LibraryChapterSummary.gatherMultipleShelfChapters (перенос, карта §5.1); тип возврата выводится. */
    public async gatherMultipleShelfChapters(cursor: LibraryCursor, indices: number[], opts: { pageMaxChars?: number; maxTotalChars?: number } = {},) {
        return this.summary.gatherMultipleShelfChapters(cursor, indices, opts);
    }

    /** [Э3.3] Делегат → LibraryChapterSummary.gatherChapterSummary (перенос, карта §5.1); тип возврата выводится. */
    public async gatherChapterSummary(cursor: LibraryCursor, opts: { pageMaxChars?: number; maxPagesThreshold?: number; maxChapterChars?: number } = {},) {
        return this.summary.gatherChapterSummary(cursor, opts);
    }

    /** [Э3.3] Делегат → LibraryChapterSummary.asGroundingText (перенос, карта §5.1); тип возврата выводится. */
    public asGroundingText(bundle: LibraryBundle, maxChars = this.DEFAULT_MAX_CHARS) {
        return this.summary.asGroundingText(bundle, maxChars);
    }

    public readTags(file: TFile): string[] {
        return readTagsHelper(this.app, file);
    }

    public readTagsByPath(path: string): string[] {
        return readTagsByPathHelper(this.app, path);
    }

    public readAliases(note: TFile): string[] {
        return readAliasesHelper(this.app, note);
    }

    public computeBookPrior(bookTags: string[], noteTags: string[]): number {
        return computeBookPrior(bookTags, noteTags);
    }

    public computeMatchedTerms(
        tokens: string[],
        heading: string,
        headingChain: string[] = [],
    ): string[] {
        return computeMatchedTerms(tokens, heading, headingChain);
    }

    public markTopMatches(shelf: ShelfEntry[], topN: number = 5): void {
        markTopMatches(shelf, topN);
    }

    public noteName(path: string): string {
        return noteName(path);
    }

    public computeArticleChunk(
        availArr: number[],
        link: { linktext: string; page: number; raw: string },
    ): { from: number; to: number; chapterPages: number[]; articleChunkIndex: number } {
        return computeArticleChunkHelper(availArr, link, this.ARTICLE_CHUNK_SIZE);
    }

    public clip(s: string, max: number): string {
        return clip(s, max);
    }

    /**
     * [Ф8 / III.9.2 / Э1.3 / D-3 — 2026-09-19] Линейный до-поиск без алиасов/
     * стемминга (исторический предшественник этого метода) УДАЛЁН — окно
     * отката Ф8 (V.4 шаг 3) закрыто, живых вызовов не осталось. Этот метод —
     * единственный курсорный до-поиск; основной путь — BM25 (Изм. E).
     *
     * [PR-23 / Q10] Search within cursor.availablePages for query terms using
     * concepts (aliases + stemming + bilingual expansion).
     *
     * [Ф1 / гигиена — расшифровка PR-меток, Док. 5, III.2.5]
     *   PR-19 — выбор страницы выдачи в deepExtractPage: «первая страница
     *           главы + top-1 additional-терм» (subject in heading).
     *   PR-21 — вторичный поиск слова в главе (Q6, enableSecondaryWordSearch):
     *           дозагрузка 1 страницы с additional-термом к первой.
     *   PR-23 — ЭТОТ метод: пользовательский до-поиск аспект-слова в открытой
     *           главе («терапия» внутри открытой главы про лимфому), Q10.
     *   PR-25 — связка subject-query → searchWithinChapter при
     *           subsubject-классификации термина.
     * Метки сохранены для совместимости с git-историей и Док. 1–4.
     *
     * Вместо plain includes() (единственный приём удалённого линейного
     * предшественника) он использует buildConcepts для извлечения терминов с
     * алиасами (ru↔en), stemming (через wbContainsStem), и bilingual
     * expansion (через expandBilingualTokens).
     *
     * Алгоритм:
     *   1. Build concepts from query (через buildConcepts — async, может
     *      вызывать LLM fallback для неизвестных терминов).
     *   2. Собираем terms из всех concepts (flatMap по .terms, dedup, filter ≥3).
     *   3. Expand bilingual tokens (ru→en aliases и наоборот).
     *   4. Загружаем все страницы cursor.availablePages (cached or fresh).
     *   5. Для каждой страницы считаем score = количество matches через wbContainsStem.
     *   6. Дополнительный bonus: heading-area match (первые 500 символов) ×2.
     *   7. Возвращаем { found: true, page, pageText } для страницы с наибольшим score.
     *   8. Если ни одна страница не дала score > 0 → { found: false }.
     *
     * Используется для in-chapter-word-search (PR-23/PR-25) — когда
     * subjectWord классифицируется как subsubject (терапия, дозировка,
     * прогноз и т.д.) и пользователь хочет найти этот аспект в текущей главе.
     *
     * Если термин не найден — caller показывает Notice + предлагает полку (Q10).
     *
     * @param cursor  Текущий library cursor (использует availablePages, heading).
     * @param query   Текст запроса пользователя (например, "терапия").
     * @returns       { found: true, page, pageText } | { found: false }.
     */
    /** [Э3.3] Делегат → LibraryInChapterSearch.searchWithinChapter (перенос, карта §5.1); тип возврата выводится. */
    public async searchWithinChapter(cursor: LibraryCursor, query: string, callOpts?: { collectTrace?: boolean },) {
        return this.inChapter.searchWithinChapter(cursor, query, callOpts);
    }

    /** [Э3.3] Делегат → LibraryInChapterSearch.loadMultiplePages (перенос, карта §5.1); тип возврата выводится. */
    public async loadMultiplePages(cursor: LibraryCursor, pages: number[],) {
        return this.inChapter.loadMultiplePages(cursor, pages);
    }

    public makeCiteWithAlias(pdfPath: string, page: number): string {
        return makeCiteWithAlias(pdfPath, page);
    }

    public headingForExtraction(heading: string | undefined): string | undefined {
        return headingForExtraction(heading);
    }

    public resolvePdfFile(pdfPath: string, sourcePath: string): TFile | null {
        return resolvePdfFileHelper(this.app, pdfPath, sourcePath);
    }

    public resolvePdfFileCached(pdfPath: string, sourcePath: string): TFile | null {
        return resolvePdfFileCachedHelper(this.app, this.plugin, this.pdfResolutionState, pdfPath, sourcePath);
    }

    // ── Obsidian sub-step 2: Build hits + shelf + cursor ──────────────────
}

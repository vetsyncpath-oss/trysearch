// ============================================================================
//  LibraryQueryState.ts
//
//  [Э3.1 / R-6 — QueryState] Полное состояние запроса как ЛОКАЛЬНЫЙ объект.
//  [Э3.3 / 3.3.0] Типы выделены из LibraryRetriever.ts в собственный модуль:
//  13 модулей-делегатов импортируют QueryState отсюда, не из фасада
//  (тип-only импорт — цикл на runtime не возникает).
//
//  Развитие паттерна QueryEvidenceContext (HOTFIX-13) до полного состояния.
//
//  Проблема (аудит №4 R-4/R-5/R-6): состояние запроса жило в instance-полях
//  (_querySE, _queryDomains, _trace, …). Перекрывающиеся запросы (параллельный
//  gather(), отложенный расширенный пасс HOTFIX-11, continuation-входы)
//  затирали друг друга: SE-снапшот первого запроса подменялся вторым (R-4),
//  deferred-контекст терялся при finally-сбросе (R-5), трейс фоновой цепочки
//  мог метить чужой активный трейс (U-8/R-6).
//
//  Решение: каждый ВХОД конструирует свой QueryState и прошивает его по
//  конвейеру параметром. Читатели берут qs.se / qs.trace / qs.* вместо
//  instance-полей — поля удалены. Паритет дефолта: значения те же, что
//  читались из полей активного запроса; осознанные дельты — только
//  задокументированные багфиксы R-4/R-5 (CHANGES_E3 §Паритет).
// ============================================================================

import type { TraceCollector } from './SearchTrace';
import type { resolveSearchEngineSettings } from '../types/searchEngine';
import type { QueryOrderUnit } from './LibraryScoring';
import type { Concept } from '../concepts/ConceptBuilder';
// [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] K10: тип финализированной телеметрии (type-only).
import type { QueryRoleTelemetry } from '../concepts/RoleTelemetry';
// [ВОЛНА 18 / RELATIONS] Тип отношения запроса («X при Y» / «разница между
// X и Y») — type-only, цикла на runtime нет.
import type { QueryRelation } from '../concepts/QueryRelationDetector';
import type { Candidate, LibraryGatherOptions } from './LibraryRetrieverTypes';

import type { SearchExecution } from './SearchExecution';

export interface QueryState {
    /** Version-guarded page text shared by parent and rescue rounds of this query. */
    parentPageTextMemo?: { entries: Map<string, { text: string | undefined; bytes: number; current: () => boolean }>; bytes: number };
    /** Per-request linear page results. Shared with rescue, never shared across requests. */
    bodyLinearScanMemo?: Map<string, Map<string, import('./BodySearch').BodyMatch[]>>;
    /** Driver-page positions are outline-independent; chapter bounds are always re-resolved. */
    bodyDriverPagesMemo?: Map<string, Map<string, number[]>>;
    /** Supplemental linear search, continued after a verified foreground hit. */
    deferredBodySearch?: () => AsyncIterable<import('./LibraryRetrieverTypes').ShelfEntry[]>;
    /** Indexed candidates deferred after the first useful source; query-local. */
    deferredBodyIndexedPaths?: string[];
    bodyLinearDeferred?: boolean;
    /** Explicit source scope shared by retrieval, fallbacks and shelf assembly. */
    forceBook?: string;
    /** Preserve full selected-book results and concentration ordering. */
    bookSearch?: boolean;
    searchIncomplete?: import('./LibraryRetrieverTypes').LibraryBundle['searchIncomplete'];
    /** A matching title was scheduled for extraction before the broad fallback. */
    provisionalCandidateFirst?: { scoreTokens: string[] };
    maxDeliveredHits?: number;
    rescueAliases?: Record<string, string[]>;
    supplementalBundle?: import('./LibraryRetrieverTypes').LibraryBundle;
    /** Already ranked sources for cheap shelf refill; never added to answer text. */
    shelfCandidates?: import('./LibraryRetrieverTypes').Candidate[];
    /** Shared original/parent/deferred lifecycle; omitted by legacy direct callers. */
    execution?: SearchExecution;
    /** [Ф1 / V.6] Снапшот searchEngine на старте запроса. */
    se: ReturnType<typeof resolveSearchEngineSettings>;
    /** [PHASE 0 / G0] Активный трейс запроса (null — не собирается). */
    trace: TraceCollector | null;
    /** [Ф4 / III.5.1] Домен S0 (null — до разбора; ленивый резолв queryDomains). */
    domains: string[] | null;
    /** [Ф6 / III.7.4] kind-intent запроса (null = default book-first). */
    preferKind: 'book' | 'article' | null;
    /** [Ф7 / A2+A3] Сигналы якорной заметки (теги + [[Book.pdf]] outlinks). */
    anchorInfo: { tags: string[]; outlinks: string[] } | null;
    /** [SHELF-ADDITIONAL-ONLY] Непокрытые концептами токены (rescue-сигнал). */
    uncoveredTokens: string[];
    /** [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Телеметрия ролей запроса (K10: вычисляется
     * Intake ВСЕГДА — продакшн-путь без трейса; корм RS-триггера R2 и
     * miss-report волны 5; null — сбой телеметрии, разбор не рвётся). */
    roleTelemetry?: QueryRoleTelemetry | null;
    /** [ВОЛНА 18 / RELATIONS] Отношение запроса (конъюнкция «X при Y» /
     * сравнение «разница между X и Y»). Optional + null — не детектировано
     * или флаг relationMode OFF; сбой детектора не рвёт разбор (прецедент
     * roleTelemetry). Заполняется LibraryQueryIntake.resolveGatherInput
     * ПОСЛЕ buildConcepts + anchor-merge; читатели — CandidateCollector
     * (тиры) и DeepSearch (консолидация сравнения). */
    queryRelation?: QueryRelation | null;
    /** [ВОЛНА 19 / ARTICLE-ROUTINE] Особое состояние: запрос явно просит
     * статью («статья про X», paper, publication — строгий паттерн БЕЗ
     * «обзор»). Optional + undefined/false — не статья-запрос, флаг
     * articleRoutine OFF или дроп маркеров опустошил концепты (дегенерат);
     * сбой детектора не рвёт разбор (прецедент roleTelemetry/queryRelation).
     * Заполняется LibraryQueryIntake ПОСЛЕ buildConcepts (после дропа
     * маркерных концептов); читатели — LibraryRetriever (guard-ветка
     * рутины на границе S5/S6) и LibraryArticleSearch. */
    articleIntent?: boolean;
    /** [ВОЛНА 20 / ZERO-HIT CASCADE] Концепты запроса (финальный массив,
     * после article-дропа) — сташиваются Intake-ом в resolveGatherInput
     * (обе ветки: forceBodySearch-путь и обычный конвейер читают один и
     * тот же метод). Терминальный obsidian-слой gather() берёт их отсюда
     * БЕЗ повторного резолва; null/undefined — resolveGatherInput не
     * дошёл до концептов (терминал корректно молчит). */
    resolvedConcepts?: Concept[] | null;
    /** [ВОЛНА 20 / ZERO-HIT CASCADE — F5-диагностика] Снимок последнего
     * кеш-поиска: сколько алиасов запроса присутствуют в словарном
     * termPages-индексе (k/N). Переносится BodyContour-ом при 0 hits кеша
     * (источник — BodySearchCache.lastAliasDiag); терминал использует для
     * тега причины zero-hit записи miss-report: indexed===0 →
     * 'layer0-blindzone' (терм невидим индексу), иначе 'not-in-corpus'. */
    bodyCacheAliasDiag?: { indexed: number; total: number } | null;
    /** [HOTFIX-12] Слова запроса в исходном порядке. */
    wordSequence: string[];
    /** [HOTFIX-12] Юниты порядка слов (см. buildQueryOrderUnits). */
    orderUnits: QueryOrderUnit[];
    /** [Ф3 / III.4.2] Анти-двойной запуск расширенного пасса. */
    extendedPassTried: boolean;
    /** [HOTFIX-11] Решение отложенного прохода (заполняется в filterAndFallback). */
    deferredCtx: DeferredPassCtx | null;
    /** [KM-10 / P0-d / Спринт 1 §3.1] Шторм-гейт сбоёв плагина поиска:
     *  первая ошибка api.searchLibrary в сессии уводит запрос в фолбэк-цепочку
     *  (topics → explosion → domain → body), вторая — БЕЗ повторных попыток
     *  заголовков, сразу body-путь (не зацикливаем повторные броски).
     *  false/undefined — ошибок ещё не было. */
    searchFailedOnce?: boolean;
    /** [P0-b / Спринт 1 §10.2 / S0.5] План rare-first запроса (драйвер argmin r,
     *  R/R_hard/R_soft, minConcepts = |R_hard|): строится в gatherInner ПОСЛЕ
     *  buildConcepts, потребляется каскадом (phase1SearchTerms), body-контуром
     *  (minConcepts/hardIdx/driverIdx/pre-AND) и трейсом (драйвер/r/источник
     *  выбора — шаг 10 наблюдаемости). */
    plan?: import('./LibrarySearchPlanner').SearchPlan;
    /** Explicit parent-combination scope; absent for the original query. */
    parentRoundConcepts?: Concept[];
    /** Query-local unfinished parent routes, resumed after the foreground answer. */
    parentBodyContinuation?: {
        resume: (mode?: { synchronous?: boolean; maxTurns?: number }) => Promise<Candidate[] | null>;
        /** Pending verification, not the broader count of unavailable sources. */
        hasPending?: () => boolean;
        getIncomplete?: () => import('./LibraryRetrieverTypes').LibraryBundle['searchIncomplete'];
        concepts: Concept[];
        opts: LibraryGatherOptions;
        scoreTokens: string[];
    };
    /** Prevent duplicate timers for the same query's deferred work. */
    deferredPassScheduled?: boolean;
    /** Comparison rounds have no deferred shelf continuation; finish their bounded pass. */
    parentBodyFullPass?: boolean;
}

/**
 * [HOTFIX-11 / Э3.1] Контекст отложенного прохода: снимается в
 * filterAndFallbackCandidates ДО завершения запроса. qs — ССЫЛКА на
 * состояние исходного запроса: фоновой проход честно продолжает работать
 * с его SE-снапшотом и юнитами порядка (закрытие R-5/R-4: раньше
 * пост-finally чтения резолвились в «пустоту» или в текущие настройки).
 */
export interface DeferredPassCtx {
    concepts: Concept[];
    opts: LibraryGatherOptions;
    scoreTokens: string[];
    minHits: number;
    /** Optional diversity target for background expansion, independent of shelf size. */
    minSources?: number;
    qs: QueryState;
}

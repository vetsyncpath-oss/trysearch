// ============================================================================
//  SearchTrace.ts
//
//  [PHASE 0 / G0] Верификационный каркас: трейс одного поискового запроса
//  (Документ 5, III.1 — «Трейс-лог скоринга» + «Метрики»).
//
//  Что собирает TraceCollector (всё — ЧТЕНИЕ уже вычисленных значений,
//  ни одного изменения поисковой логики):
//    • stages      — p50/p95 латентности по стадиям gather()
//    • funnel      — воронка кандидатов: результаты плагина → кандидаты →
//                    после фильтров → selected/unselected → полка → hits
//    • passes      — счётчики срабатываний пассов: pass1/pass2/pass3,
//                    explosion, domain-scoped body, full body, force-ветки
//    • candidates  — декомпозиция скора каждого кандидата (preScore-цепочка:
//                    evidence × matchKindBoost × bookFactor × headingBlock →
//                    soft-penalty chain → нормализация 0–100)
//    • settings    — снапшот searchEngine на старте запроса (Док. 5, V.6)
//
//  Потребители:
//    • LibraryRetriever.gather() — жизненный цикл (beginTrace/endTrace),
//      точки инструметрации — mark/measure/funnel/pass/harvestCandidates.
//    • GoldenRunner — снапшоты и метрики (bundle.trace + retriever.lastTrace).
//    • DebugLogger.lib — канал вывода при debugScoreTrace=true (расширение
//      СУЩЕСТВУЮЩЕГО канала [Lib], не нового — Документ 5, III.1).
//
//  Модуль без импортов из ретривера (анти-цикл): LibraryRetrieverTypes
//  импортирует ОТСЮДА тип QueryTrace для LibraryBundle.trace.
// ============================================================================

import type { SearchDiagnosticRun } from './SearchDiagnostics';
import type { SearchEngineSettings } from '../types/searchEngine';
// [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] K10: тип снимка ролей. Type-only импорт —
// анти-цикл сохранён (не из ретривера; RoleTelemetry — чистый модуль concepts
// без runtime-импортов).
import type { QueryRoleTelemetry } from '../concepts/RoleTelemetry';

// ── Типы трейса ────────────────────────────────────────────────────────────

/** Одна стадия gather(): имя + длительность. */
export interface TraceStageTiming {
    name: string;
    ms: number;
}

/** Ключи воронки кандидатов (Док. 5, III.1: «результаты → кандидаты → после фильтров → … → полка»). */
export interface TraceFunnel {
    /** [P0-b / Спринт 1 §10.2 / шаг 10] План S0.5: драйвер@r, |R_hard|,
     *  |R_soft|, coldStart-флаг — наблюдаемость выбора точки входа. */
    planDriver?: string;
    planHard?: number;
    planSoft?: number;
    planColdStart?: number;
    /** [P0-b / §10.3 стадия 3] Файлов отброшено file pre-AND (R_hard). */
    filesDroppedByPreAnd?: number;
    /** Результатов вернул внешний library-плагин (executeMultiPassSearch). */
    pluginResults?: number;
    /** Кандидатов после collectCandidates (build + bodyCheckPass + coverageFilter). */
    candidates?: number;
    /** Кандидатов после filterAndFallbackCandidates (explosion/body-инъекция). */
    afterFilters?: number;
    /** Отобрано groupAndSelectByBook (top-1 на книгу). */
    selected?: number;
    /** Не отобрано (полочные альтернативы). */
    unselected?: number;
    /** Записей в полке курсора. */
    shelf?: number;
    /** Итоговых hits в бандле. */
    hits?: number;
    /** Кандидатов, порождённых chapter explosion (filterAndFallbackCandidates). */
    explosionCandidates?: number;
    /** [Ф1 / G1] Кандидатов из НОВЫХ каналов (filename/list/callout-title/callout-body) — доля новых MatchKind в воронке. */
    newChannelCandidates?: number;
    /** [FIX D / v3.6] Кандидатов держит канальный evidence-пол (реальный
     * матч frontmatter/filename/callout-title/callout-body/list при формульном
     * evidence 0 — раньше убивались жёстким дропом №1). */
    channelEvidenceFloor?: number;
    /** [Ф1 / G1] Съедено дедубликацией (filePath, heading). */
    dedupedCandidates?: number;
    /** [Ф2 / G2] Кандидатов с заполненным kind (kind-кэш). */
    candidatesWithKind?: number;
    /** [Ф4 / G4] Body-находок с domain-бустом (полный обход). */
    domainBoostedMatches?: number;
    /** [Ф5 / G5] Размер L0-очереди верификации (top-N + теги). */
    pyramidQueue?: number;
    /** [Ф5 / G5] Кандидатов проверенных L1 (termPages presence). */
    l1Checked?: number;
    /** [Ф5 / G5] Кандидатов с вычисленным L2 inChapterScore (top-M). */
    l2Scored?: number;
    /** [Э5.4 / C-4] Из них — L1-удачники за top-M (main найден в теле):
     * верифицированный факт влияет на скор и за пределами top-M. */
    l2TailScored?: number;
    /** [HOTFIX-11] 1 = расширенный пасс отложен (1..N-1 кандидатов, ответ
     * стартует сразу; фоновая подгрузка полки не входит в трейс запроса —
     * она происходит после возврата gather). */
    deferredExtendedPassPending?: number;
    /** [Э3.1 / type-check debt] Раунд родителей: outline-файлов отсканировано
     * (писалось с HOTFIX-13, тип не был объявлен — единственный LR-typegap,
     * найденный полным tsc-прогоном Э3). */
    parentsRoundScanned?: number;
    specificParentCandidates?: number;
    specificParentConfirmed?: number;
    /** [Э3.1 / type-check debt] Раунд родителей: кандидатов найдено. */
    parentsRoundCandidates?: number;
    /** [Э3.1 / type-check debt] Раунд родителей: кандидатов после фильтра сочетаний. */
    parentsRoundKept?: number;
    /** [Э3.1 / type-check debt] Раунд родителей: порог сочетаний (N=1→1; N=2→оба; N≥3→≥2). */
    parentsRoundThreshold?: number;
    /** [W3 / B2 — OVERHAUL v3] Кандидатов, порождённых topics-pass (строки
     * карты глав из eager-кеша; успех = explosion пропущен). */
    topicsPassCandidates?: number;
    /** [FIX v3.2 / RARE-SUBJECT] 1 = порог topics-pass достигнут, но main-
     * субъект не покрыт (все хиты key-3 subsubject) — победа запрещена,
     * цепочка продолжена на глубокие уровни (explosion/domain/body). */
    topicsPassMainGate?: number;
    /** [ВОЛНА 7 / K30 — hotfix v1.2.1] Раунд родителей: solo-исключений
     * многословных родителей (multiWordParentSoloPass; метка
     * _parentRoundException; поле писалось с волны 7, тип объявлен хотфиксом). */
    parentsRoundSoloExceptions?: number;
    // ── [Э0.3 / оценка логики §8.3] Per-stage счётчики посылок/отбраковок ──
    /** [Э0.3] Посылок PASS 1 (до слияния с PASS 2 и фолбэками). */
    pass1Results?: number;
    /** [Э0.3] Кандидатов собрано (collectBuildCandidates + дедуп; до пирамиды/фильтров). */
    candidatesBuilt?: number;
    /** [Э0.3] Прошло collectCoverageFilter (S2). */
    coverageKept?: number;
    /** [Э0.3] Отброшено collectCoverageFilter (посылки − kept). */
    coverageDropped?: number;
    /** [Э0.3] Кандидатов вне L0-очереди (unverified: без L1/L2, метка полки). */
    pyramidUnverified?: number;
    /** [Э0.3] Кандидатов апгрейднуто L1 (softFilter 0.7 → 1.0, matchedMain). */
    bodyCheckUpgraded?: number;
    // ── [ВОЛНА 18 / RELATIONS] Отношения запроса ──
    /** [ВОЛНА 18] Гистограмма тиров отношения по партии кандидатов
     * (ключи T1/T2/T3/S1/S2/S0/cmp; пишется collectCoverageFilter). */
    relationTiers?: Record<string, number>;
    /** [ВОЛНА 18 / RELATIONS-B] Сравнение: победитель покрывает ОБА main
     * (AB-дедуп — второй хит не нужен). */
    cmpBothInWinner?: number;
    /** [ВОЛНА 18 / RELATIONS-B] Сравнение: обе главы в контексте
     * (консолидация сработала, второй хит добавлен). */
    cmpConsolidated?: number;
    /** [ВОЛНА 18 / RELATIONS-B] Сравнение: вторая глава пропущена
     * (ratio<0.3 / не найдена — честная деградация одним источником). */
    cmpSecondSkipped?: number;
    /** [S2-D / KM-18] Сравнение: ОБА раунда пусты → бандл null → провал
     * в zero-results-цепочку одиночного запроса (паритет последнего шанса). */
    cmpBothEmpty?: number;
    // ── [OVERHAUL v2 / ВОЛНА 0 — наблюдаемость «до фикса»] ──
    /** [OVERHAUL В0 → ВП-2 / H-5] Потерянных defer-триггеров в не-deep
     * режиме: триггер 'defer' поставлен, но путь не строит курсор →
     * maybeLaunchDeferredExtendedPass не стартует (полка не расширяется).
     * Замер ДО фикса волны 5; после — должен уйти в 0. */
    deferredLostNonDeep?: number;
    // ── [S2-D / KM-5 — наблюдаемость topics-скана] ──
    /** [S2-D / KM-5] Topics-pass: файлов просканировано (полный скан
     * topicPages с уступками потоку — см. executeTopicsPass). */
    topicsScanFiles?: number;
    /** [S2-D / KM-5] Topics-pass: длительность скана, мс (бенч-приёмка —
     * «ни одного блокирующего интервала > 50 мс»). */
    topicsScanMs?: number;
}

/**
 * Декомпозиция скора одного кандидата (Док. 5, III.1: «на каждого кандидата
 * дамп preScore-декомпозиции (evidence, matchKindBoost, bookFactor, каждый
 * множитель, нормализация)»).
 *
 * Все поля берутся из Candidate & ScoredCandidateData — полей, которые код
 * УЖЕ хранит для debug-логов (PHASE 0-Б / PHASE 4-Б комменты в ретривере).
 * Значения null — поле недоступно (например, explosion-кандидаты не проходят
 * каскад — их скор 50+30p+15b).
 *
 * Формула (для сверки потребителем трейса):
 *   preScore   = evidence × matchKindBoost × bookFactor × headingBlock(≤50)
 *   finalScore = max(0.01, preScore × softFilter × coverage × subsubject
 *               × thematic × coverageBonus × bodyMatchBonus × speciesMismatch)
 *   score      = finalScore / max(finalScore) × 100   ← нормализация :2170-2175
 */
export interface CandidateTraceEntry {
    retrievalQuality?: import('./RetrievalQuality').RetrievalQuality;
    heading: string;
    filePath: string;
    noteName: string;
    matchKind: string;
    queryEvidence?: string;
    parentCandidate?: boolean;
    originalBodyStatus?: string;
    /** Нормализованный скор 0–100 (после :2170-2175).
     * [FIX P3-22 / OVERHAUL] Клампится в [0.01, 100] при записи: прежде
     * сюда протекали сырые канальные скоры (explosion до 155) и сентинел
     * -1 для не-числовых — GoldenRunner.scaleCheck объявлял штатный путь
     * «нарушением» и сигнал гейта обесценивался. Сырое значение — в rawScore. */
    score: number;
    /** [FIX P3-22 / OVERHAUL] Сырой скор ДО клампа (диагностика протечек
     * канала — ср. с score: расхождение = ненормализованный источник). */
    rawScore?: number | null;
    // ── raw evidence (computeRawChapterEvidence) ──
    evidence?: number | null;
    headingScore?: number | null;
    bodyScore?: number | null;
    chainScore?: number | null;
    headingBoost?: number | null;
    bodyBoost?: number | null;
    chainBoost?: number | null;
    // ── preScore-множители (collectBuildOneCandidate) ──
    matchKindBoost?: number | null;
    bookFactor?: number | null;
    headingBlock?: number | null;
    headingBlockSaturated?: boolean | null;
    headingDiversityBonus?: number | null;
    headingConcentrationBonus?: number | null;
    // ── soft-penalty цепочка (collectCoverageFilter → applySoftPenalties) ──
    softFilterPenalty?: number | null;
    coveragePenalty?: number | null;
    subsubjectBoost?: number | null;
    thematicBoost?: number | null;
    coverageBonus?: number | null;
    bodyMatchBonus?: number | null;
    bodyMatchCount?: number | null;
    speciesMismatchPenalty?: number | null;
    // ── покрытие концептами ──
    weightedCoverage?: number | null;
    matchedConceptCount?: number | null;
    headingMatchedConcepts?: number | null;
}

/**
 * [Э0.2 / кросс-чек §8.3] Режим-вектор запроса — срез детерминированных
 * осей режима, объясняющий ВЫБОР ПУТИ (диспетчеризация детерминирована:
 * путь = f(вход, флаги, настройки, состояние кешей, исходы стадий)).
 *
 * Заполняется ретривером в два шага:
 *   1) gather()-обёртка / searchWithinChapter: entry + flags + settings +
 *      caches (снапшот на старте запроса);
 *   2) gatherInner после разбора запроса: axes (контент-оси).
 *
 * ВАЖНО (компаратор): mode — снимок ОКРУЖЕНИЯ, не поведения. Теплота кешей
 * может меняться между прогонами без изменения выдачи (фоновая сборка
 * chapterMap — риск Р-4 плана overhaul), поэтому stableSnapshotKey вырезает
 * mode из ключа детерминизма — как startedAt. Сравнение режимов между
 * прогонами — отдельным инструментом (golden-решётка, GoldenRunner.runModeLattice).
 */
export interface QueryModeVector {
    /** Точка входа конвейера. */
    entry: 'gather' | 'continue' | 'in-chapter';
    /** Снапшот роллаут-флагов (13) на старте запроса. */
    flags: Record<string, boolean>;
    /** Настройки, участвующие в выборе пути. */
    settings: {
        /** Выбор body-движка: BM25-кэш против линейного скана (B-4/C-7). */
        bodySearchCacheEnabled: boolean;
        /** maxHits из opts (null — движковый дефолт). */
        maxHits: number | null;
        /** Порог запуска расширенного пасса «кандидатов < N». */
        extendedPassMinCandidates: number;
    };
    /** Теплота кешей на старте запроса (true = тёплый/непустой). */
    caches: Record<string, boolean>;
    /** Контент-оси запроса (после разбора; presence-флаги). */
    axes?: {
        /** detectDomainsFromConcepts → доменов > 0 (E6/S0). */
        domains: boolean;
        /** Есть anatomy-концепты (условие PASS 2). */
        anatomy: boolean;
        /** Есть низконадёжный якорь среди концептов (Tier-6 гейт пасса). */
        lowConfidenceAnchor: boolean;
        /** Kind-intent задет (detectKindIntent, Ф6). */
        preferKind: boolean;
    };
}

/** Итоговый трейс запроса (сериализуемый в JSON GoldenRunner'ом). */
export interface QueryTrace {
    kind: 'query';
    startedAt: string;
    query: string;
    inputType: 'string' | 'TFile';
    /** Снапшот настроек на старте запроса (Док. 5, V.6 — смена mid-запрос не рвёт инварианты). */
    settings: SearchEngineSettings;
    /** [Э0.2 / кросс-чек §8.3] Режим-вектор (окружение запроса; в ключ детерминизма не входит). */
    mode?: QueryModeVector;
    /** [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Снимок qs.roleTelemetry (K10: передаёт
     * gatherInner). В ключе детерминизма ОСТАЁТСЯ — прецедент candidates:
     * декомпозиция поведения якоря (роли/ранги детерминированы, числа
     * округляет реврайтер stableSnapshotKey). */
    roles?: QueryRoleTelemetry;
    /** Стадии gather() с таймингами. */
    stages: TraceStageTiming[];
    /** Воронка кандидатов. */
    funnel: TraceFunnel;
    /** Счётчики срабатываний пассов (имя → число срабатываний за запрос). */
    passes: Record<string, number>;
    /** Декомпозиция скоров (top-N кандидатов, cap в harvestCandidates). */
    candidates?: CandidateTraceEntry[];
    /** Сводка бандла. */
    bundle?: {
        source: string;
        searchPath?: string;
        navStatus?: string;
        hitsCount: number;
        shelfCount: number;
        alternativesCount: number;
    };
    /** Полная длительность gather() (включая всё). */
    durationMs: number;
    /** Re-entrancy: параллельный gather() в том же ретривере — метрики такого запроса помечены. */
    overlapped?: boolean;
    /** Ошибка gather() (если была). */
    error?: string;
}

// ── Коллектор ──────────────────────────────────────────────────────────────

/** Сводка бандла для finalize (передаёт endTrace). */
export interface TraceBundleSummary {
    source: string;
    searchPath?: string;
    navStatus?: string;
    hitsCount: number;
    shelfCount: number;
    alternativesCount: number;
}

/**
 * [PHASE 0] Коллектор трейса одного запроса. Создаётся LibraryRetriever.beginTrace
 * ТОЛЬКО когда debugScoreTrace=true или opts.collectTrace=true; иначе все точки
 * инструметрации — no-op через optional chaining (this._trace?.mark()).
 *
 * Не выбрасывает исключений наружу (кроме конструктора): любые ошибки
 * инструметрации проглатываются с записью в trace.error — трейс не имеет
 * права менять поведение измеряемого кода.
 */
export class TraceCollector {
    readonly summaryOnly: boolean;
    readonly diagnostics?: SearchDiagnosticRun;
    readonly query: string;
    readonly inputType: 'string' | 'TFile';
    readonly settings: SearchEngineSettings;
    readonly startedAtIso: string;
    readonly t0: number;

    /** true — параллельный gather() перезаписал активный трейс (метрика недостоверна). */
    overlapped = false;

    private readonly stages: TraceStageTiming[] = [];
    private readonly funnelData: TraceFunnel = {};
    private readonly passesData: Record<string, number> = {};
    private modeData: QueryModeVector | undefined;
    /** [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Снимок qs.roleTelemetry (K10). */
    private rolesData: QueryRoleTelemetry | undefined;
    private candidatesData: CandidateTraceEntry[] | undefined;
    private bundleData: TraceBundleSummary | undefined;
    private errorData: string | undefined;
    private finalized = false;

    constructor(opts: {
        query: string;
        inputType: 'string' | 'TFile';
        settings: SearchEngineSettings;
        now?: () => number;
        summaryOnly?: boolean;
        diagnostics?: SearchDiagnosticRun;
    }) {
        this.summaryOnly = opts.summaryOnly === true;
        this.diagnostics = opts.diagnostics;
        this.query = opts.query;
        this.inputType = opts.inputType;
        this.settings = opts.settings;
        this.startedAtIso = new Date().toISOString();
        // НЕ `opts.now ?? performance.now` напрямую: вынутая ссылка теряет this
        // (в Node — ERR_INVALID_THIS; в браузере работает, но полагаться нельзя).
        const now = opts.now ?? (() => performance.now());
        this.t0 = now();
    }

    // ── Стадии ─────────────────────────────────────────────────────────────

    /** Отметить начало стадии. Возвращает метку для measure() (или undefined без трейса). */
    mark(): number | undefined {
        return this.finalized ? undefined : performance.now();
    }

    /** Зафиксировать длительность стадии. t0 — метка из mark(). */
    measure(name: string, t0: number | undefined): void {
        if (t0 === undefined || this.finalized) return;
        try {
            this.stages.push({ name, ms: Math.round((performance.now() - t0) * 1000) / 1000 });
        } catch { /* трейс не имеет права падать */ }
    }

    // ── Воронка / пассы ────────────────────────────────────────────────────

    /** Записать значения воронки (merge, undefined не перетирает). */
    funnel(partial: TraceFunnel): void {
        if (this.finalized) return;
        try {
            for (const [k, v] of Object.entries(partial)) {
                if (v !== undefined && v !== null && typeof v === 'number' && Number.isFinite(v)) {
                    (this.funnelData as Record<string, number>)[k] = v;
                }
            }
        } catch { /* no-op */ }
    }

    /** Счётчик срабатывания пасса (имя → +n). */
    pass(name: string, n = 1): void {
        if (this.finalized) return;
        try {
            this.passesData[name] = (this.passesData[name] ?? 0) + n;
        } catch { /* no-op */ }
    }

    // ── Режим-вектор [Э0.2 / кросс-чек §8.3] ───────────────────────────────

    /** Зафиксировать режим-вектор (вход/флаги/настройки/теплота кешей). */
    setMode(mode: QueryModeVector): void {
        try { this.modeData = mode; } catch { /* no-op */ }
    }

    /** Дополнить контент-оси (вызывается gatherInner после разбора запроса). */
    setAxes(axes: NonNullable<QueryModeVector['axes']>): void {
        try {
            if (this.modeData) this.modeData = { ...this.modeData, axes };
        } catch { /* no-op */ }
    }

    // ── Кандидаты ──────────────────────────────────────────────────────────

    /**
     * Снять декомпозицию скоров с кандидатов. Поля читаются через any-cast —
     * ретривер хранит ScoredCandidateData на кандидатах (transient-поля,
     * прецедент PHASE 0-Б); explosion-кандидаты части полей не имеют → null.
     *
     * @param cands кандидаты (после collectCoverageFilter, до/или после explosion-инъекции)
     * @param cap потолок записей (размер снапшота; default 50)
     */
    harvestCandidates(cands: readonly any[], cap = 50): void {
        if (this.summaryOnly || this.finalized || !Array.isArray(cands)) return;
        try {
            const out: CandidateTraceEntry[] = [];
            for (let i = 0; i < Math.min(cands.length, cap); i++) {
                const c = cands[i];
                if (!c) continue;
                const num = (v: unknown): number | null =>
                    (typeof v === 'number' && Number.isFinite(v)) ? v : null;
                out.push({
                    heading: String(c.heading ?? ''),
                    filePath: String(c.filePath ?? ''),
                    noteName: String(c.noteName ?? ''),
                    matchKind: String(c.matchKind ?? ''),
                    queryEvidence: c.queryEvidence,
            retrievalQuality: c.retrievalQuality,
                    parentCandidate: c.parentCandidate === true,
                    originalBodyStatus: c.originalBodyEvidence?.status,
                    // [FIX P3-22 / OVERHAUL] Кламп в инвариант шкалы + сырое
                    // значение отдельно; сентинел -1 — только для genuinely
                    // отсутствующих скоров (не для NaN/Infinity — те
                    // клампятся в floor).
                    score: num(c.score) === null
                        ? -1
                        : Math.min(100, Math.max(0.01, num(c.score) as number)),
                    rawScore: num(c.score),
                    evidence: num(c.chapterEvidence),
                    headingScore: num(c.headingScore),
                    bodyScore: num(c.bodyScore),
                    chainScore: num(c.chainScore),
                    headingBoost: num(c.headingBoost),
                    bodyBoost: num(c.bodyBoost),
                    chainBoost: num(c.chainBoost),
                    matchKindBoost: num(c.matchKindBoostValue),
                    bookFactor: num(c.bookFactor),
                    headingBlock: num(c.headingBlock),
                    headingBlockSaturated: typeof c.headingBlockSaturated === 'boolean' ? c.headingBlockSaturated : null,
                    headingDiversityBonus: num(c.headingDiversityBonus),
                    headingConcentrationBonus: num(c.headingConcentrationBonus),
                    softFilterPenalty: num(c.softFilterPenalty),
                    coveragePenalty: num(c.coveragePenalty),
                    subsubjectBoost: num(c.subsubjectBoost),
                    thematicBoost: num(c.thematicBoost),
                    coverageBonus: num(c.coverageBonus),
                    bodyMatchBonus: num(c.bodyMatchBonus),
                    bodyMatchCount: num(c.bodyMatchCount),
                    speciesMismatchPenalty: num(c.speciesMismatchPenalty),
                    weightedCoverage: num(c.weightedCoverage),
                    matchedConceptCount: num(c.matchedConceptCount),
                    headingMatchedConcepts: num(c.headingMatchedConcepts),
                });
            }
            this.candidatesData = out;
        } catch { /* no-op */ }
    }

    // ── Телеметрия ролей [ВОЛНА 4 / K10] ──────────────────────────────────

    /** Зафиксировать телеметрию ролей (передаёт gatherInner из qs.roleTelemetry). */
    setRoles(roles: QueryRoleTelemetry | undefined): void {
        try { this.rolesData = roles; } catch { /* no-op */ }
    }

    // ── Финализация ────────────────────────────────────────────────────────

    /** Зафиксировать ошибку gather() (трейс завершится с error). */
    fail(message: string): void {
        if (!this.errorData) this.errorData = message;
    }

    /**
     * Финализировать трейс. Вызывается ровно один раз из endTrace (все
     * последующие вызовы игнорируются). durationMs считается от конструктора.
     */
    finalize(bundle: TraceBundleSummary | null, error?: unknown): QueryTrace {
        if (this.finalized) {
            // Уже финализирован — вернуть ранее собранный снимок нельзя (нет
            // кэша: повторный finalize означает баг вызывающего кода), поэтому
            // тихо игнорируем: трейс уже попал в _lastTrace/bundle.trace.
            return this.buildTrace(null, 'trace: повторный finalize проигнорирован');
        }
        this.finalized = true;
        if (error !== undefined && error !== null) {
            this.fail(error instanceof Error ? error.message : String(error));
        }
        return this.buildTrace(bundle);
    }

    private buildTrace(bundle: TraceBundleSummary | null, forceError?: string): QueryTrace {
        const durationMs = Math.round((performance.now() - this.t0) * 1000) / 1000;
        const trace: QueryTrace = {
            kind: 'query',
            startedAt: this.startedAtIso,
            query: this.query,
            inputType: this.inputType,
            settings: this.settings,
            stages: this.stages,
            funnel: this.funnelData,
            passes: this.passesData,
            durationMs,
        };
        if (this.candidatesData) trace.candidates = this.candidatesData;
        if (this.modeData) trace.mode = this.modeData;
        if (this.rolesData) trace.roles = this.rolesData; // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ]
        if (bundle) {
            trace.bundle = {
                source: bundle.source,
                searchPath: bundle.searchPath,
                navStatus: bundle.navStatus,
                hitsCount: bundle.hitsCount,
                shelfCount: bundle.shelfCount,
                alternativesCount: bundle.alternativesCount,
            };
        }
        if (this.overlapped) trace.overlapped = true;
        const err = forceError ?? this.errorData;
        if (err) trace.error = err;
        return trace;
    }
}

// ── Ключи сравнения снапшотов golden-прогонов ───────────────────────────────
// [FIX G0-1 / G0-2 — ревизия после первого G0-прогона 2026-09-10]
// Компаратор переехал сюда из GoldenRunner.ts (модуль без зависимостей —
// тестируется юнитами без Obsidian). Дефекты, вскрытые первым прогоном:
//   G0-1: stableSnapshotKey не вырезал trace.startedAt — метка времени старта
//         различалась в каждой паре прогонов, determinism.stable ложно падал
//         на всех 16 запросах (при полностью идентичных результатах).
//   G0-2: трейс-инвариант сравнивал ПОЛНЫЕ записи: у traced-записи в ключе
//         оставался весь объект трейса, у trace-off записи его не было —
//         ключи были неравны по построению. Теперь отдельный bundleSnapshotKey
//         сравнивает только поведенческий выход gather.

/** Минимальный структурный вход ключей компаратора (совместим с GoldenSnapshotEntry). */
export interface SnapshotKeyInput {
    id: string;
    source?: string;
    searchPath?: string;
    ms?: number;
    trace?: QueryTrace;
    hits?: unknown;
    alternativesCount?: number;
    alternatives?: unknown;
    shelf?: unknown;
    navStatus?: string;
    error?: string;
}

/** Из трейса вырезается всё, что является метрикой времени или снимком
 * окружения, а не поведением. [Э0.2] mode вырезан по той же причине, что и
 * startedAt: теплота кешей меняется между прогонами (фоновые сборки, риск
 * Р-4 плана overhaul) без изменения выдачи — ключ детерминизма сравнивает
 * ТОЛЬКО поведение. */
function stripTraceTimings(trace: QueryTrace): QueryTrace {
    return {
        ...trace,
        stages: [],
        durationMs: 0,
        startedAt: '', // [FIX G0-1] метка старта — не поведение
        mode: undefined, // [Э0.2] режим-вектор — снимок окружения, не поведение
        candidates: trace.candidates, // декомпозиция скоров — часть поведения
    };
}

/**
 * Ключ детерминизма снапшота: БЕЗ латентности и таймингов трейса
 * (стадии/длительность/startedAt — метрики, не поведение), но С трейсом:
 * декомпозиция скоров, воронка и счётчики пассов — часть поведения.
 * Числа нормализуются до 1e-6 — шум float-арифметики не валит сравнение.
 */
export function stableSnapshotKey(e: SnapshotKeyInput): string {
    const clone = { ...e, ms: 0, trace: e.trace ? stripTraceTimings(e.trace) : undefined };
    return JSON.stringify(clone, (_k, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v));
}

/**
 * Ключ уровня БАНДЛА для трейс-инварианта G0-б [FIX G0-2]: только
 * поведенческий выход gather (source/searchPath/hits/alternatives).
 * Присутствие и содержимое трейса намеренно НЕ входит в ключ.
 */
export function bundleSnapshotKey(e: SnapshotKeyInput): string {
    const bundleOnly = {
        id: e.id,
        source: e.source,
        searchPath: e.searchPath,
        hits: e.hits,
        shelf: e.shelf,
        navStatus: e.navStatus,
        error: e.error,
        alternativesCount: e.alternativesCount,
        alternatives: e.alternatives,
    };
    return JSON.stringify(bundleOnly, (_k, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v));
}

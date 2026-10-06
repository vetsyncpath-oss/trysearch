// ============================================================================
//  RoleTelemetry.ts — телеметрия ролей запроса (КОД-ВОЛНА 4)
//
//  Спецификация: docs/telemetry-spec.md (Task 28); смоук-прототип:
//  scripts/smoke_wave4_telemetry.js (42/42 на реальном коде владельца).
//
//  Архитектура (K10): телеметрия живёт В QueryState (qs.roleTelemetry —
//  вычисляется ВСЕГДА, дёшево: структура/эхо/классификации уже посчитаны
//  волнами 2–3), а SearchTrace получает готовый JSON-снимок методом setRoles
//  (TraceCollector существует только при debugScoreTrace/collectTrace —
//  находка RS-спеки Task 24). Потребители: волна 5 (miss-report — разрезы
//  а/б/в + ранги), волна 6 (RS: R2 partnerStem, R1-веса ролей head 2.0 /
//  modifier 0.5) — читают qs, НЕ трейс.
//
//  Инварианты (§5 спеки):
//    - чистое наблюдение: sink заполняется ТОЛЬКО из уже вычисленных
//      значений стадий buildConcepts — концепты не меняются (доказано
//      смоук-секцией D: 12/12 байт-в-байт);
//    - чистые функции, ноль runtime-импортов (import type из QueryStructure —
//      стёрт при компиляции, циклов нет);
//    - никогда не бросает исключений наружу из callers ConceptBuilder/Intake
//      (try/catch-деградация §5.2: сбой телеметрии → qs.roleTelemetry = null);
//    - детерминизм: одинаковый вход → одинаковый выход (смоук E10).
// ============================================================================

import type { TokenRole } from './QueryStructure';

/** Механизм назначения роли (K11): проставляется парсером в момент присвоения. */
export type RoleMechanism =
    | 'g1-shape'        // species / латиница / короткие / стоп (G0-G1)
    | 'g2-agreement'    // adj↔noun согласование (G2); gender-only head
    | 'g3-case'         // confident-падеж: gen от adj-партнёра / -ов/-ев (G3)
    | 'g-inversion'     // функциональная голова при комплементе (K2)
    | 'g0-ambig';       // head-кандидат по умолчанию / несогласованный adj

/**
 * Запись одного токена запроса (Task 19: {fsLayer, role, roleSource,
 * parseQuality, partnerStem, phraseHeadOf, rankWith/WithoutStructure}).
 *
 * fsLayer (K12) ≡ classificationSource из карты Stage 3 — классификация есть
 * и для generic-dropped токенов (классификация есть, концепта нет — «промах
 * с известным слоем»). covered заполняет Intake (isTokenCoveredByConcept по
 * финальным концептам — семантика qs.uncoveredTokens, ПОСЛЕ anchor-merge).
 */
export interface TokenRoleRecord {
    /** Токен запроса (lower). */
    token: string;
    /** Роль из структуры (волна 2). */
    role: TokenRole;
    /** Механизм назначения роли (K11, волна 4). */
    roleSource?: RoleMechanism;
    gender?: 'm' | 'f' | 'n' | 'pl';
    caseConf?: 'nom' | 'gen';
    /** Для modifier-*: лёгкий стем партнёра (R2-триггер RS, волна 6). */
    partnerStem?: string;
    /** Stage 1/2 съел токен фразой — не промах. */
    consumedByPhrase?: boolean;
    /** K12: classificationSource токена (если классифицировался). */
    fsLayer?: string;
    /** class той же классификации. */
    conceptClass?: string;
    /** K13: фразы-источники виртуальной записи 1d (PhraseHeadEntry.phrases). */
    phraseHeadOf?: string[];
    /** Эхо-пас волны 3 (только непустые). */
    echoHit?: { cls: string; canonical: string };
    /** Покрыт концептом (заполняет Intake). */
    covered?: boolean;
}

/**
 * Ранг кандидата 6b (Task 19: «Delta рангов — обязательное поле»).
 * Записи ведутся по ВСЕЙ базе 6b (вкл. excluded eligible-фильтром) — иначе
 * флип волны 2 «терапия→живота» невидим: терапия excluded, но именно она —
 * baseline-победитель. rankWith — текущая формула (posPen по
 * eligible-индексу); rankWithout — baseline волны 1 (posPen по базе, без
 * множителей): ровно то, что выбрал бы 6b до волны 2.
 */
export interface AnchorRankRecord {
    /** source концепта-кандидата (по БАЗЕ, вкл. excluded). */
    source: string;
    /** roleOf(c): 'head' / 'modifier-gen' / 'phrase' / ... */
    role?: string;
    /** Прошёл структурный eligible-фильтр (N1/G-инверсия). */
    eligible: boolean;
    /** 2 / 1 / 0.5. */
    dictHit: number;
    weight: number;
    /** 1.0 / 0.85 по индексу в БАЗЕ (baseline). */
    positionPenaltyWithout: number;
    /** 1.0 / 0.85 по индексу в eligible (только eligible). */
    positionPenaltyWith?: number;
    /** head 1.2 / modifier-* и functional 0.5 / прочее 1.0 (только eligible). */
    structMult?: number;
    /** Тяжёлый класс стем-эха ×1.2 (волна 3; только eligible). */
    echoMult?: number;
    /** dictHit × weight × posPen(eligible) × structMult × echoMult. */
    rankWith?: number | null;
    /** dictHit × weight × posPen(base) — baseline волны 1. */
    rankWithout: number;
    /** Победитель 6b. */
    promoted: boolean;
}

/** Структурный флип (разрез б): структура (eligible + множители) сменила якорь. */
export interface AnchorFlip {
    withStructure: string;
    withoutStructure: string;
}

/**
 * Mutable sink: заполняется ConceptBuilder (Stage 5.6 → 6b → post-6) и
 * финализируется Intake. Передаётся опционально через BuildConceptsOptions —
 * без sink поведение buildConcepts байт-в-байт прежнее (инвариант §5.1).
 */
export interface RoleTelemetrySink {
    parseQuality?: 'full' | 'partial' | 'none';
    segments?: number;
    tokens: TokenRoleRecord[];
    anchor: {
        /** main ДО Stage 6 (снимок волны 2 «Телеметрия флипа якоря»). */
        mainBefore: string[];
        /** Заполняется после Stage 6. */
        mainAfter?: string[];
        /** Заполняет 6b (только ветка продвижения). */
        ranks: AnchorRankRecord[];
        /** Разрез (б): заполняет 6b. */
        flip?: AnchorFlip | null;

        /** [ВОЛНА 6 / RS] K20: слабый якорь (6b lowConfidenceAnchor) — корм R3. */
        lowConfidenceMain?: boolean;
    };
}

/**
 * Финализированная телеметрия (qs.roleTelemetry): токены с covered + три
 * разреза miss-report (Task 19):
 *   (а) триагетта по роли: head-промахи красные (якорь-кандидаты — «методы»
 *       без записи), modifier-промахи зелёные (словарь не обязателен —
 *       «хроническая»), species — игнор, unstructured — info;
 *   (б) structuralFlip — множитель/eligible сменил main-якорь
 *       (observability структуры, ревью как golden-фид);
 *   (в) виртуальные кандидаты — 1d-хиты: head без записи с консенсусным
 *       классом фраз (рецепт одиночной записи Task 15 §9).
 */
export interface QueryRoleTelemetry {
    parseQuality: 'full' | 'partial' | 'none';
    segments: number;
    tokens: TokenRoleRecord[];
    anchor: {
        mainBefore: string[];
        mainAfter?: string[];
        ranks: AnchorRankRecord[];
        flip?: AnchorFlip | null;

        /** [ВОЛНА 6 / RS] K20: протаскивается finalizeRoleTelemetry. */
        lowConfidenceMain?: boolean;
    };
    cuts: {
        /** (а) RED: head / functional-head, не покрыт, не съеден фразой. */
        redHeadMisses: string[];
        /** (а) GREEN: modifier-*, не покрыт — словарь не обязателен. */
        greenModifierMisses: string[];
        /** (а) INFO: unstructured-промахи (вкл. adj-cand-границу -ие). */
        infoMisses: string[];
        /** (б) структурный флип (= anchor.flip). */
        structuralFlip: AnchorFlip | null;
        /** (в) виртуальные кандидаты 1d. */
        virtualCandidates: Array<{ head: string; class: string; phrases: string[] }>;
    };
}

/** Пустой каркас sink (создаёт Intake перед buildConcepts). */
export function createRoleTelemetrySink(): RoleTelemetrySink {
    return {
        parseQuality: undefined,
        segments: undefined,
        tokens: [],
        anchor: { mainBefore: [], mainAfter: undefined, ranks: [], flip: null },
    };
}

/**
 * Заполнение токен-записей из уже вычисленных значений Stage 5.5/5.6:
 * structure (роли/roleSource/партнёры), classifications Stage 3 (fsLayer —
 * K12, включая generic-dropped), echoClasses (волна 3). Чистая функция.
 */
export function fillTokenRecords(
    sink: RoleTelemetrySink,
    structure: QueryStructureLike | undefined,
    classifications: ReadonlyMap<string, ClassificationLike> | undefined,
    echoClasses: ReadonlyMap<string, { cls: string; canonical: string }> | undefined,
): void {
    if (!sink || !structure) return;
    sink.parseQuality = structure.parseQuality;
    sink.segments = structure.segments;
    for (const t of structure.tokens) {
        const cls = classifications ? classifications.get(t.lower) : undefined;
        const echo = echoClasses ? echoClasses.get(t.lower) : undefined;
        sink.tokens.push({
            token: t.lower,
            role: t.role,
            roleSource: t.roleSource,
            gender: t.gender,
            caseConf: t.caseConf,
            partnerStem: t.partnerStem,
            consumedByPhrase: t.consumedByPhrase,
            fsLayer: cls ? cls.source : undefined,
            conceptClass: cls ? cls.class : undefined,
            phraseHeadOf: cls ? cls.phraseHeadOf : undefined,
            echoHit: echo ? { cls: echo.cls, canonical: echo.canonical } : undefined,
        });
    }
}

/**
 * Финализация: covered + разрезы (а)/(б)/(в). Чистая функция; caller (Intake)
 * обязан обернуть в try/catch (§5.2 — сбой телеметрии не рвёт разбор).
 */
export function finalizeRoleTelemetry(
    sink: RoleTelemetrySink,
    coveredOf: (token: string) => boolean,
): QueryRoleTelemetry {
    const tokens: TokenRoleRecord[] =
        sink.tokens.map(r => ({ ...r, covered: coveredOf ? !!coveredOf(r.token) : undefined }));
    const red: string[] = [];
    const green: string[] = [];
    const info: string[] = [];
    for (const r of tokens) {
        if (r.consumedByPhrase || r.covered) continue;
        if (r.role === 'species') continue;
        if (r.role === 'head' || r.role === 'functional-head') red.push(r.token);
        else if (r.role === 'modifier-adj' || r.role === 'modifier-gen') green.push(r.token);
        else info.push(r.token);
    }
    const virtualCandidates = tokens
        .filter(r => r.fsLayer === 'tier1-phrasehead')
        .map(r => ({ head: r.token, class: r.conceptClass ?? 'unknown', phrases: r.phraseHeadOf ?? [] }));
    const flip = sink.anchor.flip ?? null;
    return {
        parseQuality: sink.parseQuality ?? 'none',
        segments: sink.segments ?? 0,
        tokens,
        anchor: {
            mainBefore: sink.anchor.mainBefore,
            mainAfter: sink.anchor.mainAfter,
            lowConfidenceMain: sink.anchor.lowConfidenceMain,
            ranks: sink.anchor.ranks,
            flip,
        },
        cuts: {
            redHeadMisses: red,
            greenModifierMisses: green,
            infoMisses: info,
            structuralFlip: flip,
            virtualCandidates,
        },
    };
}

// ── Локальные структурные типы (структурная типизация против циклов) ────────
// QueryStructure живёт в './QueryStructure', ConceptClassification — в
// './ConceptClassifier'; сюда нужны ТОЛЬКО формы полей (type-only, стёрты).
// Локальные псевдонимы вместо прямого импорта — модуль остаётся без
// runtime-импортов, а формулы совместимы с любым расширением исходных типов.

interface QueryStructureLike {
    tokens: ReadonlyArray<{
        lower: string;
        role: TokenRole;
        roleSource?: RoleMechanism;
        gender?: 'm' | 'f' | 'n' | 'pl';
        caseConf?: 'nom' | 'gen';
        partnerStem?: string;
        consumedByPhrase?: boolean;
    }>;
    parseQuality: 'full' | 'partial' | 'none';
    segments: number;
}

interface ClassificationLike {
    class: string;
    source: string;
    phraseHeadOf?: string[];
}

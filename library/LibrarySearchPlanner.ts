// ============================================================================
//  LibrarySearchPlanner.ts — [Спринт 1 §10.2 / P0-b / шаг 2 архитектуры §8]
//  S0.5 Планировщик: rare-first перепланирование body-поиска.
//
//  Новый блок ПОСЛЕ S0 (buildConcepts), ДО каскада. Вход: Concept[]; выход:
//  Plan { driver, R, R_hard, R_soft, minConcepts, anchorHint, coldStart }.
//
//  Формулы (§10.2 дословно):
//    R        = { c ∈ concepts : ∃ t ∈ c.terms, |t| ≥ 3 }      — обязательное
//               множество (все слова запроса, R1: main задаёт точку входа
//               только для скоринга, не для допуска)
//    r(c)     = df(c) / N_corpus — доля страниц корпуса с концептом
//    driver   = argmin_{c ∈ R} r(c); тай-брейк: class-приоритет
//               species > nosology > drug > entity > laboratory > anatomy >
//               subsubject > procedure; затем длиннейший алиас; затем
//               лексикографически
//    R_soft   = { c ∈ R : class(c) ∈ {subsubject, intent} ∧ r(c) > 0.5 }
//               («терапия»-класс: частые слова-интенты — §10.5)
//    R_hard   = R \ R_soft
//    minConcepts = |R_hard|                                       — арбитр
//               допуска (вместо mainCount)
//    anchorHint = концепт с max class-приоритетом ∈ R_hard (заголовочные
//               бусты; «main» сегодня)
//    coldStart = N_corpus = 0 ∨ df неизвестен ∀c → драйвер по
//               class-приоритету (как сегодня); источник выбора — в трейс
//               (шаг 10: наблюдаемость).
//
//  Несловарный терм (§10.6): df неизвестен → r̂(c) = min r среди
//  индексированных термов с тем же стем-префиксом; окрестности нет →
//  r̂ = 0, концепт помечается unindexed — кандидат в драйверы ТОЛЬКО после
//  исчерпания словарных (опечатка не должна стать точкой входа).
//
//  ЧИСТАЯ функция (только арифметика над концептами и снимком dfCorpus) —
//  тестируется отдельно (GoldenRunner, приёмка §12.2 «deep без main» /
//  «unindexed-драйвер»).
// ============================================================================

import { dfCorpusEffective } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';

/** Приоритет классов для тай-брейка драйвера и anchorHint (§10.2). */
const CLASS_PRIORITY: ReadonlyArray<string> = [
    'species', 'nosology', 'drug', 'entity', 'laboratory',
    'anatomy', 'subsubject', 'procedure',
];

/** Классы soft-концептов (§10.5: «терапия»-слова не сужают, а помечаются). */
const SOFT_CLASSES: ReadonlySet<string> = new Set(['subsubject', 'intent']);

/** Порог «сверхчастого» soft-решения (§10.5: r(c) > 0.5). */
const SOFT_R_THRESHOLD = 0.5;

/** Роль концепта в плане. */
export interface PlannedConcept {
    /** Исходный концепт S0. */
    concept: Concept;
    /** Индекс в исходном массиве concepts (прокидывается в движки). */
    idx: number;
    /** r(c) (оценка r̂ для unindexed — см. unindexed). */
    r: number;
    /** Терм вне индекса: df неизвестен (r̂ по стем-окрестности или 0). */
    unindexed: boolean;
    /** Soft-концепт: class ∈ {subsubject, intent} ∧ r > 0,5. */
    soft: boolean;
}

/** План поиска S0.5 (§10.2). */
export interface SearchPlan {
    /** Обязательное множество R (все концепты с термами ≥ 3 симв.). */
    R: PlannedConcept[];
    /** Обязательное жёсткое подмножество R_hard = R \ R_soft. */
    R_hard: PlannedConcept[];
    /** Soft-подмножество (частые интенты — проверяются в скоринге). */
    R_soft: PlannedConcept[];
    /** Драйвер: argmin r (или class-приоритет при coldStart). */
    driver: PlannedConcept | null;
    /** Арбитр допуска: minConcepts = |R_hard|. */
    minConcepts: number;
    /** Якорь заголовочных бустов (max class-приоритет ∈ R_hard). */
    anchorHint: PlannedConcept | null;
    /** true — статистики нет, драйвер по class-эвристике (источник — трейс). */
    coldStart: boolean;
    /** Термы поиска каскада Pass 1: { термы driver } ∪ { термы R_hard } (§10.3
     *  стадия 2; species больше не выбрасывается — R1). */
    phase1SearchTerms: string[];
}

/** Доля страниц корпуса с концептом: df = |∪ постинг-листов алиасов| (min по
 *  наблюдениям алиасов — редчайшее; стем-окрестность для unindexed §10.6). */
function conceptR(
    concept: Concept,
    df: ReadonlyMap<string, number>,
    corpusPages: number,
): { r: number; unindexed: boolean } {
    if (corpusPages <= 0 || df.size === 0) return { r: 0, unindexed: true };
    let best: number | undefined;
    for (const term of concept.terms) {
        const tl = term.toLowerCase();
        if (tl.length < 3) continue;
        const d = dfCorpusEffective(df, tl);
        if (d > 0) {
            const rr = d / corpusPages;
            if (best === undefined || rr < best) best = rr;
        }
    }
    if (best !== undefined) return { r: best, unindexed: false };
    // [§10.6] Стем-окрестность: минимальный r среди индексированных термов с
    // тем же стем-префиксом (панкреатэктомия → панкреат*). Окрестности нет →
    // r̂ = 0 + unindexed-флаг (не драйвер).
    let neighborhood: number | undefined;
    for (const term of concept.terms) {
        const tl = term.toLowerCase();
        if (tl.length < 6) continue;
        const stem = tl.slice(0, -2);
        if (stem.length < 4) continue;
        for (const [key, d] of df) {
            if (d <= 0) continue;
            if (key.startsWith(stem)) {
                const rr = d / corpusPages;
                if (neighborhood === undefined || rr < neighborhood) neighborhood = rr;
            }
        }
    }
    return neighborhood !== undefined
        ? { r: neighborhood, unindexed: false }
        : { r: 0, unindexed: true };
}

/** Тай-брейк драйвера (§10.2): class-приоритет → длиннейший алиас → лексика. */
function classPriority(cls: string): number {
    const i = CLASS_PRIORITY.indexOf(cls);
    return i === -1 ? CLASS_PRIORITY.length : i;
}

/**
 * S0.5 Планировщик: построить план rare-first по концептам S0 и снимку
 * dfCorpus (P0-a KH-2 — пререквизит: пороги 0,25/0,6 не дрейфуют).
 *
 * @param concepts  Концепты S0 (buildConcepts).
 * @param dfCorpus  Снимок getDfCorpus() ({df, corpusPages} | null — coldStart).
 */
export function buildSearchPlan(
    concepts: ReadonlyArray<Concept>,
    dfCorpus: { df: ReadonlyMap<string, number>; corpusPages: number } | null,
): SearchPlan {
    const corpusPages = dfCorpus?.corpusPages ?? 0;
    const df = dfCorpus?.df;

    // R = концепты с термами ≥ 3 символов (§10.2).
    const R: PlannedConcept[] = [];
    for (let i = 0; i < concepts.length; i++) {
        const c = concepts[i];
        if (!c.terms.some(t => t.length >= 3)) continue;
        const { r, unindexed } = df ? conceptR(c, df, corpusPages) : { r: 0, unindexed: true };
        const soft = SOFT_CLASSES.has(String(c.class)) && r > SOFT_R_THRESHOLD;
        R.push({ concept: c, idx: i, r, unindexed, soft });
    }

    const R_hard = R.filter(p => !p.soft);
    const R_soft = R.filter(p => p.soft);

    // coldStart (§10.2): N_corpus = 0 ∨ df неизвестен ∀c → драйвер по
    // class-приоритету (как сегодня); источник выбора — трейс вызывателя.
    const anyIndexed = R.some(p => !p.unindexed);
    const coldStart = corpusPages <= 0 || !anyIndexed;

    // driver = argmin r; unindexed (r̂=0 без окрестности) допускается к
    // драйверству ТОЛЬКО после исчерпания словарных (§10.6); тай-брейк —
    // class-приоритет, затем длиннейший алиас, затем лексикографически.
    let driver: PlannedConcept | null = null;
    const candidates = R.slice();
    candidates.sort((a, b) => {
        // 1) словарные выше unindexed-без-окрестности (r̂=0 фиктивен)
        if (a.unindexed !== b.unindexed) return a.unindexed ? 1 : -1;
        // 2) argmin r
        if (a.r !== b.r) return a.r - b.r;
        // 3) тай-брейк: class-приоритет
        const pa = classPriority(String(a.concept.class));
        const pb = classPriority(String(b.concept.class));
        if (pa !== pb) return pa - pb;
        // 4) длиннейший алиас
        const la = Math.max(...a.concept.terms.map(t => t.length), 0);
        const lb = Math.max(...b.concept.terms.map(t => t.length), 0);
        if (la !== lb) return lb - la;
        // 5) лексикографически
        return String(a.concept.source).localeCompare(String(b.concept.source));
    });
    driver = candidates[0] ?? null;
    if (coldStart && driver) {
        // coldStart: class-эвристика ВМЕСТО argmin (r лжёт — статистики нет);
        // сортировка выше уже даёт class-приоритет при равных r=0.
        const byPriority = R.slice().sort((a, b) => {
            const pa = classPriority(String(a.concept.class));
            const pb = classPriority(String(b.concept.class));
            if (pa !== pb) return pa - pb;
            return String(a.concept.source).localeCompare(String(b.concept.source));
        });
        driver = byPriority[0] ?? null;
    }

    // anchorHint: max class-приоритет ∈ R_hard (заголовочные бусты, «main»).
    const anchorHint = R_hard.length > 0
        ? R_hard.slice().sort((a, b) =>
            classPriority(String(a.concept.class)) - classPriority(String(b.concept.class)))[0]
        : null;

    // phase1SearchTerms (§10.3 стадия 2): термы driver ∪ термы R_hard —
    // species НЕ выбрасывается (R1: вид-драйвер сам возглавляет поиск).
    const terms = new Set<string>();
    if (driver) {
        for (const t of driver.concept.terms) {
            if (t.length >= 3) terms.add(t.toLowerCase());
        }
    }
    for (const p of R_hard) {
        for (const t of p.concept.terms) {
            if (t.length >= 3) terms.add(t.toLowerCase());
        }
    }

    return {
        R,
        R_hard,
        R_soft,
        driver,
        minConcepts: R_hard.length,
        anchorHint,
        coldStart,
        phase1SearchTerms: [...terms],
    };
}

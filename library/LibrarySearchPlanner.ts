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
//    driver   = argmin_{c ∈ R_hard} r(c); тай-брейк: class-приоритет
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
//  DF unions aliases and inflection postings per file; references are excluded.
//  Unindexed terms stay unknown and rank after indexed drivers. Phrase DF uses
//  co-occurrence candidates; exact phrase verification remains a separate stage.
// ============================================================================

import { detectIntentConcepts } from '../concepts/IntentResolver';
import { foldYo, searchAliasCount } from '../TextUtils';
import { conceptFrequency, type CorpusStatistics } from './SearchStatistics';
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
    id: string;
    /** Исходный концепт S0. */
    concept: Concept;
    /** Индекс в исходном массиве concepts (прокидывается в движки). */
    idx: number;
    /** r(c); unindexed concepts have r=0, not evidence of rarity. */
    r: number;
    /** Терм вне индекса: df неизвестен. */
    unindexed: boolean;
    /** A ranking signal that is not separate evidence required by the query. */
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
    /** Flat OR-provider seed: aliases of one driver, not a union of query constraints. */
    phase1SearchTerms: string[];
}

/** Short tokens participate only when the dictionary explicitly marks an acronym. */
export function isSearchableConceptTerm(concept: { abbreviations?: readonly string[] }, term: string): boolean {
    const value = foldYo(String(term ?? '').trim().toLowerCase());
    if (value.length >= 3) return true;
    return value.length >= 2 && (concept.abbreviations ?? []).some(a => foldYo(a.trim().toLowerCase()) === value);
}

/** Stable semantic identity; plans do not depend on object identity. */
export function searchConceptId(concept: Concept): string {
    return JSON.stringify([
        foldYo(concept.source.toLowerCase()), concept.class, concept.isMain === true,
        concept.isImplicit === true, concept.isPhraseFragment === true,
        [...(concept.abbreviations ?? [])].sort(),
        [...new Set(concept.terms.map(t => foldYo(t.toLowerCase().trim())))].sort(),
        [...new Set((concept.synonyms ?? []).map(t => foldYo(t.toLowerCase().trim())))].sort(),
        [...new Set((concept.retrievalAliases ?? []).map(t => foldYo(t.toLowerCase().trim())))].sort(),
    ]);
}

export function planMatchesConcepts(plan: SearchPlan, concepts: readonly Concept[]): boolean {
    return plan.R.length === concepts.filter(c => c.terms.some(t => isSearchableConceptTerm(c, t))).length
        && plan.R.every(p => concepts[p.idx] && p.id === searchConceptId(concepts[p.idx]));
}

/** A named diagnosis may already express an anatomy phrase through its own dictionary entry. */
function isDictionaryEmbeddedAnatomy(anatomy: Concept, concepts: readonly Concept[]): boolean {
    if (anatomy.class !== 'anatomy' || anatomy.isMain === true) return false;
    const phrases = [...new Set([anatomy.source, ...anatomy.terms, ...(anatomy.synonyms ?? [])])]
        .filter(term => term.trim().split(/\s+/u).length > 1);
    if (!phrases.length) return false;
    return concepts.some(main => {
        if (main.isMain !== true || main.class !== 'nosology') return false;
        const declaresAnatomy = main.parents?.some(parent => phrases.some(phrase =>
            foldYo(parent.trim().toLowerCase()) === foldYo(phrase.trim().toLowerCase())));
        const dictionaryTerms = [...main.terms, ...(main.synonyms ?? [])]
            .filter(term => term.toLowerCase().trim() !== main.source.toLowerCase().trim());
        if (declaresAnatomy) dictionaryTerms.push(main.source);
        return dictionaryTerms.some(diagnosis => phrases.some(phrase => searchAliasCount(diagnosis, phrase, [], 1) > 0));
    });
}

function conceptR(concept: Concept, stats: CorpusStatistics | null): { r: number; unindexed: boolean } {
    if (!stats || stats.corpusPages <= 0) return { r: 0, unindexed: true };
    const df = conceptFrequency(concept.terms, stats);
    return df > 0
        ? { r: Math.min(1, df / stats.corpusPages), unindexed: false }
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
    dfCorpus: CorpusStatistics | null,
): SearchPlan {
    const corpusPages = dfCorpus?.corpusPages ?? 0;

    // R = концепты с термами ≥ 3 символов (§10.2).
    const hasSubject = concepts.some(c => (c.isMain === true || c.class === 'procedure')
        && !SOFT_CLASSES.has(String(c.class)) && !detectIntentConcepts(c.source).length);
    // An explicit main subject makes detected intent a ranking preference, not
    // a second disease. Reuse the intent resolver, including dictionary-misclassified words.
    const isIntent = (c: Concept) => c.isMain !== true &&
        (c.class === 'subsubject' || c.isImplicit === true || detectIntentConcepts(c.source).length > 0);
    const R: PlannedConcept[] = [];
    for (let i = 0; i < concepts.length; i++) {
        const c = concepts[i];
        if (!c.terms.some(t => isSearchableConceptTerm(c, t))) continue;
        const { r, unindexed } = conceptR(c, dfCorpus);
        // The enclosing phrase already requires these words together.
        const soft = c.isPhraseFragment === true
            || isDictionaryEmbeddedAnatomy(c, concepts)
            || (hasSubject && isIntent(c))
            || (SOFT_CLASSES.has(String(c.class)) && r > SOFT_R_THRESHOLD);
        R.push({ concept: c, id: searchConceptId(c), idx: i, r, unindexed, soft });
    }

    const R_hard = R.filter(p => !p.soft);
    const R_soft = R.filter(p => p.soft);

    // coldStart (§10.2): N_corpus = 0 ∨ df неизвестен ∀c → драйвер по
    // class-приоритету (как сегодня); источник выбора — трейс вызывателя.
    const anyIndexed = R_hard.some(p => !p.unindexed);
    const coldStart = corpusPages <= 0 || !anyIndexed;

    // driver = argmin r; unindexed (r̂=0 без окрестности) допускается к
    // драйверству ТОЛЬКО после исчерпания словарных (§10.6); тай-брейк —
    // class-приоритет, затем длиннейший алиас, затем лексикографически.
    let driver: PlannedConcept | null = null;
    const candidates = R_hard.slice();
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
        const byPriority = R_hard.slice().sort((a, b) => {
            // With no measured rarity, a broad context word must not displace
            // an explicit main nosology merely because of class priority.
            const mainOrder = Number(b.concept.isMain === true) - Number(a.concept.isMain === true);
            if (mainOrder) return mainOrder;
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

    // A flat term list is an OR query. Additional concepts remain in R/R_hard
    // for verification; their aliases must not independently broaden retrieval.
    // Body/index verification may be rare-first, but a title provider must start
    // from the topic. Otherwise adding an indexed modifier changes the entire
    // retrieved pool (and loses chapters whose translation contains that modifier).
    const topic = R.find(p => p.concept.isMain === true && !p.soft && p.concept.class !== 'species')
        ?? R.find(p => p.concept.class === 'procedure' && !p.soft);
    const seed = topic ?? driver ?? anchorHint ?? R.find(p => !p.concept.isPhraseFragment) ?? null;
    const terms = new Set((seed ? [
        seed.concept.source, ...seed.concept.terms, ...(seed.concept.synonyms ?? []),
        ...(seed.concept.retrievalAliases ?? []),
    ].filter(t => isSearchableConceptTerm(seed.concept, t)) : []).map(t => t.toLowerCase()));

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

/** Statistics are optional: a failed provider must not break a new query scope. */
export function buildSearchPlanFromProvider(
    concepts: readonly Concept[], provider: () => CorpusStatistics | null | undefined,
): SearchPlan {
    let stats: CorpusStatistics | null = null;
    try { stats = provider() ?? null; } catch { /* cold-start remains a valid plan */ }
    return buildSearchPlan(concepts, stats);
}

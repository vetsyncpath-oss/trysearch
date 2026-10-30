import { searchAliasCount } from '../TextUtils';
import { conceptFrequency, type CorpusStatistics } from './SearchStatistics';
// ============================================================================
//  LibraryBodySearchScoring.ts — [Ф2b / REWORK] Концентрационный скоринг
//  body-конвейера за флагом deepSearchConcentrationMode.
//
//  Спека: audit-chat5-implementation-spec.md §4 (формулы S5 — финальные),
//  решения Р2-3+1 (CD-шкала + корпусный df), Р3-1 (чистый CD), Р4-2 (окно
//  резолва [L, L+2]), Р5-3 (REFERENCES — пометка, не штраф), Р6-3 (без
//  видовых бустов/штрафов), Р9-2 (main жёстко + ε-сглаженный additional).
//
//  Формулы (1:1 эмуляции scripts/sim_multibook.py, варианты V2/V7):
//    CD(p) = gmean_main(d_c) × gmean_add(d_a + ε_a) × ln(1 + Σ_c TF_c)
//      d_c = TF_c(p) / len_p_КБ            — плотность, стем-подсчёт;
//      TF_c = max по алиасам концепта (wbCountStem: точные + стем ≥6,
//             фразовые иглы — окна; движковая семантика без изменений);
//      gmean_add по additional, НЕ исключённым антишумом (dfCorpus/
//      corpusPages > 0.6 → концепт ≈ фоновый, сигнала нет);
//      n_add = 0 → множитель 1 (пустое произведение);
//      ref-множителя НЕТ (Р5-3).
//    G(глава) = max_{p∈глава} CD(p) × (1 + ln(1 + coPages)),  coPages ≤ 10.
//
//  ε-веса (§4, исправление против предложения: значения в единицах
//  плотности, развёрнуты — меньшая ε = сильнее обязательность):
//    species 0.3 (сильнейшая), anatomy 0.5, procedure 0.5, прочие 0.5.
//  Масштаб: типичная релевантная плотность 1–8/КБ — отсутствие species
//  оставляет 0.3 против ~2 (штраф ~4–7×, не приговор).
//
//  PURE-ДИСЦИПЛИНА (как LibraryShelfFinalizer): без состояния и без
//  зависимостей от obsidian/app; снапшот dfCorpus передаётся параметром.
//  Потребители: BodySearchCache.searchInFiles (CD по кандидатным
//  страницам), LibraryBodyContour.bodyBuildShelf (G, окно резолва),
//  LibraryOutlineIndex.resolveConcentrationChapterForPdfPage (окно).
// ============================================================================

import { wbCountStem } from '../TextUtils';

// ============================================================================
//  Константы
// ============================================================================

/** ε-вес класса additional-концепта («кредит отсутствия», вхождений/КБ). */
export const CD_EPSILON_BY_CLASS: Readonly<Record<string, number>> = {
    species: 0.3,   // Р9-2: сильнейшая обязательность из классов
    anatomy: 0.5,
    procedure: 0.5,
};
/** ε для классов вне CD_EPSILON_BY_CLASS (generic/nosology/drug/…). */
export const CD_EPSILON_DEFAULT = 0.5;

/** Антишум additional: концепт с dfCorpus/corpusPages > 0.6 исключается из
 *  ε-gmean (плотность ≈ фоновая, сигнала нет — §2 спеки, Р2-1). «собака»
 *  ≈ 0.3 — не задевается; видовой логики нет (Р6-3). */
export const CD_ANTI_NOISE_DF_RATIO = 0.6;

/** Кап coPages-усилителя G (§4: coPages ≤ 10). */
export const CD_CO_PAGES_CAP = 10;

/** Максимальный TF одного концепта на странице (движковый кап wbCountStem —
 *  семантика 1:1 с BM25-каналом; насыщение сверхчастых страниц). */
export const CD_TF_CAP = 25;

// ============================================================================
//  Типы
// ============================================================================

/** Минимальный контракт концепта для CD (подмножество Concept). */
export interface CdConceptLike {
    abbreviations?: string[];
    terms: string[];
    isMain?: boolean;
    class?: string;
}

/** Снапшот корпусного df (BodySearchCache.getDfCorpus); fail-open: null. */
export interface CdDfCorpusSnapshot extends CorpusStatistics {}

/** Результат CD-оценки страницы (диагностика + скор). */
export interface CdPageScore {
    /** CD(p) — итоговый скор страницы. */
    cd: number;
    /** Длина страницы в КБ (плотность = TF/КБ). */
    lenKb: number;
    /** Σ TF по main-концептам (аргумент ln-множителя). */
    mainTfSum: number;
    /** Число additional-концептов, исключённых антишумом. */
    addNoiseExcluded: number;
}

/** Глава L-уровня для концентрационного резолва (Р4-2). */
export interface ConcentrationChapter {
    /** Первая страница L-секции. */
    from: number;
    /** Последняя страница L-секции (до следующего заголовка уровня ≤ L). */
    to: number;
    /** Last full page before the next chapter; absent for an estimated end. */
    evidenceTo?: number;
    /** Заголовок L-секции (подзаголовок записи — chapterTitle). */
    chapterTitle: string;
    /** Заголовок записи: ближайшая пилюля окна [L, L+2] (Р4-2). */
    resolvedTopic: string;
    /** Уровень пилюли, давшей resolvedTopic (диагностика). */
    resolvedLevel: number;
}

// ============================================================================
//  CD страницы (§4-3)
// ============================================================================

/** ε-вес концепта по классу. */
export function cdEpsilonFor(conceptClass: string | undefined): number {
    return CD_EPSILON_BY_CLASS[conceptClass ?? ''] ?? CD_EPSILON_DEFAULT;
}

/**
 * CD-оценка страницы: gmean_main(плотностей main) × gmean_add(плотность +
 * ε additional) × ln(1 + Σ TF_main).
 *
 * Контракт вызова: страница УЖЕ прошла soft-AND фильтр (passesBodyConcept
 * Filter — все main присутствуют); функция не фильтрует, только оценивает.
 * Страница без main (edge: запрос из одних additional) → main-множитель 1
 * (пустое произведение), CD = gmean_add × ln(1 + 0) = 0 — осмысленно:
 * концентрации main нет, сортировка по additional-близости (деградация).
 *
 * Плотности < 1e-9 клампятся (паритет эмулятора cd_score: gmean не зануляется
 * одним нулевым концептом — устойчивость к пропускам стем-матчера).
 *
 * @param textLower  Текст страницы (combined ru+en, lowercase) — тот же,
 *                   что получает scorePage (BM25): единая база плотностей.
 * @param concepts   Концепты запроса (main + additional).
 * @param dfc        Снапшок dfCorpus (антишум additional); null/undefined —
 *                   fail-open (ничего не исключается).
 */
export function concentrationPageScore(
    textLower: string,
    concepts: readonly CdConceptLike[],
    dfc?: CdDfCorpusSnapshot | null,
): CdPageScore {
    const lenKb = Math.max(1, textLower.length) / 1000;
    let mainTfSum = 0;
    let mainGmean = 1;
    let mainCount = 0;
    let addProduct = 1;
    let addCount = 0;
    let addNoiseExcluded = 0;

    for (const c of concepts ?? []) {
        // TF концепта = max по алиасам (движковый паритет: BM25 scorePage
        // считает TF так же — фразовые иглы внутри wbCountStem).
        let tf = 0;
        for (const alias of c.terms ?? []) {
            const a = String(alias ?? '').toLowerCase();
            if (!a || a.length < 3) continue;
            const t = searchAliasCount(textLower, a, c.abbreviations, CD_TF_CAP);
            if (t > tf) tf = t;
        }

        if (c.isMain === true) {
            mainCount++;
            mainTfSum += tf;
            // gmean_main: произведение плотностей (кламп 1e-9 — паритет
            // эмулятора), корень в конце.
            mainGmean *= Math.max((tf / lenKb), 1e-9);
        } else {
            // Антишум: max-dfRatio по алиасам > 0.6 → концепт фоновый,
            // из ε-gmean исключается (n_add уменьшается — множитель честно
            // пересчитывается по оставшимся).
            if (dfc && dfc.corpusPages > 0) {
                const maxRatio = conceptFrequency(c.terms ?? [], dfc) / dfc.corpusPages;
                if (maxRatio > CD_ANTI_NOISE_DF_RATIO) {
                    addNoiseExcluded++;
                    continue;
                }
            }
            addCount++;
            // d_a + ε_a: присутствующий концепт — своя плотность (TF>0
            // доминирует над ε), отсутствующий — «кредит отсутствия».
            addProduct *= (tf / lenKb) + cdEpsilonFor(c.class);
        }
    }

    if (mainCount > 0) mainGmean = Math.pow(mainGmean, 1 / mainCount);
    const addGmean = addCount > 0 ? Math.pow(addProduct, 1 / addCount) : 1;

    return {
        cd: mainGmean * addGmean * Math.log(1 + mainTfSum),
        lenKb,
        mainTfSum,
        addNoiseExcluded,
    };
}

// ============================================================================
//  G главы (§4-4)
// ============================================================================

/**
 * Агрегат главы: G = max CD × (1 + ln(1 + coPages)), coPages ≤ 10
 * (эмулятор V7: b × (1 + ln(1 + h))). coPages — число СОВПАВШИХ страниц
 * главы (кандидатных, прошедших soft-AND), семантика pageHits.
 */
export function chapterAggregateG(bestCd: number, coPages: number): number {
    // NaN-гвард (паритет финализатора FIX P1-6): не-конечный coPages → 0,
    // не-конечный bestCd → 0 — инвариант шкалы [0.01, 100] держится.
    const co = Number.isFinite(coPages)
        ? Math.max(0, Math.min(CD_CO_PAGES_CAP, Math.floor(coPages)))
        : 0;
    const cd = Number.isFinite(bestCd) ? bestCd : 0;
    return cd * (1 + Math.log(1 + co));
}

// ============================================================================
//  Окно резолва [L, L+2] (§4-6, Р4-2)
// ============================================================================

/**
 * Резолв L-главы и заголовка выдачи для якоря (страницы).
 *
 * L-секция: последний заголовок уровня РОВНО L со страницей ≤ anchor;
 * конец — следующий заголовок уровня ≤ L (крупнее или равный). Деградация:
 * до якоря нет заголовка уровня L (якорь в преамбуле части) — объемлющий
 * заголовок уровня < L (крупнее); нет и его — null (псевдо-глава файла,
 * §4-4: файл-статья без outline = псевдо-глава).
 *
 * resolvedTopic (заголовок записи, Р4-2): ближайшая к якорю (на ней или
 * перед ней) пилюля уровня из [L, L+2] — суб-секция точнее отвечает
 * запросу («Rabbits» внутри VETHEMA Ch 19). Если пилюль окна до якоря нет
 * (fallback-секция крупнее L) — заголовок L-секции (= chapterTitle).
 *
 * @param headings   Заголовки outline ({level, heading, page}; page == null
 *                   игнорируются — без викилинка нет привязки к странице).
 * @param anchorPage Страница-якорь (лучшая CD-страница главы).
 * @param L          Главный уровень книги (computeChapterLevel, 3..6).
 * @returns          Секция + заголовки или null (псевдо-глава).
 */
export function resolveConcentrationChapter(
    headings: ReadonlyArray<{ level: number; heading: string; page: number | null | undefined }>,
    anchorPage: number,
    L: number,
): ConcentrationChapter | null {
    if (!Array.isArray(headings) || headings.length === 0) return null;
    if (!Number.isFinite(anchorPage) || anchorPage < 1) return null;
    const lvl = Math.max(1, Math.min(6, Math.floor(L)));

    const withPages = headings
        .filter(h => h && typeof h.level === 'number' && Number.isFinite(h.page as number))
        .slice()
        .sort((a, b) => (a.page as number) - (b.page as number));
    if (withPages.length === 0) return null;

    // L-секция: последний заголовок уровня ровно L до якоря.
    let sectionIdx = -1;
    for (let i = withPages.length - 1; i >= 0; i--) {
        const h = withPages[i];
        if ((h.page as number) > anchorPage) continue;
        if (h.level === lvl) { sectionIdx = i; break; }
    }
    // Деградация: до якоря нет L-заголовка — объемлющий более крупный
    // (уровень < L). Осознанное расширение буквы спеки («объемлющая пилюля
    // уровня L» недостижима, если L-заголовков до якоря нет вовсе) — закрывает
    // преамбулы частей; chapterFrom/To честно объемлют якорь.
    if (sectionIdx < 0) {
        for (let i = withPages.length - 1; i >= 0; i--) {
            const h = withPages[i];
            if ((h.page as number) > anchorPage) continue;
            if (h.level < lvl) { sectionIdx = i; break; }
        }
    }
    if (sectionIdx < 0) return null; // псевдо-глава (§4-4)

    const section = withPages[sectionIdx];
    const from = section.page as number;
    // Конец секции: страница СЛЕДУЮЩЕГО заголовка уровня ≤ lvl, ВКЛЮЧИТЕЛЬНО —
    // паритет resolveOutlineFromPaths (следующий заголовок часто начинается в
    // СЕРЕДИНЕ страницы: верх принадлежит текущей секции; заголовки на той же
    // странице и викилинки назад пропускаются). Нет следующего — from + 30
    // (legacy-fallback тонкого индекса, границы загрузки wholeChapterMode).
    // [TASK 16 / F6 — AUDIT M-2] Фолбэк-окно не выходит за последнюю
    // известную страницу книги (мин(from+30, lastKnownPage)).
    let to: number | null = null;
    for (let i = sectionIdx + 1; i < withPages.length; i++) {
        const h = withPages[i];
        if (h.level > lvl) continue;
        if ((h.page as number) <= from) continue; // та же страница / назад
        to = h.page as number;
        break;
    }
    // A page-only anchor cannot disambiguate multiple peer sections on one page.
    // Do not certify all text on that page as evidence for the last peer.
    const ambiguousStart = withPages.filter(h => h.page === from && h.level === section.level).length > 1;
    const evidenceTo = to == null || ambiguousStart ? undefined : to - 1;
    const lastKnownPage = withPages[withPages.length - 1].page as number;
    if (to == null || to < from) to = Math.max(from, Math.min(from + 30, lastKnownPage));
    if (to < anchorPage) to = anchorPage; // якорь всегда внутри (страховка)

    const chapterTitle = String(section.heading ?? '').trim() || `Стр. ${from}`;

    // Окно [L, L+2]: ближайшая пилюля уровня из окна на/перед якорем.
    let resolvedIdx = -1;
    for (let i = withPages.length - 1; i >= 0; i--) {
        const h = withPages[i];
        if ((h.page as number) > anchorPage) continue;
        if (h.level >= lvl && h.level <= lvl + 2) { resolvedIdx = i; break; }
    }
    // Пилюль окна нет (fallback-секция крупнее) — заголовок секции.
    const resolved = resolvedIdx >= 0 ? withPages[resolvedIdx] : section;
    const resolvedTopic = String(resolved.heading ?? '').trim() || chapterTitle;

    return {
        from,
        to,
        evidenceTo,
        chapterTitle,
        resolvedTopic,
        resolvedLevel: resolved.level,
    };
}

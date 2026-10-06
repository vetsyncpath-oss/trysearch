// LibraryShelfFinalizer.ts — единая шкала полки: [0.01, 100].
//
// Каналы поиска считают скоры в разных несоизмеримых шкалах (каскад —
// мультипликативный, body — BM25-подобный и т.п.). Перед слиянием в полку
// каждый канал нормализуется к одной шкале: лучший в партии = 100,
// остальные — пропорционально; floor 0.01.
//
// Точки вызова finalizeShelfScores:
//   cascade   — LibraryCandidateCollector.collectCoverageFilter;
//   body      — LibraryBodyContour.bodyBuildShelf;
//   obsidian  — LibraryObsidianFallback.obsidianBuildResult;
//   explosion — LibraryExtendedPass (runExtendedPassCore и
//               runQueryFallbackChain) — до слияния с каскадными и до
//               сортировки.
//   Parents-раунд финализацию не вызывает: его кандидаты уже нормализованы
//   полным циклом collectCandidates (см. runExtendedPassCore).
//
// INVARIANT (регрессионный датчик GoldenRunner.scaleCheck):
//   ∀ score ∈ полка/кандидаты: 0.01 ≤ score ≤ 100.
//
// PURE-ДИСЦИПЛИНА: без состояния и без зависимостей от obsidian/app —
// только арифметика над массивами.

/** Границы единой шкалы полки. */
export const SHELF_SCORE_FLOOR = 0.01;
export const SHELF_SCORE_MAX = 100;

/**
 * Происхождение скоров записи полки/кандидата — для диагностики: по метке
 * видно, какой канал протёк сырыми баллами. 'mixed' — полка, собранная из
 * ≥2 каналов (зарезервировано; каналы нормализуются по отдельности до
 * слияния).
 */
export type ShelfScoreOrigin =
    | 'cascade'    // мультипликативный каскад (collectCoverageFilter)
    | 'body'       // body-полка (BM25 × domain-буст)
    | 'obsidian'   // Obsidian-fallback (концепты×10 + термины)
    | 'explosion'  // расширенный пасс (40+25p+20·present+3·min(pages,5) / verificationScore × thematic; [FIX P3-1] док-синхрон)
    | 'mixed';     // слияние каналов (зарезервировано)

/** Минимальный контракт записи, понимаемой нормализатором. */
export interface ShelfScorable {
    score: number;
    /** Сырой балл ДО нормализации. */
    rawScore?: number;
    /** Метка канала-источника (проставляется нормализатором). */
    scoreOrigin?: ShelfScoreOrigin;
}

/**
 * Финализация партии записей: нормализация к [0.01, 100] + origin-метка.
 * In-place (массивы кандидатов/полки переиспользуются вызывающим кодом),
 * возвращает тот же массив для chaining.
 *
 * Семантика max — raw-first: max(rawScore ?? score). У кандидатов каскада
 * и explosion поля rawScore нет → max по score.
 *
 * [KC-2 / P0-c / R5] Идемпотентность: пересчёт всегда идёт от СЫРОГО скора
 * (base = rawScore ?? score), результат клампится Math.min(100, ·) —
 * повторный вызов на партии — no-op по значениям (до фикта base брался
 * от уже нормализованного e.score → 100/rawMax×100 = 142,86 > 100, E8).
 * Инвариант 1 (шкала [0.01, 100]) держится при любом входе и любом
 * числе вызовов.
 *
 * @param opts.stashRawScore  сохранить исходный скор в rawScore, если тот
 *   ещё не проставлен (сегодня ставится для body и explosion; obsidian
 *   проставляет rawScore при построении полки; каскад не пишет по
 *   контракту типа — evidence-декомпозиция в ScoredCandidateData).
 */
export function finalizeShelfScores<T extends ShelfScorable>(
    entries: T[],
    origin: ShelfScoreOrigin,
    opts: { stashRawScore?: boolean } = {},
): T[] {
    if (entries.length === 0) return entries;
    // [FIX P1-6/C1.3-real / OVERHAUL] NaN-гвард: раньше один NaN в партии
    // отравлял max (Math.max(NaN) = NaN) → «max > 0» = false → нормализация
    // всей партии пропускалась, NaN-скоры протекали на полку мимо инварианта
    // [0.01, 100]. Теперь max считается только по конечным raw-скорам, а
    // не-конечные score-поля партии приводятся к floor — инвариант держится
    // при любом входе (см. INVARIANT в шапке файла).
    let max = 0;
    for (const e of entries) {
        const raw = e.rawScore ?? e.score;
        if (Number.isFinite(raw) && raw > max) max = raw;
    }
    if (max > 0) {
        for (const e of entries) {
            if (opts.stashRawScore === true && e.rawScore === undefined) {
                e.rawScore = e.score;
            }
            // [KC-2 / P0-c / R5] base — ВСЕГДА сырой скор (rawScore ?? score),
            // НЕ e.score: после первой нормализации e.score уже в [0.01,100],
            // и повторный пересчёт от него давал 142,86 (E8/T1). С базой от
            // raw повторный вызов — no-op; верхняя клампа — страховка
            // смешанных партий (base ≤ max по построению, но инвариант 1
            // не должен зависеть от этого рассуждения).
            const baseRaw = e.rawScore ?? e.score;
            const base = Number.isFinite(baseRaw) ? baseRaw : 0;
            e.score = Math.min(SHELF_SCORE_MAX, Math.max(SHELF_SCORE_FLOOR, (base / max) * SHELF_SCORE_MAX));
        }
    } else {
        // Нулевая/непригодная партия: pass-through с приведением не-конечных
        // значений к floor — метка origin ставится всегда (диагностируемость).
        // [KC-2] клампа сверху и здесь: pass-through не имеет права выпускать
        // score > 100 (инвариант 1).
        for (const e of entries) {
            if (!Number.isFinite(e.score) || e.score < SHELF_SCORE_FLOOR) {
                e.score = SHELF_SCORE_FLOOR;
            } else if (e.score > SHELF_SCORE_MAX) {
                e.score = SHELF_SCORE_MAX;
            }
        }
    }
    // Метка канала — всегда (и при pass-through: NaN/нулевые партии тоже
    // должны быть диагностируемы по происхождению).
    for (const e of entries) {
        e.scoreOrigin = origin;
    }
    return entries;
}

// ============================================================================
//  ChapterRoleMapper.ts — [Спринт 1 §11 / §6.6] Собственная градация
//  концептов ДЛЯ ГЛАВ (in-chapter), НЕ наследуемая от body search.
//
//  Принцип инверсии (§11.1): body-поиск ищет страницу среди всех книг —
//  нозология сильный якорь. In-chapter работает ВНУТРИ уже найденной главы:
//  тема главы задана заголовком (нозология почти всегда есть на каждой
//  странице главы и малоинформативна), а вид/анатомия/препарат — наоборот,
//  ДИСКРИМИНАТОРЫ внутри главы. Наследуются от body search ТОЛЬКО источник
//  концептов (S0) и dfCorpus (для драйвера); роли/веса/обязательность —
//  свои (§11.5 протокол границы).
//
//  Правила (таблица §11.2):
//    anchor  — алиас концепта стем-мэтчит заголовок главы → концепт «уже
//              найден самим фактом главы»: вес ×0.6, required снимается;
//    веса    — species ×1.5, anatomy ×1.3, drug/lab ×1.2, subsubject/
//              intent ×0.8, procedure ×1.0, nosology ×1.0 (вне заголовка);
//    required — species/anatomy/drug/laboratory (кроме anchor);
//              nosology — только НЕ в заголовке; subsubject/intent — soft;
//              procedure — soft при r > 0.5, иначе required;
//    driver  — argmin r по dfCorpus (редчайший словарный; §10.2 тай-брейк
//              не нужен — драйвер один, r известен), required.
//
//  ЧИСТАЯ функция (без зависимостей от obsidian/app): тестируется отдельно
//  (GoldenRunner, протокол наследования §11.5).
// ============================================================================

import { wbContainsStem, dfCorpusEffective } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';

/** Роль концепта внутри главы. */
export interface ChapterConceptRole {
    /** Исходный концепт S0 (термы/класс/флаги — без изменений). */
    concept: Concept;
    /** Алиас стем-мэтчит заголовок главы — «найден фактом главы». */
    anchor: boolean;
    /** Множитель веса BM25 концепта внутри главы (§11.2). */
    weightMultiplier: number;
    /** Обязательность присутствия на странице — критерий «найдено» (§11.3-6). */
    required: boolean;
    /** Доля страниц корпуса r = df/N (неизвестен — undefined; unindexed). */
    r: number | undefined;
}

/**
 * Дефолтная таблица весов классов В ГЛАВЕ (§11.2) — инверсия body-градации.
 * Переопределяется настройкой inChapterClassWeights (частично, по классам).
 */
export const DEFAULT_IN_CHAPTER_CLASS_WEIGHTS: Readonly<Record<string, number>> = {
    species: 1.5,      // главный дискриминатор
    anatomy: 1.3,      // дискриминатор
    drug: 1.2,         // дискриминатор
    laboratory: 1.2,   // дискриминатор
    entity: 1.2,       // дискриминатор (в таблице §11.2 не указан — паритет drug)
    nosology: 1.0,     // тема главы — понижается только через anchor (×0.6)
    procedure: 1.0,    // навигатор подраздела / дискриминатор
    subsubject: 0.8,   // навигатор подраздела — не фильтр, а целеуказание
    intent: 0.8,       // (canonical «лечение»/«терапия»)
    generic: 1.0,
};

/** Множитель веса anchored-концепта (§11.2: weight → ×0,6). */
const ANCHOR_WEIGHT_FACTOR = 0.6;

/** Порог «сверхчастого» для soft-решения procedure (§10.5: r > 0.5). */
const SOFT_R_THRESHOLD = 0.5;

/**
 * Градация концептов запроса для поиска внутри главы.
 *
 * @param concepts     Концепты S0 (тот же источник, что у body search).
 * @param chapterTitle Заголовок главы (cursor.heading; цепочка заголовков
 *                     недоступна в in-chapter контуре — ограничение
 *                     задокументировано, §11.2 anchor-правило).
 * @param dfCorpus     Снимок dfCorpus ({df, corpusPages} | null) — для r
 *                     концептов и выбора драйвера; null → r неизвестен.
 * @param classWeights Переопределения весов (настройка inChapterClassWeights).
 * @returns Роли по концептам (порядок входа сохранён) + поля driver/required.
 */
export function mapChapterRoles(
    concepts: ReadonlyArray<Concept>,
    chapterTitle: string | null | undefined,
    dfCorpus?: { df: ReadonlyMap<string, number>; corpusPages: number } | null,
    classWeights?: Partial<Record<string, number>> | null,
): ChapterConceptRole[] {
    const headingLow = String(chapterTitle ?? '').toLowerCase();
    const out: ChapterConceptRole[] = [];
    let minR: number | undefined;
    let minRIndex = -1;

    for (let i = 0; i < concepts.length; i++) {
        const c = concepts[i];
        const cls = String(c.class ?? 'generic');

        // r концепта: min по алиасам (редчайшее наблюдение — §10.6);
        // терм вне индекса → r неизвестен (unindexed, драйвером не бывает).
        let r: number | undefined;
        if (dfCorpus && dfCorpus.corpusPages > 0) {
            for (const term of c.terms) {
                const tl = term.toLowerCase();
                if (tl.length < 3) continue;
                const df = dfCorpusEffective(dfCorpus.df, tl);
                if (df > 0) {
                    const rr = df / dfCorpus.corpusPages;
                    if (r === undefined || rr < r) r = rr;
                }
            }
        }

        // anchor: алиас концепта стем-мэтчит заголовок главы.
        const anchor = headingLow.length > 0 && c.terms.some(t =>
            t.length >= 3 && wbContainsStem(headingLow, t.toLowerCase()));

        // Вес: таблица §11.2 × anchor-фактор.
        const baseWeight = classWeights?.[cls] ?? DEFAULT_IN_CHAPTER_CLASS_WEIGHTS[cls] ?? 1.0;
        const weightMultiplier = anchor ? baseWeight * ANCHOR_WEIGHT_FACTOR : baseWeight;

        // Обязательность (§11.2, колонка «Обязательность в главе»).
        let required: boolean;
        switch (cls) {
            case 'subsubject':
            case 'intent':
                required = false; // soft — навигатор подраздела
                break;
            case 'procedure':
                required = !(r !== undefined && r > SOFT_R_THRESHOLD);
                break;
            case 'nosology':
                required = !anchor; // тема главы — required только НЕ в заголовке
                break;
            default:
                // species/anatomy/drug/laboratory/entity — дискриминаторы.
                required = !anchor;
                break;
        }

        out.push({ concept: c, anchor, weightMultiplier, required, r });

        // Драйвер: argmin r среди словарных (unindexed r=undefined не
        // допускается — опечатка не должна стать точкой входа, §10.6).
        if (r !== undefined && (minR === undefined || r < minR)) {
            minR = r;
            minRIndex = out.length - 1;
        }
    }

    // Драйвер — редчайший словарный концепт; нет ни одного словарного —
    // драйвер не назначается (все required-правила таблицы уже стоят).
    if (minRIndex >= 0) {
        out[minRIndex].required = true;
    }
    return out;
}

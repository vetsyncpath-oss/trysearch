// ============================================================================
//  BodySearchScoring.ts
//
//  Скоринг страниц для body-поиска (выбор страниц в BodySearchCache).
//
//  Гибридная оценка: BM25 + вес концептов + близость + позиция.
//
//  Алгоритмы:
//    1. BM25 — насыщение TF + нормализация длины + IDF (редкость термина);
//    2. Вес концептов — тяжёлый класс (drug/nosology, вес 3.0) важнее лёгкого
//       (species, 1.0): пропуск тяжёлого дороже;
//    3. Близость — минимальное окно, покрывающее все совпавшие концепты
//       (термины рядом лучше, чем разбросаны);
//    4. Позиция — буст «зоны заголовка» (первые 500 символов страницы).
//
//  Финальная формула:
//    score = bm25Score × conceptWeightMultiplier × headingBonus × proximityMultiplier
//
//  где:
//    bm25Score = Σ_совпавших концептов IDF(c) × TF_norm(c, страница)
//      (TF — max по всем алиасам концепта; DF — число страниц, где есть
//       ХОТЯ БЫ один алиас концепта — объединение, не max);
//    conceptWeightMultiplier = Σ_весов совпавших / Σ_весов всех;
//    headingBonus = 1.5, если какой-то алиас совпавшего концепта есть в
//      первых 500 символах страницы, иначе 1.0;
//    proximityMultiplier = 1 / (1 + span/1000), span — минимальное окно,
//      покрывающее все совпавшие концепты.
//
//  Пример «нейтрофилия, лихорадка, тромбопения» (3 концепта, все тяжёлые):
//    Стр. A: 3/3 совпадения, нейтрофилия в зоне заголовка, span=200 → высокий;
//    Стр. B: 3/3, разбросаны, span=3000 → низкий;
//    Стр. C: 2/3, в заголовке, span=50 → средний.
//
//  ⚠ Рассинхрон матчинга: coverage (совпал/не совпал концепт) вызывающий
//  считает через TextUtils.checkConceptsCoverage — word-boundary + СТЕМ;
//  здесь же TF/позиции/headingBonus считаются ТОЧНЫМ substring (indexOf).
//  Концепт может быть «покрыт» по стему, но не иметь точных вхождений на
//  странице — тогда его вклад в BM25 пропускается (TF=0).
//
//  Потребители: scorePage — BodySearchCache (searchInFiles — выбор страниц
//  body-поиска) и LibraryInChapterSearch (BM25-ветка searchWithinChapter);
//  isLikelyIndexPage + типы ScoringConcept / ScoringFileEntry — BodySearchCache
//  (ScoringFileEntry дополнительно типизируется в LibraryInChapterSearch).
//  minSpan / countOccurrences / findPositions — приватные (используются
//  только внутри файла).
//
//  LOGGING: DebugLogger.cache.
// ============================================================================

import { DebugLogger } from '../DebugLogger';
// [FIX P1-7/P1-8/M3.2/M3.3 / OVERHAUL] Единый слой морфологии TextUtils в
// скоринге: foldYo-паритет лукапов termPages, стем-паритет TF (wbCountStem),
// word-boundary заголовочный бонус (wbContainsStem). До фикса модуль считал
// TF/DF/заголовки сырыми substring-лукапами против стем-coverage —
// концепт мог быть «покрыт» по стему с нулевым вкладом в BM25 (шапка
// файла сама это признавала).
import { foldYo, wbCountStem, wbContainsStem } from '../TextUtils';


// ============================================================================
//  Типы
// ============================================================================

/** Концепт для скоринга (срез полей ConceptBuilder.Concept — без циклического импорта). */
export interface ScoringConcept {
    terms: string[];      // алиасы (RU + EN)
    source: string;       // исходный термин
    class: string;        // nosology/drug/entity/anatomy/procedure/subsubject/species/generic/laboratory
    weight: number;       // вес концепта (0.5..3.0, из CLASS_WEIGHTS словаря)
    isMain?: boolean;     // true для main-классов (drug/nosology/entity/laboratory)
}

/** Страница для скоринга (срез FileCacheEntry.pages). */
export interface ScoringPage {
    page: number;
    ru: string;
    en: string;
}

/** Файл для IDF (срез FileCacheEntry: страницы + постраничный индекс термов). */
export interface ScoringFileEntry {
    pages: ScoringPage[];
    termPages: Map<string, number[]>;
    /** [KM-16 / Спринт 1 §6.3] N формулы BM25 «по КНИГЕ»: in-chapter-запись
     *  собирается из страниц ГЛАВЫ, а N обязан отражать размер книги —
     *  иначе IDF клампится к N_главы и редкость сжимается (E4: ×41).
     *  Не передан → N = pages.length (прежняя семантика). */
    docCount?: number;
}

/** Результат checkConceptsCoverage (TextUtils): кто совпал на странице. */
export interface Coverage {
    matchedConcepts: number;
    perConcept: boolean[];
}

/** Параметры scorePage. */
export interface ScorePageParams {
    text: string;                    // объединённый ru + en, lowercase
    page: number;
    concepts: ScoringConcept[];
    coverage: Coverage;
    entry: ScoringFileEntry;
}

// ============================================================================
//  Константы (параметры BM25)
// ============================================================================

/** Насыщение TF (типичное значение 1.2). Выше — сильнее насыщение. */
const BM25_K1 = 1.2;

/** Нормализация длины (типичное 0.75). 0 — без нормализации, 1 — полная. */
const BM25_B = 0.75;

/**
 * [KM-15 / KM-17 / Спринт 1 §6.2 / P0-c] Множитель деградации BM25 → плоский
 * скоринг: страница, где BM25 = 0 (не-словарный терм вне индекса, «ё»-ключ,
 * расширенная страница за пределами главы), ранжируется по
 * scorePageForTerms × FLAT_DEGRADE — НИЖЕ честных BM25-хитов, но НЕ
 * теряется (до фикта — терялась, нулевой класс корректности E3/E2).
 * 0 < FLAT_DEGRADE ≤ 1; значение 0,5 — по спецификации (телеметрия
 * bm25ZeroFallbackCount отслеживает частоту деградации).
 */
export const FLAT_DEGRADE = 0.5;

/** Размер «зоны заголовка» (символов от начала страницы). */
const HEADING_AREA_CHARS = 500;

/** Делитель нормализации span (1000 символов → множитель близости 0.5). */
const SPAN_DIVISOR = 1000;

/** Максимум позиций на терм (защита памяти от очень частых термов). */
const MAX_POSITIONS_PER_TERM = 25;

// ============================================================================
//  Публичный API
// ============================================================================

/**
 * Гибридная оценка страницы.
 *
 * @param params  См. ScorePageParams.
 * @returns       Числовой счёт (выше — лучше).
 */
export function scorePage(params: ScorePageParams): number {
    const { text, concepts, coverage, entry } = params;

    // 1. Базовый счёт BM25
    const bm25Score = computeBM25(text, concepts, coverage, entry);

    // 2. Множитель весов концептов
    const weightMultiplier = computeConceptWeightMultiplier(concepts, coverage);

    // 3. Бонус зоны заголовка
    const headingBonus = computeHeadingBonus(text, concepts, coverage);

    // 4. Множитель близости
    const proximityMultiplier = computeProximityMultiplier(text, concepts, coverage);

    const finalScore = bm25Score * weightMultiplier * headingBonus * proximityMultiplier;

    DebugLogger.cache?.trace?.('scorePage', {
        page: params.page,
        bm25: bm25Score.toFixed(2),
        weight: weightMultiplier.toFixed(2),
        heading: headingBonus.toFixed(2),
        proximity: proximityMultiplier.toFixed(2),
        final: finalScore.toFixed(2),
        matched: coverage.matchedConcepts,
        total: concepts.length,
    });

    return finalScore;
}

/**
 * Минимальное окно (span), покрывающее все совпавшие концепты.
 * Скользящее окно — O(N), N — общее число позиций.
 *
 * @param positions    Массив { pos, conceptIdx }, отсортированный по pos.
 * @param conceptCount Число различных концептов для покрытия.
 * @returns            Span в символах, или Infinity, если не все покрыты.
 */
function minSpan(
    positions: Array<{ pos: number; conceptIdx: number }>,
    conceptCount: number,
): number {
    if (positions.length === 0 || conceptCount === 0) return Infinity;
    if (conceptCount === 1) return 0; // один концепт — без окна

    let left = 0, right = 0;
    const seen = new Map<number, number>(); // conceptIdx → count
    let bestSpan = Infinity;

    while (right < positions.length) {
        const c = positions[right].conceptIdx;
        seen.set(c, (seen.get(c) ?? 0) + 1);

        // Сжимаем окно слева, пока покрыты все концепты
        while (seen.size === conceptCount) {
            const span = positions[right].pos - positions[left].pos;
            if (span < bestSpan) bestSpan = span;
            const leftC = positions[left].conceptIdx;
            const leftCount = seen.get(leftC)! - 1;
            if (leftCount === 0) seen.delete(leftC);
            else seen.set(leftC, leftCount);
            left++;
        }
        right++;
    }

    return bestSpan;
}

/**
 * Похоже ли, что страница — предметный указатель / оглавление (пропускается
 * в body-поиске).
 *
 * Эвристика: много коротких строк + много ссылок на номера страниц.
 *
 * @param text  Объединённый текст страницы (ru + en).
 * @returns     true — страница похожа на указатель/оглавление.
 */
export function isLikelyIndexPage(text: string): boolean {
    const lines = text.split('\n').filter(l => l.trim().length > 0);
    if (lines.length <= 20) return false;

    const shortLines = lines.filter(l => l.trim().length < 80).length;
    const pageRefCount = (text.match(/\b\d{1,3}\b/g) || []).length;

    // Указатель: > 20 строк, > 70% коротких, числовых токенов больше 30% строк
    return shortLines / lines.length > 0.7 && pageRefCount > lines.length * 0.3;
}

/**
 * [Ф1c / Р5-3] Похоже ли, что страница — список литературы (REFERENCES).
 *
 * Эвристика (калибровка — эмуляция deep search, sim_multibook:
 * is_likely_references, замер на книгах архива): плотность годов
 * \b(19|20)\d{2}\b ≥ 3 на 1000 симв. текста ПРИ не менее 8 годах
 * (абсолютный порог отсекает короткие страницы-огрызки, где 2-3 года
 * дают высокую плотность). Замер: REFS-страницы 5.0–6.5 лет/КБ,
 * контентные 0–0.6 — разделение без наложений (SCHALM p198/p1067/
 * p1068 = true; p1062/p61 = false). Текст — объединённый ru+en
 * (как у isLikelyIndexPage: контракт getTranslationForPages).
 *
 * ВНИМАНИЕ (решение Р5-3): функция возвращает только ПОМЕТКУ
 * (ConfirmedHit.isReferences → бейдж на полке); скоринг НЕ меняется —
 * под CD-ранжированием (Ф2b) страницы литературы опускаются сами
 * (эмуляция V2: p198 CD=0.36 против 1.52 эталонной p1062), штраф ×0.3
 * был нужен только BM25-миру и отменён пользователем.
 */
export function isLikelyReferences(pageText: string): boolean {
    const text = String(pageText ?? '');
    if (!text) return false;
    const years = text.match(/\b(?:19|20)\d{2}\b/g);
    if (!years || years.length < 8) return false;
    return (years.length * 1000) / text.length >= 3;
}

/**
 * Число вхождений терма в текст (точный substring, без учёта регистра).
 * Используется для TF.
 *
 * Нюанс: в отличие от coverage-фильтра вызывающего (стем-матчинг
 * checkConceptsCoverage), здесь ТОЧНОЕ вхождение подстроки — склонённая
 * форма RU-терма может не посчитаться (см. шапку файла).
 *
 * @param text  Текст (lowercase).
 * @param term  Терм (lowercase).
 * @returns     Число вхождений (кап MAX_POSITIONS_PER_TERM — производительность).
 */
function countOccurrences(text: string, term: string): number {
    if (!text || !term) return 0;
    let count = 0;
    let idx = text.indexOf(term);
    while (idx !== -1 && count < MAX_POSITIONS_PER_TERM) {
        count++;
        idx = text.indexOf(term, idx + term.length);
    }
    return count;
}

/**
 * Все позиции терма в тексте (для расчёта близости).
 *
 * @param text  Текст (lowercase).
 * @param term  Терм (lowercase).
 * @returns     Массив позиций (кап MAX_POSITIONS_PER_TERM).
 */
function findPositions(text: string, term: string): number[] {
    if (!text || !term) return [];
    const positions: number[] = [];
    let idx = text.indexOf(term);
    while (idx !== -1 && positions.length < MAX_POSITIONS_PER_TERM) {
        positions.push(idx);
        idx = text.indexOf(term, idx + term.length);
    }
    return positions;
}

// ============================================================================
//  Приватные хелперы
// ============================================================================

/**
 * Счёт BM25 страницы.
 *
 * BM25(term, страница) = IDF(term) × (TF × (k1+1)) / (TF + k1 × (1 - b + b × |стр|/avgLen))
 *
 * IDF(term) = log((N - DF + 0.5) / (DF + 0.5) + 1)
 *
 * где:
 *   N = всего страниц в файле
 *   DF = страниц, содержащих терм
 *   TF = частота терма на странице
 *   |стр| = длина страницы в символах
 *   avgLen = средняя длина страницы в файле
 */
function computeBM25(
    text: string,
    concepts: ScoringConcept[],
    coverage: Coverage,
    entry: ScoringFileEntry,
): number {
    // [KM-16 / Спринт 1 §6.3] N — по КНИГЕ (docCount), не по размеру записи:
    // in-chapter-запись содержит только страницы главы; прежний вывод N из
    // entry.pages.length клампил df к N_главы → сжатие IDF ×41 (E4).
    const N = entry.docCount ?? entry.pages.length;
    if (N === 0) return 0;

    // Средняя длина страницы (символы).
    // [FIX P1-1 / OVERHAUL] Опциональный гвард: страницы без полей ru/en
    // (синтетические записи — например, in-chapter до фикса P1-1) больше не
    // роняют весь канал TypeError'ом на первом же reduce.
    const avgLen = entry.pages.reduce(
        (sum, p) => sum + (p.ru?.length ?? 0) + (p.en?.length ?? 0), 0
    ) / N;
    if (avgLen === 0) return 0;

    const pageLength = text.length;
    let totalScore = 0;

    for (let i = 0; i < concepts.length; i++) {
        if (!coverage.perConcept[i]) continue;

        const concept = concepts[i];
        let maxTF = 0;

        // Максимальный TF по всем алиасам концепта (лучший алиас выигрывает).
        // [FIX M3.2 / OVERHAUL] Стем-паритет: TF через wbCountStem (word-boundary
        // точные + стем-совпадения, foldYo, фразы — окнами) — ТЕ ЖЕ матчера,
        // что у coverage (checkConceptsCoverage). Прежний сырой substring
        // давал TF=0 у стем-совпавших концептов («нефритом» при алиасе
        // «нефрит») и шумный TF>0 у внутрисловенных совпадений («газ» в
        // «газета»). Мультипликативные компоненты (weightMultiplier) и ядро
        // BM25 теперь согласованы.
        for (const alias of concept.terms) {
            const aliasLower = foldYo(alias.toLowerCase()); // [FIX P1-8]
            if (aliasLower.length < 3) continue;
            const tf = wbCountStem(text, aliasLower);
            if (tf > maxTF) maxTF = tf;
        }

        if (maxTF === 0) continue;

        // DF — число УНИКАЛЬНЫХ страниц, где есть ХОТЯ БЫ один алиас концепта
        // (объединение множеств страниц всех алиасов). Максимум по одиночным
        // алиасам завышал бы IDF для многоалиасных концептов, чьи алиасы
        // встречаются на одних и тех же страницах.
        // [FIX P1-7 / OVERHAUL] df=1-fallback УДАЛЁН: до фикса фраза/ё-алиас
        // не находилась в termPages (только однословные свёрнутые токены) →
        // df всегда 1 → МАКСИМАЛЬНЫЙ IDF (инверсия «редкость↔частота»:
        // IDF(df=1)≈6.28 против честного IDF(df=400)≈0.69 при N=800).
        // Теперь: однословный алиас — прямой лукап, фраза — пересечение
        // страниц её слов (семантика phraseIntersectPages сборщика
        // кандидатов), ё — свёрнута. Неиндексируемый алиас — концепт
        // пропускается в IDF-вкладе (без раздувания редкости).
        const dfPages = new Set<number>();
        let dfObserved = false;
        for (const alias of concept.terms) {
            const aliasLower = foldYo(alias.toLowerCase()); // [FIX P1-8]
            if (aliasLower.length < 3) continue;
            const words = aliasLower.split(/\s+/).filter(w => w.length >= 3);
            if (words.length === 0) continue;
            const pages = words.length <= 1
                ? entry.termPages.get(aliasLower)
                : phraseDfIntersect(entry.termPages, words); // [FIX P1-7]
            if (pages && pages.length > 0) {
                dfObserved = true;
                for (const p of pages) dfPages.add(p);
            }
        }
        if (!dfObserved) continue;
        const df = Math.min(Math.max(1, dfPages.size), N);

        // IDF (BM25-вариант со сглаживанием)
        const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);

        // Нормализация TF
        const tfNorm = (maxTF * (BM25_K1 + 1)) /
            (maxTF + BM25_K1 * (1 - BM25_B + BM25_B * pageLength / avgLen));

        totalScore += idf * tfNorm;
    }

    return totalScore;
}

/**
 * [FIX P1-7 / OVERHAUL] DF-страницы фразы: пересечение списков страниц её
 * слов (strict AND — та же семантика, что у phraseIntersectPages сборщика
 * кандидатов BodySearchCache). Слово не индексировано → [] (df неизвестен,
 * вызывающий пропустит концепт в IDF-вкладе — без df=1-раздувалки).
 */
function phraseDfIntersect(termPages: Map<string, number[]>, words: string[]): number[] {
    let result: number[] | null = null;
    for (const w of words) {
        const pages = termPages.get(w);
        if (!pages || pages.length === 0) return [];
        result = result === null ? pages.slice() : result.filter(p => pages.indexOf(p) !== -1);
        if (result.length === 0) return [];
    }
    return result ?? [];
}

/**
 * Множитель весов концептов.
 *
 * matchedWeight = Σ весов совпавших концептов
 * totalWeight   = Σ весов всех концептов
 * multiplier    = matchedWeight / totalWeight
 *
 * Вес берётся из поля концепта c.weight (fallback 1.0). Тяжёлый класс
 * (drug/nosology, 3.0) доминирует — его пропуск дороже.
 *
 * [FIX M3.8 / OVERHAUL] Осознанная дизайн-характеристика (задокументирована,
 * НЕ дефект): множитель — ОТНОСИТЕЛЬНАЯ доля (4/5 концептов → ×0.8), поэтому
 * запрос из 5 концептов с 4 совпадениями (×0.8) формально проигрывает
 * запросу из 2 концептов с 2 совпадениями (×1.0) при равном прочем. Абсолют
 * учитывает baseScore (BM25 растёт с числом совпавших), так что систематической
 * инверсии нет; полная гибридная формула (абсолют+доля) — ВП-1, здесь
 * документируем выбор.
 */
function computeConceptWeightMultiplier(
    concepts: ScoringConcept[],
    coverage: Coverage,
): number {
    const totalWeight = concepts.reduce((sum, c) => sum + (c.weight || 1.0), 0);
    if (totalWeight === 0) return 1.0;

    const matchedWeight = concepts
        .filter((_, i) => coverage.perConcept[i])
        .reduce((sum, c) => sum + (c.weight || 1.0), 0);

    return matchedWeight / totalWeight;
}

/**
 * Бонус зоны заголовка.
 *
 * Если какой-то алиас совпавшего концепта встречается в первых
 * HEADING_AREA_CHARS (500) символах страницы → ×1.5.
 *
 * «Зона заголовка» — эвристика: в первых ~500 символах обычно лежит
 * заголовок страницы (название болезни, препарата и т.п.).
 */
function computeHeadingBonus(
    text: string,
    concepts: ScoringConcept[],
    coverage: Coverage,
): number {
    const firstN = text.slice(0, HEADING_AREA_CHARS);

    for (let i = 0; i < concepts.length; i++) {
        if (!coverage.perConcept[i]) continue;

        const concept = concepts[i];
        for (const alias of concept.terms) {
            const aliasLower = foldYo(alias.toLowerCase()); // [FIX P1-8]
            if (aliasLower.length < 3) continue;
            // [FIX M3.3 / OVERHAUL] word-boundary + стем вместо сырого
            // includes: «cat» больше не матчится в «concatenate», «gas» — в
            // «gastrointestinal»; ё-алиасы («жёлчный») получают бонус на
            // свёрнутом тексте. Тот же класс паттерна, что P3-19
            // (ObsidianFallback) — синхронизировано.
            if (wbContainsStem(firstN, aliasLower)) {
                return 1.5;
            }
        }
    }

    return 1.0;
}

/**
 * Множитель близости.
 *
 * 1. Собираются все позиции совпавших концептов в тексте.
 * 2. Ищется минимальное окно, покрывающее все совпавшие концепты.
 * 3. multiplier = 1 / (1 + span / SPAN_DIVISOR)
 *
 * Span 0 (все в одной точке) → 1.0
 * Span 1000 символов → 0.5
 * Span 3000 символов → 0.25
 * Span = Infinity (покрыть все нельзя) → 1.0 (без штрафа, краевой случай)
 */
function computeProximityMultiplier(
    text: string,
    concepts: ScoringConcept[],
    coverage: Coverage,
): number {
    const matchedConceptCount = coverage.matchedConcepts;
    if (matchedConceptCount <= 1) return 1.0; // один концепт — близость не считаем

    // Сбор позиций: { pos, conceptIdx }
    // [FIX P1-8 / OVERHAUL] foldYo-паритет позиций: foldYo сохраняет длину
    // строки → индексы в свёрнутом тексте совпадают с индексами оригинала,
    // minSpan меряет те же расстояния. ё-алиасы («жёлчный») находят позиции
    // на тексте с «е».
    const positions: Array<{ pos: number; conceptIdx: number }> = [];
    const foldedText = foldYo(text);

    for (let i = 0; i < concepts.length; i++) {
        if (!coverage.perConcept[i]) continue;

        const concept = concepts[i];
        let addedForThisConcept = 0;

        for (const alias of concept.terms) {
            const aliasLower = foldYo(alias.toLowerCase()); // [FIX P1-8]
            if (aliasLower.length < 3) continue;
            const aliasPositions = findPositions(foldedText, aliasLower);
            for (const pos of aliasPositions) {
                if (addedForThisConcept >= MAX_POSITIONS_PER_TERM) break;
                positions.push({ pos, conceptIdx: i });
                addedForThisConcept++;
            }
            if (addedForThisConcept >= MAX_POSITIONS_PER_TERM) break;
        }
    }

    if (positions.length === 0) return 1.0;

    // Сортировка по позиции
    positions.sort((a, b) => a.pos - b.pos);

    const span = minSpan(positions, matchedConceptCount);
    if (span === Infinity) return 1.0;

    return 1 / (1 + span / SPAN_DIVISOR);
}

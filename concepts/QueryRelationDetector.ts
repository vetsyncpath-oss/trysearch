// ============================================================================
//  QueryRelationDetector.ts
//  [ВОЛНА 18 / RELATIONS] Отношения запроса: конъюнкция «X при Y» и
//  сравнение «разница между X и Y».
//
//  Задача (брейншторм Tasks 40/40-b/40-c, владелец утвердил):
//    - A1 conj-main:   «эритропоэтин при анемии кошек» — два main-концепта
//                      связаны предлогом «при». Ранжирование тир-лестницей:
//                      оба в заголовке → ×4; один в заголовке + второй в
//                      body → ×2.5; иначе ×1 (статус-кво).
//    - A2 conj-subject:«лечение при пиометре» — main + subsubject. subsubject
//                      НЕ приоритетен в заголовках, но при «при» body главы
//                      ОБЯЗАН содержать его концепт (мягко: присутствие ×1.8,
//                      отсутствие ×0.7 — недостижимость преимущества, не фильтр).
//    - B comparison:   «какая разница между лейкопенией и лейкоцитозом» —
//                      маркер сравнения + ровно 2 content-main. Маркерные
//                      концепты («разница» — ложный main 3.0 из Tier 6 default)
//                      дропаются точечно; консолидация двух глав — на
//                      deep-стадии (LibraryDeepSearch).
//
//  [ВОЛНА 18-c / COMPARISON-STRUCTURE — production-лог v1.9.3]
//    Участники comparison — по КЛАССУ, не по флагу isMain (правило владельца:
//    «разница\различие\отличие <main> и <main>» — структура предложения сама
//    гарантирует main-статус обоих сравниваемых). Кейс: «разница между
//    лимфоцитозом и лейкопенией» — вне-словарная «лимфоцитозом» демоутнута 6a
//    (tier6-default → isMain=false, nosology(1.5)) и НЕ попадала в mains →
//    effectiveMains=1 → детект гас; «разница» (laboratory 3.0 из phraseHead
//    фраз «осмоляльная/анионная разница») оставалась ложным main. Теперь:
//    класс-предикат собирает обоих, маркерные концепты демоутнутся ЛЮБОГО
//    класса, а tier6-демоутнутые участники — промоушен в Intake
//    (applyComparisonPromotion), чтобы их термы вошли в Phase-1 OR-поиск
//    (иначе глава «Лимфоцитоз» не находится и консолидации B не из чего
//    брать runner-up).
//
//  Дизайн: ЧИСТЫЕ синхронные функции, ноль I/O, ноль загрузок словарей —
//  весь вход (raw-запрос + готовые концепты) приходит параметрами.
//  Сбой детектора в Intake обёрнут try/catch → relation=null (разбор не
//  рвётся; прецедент roleTelemetry §5.2).
//
//  Safeguards детекта (матрица 40-b):
//    - idiom-blacklist для «при» (при этом / при необходимости / …);
//    - window guard ≤4 токена до content-концепта с каждой стороны;
//    - class guard: биндятся только main (drug/nosology/entity/laboratory)
//      и subsubject; species/generic — никогда;
//    - cardinality: ровно 2 участника;
//    - маркеры сравнения — префиксами, не задевающими «отличный»/
//      «различный»/«противопоказания».
//
//  Потребители: LibraryQueryIntake.resolveGatherInput (детект + демоут
//  маркера), LibraryCandidateCollector.collectCoverageFilter
//  (computeRelationTier), LibraryDeepSearch.deepExtractPage (консолидация B).
// ============================================================================

import { wbContainsStem } from '../TextUtils';
import { isMainConceptClass, type Concept } from './ConceptBuilder';
// [ВОЛНА 18-c] CLASS_WEIGHTS — для восстановления веса промоутнутых
// участников (LaboratoryAliasDictionary не импортирует детектор — цикла нет).
import { CLASS_WEIGHTS } from '../library/LibraryAliasDictionary';

// ── Types ──────────────────────────────────────────────────────────────────

/** Вид отношения запроса. */
export type RelationKind =
    | 'conj-main'      // A1: «X при Y», X и Y — content-main концепты
    | 'conj-subject'   // A2: «X при Y», X — main, Y — subsubject (body-binding)
    | 'comparison';    // B: «разница между X и Y»

/**
 * Отношение запроса ( результат детекта ). Поля зависят от kind:
 *   - conj-main:    aSource/bSource — источники двух main-концептов;
 *   - conj-subject: mainSource (heading-приоритет) + subSource (body-binding);
 *   - comparison:   aSource/bSource + droppedConceptSources (маркерные
 *                   концепты для точечного демоута в Intake).
 *
 * Источники — Concept.source (у ConceptBuilder это токен/фраза запроса в
 * исходной форме; у implicit IntentResolver-концептов — canonical term).
 * Матчинг тиров в коллекторе — по source, тот же канал, что у
 * computeSubjectSubsubjectBoost.
 */
export interface QueryRelation {
    kind: RelationKind;
    /** conj-main / comparison: первый main (левее маркера / первый в запросе). */
    aSource?: string;
    /** conj-main / comparison: второй main. */
    bSource?: string;
    /** conj-subject: main-концепт (heading-приоритет). */
    mainSource?: string;
    /** conj-subject: subsubject-концепт (body-binding). */
    subSource?: string;
    /** Маркер, породивший отношение («при» / «разница» / …) — телеметрия. */
    marker: string;
    /** Фактические дистанции (в токенах) до участников — телеметрия. */
    windowLeft: number;
    windowRight: number;
    /** comparison: источники маркерных концептов к демоуту в Intake. */
    droppedConceptSources: string[];
    /** [ВОЛНА 18-c] comparison: источники участников БЕЗ isMain
     *  (tier6-демоутнутые сравниваемые) — к промоушену в Intake
     *  (applyComparisonPromotion): структура «main и main» гарантирует
     *  их main-статус, а термы обязаны попасть в Phase-1 OR-поиск. */
    promoteConceptSources: string[];
}

/** Максимальная дистанция (в токенах) от маркера до участника. */
const RELATION_WINDOW = 4;

/** Токены сразу после «при», отключающие конъюнкцию (идиомы). */
const PRI_IDIOM_NEXT = new Set([
    'этим', 'этом', 'том', 'всём', 'всем', 'необходимости', 'условии',
    // [FIX P3-16 / OVERHAUL] Оборотные идиомы: «при помощи/наличии/отсутствии/
    // появлении/выявлении/подозрении…» — «при» здесь служебный, конъюнкцию
    // строить нельзя («терапия при помощи лазера» собирала перевёрнутое
    // отношение X-при-Y, где Y='лазером' — семантический мусор).
    'помощью', 'наличии', 'отсутствии', 'появлении', 'выявлении',
    'подозрении', 'обнаружении', 'уточнении', 'назначении', 'применении',
    'сочетании', 'одновременном', 'длительном', 'кратковременном',
]);

/** Маркеры сравнения — закрытые множества форм (точные токены). */
// [N10 FIX / ВОЛНА 2] Префиксы ('разниц', 'различи', 'отличи', 'отлича',
// 'сравн') заменены ЗАКРЫТЫМИ списками форм: префиксы ловили
// прилагательные-ловушки — «отличительные признаки», «сравнительная
// анатомия», «сравнимый» (прогон V2: 6/6) — и уводили предметные запросы
// в comparison-роутинг со сбросом курсора при живом курсоре.
// Осознанная жертва (ВП-10): «сравнительная характеристика X и Y» теряет
// comparison-маркер — расширять фразовым словарём по данным трафика.
const COMPARISON_EXACT = new Set(['vs', 'versus']);
const COMPARISON_FORMS = new Set([
    // разниц-семейство целиком (все формы — сравнительные)
    'разница', 'разницы', 'разнице', 'разницу', 'разницей', 'разниц',
    // различи-: существительные + инфинитив (прилагательных нет)
    'различие', 'различия', 'различию', 'различием', 'различии', 'различий', 'различить',
    // сравн-: существительные + глагол императива, минус прилагательные
    // (сравнительный/сравнительная/сравнимый — НЕ маркеры)
    'сравнение', 'сравнения', 'сравнению', 'сравнением', 'сравнении', 'сравнений', 'сравнить', 'сравни', 'сравните',
    // отличи-/отлича-: существительные + глагол («чем отличается X от Y»),
    // минус прилагательные (отличительный/отличительные — НЕ маркеры)
    'отличие', 'отличия', 'отличию', 'отличием', 'отличии', 'отличий',
    'отличить', 'отличается', 'отличаются', 'отличаться',
    'отличаешь', 'отличаете', 'отличал', 'отличала', 'отличало', 'отличали',
]);
// [N10 FIX, продолжение] «против» УДАЛЁН из exact-маркеров: как предлог
// профилактики/лечения («средство против блох», «вакцина против
// бешенства») он не отличим от «против»-сравнения («диминазин против
// имидокарба») никаким словарём. Теперь «против» — КОНТЕКСТНЫЙ маркер:
// засчитывается в detectQueryRelation ТОЛЬКО структурным правилом
// (оба биндабельных соседа — main-класса одного класса). Роутер
// (isComparisonMarkerToken) про «против» больше не знает —
// «против»-профилактика больше не уводится в new-search со сбросом курсора.

// [FIX P1-2 / OVERHAUL] Частеречный гвард маркеров сравнения.
// «против»/«либо» — НЕ стоп-слова (TextUtils.RU_STOP_WORDS не включает их:
// осознанно, чтобы не трогать индексацию) → Tier-6 default даёт им
// nosology-концепт с isMain=true. Из-за этого кардинальный гейт
// effectiveMains.length === 2 не сходился (3 ≠ 2): кейс «диминазин против
// имидокарба» МЁРТВ — маркер сам становился третьим main. Гвард решает
// это в двух точках: (1) концепты-маркеры исключаются из mains (ниже,
// posMarkerConcepts), (2) контекстный детектор понимает расширенный
// набор союзов (против/либо/или — см. hasContextualConjMarker).
// «или»/«и» — стоп-слова, концептов не порождают, но токен есть в запросе —
// потому участвуют в контекстном правиле (структурный детект по соседям).
const CONTEXTUAL_CONJ_TOKENS = new Set(['против', 'либо', 'или']);

// ── Токенизация + матчинг токен↔концепт ────────────────────────────────────

/** Токены raw-запроса (lowercase, буквы/цифры/дефис), порядок сохранён. */
function relationTokens(query: string): string[] {
    return String(query ?? '')
        .toLowerCase()
        .split(/[^a-zа-яё0-9-]+/i)
        .filter(t => t.length > 0);
}

/**
 * Лёгкий стем сравнения (зеркало lightStem из QueryStructure): срез ОДНОЙ
 * конечной гласной/ь со слов длины ≥5 — «лечении»≡«лечение»,
 * «анемии»≡«анемия». wbContainsStem не берёт такие пары: его
 * adjective-гвард режет суффикс «ие» («опухоль»≠«опухолевый» — осознанно
 * ТАМ); здесь окно+class guards уже фильтруют шум, а инфлексия — норма.
 */
function lightStemEq(a: string, b: string): boolean {
    // [N7 FIX / ВОЛНА 4] foldYo (инлайн): е/ё-варианты покрываются и здесь.
    const fold = (w: string) => w.replace(/[ёЁ]/g, m => (m === 'ё' ? 'е' : 'Е'));
    const cut = (w: string) => (w.length >= 5 && /[аеёиоуыэюяь]$/.test(w) ? w.slice(0, -1) : w);
    return cut(fold(a)) === cut(fold(b));
}

/**
 * Концепт, покрывающий токен (зеркало findCoveringConcept из
 * LibraryQueryIntake / isTokenCoveredByConcept из ConceptBuilder + лёгкий
 * стем): source exact / source содержит токен как слово / terms+synonyms
 * exact / wbContainsStem(alias, token) / lightStemEq — покрывает падежи
 * («анемии» ↔ словарная «анемия», «лечении» ↔ canonical «лечение»).
 */
function findCoveringRelationConcept(
    token: string,
    concepts: Concept[],
): Concept | undefined {
    if (!token) return undefined;
    const tl = token.toLowerCase();
    for (const c of concepts) {
        if (c.source && c.source.toLowerCase() === tl) return c;
        if (c.source && c.source.toLowerCase().split(/\s+/).includes(tl)) return c;
        const aliases = [...(c.terms ?? []), ...(c.synonyms ?? [])];
        for (const alias of aliases) {
            const al = String(alias).toLowerCase();
            if (al === tl) return c;
            if (al.length >= 3 && tl.length >= 3 && wbContainsStem(al, tl)) return c;
            if (al.length >= 5 && tl.length >= 5 && lightStemEq(al, tl)) return c;
        }
    }
    return undefined;
}

/** Токен — маркер сравнения? (точное совпадение с закрытым множеством). */
// [ВОЛНА 18-b] Экспортирован для LibraryCore.resolveIntent (маршрутизация
// отношенческих запросов → new-search) — единый источник истины маркеров
// с этим детектором (см. classifyRelationRouting / findSubjectWord-скип).
// [N10 FIX / ВОЛНА 2] Больше НЕ содержит «против» и прилагательные-префиксы.
export function isComparisonMarkerToken(token: string): boolean {
    if (COMPARISON_EXACT.has(token)) return true;
    return COMPARISON_FORMS.has(token);
}

/**
 * [ВОЛНА 18-b] Следующее слово после «при», отключающее конъюнкцию
 * (идиомы «при этом», «при необходимости», …). Экспортирован для
 * LibraryCore.resolveIntent — тот же idiom-blacklist, что у детекта здесь.
 */
export function isPriIdiomNextWord(token: string): boolean {
    return PRI_IDIOM_NEXT.has(token);
}

/** Концепт — маркерный (source — точный маркер из закрытого множества)? */
function isMarkerConceptSource(source: string): boolean {
    const s = source.toLowerCase();
    const firstWord = s.split(/\s+/)[0] ?? s;
    if (COMPARISON_EXACT.has(firstWord)) return true;
    return COMPARISON_FORMS.has(firstWord);
}

/** Класс участника отношения: main / subsubject / null (не биндится). */
function relationSideClass(c: Concept): 'main' | 'subsubject' | null {
    if (c.isMain === true) return 'main';
    if (c.class === 'subsubject') return 'subsubject';
    return null; // species / generic / anatomy / procedure — никогда
}

/**
 * Ближайший биндуемый концепт в окне ≤ RELATION_WINDOW от позиции маркера
 * (в сторону direction: -1 влево, +1 вправо). Species/generic пропускаются
 * (ищем ближайший main/subsubject), стоп-токены пропускаются молча.
 */
function nearestBindable(
    tokens: string[],
    markerIdx: number,
    direction: -1 | 1,
    concepts: Concept[],
): { concept: Concept; dist: number } | undefined {
    for (let d = 1; d <= RELATION_WINDOW; d++) {
        const idx = markerIdx + direction * d;
        if (idx < 0 || idx >= tokens.length) break;
        const covering = findCoveringRelationConcept(tokens[idx], concepts);
        if (!covering) continue;
        const side = relationSideClass(covering);
        if (side === null) continue; // species/generic — не участник
        return { concept: covering, dist: d };
    }
    return undefined;
}

/** Индекс токена ближайшего биндуемого справа/слева (для same-side fallback). */
function nearestRightIdx(tokens: string[], from: number, concepts: Concept[]): number | undefined {
    for (let d = 1; d <= RELATION_WINDOW; d++) {
        const idx = from + d;
        if (idx >= tokens.length) break;
        const covering = findCoveringRelationConcept(tokens[idx], concepts);
        if (covering && relationSideClass(covering) !== null) return idx;
    }
    return undefined;
}
function nearestLeftIdx(tokens: string[], from: number, concepts: Concept[]): number | undefined {
    for (let d = 1; d <= RELATION_WINDOW; d++) {
        const idx = from - d;
        if (idx < 0) break;
        const covering = findCoveringRelationConcept(tokens[idx], concepts);
        if (covering && relationSideClass(covering) !== null) return idx;
    }
    return undefined;
}

/**
 * [N10 FIX / ВОЛНА 2 → FIX P1-2 / OVERHAUL] Контекстный маркер сравнения:
 * «против»/«либо»/«или» засчитывается ТОЛЬКО когда оба биндабельных соседа
 * в окне RELATION_WINDOW — main-класса ОДНОГО класса (drug+drug:
 * «диминазин против имидокарба»; nosology+nosology). «Против»-
 * профилактика/лечение («средство против блох», «вакцина против
 * бешенства»: drug vs nosology) — классы разные или сторона не main →
 * НЕ сравнение. Остаточный случай: tier6-default даёт обоим вне-словарным
 * словам класс nosology (S2/E-12) — закрывается кластером N8 (волна 7),
 * здесь не лечится.
 */
function hasContextualConjMarker(tokens: string[], concepts: Concept[]): boolean {
    for (let i = 0; i < tokens.length; i++) {
        if (!CONTEXTUAL_CONJ_TOKENS.has(tokens[i])) continue;
        const left = nearestBindable(tokens, i, -1, concepts);
        const right = nearestBindable(tokens, i, 1, concepts);
        if (!left || !right) continue;
        const lc = left.concept.class;
        const rc = right.concept.class;
        if (!isMainConceptClass(lc) || !isMainConceptClass(rc)) continue;
        if (lc !== rc) continue;
        return true;
    }
    return false;
}

// ── detectQueryRelation ────────────────────────────────────────────────────

/**
 * Детект отношения запроса. Чистая функция: одинаковый вход → одинаковый
 * выход; никакого I/O. Возвращает null при любом отказе safeguard'а —
 * конвейер продолжает работать со статус-кво (OR-поиск без связей).
 *
 * @param query    Сырой текст запроса (RU; EN — только vs/versus-маркеры).
 * @param concepts Концепты запроса (после buildConcepts + anchor-merge).
 * @returns QueryRelation | null.
 */
export function detectQueryRelation(
    query: string,
    concepts: Concept[],
): QueryRelation | null {
    if (!query || !concepts || concepts.length === 0) return null;

    const tokens = relationTokens(query);
    if (tokens.length < 3) return null; // маркер + 2 участника — минимум

    // ── Сравнение: маркер + ровно 2 content-main (минус маркерные) ────
    // [N11 FIX / ВОЛНА 2] Блок сравнения исполняется РАНЬШЕ цикла «при»:
    // раньше конъюнкция шла первой и перехватывала сравнение с условием —
    // «разница между лейкопенией и лейкоцитозом при лимфоме» →
    // conj-main [лейкоцитозом, лимфоме] (прогон V2), структура сравнения
    // терялась, тир ×4 доставался не тем главам. Если маркер есть, но
    // пары main нет (≠2) — проваливаемся в цикл «при» как сегодня.
    const hasMarker = tokens.some(isComparisonMarkerToken)
        || hasContextualConjMarker(tokens, concepts); // [N10 FIX + FIX P1-2] контекстные союзы
    if (hasMarker) {
        // [ВОЛНА 18-c / STRUCTURE] Участники — по КЛАССУ, не по флагу isMain:
        // «разница\различие\отличие <main> и <main>» — структура сама гарантирует
        // main-статус обоих сравниваемых. Tier-6-демоушн 6a — артефакт словарного
        // покрытия (вне-словарная «лимфоцитозом» → nosology(1.5), isMain=false),
        // а не семантики слова. Класс-предикат (isMainConceptClass — единый
        // источник истины из ConceptBuilder) покрывает демоутнутых участников;
        // `isMain === true` в объединении — 6b-промоутнутые subsubject и
        // тестовые фикстуры. Species/generic/anatomy/procedure — по-прежнему не
        // участники (class guard сохранён).
        const mains = concepts.filter(c =>
            c.isMain === true || isMainConceptClass(c.class));
        // [ВОЛНА 18-c] Маркерные концепты — ЛЮБОГО класса (было: только mains):
        // демоут маркера больше не зависит от того, дал ли phraseHead/словарь
        // маркеру main-статус (RICH-случай владельца с фразами vs LEAN без них —
        // одинаковое поведение; tier6-мусор «чем отличается X от Y» тоже чистится).
        // [FIX P1-2 / OVERHAUL] + частеречный гвард: концепты с source
        // «против»/«либо» (Tier-6 nosology с isMain) — тоже маркерные: они
        // исключаются из mains, чтобы гейн effectiveMains.length === 2 сходился
        // на кейсе «диминазин против имидокарба» (3 mains → 2), и попадают в
        // droppedConceptSources для демоута в Intake (поиск по предлогу — шум).
        const posMarkerConcepts = concepts.filter(c =>
            c.source && CONTEXTUAL_CONJ_TOKENS.has(
                String(c.source).toLowerCase().split(/\s+/)[0] ?? ''));
        const markerConcepts = concepts.filter(c =>
            c.source && (isMarkerConceptSource(c.source)
                || posMarkerConcepts.includes(c)));
        const effectiveMains = mains.filter(c => !markerConcepts.includes(c));
        if (effectiveMains.length === 2) {
            // [FIX P3-9 / OVERHAUL] Телеметрия дистанций — ЧЕСТНЫЕ значения:
            // прежде для comparison всегда 0/0 (смежность маркера с
            // участниками не проверялась вовсе, докблок обещал «фактические
            // дистанции (в токенах) до участников»). Теперь: индекс маркера →
            // индексы токенов, покрытых участниками A/B (ближайшие к маркеру).
            const markerTok = tokens.find(t => isComparisonMarkerToken(t)
                || CONTEXTUAL_CONJ_TOKENS.has(t)) ?? '';
            const markerIdx = markerTok ? tokens.indexOf(markerTok) : -1;
            let cmpWindowLeft = 0;
            let cmpWindowRight = 0;
            if (markerIdx > 0) {
                const idxOfCovered = (c: Concept): number => {
                    for (let i = 0; i < tokens.length; i++) {
                        if (findCoveringRelationConcept(tokens[i], [c]) === c) return i;
                    }
                    return -1;
                };
                const aIdx = idxOfCovered(effectiveMains[0]);
                const bIdx = idxOfCovered(effectiveMains[1]);
                if (aIdx >= 0 && aIdx < markerIdx) cmpWindowLeft = markerIdx - aIdx;
                if (bIdx > markerIdx) cmpWindowRight = bIdx - markerIdx;
            }
            return {
                kind: 'comparison',
                aSource: effectiveMains[0].source,
                bSource: effectiveMains[1].source,
                marker: markerTok,
                windowLeft: cmpWindowLeft,
                windowRight: cmpWindowRight,
                droppedConceptSources: markerConcepts.map(c => c.source),
                // [ВОЛНА 18-c] Участники без isMain (tier6-демоутнутые) — к промоушену
                // в Intake: их термы обязаны попасть в Phase-1 OR-поиск, иначе вторая
                // глава сравнения не находится (консолидации B негде брать runner-up).
                promoteConceptSources: effectiveMains
                    .filter(c => c.isMain !== true)
                    .map(c => c.source),
            };
        }
        // ≠2 mains: сравнение не собирается (маркер без пары) — падаем
        // в цикл «при» ниже (конъюнкция может быть легитимной).
    }

    // ── Конъюнкция «при»: первое валидное вхождение побеждает ──────────
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] !== 'при') continue;
        // Idiom-blacklist: «при этом/необходимости/условии/том/всём…»
        const next = tokens[i + 1];
        if (next && PRI_IDIOM_NEXT.has(next)) continue;

        let left = nearestBindable(tokens, i, -1, concepts);
        let right = nearestBindable(tokens, i, 1, concepts);

        // Маркер на краю фразы («При анемии применяют эритропоэтин»):
        // одна сторона пуста НЕ из-за class guard, а из-за границы — берём
        // ДВА ближайших биндуемых с доступной стороны (оба в окне).
        if (!left && !right) continue;
        if (!left && i === 0) {
            const second = nearestBindable(tokens, nearestRightIdx(tokens, i, concepts) ?? i, 1, concepts);
            if (second) left = right, right = second;
        } else if (!right && i === tokens.length - 1) {
            const second = nearestBindable(tokens, nearestLeftIdx(tokens, i, concepts) ?? i, -1, concepts);
            if (second) right = left, left = second;
        }
        if (!left || !right) continue;

        const leftKind = relationSideClass(left.concept);
        const rightKind = relationSideClass(right.concept);
        // Оба subsubject («лечение при профилактике»?) — не отношение.
        if (leftKind === 'subsubject' && rightKind === 'subsubject') continue;

        if (leftKind === 'main' && rightKind === 'main') {
            return {
                kind: 'conj-main',
                aSource: left.concept.source,
                bSource: right.concept.source,
                marker: 'при',
                windowLeft: left.dist,
                windowRight: right.dist,
                droppedConceptSources: [],
                promoteConceptSources: [],
            };
        }
        // main + subsubject → A2 (порядок любой: «лечение при пиометре»
        // и «пиометра при лечении» эквивалентны по смыслу запроса).
        const mainSide = leftKind === 'main' ? left : right;
        const subSide = leftKind === 'main' ? right : left;
        if (mainSide && subSide) {
            return {
                kind: 'conj-subject',
                mainSource: mainSide.concept.source,
                subSource: subSide.concept.source,
                marker: 'при',
                windowLeft: left.dist,
                windowRight: right.dist,
                droppedConceptSources: [],
                promoteConceptSources: [],
            };
        }
    }

    // Ни сравнение (маркер без пары main), ни конъюнкция — статус-кво.
    return null;
}

// ── computeRelationTier ────────────────────────────────────────────────────

/** Итог тира: множитель + метка для телеметрии/логов. */
export interface RelationTier {
    /** Множитель в penalty-цепь (applySoftPenalties.relationTier). */
    multiplier: number;
    /** Метка тира: 'T1'|'T2'|'T3' (conj-main), 'S1'|'S2'|'S0' (conj-subject). */
    label: string;
}

/**
 * Тир-множитель отношения для ОДНОГО кандидата. Чистая функция — вызывается
 * коллектором per-candidate; те же сигналы, что у остальных множителей
 * penalty-цепи:
 *
 *   @param relation        qs.queryRelation (уже != null, флаг уже проверен).
 *   @param headingSources  Источники концептов в heading-only-покрытии
 *                          (headingMatchedConceptsList.map(c => c.source)).
 *   @param bodySources     Источники концептов в body-покрытии
 *                          (bodyMatchedConceptsList.map(c => c.source),
 *                          включает pyramid bodyCheckPass-апгрейд).
 *
 * Лестницы:
 *   conj-main:    T1 (оба main в heading) ×4.0; T2 (один в heading +
 *                 второй в body) ×2.5; T3 ×1.0.
 *   conj-subject: S1 (main в heading + subsubject в body) ×1.8;
 *                 S2 (main в heading, subsubject нет в body) ×0.7;
 *                 S0 (main не в heading) ×1.0.
 *   comparison:   ×1.0 — ранжирование не меняется (AB-глава выигрывает
 *                 естественным headingDiversity ×4; консолидация — на
 *                 deep-стадии).
 *
 * «Обязательность» = недостижимость преимущества: T2-кандидат недосягаем
 * для T3, но жёсткого фильтра нет — полка не пустеет, rescue жив.
 */
export function computeRelationTier(
    relation: QueryRelation,
    headingSources: ReadonlyArray<string>,
    bodySources: ReadonlyArray<string>,
): RelationTier {
    if (!relation) return { multiplier: 1, label: 'none' };

    if (relation.kind === 'conj-main') {
        const aInH = headingSources.includes(relation.aSource ?? '\u0000');
        const bInH = headingSources.includes(relation.bSource ?? '\u0000');
        const aInB = bodySources.includes(relation.aSource ?? '\u0000');
        const bInB = bodySources.includes(relation.bSource ?? '\u0000');
        if (aInH && bInH) return { multiplier: 4.0, label: 'T1' };
        if ((aInH && bInB) || (bInH && aInB)) return { multiplier: 2.5, label: 'T2' };
        return { multiplier: 1.0, label: 'T3' };
    }

    if (relation.kind === 'conj-subject') {
        const mainInH = headingSources.includes(relation.mainSource ?? '\u0000');
        const subInB = bodySources.includes(relation.subSource ?? '\u0000');
        if (mainInH && subInB) return { multiplier: 1.8, label: 'S1' };
        if (mainInH && !subInB) return { multiplier: 0.7, label: 'S2' };
        return { multiplier: 1.0, label: 'S0' };
    }

    // comparison — без тира
    return { multiplier: 1.0, label: 'cmp' };
}

// ── applyComparisonPromotion [ВОЛНА 18-c] ────────────────────────────────

/**
 * [ВОЛНА 18-c / COMPARISON-STRUCTURE] Промоушен tier6-демоутнутых участников
 * сравнения. Вызывается Intake ТОЛЬКО при сработавшем comparison (гейт
 * relationMode + try/catch — у call-сайта).
 *
 * Структура «разница/различие/отличие <main> и <main>» сама гарантирует
 * main-статус обоих сравниваемых: демоушн 6a — артефакт словарного покрытия
 * (вне-словарное слово), а не семантики. Промоушен возвращает:
 *   - isMain: true — термы участника входят в Phase-1 class1Terms (OR-поиск
 *     находит ОБЕ главы сравнения; без этого консолидация B не из чего
 *     собирать runner-up — production-баг v1.9.3);
 *   - weight: max(weight, CLASS_WEIGHTS[class]) — 3.0 для main-классов
 *     (вне-словарный участник получает тот же вес, что словарный — покрытие
 *     словаря перестаёт менять поведение сравнения);
 *   - tier6Demoted: false — флаг демоушна снят (потребителей поля нет,
 *     семантика «сейчас демоутнут»).
 *
 * Мутирует переданный массив концептов (прецедент — normalizeAnchorConcepts);
 * чистая от I/O, детерминированная (порядок массива). Источники из
 * relation.promoteConceptSources, которых нет в concepts или которые уже
 * main — пропускаются молча (idempotent: повторный вызов — no-op).
 *
 * @returns Источники ФАКТИЧЕСКИ промоутнутых концептов (для лога Intake).
 */
export function applyComparisonPromotion(
    concepts: Concept[],
    relation: QueryRelation,
): string[] {
    if (!concepts || !relation || relation.kind !== 'comparison') return [];
    const promoteSet = relation.promoteConceptSources;
    if (!Array.isArray(promoteSet) || promoteSet.length === 0) return [];

    const promoted: string[] = [];
    for (const c of concepts) {
        if (!c || !c.source || !promoteSet.includes(c.source)) continue;
        if (c.isMain === true) continue; // уже main — idempotent
        c.isMain = true;
        c.weight = Math.max(c.weight ?? 0, CLASS_WEIGHTS[c.class] ?? 3);
        if (c.tier6Demoted) c.tier6Demoted = false;
        // [FIX M5.6 / OVERHAUL] classificationSource обновляется вместе со
        // статусом: промоутнутый участник получил main от СТРУКТУРЫ сравнения,
        // а не от tier6-LLM — прежняя метка происхождения ('tier6-llm')
        // лгала первому же будущему читателю поля (сегодня потребителей нет —
        // латентный foot-gun снят до его активации).
        c.classificationSource = 'comparison-promotion';
        promoted.push(c.source);
    }
    return promoted;
}

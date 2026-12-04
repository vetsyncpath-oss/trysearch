// ============================================================================
//  ConceptBuilder.ts
//
//  Concept extraction + classification pipeline.
//
//  Разбивка запроса на концепты + auto-classification (ConceptClass + weight).
//
//  Концепт = группа семантически эквивалентных терминов (RU + EN aliases) +
//  классификационные метаданные (class, weight, synonyms) для weighted scoring
//  в LibraryScoring.
//
//  Пример: "мастоцитома кошек" →
//    C1: {
//      terms: [мастоцитома, мастоцитомы, mast cell tumor, mastocytoma, MCT],
//      source: "мастоцитома",
//      class: "nosology",  weight: 3.0,
//      synonyms: [тучноклеточная опухоль],
//    }
//    C2: {
//      terms: [кошек, кошки, кошка, feline, cat, cats],
//      source: "кошек",
//      class: "species",  weight: 1.0,
//      synonyms: [],
//    }
//
//  PIPELINE (6 стадий):
//    1. Multi-word phrases из aliasCache (curated-термины вида
//       "mast cell tumor", "active charcoal")
//    2. Phrase extraction (species, named entities, grade, stage,
//       latin binomial)
//    3. Single tokens ≥4 chars — batch classify через ConceptClassifier
//    4. Intent-based implicit subsubject концепты (через IntentResolver
//       detectIntentConcepts; добавляет "лечение" для "чем лечить" и т.п.)
//    5. Reverse EN→RU alias lookup (обогащение concept.terms RU-синонимами
//       через bilingualReverseMap)
//    5.7. [ВОЛНА 21 / R4] Synonym-duplicate merge — одна словарная запись
//       (synonymForwardMap-канон) = один концепт, terms/synonyms — union
//    6. Anchor normalization — демоушн Tier-6 «главных», продвижение
//       лучшего при отсутствии надёжных main (normalizeAnchorConcepts;
//       ВОЛНА 21: фрагмент-барьеры R1/R2 + reliable-anatomy R6)
//
//  SOFT-PENALTY MODEL:
//    - Все кандидаты со score > 0 входят в shelf (LibraryScoring применяет
//      soft penalty для generic class).
//    - ConceptBuilder НЕ фильтрует концепты по классу — даже generic-токены
//      сохраняются (LibraryScoring обрабатывает penalty через вес).
//    - EXCEPTION: чистые generic-токены пропускаются, если уже есть другие
//      концепты — оптимизация (не гонять Tier 5 / LLM на низко-сигнальных
//      токенах). Единственный концепт никогда не пропускается.
//
//  BACKWARD COMPAT:
//    - Module-level buildConcepts(query, aliasState) работает без
//      plugin/cache (defaults: useVaultContext=true, useIntentResolver=true;
//      эфемерный пустой ClassifierCache создаётся внутри).
//    - Легаси-класс ConceptBuilder (shim) удалён: он собирал синтетический
//      AliasState без aliasMetadata/synonymForwardMap и падал в
//      extractMultiWordPhrases. Все call sites используют module-level
//      buildConcepts(). ⚑ types/external-modules.d.ts:109 всё ещё объявляет
//      старое имя класса — в runtime резолвится в undefined.
// ============================================================================

import type NoteAIAssistantPlugin from '../main';
import { DebugLogger } from '../DebugLogger';
import { isStop, isVerbWord, wbContainsStem, wordsStemEqual } from '../TextUtils';
import type { AliasState, ConceptClass } from '../library/LibraryAliasDictionary';
import { CLASS_WEIGHTS, getSubsubjectAliases, ANATOMY_INDICATORS, SUBSUBJECT_TERMS } from '../library/LibraryAliasDictionary';
import {
    classifyConcept,
    classifyConceptSync,
    classifyTokensBatch,
    createEmptyClassifierCache,
    SPECIES_DIRECT,
    isMultiWordKey,
    type ConceptClassification,
    type ClassifierCache,
} from './ConceptClassifier';
import { detectIntentConcepts, type IntentConcept } from './IntentResolver';
// [ВОЛНА 2 / STRUCTURE-LITE] Роли токенов запроса для 6b-якорения
// (Task 22-23): parseQueryStructure — чистая функция, решётки и стоп-слова
// приходят инъекцией (§3.1 спеки) — модуль не тянет зависимостей.
import { parseQueryStructure, type QueryStructure, type TokenRole } from './QueryStructure';
// [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Чистый модуль concepts — ноль circular import.
import { fillTokenRecords, type RoleTelemetrySink, type AnchorRankRecord } from './RoleTelemetry';

// Re-export общих типов/констант для удобства. ⚠ Внешних потребителей у
// этих ре-экспортов сегодня нет: LibraryScoring берёт CLASS_WEIGHTS напрямую
// из LibraryAliasDictionary, IntentResolver ничего не импортирует,
// createEmptyClassifierCache используется только внутри buildConcepts.
export { CLASS_WEIGHTS };
export type { ConceptClass };
// Ре-экспорт createEmptyClassifierCache для удобства вызывающих сторон.
export { createEmptyClassifierCache };

// ============================================================================
//  Types
// ============================================================================

/**
 * Concept — group of semantically equivalent terms + classification metadata.
 *
 * Поля:
 *   - source:    original token/phrase from query (preserves original casing
 *                for debug / display)
 *   - class:     ConceptClass (nosology / drug / entity / anatomy / procedure
 *                / subsubject / species / generic) — from ConceptClassifier
 *   - weight:    numeric weight from CLASS_WEIGHTS (used by LibraryScoring for
 *                weighted coverage and soft-penalty model)
 *   - synonyms:  RU synonyms (from aliasMetadata) — for cross-synonym matching
 *                (e.g. "мастоцитома" → "тучноклеточная опухоль")
 *   - isImplicit:        true if concept was added via IntentResolver
 *                        (intent-based implicit subsubject)
 *   - intentDescription: human-readable intent label (only set when isImplicit)
 *   - canonicalSubsubject: canonical subsubject term (only for class='subsubject'
 *                          — resolves synonyms like "дозировка" → "dose")
 *
 * Backward compatible with audit Concept (which only had `terms`): all new
 * fields are required in this interface but LibraryScoring.Concept can use
 * structural typing (it accesses only `terms` + `weight` + `class`).
 */
export interface Concept {
    /** Equivalent names used to verify evidence. Index 0 is the source term. */
    terms: string[];
    /** Broader names usable for provider candidate discovery only. */
    retrievalAliases?: string[];
    abbreviations?: string[];
    /** Original word/phrase from query (preserves casing). */
    source: string;
    /** Auto-classified concept class (from ConceptClassifier 6-tier cascade). */
    class: ConceptClass;
    /** Numeric weight — from CLASS_WEIGHTS[class]. */
    weight: number;
    /** RU synonyms (from aliasMetadata.synonyms). */
    synonyms: string[];
    /** True if added via IntentResolver (implicit subsubject). */
    isImplicit?: boolean;
    /** Human-readable intent label (only when isImplicit). */
    intentDescription?: string;
    /** Canonical subsubject term (only for class='subsubject'). */
    canonicalSubsubject?: string;
    /**
     * True if this is a "main" concept (Class-1: drug/nosology/entity/
     * laboratory — см. isMainConceptClass).
     *
     * Ставится в buildConcepts (Stage 1/2/3, родители) сразу после
     * классификации. Используется:
     *   - LibraryRetriever.executeLibrarySearch: Phase 1 ищет только по
     *     main-концептам; Phase 2 ре-ранжирует по наличию
     *     additional-терминов.
     *   - deepExtractPage: строит cursor.mainConcept / cursor.
     *     additionalConcepts по этому флагу (не по строке класса —
     *     разделение остаётся локальным в ConceptBuilder).
     *
     * Optional + default false → совместимость: литералы Concept без isMain
     * обрабатываются как "additional" фильтрами по `c.isMain`.
     *
     * Multi-concept Class-1 ("лимфома саркома" → два nosology) → оба
     * получают isMain: true.
     */
    isMain?: boolean;
    /** [FIX] Classification source from ConceptClassifier. */
    classificationSource?: string;
    /**
     * Концепт прошёл только Tier-6 default (не словарь, не морфология) и
     * был демоушнут из main → additional (weight ≤1.5). Флаг — для
     * диагностики и логов.
     */
    tier6Demoted?: boolean;
    /**
     * Ставится на ЕДИНСТВЕННЫЙ продвинутый концепт, когда ни одного
     * надёжного main нет (все Tier-6). Сигнал для gather: пропускать
     * тяжёлые стадии fallback (body/obsidian) — поиск по шумовому якорю
     * не оправдывает полных обходов корпуса.
     */
    lowConfidenceAnchor?: boolean;
    /** [ВОЛНА 21 / R2] Концепт-фрагмент: униграмм, извлечённый блоком
     * «анатомия-токены из multi-word фразы» (:889–908). Создан как
     * additional-материал (isMain:false ПО ДИЗАЙНУ) — 6b-eligible его
     * исключает: голова фрагмента составного термина — не якорь (F4
     * аудита red-marrow: «мозг» из «костный мозг» = brain, другой орган).
     * Читатель один — normalizeAnchorConcepts; на поиск концепт влияет
     * как прежде (термы участвуют в Phase 1/2). */
    isPhraseFragment?: boolean;
    /** Domain key(s) — string или string[] для мульти-домена; ссылается на
     * секцию _domains в medical-translations.json. */
    domain?: string | string[];
    /** Parent terms для chapter explosion (Level 2). Только term-level
     * поле — НЕ наследуется от _domains[domain].parentTerms. */
    parents?: string[];
    /** [ВОЛНА 7 / K25] Исходные main-концепты запроса, чьи parents содержат
     * этого родителя (заполняет buildParentRoundConcepts; MERGE при дедупе).
     * Потребитель — solo-исключение multiWordParentSoloPass
     * (LibraryExtendedPass): guard «исходный концепт внутри главы»
     * проверяет только их, НЕ любые концепты запроса. */
    fromConcepts?: string[];
    // Поля domainTags / domainChapterPatterns ранее существовали и были
    // удалены (0 читателей). Теги/паттерны доменов читаются напрямую из
    // aliasState.domainRegistry в LibraryRetriever (buildDomainChaptersCache,
    // discoverDomainHeadings).
}

/**
 * Options for buildConcepts.
 */
export interface BuildConceptsOptions {
    /**
     * Enable Tier 5 (vault context classification via plugin).
     * Default: true. When false (or plugin missing), only sync tiers 1-4, 6 run.
     */
    useVaultContext?: boolean;
    /**
     * Enable intent detection (IntentResolver.detectIntentConcepts).
     * Default: true. Disable for performance when intent is irrelevant.
     */
    useIntentResolver?: boolean;
    /**
     * [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Опциональный sink: заполняется чистым
     * наблюдением (роли/fsLayer/эхо/ранги 6b) — на концепты НЕ влияет
     * (инвариант §5.1 спеки волны 4, смоук-секция D: 12/12 байт-в-байт).
     * Передаёт LibraryQueryIntake (resolveGatherInput).
     */
    roleTelemetry?: RoleTelemetrySink;
}

// ============================================================================
//  Regex patterns (extended from audit)
// ============================================================================

/**
 * Species patterns (Russian): "у кошек", "у собак", etc.
 *
 * Граница слова — явные char classes, НЕ \b (\b в JS regex не работает с
 * кириллицей: \w=[a-zA-Z0-9_]) — иначе 0 matches для «лимфома у кошек»,
 * «У кошек». Конец слова — lookahead-вариант: regex применяется через
 * matchAll() с чтением capture group 1, lookahead не «съедает» trailing
 * boundary char и позволяет матчить смежные вхождения («у кошек, у собак»).
 */
// [KH-3 / P1-шов → Спринт 1 / E9] В граничные классы добавлено «:»:
// клиническая запись «у кроликов:» (двоеточие после видовой группы) раньше
// не матчилась — вид терялся на этапе S0. Оба класса (ведущий и lookahead),
// симметрично запятой/точке. Регресс-контроль: «у кошек» и «лимфома у кошек»
// матчатся как раньше (E9-приёмка: вид канонизирован, прежние матчи живы).
const SPECIES_RU_REGEX = /(?:^|\s|[,.;:!?«»"'()\[\]{}])у\s+(кошек|собак|лошадей|коров|коз|свиней|кроликов|птиц|грызунов|хомяков|черепах|попугаев)(?=\s|$|[,.;:!?«»"'()\[\]{}])/gi;

/**
 * Species canonical mapping (RU declined form → canonical nominative plural).
 * Used to normalize "у кошек" → source="кошки" (matches SUBSUBJECT_TERMS /
 * aliasCache canonical form).
 */
const SPECIES_CANONICAL: Record<string, string> = {
    'кошек': 'кошки',
    'собак': 'собаки',
    'лошадей': 'лошади',
    'коров': 'коровы',
    'коз': 'козы',
    'свиней': 'свиньи',
    'кроликов': 'кролики',
    'птиц': 'птицы',
    'грызунов': 'грызуны',
    'хомяков': 'хомяки',
    'черепах': 'черепахи',
    'попугаев': 'попугаи',
};

/**
 * Latin named entities: Patnaik, Bostock, MCT, WHO.
 * Matches Capitalized words ≥4 chars (Patnaik) OR ALL-CAPS abbreviations ≥2 chars.
 */
// Кириллические ALL-CAPS аббревиатуры (МРТ, ПЦР, КТ); граница — negative
// lookbehind/ahead (\b не работает с кириллицей).
const NAMED_ENTITY_REGEX = /(?<![A-Za-zА-ЯЁа-яё])([A-Z][a-z]{3,}|[A-Z]{2,}|[А-ЯЁ]{2,})(?![A-Za-zА-ЯЁа-яё])/g;

/**
 * Grade patterns: "high grade", "low grade".
 */
const GRADE_REGEX = /\b(high|low)\s+grade\b/gi;

/**
 * Stage patterns: "stage II", "stage 2".
 */
const STAGE_REGEX = /\bstage\s+(iv|iii|ii|i|1|2|3|4)\b/gi;

// ============================================================================
//  Helpers (preserved + extended from audit)
// ============================================================================

// Предикат «Class-1» (main) класса концепта. ConceptBuilder — единый
// источник истины, что считается main: downstream-потребители читают только
// флаг `c.isMain`, не строку класса. Централизация защищает от дрейфа:
// новая Class-1 категория обновляется здесь — все читатели c.isMain
// подхватывают автоматически.
//
// ⚠ Экспорт сегодня без внешних потребителей: LibraryScoring не использует
// (там класс — только для веса), остальные читают флаг. Кандидат на снятие
// export-модификатора.
export function isMainConceptClass(cls: ConceptClass): boolean {
    // laboratory — main-концепт (важная цель поиска).
    return cls === 'nosology' || cls === 'drug' || cls === 'entity' || cls === 'laboratory';
}

// [FIX P1-10 + C2.1 / OVERHAUL] ЕДИНЫЙ предикат «ненадёжного якоря»:
// ВСЕ главные концепты запроса несут lowConfidenceAnchor (документированная
// семантика гейта; прежние some-лукапы в 6 сайтах расходились с докой и
// друг с другом — латентный путь: applyComparisonPromotion добавляет mains
// ПОСЛЕ простановки флага, some пропускал надёжный main в гейте).
// Consumers: LibraryDeepSearch (2 точки), LibraryRetriever (терминал +
// трейс-снапшот), LibraryExtendedPass (2 точки).
export function isLowConfidenceMainAnchor(concepts: readonly Concept[]): boolean {
    const mains = concepts.filter(c => c.isMain === true);
    if (mains.length === 0) return false;
    return mains.every(c => c.lowConfidenceAnchor === true);
}

// ЕДИНСТВЕННЫЙ источник истины «main-концепт» — флаг isMain (решение
// владельца). Класс — только для ВЕСА (CLASS_WEIGHTS) и классификации, НЕ
// для фильтрации/селекции. ConceptBuilder проставляет
// isMain = isMainConceptClass(class) во всех точках создания, поэтому для
// продакшн-концептов предикат идентичен классу; дрейф закрывается для
// внешних создателей (тестовые фикстуры, будущие пути), задающих флаг
// вручную. Все фильтры (каскад pass-1, computeSoftFilterPenalty,
// computeSubjectSubsubjectBoost, BodyConfirmer) читают ОДИН предикат.
export function isMainConcept(c: { isMain?: boolean }): boolean {
    return c.isMain === true;
}

// (createEmptyClassifierCache импортирован из ConceptClassifier и
// ре-экспортирован выше — локального определения нет.)

/**
 * Локальный токенизатор — режет запрос по не-буквенным границам (кириллица
 * и дефисы сохраняются), фильтрует пустые токены.
 *
 * Фильтрует ЗДЕСЬ (а не только в Stage 3): стоп-слова (isStop), чисто
 * числовые токены, минимальная длина (4 символа по умолчанию; 3 для
 * списков через запятую/точку с запятой — клинические признаки; 2 для
 * ALL-CAPS аббревиатур — МРТ, ПЦР). Stage 3 buildConcepts применяет те же
 * пороги ещё раз поверх.
 *
 * Словарный обход minLen: слово есть в aliasCache (medical-translations.json)
 * → это концепт по словарю, минимальная длина к нему не применяется
 * («зуб», «зуд» и другие короткие термины). Состояние словаря приходит явным
 * параметром aliasState от buildConcepts (раньше читался globalThis-мост
 * __noteAiAliasState, сеттера у которого не было, — обход был мёртв;
 * мост удалён).
 *
 * @param query       Source text (any casing).
 * @param aliasState  Словарь (AliasState) — для обхода minLen словарных терминов.
 * @returns           Array of lowercased tokens (длина ≥ 2/3/4 в зависимости от
 *                    категории, либо словарный термин; дедуплицированы).
 */
function tokenizeLocal(query: string, aliasState?: AliasState): string[] {
    if (!query) return [];
    // Для списков через запятую/точку с запятой (режим клинических признаков)
    // разрешаем 3-символьные токены («зуд» — критичный диагностический
    // симптом). Стоп-слова («для», «при», «под») фильтруются isStop() ниже.
    const isCommaList = query.includes(',') || query.includes(';');
    const defaultMinLen = isCommaList ? 3 : 4;
    const tokens: string[] = [];
    // Режем original-case запрос (ALL-CAPS детект до lowercasing).
    const cleanedRaw = query.replace(/[^A-Za-z\u0400-\u04FF0-9\-\s]/g, ' ');

    // Словарный обход minLen: ключ aliasCache = термин словаря
    // (medical-translations.json) → концепт по словарю, длина не важна
    // («зуб», 3 символа). Словарь приходит параметром; без состояния —
    // обычная проверка длины.

    for (const raw of cleanedRaw.split(/\s+/)) {
        if (!raw) continue;
        const t = raw.toLowerCase();
        // ALL-CAPS токенам (МРТ, ПЦР, КТ) — меньший minTokenLen.
        const isAllCaps = /^[A-ZА-ЯЁ]+$/.test(raw);
        const minTokenLen = isAllCaps ? 2 : defaultMinLen;
        // Словарный токен — обход minLen: слово в словаре = концепт по словарю.
        const isDictTerm = aliasState?.aliasCache?.has(t);
        // Стоп-слова и короткие токены фильтруем ЗДЕСЬ, не только в Stage 3.
        if (!isDictTerm && t.length < minTokenLen) continue;
        if (isStop(t)) continue;
        // Чисто числовые токены пропускаем.
        if (/^\d+$/.test(t)) continue;
        tokens.push(t);
    }
    return [...new Set(tokens)];
}

/**
 * Get aliases for a term — aliasCache lookup with LLM fallback via plugin.
 *
 * LLM-путь: plugin.libraryRetriever.generateEnglishAliases — публичный
 * типизированный метод LibraryRetriever (делегирует в хелпер
 * LibraryAliasDictionary.generateEnglishAliases).
 *
 * Side effect: caches generated aliases in `aliasState.aliasCache` so subsequent
 * lookups for the same term are O(1).
 *
 * @param term       Source term (any casing).
 * @param aliasState AliasState (aliasCache mutated on LLM success).
 * @param plugin     Optional plugin for LLM alias generation.
 * @returns          Array of EN aliases (lowercased). Empty if not found and
 *                   LLM fallback unavailable / failed.
 */
async function getAliases(
    term: string,
    aliasState: AliasState,
    plugin?: NoteAIAssistantPlugin,
): Promise<string[]> {
    const tl = term.toLowerCase().trim();
    if (!tl) return [];

    // 1. Cache lookup.
    // [S2-C / KM-3 — fix] Пустой массив НЕ считается разрешением: `[]` truthy
    // раньше возвращал [] ДО LLM-фолбэка — словарные записи с пустыми алиасами
    // навсегда блокировали LLM-обогащение фразовых термов (асимметрия стадий:
    // Stage 3 проверяет длину, Stage 2 — нет). Теперь фраза получает тот же
    // best-effort LLM-вызов, что и одиночный терм; успех кешируется как сегодня.
    // Провал LLM не кешируется (негативный TTL — вне спринта, задокументировано).
    const cached = aliasState.aliasCache.get(tl);
    if (Array.isArray(cached) && cached.length > 0) return cached;

    // 2. LLM fallback via plugin (best-effort — failures are non-fatal).
    // Метод generateEnglishAliases публичный у LibraryRetriever
    // (типизированный контракт, без кастов).
    if (plugin?.libraryRetriever) {
        try {
            const aliases = await plugin.libraryRetriever.generateEnglishAliases(tl);
            if (aliases && aliases.length > 0) {
                const clean = aliases
                    .map((a: any) => String(a).toLowerCase().trim())
                    .filter((a: string) => a.length > 0);
                if (clean.length > 0) {
                    aliasState.aliasCache.set(tl, clean);
                    return clean;
                }
            }
        } catch (e) {
            DebugLogger.lib?.warn?.(
                'ConceptBuilder.getAliases: LLM fallback failed',
                { term: tl, error: e },
            );
        }
    }

    return [];
}

/**
 * Stage 1 helper: extract multi-word phrases present in aliasCache.
 *
 * Walks aliasCache keys that contain space or hyphen and checks for word-boundary
 * match against the query. Returns matched phrases (lowercased, as stored in
 * aliasCache).
 *
 * Rationale: aliasCache may contain curated multi-word terms like
 * "mast cell tumor", "active charcoal", "high grade" — extracting them as a
 * single concept avoids splitting into individual low-signal tokens
 * ("mast" + "cell" + "tumor" would each be classified separately and likely
 * produce noise).
 *
 * @param query      Source query (any casing).
 * @param aliasState AliasState (aliasCache iterated).
 * @returns          Array of matched multi-word phrases (lowercased).
 */
function extractMultiWordPhrases(query: string, aliasState: AliasState): string[] {
    const phrases: Set<string> = new Set();
    const lower = query.toLowerCase();
    if (!lower) return [];

    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // \w не включает кириллицу — явные boundary char classes с диапазоном
    // \u0400-\u04FF.
    const makeRe = (key: string) => new RegExp(
        `(?<![A-Za-z\\u0400-\\u04FF0-9-])${escapeRegex(key)}(?![A-Za-z\\u0400-\\u04FF0-9-])`,
        'i',
    );

    // 1. Canonical keys (preserved from original implementation).
    for (const key of aliasState.aliasCache.keys()) {
        if (!key.includes(' ') && !key.includes('-')) continue;
        if (makeRe(key).test(lower)) phrases.add(key);
    }

    // 1b. EN multi-word aliases → RU canonical keys: «mast cell tumor» —
    // АЛИАС статьи «мастоцитома», а не ключ; проход 1 (RU-ключи) его не
    // видит, и фраза рассыпалась бы на Tier-6 мусорные токены. Обратный
    // проход даёт концепт RU-статьи. Стоимость — один проход по алиасам
    // словаря.
    for (const [key, aliases] of aliasState.aliasCache.entries()) {
        if (!aliases || aliases.length === 0) continue;
        for (const alias of aliases) {
            const a = alias.toLowerCase();
            if (a.length < 5 || (!a.includes(' ') && !a.includes('-'))) continue;
            if (makeRe(a).test(lower)) {
                phrases.add(key);
                break;
            }
        }
    }

    // Стем-матчинг многословных фраз: exact regex не матчит падежные формы
    // (query «карцинома молочной железы» vs ключ «молочная железа»). Решение:
    // стем каждого слова ключа, ВСЕ стемы обязаны быть в запросе.
    // Используется ЛОКАЛЬНЫЙ матчер (не wbContainsStem): wbContainsStem
    // блокирует прилагательные окончания («ой», «ый») — это убивает
    // субстантивированные прилагательные вроде «молочная»; для многословных
    // словарных ключей фраза заведомо именная, прилагательный чек не нужен и
    // вреден. Пример: ключ «молочная железа» → стемы [«молочн», «желез»] →
    // запрос «молочной железы» матчится по обоим.
    //
    // Прилагательные падежи обрабатываются в обе стороны: needle срезает
    // окончание прилагательного первым делом («бактериальный» →
    // «бактериальн»), haystack принимает прилагательные суффиксы из
    // ADJ_SUFFIXES («ого», «его», «ым»...). Риск false-positive лимитирован:
    // только многословные ключи, требуется ВСЕ слова ключа в запросе.
    const ADJ_NOM_ENDINGS = ['ый', 'ий', 'ой', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие'];
    const ADJ_SUFFIXES = new Set([
        'ый', 'ий', 'ой', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',   // им./вин. п.
        'ого', 'его', 'ому', 'ему',                            // род./дат. м./ср.
        'ым', 'им', 'ом', 'ем',                                // тв./пр. м.
        'ую', 'юю', 'ою', 'ею', 'ей',                          // вин./тв. ж.
        'ыми', 'ими', 'ых', 'их',                              // мн. п.
    ]);
    const stemMatchNoAdjCheck = (haystack: string, needle: string): boolean => {
        if (!needle || !haystack) return false;
        // 1. Exact word-boundary match (no stem needed).
        const low = haystack.toLowerCase();
        const needleLow = needle.toLowerCase();
        let from = 0;
        while (true) {
            const idx = low.indexOf(needleLow, from);
            if (idx === -1) break;
            const before = idx > 0 ? low[idx - 1] : '';
            const after = (idx + needleLow.length < low.length) ? low[idx + needleLow.length] : '';
            if (!/[a-zа-яё0-9-]/i.test(before) && !/[a-zа-яё0-9-]/i.test(after)) return true;
            from = idx + 1;
        }
        // 2. Stem prefix match (no adjective check — for dictionary noun phrases).
        // Порог 4 (стем ≥ 3) — чтобы короткие слова («рак», «кожи», «ток»)
        // во фразах вида «рак кожи» участвовали в стем-матчинге.
        if (needle.length >= 4 && /[а-яё]/i.test(needle)) {
            // Умное извлечение стема: срез хвостовых гласных + ь («печень» →
            // «печен»). Жёсткое slice(0, -2) неверно для окончаний длины 1
            // (железа → стем «желез», а не «желе»).
            // Прилагательное окончание срезается ПЕРВЫМ делом
            // («бактериальный» → «бактериальн», «молочная» → «молочн») —
            // иначе «й»/"ый" в хвосте не срезаются вовсе.
            let stem = needle;
            for (const adjEnd of ADJ_NOM_ENDINGS) {
                if (stem.length - adjEnd.length >= 3 && stem.toLowerCase().endsWith(adjEnd)) {
                    stem = stem.slice(0, -adjEnd.length);
                    break;
                }
            }
            while (stem.length > 3 && /[аяоеёэиыуюь]/i.test(stem[stem.length - 1])) {
                stem = stem.slice(0, -1);
            }
                // Стем ≥ 3 — для 4-5-символьных слов.
            if (stem.length >= 3) {
                // Whitelist русских именных суффиксов — защита от false
                // positives между разными леммами («железа» железа vs
                // «железо» железо): пустой + именные окончания 0-3 символов;
                // плюс прилагательные окончания (ADJ_SUFFIXES) — падежи
                // прилагательных внутри именной группы обязаны матчиться.
                const NOUN_SUFFIXES = new Set([
                    '',      // nominative singular
                    'а', 'у', 'ы', 'е', 'и', 'ю', 'я', 'ь',  // singular cases (1 char)
                    'ой', 'ей', 'ам', 'ах', 'ям', 'ях', 'ью', 'ом', 'ем', 'ов', 'ев', 'ём',  // 2 chars
                    'ек',  // irregular plural genitive (кошек, собак)
                    'ами', 'ями', 'ыми', 'ими', 'ах', 'ях',  // plural cases (3 chars)
                    'ых', 'их',  // plural genitive (для "молочных", "молочных желез")
                ]);
                from = 0;
                while (true) {
                    const idx = low.indexOf(stem, from);
                    if (idx === -1) break;
                    // Word boundary before stem.
                    if (idx > 0 && /[a-zа-яё0-9-]/i.test(low[idx - 1])) {
                        from = idx + 1;
                        continue;
                    }
                    // Суффикс — в whitelist именных суффиксов.
                    let wordEnd = idx + stem.length;
                    while (wordEnd < low.length && /[а-яё]/i.test(low[wordEnd])) wordEnd++;
                    const suffix = low.slice(idx + stem.length, wordEnd);
                    // Принимаются суффиксы из именного whitelist или
                    // прилагательные (ADJ_SUFFIXES, см. выше).
                    if (suffix.length <= 3 && (NOUN_SUFFIXES.has(suffix) || ADJ_SUFFIXES.has(suffix))) return true;
                    from = idx + 1;
                }
            }
        }
        return false;
    };

    for (const key of aliasState.aliasCache.keys()) {
        if (!key.includes(' ') && !key.includes('-')) continue;
        if (phrases.has(key)) continue;  // already matched via exact regex
        // Stem each word in key and check against query.
        const keyWords = key.split(/[\s-]+/).filter(w => w.length >= 3);
        if (keyWords.length < 2) continue;
        const allStemsMatch = keyWords.every(kw => stemMatchNoAdjCheck(lower, kw));
        if (allStemsMatch) {
            phrases.add(key);
            DebugLogger.lib?.debug?.('extractMultiWordPhrases: stem match', {
                key, query: lower.slice(0, 60),
                keyWords,
            });
        }
    }

    // 2. Synonyms → push CANONICAL (не сам синоним): «болезнь кушинга» —
    // синоним «гиперадренокортицизма» → пушим канон, его класс и aliases
    // работают ниже по конвейеру.
    if (aliasState.synonymForwardMap) {
        for (const [synonym, canonical] of aliasState.synonymForwardMap.entries()) {
            if (!synonym.includes(' ') && !synonym.includes('-')) continue;
            if (makeRe(synonym).test(lower)) phrases.add(canonical);
            // Синоним — также стем-матчингом.
            if (!phrases.has(canonical)) {
                const synWords = synonym.split(/[\s-]+/).filter(w => w.length >= 3);
                if (synWords.length >= 2 && synWords.every(sw => stemMatchNoAdjCheck(lower, sw))) {
                    phrases.add(canonical);
                }
            }
        }
    }

    // 3. Aliases → push CANONICAL: "cushing syndrome" — алиас «синдрома
    // кушинга» → пушим RU-канон; покрывает и EN-алиасы ("Addison's disease"
    // → «гипоадренокортицизм»).
    for (const [canonical, aliases] of aliasState.aliasCache.entries()) {
        for (const alias of aliases) {
            if (!alias.includes(' ') && !alias.includes('-')) continue;
            if (makeRe(alias).test(lower)) phrases.add(canonical);
            // Алиас — также стем-матчингом (EN-множественные и т.п.).
            if (!phrases.has(canonical)) {
                const aliasWords = alias.split(/[\s-]+/).filter(w => w.length >= 3);
                if (aliasWords.length >= 2 && aliasWords.every(aw => stemMatchNoAdjCheck(lower, aw))) {
                    phrases.add(canonical);
                }
            }
        }
    }

    return [...phrases];
}

/**
 * Stage 2 helper: extract species / named entities / grade / stage phrases
 * via regex.
 *
 *   - Species (RU): "у кошек" → canonical species term ("кошки")
 *   - Latin named entities: Patnaik, Bostock, MCT, WHO (≥4 chars Capitalized
 *     OR ALL-CAPS ≥2 chars)
 *   - Latin binomial: «Felis catus» — единая сущность, не два токена
 *   - Grade patterns: "high grade", "low grade"
 *   - Stage patterns: "stage II", "stage 2"
 *
 * Returns deduplicated array. Phrase casing is preserved for named entities
 * (so "Patnaik" stays capitalized — entity classifier tier 2 expects this).
 *
 * Для stage-фраз вызывается classifyConceptSync(phrase): если классификация
 * уже дала subsubject — оставляем; иначе (Tier 6 default nosology для
 * длинной EN-фразы) — переопределяем на subsubject (weight 1.5,
 * isMain=false) и кешируем под ключом фразы. Без переопределения
 * "stage 2" (длина 7 ≥ EN minLen, не глагол) получила бы nosology (isMain)
 * и загрязняла mainConcept. Числовой токен "2" отфильтрован в
 * tokenizeLocal — до классификатора не доходит.
 *
 * ВАЖНО: НЕ вызываем classifyConceptSync на слове "stage" — оно в
 * COMMON_GENERIC_WORDS → generic (Tier 2). Классифицируется именно фраза.
 *
 * @param query Source query (original casing).
 * @param state AliasState — для classifyConceptSync (нужен aliasMetadata/
 *              synonymForwardMap). Optional для backward-compat (если не
 *              передан — stage-cache-pre-population пропускается).
 * @param cache ClassifierCache — для pre-population (mutable). Optional.
 * @returns     Array of phrase strings (deduplicated).
 */
function extractSpeciesAndEntities(
    query: string,
    state?: AliasState,
    cache?: ClassifierCache,
): string[] {
    const phrases: string[] = [];
    if (!query) return phrases;

    // Species (Russian) — capture species word (not the leading "у").
    // Normalize declined form → canonical nominative plural.
    for (const m of query.matchAll(SPECIES_RU_REGEX)) {
        const speciesWord = m[1];
        const canonical =
            SPECIES_CANONICAL[speciesWord.toLowerCase()] ?? speciesWord;
        phrases.push(canonical);
    }

    // Latin named entities: Patnaik, Bostock, MCT, WHO.
    for (const m of query.matchAll(NAMED_ENTITY_REGEX)) {
        phrases.push(m[1]);
    }

    // Latin binomial («Felis catus», «Canis lupus») — ЕДИНАЯ сущность, не
    // два токена («Felis»→entity + «catus»→Tier-6 nosology — два
    // конкурирующих концепта одного биологического имени). Класс — entity
    // (Tier 2f матчит научные имена по original case); кэш-оверрайд —
    // страховка на случай lowercased-пути. Оба слова маркируются used ниже
    // по конвейеру (split фразы) → «catus» не попадёт в Stage 3 повторно.
    const BINOMIAL_REGEX = /(?<![A-Za-zА-ЯЁа-яё])([A-Z][a-z]{3,})\s+([a-z]{3,})(?![a-z])/g;
    for (const m of query.matchAll(BINOMIAL_REGEX)) {
        const binomial = `${m[1]} ${m[2]}`;
        phrases.push(binomial);
        if (cache) {
            cache.conceptClassCache.set(binomial.toLowerCase(), {
                class: 'entity',
                weight: CLASS_WEIGHTS.entity,
                source: 'tier2-entity',
            });
        }
    }

    // Grade patterns.
    for (const m of query.matchAll(GRADE_REGEX)) {
        phrases.push(m[0].toLowerCase());
    }

    // Stage patterns.
    for (const m of query.matchAll(STAGE_REGEX)) {
        const phrase = m[0].toLowerCase();
        phrases.push(phrase);

        // Pre-populate cache: "stage 2" → subsubject (не nosology).
        // classifyConceptSync классифицирует фразу; если уже subsubject —
        // оставляем (кеширование выполнено внутри classifyConceptSync),
        // иначе переопределяем на subsubject (weight 1.5, isMain=false),
        // чтобы фраза не загрязняла mainConcept. Классифицируется именно
        // фраза, не слово "stage" (см. docblock функции).
        if (state && cache) {
            const phraseLower = phrase.toLowerCase().trim();
            const phraseClass = classifyConceptSync(phrase, state, cache);
            if (phraseClass.class !== 'subsubject') {
                cache.conceptClassCache.set(phraseLower, {
                    class: 'subsubject',
                    weight: CLASS_WEIGHTS.subsubject,
                    source: 'tier3-subsubject',
                    canonicalSubsubject: 'stage',
                });
            }
        }
    }

    return [...new Set(phrases)];
}

/**
 * Stage 5 helper: reverse EN→RU alias lookup.
 *
 * For each term in concept.terms, find RU synonyms via bilingualReverseMap
 * and add them to concept.terms (deduplicated). Mutates concept in-place.
 *
 * bilingualReverseMap maps EN alias → list of RU canonical terms. It is built
 * lazily by `expandBilingualTokens` in LibraryAliasDictionary (Stage 1).
 *
 * Effect: a concept whose source is a RU term gets RU synonyms from other
 * RU terms that share the same EN alias. Example: "аспирин" and "парацетамол"
 * both map to "acetaminophen" → enriching "аспирин" concept adds "парацетамол"
 * to its terms (cross-synonym matching).
 *
 * No-op if bilingualReverseMap is null (not yet built) or concept has no terms.
 */
function enrichWithReverseAliases(concept: Concept, aliasState: AliasState): void {
    if (!aliasState.bilingualReverseMap) return;
    if (!concept.terms || concept.terms.length === 0) return;

    const additional: string[] = [];
    for (const term of concept.terms) {
        const lower = term.toLowerCase();
        const ruSynonyms = aliasState.bilingualReverseMap.get(lower);
        if (ruSynonyms && ruSynonyms.length > 0) {
            additional.push(...ruSynonyms);
        }
    }

    if (additional.length > 0) {
        concept.terms = [...new Set([...concept.terms, ...additional])];
    }
}

// ============================================================================
//  Main buildConcepts function (6-stage pipeline)
// ============================================================================

// Конвейер buildConcepts — 6 стадий:
//   1. Multi-word phrases из aliasCache (curated-термины с пробелом/дефисом) —
//      не разбивать "mast cell tumor" на 3 низко-сигнальных токена.
//   2. Phrase extraction (species, named entities, grade, stage, binomial).
//   3. Single tokens ≥4 chars (не стоп, не глагол) — batch classify через
//      classifyTokensBatch (синхронные tiers 1-4, 6; async Tier 5 vault для
//      токенов, упавших в Tier 6, при наличии plugin).
//   4. Intent-based implicit subsubject концепты (detectIntentConcepts):
//      implicit «лечение» для «чем лечить» и т.п.; пропускаются, если
//      subsubject с тем же source/canonical уже есть.
//   5. Reverse EN→RU alias lookup — обогащение concept.terms RU-синонимами
//      (bilingualReverseMap).
//   6. Anchor normalization (normalizeAnchorConcepts) — демоушн Tier-6
//      «главных», продвижение лучшего при полном отсутствии надёжных main.
//
// Soft-penalty model: чистые generic-токены (class='generic', weight=0.5) НЕ
// фильтруются безусловно — LibraryScoring применяет soft penalty через
// низкий вес. EXCEPTION: если уже есть не-generic концепты, generic-токены
// пропускаются (оптимизация — не гонять Tier 5 / LLM на низко-сигнальных
// токенах). Единственный концепт никогда не пропускается (иначе пустой
// результат ломает gather pipeline).
//
// Порядок результата: multi-word → phrases → tokens → implicit.
/**
 * Resolve domain metadata для терма.
 *
 * Запись терма несёт только `domain` (string | string[]) и опциональный
 * `parents` override: если явные parents есть — используются, иначе
 * undefined (fallback на parentTerms домена НЕТ). parents — исключительно
 * term-level поле: Domain (file scoping, Level 3) отделён от Parents
 * (chapter explosion, Level 2). domainTags/domainChapterPatterns сюда не
 * входят — теги/паттерны доменов читаются напрямую из
 * aliasState.domainRegistry в LibraryRetriever (buildDomainChaptersCache,
 * discoverDomainHeadings). Параметр _domainRegistry не используется.
 */
function resolveDomainMetadata(
    aliasEntry: Pick<Concept, 'domain' | 'parents' | 'abbreviations' | 'retrievalAliases'> | undefined,
    _domainRegistry: Map<string, { tags: string[]; chapterPatterns: string[] }> | undefined,
): Pick<Concept, 'domain' | 'parents' | 'abbreviations' | 'retrievalAliases'> {
    // [v3.3 / Fix A-бис — найдено гейтом verify_v33 B6d] Прежний guard
    // `if (!aliasEntry?.domain) return {}` выбрасывал parents бес-domain
    // записей: НИ одна запись фолбэк-словаря не имеет domain — W4-патч
    // (parents катагена = [волосяной фолликул], аденокарциномы = [опухоль,
    // молочная железа]) не доходил до концептов, и гейт взрыва
    // (hasDictionaryParents, ExtendedPass:1079) с раундом родителей
    // (buildConceptsFromParents:295) не видели их ДАЖЕ при main=катаген —
    // обесценивая W4 и обещанный каскад Fix A. parents — term-level поле
    // (DOM-Q2), от наличия domain не зависит: возвращаем оба поля
    // независимо; пусто обоих — прежний {} (нулевое поведение).
    if (!aliasEntry) return {};
    const { domain, parents, abbreviations, retrievalAliases } = aliasEntry;
    if (domain === undefined && parents === undefined && !abbreviations?.length && !retrievalAliases?.length) return {};
    return { domain, parents, abbreviations, ...(retrievalAliases?.length ? { retrievalAliases } : {}) };
}

/**
 * Build concepts from a user query — 6-stage pipeline (см. описание выше).
 *
 * @param query            User query string.
 * @param aliasState       AliasState (aliasCache, aliasMetadata,
 *                          bilingualReverseMap). Mutated: LLM-generated aliases
 *                          are cached in aliasCache.
 * @param classifierCache  ClassifierCache (shared with LibraryRetriever for
 *                          cross-query cache reuse). Optional — if omitted, an
 *                          ephemeral empty cache is created (no reuse across
 *                          calls).
 * @param plugin           NoteAIAssistantPlugin (for Tier 5 vault context +
 *                          LLM alias generation). Optional.
 * @param opts             BuildConceptsOptions. Defaults:
 *                          useVaultContext=true, useIntentResolver=true.
 * @returns                Array of Concept objects (may be empty for blank
 *                          query). Order: multi-word → phrases → tokens →
 *                          implicit.
 */
export async function buildConcepts(
    query: string,
    aliasState: AliasState,
    classifierCache?: ClassifierCache,
    plugin?: NoteAIAssistantPlugin,
    opts?: BuildConceptsOptions,
): Promise<Concept[]> {
    // [HOTFIX v1.2.1 / RT-type] Required<BuildConceptsOptions> после волны 4
    // (опциональное поле roleTelemetry?: RoleTelemetrySink) стал требовать его
    // и в литерале. Телеметрия читается из opts напрямую (Stage 5.6/6b, §5.1
    // волны 4 — на концепты не влияет), поэтому резолвим только два булевых
    // флага: типовая правка, нулевое runtime-изменение.
    const options: Required<Pick<BuildConceptsOptions, 'useVaultContext' | 'useIntentResolver'>>
        & BuildConceptsOptions = {
        useVaultContext: opts?.useVaultContext ?? true,
        useIntentResolver: opts?.useIntentResolver ?? true,
    };

    const cache: ClassifierCache = classifierCache ?? createEmptyClassifierCache();
    const concepts: Concept[] = [];
    const usedTokens = new Set<string>();
    const queryStr = (query || '').trim();

    if (!queryStr) return concepts;

    // Recognize requests for an aspect of a subject before token classification
    // or LLM alias generation. Preserve the phrase as a soft concept for ranking
    // and page focus; its constituent words must not become independent subjects.
    const implicitIntents = options.useIntentResolver ? detectIntentConcepts(queryStr) : [];
    const sectionPhrases = new Set<string>();
    for (const intent of implicitIntents) {
        if (!intent.matchedPhrases?.length) continue;
        const canonical = intent.source.toLowerCase();
        for (const phrase of intent.matchedPhrases) {
            sectionPhrases.add(phrase.toLowerCase());
            usedTokens.add(phrase.toLowerCase());
            for (const word of phrase.toLowerCase().split(/[^\p{L}\p{N}_]+/u)) if (word) usedTokens.add(word);
        }
        concepts.push({
            ...intent, isMain: false, canonicalSubsubject: canonical, classificationSource: 'intent-phrase',
            terms: [...new Set([canonical, ...getSubsubjectAliases(canonical, aliasState), ...intent.matchedPhrases])],
            ...resolveDomainMetadata(aliasState.aliasMetadata?.get(canonical), aliasState.domainRegistry),
        });
    }

    // ─── Stage 1: Multi-word phrases from aliasCache ──────────────────────
    // Curated multi-word terms (e.g. "mast cell tumor", "active charcoal")
    // take priority — they're high-confidence matches that should NOT be
    // split into individual tokens.
    const multiWordPhrases = extractMultiWordPhrases(queryStr, aliasState);
    // [HOTFIX v1.9.11 / CASE-FALLTHROUGH] Слова запроса (lowercase, ≥3) и
    // слова каждой фразы — для пометки ПАДЕЖНЫХ форм слов фраз как used
    // (см. блок Mark constituent words ниже): стем-равенство покрывает
    // генитив/дат/творит («красного» ≡ «красный», «костного» ≡ «костный»).
    const queryWords = queryStr.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(w => w.length >= 3);
    for (const phrase of multiWordPhrases) {
        const lower = phrase.toLowerCase();
        if (sectionPhrases.has(lower)) continue;
        const phraseWords = phrase.split(/[\s-]+/).map(w => w.toLowerCase()).filter(w => w.length >= 3);

        const classification: ConceptClassification = await classifyConcept(
            phrase, aliasState, cache, plugin,
            { useVaultContext: options.useVaultContext },
        );
        const aliasEntry = aliasState.aliasMetadata?.get(classification.canonical ?? lower)
            ?? aliasState.aliasMetadata?.get(lower);
        // classification.aliases (из Tier 1a/1b/1c) предпочтительнее —
        // покрывает и стем-матчнутые случаи. Цепочка: classification.aliases
        // → aliasCache.get(lower) → [phrase].
        const cachedAliases = classification.aliases
            ?? aliasState.aliasCache.get(lower)
            ?? [phrase];

        // Синонимы включаются в concept.terms — альтернативные имена того же
        // концепта обязаны участвовать в поиске: иначе
        // «гиперадренокортицизм» находит 4 терма, а синонимы «болезнь
        // кушинга» / «синдром кушинга» не участвуют — разные запросы одной
        // болезни дают разные кандидаты.
        const conceptSynonyms = aliasEntry?.synonyms ?? [];
        const allTerms = [...new Set([lower, ...cachedAliases, ...conceptSynonyms])];

        // [HOTFIX v1.9.11b / SYNONYM-SURFACE] Слова многословных RU-синонимов/
        // алиасов концепта участвуют в поглощении слов запроса НАРАВНЕ со
        // словами самой фразы. Причина: синоним-only словари — «красный
        // костный мозг» как синоним записи «костный мозг» БЕЗ собственного
        // ключа — извлекают КАНОН («костный мозг»), чьи слова не покрывают
        // «красного»; без синоним-поверхностей генитив утечёт в Stage 3 и
        // стем-коллизия («краснота» → эритема) снова захватит якорь
        // (вариант S смоука bug_cytology_marrow_sim). Поверхность, которая
        // МАТЧНУЛА запрос (ключ, синоним или алиас), должна съедать свои
        // слова — единая семантика для всех форм словаря. Только RU
        // многословные поверхности: EN-алиасы («bone marrow») не
        // пересекаются с RU-токенами, одиночные поверхности не расширяют
        // покрытия (и не создают ложных поглощений).
        const surfaceWords = [...phraseWords];
        for (const surf of [...conceptSynonyms, ...cachedAliases]) {
            const s = String(surf ?? '').toLowerCase();
            if (!/[а-яё]/i.test(s) || !/[\s-]/.test(s)) continue;
            for (const w of s.split(/[\s-]+/)) {
                if (w.length >= 3 && !surfaceWords.includes(w)) surfaceWords.push(w);
            }
        }

        concepts.push({
            terms: allTerms,
            source: phrase,
            class: classification.class,
            weight: classification.weight,
            synonyms: conceptSynonyms,
            canonicalSubsubject: classification.canonicalSubsubject,
            isMain: isMainConceptClass(classification.class),
            // [ВОЛНА 21 / R6-enabler] classificationSource копируется в концепт
            // как уже делают Stage 3 и блок фрагментов: без него 6b-ранг
            // словарной фразы считал dictHit=1 (не tier1), а R6-условие
            // «словарная anatomy» не могло сработать для Stage 1-фраз вовсе.
            classificationSource: classification.source,
            // Домен-метадата из словарного входа.
            ...resolveDomainMetadata(aliasEntry, aliasState.domainRegistry),
        });

        // Mark constituent words as used.
        for (const word of phrase.split(/[\s-]+/)) {
            if (word.length >= 3) {
                usedTokens.add(word.toLowerCase());
            }
        }

        // [HOTFIX v1.9.11 / CASE-FALLTHROUGH] Падежные формы слов фразы в
        // ЗАПРОСЕ тоже помечаются used. Раньше usedTokens получал только
        // НОМИНАТИВЫ слов КЛЮЧА («красный», «костный», «мозг»), а в запросе
        // стоят падежные формы («красного», «костного», «мозга"): точный
        // фильтр Stage 3 их пропускал, и генитив проваливался в одиночную
        // классификацию — стем «красн» от «красного» ловил чужую словарную
        // запись («краснота» → эритема: nosology, isMain) и захватывал якорь
        // запроса («цитология красного костного мозга» → полка эритемы,
        // при том что «красный костный мозг» и «цитология костного мозга»
        // работают: там слова совпадают с номинативами точностью).
        // Фикс: слово запроса, стем-равное слову извлечённой фразы ИЛИ её
        // синоним-поверхности (wordsStemEqual — двунаправленный лёгкий стем,
        // surfaceWords — см. SYNONYM-SURFACE выше), считается съеденным
        // фразой — семантика «слово покрыто фразой» честна и для падежей.
        // parseQueryStructure заодно видит consumedByPhrase=true
        // (слово ДЕЙСТВИТЕЛЬНО съедено) — роли структуры не деградируют.
        for (const qw of queryWords) {
            if (usedTokens.has(qw)) continue;
            if (surfaceWords.some(pw => wordsStemEqual(pw, qw))) {
                usedTokens.add(qw);
            }
        }

        // Anatomy-токены из multi-word фразы → отдельные концепты (isMain:false).
        // [ВОЛНА 21 / R2] Каждый такой концепт помечается isPhraseFragment —
        // 6b его не продвигает (см. normalizeAnchorConcepts): униграмм-голова
        // фрагмента лексикализованного составного термина («мозг» из «костный
        // мозг») — не интент запроса. Концепт остаётся additional-материалом
        // поиска — пометка меняет только якорность, не recall.
        for (const word of phrase.split(/[\s-]+/)) {
            const wordLower = word.toLowerCase();
            if (wordLower.length < 4) continue;
            if (!ANATOMY_INDICATORS.has(wordLower)) continue;
            if (concepts.some(c => c.source.toLowerCase() === wordLower)) continue;
            const wordAliasEntry = aliasState.aliasMetadata?.get(wordLower);
            const wordClassification = classifyConceptSync(wordLower, aliasState, cache);
            concepts.push({
                terms: [...new Set([wordLower, ...(wordAliasEntry ? aliasState.aliasCache.get(wordLower) ?? [] : [])])],
                source: word,
                class: wordClassification.class,
                weight: wordClassification.weight,
                synonyms: wordAliasEntry?.synonyms ?? [],
                isMain: false,
                classificationSource: wordClassification.source,
                isPhraseFragment: true,
                // Домен — из словарного входа слова.
                ...resolveDomainMetadata(wordAliasEntry, aliasState.domainRegistry),
            });
        }
    }

    // ─── Stage 2: Existing phrase extraction (species, entities, grade, stage)
    // [H-3 FIX / ВОЛНА 1] Пометить ИСХОДНЫЕ (падежные) формы видовых слов в
    // usedTokens ДО Stage 3: SPECIES_RU_REGEX матчит «у кошек» → в phrases
    // идёт только канон («кошки»); Stage 2 помечал в usedTokens один канон,
    // исходная форма «кошек» оставалась вне множества → Stage 3 создавал
    // ВТОРОЙ species-концепт (source='кошек'): контракт IntentResolver «ровно
    // один species-концепт» нарушался, coverage-знаменатель видов ×2, термы
    // задваивались. Теперь падежная форма помечена сразу.
    for (const m of queryStr.matchAll(SPECIES_RU_REGEX)) {
        usedTokens.add(m[1].toLowerCase()); // исходная падежная форма («кошек»)
    }
    // aliasState + cache передаются, чтобы extractSpeciesAndEntities
    // pre-populate'ила кеш для stage-фраз ("stage 2" → subsubject).
    const existingPhrases = extractSpeciesAndEntities(queryStr, aliasState, cache);
    for (const phrase of existingPhrases) {
        const lower = phrase.toLowerCase();
        if (usedTokens.has(lower)) continue;

        const classification: ConceptClassification = await classifyConcept(
            phrase, aliasState, cache, plugin,
            { useVaultContext: options.useVaultContext },
        );
        const aliases = await getAliases(phrase, aliasState, plugin);

        // Stage 2 читает синонимы из aliasMetadata (как Stage 1 и 3).
        const aliasEntryS2 = aliasState.aliasMetadata?.get(lower);
        // Синонимы — в terms (как в Stage 1).
        const synonymsS2 = aliasEntryS2?.synonyms ?? [];
        concepts.push({
            terms: [...new Set([lower, ...aliases, ...synonymsS2])],
            source: phrase,
            class: classification.class,
            weight: classification.weight,
            synonyms: synonymsS2,
            canonicalSubsubject: classification.canonicalSubsubject,
            // Class-1 (drug/nosology/entity/laboratory) → main. Named
            // entities (Patnaik, Bostock, MCT, WHO) — entity (Class-1) →
            // isMain: true; species (кошки, собаки) → isMain: false.
            isMain: isMainConceptClass(classification.class),
            // [ВОЛНА 21 / R6-enabler] тот же фикс, что Stage 1: источник
            // классификации — в концепт (dictHit 6b / R6-условие).
            classificationSource: classification.source,
        });

        usedTokens.add(lower);
        // Also mark constituent words of multi-word phrases (e.g. "high grade"
        // → mark "high" + "grade").
        for (const w of phrase.split(/[\s-]+/)) {
            if (w) usedTokens.add(w.toLowerCase());
        }
    }

    // ─── Stage 3: Single tokens (minLength from tokenizeLocal) ──────────
    // Тот же minLength, что в tokenizeLocal (жёсткий >= 4 здесь убивал
    // 3-символьные токены списков — «зуд», уже пропущенные токенизатором).
    // Словарным термам — обход minLen: aliasState передан параметром в
    // buildConcepts, словарь живой — «зуб» это концепт по словарю.
    const stage3MinLen = (queryStr.includes(',') || queryStr.includes(';')) ? 3 : 4;
    // [DICT-BYPASS / правило пользователя 2026-09-25] Словарное слово НЕ
    // фильтруется глагольной эвристикой: словарь авторитетнее морфологии
    // («непроходимость» — item словаря, а не инфинитив). Раньше !isVerbWord
    // стоял в &&-цепочке РАНЬШЕ словарного обхода — verb-подобный словарный
    // термин терялся ещё до классификации. MinLen-обход уже был; теперь и
    // verb-обход. (Корневой -ость-фикс — в TextUtils.isVerbWord.)
    const tokens = tokenizeLocal(queryStr, aliasState).filter(
        t =>
            !usedTokens.has(t.toLowerCase()) &&
            !isStop(t) &&
            (aliasState.aliasCache.has(t) || (!isVerbWord(t) && t.length >= stage3MinLen)),
    );

    // Batch classify: синхронные tiers (1-4, 6), затем async Tier 5 (vault)
    // для токенов, упавших в Tier 6.
    const classifications = await classifyTokensBatch(
        tokens, aliasState, cache,
        options.useVaultContext ? plugin : undefined,
    );

    // LLM-fallback для токенов без aliases: сбор идёт ПОСЛЕ синхронной
    // классификации (класс каждого токена уже известен). Для non-generic
    // токенов без aliases (classification.aliases undefined и aliasCache
    // пуст) — getAliases() параллельно через Promise.all. НЕ вызывается для
    // generic-токенов (нет смысла переводить), токенов без plugin и токенов
    // с уже найденными aliases (Tier 1 или aliasCache hit).
    const tokensNeedingLlm: { token: string; lower: string }[] = [];
    for (const token of tokens) {
        const lower = token.toLowerCase();
        const cls = classifications.get(lower);
        if (!cls) continue;
        if (cls.class === 'generic') continue;
        if (cls.aliases && cls.aliases.length > 0) continue;
        const cached = aliasState.aliasCache.get(lower);
        if (cached && cached.length > 0) continue;
        tokensNeedingLlm.push({ token, lower });
    }

    // LLM-fallback параллельно (если plugin доступен и есть tokens без aliases).
    const llmAliasesMap = new Map<string, string[]>();
    if (plugin && tokensNeedingLlm.length > 0) {
        const llmResults = await Promise.all(
            tokensNeedingLlm.map(async ({ token, lower }) => {
                try {
                    const cls = classifications.get(lower);
                    const aliases = cls?.class === 'subsubject'
                        ? getSubsubjectAliases(cls.canonical ?? lower, aliasState)
                        : await getAliases(token, aliasState, plugin);
                    return { lower, aliases };
                } catch (e) {
                    DebugLogger.lib?.warn?.(
                        'ConceptBuilder.Stage3: LLM alias fallback failed',
                        { token, error: e },
                    );
                    return { lower, aliases: [] as string[] };
                }
            }),
        );
        for (const { lower, aliases } of llmResults) {
            if (aliases.length > 0) llmAliasesMap.set(lower, aliases);
        }
    }

    // Двухпроходная обработка — фильтрация generic-шума не зависит от
    // порядка токенов. В однопроходной версии generic-токен, обработанный
    // ПЕРВЫМ (когда concepts ещё пуст), добавлялся — и generic-шум в
    // результате зависел от порядка слов в запросе. Pass 1 добавляет все
    // НЕ-generic концепты; Pass 2 добавляет generic ТОЛЬКО если Pass 1 дал
    // ноль (не оставлять пустой результат).
    const genericTokens: Array<{ token: string; lower: string; classification: ConceptClassification }> = [];

    for (const token of tokens) {
        const lower = token.toLowerCase();
        const classification = classifications.get(lower);
        if (!classification) continue;

        // Defer generic tokens to Pass 2.
        if (classification.class === 'generic') {
            genericTokens.push({ token, lower, classification });
            continue;
        }

        // Падежная/синонимичная форма свелась к канону
        // (classification.canonical — Tier 1a/1b/1c). Домен/parents/синонимы —
        // из КАНОНИЧЕСКОГО входа словаря: иначе «цистита» теряет
        // domain:nephrology и parents:[почки] входа «цистит», которые
        // номинативный «цистит» получает (асимметрия падежей).
        const aliasEntry = aliasState.aliasMetadata?.get(classification.canonical ?? lower)
            ?? aliasState.aliasMetadata?.get(lower);
        // Цепочка aliases: classification.aliases (покрывает стем-случаи:
        // холангита → холангит → cholangitis) → aliasCache.get(lower) →
        // llmAliasesMap.get(lower) (LLM-fallback, посчитан выше) → [].
        const cachedAliases = classification.aliases
            ?? aliasState.aliasCache.get(lower)
            ?? llmAliasesMap.get(lower)
            ?? [];

        // Синонимы — в terms (как Stage 1/2). Критично для однословных
        // канонов: синонимы «гиперадренокортицизма» («болезнь кушинга»,
        // «синдром кушинга») обязаны участвовать в поиске.
        const stage3Synonyms = aliasEntry?.synonyms ?? [];
        concepts.push({
            terms: [...new Set([lower, ...cachedAliases, ...stage3Synonyms,
                ...(classification.class === 'subsubject'
                    ? getSubsubjectAliases(classification.canonical ?? lower, aliasState) : [])])],
            source: token,
            class: classification.class,
            weight: classification.weight,
            synonyms: stage3Synonyms,
            canonicalSubsubject: classification.canonicalSubsubject,
            // Class-1 → main. Типичный случай Stage 3: «мастоцитома»
            // (nosology), «преднизолон» (drug), «холангит» (nosology) →
            // isMain: true. Мульти-concept Class-1 («лимфома саркома») →
            // оба isMain: true.
            isMain: isMainConceptClass(classification.class),
            classificationSource: classification.source,
            // Домен — из словарного входа.
            ...resolveDomainMetadata(aliasEntry, aliasState.domainRegistry),
        });
    }

    // Pass 2: Add generic tokens ONLY if no non-generic concepts were found.
    // This prevents empty result while keeping generic noise out when real
    // concepts exist.
    if (!concepts.some(c => c.classificationSource !== 'intent-phrase')) {
        for (const { token, lower, classification } of genericTokens) {
            // Канон — как в Pass 1 (синонимы из канонического входа).
            const aliasEntry = aliasState.aliasMetadata?.get(classification.canonical ?? lower)
                ?? aliasState.aliasMetadata?.get(lower);
            const cachedAliases = classification.aliases
                ?? aliasState.aliasCache.get(lower)
                ?? llmAliasesMap.get(lower)
                ?? [];
            const stage3Synonyms = aliasEntry?.synonyms ?? [];
            concepts.push({
                terms: [...new Set([lower, ...cachedAliases, ...stage3Synonyms,
                ...(classification.class === 'subsubject'
                    ? getSubsubjectAliases(classification.canonical ?? lower, aliasState) : [])])],
                source: token,
                class: classification.class,
                weight: classification.weight,
                synonyms: stage3Synonyms,
                canonicalSubsubject: classification.canonicalSubsubject,
                isMain: isMainConceptClass(classification.class),
                classificationSource: classification.source,
                ...resolveDomainMetadata(aliasEntry, aliasState.domainRegistry),
            });
        }
    }

    // ─── Stage 4: Intent-based implicit subsubject concepts ──────────────
    // detectIntentConcepts returns IntentConcept objects (isImplicit=true,
    // class='subsubject', intentDescription set). IntentConcept.source IS
    // already the canonical subsubject term (e.g. "лечение", "диагностика"),
    // so we use it directly as `canonical` and enrich with subsubject aliases
    // (from SUBSUBJECT_SYNONYMS) and de-duplicate against existing subsubject
    // concepts.
    if (options.useIntentResolver) {
        const implicitConcepts: IntentConcept[] = implicitIntents;

        for (const implicit of implicitConcepts) {
            // For IntentConcept, source IS the canonical subsubject term.
            const canonical = implicit.source;
            const exists = concepts.some(c =>
                c.class === 'subsubject' && (
                    c.source.toLowerCase() === canonical.toLowerCase() ||
                    (c.canonicalSubsubject ?? c.source).toLowerCase() === canonical.toLowerCase()
                ),
            );
            if (exists) continue;

            // Enrich with canonical subsubject aliases (RU + EN variants
            // from SUBSUBJECT_TERMS / SUBSUBJECT_SYNONYMS).
            // getSubsubjectAliases читает синонимы из aliasMetadata (JSON);
            // fallback на hardcoded SUBSUBJECT_SYNONYMS покрывает синонимы,
            // которых ещё нет в JSON.
            const subsubjectAliases = getSubsubjectAliases(canonical, aliasState);
            const terms = new Set<string>([canonical.toLowerCase()]);
            for (const a of subsubjectAliases) terms.add(a.toLowerCase());
            for (const t of implicit.terms) terms.add(t.toLowerCase());

            // Домен-метадата для implicit-концептов: lookup canonical в
            // aliasMetadata, если найден — resolveDomainMetadata (иначе —
            // SUBSUBJECT_DOMAIN_MAP в LibraryRetriever как fallback).
            const implicitAliasEntry = aliasState.aliasMetadata?.get(canonical.toLowerCase());

            concepts.push({
                terms: [...terms],
                source: implicit.source,
                class: 'subsubject',
                weight: implicit.weight,
                synonyms: implicit.synonyms ?? [],
                isImplicit: true,
                intentDescription: implicit.intentDescription,
                canonicalSubsubject: canonical,
                // Домен из aliasMetadata; если нет — LibraryRetriever
                // возьмёт SUBSUBJECT_DOMAIN_MAP.
                ...resolveDomainMetadata(implicitAliasEntry, aliasState.domainRegistry),
            });
        }
    }

    // ─── Stage 5: Reverse EN→RU alias lookup ─────────────────────────────
    // For each concept, enrich terms with RU synonyms via bilingualReverseMap.
    // Mutates concepts in-place (terms arrays extended).
    for (const concept of concepts) {
        enrichWithReverseAliases(concept, aliasState);
    }

    // ─── Stage 5.5: Structure-lite parse (ВОЛНА 2 / STRUCTURE-LITE) ──────
    // Роли токенов запроса для 6b-нормализации якорей (N1 / G-инверсия) и
    // будущих потребителей (R2-триггер RS — волна 6: partnerStem). Вызов
    // ПОСЛЕ Stage 3: классификации токенов уже известны — это classHints
    // для G-инверсии (функциональные головы = subsubject-класс). ПОСЛЕ
    // Stage 4/5: usedTokens финален (implicit-концепты Stage 4 и EN-обогащение
    // Stage 5 съеденных токенов не добавляют). Парсер — чистая функция с
    // инъекцией решёток (SPECIES_DIRECT, SUBSUBJECT_TERMS, isStop); отказ =
    // деградация к текущему поведению (guard §4.2 спеки).
    const classHints = new Map<string, string>();
    for (const [tokenLower, cls] of classifications) {
        classHints.set(tokenLower, cls.class);
    }
    let structure: QueryStructure | undefined;
    try {
        structure = parseQueryStructure(queryStr, {
            usedTokens,
            speciesSet: SPECIES_DIRECT,
            isStop,
            classHints,
            subsubjectCanonSet: SUBSUBJECT_TERMS,
        });
    } catch {
        // Недостижимо для строковых входов, но §4.2: деградация вместо
        // падения всей сборки концептов.
        structure = undefined;
    }

    // ─── Stage 5.6: Echo-пас G4 (ВОЛНА 3 / ЭХО-G4) ──────────────────────
    // Толерантный стем-эхо по ролям структуры (спека §3.3): только
    // существительные-кандидаты (head / modifier-gen / functional-head),
    // не съеденные Stage 1/2 (consumedByPhrase — Stage 1 владеет), только
    // 5-символьные RU-токены (K7). Результат — голосующий приор для 6b
    // (echoMult ×1.2 для тяжёлых классов): эхо НЕ фильтрует eligible, НЕ
    // меняет класс/вес концептов, НЕ воскрешает two-pass-дропнутые generic.
    // Без структуры / parseQuality 'none' — эхо-пас пропускается целиком
    // (инвариант деградации §5.2 спеки волны 3).
    const echoClasses = new Map<string, { cls: string; source: string; canonical: string }>();
    if (structure && structure.parseQuality !== 'none') {
        for (const t of structure.tokens) {
            if (t.role !== 'head' && t.role !== 'modifier-gen' && t.role !== 'functional-head') continue;
            if (t.consumedByPhrase) continue;
            try {
                const echo = echoStemDictionaryClass(t.lower, aliasState);
                if (echo) echoClasses.set(t.lower, echo);
            } catch {
                // Деградация вместо падения сборки (§4.2 волны 2).
            }
        }
    }
    // ─── Stage 5.7: Synonym-duplicate merge (ВОЛНА 21 / R4) ───────────────
    // Одна словарная запись = один концепт (F5 аудита red-marrow): запрос
    // «красный костный мозг» порождает ДВА концепта одной записи — ключ
    // «костный мозг» (подфраза запроса) и ключ «красный костный мозг»
    // (синоним, зарегистрированный и отдельной записью) — с разными
    // term-наборами: дробление ранга 6b (posPen) и diversity-сигнала.
    // Канонизация: synonymForwardMap резолвит source (синоним/EN-алиас →
    // канонический ключ; DICT-FIRST-4 регистрирует и алиасы) — один канон
    // = одна запись. Выживший: source === канон (иначе первый встреченный);
    // terms/synonyms — union (source-терм выжившего остаётся индексом 0);
    // class/weight/isMain/domain — выжившего (та же запись). Выживший
    // занимает позицию ПЕРВОГО представителя группы (posPen 6b честен).
    // Слияние ИДЕМПЕНТНО (union) и НЕ зависит от структуры. Записи без
    // synonymForwardMap (старое состояние) — этап скипается целиком.
    const synonymMerges: Array<{ absorbed: string; into: string }> = [];
    if (aliasState.synonymForwardMap && aliasState.synonymForwardMap.size > 0) {
        try {
            const forwardMap = aliasState.synonymForwardMap;
            const canonicalOf = (c: Concept): string => {
                const low = String(c.source).toLowerCase().trim();
                return forwardMap.get(low) ?? low;
            };
            // Группы по канону (интересны только из ≥2 участников).
            const groupCount = new Map<string, number>();
            const canonByConcept = new Map<Concept, string>();
            for (const c of concepts) {
                const canon = canonicalOf(c);
                canonByConcept.set(c, canon);
                groupCount.set(canon, (groupCount.get(canon) ?? 0) + 1);
            }
            // Выживший по канону: предпочтение source === канон.
            const survivorByCanon = new Map<string, Concept>();
            for (const c of concepts) {
                const canon = canonByConcept.get(c)!;
                if ((groupCount.get(canon) ?? 0) < 2) continue;
                const cur = survivorByCanon.get(canon);
                if (!cur) { survivorByCanon.set(canon, c); continue; }
                if (String(cur.source).toLowerCase().trim() !== canon
                    && String(c.source).toLowerCase().trim() === canon) {
                    survivorByCanon.set(canon, c);
                }
            }
            // Пересборка: поглощаемые выпадают, термы — в выжившего.
            const mergedConcepts: Concept[] = [];
            for (const c of concepts) {
                const canon = canonByConcept.get(c)!;
                const survivor = (groupCount.get(canon) ?? 0) >= 2
                    ? survivorByCanon.get(canon) : undefined;
                if (!survivor || c === survivor) { mergedConcepts.push(c); continue; }
                survivor.terms = [...new Set([...survivor.terms, ...c.terms])];
                survivor.abbreviations = [...new Set([...(survivor.abbreviations ?? []), ...(c.abbreviations ?? [])])];
                survivor.synonyms = [...new Set([
                    ...(survivor.synonyms ?? []), ...(c.synonyms ?? []),
                ])];
                if (c.retrievalAliases?.length) {
                    survivor.retrievalAliases = [...new Set([...(survivor.retrievalAliases ?? []), ...c.retrievalAliases])];
                }
                synonymMerges.push({ absorbed: String(c.source), into: String(survivor.source) });
            }
            if (mergedConcepts.length !== concepts.length) {
                concepts.length = 0;
                concepts.push(...mergedConcepts);
                DebugLogger.lib?.info?.('ConceptBuilder.buildConcepts: synonym-merge', {
                    query: queryStr.slice(0, 60),
                    merges: synonymMerges.map(m => `${m.absorbed} -> ${m.into}`),
                    conceptsBefore: mergedConcepts.length + synonymMerges.length,
                    conceptsAfter: mergedConcepts.length,
                });
            }
        } catch {
            // Деградация вместо падения сборки (прецедент §5.2 волны 3):
            // сбой слияния — работаем с несшитыми концептами.
        }
    }

    // Телеметрия флипа якоря (main до/после Stage 6) — снимок ДО вызова 6b.
    const mainBeforeStructure = concepts.filter(c => c.isMain).map(c => c.source);

    // ─── [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Sink: токен-записи + mainBefore ────
    // (§3.4 CB-1/2 спеки). Чистое наблюдение из уже вычисленных значений
    // (structure/classifications/echoClasses) — концепты не меняются.
    if (opts?.roleTelemetry) {
        try {
            fillTokenRecords(opts.roleTelemetry, structure, classifications, echoClasses);
            opts.roleTelemetry.anchor.mainBefore = mainBeforeStructure;
        } catch { /* деградация: телеметрия не рвёт сборку (§5.2) */ }
    }

    // ─── Stage 6: Anchor normalization ──────────────────
    // Демоушн Tier-6 «главных» + продвижение лучшего при полном отсутствии
    // надёжных main (см. normalizeAnchorConcepts). Выполняется ПОСЛЕ Stage 5
    // (EN-обогащения) — ранги считаются по финальным весам.
    // [ВОЛНА 21 / R5] Возврат рангов — для debug-лога ниже (топ-3).
    const anchorRanks = normalizeAnchorConcepts(
        concepts, structure, echoClasses, opts?.roleTelemetry?.anchor);

    // ─── [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] main ПОСЛЕ Stage 6 (§3.4 CB-4) ────
    if (opts?.roleTelemetry) {
        try {
            opts.roleTelemetry.anchor.mainAfter =
                concepts.filter(c => c.isMain).map(c => c.source);
            // [ВОЛНА 6 / RS] K20: слабый якорь для R3 — значение уже
            // вычисляется для debug-лога ниже (lowConfidenceAnchor).
            opts.roleTelemetry.anchor.lowConfidenceMain =
                concepts.some(c => c.lowConfidenceAnchor);
        } catch { /* no-op */ }
    }

    DebugLogger.lib?.debug?.('ConceptBuilder.buildConcepts: built', {
        query: queryStr,
        conceptCount: concepts.length,
        classes: concepts.map(c => `${c.source}=${c.class}(${c.weight})`),
        // main/additional-разбивка для дебага: mainCount > 0 → Phase 1
        // ищет по main-терминам; additional — Phase 2 ре-ранк.
        mainCount: concepts.filter(c => c.isMain).length,
        additionalCount: concepts.filter(c => !c.isMain).length,
        mainConcepts: concepts.filter(c => c.isMain).map(c => c.source),
        additionalConcepts: concepts.filter(c => !c.isMain).map(c => c.source),
        // Телеметрия демоушна/продвижения якорей.
        tier6Demoted: concepts.filter(c => c.tier6Demoted).map(c => c.source),
        lowConfidenceAnchor: concepts.some(c => c.lowConfidenceAnchor),
        // [ВОЛНА 2 / STRUCTURE-LITE] Минимальная структурная телеметрия:
        // качество парса, не-нейтральные роли и флип якоря (main до/после
        // Stage 6). Корм для golden-отладки; полный SearchTrace-роллаут
        // ролей — волна 4 (телеметрия).
        structureQuality: structure?.parseQuality,
        structureRoles: structure
            ? structure.tokens
                .filter(t => t.role !== 'unstructured' && t.role !== 'species')
                .map(t => `${t.lower}:${t.role}`)
            : [],
        anchorFlip: {
            before: mainBeforeStructure,
            after: concepts.filter(c => c.isMain).map(c => c.source),
        },
        // [ВОЛНА 21 / R5] Топ-3 рангов 6b (только когда 6b работал — ранги
        // пусты при надёжном main/пустой базе): один взгляд в лог отвечает
        // «почему победил X» без кодо-археологии. Формат записи:
        // source=rankWith|rankWithout + маркеры [promoted]/[ineligible].
        ...(anchorRanks.length > 0 ? {
            anchorRanks: anchorRanks
                .slice()
                .sort((a, b) => (b.rankWith ?? b.rankWithout) - (a.rankWith ?? a.rankWithout))
                .slice(0, 3)
                .map(r => `${r.source}=${(r.rankWith ?? r.rankWithout).toFixed(2)}`
                    + `${r.promoted ? ' [promoted]' : ''}`
                    + `${r.eligible ? '' : ' [ineligible]'}`),
        } : {}),
        // [ВОЛНА 21 / R4] Синоним-слияния (F5): что во что слилось.
        ...(synonymMerges.length > 0 ? {
            synonymMerges: synonymMerges.map(m => `${m.absorbed} -> ${m.into}`),
        } : {}),
        // [ВОЛНА 3 / ЭХО-G4] Телеметрия эхо-паса: токен → эхо-класс (только
        // непустые). Корм для golden-отладки и miss-report волны 5.
        echoHits: [...echoClasses.entries()].map(([t, e]) => `${t}:${e.cls}`),
    });

    return concepts;
}

/**
 * [ВОЛНА 3 / ЭХО-G4] Толерантный стем-эхо по словарным индексам волны 1
 * (спека волны 3 §3.3, корректировка K7): голосующий приор для 6b, НЕ
 * реклассификация. Зона действия — ТОЛЬКО 5-символьные RU-токены: для ≥6
 * эхо ≡ строгому 1c по построению (та же семантика startsWith+min-delta —
 * нулевая информация), 4-символьные — территория FS3 (реальные короткие
 * ключи 4-5). Только индексы (без O(N)-обходов) — «пас почти бесплатный»
 * (Task 18). Многословные guard'ы наследованы от 1c/1b.5 (isMultiWordKey
 * из ConceptClassifier). Промах — null (нейтрально для 6b).
 */
function echoStemDictionaryClass(
    token: string,
    aliasState: AliasState,
): { cls: ConceptClass; source: string; canonical: string } | null {
    const lower = String(token ?? '').toLowerCase().trim();
    if (lower.length !== 5 || !/[а-яё]/i.test(lower)) return null;
    for (const removeLen of [2, 1, 3]) {
        const stem = lower.slice(0, -removeLen);
        if (stem.length < 4) continue;
        const keyCandidates = aliasState.stemPrefixIndex?.get(stem);
        if (keyCandidates && keyCandidates.size > 0) {
            let bestKey: string | null = null;
            let bestDelta = Infinity;
            for (const k of keyCandidates) {
                if (isMultiWordKey(k)) continue;
                if (!k.startsWith(stem)) continue;
                const meta = aliasState.aliasMetadata?.get(k);
                if (!meta || !meta.class) continue;
                const delta = Math.abs(k.length - lower.length);
                if (delta < bestDelta) { bestDelta = delta; bestKey = k; }
            }
            if (bestKey) {
                const meta = aliasState.aliasMetadata?.get(bestKey);
                if (meta?.class) return { cls: meta.class, source: 'echo-stem-key', canonical: bestKey };
            }
        }
        const synCandidates = aliasState.synonymStemIndex?.get(stem);
        if (synCandidates && synCandidates.size > 0) {
            let bestSyn: string | null = null;
            let bestSynDelta = Infinity;
            for (const s of synCandidates) {
                if (isMultiWordKey(s)) continue;
                if (!s.startsWith(stem)) continue;
                const delta = Math.abs(s.length - lower.length);
                if (delta < bestSynDelta) { bestSynDelta = delta; bestSyn = s; }
            }
            if (bestSyn) {
                const canon = aliasState.synonymForwardMap?.get(bestSyn);
                const meta = canon ? aliasState.aliasMetadata?.get(canon) : null;
                if (canon && meta?.class) {
                    return { cls: meta.class, source: 'echo-stem-syn', canonical: canon };
                }
            }
        }
    }
    return null;
}

/**
 * Нормализация якорей после сборки концептов.
 *
 * 6a. ДЕМОУШН: концепт, прошедший ТОЛЬКО Tier-6 default (classificationSource
 * === 'tier6-default'), теряет isMain и вес 3.0 → 1.5. Философия «лучше вес
 * 3.0 подозрительному слову, чем 0.5 настоящей нозологии» не различала
 * термин и служебное слово: «опасен»/«худеет»/«съела» становились main и
 * вытесняли словарные термины из Phase-1 (58% тестовых запросов).
 * Демоушнутый концепт остаётся в поиске как additional — пропуск исчезает,
 * меняется только приоритет.
 *
 * 6b. ПРОДВИЖЕНИЕ: если после демоушна ни одного main не осталось — лучшему
 * кандидату (не generic, не species) возвращается main с пометкой
 * lowConfidenceAnchor: gather использует этот флаг (2-В) для пропуска
 * тяжёлых fallback-стадий: поиск по шумовому якорю не оправдывает полных
 * обходов корпуса переводов. [v3.4 / FIX C-v2] Пометка НЕ ставится для
 * НАДЁЖНЫХ словарных якорей — см. R6 ниже (anatomy ∨ parents ∨ один термин).
 *
 * [ВОЛНА 2 / STRUCTURE-LITE] 6b стал структурным (structure?: QueryStructure,
 * Task 22-23): eligible-фильтр по ролям токенов + структурный множитель.
 *   - modifier-adj исключается (N1: «острая» — не якорь; падежные
 *     прилагательные — РЕГУЛЯРНЫЕ конкуренты якоря через 1c-фолд —
 *     корректировка K1 смоук-отчёта §3.1);
 *   - functional-head исключается (G-инверсия, K2: «терапия» отдаёт
 *     якорность ген-комплементу «живота»; разрыв рангов dictHit 2 vs 0.5
 *     множителем не мостится — поэтому eligible-правило, не множитель).
 * Guard «никогда пусто»: фильтр опустошил кандидатов → откат к базе.
 * Без structure / при parseQuality 'none' — байт-в-байт прежнее поведение
 * (§4.2 спеки: инвариант деградации).
 *
 * Ранг: dictHit (tier1→2 / прочие не-tier6→1 / tier6→0.5) × weight ×
 * × positionPenalty (первый — 1.0, остальные — 0.85) × structMult
 * (head 1.2 / modifier-* и functional-head 0.5 / прочее 1.0 — только
 * при структуре) × echoMult (ВОЛНА 3 / ЭХО-G4: тяжёлый класс стем-эха —
 * 1.2, прочее 1.0 — только при структуре). Ничья — первый по порядку.
 *
 * [ВОЛНА 21 / ANCHOR-SUBSUMPTION] Тройной барьер фрагментов перед
 * ранжированием (все — со guard'ом «никогда пусто», все НЕ зависят от
 * структуры):
 *   - R2: концепты с isPhraseFragment (анатомия-токены из multi-word фраз,
 *     :889–908) — униграмм из фразы не якорь (F4);
 *   - R1: subsumption-guard — кандидат, чьи слова (split [\s-]+, ≥3) —
 *     строгое подмножество слов другого кандидата, исключается: фрагмент
 *     составного термина не якорь (F2/F3, кейс «мозг» 4.08 vs «костный
 *     мозг» 4.0 — бонус морфологической головы перекрывал словарную фразу);
 *   - R6 [ВОЛНА 21 → v3.4 / FIX C-v2]: словарный (tier1) победитель — якорь
 *     НАДЁЖНЫЙ, lowConfidenceAnchor НЕ ставится, если (а) class='anatomy'
 *     (волна 21, решение владельца: «да, ТОЛЬКО чисто анатомических», кейс
 *     красного костного мозга) ИЛИ (б) есть словарные parents — узел
 *     терминологического дерева (катаген/анаген/телоген → волосяной фолликул;
 *     жалоба 2026-10-02: по «катаген» body-скан не запускался вообще) ИЛИ
 *     (в) запрос = один термин (решение владельца 2026-10-02: «если
 *     пользователь запрашивает только один термин, он хочет найти хоть
 *     какой-нибудь результат по нему, вне зависимости от класса термина»;
 *     синонимы/implicit-зеркала якоря — тот же термин: «терапия» + implicit
 *     «лечение» = один термин). НЕ-tier1 промоутенты (tier6-default
 *     «худеет») — шумовые, штамп прежний; без штампа открыты все 4 тяжёлые
 *     стадии (взрыв/body/deep/терминал).
 * Возвращает записи рангов (та же форма, что RoleTelemetry.anchor.ranks) —
 * R5: buildConcepts выводит топ-3 в debug-лог.
 */
function normalizeAnchorConcepts(
    concepts: Concept[],
    structure?: QueryStructure,
    echoClasses?: Map<string, { cls: string; source: string; canonical: string }>,
    anchorOut?: RoleTelemetrySink['anchor'], // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ]
): AnchorRankRecord[] {
    if (concepts.length === 0) return [];

    let hasReliableMain = false;
    for (const c of concepts) {
        if (c.isMain && c.classificationSource === 'tier6-default') {
            c.isMain = false;
            c.weight = Math.min(c.weight, 1.5);
            c.tier6Demoted = true;
        } else if (c.isMain) {
            hasReliableMain = true;
        }
    }
    if (hasReliableMain) return [];

    // База кандидатов — как раньше (не generic, не species, terms непусты).
    const base = concepts.filter(c =>
        c.class !== 'generic' && c.class !== 'species' && c.terms.length > 0);
    if (base.length === 0) return [];

    // §4.2: parseQuality 'none' (однословные / EN / мусор) → ВСЕ структурные
    // правила отключены — байт-в-байт текущее поведение.
    const useStructure = structure !== undefined && structure.parseQuality !== 'none';

    // Связка концепт ↔ структурный токен: однословный source — по lower;
    // фразовый source («mast cell tumor») — нейтральная роль 'phrase'
    // (структура фраз вне scope v1 — волна 3 phraseHeadIndex).
    const roleOf = (c: Concept): TokenRole | 'phrase' | undefined => {
        if (!useStructure) return undefined;
        const src = String(c.source).toLowerCase();
        if (src.includes(' ') || src.includes('-')) return 'phrase';
        const tok = structure?.tokens.find(t => t.lower === src);
        return tok ? tok.role : undefined;
    };

    // Структурный eligible-фильтр (двойной барьер N1 / G-инверсии).
    let eligible = base.filter(c => {
        const role = roleOf(c);
        if (role === 'modifier-adj') return false;    // N1: «острая» — не якорь
        if (role === 'functional-head') return false; // G-инверсия: «терапия» — не якорь
        return true;                                   // head / ambig / phrase / ...
    });
    // Guard «никогда пусто» (§4.2): вырожденный случай → деградация к базе.
    if (eligible.length === 0) eligible = base;

    // [ВОЛНА 21 / R2] Фрагмент-концепты (анатомия-токены из multi-word фраз,
    // isPhraseFragment с блока :889–908) не продвигаются: униграмм из
    // составного термина — не якорь (F4 аудита red-marrow: «мозг» из
    // «костный мозг» = brain — другой орган). Guard «никогда пусто».
    if (eligible.length > 1) {
        const nonFragment = eligible.filter(c => !c.isPhraseFragment);
        if (nonFragment.length > 0) eligible = nonFragment;
    }

    // [ВОЛНА 21 / R1] Subsumption-guard: кандидат, чьи слова — СТРОГОЕ
    // подмножество слов другого кандидата, — фрагмент составного термина,
    // не якорь (F2/F3: «мозг» ⊂ «костный мозг» ⊂ «красный костный мозг» —
    // побеждает самое длинное совпадение, а не голова фрагмента). Слова —
    // split source по [\s-]+, длина ≥3; инфлекция источников не
    // разворачивается (edge, компенсируется R2 для anatomy-фрагментов).
    // Guard «никогда пусто»: максимальный по включению элемент существует
    // всегда, откат — страховка вырожденных входов.
    if (eligible.length > 1) {
        const wordsOf = (c: Concept): Set<string> => new Set(
            String(c.source).toLowerCase().split(/[\s-]+/)
                .filter(w => w.length >= 3));
        const wordSets = eligible.map(wordsOf);
        const maximal = eligible.filter((c, i) =>
            !wordSets.some((ws, j) =>
                j !== i && wordSets[i].size < ws.size
                && [...wordSets[i]].every(w => ws.has(w))));
        if (maximal.length > 0) eligible = maximal;
    }

    // Структурный множитель (K3 — надстройка над positionPenalty, не замена):
    // head ×1.2 возвращает право голове не на первой позиции («резиновая
    // челюсть»); modifier-*/functional ×0.5 гасят ложный adj-бонус.
    const structMult = (c: Concept): number => {
        if (!useStructure) return 1.0;
        const role = roleOf(c);
        if (role === 'head') return 1.2;
        if (role === 'modifier-adj' || role === 'modifier-gen' || role === 'functional-head') return 0.5;
        return 1.0; // species / unstructured / ambig / phrase — нейтрально
    };

    // [ВОЛНА 3 / ЭХО-G4] Голосующий приор словарной значимости кандидата:
    // толерантный стем-эхо нашло тяжёлый класс (nosology/drug/entity/
    // laboratory) — ×1.2 к рангу. Эхо — приор, не вето: НЕ фильтрует
    // eligible, НЕ меняет класс/вес, НЕ создаёт концепты (инвариант §5.3
    // спеки волны 3). Фразовые source — вне эха; без структуры/эха — 1.0.
    const echoMult = (c: Concept): number => {
        if (!useStructure || !echoClasses) return 1.0;
        const src = String(c.source).toLowerCase();
        if (src.includes(' ') || src.includes('-')) return 1.0;
        const e = echoClasses.get(src);
        if (!e) return 1.0;
        return (e.cls === 'nosology' || e.cls === 'drug'
            || e.cls === 'entity' || e.cls === 'laboratory') ? 1.2 : 1.0;
    };

    let best: Concept | null = null;
    let bestRank = -Infinity;
    // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Ранги с/без структуры (Task 19: delta —
    // обязательное поле; разрез б miss-report). rankWithout — baseline волны 1
    // (dictHit × weight × posPen по БАЗЕ, без eligible-фильтра и множителей):
    // ровно то, что выбрал бы 6b до волны 2. Записи по ВСЕЙ базе — иначе флип
    // «терапия→живота» невидим (терапия excluded, но она — baseline-победитель).
    // Сам ВЫБОР не меняется: исходный eligible-цикл ниже не тронут.
    // [ВОЛНА 21 / R5] Ранги собираются ВСЕГДА (не только при anchorOut):
    // buildConcepts выводит топ-3 в debug-лог — «почему победил X» виден
    // без roleTelemetry-синка. Телеметрия — как прежде (копия в sink).
    const ranks: AnchorRankRecord[] = [];
    base.forEach((c, i) => {
        const dictHitR = c.classificationSource?.startsWith('tier1') ? 2
            : c.classificationSource === 'tier6-default' ? 0.5
            : 1;
        const posPenR = i === 0 ? 1 : 0.85;
        ranks.push({
            source: c.source,
            role: roleOf(c) ?? null,
            eligible: eligible.includes(c),
            dictHit: dictHitR,
            weight: c.weight ?? 1,
            positionPenaltyWithout: posPenR,
            rankWith: null,
            rankWithout: dictHitR * (c.weight ?? 1) * posPenR,
            promoted: false,
        });
    });
    eligible.forEach((c, i) => {
        const dictHit = c.classificationSource?.startsWith('tier1') ? 2
            : c.classificationSource === 'tier6-default' ? 0.5
            : 1;
        const rank = dictHit * (c.weight ?? 1) * (i === 0 ? 1 : 0.85) * structMult(c) * echoMult(c);
        if (rank > bestRank) { bestRank = rank; best = c; }
        // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] rankWith = текущая формула (posPen по
        // eligible-индексу × structMult × echoMult) — запись, не вычисление.
        const recR = ranks.find(x => x.source === c.source);
        if (recR) {
            recR.rankWith = rank;
            recR.positionPenaltyWith = i === 0 ? 1 : 0.85;
            recR.structMult = structMult(c);
            recR.echoMult = echoMult(c);
        }
    });
    if (best) {
        (best as Concept).isMain = true;
        // [ВОЛНА 21 / R6 → v3.4 / FIX C-v2 → v3.6 / FIX E] Якорь НАДЁЖЕН —
        // lowConfidenceAnchor НЕ ставится, если:
        //   (а) class === 'anatomy' — прежнее R6 (волна 21, «ТОЛЬКО чисто
        //       анатомических»: кейс «красный костный мозг»);
        //   (б) есть словарные parents — концепт = узел терминологического
        //       дерева (катаген → волосяной фолликул), не шумовое слово.
        //       Корень жалобы 2026-10-02 «по «катаген» ни одного кандидата в
        //       body»: штамп закрывал ВСЕ 4 тяжёлые стадии сразу (гейты
        //       взрыва ExtendedPass:1081 c parents-escape, body :1684,
        //       deep DeepSearch:693/1254, терминал Retriever:1540 — без);
        //   (в) запрос состоит из ОДНОГО термина — решение владельца
        //       2026-10-02: «если пользователь запрашивает только один термин,
        //       он хочет найти хоть какой-нибудь результат по нему, вне
        //       зависимости от класса термина». [v3.6 / FIX E] tier1-требование в
        //       правиле (в) СНЯТО по решению владельца «D + E» (аудит Task 26,
        //       «центробласт»/«иммунобласт» → пустой контекст): реальные
        //       несловарные термины (tier6-default, ранг 0.75) штамповались
        //       как шумовое «худеет» → все 4 fallback закрыты при том, что
        //       поиск НАХОДИЛ статьи (frontmatter/callout-title). Размен
        //       принят осознанно: одиночное шумовое слово теперь тоже
        //       открывает тяжёлые стадии — CPU-стоимость обходов смягчена
        //       Ф2-v3.5 (macrotask-yield'и, фризов нет), фоновый проход ждёт
        //       простоя LLM (Ф1); антишум сохранён для МУЛЬТИ-словных
        //       запросов (base > 1 → правило (в) не действует). base — кандидаты
        //       без generic/species; синонимы и implicit-зеркала якоря — ТОТ ЖЕ
        //       термин (не второй): «терапия» + implicit «лечение» (intent-
        //       детект матчит само слово, дедуп по source не ловит) + bilingual
        //       RU-синонимы → base-кандидат считается «тем же термином», если
        //       его source ∈ terms якоря ИЛИ source якоря ∈ его terms.
        // (а)/(б) остаются словарными (&& tier1Hit): класс/parents без
        // словарной записи — морфологические эвристики, не доказательство
        // терминологической глубины (ядро антишума волны 6).
        const tier1Hit = String((best as Concept).classificationSource ?? '').startsWith('tier1');
        const bestSrc = String((best as Concept).source).toLowerCase();
        const anchorTerms = new Set((best as Concept).terms.map(t => String(t).toLowerCase()));
        const singleTermQuery = base.every(c =>
            c === (best as Concept)
            || anchorTerms.has(String(c.source).toLowerCase())
            || c.terms.some(t => String(t).toLowerCase() === bestSrc));
        // Правило (в) — tier1-требование СНЯТО [v3.6 / FIX E]: см. докстринг
        // выше (решение владельца «D + E»); (а)/(б) остаются словарными.
        const reliableAnchor = (tier1Hit
            && ((best as Concept).class === 'anatomy'
                || (Array.isArray((best as Concept).parents) && (best as Concept).parents.length > 0)))
            || singleTermQuery;
        if (!reliableAnchor) {
            (best as Concept).lowConfidenceAnchor = true;
        }
        // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] promoted + флип (разрез б):
        // baseline-победитель (argmax rankWithout, тот же first-wins
        // tie-break) ≠ структурному победителю.
        const recW = ranks.find(x => x.source === best.source);
        if (recW) recW.promoted = true;
        let plain: { source: string; rankWithout: number } | null = null;
        let plainRank = -Infinity;
        for (const x of ranks) {
            if (x.rankWithout > plainRank) { plainRank = x.rankWithout; plain = x; }
        }
        if (anchorOut) {
            anchorOut.flip = (plain && plain.source !== best.source)
                ? { withStructure: best.source, withoutStructure: plain.source }
                : null;
        }
    }
    // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Копия в sink — семантика прежняя
    // (записи в том же порядке); [ВОЛНА 21 / R5] возврат — для debug-лога.
    if (anchorOut) {
        for (const r of ranks) anchorOut.ranks.push(r);
    }
    return ranks;
}

// ══ ANCHOR-ALIASES: aliases заметки-якоря = aliases концепта ══// ══ ANCHOR-ALIASES: aliases заметки-якоря = aliases концепта ══
//
// Кейс-мотивация: resolveGatherInput находил заметку-якорь («Лимфома
// маргинальной зоны.md») и её aliases [mzl, marginal zone lymphoma, ...], но
// они уходили ТОЛЬКО в noteSearchTerms (Phase 1), а в концепт — нет:
// «Marginal Zone» не давал вклада в evidence/coverage/headingBoost
// кандидатов.
//
// Правило: aliases заметки-якоря дописываются в terms того концепта, который
// представляет subject заметки (максимальное совпадение слов имени заметки с
// source/terms концепта). После этого aliases работают во ВСЕХ каналах:
// Phase 1, per-concept evidence (max по алиасам), checkConceptsCoverage,
// headingBoost, deep-полка — ровно как словарные aliases концепта.

/**
 * Покрыт ли токен запроса каким-либо концептом (source / terms / synonyms
 * по стему, включая multi-word алиасы). Чистая функция; потребители:
 * mergeAnchorAliasesIntoConcepts, LibraryQueryIntake (uncoveredTokens),
 * LibraryRetriever.
 */
export function isTokenCoveredByConcept(token: string, concepts: Concept[]): boolean {
    if (!token) return true; // пустой — не считаем непокрытым
    const tl = token.toLowerCase();
    for (const c of concepts) {
        if (c.source && c.source.toLowerCase() === tl) return true;
        // multi-word source: «дозировка собак» покрывает оба слова
        if (c.source) {
            for (const w of String(c.source).toLowerCase().split(/\s+/)) {
                if (w === tl) return true;
            }
        }
        const aliases = [...(c.terms ?? []), ...(c.synonyms ?? [])];
        for (const alias of aliases) {
            const aliasLower = String(alias).toLowerCase();
            if (aliasLower === tl) return true;
            if (aliasLower.length >= 3 && tl.length >= 3
                && wbContainsStem(aliasLower, tl)) return true;
        }
    }
    return false;
}

/** Результат слияния aliases заметки-якоря в концепт (для лога/трейса). */
export interface AnchorAliasMergeResult {
    /** source концепта-получателя (для лога). */
    conceptSource: string;
    /** Добавленные aliases (после фильтра длины и дедупа; пусто = нечего добавить). */
    addedAliases: string[];
    /** Итоговое число terms концепта-получателя. */
    totalTerms: number;
    /** Сколько слов имени заметки покрыто концептом (overlap, диагностический сигнал). */
    overlapTokens: number;
}

/**
 * Разбить имя заметки на «subject-токены»: нижний регистр, слова ≥3 символов.
 * «Лимфома маргинальной зоны» → [лимфома, маргинальной, зоны].
 */
function splitNoteSubjectTokens(noteBasename: string): string[] {
    return String(noteBasename ?? '')
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(w => w.length >= 3);
}

/**
 * Слить aliases заметки-якоря в концепт-представитель subject'а.
 *
 * Выбор получателя: концепт с МАКСИМАЛЬНЫМ числом покрытых subject-токенов
 * имени заметки (isTokenCoveredByConcept по каждому слову). Требуется
 * overlap ≥ 1 — запрос, не связанный с заметкой (например «химиотерапия» из
 * заметки «Пропофол»), aliases НЕ получает. Tie-break: isMain → weight.
 *
 * Aliases фильтруются: длина ≥ MIN_TERM_LEN (3 — «mzl» проходит), дедуп
 * против существующих terms/synonyms концепта (регистронезависимо) и между
 * собой. Терм source (index 0) не трогаем; aliases дописываются в конец terms.
 *
 * @returns результат слияния или null (нет заметки/aliases/концептов, overlap=0,
 *          или после дедупа нечего добавить).
 */
export function mergeAnchorAliasesIntoConcepts(
    noteBasename: string,
    noteAliases: string[],
    concepts: Concept[],
): AnchorAliasMergeResult | null {
    if (!noteBasename || !noteAliases || noteAliases.length === 0 || !concepts || concepts.length === 0) {
        return null;
    }

    const subjectTokens = splitNoteSubjectTokens(noteBasename);
    if (subjectTokens.length === 0) return null;

    // Выбор концепта-получателя: max overlap слов имени заметки;
    // tie-break — isMain, затем weight (стабильно при равенстве: первый).
    let best: Concept | null = null;
    let bestOverlap = 0;
    for (const c of concepts) {
        let overlap = 0;
        for (const t of subjectTokens) {
            if (isTokenCoveredByConcept(t, [c])) overlap++;
        }
        if (overlap === 0) continue;
        const better = best === null
            || overlap > bestOverlap
            || (overlap === bestOverlap
                && ((c.isMain === true && best.isMain !== true)
                    || (c.isMain === best.isMain && (c.weight ?? 0) > (best.weight ?? 0))));
        if (better) {
            best = c;
            bestOverlap = overlap;
        }
    }
    if (!best || bestOverlap < 1) return null;

    // Дедуп-множество существующих термов концепта (terms + synonyms).
    const existing = new Set<string>();
    for (const t of [...(best.terms ?? []), ...(best.synonyms ?? [])]) {
        existing.add(String(t).toLowerCase());
    }

    const added: string[] = [];
    for (const alias of noteAliases) {
        const a = String(alias ?? '').trim();
        const al = a.toLowerCase();
        if (al.length < 3) continue;               // MIN_TERM_LEN — короткие не матчатся нигде
        if (existing.has(al)) continue;            // уже есть (дедуп)
        existing.add(al);
        added.push(al);
    }
    if (added.length === 0) return null;

    best.terms = [...(best.terms ?? []), ...added];

    return {
        conceptSource: best.source,
        addedAliases: added,
        totalTerms: best.terms.length,
        overlapTokens: bestOverlap,
    };
}

// ============================================================================
//  Родители как полноценные концепты (PARENTS-AS-CONCEPTS)
// ============================================================================

/**
 * Результат подготовки раунда родителей.
 *
 * parentConcepts — ПОЛНОЦЕННЫЕ концепты (класс, алиасы, синонимы, домен,
 * isMain) для всех parents всех main-концептов запроса: родители — «другие
 * items словаря со своими синонимами и aliases» и становятся концептами
 * НОВОГО раунда поиска (полный цикл: searchByTerms → скоринг → бусты →
 * 2-of-N сочетание в заголовке/цепочке).
 */
export interface ParentRoundConcepts {
    /** Полные концепты родителей (дедуп по имени). */
    parentConcepts: Concept[];
    /** Сырые имена родителей в порядке первого появления (для логов). */
    parentNames: string[];
    /** main-концепты, из которых взяты parents (для логов). */
    sourceConcepts: string[];
}

/**
 * Построить концепты из parents всех main-концептов запроса.
 *
 * Правила:
 *   - parents берутся у ВСЕХ main-концептов, дедуп по имени родителя
 *     (два main-концепта с общим родителем «опухоль» дают ОДИН концепт);
 *   - каждый родитель строится ЧЕРЕЗ ПОЛНУЮ классификацию
 *     (classifyConceptSync): словарный вход даёт class/weight, terms =
 *     [имя + aliases + synonyms], domain/parents — из словаря;
 *   - ОДИН уровень: parents-родителей НЕ разворачиваем (анти-экспансия);
 *     их parents остаются в Concept.parents для диагностики, но в поиск
 *     не идут;
 *   - несловарный родитель → концепт-минимум (terms=[имя], class из
 *     классификации; alias несловарного = self).
 *
 * Пример: «карцинома гепатоидной железы» (parents: [опухоль,
 * гепатоидная железа]) →
 *   P1 { source: опухоль, class: nosology, terms: [опухоль, tumor,
 *        tumour, neoplasm, neoplasia, новообразование, ...], domain: oncology }
 *   P2 { source: гепатоидная железа, class: anatomy, terms: [гепатоидная
 *        железа, hepatoid gland, perianal gland, ...], domain: dermatology }
 *
 * @param concepts   Концепты запроса (main-концепты с parents).
 * @param aliasState Словарь (aliasMetadata/aliasCache/synonymForwardMap).
 * @param cache      Кеш классификатора (переиспользуется между раундами).
 */
export function buildParentRoundConcepts(
    concepts: Concept[],
    aliasState: AliasState,
    cache: ClassifierCache,
): ParentRoundConcepts {
    const parentConcepts: Concept[] = [];
    const parentNames: string[] = [];
    const sourceConcepts: string[] = [];
    const seen = new Set<string>();

    for (const c of concepts) {
        if (c.isMain !== true || !c.parents || c.parents.length === 0) continue;
        sourceConcepts.push(c.source);

        for (const rawParent of c.parents) {
            const name = String(rawParent ?? '').trim().toLowerCase();
            if (!name) continue;
            if (seen.has(name)) {
                // [ВОЛНА 7 / K25] MERGE: родитель уже собран — дополнить его
                // fromConcepts (какой исходный концепт на него ссылается);
                // поиск/термы НЕ меняются (дедуп-семантика сохранена), дубль
                // source не пишем (один концепт дважды сослаться не может).
                const existing = parentConcepts.find(p => p.source === name);
                if (existing && !existing.fromConcepts?.includes(c.source)) {
                    existing.fromConcepts?.push(c.source);
                }
                continue;
            }
            seen.add(name);
            parentNames.push(name);

            // Полная классификация родителя — как обычному токену запроса.
            const classification = classifyConceptSync(name, aliasState, cache);
            const aliasEntry = aliasState.aliasMetadata?.get(classification.canonical ?? name);
            const baseAliases = aliasEntry
                ? (aliasState.aliasCache.get(classification.canonical ?? name) ?? [])
                : [];
            const synonyms = aliasEntry?.synonyms ?? [];

            parentConcepts.push({
                terms: [...new Set([name, ...baseAliases, ...synonyms])],
                fromConcepts: [c.source],
                source: name,
                class: classification.class,
                weight: classification.weight,
                synonyms,
                canonicalSubsubject: classification.canonicalSubsubject,
                // Родитель — самостоятельный концепт раунда: Class-1
                // (nosology/drug/entity) → isMain (участвует в class1Terms).
                isMain: isMainConceptClass(classification.class),
                classificationSource: classification.source,
                // Домен родителя — из его словарного входа.
                ...resolveDomainMetadata(aliasEntry, aliasState.domainRegistry),
            });
        }
    }

    return { parentConcepts, parentNames, sourceConcepts };
}

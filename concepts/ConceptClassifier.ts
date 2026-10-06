// ============================================================================
//  ConceptClassifier.ts
//
//  Auto-classification pipeline для концептов.
//
//  Принцип: «всё, что не явно-мусор и не явно-subsubject — кандидат в
//  heavy class». Классификатор ВСЕГДА возвращает результат (soft-penalty):
//  scoring stage применяет множитель ×0.0..×1.0, а не hard filter —
//  пользователь видит весь список кандидатов, отсортированный по score.
//
//  Архитектура: 6-tier cascade (порядок фактический — см. classifyConcept /
//  classifyConceptSync):
//    Tier 1  Dictionary lookup      — aliasMetadata + synonymForwardMap,
//                                     в т.ч. стем-поиск падежных форм (1c)
//    Tier 2  Shape-based            — stop-words, COMMON_GENERIC_WORDS,
//                                     species, Latin named entities,
//                                     anatomy indicators
//    Tier 3  Subsubject dictionary  — aliasMetadata + SUBSUBJECT_TERMS
//    Tier 4  Morphological          — NOSOLOGY_SUFFIXES, DRUG_SUFFIXES
//    Tier 5  Vault context (async)  — OntologyService.tagIndex +
//                                     basenameIndex + file check
//    Tier 6  Default heuristic      — длинный не-stop-word → heavy default
//                                     (nosology)
//
//  Словарь — ПЕРВЫЙ и авторитетный источник классификации (DICT-FIRST).
//  Гарантии текущей редакции:
//    DICT-1  запись без явного/валидного class получает класс из категории
//            словаря («Препараты»→drug) — см. resolveDictionaryClass
//            (в LibraryAliasDictionary);
//    DICT-2  записи без EN-aliases не выбрасываются из словаря;
//    DICT-3  результаты, вычисленные ДО загрузки словаря, НЕ кешируются —
//            после loadTranslationsFile() классификация пересчитывается по
//            Tier 1 (иначе ранний tier4-morpho замораживался в кеше
//            навсегда);
//    DICT-4  одиночные EN-aliases классифицируются через synonymForwardMap
//            (EN → RU-канон → class).
//
//  Latency:
//    - Tiers 1-4, 6 — синхронные, мгновенные.
//    - Tier 5 — async, результат кешируется в общий ClassifierCache.
//    - LLM fallback (Tier 7) — НЕ реализован (см. конец файла).
//
//  Backward compat: поля aliasMetadata/synonymForwardMap опциональны в
//  runtime (caller мог инициализировать state старым форматом).
//  ensureAliasStateFields (импорт из LibraryAliasDictionary) мутирует state
//  in-place и инициализирует в т.ч. domainRegistry.
// ============================================================================
//
//  Импорты зависимостей:
//    - LibraryAliasDictionary — словари, types, веса, ensureAliasStateFields
//    - TextUtils — isStop, isVerbWord (экспортируемые)
//    - TextUtils.isAdjectiveEnding — НЕ экспортируется, локальная копия
//      isAdjectiveEndingLocal. Расхождение с TextUtils НАМЕРЕННОЕ: здесь
//      «ин|н» убраны из regex, чтобы drug-токены на -ин (новокаин, прокаин,
//      пенициллин, дигоксин) не классифицировались как прилагательные.
//      Версия TextUtils оставляет «ин|н» для stem-матчинга (другой контекст
//      отвержения). Функции НЕ должны сливаться.
//    - main.NoteAIAssistantPlugin — для Tier 5 (ontologyService,
//      mentionsRetriever)
// ============================================================================

import type NoteAIAssistantPlugin from '../main';
import { DebugLogger } from '../DebugLogger';
import { isStop, isVerbWord, NOUN_SOFT_SIGN_EXACT } from '../TextUtils';

// ─── Stage 1 dictionary exports (re-exported for convenience) ─────────────
import type { ConceptClass } from '../library/LibraryAliasDictionary';
import {
    CLASS_WEIGHTS,
    SUBSUBJECT_TERMS,
    SUBSUBJECT_SYNONYMS,
    COMMON_GENERIC_WORDS,
    COMMON_GENERIC_STEMS,
    NOSOLOGY_SUFFIXES,
    DRUG_SUFFIXES,
    ANATOMY_INDICATORS,
    ENTITY_PATTERNS,
    SPECIES_PATTERNS,
    ensureAliasStateFields,
} from '../library/LibraryAliasDictionary';
import type { AliasState } from '../library/LibraryAliasDictionary';
// [WAVE-3 / G4-phraseHead] Тип виртуальной записи головы (пас 1d ниже).
import type { PhraseHeadEntry } from '../library/LibraryAliasDictionary';

// Re-export типов и весов. Внешний потребитель этого пути один — LibraryCore
// (ConceptClass). ⚠ AliasState и CLASS_WEIGHTS через этот re-export никто не
// импортирует (берут напрямую из LibraryAliasDictionary).
export type { ConceptClass, AliasState } from '../library/LibraryAliasDictionary';
export { CLASS_WEIGHTS } from '../library/LibraryAliasDictionary';

// ============================================================================
//  Types
// ============================================================================

/**
 * Идентификатор tier'а, выдавшего классификацию.
 * Используется для отладки и для принятия решений в scoring stage
 * (например, tier5-vault → доверять больше, чем tier6-default).
 */
export type ClassificationSource =
    | 'tier1-dict'
    | 'tier1-phrasehead'
    | 'tier2-shape'
    | 'tier2-entity'   // [F10 FIX / ВОЛНА 7] добавлен: им пишется BINOMIAL_REGEX
                      // (ConceptBuilder:686 — бинарные имена «Felis catus»);
                      // раньше значение было вне union (tsc-сигнал, = S2/E-4:
                      // двойное подтверждение; рантайм не затронут — потребители
                      // читают startsWith('tier1')/==='tier6-default'),
                      // телеметрия fsLayer показывала несуществующий слой.
    | 'tier3-subsubject'
    | 'tier4-morpho'
    | 'tier5-vault'
    | 'tier6-default';

/**
 * Результат классификации концепта.
 *
 * @property class                  — одна из 8 ConceptClass
 * @property weight                 — вес класса (из CLASS_WEIGHTS)
 * @property source                 — tier, выдавший результат
 * @property canonicalSubsubject    — для subsubject: canonical term (из SUBSUBJECT_SYNONYMS),
 *                                    используется для cross-synonym scoring
 * @property canonical              — словарный ключ, к которому свёлся токен
 *                                    (Tier 1a: сам токен; 1b: синоним-канон;
 *                                    1c: bestKey по стему). ConceptBuilder
 *                                    использует его для resolveDomainMetadata/
 *                                    synonyms — иначе падежная форма («цистита»)
 *                                    теряет domain/parents своего канонического
 *                                    словарного входа («цистит»).
 */
export interface ConceptClassification {
    class: ConceptClass;
    weight: number;
    source: ClassificationSource;
    canonicalSubsubject?: string;
    /**
     * EN-aliases из словаря (Tier 1 lookup).
     * Если задано — ConceptBuilder использует их для concept.terms вместо
     * отдельного cache lookup. Если undefined — ConceptBuilder fallback на
     * aliasCache.get(token) ?? [] (как раньше).
     * Только для tier1-dict source; для других tiers всегда undefined.
     */
    aliases?: string[];
    /** Словарный ключ канонического входа (см. docblock interface). */
    canonical?: string;
    /**
     * [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Фразы-источники виртуальной записи 1d
     * (PhraseHeadEntry.phrases — «телеметрия / miss-report волны 5» по
     * заявлению самого типа). Только для source='tier1-phrasehead';
     * информационное поле — класс/вес/aliases не меняются (K13).
     */
    phraseHeadOf?: string[];
}

/**
 * Кеш классификатора. Хранится на уровне LibraryRetriever (или LibraryState)
 * и разделяется между всеми вызовами classify* в рамках одной сессии поиска.
 *
 * Key   — token.toLowerCase().trim()
 * Value — ConceptClassification (финальный, после всех tiers)
 *
 * Не инвалидируется автоматически. Caller должен очистить кеш при:
 *   - изменении medical-translations.json (через saveAliasToFile)
 *   - bulk rename/delete заметок (если Tier 5 был задействован)
 */
export interface ClassifierCache {
    conceptClassCache: Map<string, ConceptClassification>;
}

// ============================================================================
//  Defensive helpers
// ============================================================================

// ensureAliasStateFields импортирован из LibraryAliasDictionary;
// импортированная версия инициализирует и domainRegistry.

/**
 * Санировать имя файла по правилам Obsidian.
 *
 * Obsidian запрещает в именах файлов символы: # ^ | / \ : * " ? < >
 * и обрезает trailing dots/spaces. Эта функция делает то же самое —
 * чтобы path `token.md` соответствовал тому, что Obsidian реально сохраняет.
 *
 * Пробелы разрешены ( Obsidian не нормализует их в underscores), поэтому
 * "опухоль аортального тельца" → "опухоль аортального тельца" (без изменений),
 * но "опухоль #3" → "опухоль 3" (# убран).
 *
 * Reference: Obsidian source `sanitizeFileName` (публичная функция в obsidian.d.ts
 * не объявлена, но поведение документировано в help.obsidian.md).
 *
 * @param name  Исходное имя (token или lower-cased token).
 * @returns     Санированное имя (без запрещённых символов, без trailing ./space).
 */
function sanitizeObsidianFileName(name: string): string {
    if (!name) return '';
    // Obsidian's forbidden chars in filenames.
    let s = name.replace(/[#^|\\/:*"?<>]/g, '');
    // Trim trailing dots and spaces (Obsidian strips them on save).
    s = s.replace(/[\s.]+$/g, '');
    return s;
}

/**
 * Локальная копия isAdjectiveEnding из TextUtils.ts (которая НЕ экспортируется).
 *
 * Определяет, является ли suffix русским adjective ending (-ый, -ий, -ой, ...).
 * Используется в Tier 2 для отсечения прилагательных от существительных
 * (прилагательное → generic, существительное — кандидат в heavy class).
 *
 * Расхождение с TextUtils-версией намеренное — см. шапку файла.
 *
 * @param suffix  последние 2-4 символа токена (lowercase)
 * @returns true если suffix — adjective ending
 */
function isAdjectiveEndingLocal(suffix: string): boolean {
    if (!suffix) return false;
    // Полные adjective endings (2-3 chars). «ин» и «н» убраны: конфликт с
    // DRUG_SUFFIXES (-ин$ → drug) — drugs на -ин (новокаин, прокаин,
    // пенициллин, адреналин, дигоксин) иначе ловились как прилагательные
    // (generic, weight 0.5) вместо drug (weight 3.0). Притяжательные -ин
    // (мышиный, голубиный) ловятся более длинным окончанием «иный».
    if (/^(ый|ий|ой|ое|ая|яя|ые|ие|ого|его|ому|ему|ыми|ими|ов|ев)$/.test(suffix)) return true;
    // ⚠ 5-буквенные альтернативы (иного, иному×2) недостижимы: сюда приходят
    // суффиксы длиной 2-4 символа. Рабочая часть — «иный», «ын».
    if (/^(иный|иного|иному|иному|ын)$/.test(suffix)) return true; // possessive adj full
    // Длинные производные суффиксы
    if (/^(видн|ельн|альн|ическ|очн|арн|ирн|ист|ическ)/.test(suffix)) return true;
    return false;
}

/**
 * Создать пустой ClassifierCache.
 *
 * ⚠ Внешних потребителей нет: LibraryRetriever строит кеш литералом
 * ({ conceptClassCache: new Map() }); функция используется только как
 * внутренний fallback в ConceptBuilder.buildConcepts (и ре-экспортируется
 * им). Кандидат на снятие export-модификатора.
 *
 * @returns свежий ClassifierCache с пустой conceptClassCache Map.
 */
export function createEmptyClassifierCache(): ClassifierCache {
    return {
        conceptClassCache: new Map(),
    };
}

// ============================================================================
//  Main classifier — async (full cascade including Tier 5)
// ============================================================================

/**
 * Классифицировать концепт по 6-tier cascade (async версия).
 *
 * Порядок:
 *   1. Кеш → возврат сохранённого результата.
 *   2. Tier 1 (dict) → 2 (shape) → 3 (subsubject) → 4 (morpho) — синхронно.
 *   3. Tier 5 (vault) — если opts.useVaultContext && plugin передан, И
 *      только когда Tier-6-превью даёт «nosology» (для коротких/глагольных
 *      токенов vault-поиск всё равно пуст — см. комментарий у вызова).
 *      Отличается от batch-пути: classifyTokensBatch гоняет Tier 5 для
 *      ВСЕХ tier6-default токенов, включая generic.
 *   4. Tier 6 (default heuristic) — финальный fallback, ВСЕГДА возвращает
 *      результат.
 *
 * Soft-penacy гарантия: функция никогда не возвращает null/undefined.
 * Tier 6 даёт 'generic' (короткий/глагол) или 'nosology' (default heavy).
 *
 * @param token   Токен для классификации (как есть, без lowercasing).
 * @param state   AliasState — aliasMetadata, synonymForwardMap (mutable, defensive init).
 * @param cache   ClassifierCache — кеш результатов (mutable).
 * @param plugin  NoteAIAssistantPlugin (опционально, для Tier 5).
 * @param opts    Опции классификации.
 *
 *   - useVaultContext: boolean (default true) — включить Tier 5 (async).
 *     Если false — Tier 5 пропускается, идём сразу в Tier 6.
 *
 *   - useLLMFallback: boolean (default false) — НЕ РЕАЛИЗОВАН.
 *     Зарезервировано для будущего Tier 7 (batch LLM вызов).
 *
 * @returns ConceptClassification — всегда определён (soft-penalty гарантирует).
 */
export async function classifyConcept(
    token: string,
    state: AliasState,
    cache: ClassifierCache,
    plugin?: NoteAIAssistantPlugin,
    opts: { useVaultContext?: boolean; useLLMFallback?: boolean } = {},
): Promise<ConceptClassification> {
    // Defensive init — гарантировать наличие aliasMetadata/synonymForwardMap
    ensureAliasStateFields(state);

    const lower = token.toLowerCase().trim();

    // Edge case: пустой токен — generic
    if (!lower) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier2-shape' };
    }

    // ─── КЕШ: вернуть сохранённую классификацию ─────────────────────────
    const cached = cache.conceptClassCache.get(lower);
    if (cached) return cached;

    // Словарь не загружен — результаты ниже НЕ кешируем: после
    // loadTranslationsFile() классификация обязана пересчитаться по Tier 1
    // (словарь в первую очередь). Иначе ранний tier4-morpho/tier2-shape
    // результат замораживается в общем кеше и переживает загрузку словаря.
    const dictReady = state.aliasCacheLoaded === true;

    let result: ConceptClassification | null;

    // ─── TIER 1: Dictionary lookup ──────────────────────────────────────
    result = classifyByDictionary(token, state);
    if (result) {
        if (dictReady) cache.conceptClassCache.set(lower, result);
        return result;
    }

    // ─── TIER 2: Shape-based ────────────────────────────────────────────
    result = classifyByShape(token);
    if (result) {
        if (dictReady) cache.conceptClassCache.set(lower, result);
        return result;
    }

    // ─── TIER 3: Subsubject dictionary ──────────────────────────────
    // Идёт ДО Morphology: subsubjects (конечное множество ~140 терминов)
    // точно известны и должны проверяться раньше эвристики suffixes — иначе
    // «классификация» матчит -ация$ → nosology вместо subsubject.
    // classifyBySubsubjectDict принимает state: aliasMetadata (из JSON)
    // проверяется перед hardcoded SUBSUBJECT_TERMS.
    result = classifyBySubsubjectDict(token, state);
    if (result) {
        if (dictReady) cache.conceptClassCache.set(lower, result);
        return result;
    }

    // ─── TIER 4: Morphological ──────────────────────────────────────────
    // Эвристика suffixes (-ома, -ит, -caine, etc.) — только для неизвестных
    // токенов, которые не в subsubject dict и не в alias dict.
    result = classifyByMorphology(token);
    if (result) {
        if (dictReady) cache.conceptClassCache.set(lower, result);
        return result;
    }

    // ─── TIER 5: Vault context (async, optional) ───────────────────────
    // ВАЖНО: для soft-penalty стратегии Tier 5 имеет смысл вызывать
    // даже если Tier 6 в принципе дал бы 'nosology' — Tier 5 может
    // вернуть более точный class (например, 'procedure' или 'drug').
    // Но если Tier 6 вернул бы 'generic' (короткий токен), Tier 5 всё
    // равно не найдёт такого basename в vault — поэтому пропускаем.
    //
    // Стратегия: запускаем Tier 5 только если токен достаточно длинный
    // для heavy default (≥4 EN, ≥5 RU) — иначе Tier 6 уже дал 'generic'
    // и Tier 5 ничего не добавит.
    const useVault = opts.useVaultContext !== false && !!plugin;
    if (useVault) {
        const tier6Preview = classifyByDefaultHeuristic(token);
        if (tier6Preview.class === 'nosology') {
            // Токен достаточно длинный — Tier 5 может уточнить класс.
            const vaultResult = await classifyByVaultContext(token, plugin!);
            if (vaultResult) {
                if (dictReady) cache.conceptClassCache.set(lower, vaultResult);
                return vaultResult;
            }
        }
        // Иначе: Tier 5 пропущен (короткий токен или vault ничего не нашёл).
    }

    // ─── TIER 6: Default heuristic ─────────────────────────────────────
    // ВАЖНО: ВСЕГДА возвращает результат (soft-penalty гарантия).
    const tier6 = classifyByDefaultHeuristic(token);
    // tier6-default не кешируем: иначе последующие вызовы async-пути
    // перескакивали бы Tier 5 (vault enrichment). Плюс не кешировать до
    // загрузки словаря.
    if (tier6.source !== 'tier6-default' && dictReady) {
        cache.conceptClassCache.set(lower, tier6);
    }
    return tier6;

    // ─── TIER 7 (опционально): LLM fallback ────────────────────────────
    // НЕ РЕАЛИЗОВАН. См. «Ограничения» в конце файла.
}

// ============================================================================
//  Sync classifier — tiers 1-4, 6 only (no vault context)
// ============================================================================

/**
 * Синхронная классификация (tiers 1-4, 6) — без vault context.
 *
 * Потребители: classifyTokensBatch (первая, синхронная фаза), LibraryCore,
 * ConceptBuilder (Stage 1/2 фразы, parents, stage-override).
 *
 * Не вызывает async функций, не обращается к plugin. Если Tier 5 нужен —
 * используйте classifyConcept() с opts.useVaultContext=true.
 *
 * @param token  Токен.
 * @param state  AliasState (defensive init применяется автоматически).
 * @param cache  ClassifierCache (mutable).
 * @returns ConceptClassification — всегда определён (Tier 6 final fallback).
 */
export function classifyConceptSync(
    token: string,
    state: AliasState,
    cache: ClassifierCache,
): ConceptClassification {
    ensureAliasStateFields(state);

    const lower = token.toLowerCase().trim();

    // Edge case: пустой токен — generic
    if (!lower) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier2-shape' };
    }

    // Кеш
    const cached = cache.conceptClassCache.get(lower);
    if (cached) return cached;

    // Словарь не загружен — НЕ кешируем промежуточные tier-результаты
    // (DICT-3): после loadTranslationsFile() классификация пересчитается
    // по Tier 1. Без гарда ранний tier4-morpho результат замораживался
    // в кеше навсегда.
    const dictReady = state.aliasCacheLoaded === true;

    // Tiers 1-4 — последовательный cascade (порядок как в classifyConcept:
    // dict → shape → subsubject → morpho; subsubjects раньше эвристики
    // suffixes, aliasMetadata раньше hardcoded SUBSUBJECT_TERMS).
    const tiers: (ConceptClassification | null)[] = [
        classifyByDictionary(token, state),
        classifyByShape(token),
        classifyBySubsubjectDict(token, state),
        classifyByMorphology(token),
    ];

    for (const tier of tiers) {
        if (tier) {
            if (dictReady) cache.conceptClassCache.set(lower, tier);
            return tier;
        }
    }

    // Tier 6 — финальный fallback (soft-penalty гарантия)
    const tier6 = classifyByDefaultHeuristic(token);
    // tier6-default не кешируем (иначе Tier 5 enrichment будет пропущен
    // на последующих вызовах); до загрузки словаря не кешируем вовсе.
    if (tier6.source !== 'tier6-default' && dictReady) {
        cache.conceptClassCache.set(lower, tier6);
    }
    return tier6;
}

// ============================================================================
//  Batch classifier — parallel Tier 5 for tokens requiring vault context
// ============================================================================

/**
 * Классифицировать все концепты запроса сразу (batch, async).
 *
 * Стратегия:
 *   1. Синхронная фаза: все токены → classifyConceptSync (tiers 1-4, 6).
 *      обёрнуто в Promise.resolve/Promise.all (фактически мгновенно).
 *   2. Async фаза: токены, для которых Tier 6 дал 'generic' (т.е. короткие
 *      или глагольные) ИЛИ токены, для которых Tier 6 дал 'nosology' default
 *      (т.е. подозрительные heavy) — пробуем Tier 5 параллельно.
 *
 * ВАЖНО для soft-penacy:
 *   Tier 5 запускается для ВСЕХ токенов с Tier 6 fallback (и generic, и
 *   nosology-default). Пользователь может хотеть уточнённый class даже для
 *   токенов, которые Tier 6 уже классифицировал как nosology. Vault context
 *   может перевести nosology → procedure / drug / anatomy.
 *
 * @param tokens  Массив токенов (из ConceptBuilder).
 * @param state   AliasState (defensive init применяется автоматически).
 * @param cache   ClassifierCache (mutable, делится между вызовами).
 * @param plugin  NoteAIAssistantPlugin (опционально, для Tier 5).
 * @returns Map<token.toLowerCase(), ConceptClassification>.
 */
export async function classifyTokensBatch(
    tokens: string[],
    state: AliasState,
    cache: ClassifierCache,
    plugin?: NoteAIAssistantPlugin,
): Promise<Map<string, ConceptClassification>> {
    ensureAliasStateFields(state);

    const result = new Map<string, ConceptClassification>();

    if (tokens.length === 0) return result;

    // ─── 1. Синхронная фаза: все токены через classifyConceptSync ──────
    // Promise.all здесь — для единообразия, фактическая работа synchronous.
    const syncClassifications = await Promise.all(
        tokens.map(token => Promise.resolve(classifyConceptSync(token, state, cache)))
    );

    // ─── 2. Собрать токены, требующие Tier 5 (async) ───────────────────
    // Tier 5 имеет смысл вызывать для ВСЕХ токенов с Tier 6 fallback
    // (и для generic, и для nosology-default) — vault может уточнить класс.
    const needVaultContext: { token: string; lower: string }[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const lower = token.toLowerCase().trim();
        const classification = syncClassifications[i];

        if (classification.source === 'tier6-default') {
            // Tier 6 дал fallback — пробуем Tier 5 (если plugin доступен).
            needVaultContext.push({ token, lower });
        } else {
            // Tier 1-4 уже дал точный результат — не трогаем.
            result.set(lower, classification);
        }
    }

    // ─── 3. Tier 5 параллельно через Promise.all ───────────────────────
    if (needVaultContext.length > 0 && plugin) {
        const vaultResults = await Promise.all(
            needVaultContext.map(({ token, lower }) =>
                classifyByVaultContext(token, plugin)
                    .then(c => ({ token, lower, classification: c }))
                    .catch(e => {
                        // Не падать весь batch из-за одного токена — fallback на Tier 6.
                        DebugLogger.lib?.debug?.(
                            'classifyTokensBatch: Tier 5 failed for token',
                            { token, error: e }
                        );
                        return { token, lower, classification: null };
                    })
            )
        );

        for (const { token, lower, classification } of vaultResults) {
            if (classification) {
                // Tier 5 дал результат — используем его.
                result.set(lower, classification);
                // Кешируем только при загруженном словаре — иначе
                // vault-результат переживёт загрузку и заблокирует
                // Tier 1 словаря.
                if (state.aliasCacheLoaded === true) {
                    cache.conceptClassCache.set(lower, classification);
                }
            } else {
                // Tier 5 не дал результата — берём Tier 6 (уже посчитан в sync-фазе).
                const tier6 = classifyByDefaultHeuristic(token);
                result.set(lower, tier6);
                // tier6-default не кешируем и в batch-пути; до загрузки
                // словаря не кешируем вовсе.
                if (tier6.source !== 'tier6-default' && state.aliasCacheLoaded === true) {
                    cache.conceptClassCache.set(lower, tier6);
                }
            }
        }
    } else if (needVaultContext.length > 0) {
        // Plugin не передан — Tier 5 недоступен. Tier 6 уже посчитан в sync-фазе,
        // просто перекладываем из syncClassifications в result.
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            const lower = token.toLowerCase().trim();
            const classification = syncClassifications[i];
            if (!result.has(lower)) {
                result.set(lower, classification);
            }
        }
    }

    return result;
}

// ============================================================================
//  Tier implementations (private functions)
// ============================================================================

/**
 * Ключ содержит более одного слова (пробел или дефис между словами)?
 * Одиночный токен запроса не должен сворачиваться в многословный
 * словарный вход через стем-матчинг первого слова.
 */
export function isMultiWordKey(key: string): boolean {
    return /\s/.test(key) || (key.includes('-') && key.replace(/[^а-яёa-z]-/gi, '').includes('-'));
}

/**
 * [S2-C / KM-2 — fix] ЕДИНЫЙ кап разницы длин для стем-наследования Tier 1c
 * (индексный путь через stemPrefixIndex И O(N)-зеркальный путь). Раньше кап
 * `delta <= 3` был только в зеркале (N8-фикс), а ОСНОВНОЙ индексный путь
 * выбирал ключ по |len(key) − len(token)| без ограничения → «мастоцитозоподобный»
 * (delta 10) наследовал класс «мастоцит» (nosology, isMain) именно там, где
 * реально ходит трафик. Производное прилагательное вытесняло целевые концепты.
 */
export const MAX_STEM_LEN_DELTA = 3;

/**
 * TIER 1: Dictionary lookup.
 *
 * Проверяет aliasMetadata (явный class из medical-translations.json V2)
 * и synonymForwardMap (если token — синоним canonical term).
 *
 * @param token  Токен (original case).
 * @param state  AliasState (после ensureAliasStateFields).
 * @returns ConceptClassification | null — null если словарь не знает токен.
 */
function classifyByDictionary(
    token: string,
    state: AliasState,
): ConceptClassification | null {
    const lower = token.toLowerCase().trim();
    if (!lower) return null;

    // Defensive: ensureAliasStateFields должен был уже отработать у caller'а,
    // но дублируем проверку для случая прямого вызова из тестов.
    if (!state.aliasMetadata || !state.synonymForwardMap) return null;

    // 1a. Exact match в aliasMetadata.
    // Aliases возвращаются сразу из aliasCache — ConceptBuilder использует
    // их напрямую, без отдельного cache lookup.
    const meta = state.aliasMetadata.get(lower);
    if (meta?.class) {
        const aliases = state.aliasCache.get(lower) ?? [];
        return {
            class: meta.class,
            weight: CLASS_WEIGHTS[meta.class],
            source: 'tier1-dict',
            aliases: aliases.length > 0 ? aliases : undefined,
            canonical: lower, // точное совпадение = сам ключ
            // canonicalSubsubject для subsubject-класса — защита от
            // дублирования subsubject-концептов в Stage 4 (ConceptBuilder).
            canonicalSubsubject: meta.class === 'subsubject' ? lower : undefined,
        };
    }

    // 1b. Synonym reverse-lookup: aliases берутся от canonical term, и сам
    // канон добавляется в aliases — концепт-синоним ищется и каноном
    // («преднизон» → + «преднизолон»), и EN-alias («prednisolone» → канон
    // «преднизолон») — RU-термином и его EN-aliases (двуязычный мост для
    // одиночных EN-токенов).
    const canonical = state.synonymForwardMap.get(lower);
    if (canonical) {
        const canonMeta = state.aliasMetadata.get(canonical);
        if (canonMeta?.class) {
            const baseAliases = state.aliasCache.get(canonical) ?? [];
            const aliases = baseAliases.includes(canonical)
                ? baseAliases
                : [canonical, ...baseAliases];
            return {
                class: canonMeta.class,
                weight: CLASS_WEIGHTS[canonMeta.class],
                source: 'tier1-dict',
                aliases: aliases.length > 0 ? aliases : undefined,
                canonical, // синоним свёлся к канону — домен/parents берём из него
                // canonicalSubsubject для subsubject-класса (см. 1a).
                canonicalSubsubject: canonMeta.class === 'subsubject' ? canonical : undefined,
            };
        }
    }

    // [WAVE-1 / FS2 — вариант B] Стем-пас синонимов (1b.5): между точным 1b
    // и стемом ключа 1c — кураторский синоним (полная строка в словаре) сильнее
    // стем-эвристики ключа; при равенстве delta синоним выигрывает. Guard'ы
    // наследованы от 1c: порог 6/4, removeLen 2/1/3, multi-word guard,
    // longest-wins (min |syn.len − token.len|). Номинативная поверхность
    // синонима включается в aliases — конвенция 1c («преднизолонА» ищется и
    // формой «преднизолон»): страницы, где концепт живёт синонимом в им.п.,
    // находит FV0'-индексация синонимов в termPages (BodySearchCache).
    if (lower.length >= 6 && /[а-яё]/i.test(lower) && state.synonymStemIndex) {
        for (const removeLen of [2, 1, 3]) {
            const stem = lower.slice(0, -removeLen);
            if (stem.length < 4) continue;
            const synCandidates = state.synonymStemIndex.get(stem);
            if (synCandidates && synCandidates.size > 0) {
                let bestSyn: string | null = null;
                let bestSynDelta = Infinity;
                for (const syn of synCandidates) {
                    if (isMultiWordKey(syn)) continue; // многословные — Stage 1
                    if (!syn.startsWith(stem)) continue;
                    const delta = Math.abs(syn.length - lower.length);
                    if (delta < bestSynDelta) { bestSynDelta = delta; bestSyn = syn; }
                }
                if (bestSyn) {
                    const synCanonical = state.synonymForwardMap.get(bestSyn);
                    const synMeta = synCanonical ? state.aliasMetadata.get(synCanonical) : null;
                    if (synMeta && synMeta.class) {
                        const baseAliases = state.aliasCache.get(synCanonical) ?? [];
                        const aliases = baseAliases.includes(synCanonical)
                            ? baseAliases
                            : [synCanonical, ...baseAliases];
                        const withSurface = aliases.includes(bestSyn)
                            ? aliases
                            : [bestSyn, ...aliases];
                        return {
                            class: synMeta.class,
                            weight: CLASS_WEIGHTS[synMeta.class],
                            source: 'tier1-dict',
                            aliases: withSurface.length > 0 ? withSurface : undefined,
                            canonical: synCanonical,
                            canonicalSubsubject: synMeta.class === 'subsubject' ? synCanonical : undefined,
                        };
                    }
                }
            }
        }
    }

    // 1c. Stem-based lookup для русских падежных форм.
    // «дексаметазона» (genitive) → stem «дексаметазон» → found in aliasMetadata.
    // «лимфомы» (genitive) → stem «лимфом» → found «лимфома» (startsWith).
    // «холангита» (genitive) → stem «холанг» → found «холангит» (startsWith).
    //
    // Правила: только key.startsWith(stem) (обратное направление давало false
    // positives: лимфооток → лимфома, миокардит → миокард); longest-wins —
    // ключ с минимальной |len(key) − len(token)| (первый попавшийся из Map —
    // недетерминирован); возвращаются aliases найденного key; min stem length 4.
    //
    // ОДНОСЛОВНЫЙ токен матчит только ОДНОСЛОВНЫЕ ключи. Многословные ключи
    // («бактериальный артрит», «гепатоидная железа») отсекаются: совпадение
    // стема первого слова не значит, что запрос содержит остальные слова
    // ключа — «бактериального» (род. падеж) ложно становилось концептом
    // «бактериальный АРТРИТ» (nosology, isMain) и вытесняло целевые главы.
    // Многословные ключи — прерогатива extractMultiWordPhrases (Stage 1,
    // ConceptBuilder), где проверяются ВСЕ слова ключа против запроса.
    if (lower.length >= 6 && /[а-яё]/i.test(lower)) {
        // Несколько длин стема (−2, −1, −3): окончания бывают разной длины,
        // одно slice(0, -2) пропускал, например, «ретикулоцитов» →
        // «ретикулоцит» при ключе «ретикулоциты» (индексируется по
        // «ретикулоци»).
        for (const removeLen of [2, 1, 3]) {  // try -2 first (most common), then -1, -3
            const stem = lower.slice(0, -removeLen);
            if (stem.length < 4) continue;
            // stemPrefixIndex — O(1) lookup (строится в LibraryAliasDictionary).
            const candidates = state.stemPrefixIndex?.get(stem);
            if (candidates && candidates.size > 0) {
                // Longest-wins: ключ с минимальной дельтой длины.
                // [S2-C / KM-2 — fix] Кап дельты как в зеркальном O(N)-пути
                // (единая константа): длинные производные не наследуют класс
                // короткого словарного слова — падают дальше по тирам (в
                // Additional), что честнее ложного isMain.
                let bestKey: string | null = null;
                let bestLenDelta = Infinity;
                for (const key of candidates) {
                    const meta = state.aliasMetadata!.get(key);
                    if (!meta || !meta.class) continue;
                    if (isMultiWordKey(key)) continue; // многословные — вне 1c
                    if (key.startsWith(stem)) {
                        const delta = Math.abs(key.length - lower.length);
                        if (delta > MAX_STEM_LEN_DELTA) continue; // [S2-C / KM-2] кап
                        if (delta < bestLenDelta) {
                            bestLenDelta = delta;
                            bestKey = key;
                        }
                    }
                }
                if (bestKey) {
                    const meta = state.aliasMetadata.get(bestKey)!;
                    // Канонический термин (bestKey) включается в aliases:
                    // концепт падежной формы («преднизолонА») ищется и
                    // словарной номинативной формой («преднизолон»), а не
                    // только её EN-переводами.
                    const baseAliases = state.aliasCache.get(bestKey) ?? [];
                    const aliases = baseAliases.includes(bestKey)
                        ? baseAliases
                        : [bestKey, ...baseAliases];
                    return {
                        class: meta.class,
                        weight: CLASS_WEIGHTS[meta.class],
                        source: 'tier1-dict',
                        aliases: aliases.length > 0 ? aliases : undefined,
                        canonical: bestKey, // домен/parents — из канона
                        // canonicalSubsubject для subsubject-класса (см. 1a).
                        canonicalSubsubject: meta.class === 'subsubject' ? bestKey : undefined,
                    };
                }
            }
        }
        // Fallback: O(N) обход, если stemPrefixIndex не построен или все длины стема промахнулись.
        if (state.aliasMetadata) {
            // Те же мульти-длины стемов в O(N)-обходе.
            // [N8 FIX / ВОЛНА 7, часть 2] КАП РАЗНИЦЫ ДЛИН ≤3 (зеркало
            // generateEnglishAliases:2395): bestLenDelta раньше только
            // ОТСЛЕЖИВАЛСЯ, но не отсекал — «мастоцитозоподобный» наследовал
            // class/aliases/canonical от «мастоцит» при разнице длин, где
            // родство сомнительно. Наследование ближайшего ключа (заявленный
            // механизм Tier 1c) сохранено — «ближайший» перестал включать
            // неродственные длинные слова.
            for (const removeLen of [2, 1, 3]) {
                const stem = lower.slice(0, -removeLen);
                if (stem.length < 4) continue;
                let bestKey: string | null = null;
                let bestLenDelta = Infinity;
                for (const [key, meta] of state.aliasMetadata.entries()) {
                    if (!meta.class) continue;
                    if (isMultiWordKey(key)) continue; // многословные — вне 1c
                    if (key.startsWith(stem)) {
                        const delta = Math.abs(key.length - lower.length);
                        // [S2-C / KM-2] Единая константа вместо литерала — один
                        // источник истины для индексного и зеркального путей.
                        if (delta < bestLenDelta && delta <= MAX_STEM_LEN_DELTA) { // [N8 FIX + S2-C] кап
                            bestLenDelta = delta;
                            bestKey = key;
                        }
                    }
                }
                if (bestKey) {
                    const meta = state.aliasMetadata.get(bestKey)!;
                    // Канон в aliases — симметрично индексному пути выше.
                    const baseAliases = state.aliasCache.get(bestKey) ?? [];
                    const aliases = baseAliases.includes(bestKey)
                        ? baseAliases
                        : [bestKey, ...baseAliases];
                    return {
                        class: meta.class,
                        weight: CLASS_WEIGHTS[meta.class],
                        source: 'tier1-dict',
                        aliases: aliases.length > 0 ? aliases : undefined,
                        canonical: bestKey, // домен/parents — из канона
                        canonicalSubsubject: meta.class === 'subsubject' ? bestKey : undefined,
                    };
                }
            }
        }
    }

    // [WAVE-1 / FS3 — вариант C, N2] Флективная нормализация коротких (4–5):
    // ПОСЛЕДНИЙ шанс после промахов 1a/1b/1b.5/1c. Пара с заменой окончания
    // (моча↔мочи, кожа↔кожи, кровь↔крови) не сводится отсечением суффикса НИ
    // ПРИ КАКИХ порогах — сравниваем stripLastVowel(token) со stripLastVowel
    // короткого (4–5, однословного, RU) ключа/синонима. Коротких словарных
    // записей единицы → O(N)-перебор дёшев. Детерминизм: сортировка кандидатов
    // (delta, ключ раньше синонима, лексикография); tie → ключ (канон — прямое
    // свидетельство). Известная цена: пары класса рана↔рано — видимость в
    // miss-report (волна 5), лечение — кураторская запись.
    if (lower.length >= 4 && lower.length <= 5 && /[а-яё]/i.test(lower)) {
        const stripLastVowel = (w: string): string => {
            const last = w.charAt(w.length - 1);
            return ('аеёиоуыэюяьъ'.includes(last)) ? w.slice(0, -1) : w;
        };
        const tokenStem = stripLastVowel(lower);
        if (tokenStem.length >= 3) {
            const fs3Candidates: Array<{ kind: number; value: string; delta: number }> = [];
            for (const [fs3Key, fs3Meta] of state.aliasMetadata.entries()) {
                if (!fs3Meta || !fs3Meta.class) continue;
                if (fs3Key.length >= 4 && fs3Key.length <= 5 &&
                    !isMultiWordKey(fs3Key) && /[а-яё]/i.test(fs3Key) &&
                    stripLastVowel(fs3Key) === tokenStem) {
                    fs3Candidates.push({ kind: 0, value: fs3Key, delta: Math.abs(fs3Key.length - lower.length) });
                }
                const fs3Syns = fs3Meta.synonyms;
                if (Array.isArray(fs3Syns)) {
                    for (const rawSyn of fs3Syns) {
                        const syn = String(rawSyn ?? '').toLowerCase().trim();
                        if (syn.length >= 4 && syn.length <= 5 &&
                            !isMultiWordKey(syn) && /[а-яё]/i.test(syn) &&
                            stripLastVowel(syn) === tokenStem) {
                            fs3Candidates.push({ kind: 1, value: syn, delta: Math.abs(syn.length - lower.length) });
                        }
                    }
                }
            }
            if (fs3Candidates.length > 0) {
                fs3Candidates.sort((a, b) =>
                    (a.delta - b.delta) || (a.kind - b.kind) || (a.value < b.value ? -1 : 1));
                const fs3Win = fs3Candidates[0];
                let fs3Canonical: string | null = null;
                if (fs3Win.kind === 0) {
                    fs3Canonical = fs3Win.value;
                } else {
                    fs3Canonical = state.synonymForwardMap.get(fs3Win.value) ?? null;
                }
                const fs3Meta = fs3Canonical ? state.aliasMetadata.get(fs3Canonical) : null;
                if (fs3Meta && fs3Meta.class) {
                    const baseAliases = state.aliasCache.get(fs3Canonical) ?? [];
                    const aliases = baseAliases.includes(fs3Canonical)
                        ? baseAliases
                        : [fs3Canonical, ...baseAliases];
                    const withSurface = aliases.includes(fs3Win.value)
                        ? aliases
                        : [fs3Win.value, ...aliases];
                    return {
                        class: fs3Meta.class,
                        weight: CLASS_WEIGHTS[fs3Meta.class],
                        source: 'tier1-dict',
                        aliases: withSurface.length > 0 ? withSurface : undefined,
                        canonical: fs3Canonical,
                        canonicalSubsubject: fs3Meta.class === 'subsubject' ? fs3Canonical : undefined,
                    };
                }
            }
        }
    }

    // [WAVE-3 / G4-phraseHead] Пас 1d: голова фразового ключа как виртуальная
    // запись (принцип head-without-complement: класс переносим — концепт
    // нет — токены не фабрикуем). Guard'ы сборки (консенсус класса,
    // незанятость лексемы, только головы — buildPhraseHeadIndex) уже
    // отсеяли конфликтные головы; здесь — species-блок (SPECIES_DIRECT
    // живёт в этом модуле, в AD его нет без circular import) и лукап по
    // конвенции 1c: removeLen 2/1/3, стем ≥4, startsWith, min-delta,
    // first-wins. aliases НЕ переносятся (guard G4) — terms концепта
    // остаются [токен]; canonical = голова (записи в aliasMetadata для неё
    // нет по guard G2 — домен/синонимы не подтекут). Порог ≥5: стем ≥4
    // требует токен ≥5; головы <5 не индексируются. Реальные ключи (1a-1c)
    // и короткие пары (FS3) сильнее виртуала — пас последний в Tier 1.
    if (state.phraseHeadIndex && lower.length >= 5 && /[а-яё]/i.test(lower)
            && !isMultiWordKey(lower)) {
        for (const removeLen of [2, 1, 3]) {
            const stem = lower.slice(0, -removeLen);
            if (stem.length < 4) continue;
            const entries = state.phraseHeadIndex.get(stem);
            if (!entries || entries.length === 0) continue;
            let bestEntry: PhraseHeadEntry | null = null;
            let bestDelta = Infinity;
            for (const e of entries) {
                if (SPECIES_DIRECT.has(e.head)) continue;
                if (!e.head.startsWith(stem)) continue;
                const delta = Math.abs(e.head.length - lower.length);
                if (delta < bestDelta) { bestDelta = delta; bestEntry = e; }
            }
            if (bestEntry) {
                return {
                    class: bestEntry.class,
                    weight: CLASS_WEIGHTS[bestEntry.class],
                    source: 'tier1-phrasehead',
                    aliases: undefined,
                    phraseHeadOf: bestEntry.phrases, // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ]
                    canonical: bestEntry.head,
                    canonicalSubsubject: bestEntry.class === 'subsubject' ? bestEntry.head : undefined,
                };
            }
        }
    }

    return null;
}

// ─── [SPECIES-COV FIX 2026-09-21] SPECIES_DIRECT — модульная константа ───
// Было: Set (~70 записей) аллоцировался заново на КАЖДЫЙ вызов classifyByShape
// и содержал дубли («собакам», «собаками»). Теперь: одна аллокация на модуль,
// дубли убраны, покрытие расширено — все падежи существительных, детёныши
// (котёнок/щенок/жеребёнок/телёнок/поросёнок/ягнёнок/козлёнок/цыплёнок/
// крольчонок/мышонок), экзоты (хомяк/хорёк/черепаха/попугай/змея/рептилия/ёж
// + EN-формы), «свинка» (разговорно: свинья ИЛИ морская свинка — в обоих
// чтениях species). Прилагательные (кошачий/собачий) сюда НЕ внесены:
// суффиксный фильтр 2d ниже перехватывает часть их форм («ий», «ими»)
// раньше 2e — видовой сигнал прилагательных работает на уровне текста
// через SPECIES_PATTERNS (extractSpeciesMentioned в LibraryScoring),
// одинаково для кошачьих и собачьих.
export const SPECIES_DIRECT: ReadonlySet<string> = new Set([
    // собака — все падежи + детёныши
    'собака', 'собаки', 'собаке', 'собаку', 'собакой', 'собакам', 'собаках', 'собаками', 'собак',
    'пёс', 'пса', 'псу', 'псом', 'псы', 'псов', 'псам',
    'щенок', 'щенка', 'щенку', 'щенке', 'щенком', 'щенки', 'щенков', 'щенкам', 'щенками', 'щенках',
    // кошка — все падежи + детёныши
    'кошка', 'кошки', 'кошке', 'кошку', 'кошкой', 'кошкам', 'кошках', 'кошками', 'кошек',
    'кот', 'кота', 'коту', 'коте', 'котом', 'коты', 'котов', 'котам', 'котами',
    'котёнок', 'котёнка', 'котёнку', 'котёнке', 'котёнком', 'котята', 'котят', 'котятам', 'котятами', 'котятах',
    // лошадь — все падежи + детёныши
    'лошадь', 'лошади', 'лошадью', 'лошадям', 'лошадях', 'лошадей',
    'конь', 'коня', 'коню', 'конем', 'конём', 'кони', 'коней', 'коням',
    'жеребёнок', 'жеребёнка', 'жеребёнку', 'жеребёнке', 'жеребёнком', 'жеребята', 'жеребят', 'жеребятам', 'жеребятами', 'жеребятах',
    // корова — все падежи + детёныши
    'корова', 'коровы', 'корове', 'корову', 'коровой', 'коровам', 'коровах', 'коровами', 'коров',
    'бык', 'быка', 'быку', 'быком', 'быки', 'быков',
    'телёнок', 'телёнка', 'телёнку', 'телёнке', 'телёнком', 'телята', 'телят', 'телятам', 'телятами', 'телятах',
    // овца — все падежи + детёныши
    'овца', 'овцы', 'овце', 'овцу', 'овцой', 'овцам', 'овцах', 'овцами', 'овец',
    'баран', 'барана', 'барану', 'бараном', 'бараны', 'баранов',
    'ягнёнок', 'ягнёнка', 'ягнёнку', 'ягнёнке', 'ягнёнком', 'ягнята', 'ягнят', 'ягнятам', 'ягнятами', 'ягнятах',
    // коза — все падежи + детёныши
    'коза', 'козы', 'козе', 'козу', 'козой', 'козам', 'козах', 'козами', 'коз',
    'козёл', 'козла', 'козлу', 'козлом',
    'козлёнок', 'козлёнка', 'козлёнку', 'козлёнке', 'козлёнком', 'козлята', 'козлят', 'козлятам', 'козлятами', 'козлятах',
    // свинья — все падежи + «свинка» (разговорно: свинья или морская свинка;
    // в обоих чтениях это species) + детёныши
    'свинья', 'свиньи', 'свинье', 'свинью', 'свиньёй', 'свиньей', 'свиньям', 'свиньях', 'свиньями', 'свиней',
    'свинка', 'свинки', 'свинке', 'свинку', 'свинкой', 'свинкам', 'свинках', 'свинками', 'свинок',
    'хряк', 'хряка', 'хряку', 'хряком',
    'поросёнок', 'поросёнка', 'поросёнку', 'поросёнке', 'поросёнком', 'поросята', 'поросят', 'поросятам', 'поросятами', 'поросятах',
    // кролик — все падежи + детёныши
    'кролик', 'кролика', 'кролику', 'кроликом', 'кролики', 'кроликов', 'кроликам', 'кроликами', 'кроликах',
    'крольчонок', 'крольчонка', 'крольчонку', 'крольчонком', 'крольчата', 'крольчат', 'крольчатам', 'крольчатами', 'крольчатах',
    // птица — все падежи + детёныши
    'птица', 'птицы', 'птице', 'птицу', 'птицей', 'птицам', 'птицах', 'птицами', 'птиц',
    'курица', 'курицы', 'куре', 'курицу', 'курицей', 'курицам', 'курицах', 'курицами', 'кур',
    'цыплёнок', 'цыплёнка', 'цыплёнку', 'цыплёнке', 'цыплёнком', 'цыплята', 'цыплят', 'цыплятам', 'цыплятами', 'цыплятах',
    // мышь/крыса — все падежи + детёныши
    'мышь', 'мыши', 'мышью', 'мышам', 'мышах', 'мышами', 'мышей',
    'мышонок', 'мышонка', 'мышонку', 'мышонком', 'мышата', 'мышат', 'мышатам', 'мышатами', 'мышатах',
    'крыса', 'крысы', 'крысе', 'крысу', 'крысой', 'крысам', 'крысах', 'крысами', 'крыс',
    // экзоты и мелкие питомцы [SPECIES-COV FIX]
    'хомяк', 'хомяка', 'хомяку', 'хомяком', 'хомяки', 'хомяков', 'хомякам', 'хомяками', 'хомяках',
    'хомячок', 'хомячка', 'хомячку', 'хомячком', 'хомячки', 'хомячков', 'хомячкам', 'хомячками', 'хомячках',
    'хорёк', 'хорька', 'хорьку', 'хорьком', 'хорьки', 'хорьков', 'хорькам', 'хорьками', 'хорьках', 'хорь', 'хоря',
    'черепаха', 'черепахи', 'черепахе', 'черепаху', 'черепахой', 'черепахам', 'черепахах', 'черепахами', 'черепах',
    'попугай', 'попугая', 'попугаю', 'попугаем', 'попугаи', 'попугаев', 'попугаям', 'попугаями', 'попугаях',
    'попугайчик', 'попугайчика', 'попугайчику', 'попугайчиком', 'попугайчики', 'попугайчиков',
    'змея', 'змеи', 'змею', 'змеёй', 'змеей', 'змеям', 'змеями', 'змеях', 'змей',
    'рептилия', 'рептилии', 'рептилию', 'рептилией', 'рептилиям', 'рептилиями', 'рептилиях', 'рептилий',
    'ёж', 'ежа', 'ежу', 'ежом', 'ежи', 'ежей', 'ежам', 'ежами', 'ежах',
    'ежонок', 'ежонка', 'ежонку', 'ежонком', 'ежата', 'ежат', 'ежатам', 'ежатами', 'ежатах',
    // English
    'cat', 'cats', 'feline', 'kitten', 'kittens',
    'dog', 'dogs', 'canine', 'puppy', 'puppies',
    'horse', 'horses', 'equine', 'foal', 'foals',
    'cattle', 'bovine', 'cow', 'cows', 'bull', 'bulls', 'calf', 'calves',
    'sheep', 'ovine', 'ram', 'rams', 'ewe', 'ewes', 'lamb', 'lambs',
    'goat', 'goats', 'caprine',
    'pig', 'pigs', 'porcine', 'swine', 'boar', 'sow', 'sows', 'piglet', 'piglets',
    'rabbit', 'rabbits', 'lapine', 'bunny', 'bunnies',
    'bird', 'birds', 'avian', 'chicken', 'poultry', 'chick', 'chicks',
    'mouse', 'mice', 'rat', 'rats', 'murine',
    'hamster', 'hamsters', 'ferret', 'ferrets',
    'turtle', 'turtles', 'tortoise', 'tortoises',
    'parrot', 'parrots',
    'snake', 'snakes', 'lizard', 'lizards', 'reptile', 'reptiles',
    'hedgehog', 'hedgehogs',
]);

/**
 * TIER 2: Shape-based classification.
 *
 * Проверяет:
 *   2a. Stop-words (из TextUtils.isStop)         → generic (weight 0.5)
 *   2b. COMMON_GENERIC_WORDS (anti-dictionary)   → generic (weight 0.5)
 *       + стем-варианты из COMMON_GENERIC_STEMS  → generic
 *   2c. Verb words (из TextUtils.isVerbWord)     → generic (weight 0.5)
 *   2d. Russian adjective endings                → generic (weight 0.5)
 *   2e. Species: прямой Set SPECIES_DIRECT       → species (weight 1.0)
 *       (все падежные формы) + SPECIES_PATTERNS regex как fallback
 *   2f. Latin named entities (ENTITY_PATTERNS)   → entity  (weight 3.0)
 *   2g. Anatomy indicators (ANATOMY_INDICATORS)  → anatomy (weight 2.0)
 *
 * Возвращает null только если ни одно условие не сработало —
 * тогда caller переходит к Tier 3.
 *
 * @param token  Токен (original case — нужен для ENTITY_PATTERNS regex).
 * @returns ConceptClassification | null.
 */
function classifyByShape(token: string): ConceptClassification | null {
    const lower = token.toLowerCase().trim();
    if (!lower) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier2-shape' };
    }

    // 2a. Stop-words — обрабатываем и пустой токен, и isStop-check.
    if (isStop(token)) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier2-shape' };
    }

    // 2b. Common generic words (anti-dictionary — конечное множество ~300 слов)
    if (COMMON_GENERIC_WORDS.has(lower)) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier2-shape' };
    }

    // Стем-матч для склоняемых форм общих слов: «информацию» (вин. п.) нет
    // в Set, но стем «информац» есть в COMMON_GENERIC_STEMS → generic.
    // Без этого токен падает в Tier 6 default → nosology (isMain, w=3.0) и
    // доминирует в mainConcept. Только для русских токенов ≥ 6 символов
    // (стем ≥ 4) — защита от false positives на коротких словах.
    if (lower.length >= 6 && /[а-яё]/i.test(lower)) {
        const stem = lower.slice(0, -2);
        if (stem.length >= 4 && COMMON_GENERIC_STEMS.has(stem)) {
            return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier2-shape' };
        }
    }

    // 2c. Verb words
    if (isVerbWord(token)) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier2-shape' };
    }

    // 2d. Russian adjective endings → generic (это не существительное)
    // Применяем только к русским словам длиной ≥ 5
    if (/[а-яё]/i.test(token) && token.length >= 5) {
        // [FIX P2 / -ние 2026-09-25] Отглагольные существительные («лечение»,
        // «давление», «воспаление», «кровотечение», «взаимодействие»…)
        // оканчиваются на «ие» — то же 2-буквенное окончание, что
        // прилагательные мн.ч. («синие», «домашние»), и весь класс
        // демотировался в generic 0.5 ДО Tier 3 (subsubject-буст «лечения»
        // был недостижим). Однозначно-номинальные суффиксы
        // (ение|ание|яние|тие|ствие) прилагательные НЕ образуют — пропускаем
        // adjective-тест для них. Голое «-ние» исключать НЕЛЬЗЯ: на него
        // кончаются прилагательные мн.ч. («синие» → вырвутся в Tier 6 →
        // nosology 3.0 — регрессия хуже исходной).
        const nominalNieSuffix = /(ение|ание|яние|тие|ствие)$/.test(lower);
        if (!nominalNieSuffix) {
            const endings = [
                token.slice(-2),
                token.slice(-3),
                token.slice(-4),
            ];
            for (const ending of endings) {
                if (isAdjectiveEndingLocal(ending.toLowerCase())) {
                    return {
                        class: 'generic',
                        weight: CLASS_WEIGHTS.generic,
                        source: 'tier2-shape',
                    };
                }
            }
        }
    }

    // 2e. Species — прямой Set check для всех падежных форм (модульная
    // константа SPECIES_DIRECT над TIER 2: падежи + детёныши + экзоты + EN).
    // Прямой Set — единственный надёжный способ: \b в SPECIES_PATTERNS не
    // работает с кириллицей, а усечение -2 для «собаке» даёт «соба» —
    // слишком коротко, ложные матчинги. Составные и прилагательные формы
    // ловит regex-фолбек ниже (SPECIES_PATTERNS).
    if (SPECIES_DIRECT.has(lower)) {
        return { class: 'species', weight: CLASS_WEIGHTS.species, source: 'tier2-shape' };
    }
    // Species regex — fallback для составных форм
    for (const re of SPECIES_PATTERNS) {
        if (re.test(token)) {
            return { class: 'species', weight: CLASS_WEIGHTS.species, source: 'tier2-shape' };
        }
    }

    // 2f. Latin named entities (Patnaik, Bostock, MCT, WHO, Canis lupus)
    for (const re of ENTITY_PATTERNS) {
        if (re.test(token)) {
            return { class: 'entity', weight: CLASS_WEIGHTS.entity, source: 'tier2-shape' };
        }
    }

    // 2g. Anatomy indicators (явный set)
    if (ANATOMY_INDICATORS.has(lower)) {
        return { class: 'anatomy', weight: CLASS_WEIGHTS.anatomy, source: 'tier2-shape' };
    }

    return null;
}

/**
 * TIER 4: Morphological classification.
 *
 * Проверяет медицинские суффиксы:
 *   4a. NOSOLOGY_SUFFIXES (-oma, -itis, -osis, -emia, ...) → nosology
 *   4b. DRUG_SUFFIXES (-cillin, -mycin, -floxacin, -azole, ...) → drug
 *
 * Для drug suffixes вводится минимальная длина ≥ 5 чтобы отсеять
 * короткие false positives (например, 'ол' в 'стол').
 *
 * @param token  Токен (lowercased internally).
 * @returns ConceptClassification | null.
 */
function classifyByMorphology(token: string): ConceptClassification | null {
    const lower = token.toLowerCase().trim();
    if (!lower) return null;

    // 4a. Nosology suffixes — без min-length (медицинские суффиксы специфичны)
    for (const re of NOSOLOGY_SUFFIXES) {
        if (re.test(lower)) {
            return {
                class: 'nosology',
                weight: CLASS_WEIGHTS.nosology,
                source: 'tier4-morpho',
            };
        }
    }

    // 4b. Drug suffixes — требуют длины ≥ 5 (отсечь короткие false positives)
    // Пример false positive без length-фильтра: 'ин' в 'бин', 'ол' в 'пол'.
    if (lower.length >= 5) {
        for (const re of DRUG_SUFFIXES) {
            if (re.test(lower)) {
                return {
                    class: 'drug',
                    weight: CLASS_WEIGHTS.drug,
                    source: 'tier4-morpho',
                };
            }
        }
    }

    return null;
}

/**
 * TIER 3: Subsubject dictionary lookup.
 *
 * Сначала проверяет `state.aliasMetadata` (загружается из
 * medical-translations.json, включает SUBSUBJECT_TERMS как JSON entries с
 * class='subsubject'). Если aliasMetadata не знает токен — fallback на
 * hardcoded `SUBSUBJECT_TERMS` Set + `SUBSUBJECT_SYNONYMS` Map.
 *
 * Возвращает canonical subsubject term (для cross-synonym scoring).
 *
 * @param token   Токен (lowercased internally).
 * @param state   AliasState — для aliasMetadata lookup. Caller обязан
 *                передать (classifyConcept / classifyConceptSync уже
 *                принимают state).
 * @returns ConceptClassification | null.
 */
function classifyBySubsubjectDict(
    token: string,
    state: AliasState,
): ConceptClassification | null {
    const lower = token.toLowerCase().trim();
    if (!lower) return null;

    // 3a. aliasMetadata first (loaded from JSON).
    if (state.aliasMetadata) {
        const meta = state.aliasMetadata.get(lower);
        if (meta?.class === 'subsubject') {
            return {
                class: 'subsubject',
                weight: CLASS_WEIGHTS.subsubject,
                source: 'tier3-subsubject',
                canonicalSubsubject: lower,
            };
        }
    }

    // 3b. Fallback: Direct match в SUBSUBJECT_TERMS (backward compat).
    // Покрывает EN synonyms ('dosing', 'side effects', etc.), которые
    // могут не быть отдельными JSON entries, но есть в hardcoded Set.
    if (SUBSUBJECT_TERMS.has(lower)) {
        return {
            class: 'subsubject',
            weight: CLASS_WEIGHTS.subsubject,
            source: 'tier3-subsubject',
            canonicalSubsubject: SUBSUBJECT_SYNONYMS.get(lower) ?? lower,
        };
    }

    // 3c. Fallback: Synonym → canonical (backward compat).
    const canonical = SUBSUBJECT_SYNONYMS.get(lower);
    if (canonical) {
        return {
            class: 'subsubject',
            weight: CLASS_WEIGHTS.subsubject,
            source: 'tier3-subsubject',
            canonicalSubsubject: canonical,
        };
    }

    // 3d. Стем-матчинг для русских падежных форм: «лечении»,
    // «диагностике», «прогнозе», «дозировке» не проходят exact match — без
    // стема они падают в Tier 6 default → nosology (isMain) и загрязняют
    // mainConcept. Мульти-длины стемов [2,1,3] — как в Tier 1c: одно
    // slice(-2) не покрывает окончания длины 1 («стадия» → «стадию»: стем
    // «стади» при -1) и 3 («терапиями»: -3).
    if (lower.length >= 6 && /[а-яё]/i.test(lower)) {
        for (const removeLen of [2, 1, 3]) {
            const stem = lower.slice(0, -removeLen);
            if (stem.length < 4) continue;
            // Check SUBSUBJECT_TERMS with startsWith(stem)
            let bestTerm: string | null = null;
            let bestLenDelta = Infinity;
            for (const term of SUBSUBJECT_TERMS) {
                if (term.startsWith(stem)) {
                    const delta = Math.abs(term.length - lower.length);
                    if (delta < bestLenDelta) {
                        bestLenDelta = delta;
                        bestTerm = term;
                    }
                }
            }
            if (bestTerm && bestLenDelta <= 3) {
                return {
                    class: 'subsubject',
                    weight: CLASS_WEIGHTS.subsubject,
                    source: 'tier3-subsubject',
                    canonicalSubsubject: SUBSUBJECT_SYNONYMS.get(bestTerm) ?? bestTerm,
                };
            }
            // Check aliasMetadata with startsWith(stem)
                // stemPrefixIndex — O(1) lookup.
            if (state.aliasMetadata) {
                const candidates = state.stemPrefixIndex?.get(stem);
                if (candidates && candidates.size > 0) {
                    let bestKey: string | null = null;
                    bestLenDelta = Infinity;
                    for (const key of candidates) {
                        const meta = state.aliasMetadata.get(key);
                        if (meta?.class === 'subsubject' && key.startsWith(stem)
                            && !isMultiWordKey(key)) { // многословные — вне стем-путей
                            const delta = Math.abs(key.length - lower.length);
                            if (delta < bestLenDelta) {
                                bestLenDelta = delta;
                                bestKey = key;
                            }
                        }
                    }
                    if (bestKey && bestLenDelta <= 3) {
                        return {
                            class: 'subsubject',
                            weight: CLASS_WEIGHTS.subsubject,
                            source: 'tier3-subsubject',
                            canonicalSubsubject: bestKey,
                        };
                    }
                } else {
                    // Fallback: O(N) scan (if stemPrefixIndex not built yet).
                    let bestKey: string | null = null;
                    bestLenDelta = Infinity;
                    for (const [key, meta] of state.aliasMetadata.entries()) {
                        if (meta.class === 'subsubject' && key.startsWith(stem)
                            && !isMultiWordKey(key)) { // многословные — вне стем-путей
                            const delta = Math.abs(key.length - lower.length);
                            if (delta < bestLenDelta) {
                                bestLenDelta = delta;
                                bestKey = key;
                            }
                        }
                    }
                    if (bestKey && bestLenDelta <= 3) {
                        return {
                            class: 'subsubject',
                            weight: CLASS_WEIGHTS.subsubject,
                            source: 'tier3-subsubject',
                            canonicalSubsubject: bestKey,
                        };
                    }
                }
            }
        }
    }

    return null;
}

/**
 * TIER 5: Vault context classification (async).
 *
 * Использует OntologyService.tagIndex и MentionsRetriever.basenameIndex
 * для определения, является ли токен significant vault term.
 *
 * Стратегия soft-penalty:
 *   - Если токен найден в tagIndex — он significant (вес 3.0).
 *   - Класс подбирается по root axis (топ-уровень tag-path):
 *       'нозолог'/'болезн'/'патолог'/'disease' → nosology
 *       'препарат'/'drug'/'лекарств'/'medication' → drug
 *       'процедур'/'method'/'метод'/'technique' → procedure
 *       default → nosology (heavy default для significant vault term).
 *   - Если токен — basename заметки → nosology (weight 3.0).
 *   - Если есть .md/.canvas файл с этим именем → nosology (weight 3.0).
 *
 * Кеш: результат кешируется в cache.conceptClassCache вызывающей функцией
 * (classifyConcept / classifyTokensBatch).
 *
 * @param token   Токен (original case — для getAbstractFileByPath).
 * @param plugin  NoteAIAssistantPlugin (нужны ontologyService, mentionsRetriever, app).
 * @returns ConceptClassification | null — null если vault ничего не знает о токене.
 */
async function classifyByVaultContext(
    token: string,
    plugin: NoteAIAssistantPlugin,
): Promise<ConceptClassification | null> {
    const lower = token.toLowerCase().trim();
    if (!lower) return null;

    try {
        // 5a. OntologyService tagIndex — significant vault term
        const onto = await plugin.ontologyService?.getOntology?.();
        if (onto?.tagIndex?.has(lower)) {
            // Токен есть в tagIndex — significant.
            // Пытаемся уточнить класс по root axis (топ-уровень tag-path).
            const root = lower.split('/')[0];
            if (/нозолог|болезн|патолог|disease/i.test(root)) {
                return { class: 'nosology', weight: CLASS_WEIGHTS.nosology, source: 'tier5-vault' };
            }
            if (/препарат|drug|лекарств|medication/i.test(root)) {
                return { class: 'drug', weight: CLASS_WEIGHTS.drug, source: 'tier5-vault' };
            }
            if (/процедур|method|метод|technique/i.test(root)) {
                return { class: 'procedure', weight: CLASS_WEIGHTS.procedure, source: 'tier5-vault' };
            }
            if (/анатом|anatom|organ/i.test(root)) {
                return { class: 'anatomy', weight: CLASS_WEIGHTS.anatomy, source: 'tier5-vault' };
            }
            // Default для significant vault term — heavy nosology
            return { class: 'nosology', weight: CLASS_WEIGHTS.nosology, source: 'tier5-vault' };
        }

        // 5b. MentionsRetriever basenameIndex — есть заметка с этим именем
        // Defensive: plugin.mentionsRetriever может быть undefined на early init,
        // и getBasenameIndexLower может быть не реализован в старой версии.
        const basenameIdx = (plugin as any).mentionsRetriever?.getBasenameIndexLower?.();
        if (basenameIdx?.has(lower)) {
            return { class: 'nosology', weight: CLASS_WEIGHTS.nosology, source: 'tier5-vault' };
        }

        // 5c. File with this name in vault (прямой path-check)
        // Класс-подсказка из frontmatter tags файла (вместо hardcoded
        // nosology): drug/procedure/anatomy в тегах → соответствующий
        // class, иначе nosology.
        //
        // sanitizeObsidianFileName нормализует токен перед построением path:
        // Obsidian запрещает в именах файлов # ^ | / \ : * " ? < > и обрезает
        // trailing dots/spaces — raw path «опухоль #3.md» невалиден. Пробелы
        // разрешены («опухоль аортального тельца» работает как есть), sanitize
        // применяется для консистентности с сохранением файлов Obsidian.
        const sanitizedToken = sanitizeObsidianFileName(token);
        const sanitizedLower = sanitizeObsidianFileName(lower);
        const tryPaths = [
            `${sanitizedToken}.md`, `${sanitizedLower}.md`,
            `${sanitizedToken}.canvas`, `${sanitizedLower}.canvas`,
            // Raw-варианты — fallback, если sanitize оказался слишком
            // агрессивным (например, токен с легитимной точкой).
            `${token}.md`, `${lower}.md`,
        ];
        const triedPaths = new Set<string>();
        for (const path of tryPaths) {
            if (triedPaths.has(path)) continue;  // dedup — sanitized может совпасть с raw
            triedPaths.add(path);
            const file = plugin.app?.vault?.getAbstractFileByPath?.(path);
            if (file) {
                // Frontmatter tags → class-подсказка (drug/procedure/anatomy).
                const cache = plugin.app?.metadataCache?.getFileCache?.(file);
                const tags = (cache?.tags || []).map(t => t.tag.toLowerCase());
                const fmTags = cache?.frontmatter?.tags;
                const allTags = [...tags, ...(Array.isArray(fmTags) ? fmTags.map(String) : fmTags ? [String(fmTags)] : [])];
                if (allTags.some(t => /препарат|drug|лекарств|medication|фармак/i.test(t))) {
                    return { class: 'drug', weight: CLASS_WEIGHTS.drug, source: 'tier5-vault' };
                }
                if (allTags.some(t => /процедур|method|метод|technique|диагност/i.test(t))) {
                    return { class: 'procedure', weight: CLASS_WEIGHTS.procedure, source: 'tier5-vault' };
                }
                if (allTags.some(t => /анатом|anatom|organ|гистолог/i.test(t))) {
                    return { class: 'anatomy', weight: CLASS_WEIGHTS.anatomy, source: 'tier5-vault' };
                }
                // Default для vault file без matching tags — nosology
                return { class: 'nosology', weight: CLASS_WEIGHTS.nosology, source: 'tier5-vault' };
            }
        }
    } catch (e) {
        // Не падать — вернуть null, Tier 6 обработает.
        // Логируем на debug уровне (production: только warn/error).
        DebugLogger.lib?.debug?.('classifyByVaultContext failed', { token, error: e });
    }

    return null;
}

/**
 * TIER 6: Default heuristic (final fallback).
 *
 * Если токен прошёл все предыдущие tiers без результата:
 *   - Длина < minLen (4 EN, 5 RU) → generic (слишком короткий, low signal).
 *   - Глагол в инфинитиве (RU) → generic.
 *   - Наречные patterns (-енно, -ственно, -ально, ...) → generic.
 *   - Иначе — heavy default (nosology, weight 3.0).
 *
 * Идея soft-penalty:
 *   Лучше дать вес 3.0 подозрительному существительному (default nosology),
 *   чем 0.5 настоящей нозологии. Scoring stage применит soft penalty (×0.0..×1.0)
 *   если термин не найден в heading/body кандидата — пользователь всё равно
 *   увидит кандидата в shelf, отсортированном по score.
 *
 * ВАЖНО: функция ВСЕГДА возвращает результат (soft-penalty гарантия).
 *
 * @param token  Токен (original case — для определения Cyrillic/Latin).
 * @returns ConceptClassification — никогда не возвращает null.
 */
function classifyByDefaultHeuristic(token: string): ConceptClassification {
    const lower = token.toLowerCase().trim();
    const isCyrillic = /[а-яё]/i.test(token);

    // Минимальная длина для heavy default
    const minLen = isCyrillic ? 5 : 4;

    if (lower.length < minLen) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier6-default' };
    }

    // Проверить, что это не глагол в инфинитиве (RU)
    // Endings: -ть, -ться, -тся, -ешь, -ишь, -им, -ите, -ут, -ют, -ат, -ят
    // [FIX -ость / Tier 6 / ВОЛНА 15] Номинальные гварды ДО verb-теста
    // (зеркало TextUtils.isVerbWord): «-ость»-существительные
    // (непроходимость, недостаточность, токсичность…) и мягкознаковые из
    // NOUN_SOFT_SIGN_EXACT (кость, смерть, пасть) оканчиваются на «ть» и
    // демотировались ЭТОЙ второй инлайн-копией инфинитивного регекса в
    // generic 0.5 — вне-словарные «-ость» теряли mainConcept-право даже
    // после корневого P1-фикса (Tier 1 спасал только словарные слова).
    // Гварды не трогают конечные формы глаголов (ешь/ите/ут/ют/ат/ят) —
    // «понимают»/«знаешь» по-прежнему generic.
    if (isCyrillic
        && /(ть|ться|тся|ешь|ишь|ите|ут|ют|ат|ят)$/.test(lower)
        && !/ость$/.test(lower)
        && !NOUN_SOFT_SIGN_EXACT.has(lower)) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier6-default' };
    }

    // Проверить наречные patterns (RU) — обычно не существительные
    // Endings: -енно, -ственно, -ально, -ительно
    if (isCyrillic && /(енно|ственно|ально|ительно)$/.test(lower)) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier6-default' };
    }

    // Причастия настоящего/прошедшего времени — не нозологии.
    // Endings: -ущий, -ющая, -ующее, -ущие, -ущего, -ающим, -ующий, -авший, -ивший
    // «некротизирующий», «поражающий», «вызывающий» → generic, не nosology.
    if (isCyrillic && /(ущий|ущая|ующее|ущие|ущего|ующим|ующий|авший|ивший|вший|шая|шее|шие)$/.test(lower)) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier6-default' };
    }

    // English: отсеять common short verb forms
    // (ing, -ed, -s endings с короткой длиной — обычно не существительные)
    if (!isCyrillic && /(ing|ed)$/.test(lower) && lower.length < 7) {
        return { class: 'generic', weight: CLASS_WEIGHTS.generic, source: 'tier6-default' };
    }

    // Default: heavy class (nosology)
    // Лучше дать вес 3.0 подозрительному существительному, чем 0.5 настоящей нозологии.
    return { class: 'nosology', weight: CLASS_WEIGHTS.nosology, source: 'tier6-default' };
}

// ============================================================================
//  Ограничения и нереализованное
// ============================================================================
//
// Намеренное расхождение isAdjectiveEnding (см. шапку): TextUtils-версия
// хранит «ин|н» (для stem-матчинга: «новокаин» (drug) ≠ «новокаинный»
// (форма прилагательного) — стем-матч должен отвергаться), локальная версия
// убрала (иначе drug-токены на «-ин» ловились как прилагательные → generic
// вместо drug). Это разные семантические контексты: stem-match vs
// POS-классификация. Функции НЕ должны сливаться.
//
// Tier 7 (LLM fallback) — НЕ РЕАЛИЗОВАН. Идея: если Tier 6 даёт «nosology»
// default для длинного токена (≥ 7 символов) — batch LLM-вызов на весь
// запрос (1 вызов на ~10 токенов). Кеш LLM-результатов — отдельный Map
// (не conceptClassCache, чтобы инвалидировать отдельно при смене модели).
// Опция useLLMFallback уже объявлена в opts classifyConcept, но тело
// функции возвращает tier6 до блока Tier 7 — при реализации убрать
// `return tier6` и сделать tier6 fallback-веткой.
//
// Limitation-1: Tier 2f (ENTITY_PATTERNS) может давать false positives на
// русском тексте с заглавной буквы («Москва»). Приемлемо: entity даёт
// weight 3.0, но scoring проверит наличие в кандидате — soft penalty
// отработает.
//
// Limitation-2: classifyTokensBatch не использует Tier 5 для токенов, у
// которых Tier 1-4 уже дал результат (даже generic). Прогон Tier 5 для ВСЕХ
// токенов — trade-off latency vs precision; текущая стратегия — баланс.
//
// ============================================================================

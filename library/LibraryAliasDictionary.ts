import { abbreviationAliases } from '../TextUtils';
// ============================================================================
//  LibraryAliasDictionary.ts
//
//  [STAGE 1.1 HOTFIX] Словарь медицинских переводов (RU → EN aliases) +
//  bilingual matching + auto-classification support.
//
//  Изменения Stage 1.1 (hotfix):
//    - Defensive init в loadTranslationsFile, expandBilingualTokens,
//      generateEnglishAliases — гарантирует наличие aliasMetadata/synonymForwardMap
//      даже если caller (LibraryRetriever.ts) инициализировал state старым форматом
//      без новых полей. Без этого fix'а падает TypeError: Cannot read properties
//      of undefined (reading 'set').
//
//  Изменения Stage 1 (оригинал):
//    - FALLBACK_MEDICAL_TRANSLATIONS → V2 format с `class` и `synonyms` полями
//    - Новые словари: SUBSUBJECT_TERMS, SUBSUBJECT_SYNONYMS, COMMON_GENERIC_WORDS
//    - Morphological patterns: NOSOLOGY_SUFFIXES, DRUG_SUFFIXES
//    - Shape patterns: ANATOMY_INDICATORS, ENTITY_PATTERNS, SPECIES_PATTERNS
//    - AliasState расширен: aliasMetadata + synonymForwardMap
//    - loadTranslationsFile поддерживает V2 + backward compat (старый массивный формат)
//    - createDefaultTranslationsFile создаёт V2 файл
//    - saveAliasToFile сохраняет с class полем
//    - Fix: ' парацетамол' (leading space) → 'парацетамол'
// ============================================================================

import { App, TFile } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import { DebugLogger } from '../DebugLogger';
// [FIX-5.B] isStop / isVerbWord were only used by findSubjectWordsForAliases
// (now commented out as dead code). Commented out to avoid unused-import warnings.
// Uncomment both this line and the function below if findSubjectWordsForAliases is needed again.
// [WAVE-3 / G4-phraseHead] isStop активирован: buildPhraseHeadIndex
// отсекает стоп-слова при детекции голов фразовых ключей (isVerbWord
// остаётся закомментированным — его потребитель по-прежнему мёртв).
import { isStop } from '../TextUtils';
// [WAVE-3 / G4-phraseHead] RU_ADJ_FINALS — решётка adj-финалов из чистого
// модуля волны 2 (concepts/QueryStructure, ноль его импортов — нет circular
// import). Детенция adj-слов внутри фразовых ключей (НЕ приём окончаний —
// запрет PR-3 слияния с ADJ_SUFFIXES Stage 1 не затрагивается).
import { RU_ADJ_FINALS } from '../concepts/QueryStructure';

// ============================================================================
//  Types
// ============================================================================

/**
 * [STAGE 1] Класс концепта — используется ConceptClassifier для weighted scoring.
 */
export type ConceptClass =
    | 'nosology'    // конкретная болезнь (мастоцитома, лимфома, миокардит)
    | 'drug'        // конкретный препарат (диминазин, преднизолон)
    | 'entity'      // named entity (Patnaik, Bostock, MCT, WHO)
    | 'anatomy'     // анатомическая локализация (аорта, миокард, печень)
    | 'procedure'   // процедура/метод (биопсия, некропсия, УЗИ)
    | 'subsubject'  // аспект/секция (дозировка, лечение, показания)
    | 'species'     // видовой фильтр (кошки, собаки, лошади)
    | 'laboratory'  // [LAB-CLASS] лабораторные показатели (ретикулоциты, АЛТ, АСТ, глюкоза)
    | 'generic';    // прочие термины (default, low weight)

/**
 * [STAGE 1] Веса классов для weighted coverage в LibraryScoring.
 */
export const CLASS_WEIGHTS: Record<ConceptClass, number> = {
    nosology: 3.0,
    drug: 3.0,
    entity: 3.0,
    anatomy: 2.0,
    procedure: 2.0,
    subsubject: 1.5,
    species: 1.0,
    laboratory: 3.0,  // [LAB-CLASS] Lab values are important search concepts (same weight as entity/drug)
    generic: 0.5,
};

/**
 * [STAGE 1] V2 format entry для medical-translations.json.
 */
/**
 * [DOMAIN v3] Centralized domain definition — stored in _domains section of JSON.
 * Individual terms reference domain by key (string or string[] for multi-domain).
 * domainTags/domainChapterPatterns are resolved from this registry, NOT stored per-term.
 */
export interface DomainDef {
    tags: string[];
    chapterPatterns: string[];
    // [DOM-Q2 FIX] parentTerms REMOVED — parents are now used ONLY for chapter
    // explosion (Level 2), NOT for domain detection. Domain detection uses
    // Tier 1 (c.domain), Tier 2 (SUBSUBJECT_DOMAIN_MAP), Tier 4 (SYMPTOM_DOMAIN_HINTS).
    description?: string;
}

export interface AliasEntry {
    aliases: string[];
    /** Broader terms used for discovery. These do not establish equivalence. */
    retrievalAliases?: string[];
    /** Optional explicit acronym list; [] disables uppercase inference for this entry. */
    abbreviations?: string[];
    class?: ConceptClass;
    synonyms?: string[];
    /** [DOMAIN v3] Domain key (string) or keys (string[] for multi-domain).
     * References _domains section in JSON. */
    domain?: string | string[];
    /** [DOMAIN v3] Optional parent terms for chapter explosion (Level 2).
     * [DOM-Q2 FIX] No longer falls back to _domains[domain].parentTerms —
     * parents are exclusively a term-level field. */
    parents?: string[];
}

/**
 * [WAVE-3 / G4-phraseHead] Виртуальная запись головы фразового ключа
 * (Task 19, принцип head-without-complement: «класс переносим — концепт
 * нет — токены не фабрикуем»). head — номинативная голова фразы; class —
 * консенсусный класс всех фраз с этой головой (guard G1 сборки); phrases —
 * канонические ключи-источники (телеметрия / miss-report волны 5).
 * aliases/synonyms/domain фразы на запись НЕ переносятся (guard G4).
 */
export interface PhraseHeadEntry {
    /** Номинативная голова фразового ключа (лексема НЕ занята — guard G2). */
    head: string;
    /** Консенсусный класс фраз с этой головой. */
    class: ConceptClass;
    /** Канонические ключи словаря, чья это голова. */
    phrases: string[];
}

/**
 * [STAGE 1] Extended AliasState — mutable state holder для alias dictionary.
 *
 * Расширено полями:
 *   - aliasMetadata: Map<term, { class, synonyms }> — классификация и синонимы
 *   - synonymForwardMap: Map<synonym, canonical> — быстрый lookup синонимов
 *
 * [STAGE 1.1 HOTFIX] Все поля optional в runtime — caller может инициализировать
 * state старым форматом (без новых полей). Все функции этого модуля делают
 * defensive init через ensureAliasStateFields().
 */
export interface AliasState {
    /** term → EN aliases (как было, shared с ConceptBuilder) */
    aliasCache: Map<string, string[]>;
    /** term → { class, synonyms, domain, parents } (для ConceptClassifier Tier 1).
     * [HOTFIX WARM-POISON / T1-решётка 2026-09-19] class — OPTIONAL: записи,
     * созданные LLM-путём (generateEnglishAliases), НЕ имеют класса
     * (source: 'llm'). Tier 1a читает meta?.class — undefined → пропуск,
     * классификация токена идёт штатно по Tier 2–6. Раньше LLM-путь писал
     * { class: 'generic' } → токен навсегда становился generic → концепт
     * отбрасывался Stage 3 Pass 2 во всех последующих запросах сессии
     * (тёплая деградация golden: comb-5/kind-1/edge-x/…). */
    aliasMetadata?: Map<string, {
        abbreviations?: string[];
        class?: ConceptClass;
        synonyms?: string[];
        retrievalAliases?: string[];
        /** [DOMAIN v3] Domain key(s) — string or string[] for multi-domain. */
        domain?: string | string[];
        /** [DOMAIN v3] Optional parent terms override. */
        parents?: string[];
        /** [HOTFIX WARM-POISON] Маркер LLM-сгенерированной записи (не словарная истина). */
        source?: 'llm';
    }>;
    /** [DOMAIN v3] domain key → DomainDef (tags, chapterPatterns).
     * [DOM-Q2 FIX] parentTerms removed — parents are term-level only.
     * Populated from _domains section of medical-translations.json. */
    domainRegistry?: Map<string, DomainDef>;
    /** synonym (lowercased) → canonical term (NEW — для Tier 1 synonym reverse-lookup) */
    synonymForwardMap?: Map<string, string>;
    /** lazy load guard */
    aliasCacheLoaded: boolean;
    /** EN → RU[] reverse map (lazily built by expandBilingualTokens) */
    bilingualReverseMap: Map<string, string[]> | null;
    /**
     * [Phase 9 / v24] Generation counter — bumped by invalidateAliasCache
     * BEFORE clearing maps. In-flight loadTranslationsFile builds capture
     * the gen at start and check before committing aliasCacheLoaded = true,
     * so they abort instead of writing stale data into half-cleared maps.
     */
    _aliasCacheGen?: number;
    /**
     * [SPRINT-4.2] Prefix index for O(1) stem-lookup.
     * Maps `word.slice(0, -2)` (stem, ≥4 chars, Russian words ≥6 chars) →
     * Set of canonical keys in aliasMetadata that start with that stem.
     * Built in loadTranslationsFile after aliasMetadata is populated.
     * Invalidated + rebuilt in invalidateAliasCache.
     *
     * Replaces O(N) scans in:
     *   - ConceptClassifier Tier 1c (classifyByDictionary)
     *   - ConceptClassifier Tier 4d (classifyBySubsubjectDict)
     *   - LibraryAliasDictionary expandBilingualTokens
     *   - ConceptBuilder extractMultiWordPhrases (partial)
     */
    stemPrefixIndex?: Map<string, Set<string>>;
    /**
     * [WAVE-1 / FS2 — вариант B] Stem-индекс ОДНОСЛОВНЫХ RU-синонимов (≥6):
     * стем (slice −1/−2/−3, ≥4) → Set словарных форм синонимов. Зеркало
     * stemPrefixIndex для паса 1b.5 в classifyByDictionary (ConceptClassifier).
     * Строится в loadTranslationsFile рядом со stemPrefixIndex; очищается в
     * invalidateAliasCache (LibraryRetriever). Опционально: старые состояния
     * без поля деградируют до прежнего поведения (1b.5 просто не срабатывает).
     */
    synonymStemIndex?: Map<string, Set<string>>;
    /**
     * [WAVE-3 / G4-phraseHead] Индекс голов фразовых ключей: стем головы
     * (slice −1/−2/−3 при стеме ≥4) → PhraseHeadEntry[]. Строится в
     * loadTranslationsFile рядом со stemPrefixIndex/synonymStemIndex;
     * очищается в invalidateAliasCache (LibraryRetriever). Опционально:
     * старые состояния без поля деградируют к байт-в-байт волне 2
     * (пас 1d в ConceptClassifier просто не срабатывает).
     */
    phraseHeadIndex?: Map<string, PhraseHeadEntry[]>;
}

/**
 * [STAGE 1.1 HOTFIX] Defensive init — гарантирует наличие всех полей AliasState.
 *
 * LibraryRetriever.ts (не обновлён в Stage 1) инициализирует state старым форматом:
 *   { aliasCache: new Map(), aliasCacheLoaded: false, bilingualReverseMap: null }
 *
 * Без новых полей aliasMetadata/synonymForwardMap — TypeError при первом обращении.
 * Эта функция мутирует state in-place, добавляя недостающие поля.
 *
 * Безопасна для повторного вызова — не перезаписывает существующие поля.
 */
/**
 * [SPRINT-3] Ensure all AliasState fields are initialized.
 * Exported so ConceptClassifier (and other consumers) can use the same
 * implementation instead of maintaining a duplicate copy.
 */
export function ensureAliasStateFields(state: AliasState): void {
    if (!state.aliasCache) state.aliasCache = new Map();
    if (!state.aliasMetadata) state.aliasMetadata = new Map();
    if (!state.synonymForwardMap) state.synonymForwardMap = new Map();
    if (!state.domainRegistry) state.domainRegistry = new Map();
    if (typeof state.aliasCacheLoaded !== 'boolean') state.aliasCacheLoaded = false;
    if (state.bilingualReverseMap === undefined) state.bilingualReverseMap = null;
    if (!state.stemPrefixIndex) state.stemPrefixIndex = new Map();
    if (!state.synonymStemIndex) state.synonymStemIndex = new Map();
    // [WAVE-3 / G4-phraseHead] Индекс голов фраз — тот же lifecycle.
    if (!state.phraseHeadIndex) state.phraseHeadIndex = new Map();
    // [DOMAIN-BOOST / LOOP-FIX] Initialize _aliasCacheGen if undefined.
    // Without this, the gen-mismatch check in loadTranslationsFile would ALWAYS abort:
    //   const myGen = state._aliasCacheGen ?? 0;  // myGen = 0 (undefined ?? 0)
    //   ... IIFE runs ...
    //   if (myGen !== state._aliasCacheGen) return;  // 0 !== undefined → true → ABORT!
    // This meant aliasCacheLoaded was never set to true → all callers kept re-triggering
    // loadTranslationsFile → infinite loop.
    if (state._aliasCacheGen === undefined) state._aliasCacheGen = 0;
}

/**
 * Создать пустой AliasState с правильной структурой.
 * Используется в LibraryRetriever constructor (когда будет обновлён в Stage 2).
 */
export function createEmptyAliasState(): AliasState {
    return {
        aliasCache: new Map(),
        aliasMetadata: new Map(),
        synonymForwardMap: new Map(),
        domainRegistry: new Map(),
        aliasCacheLoaded: false,
        bilingualReverseMap: null,
        synonymStemIndex: new Map(),
        // [WAVE-3 / G4-phraseHead] Индекс голов фраз (пустой — до загрузки).
        phraseHeadIndex: new Map(),
        // [DOMAIN-BOOST / LOOP-FIX] Initialize gen to 0 — see ensureAliasStateFields for why.
        _aliasCacheGen: 0,
    };
}

// ============================================================================
//  FALLBACK_MEDICAL_TRANSLATIONS — V2 format
// ============================================================================

/**
 * [STAGE 1] V2 Fallback словарь медицинских переводов (RU → EN).
 *
 * V2 format: каждая запись имеет:
 *   - aliases: string[] — EN эквиваленты
 *   - class: ConceptClass — для weighted scoring (Tier 1 classifier)
 *   - synonyms?: string[] — RU синонимы того же концепта (для cross-synonym matching)
 *
 * Fix из аудита:
 *   - ' парацетамол' (leading space) → 'парацетамол'
 */
export const FALLBACK_MEDICAL_TRANSLATIONS_V2: Record<string, AliasEntry> = {
    // ═══ Нозологии ═══
    'мастоцитома': {
        aliases: ['mast cell tumor', 'mastocytoma', 'MCT'],
        class: 'nosology',
        synonyms: ['тучноклеточная опухоль'],
    },
    'гемангиосаркома': {
        aliases: ['hemangiosarcoma', 'haemangiosarcoma'],
        class: 'nosology',
    },
    'лимфома': {
        aliases: ['lymphoma', 'lymphosarcoma'],
        class: 'nosology',
    },
    'меланома': { aliases: ['melanoma'], class: 'nosology' },
    'остеосаркома': { aliases: ['osteosarcoma'], class: 'nosology' },
    'саркома': { aliases: ['sarcoma'], class: 'nosology' },
    'карцинома': { aliases: ['carcinoma'], class: 'nosology' },
    'аденокарцинома молочных желез': {
        aliases: ['mammary adenocarcinoma', 'mammary gland adenocarcinoma', 'mammary carcinoma'],
        class: 'nosology',
        synonyms: ['карцинома молочной железы', 'рак молочной железы'],
        retrievalAliases: [
            'mammary tumor', 'mammary tumors', 'mammary gland tumor', 'mammary gland tumors',
            'mammary neoplasm', 'mammary neoplasms', 'breast tumor', 'breast cancer',
            'опухоль молочной железы', 'опухоли молочной железы', 'образования молочной железы',
            'новообразования молочной железы', 'маммарные опухоли', 'злокачественное образование молочной железы',
        ],
        parents: ['опухоль', 'молочная железа'],
    },
    'аденома гепатоидной железы': {
        aliases: ['hepatoid gland adenoma', 'perianal adenoma', 'perianal gland adenoma', 'circumanal adenoma'],
        class: 'nosology',
        synonyms: ['перианальная аденома гепатоидной железы'],
        domain: ['oncology', 'dermatology'],
        parents: ['опухоль', 'гепатоидная железа', 'аденома'],
    },
    'карцинома гепатоидной железы': {
        aliases: ['hepatoid gland carcinoma', 'perianal gland carcinoma', 'circumanal gland carcinoma'],
        class: 'nosology',
        synonyms: ['карцинома параанальной железы', 'гепатоидная карцинома'],
        retrievalAliases: ['опухоль гепатоидной железы'],
        domain: ['oncology', 'dermatology'],
        parents: ['опухоль', 'карцинома', 'гепатоидная железа'],
    },
    'гепатоидная железа': {
        aliases: ['hepatoid gland', 'perianal gland', 'circumanal gland'],
        class: 'anatomy',
        synonyms: ['перианальная железа', 'циркуманальная железа'],
        domain: 'dermatology',
        parents: ['кожа'],
    },
    'опухоль': {
        aliases: ['tumor', 'tumour', 'neoplasm', 'neoplasia'],
        class: 'nosology',
        synonyms: ['новообразование', 'неоплазия'],
    },
    'метастаз': {
        aliases: ['metastasis', 'metastases', 'metastatic'],
        class: 'nosology',
        synonyms: ['метастазирование', 'метастатический'],
    },
    'лейкоз': {
        aliases: ['leukemia', 'leukaemia'],
        class: 'nosology',
    },
    'миокардит': { aliases: ['myocarditis'], class: 'nosology' },
    'кардиомегалия': { aliases: ['cardiomegaly'], class: 'nosology' },
    'кардиомиопатия': {
        aliases: ['cardiomyopathy'],
        class: 'nosology',
        synonyms: ['гипертрофическая кардиомиопатия'],
    },
    'ихтиоз': { aliases: ['ichthyosis'], class: 'nosology' },
    'паракератоз': {
        aliases: ['parakeratosis'],
        class: 'nosology',
        synonyms: ['врожденный фолликулярный паракератоз'],
    },
    'пиометра': { aliases: ['pyometra'], class: 'nosology' },
    'перитонит': { aliases: ['peritonitis'], class: 'nosology' },
    'энтерит': { aliases: ['enteritis'], class: 'nosology' },
    'гепатит': { aliases: ['hepatitis'], class: 'nosology' },
    'нефрит': { aliases: ['nephritis'], class: 'nosology' },
    'дерматит': { aliases: ['dermatitis'], class: 'nosology' },
    'некроз': { aliases: ['necrosis', 'necrotic'], class: 'nosology' },
    'фиброз': { aliases: ['fibrosis', 'fibrotic'], class: 'nosology' },
    'минерализация': {
        aliases: ['mineralization'],
        class: 'nosology',
        synonyms: ['кальцификация'],
    },
    'гиперкальциемия': {
        aliases: ['hypercalcemia', 'hypercalcaemia'],
        class: 'nosology',
    },
    'сепсис': { aliases: ['sepsis', 'septic'], class: 'nosology' },
    'тромбоэмбол': {
        aliases: ['thromboembolism', 'thromboembolus'],
        class: 'nosology',
        synonyms: ['тромбоэмболия'],
    },
    'полимиозит': { aliases: ['polymyositis'], class: 'nosology' },
    'дистрофия': {
        aliases: ['dystrophy', 'dystrophic'],
        class: 'nosology',
        synonyms: ['мышечная дистрофия'],
    },
    'хемодектома': {
        aliases: ['chemodectoma', 'aortic body tumor'],
        class: 'nosology',
        synonyms: ['опухоль аортального тельца'],
    },

    // ═══ Препараты ═══
    'мелоксикам': {
        aliases: ['meloxicam', 'metacam', 'loxicom', 'inflacam', 'meloxidyl'],
        class: 'drug',
    },
    'преднизолон': {
        aliases: ['prednisolone', 'prednisolone acetate', 'delta-cortef', 'prednistab'],
        class: 'drug',
        synonyms: ['преднизон'],
    },
    'преднизон': { aliases: ['prednisone'], class: 'drug' },
    'дексаметазон': {
        aliases: ['dexamethasone', 'dexium', 'azium'],
        class: 'drug',
    },
    'празозин': { aliases: ['prazosin', 'minipress'], class: 'drug' },
    'празиквантел': { aliases: ['praziquantel', 'droncit'], class: 'drug' },
    'фенбендазол': { aliases: ['fenbendazole', 'panacur'], class: 'drug' },
    'метронидазол': { aliases: ['metronidazole', 'flagyl'], class: 'drug' },
    'энрофлоксацин': { aliases: ['enrofloxacin', 'baytril'], class: 'drug' },
    'амоксициллин': {
        aliases: ['amoxicillin', 'amoxil', 'clavamox'],
        class: 'drug',
        synonyms: ['амоксиклав'],
    },
    'амоксиклав': {
        aliases: ['amoxicillin', 'clavulanate', 'clavamox', 'synulox'],
        class: 'drug',
    },
    'цефалексин': { aliases: ['cephalexin', 'keflex', 'rilexine'], class: 'drug' },
    'цефазолин': { aliases: ['cefazolin', 'kefzol'], class: 'drug' },
    'доксициклин': { aliases: ['doxycycline', 'vibramycin'], class: 'drug' },
    'кетопрофен': { aliases: ['ketoprofen', 'ketofen'], class: 'drug' },
    'карпрофен': { aliases: ['carprofen', 'rimadyl', 'norocarp'], class: 'drug' },
    'габапентин': { aliases: ['gabapentin', 'neurontin'], class: 'drug' },
    'трамадол': { aliases: ['tramadol', 'ultram'], class: 'drug' },
    'бупренорфин': { aliases: ['buprenorphine', 'buprenex', 'simbadol'], class: 'drug' },
    'мидазолам': { aliases: ['midazolam', 'versed'], class: 'drug' },
    'диазепам': { aliases: ['diazepam', 'valium'], class: 'drug' },
    'пропофол': { aliases: ['propofol', 'diprivan'], class: 'drug' },
    'кетамин': { aliases: ['ketamine', 'ketalar'], class: 'drug' },
    'фентанил': { aliases: ['fentanyl', 'sublimaze'], class: 'drug' },
    'морфин': { aliases: ['morphine'], class: 'drug' },
    'лидокаин': { aliases: ['lidocaine', 'xylocaine'], class: 'drug' },
    'атропин': { aliases: ['atropine'], class: 'drug' },
    'мелатонин': { aliases: ['melatonin', 'circadin'], class: 'drug' },
    'мелфалан': { aliases: ['melphalan', 'alkeran'], class: 'drug' },
    'циклофосфамид': { aliases: ['cyclophosphamide', 'cytoxan'], class: 'drug' },
    'винкристин': { aliases: ['vincristine', 'oncovin'], class: 'drug' },
    'винбластин': { aliases: ['vinblastine', 'velban'], class: 'drug' },
    'доксорубицин': { aliases: ['doxorubicin', 'adriamycin'], class: 'drug' },
    'аспирин': {
        aliases: ['aspirin', 'acetylsalicylic acid'],
        class: 'drug',
        // [BUG-G2-7 FIX] Убраны неправильные synonyms — аспирин и парацетамол
        // это РАЗНЫЕ препараты с разными механизмами действия.
    },
    'парацетамол': {
        aliases: ['acetaminophen', 'paracetamol', 'tylenol'],
        class: 'drug',
        synonyms: ['ацетаминофен'],
    },
    'ацетаминофен': {
        aliases: ['acetaminophen', 'paracetamol', 'tylenol'],
        class: 'drug',
        synonyms: ['парацетамол'],
    },
    'ибупрофен': { aliases: ['ibuprofen', 'advil', 'motrin'], class: 'drug' },
    'омепразол': { aliases: ['omeprazole', 'prilosec', 'gastroguard'], class: 'drug' },
    'фамотидин': { aliases: ['famotidine', 'pepcid'], class: 'drug' },
    'пантопразол': { aliases: ['pantoprazole', 'protonix'], class: 'drug' },
    'сукральфат': { aliases: ['sucralfate', 'carafate'], class: 'drug' },
    'метоклопрамид': { aliases: ['metoclopramide', 'reglan'], class: 'drug' },
    'ондансетрон': { aliases: ['ondansetron', 'zofran'], class: 'drug' },
    'маропитант': { aliases: ['maropitant', 'cerenia'], class: 'drug' },
    'апоморфин': { aliases: ['apomorphine'], class: 'drug' },
    'активированный уголь': { aliases: ['activated charcoal'], class: 'drug' },
    'ацетазоламид': { aliases: ['acetazolamide', 'diamox'], class: 'drug' },
    'меглумин': { aliases: ['meglumine', 'antimoniate'], class: 'drug' },
    'милтефозин': { aliases: ['miltefosine', 'impavido'], class: 'drug' },
    'аллопуринол': { aliases: ['allopurinol', 'zyloprim'], class: 'drug' },
    'динопрост': {
        aliases: ['dinoprost', 'dinoprost tromethamine', 'lutalyse', 'prostaglandin f2 alpha'],
        class: 'drug',
    },
    'диминазин': {
        aliases: ['diminazene', 'diminazene aceturate', 'diminazene diaceturate'],
        class: 'drug',
        synonyms: ['диминазин ацетурат', 'диминазин диацетурат'],
    },

    // ═══ Анатомия ═══
    'аорта': {
        aliases: ['aorta', 'aortic'],
        class: 'anatomy',
        synonyms: ['аортального', 'аорты', 'аортальный'],
    },
    'миокард': {
        aliases: ['myocardium', 'myocardial'],
        class: 'anatomy',
        synonyms: ['миокарда', 'миокардный'],
    },
    'селезенка': { aliases: ['spleen', 'splenic'], class: 'anatomy' },
    'печень': { aliases: ['liver', 'hepatic'], class: 'anatomy' },
    'почки': {
        aliases: ['kidney', 'renal'],
        class: 'anatomy',
        synonyms: ['почка', 'почечный'],
    },
    'кожа': { aliases: ['skin', 'cutaneous', 'dermal'], class: 'anatomy' },
    'лимфоузел': {
        aliases: ['lymph node', 'lymphatic'],
        class: 'anatomy',
        synonyms: ['лимфатический узел'],
    },
    'желчная': {
        aliases: ['bile', 'biliary'],
        class: 'anatomy',
        synonyms: ['желчь'],
    },
    'желудочек': {
        aliases: ['ventricle', 'ventricular'],
        class: 'anatomy',
        synonyms: ['левый желудочек', 'правый желудочек'],
    },
    'предсердие': {
        aliases: ['atrium', 'atrial'],
        class: 'anatomy',
        synonyms: ['левое предсердие', 'правое предсердие'],
    },
    'эпикард': { aliases: ['epicardium', 'epicardial'], class: 'anatomy' },
    'перикард': { aliases: ['pericardium', 'pericardial'], class: 'anatomy' },
    'эндокард': { aliases: ['endocardium', 'endocardial'], class: 'anatomy' },
    // [W4 / OVERHAUL v3] Анатомия молочной железы + волосяного фолликула:
    // ранний доступ (до загрузки medical-translations.json) и фолбэк-полнота
    // (в пользовательском словаре записи есть — здесь дублируются для
    // консистентности канон↔фолбэк).
    'молочная железа': {
        aliases: ['mammary gland', 'breast', 'mammary'],
        class: 'anatomy',
        synonyms: ['молочные железы', 'маммарная железа'],
    },
    'волосяной фолликул': {
        aliases: ['hair follicle', 'follicle'],
        class: 'anatomy',
        synonyms: ['фолликул', 'волосяные фолликулы'],
    },

    // ═══ Процедуры ═══
    'биопсия': { aliases: ['biopsy'], class: 'procedure' },
    'некропсия': {
        aliases: ['necropsy', 'post-mortem'],
        class: 'procedure',
        synonyms: ['вскрытие'],
    },
    'цитология': { aliases: ['cytology', 'cytological'], class: 'procedure' },
    'гистология': {
        aliases: ['histology', 'histological'],
        class: 'procedure',
        synonyms: ['гистопатология'],
    },
    'гистопатология': {
        aliases: ['histopathology', 'histopathological'],
        class: 'procedure',
    },
    'УЗИ': {
        aliases: ['ultrasound', 'ultrasonography', 'sonography'],
        class: 'procedure',
    },
    'рентген': {
        aliases: ['radiography', 'radiograph', 'x-ray'],
        class: 'procedure',
    },
    'ИГХ': {
        aliases: ['ihc', 'immunohistochemistry', 'immunohistochemical'],
        class: 'procedure',
    },
    'ПЦР': {
        aliases: ['pcr', 'polymerase chain reaction'],
        class: 'procedure',
    },
    'эндоскопия': { aliases: ['endoscopy', 'endoscopic'], class: 'procedure' },
    'хирургия': {
        aliases: ['surgery', 'surgical'],
        class: 'procedure',
        synonyms: ['операция'],
    },

    // ═══ Сабсубъекты (Subsubjects) ═══
    // [STAGE-7C FIX] Minimal subset subsubject-entries в FALLBACK_V2 — на случай,
    // когда medical-translations.json ещё не загружен (early init / legacy state
    // без aliasMetadata). Без этой записи "побочные эффекты" в запросе
    // классифицируется бы как nosology (Tier 6 default для длинной фразы), что
    // загрязняло бы mainConcept. С этой записью — Tier 1 (dict) возвращает
    // subsubject (weight 1.5, isMain=false). Полный набор subsubject-entries
    // живёт в medical-translations.json (Subsubjects section) — эта запись
    // intentionally minimal (только critical terms, отсутствующие в hardcoded
    // SUBSUBJECT_TERMS как multi-word phrases).
    'побочные эффекты': {
        aliases: ['adverse effects', 'side effects', 'adverse reactions'],
        class: 'subsubject',
        synonyms: ['побочные'],
    },
    // [W4 / OVERHAUL v3 — РОДИТЕЛЬ КАТАГЕНА] «морфология» (generic-облако,
    // 88 глав патморфологии в раунде родителей) заменён на специфичный
    // «волосяной фолликул»: раунд родителей теперь находит главы
    // волосяного фолликула, а гейт специфичности W3 страхует остальные
    // generic-случаи. Дублируется патчем пользовательского словаря.
    'катаген': {
        aliases: ['catagen'],
        class: 'subsubject',
        parents: ['волосяной фолликул'],
    },
};

// ============================================================================
//  QUERY_BILINGUAL_ALIASES — legacy (kept for expandBilingualTokens)
// ============================================================================

/**
 * [LEGACY] Таблица двуязычных aliases — используется expandBilingualTokens
 * (RU→EN расширение токенов запроса; вызовы :1455/:1487/:1523 внутри словаря).
 * [Э1.1 / D-5] исторический потребитель gatherWithinCursor (плоский
 * token-matching) удалён — таблица жива независимо от него.
 *
 * Сохранена для backward compat. Все keys также присутствуют в
 * SUBSUBJECT_TERMS или FALLBACK_MEDICAL_TRANSLATIONS_V2.
 */
export const QUERY_BILINGUAL_ALIASES: Record<string, string[]> = {
    // Фармакология — дозировки и применение
    'дозировка': ['dosage', 'dose', 'dosing'],
    'доза': ['dose', 'dosage', 'dosing'],
    'дозирование': ['dosing', 'dosage', 'dose'],
    'применение': ['administration', 'use', 'usage', 'application'],
    'показания': ['indications', 'indication', 'uses'],
    'противопоказания': ['contraindications', 'contraindication'],
    'побочные': ['adverse', 'side', 'effects', 'reactions'],
    'эффекты': ['effects'],
    'реакции': ['reactions', 'reaction'],
    // Фармакокинетика
    'фармакология': ['pharmacology', 'pharmacokinetics', 'mechanism'],
    'фармакокинетика': ['pharmacokinetics', 'pharmacology'],
    'механизм': ['mechanism', 'action', 'moa'],
    'действие': ['action', 'effect', 'mechanism'],
    // Хранение и формы
    'хранение': ['storage', 'stability', 'store'],
    'стабильность': ['stability', 'storage', 'stable'],
    'формы': ['forms', 'formulations', 'formulation', 'form'],
    'формывыпуска': ['forms', 'formulations'],
    'выпуск': ['formulations', 'forms', 'preparation'],
    'препарат': ['drug', 'medication', 'medicine', 'preparation'],
    // Клиническое применение
    'лечение': ['treatment', 'therapy', 'therapeutic', 'терапия'],
    'терапия': ['therapy', 'treatment', 'therapeutic', 'лечение'],
    'диагностика': ['diagnosis', 'diagnostic', 'диагноз'],
    'диагноз': ['diagnosis', 'diagnostic', 'диагностика'],
    'прогноз': ['prognosis', 'prognostic'],
    'мониторинг': ['monitoring', 'monitor', 'patient'],
    // Животные
    'собаки': ['dogs', 'dog', 'canine'],
    'собака': ['dog', 'dogs', 'canine'],
    'кошки': ['cats', 'cat', 'feline'],
    'кошка': ['cat', 'cats', 'feline'],
    'лошади': ['horses', 'horse', 'equine'],
    'лошадь': ['horse', 'horses', 'equine'],
    'крупные': ['large', 'animal', 'animals'],
    'мелкие': ['small', 'animal', 'animals'],
    // Взаимодействия
    'взаимодействие': ['interactions', 'interaction', 'drug'],
    'взаимодействия': ['interactions', 'interaction'],
    // Предосторожности
    'предосторожности': ['precautions', 'precaution', 'warning'],
    'осторожность': ['caution', 'precaution', 'warning'],
    'меры': ['measures', 'precautions', 'precaution'],
    // Вывод/выведение
    'вывод': ['withdrawal', 'clearance', 'elimination'],
    'выведение': ['elimination', 'clearance', 'withdrawal'],
    'выведения': ['withdrawal', 'elimination', 'clearance'],
    // Article structure
    'введение': ['introduction'],
    'классификация': ['classification'],
    'этиология': ['etiology', 'etiological'],
    'патогенез': ['pathogenesis'],
    'патофизиология': ['pathophysiology'],
    'клинические признаки': ['clinical signs', 'clinical features', 'symptoms'],
    'дифференциальный диагноз': ['differential diagnosis', 'differential'],
    'осложнения': ['complications'],
    'профилактика': ['prevention', 'preventive'],
    'обсуждение': ['discussion'],
    'заключение': ['conclusion'],
    'распространённость': ['prevalence', 'epidemiology'],
    'сигнальмент': ['signalment'],
    'анамнез': ['history', 'anamnesis'],
    'морфология': ['morphology', 'morphological'],
    // Diagnostic methods
    'УЗИ': ['ultrasound', 'ultrasonography', 'sonography'],
    'рентген': ['radiography', 'radiograph', 'x-ray'],
    'биопсия': ['biopsy'],
    'цитология': ['cytology', 'cytological'],
    'посев': ['culture', 'bacterial culture'],
    'гистология': ['histology', 'histological'],
    'ИГХ': ['ihc', 'immunohistochemistry', 'immunohistochemical'],
    'ПЦР': ['pcr', 'polymerase chain reaction'],
    'биохимия': ['biochemistry', 'biochemical'],
    'гематология': ['hematology', 'haematology'],
    'некропсия': ['necropsy', 'post-mortem'],
    'вскрытие': ['autopsy', 'necropsy'],
    'эндоскопия': ['endoscopy', 'endoscopic'],
    // Treatment modalities
    'антибиотики': ['antibiotics', 'antimicrobial'],
    'хирургия': ['surgery', 'surgical'],
    'кортикостероиды': ['corticosteroids', 'steroids'],
    'иммуносупрессия': ['immunosuppression', 'immunosuppressive'],
    'инфузионная терапия': ['fluid therapy', 'intravenous fluids'],
    'диета': ['diet', 'nutritional', 'dietary'],
    'нутритивная поддержка': ['nutritional support'],
    'эвтаназия': ['euthanasia'],
};

// ============================================================================
//  STRUCTURAL_TERMS — legacy (kept for chapter map keyword extraction)
// ============================================================================

export const STRUCTURAL_TERMS: Set<string> = new Set([
    // Article structure
    'введение', 'классификация', 'этиология', 'патогенез', 'патофизиология',
    'клинические признаки', 'диагностика', 'дифференциальный диагноз',
    'лечение', 'терапия', 'прогноз', 'осложнения', 'профилактика',
    'обсуждение', 'заключение', 'распространённость', 'сигнальмент',
    'анамнез', 'морфология',
    // Diagnostic methods
    'УЗИ', 'рентген', 'биопсия', 'цитология', 'посев', 'гистология',
    'гистопатология', 'ИГХ', 'ПЦР', 'биохимия', 'гематология',
    'некропсия', 'вскрытие', 'эндоскопия',
    // Treatment modalities
    'антибиотики', 'хирургия', 'кортикостероиды', 'иммуносупрессия',
    'инфузионная терапия', 'диета', 'нутритивная поддержка', 'эвтаназия',
    // Drug-formulary sections
    'показания', 'противопоказания', 'побочные эффекты', 'дозировка',
    'фармакология', 'фармакокинетика', 'мониторинг', 'хранение',
    'формы', 'препарат',
]);

// ============================================================================
//  [STAGE 1] SUBSUBJECT_TERMS — конечное множество ~140 терминов
// ============================================================================

export const SUBSUBJECT_TERMS: Set<string> = new Set([
    // ═══ Article structure ═══
    'введение', 'introduction',
    'методы', 'методология', 'methods', 'methodology',
    'материалы', 'materials',
    'результаты', 'results',
    'обсуждение', 'discussion',
    'заключение', 'выводы', 'conclusion', 'conclusions',
    'резюме', 'abstract',
    'ключевые слова', 'keywords',
    'литература', 'ссылки', 'references', 'bibliography',

    // ═══ Clinical aspects ═══
    'этиология', 'etiology', 'etiological',
    'патогенез', 'pathogenesis',
    'патофизиология', 'pathophysiology',
    'клинические признаки', 'clinical signs', 'clinical features', 'symptoms',
    'сигнальмент', 'signalment',
    'анамнез', 'history', 'anamnesis',
    'морфология', 'morphology', 'morphological',
    'распространённость', 'распространенность', 'prevalence', 'epidemiology',

    // ═══ Diagnostic ═══
    'диагностика', 'диагноз', 'diagnosis', 'diagnostic',
    'дифференциальный диагноз', 'differential diagnosis', 'differential',
    'дифференциация', 'differentiation',
    'УЗИ', 'узи', 'ultrasound', 'ultrasonography', 'sonography',
    'рентген', 'рентгенография', 'radiography', 'radiograph', 'x-ray',
    'КТ', 'МРТ', 'ct', 'mri', 'tomography',
    'биопсия', 'biopsy',
    'цитология', 'cytology', 'cytological',
    'посев', 'culture', 'bacterial culture',
    'гистология', 'histology', 'histological',
    'гистопатология', 'histopathology', 'histopathological',
    'ИГХ', 'игх', 'ihc', 'immunohistochemistry', 'immunohistochemical',
    'ПЦР', 'пцр', 'pcr', 'polymerase chain reaction',
    'биохимия', 'biochemistry', 'biochemical',
    'гематология', 'hematology', 'haematology',
    'некропсия', 'necropsy', 'post-mortem',
    'вскрытие', 'autopsy',
    'эндоскопия', 'endoscopy', 'endoscopic',

    // ═══ Treatment modalities ═══
    'лечение', 'терапия', 'treatment', 'therapy', 'therapeutic',
    'хирургия', 'операция', 'surgery', 'surgical', 'operation',
    'антибиотики', 'antibiotics', 'antimicrobial',
    'кортикостероиды', 'глюкокортикоиды', 'corticosteroids', 'steroids',
    'иммуносупрессия', 'immunosuppression', 'immunosuppressive',
    'инфузионная терапия', 'fluid therapy', 'intravenous fluids',
    'диета', 'diet', 'nutritional', 'dietary',
    'нутритивная поддержка', 'nutritional support',
    'химиотерапия', 'chemotherapy',
    'лучевая терапия', 'radiation therapy', 'radiotherapy',
    'иммунотерапия', 'immunotherapy',
    'эвтаназия', 'euthanasia',
    'профилактика', 'prevention', 'preventive',
    'вакцинация', 'vaccination', 'vaccine',

    // ═══ Drug monograph sections ═══
    'показания', 'indications', 'indication', 'uses',
    'противопоказания', 'contraindications', 'contraindication',
    'побочные', 'побочные эффекты', 'побочные реакции',
    'adverse', 'side effects', 'side', 'effects', 'reactions',
    'дозировка', 'доза', 'дозирование', 'dosage', 'dose', 'dosing',
    'фармакология', 'pharmacology',
    'фармакокинетика', 'pharmacokinetics',
    'механизм', 'действие', 'mechanism', 'action', 'moa',
    'мониторинг', 'monitoring', 'monitor',
    // [FIX P2 / -ние 2026-09-25] «наблюдение» — кластер мониторинга; раньше
    // гибло в Tier 2d («ие» = прилагательное мн.ч.) до достижения этого
    // тира. 3d-стем покрывает «наблюдения/наблюдении/наблюдением».
    'наблюдение',
    'хранение', 'storage', 'stability', 'store',
    'стабильность', 'stable',
    'формы', 'формы выпуска', 'forms', 'formulations', 'formulation', 'form',
    'применение', 'administration', 'use', 'usage', 'application',
    'взаимодействие', 'взаимодействия', 'interactions', 'interaction',
    'предосторожности', 'осторожность', 'precautions', 'precaution', 'warning',
    'меры', 'measures',
    'вывод', 'выведение', 'выведения', 'withdrawal', 'clearance', 'elimination',
    'передозировка', 'overdose',
    'особые указания', 'special instructions',
    'беременность', 'pregnancy',
    'лактация', 'lactation',

    // ═══ Outcomes ═══
    'прогноз', 'prognosis', 'prognostic',
    'исход', 'outcome',
    // [FIX P2 / -ние 2026-09-25] «течение» — кластер исходов («течение и
    // исход», «осложнённое течение»): та же причина (Tier 2d «ие»).
    // 3d-стем покрывает «течения/течении/течением».
    'течение',
    'выживаемость', 'survival',
    'осложнения', 'complications',
    'метастазирование', 'metastasis', 'metastases',
    'рецидив', 'recurrence', 'relapse',
    'ремиссия', 'remission',

    // ═══ Classification/Grading ═══
    'классификация', 'classification',
    'градирование', 'градация', 'грейдинг', 'grading', 'grade',
    'стадия', 'стадирование', 'stage', 'staging',
    'тип', 'типирование', 'type', 'typing',

    // ═══ General research aspects ═══
    'анализ', 'analysis',
    'сравнение', 'comparison', 'comparative',
    'описание', 'description',
    'оценка', 'assessment', 'evaluation',
    'критерии', 'criteria',
    'параметры', 'parameters',
    'характеристика', 'characteristics',
]);

// ============================================================================
//  [STAGE 1] SUBSUBJECT_SYNONYMS — map: synonym → canonical
// ============================================================================

export const SUBSUBJECT_SYNONYMS: Map<string, string> = new Map([
    // Classification/grading cluster
    ['градирование', 'классификация'],
    ['градация', 'классификация'],
    ['грейдинг', 'классификация'],
    ['grading', 'classification'],
    ['grade', 'classification'],
    ['стадирование', 'стадия'],
    ['staging', 'stage'],
    // Treatment cluster
    ['терапия', 'лечение'],
    ['therapy', 'treatment'],
    ['therapeutic', 'treatment'],
    // Diagnosis cluster
    ['диагноз', 'диагностика'],
    ['дифференциальный диагноз', 'диагностика'],
    ['differential', 'diagnosis'],
    // Drug dosage cluster
    ['доза', 'дозировка'],
    ['дозирование', 'дозировка'],
    ['dose', 'dosage'],
    ['dosing', 'dosage'],
    // Adverse effects cluster
    ['побочные эффекты', 'побочные'],
    ['побочные реакции', 'побочные'],
    ['side effects', 'adverse'],
    ['side', 'adverse'],
    // Drug forms
    ['формы выпуска', 'формы'],
    ['formulations', 'forms'],
    // Surgery
    ['операция', 'хирургия'],
    ['operation', 'surgery'],
    // Necropsy
    ['вскрытие', 'некропсия'],
    ['autopsy', 'necropsy'],
]);

/**
 * [DOMAIN v3 / SPRINT-2] Fallback mapping: subsubject canonical term → domain key(s).
 *
 * Used by LibraryRetriever.detectDomainsFromConcepts() when a subsubject concept
 * has NO `domain` field set (e.g., intent-detected implicit subsubject from
 * IntentResolver, or a term not yet migrated in JSON V10).
 *
 * This is a safety net — primary source of truth is the `domain` field on each
 * entry in medical-translations.json (V10+). The map covers the most common
 * subsubjects that users query with ("лечение кошек", "дозировка амоксициллина",
 * "диагностика", "хирургия", etc.).
 *
 * Multi-domain is supported via string[] (e.g., "антибиотики" → both therapy
 * and pharmacology, since it's a treatment class but also drug-related).
 */
export const SUBSUBJECT_DOMAIN_MAP: Map<string, string | string[]> = new Map([
    // Therapy cluster
    ['лечение', 'therapy'],
    ['терапия', 'therapy'],
    ['профилактика', 'therapy'],
    ['вакцинация', 'therapy'],
    ['инфузионная терапия', 'therapy'],
    ['диета', 'therapy'],
    ['нутритивная поддержка', 'therapy'],
    ['химиотерапия', 'therapy'],
    ['лучевая терапия', 'therapy'],
    ['иммуносупрессия', 'therapy'],
    ['иммунотерапия', 'therapy'],
    ['антибиотики', ['therapy', 'pharmacology']],
    ['кортикостероиды', ['therapy', 'pharmacology']],
    ['treatment', 'therapy'],
    ['therapy', 'therapy'],
    ['therapeutic', 'therapy'],
    ['preventive', 'therapy'],
    ['prevention', 'therapy'],
    ['vaccination', 'therapy'],
    ['vaccine', 'therapy'],
    ['fluid therapy', 'therapy'],
    ['intravenous fluids', 'therapy'],
    ['diet', 'therapy'],
    ['nutritional', 'therapy'],
    ['dietary', 'therapy'],
    ['nutritional support', 'therapy'],
    ['chemotherapy', 'therapy'],
    ['radiation therapy', 'therapy'],
    ['radiotherapy', 'therapy'],
    ['immunosuppression', 'therapy'],
    ['immunosuppressive', 'therapy'],
    ['antibiotics', ['therapy', 'pharmacology']],
    ['antimicrobial', ['therapy', 'pharmacology']],
    ['corticosteroids', ['therapy', 'pharmacology']],
    ['steroids', ['therapy', 'pharmacology']],
    ['immunotherapy', 'therapy'],

    // Pharmacology cluster
    ['дозировка', 'pharmacology'],
    ['доза', 'pharmacology'],
    ['дозирование', 'pharmacology'],
    ['показания', 'pharmacology'],
    ['противопоказания', 'pharmacology'],
    ['побочные', 'pharmacology'],
    ['побочные эффекты', 'pharmacology'],
    ['побочные реакции', 'pharmacology'],
    ['фармакология', 'pharmacology'],
    ['фармакокинетика', 'pharmacology'],
    ['механизм', 'pharmacology'],
    ['взаимодействие', 'pharmacology'],
    ['взаимодействия', 'pharmacology'],
    ['передозировка', 'pharmacology'],
    ['формы', 'pharmacology'],
    ['формы выпуска', 'pharmacology'],
    ['применение', 'pharmacology'],
    ['мониторинг', 'pharmacology'],
    ['хранение', 'pharmacology'],
    ['стабильность', 'pharmacology'],
    ['выведение', 'pharmacology'],
    ['предосторожности', 'pharmacology'],
    ['меры', 'pharmacology'],
    ['особые указания', 'pharmacology'],
    ['беременность', 'pharmacology'],
    ['лактация', 'pharmacology'],
    ['препарат', 'pharmacology'],
    ['dosage', 'pharmacology'],
    ['dose', 'pharmacology'],
    ['dosing', 'pharmacology'],
    ['indications', 'pharmacology'],
    ['indication', 'pharmacology'],
    ['uses', 'pharmacology'],
    ['contraindications', 'pharmacology'],
    ['contraindication', 'pharmacology'],
    ['adverse', 'pharmacology'],
    ['side effects', 'pharmacology'],
    ['side', 'pharmacology'],
    ['effects', 'pharmacology'],
    ['reactions', 'pharmacology'],
    ['pharmacology', 'pharmacology'],
    ['pharmacokinetics', 'pharmacology'],
    ['mechanism', 'pharmacology'],
    ['action', 'pharmacology'],
    ['moa', 'pharmacology'],
    ['monitoring', 'pharmacology'],
    ['monitor', 'pharmacology'],
    ['storage', 'pharmacology'],
    ['stability', 'pharmacology'],
    ['store', 'pharmacology'],
    ['stable', 'pharmacology'],
    ['forms', 'pharmacology'],
    ['formulations', 'pharmacology'],
    ['formulation', 'pharmacology'],
    ['form', 'pharmacology'],
    ['administration', 'pharmacology'],
    ['use', 'pharmacology'],
    ['usage', 'pharmacology'],
    ['application', 'pharmacology'],
    ['interactions', 'pharmacology'],
    ['interaction', 'pharmacology'],
    ['precautions', 'pharmacology'],
    ['precaution', 'pharmacology'],
    ['warning', 'pharmacology'],
    ['measures', 'pharmacology'],
    ['withdrawal', 'pharmacology'],
    ['clearance', 'pharmacology'],
    ['elimination', 'pharmacology'],
    ['overdose', 'pharmacology'],
    ['special instructions', 'pharmacology'],
    ['pregnancy', 'pharmacology'],
    ['lactation', 'pharmacology'],
    ['drug', 'pharmacology'],
    ['medication', 'pharmacology'],
    ['medicine', 'pharmacology'],
    ['preparation', 'pharmacology'],

    // Visual diagnostics cluster
    ['диагностика', 'visual_diagnostics'],
    ['диагноз', 'visual_diagnostics'],
    ['дифференциальный диагноз', 'visual_diagnostics'],
    ['дифференциация', 'visual_diagnostics'],
    ['посев', 'visual_diagnostics'],
    ['биохимия', 'visual_diagnostics'],
    ['гематология', 'visual_diagnostics'],
    ['вскрытие', 'visual_diagnostics'],
    ['некропсия', 'visual_diagnostics'],
    ['градирование', 'visual_diagnostics'],
    ['градация', 'visual_diagnostics'],
    ['грейдинг', 'visual_diagnostics'],
    ['стадирование', 'visual_diagnostics'],
    ['типирование', 'visual_diagnostics'],
    ['классификация', 'visual_diagnostics'],
    ['стадия', 'visual_diagnostics'],
    ['тип', 'visual_diagnostics'],
    ['анализ', 'visual_diagnostics'],
    ['сравнение', 'visual_diagnostics'],
    ['описание', 'visual_diagnostics'],
    ['оценка', 'visual_diagnostics'],
    ['критерии', 'visual_diagnostics'],
    ['параметры', 'visual_diagnostics'],
    ['характеристика', 'visual_diagnostics'],
    ['diagnosis', 'visual_diagnostics'],
    ['diagnostic', 'visual_diagnostics'],
    ['differential diagnosis', 'visual_diagnostics'],
    ['differential', 'visual_diagnostics'],
    ['differentiation', 'visual_diagnostics'],
    ['culture', 'visual_diagnostics'],
    ['bacterial culture', 'visual_diagnostics'],
    ['biochemistry', 'visual_diagnostics'],
    ['biochemical', 'visual_diagnostics'],
    ['hematology', 'visual_diagnostics'],
    ['haematology', 'visual_diagnostics'],
    ['autopsy', 'visual_diagnostics'],
    ['necropsy', 'visual_diagnostics'],
    ['ct', 'visual_diagnostics'],
    ['mri', 'visual_diagnostics'],
    ['tomography', 'visual_diagnostics'],
    ['classification', 'visual_diagnostics'],
    ['stage', 'visual_diagnostics'],
    ['staging', 'visual_diagnostics'],
    ['type', 'visual_diagnostics'],
    ['typing', 'visual_diagnostics'],
    ['analysis', 'visual_diagnostics'],
    ['comparison', 'visual_diagnostics'],
    ['comparative', 'visual_diagnostics'],
    ['description', 'visual_diagnostics'],
    ['assessment', 'visual_diagnostics'],
    ['evaluation', 'visual_diagnostics'],
    ['criteria', 'visual_diagnostics'],
    ['parameters', 'visual_diagnostics'],
    ['characteristics', 'visual_diagnostics'],

    // Surgery cluster
    ['хирургия', 'surgery'],
    ['операция', 'surgery'],
    ['эвтаназия', 'surgery'],
    ['surgery', 'surgery'],
    ['operation', 'surgery'],
    ['euthanasia', 'surgery'],
]);

/**
 * [STAGE 1 / FIX3] Получить все aliases для canonical subsubject term.
 *
 * [FIX3] Сначала читает из `state.aliasMetadata` (загружается из
 * medical-translations.json V2 — consolidated в Fix3). Если `state` не
 * передан (например, из LibraryScoring.computeSubjectSubsubjectBoost —
 * pure-функция без state), падает на hardcoded `SUBSUBJECT_SYNONYMS`
 * (backward compat during transition).
 *
 * Источники synonyms (по приоритету):
 *   1. `state.aliasMetadata.get(canonical)?.synonyms` — RU + EN синонимы
 *      из JSON (user-editable).
 *   2. Обратный scan: `state.aliasMetadata.entries()` — ищем entries с
 *      class='subsubject', у которых `canonical` есть в их synonyms.
 *      Это покрывает случай, когда canonical — RU main, а synonyms —
 *      EN equivalents (e.g. canonical='классификация', другой entry
 *      'classification' имеет synonyms=['классификация']).
 *   3. Hardcoded `SUBSUBJECT_SYNONYMS` Map — fallback для pure-функций
 *      без state (LibraryScoring). Эти synonyms дублируют JSON field
 *      на время переходного периода.
 *
 * @param canonical  Canonical subsubject term (e.g. 'дозировка', 'классификация').
 * @param state      Optional AliasState — если передан, используются
 *                  aliases из JSON. Если undefined — fallback на hardcoded.
 * @returns Массив aliases (lowercased, deduplicated), всегда содержит
 *          сам canonical как первый элемент.
 */
export function getSubsubjectAliases(canonical: string, state?: AliasState): string[] {
    const aliases = new Set<string>([canonical.toLowerCase()]);
    for (const alias of QUERY_BILINGUAL_ALIASES[canonical.toLowerCase()] ?? []) aliases.add(alias.toLowerCase());
    for (const alias of state?.aliasCache?.get(canonical.toLowerCase()) ?? []) aliases.add(alias.toLowerCase());

    // [FIX3] Read from aliasMetadata (loaded from JSON) instead of hardcoded SUBSUBJECT_SYNONYMS.
    if (state?.aliasMetadata) {
        const meta = state.aliasMetadata.get(canonical.toLowerCase());
        if (meta?.synonyms) {
            for (const syn of meta.synonyms) {
                aliases.add(syn.toLowerCase());
            }
        }
        // Also scan all subsubject entries for synonyms pointing to this canonical.
        // Covers case where `canonical` is RU main and another EN entry lists it
        // as a synonym (e.g. 'classification' entry has synonyms=['классификация']).
        for (const [term, m] of state.aliasMetadata.entries()) {
            // [LS-M1 FIX] Lowercase canonical — synonyms stored lowercased.
            if (m.class === 'subsubject' && m.synonyms?.some(s => s.toLowerCase() === canonical.toLowerCase())) {
                aliases.add(term.toLowerCase());
            }
        }
    }

    // Fallback to hardcoded SUBSUBJECT_SYNONYMS (backward compat during transition).
    // LibraryScoring.computeSubjectSubsubjectBoost вызывает эту функцию без state
    // (pure function) — для него hardcoded Map остаётся единственным source.
    for (const [syn, canon] of SUBSUBJECT_SYNONYMS.entries()) {
        if (canon.toLowerCase() === canonical.toLowerCase()) {
            aliases.add(syn.toLowerCase());
        }
    }
    return [...aliases];
}

// ============================================================================
//  [STAGE 1] COMMON_GENERIC_WORDS — anti-dictionary
// ============================================================================

export const COMMON_GENERIC_WORDS: Set<string> = new Set([
    // ═══ Russian: разговорные ═══
    'привет', 'спасибо', 'пожалуйста', 'благодарю', 'ок', 'спс',
    'скажи', 'покажи', 'найди', 'поищи', 'расскажи', 'объясни',
    'опиши', 'перечисли', 'назови', 'сделай', 'проведи',
    'дай', 'дайте', 'помоги', 'помогите', 'подскажи',
    'хочу', 'хотел', 'хотим', 'нужно', 'надо', 'можно', 'нельзя',
    'должен', 'должны', 'могу', 'можешь', 'можете',

    // ═══ Russian: question words ═══
    'что', 'чем', 'как', 'почему', 'когда', 'где', 'сколько',
    'какой', 'какая', 'какое', 'какие', 'чей', 'кто',
    'зачем', 'откуда', 'куда', 'каким', 'какая',

    // ═══ Russian: общие существительные ═══
    'система', 'системы', 'систем',
    'причины', 'причина', 'причиной',
    'изменения', 'изменение', 'изменений',
    'случай', 'случаи', 'случаях', 'случая',
    'вопрос', 'вопросы',
    'тема', 'темы', 'тем',
    'метод', 'методы', 'методом',
    'способ', 'способы',
    'вид', 'виды', 'видов',
    'тип', 'типы', 'типов',
    'форма', 'формы', 'форм',
    'состояние', 'состояния',
    'проблема', 'проблемы',
    'задача', 'задачи',
    'цель', 'цели',
    'результат', 'результаты',
    'часть', 'части',
    'сторона', 'стороны',
    'пример', 'примеры',
    'образец', 'образцы',
    'материал', 'материалы',
    'данные', 'данных',
    'информация', 'сведения',
    'знания', 'знание',
    'область', 'области',
    'раздел', 'разделы',
    'глава', 'главы',
    'страница', 'страницы', 'страниц',
    'текст', 'тексты',
    'слово', 'слова', 'слов',
    'название', 'названия',
    'имя', 'имена',
    'число', 'числа',
    'количество', 'численность',
    'качество', 'свойство', 'свойства',
    'значение', 'значения',
    // [FIX P2 / -ние 2026-09-25] Лёгкие (relational) существительные: смысл
    // конструкции несёт родительное дополнение («нарушение РИТМА»,
    // «проведение ОПЕРАЦИИ», «ухудшение ПОСЛЕ вакцинации»), само слово не
    // якорит ни одну тему и встречается почти в каждой главе (IDF≈0).
    // Демоция до generic 0.5 = «additional word»: токен остаётся в
    // body-поиске и coverage, но не может стать mainConcept. NB: сюда НЕ
    // вносить subsubject-термины (лечение/применение/течение…) — 2b идёт
    // РАНЬШЕ Tier 3 и задушит их subsubject-буст.
    'нарушение', 'нарушения', 'нарушений',
    'проведение', 'проведения',
    'выполнение', 'выполнения',
    'использование', 'использования',
    'улучшение', 'улучшения',
    'ухудшение', 'ухудшения',
    'функция', 'функции',
    'роль', 'роли',
    'процесс', 'процессы',
    'этап', 'этапы',
    'шаг', 'шаги',
    'уровень', 'уровни',
    'степень', 'степени',
    'мера', 'меры',
    'категория', 'категории',
    // [1.3d RELEVANCE FIX] "вирус" — общее понятие, не nosology. Без этой
    // записи Tier 6 default делает "вирус" nosology (isMain=true), что
    // загрязняет mainConcept и заставляет Phase 1 искать только русское
    // "вирус" в outline notes (без английских aliases). Class=generic →
    // isMain=false → не попадает в class1Terms, не доминирует в поиске.
    'вирус', 'вируса', 'вирусы', 'вирусов', 'вирусом', 'вирусу',
    'болезнь', 'болезни', 'болезнью',
    'заболевание', 'заболевания', 'заболеваний',
    'класс', 'классы',
    'группа', 'группы',
    'список', 'списки',
    'перечень', 'перечни',
    'набор', 'наборы',
    'комплекс', 'комплексы',

    // ═══ Russian: модальные/временные ═══
    'сейчас', 'потом', 'раньше', 'позже', 'сегодня', 'вчера', 'завтра',
    'всегда', 'никогда', 'часто', 'редко', 'иногда', 'обычно',
    'снова', 'ещё', 'уже', 'только', 'даже', 'лишь',
    'возможно', 'вероятно', 'наверное', 'кажется',
    'конечно', 'обязательно', 'непременно',

    // ═══ Russian: прилагательные общие ═══
    'разный', 'разные', 'различный', 'различные',
    'одинаковый', 'одинаковые',
    'похожий', 'похожие', 'подобный', 'подобные',
    'аналогичный', 'аналогичные',
    'основной', 'основные', 'главный', 'главные',
    'важный', 'важные', 'значимый', 'значимые',
    'общий', 'общие', 'общая',
    'частный', 'частные',
    'конкретный', 'конкретные',
    'определённый', 'определенные',
    'неизвестный', 'неизвестные',
    'известный', 'известные',
    'новый', 'новые', 'старый', 'старые',
    'большой', 'большие', 'маленький', 'маленькие',
    'высокий', 'высокие', 'низкий', 'низкие',
    'хороший', 'хорошие', 'плохой', 'плохие',
    'нормальный', 'нормальные', 'аномальный', 'аномальные',
    'типичный', 'типичные', 'атипичный', 'атипичные',
    'специфический', 'специфические', 'неспецифический',
    'локальный', 'локальные',
    'системный', 'системные',

    // ═══ Russian: глаголы-связки и вспомогательные ═══
    'является', 'являются', 'являюсь', 'являешься',
    'быть', 'был', 'была', 'было', 'были',
    'стать', 'стал', 'стала', 'стало', 'стали',
    'становиться', 'становится',
    'иметь', 'имеет', 'имеют', 'имеющий',
    'находить', 'находит', 'находят',
    'встречаться', 'встречается', 'встречаются',
    'наблюдаться', 'наблюдается', 'наблюдаются',
    'отмечаться', 'отмечается', 'отмечаются',
    'описываться', 'описывается', 'описываются',
    'характеризоваться', 'характеризуется',
    'проявляться', 'проявляется', 'проявляются',
    'сопровождаться', 'сопровождается',
    'приводить', 'приводит', 'приводят',
    'вызывать', 'вызывает', 'вызывают',
    'связан', 'связано', 'связаны', 'связанная',

    // ═══ Russian: предлоги/союзы (дополнение к STOP_WORDS) ═══
    'между', 'среди', 'вокруг', 'возле', 'около', 'близ',
    'после', 'перед',
    'благодаря', 'вследствие',
    'через', 'сквозь',
    'относительно', 'касательно',

    // ═══ English: common generic ═══
    'what', 'how', 'why', 'when', 'where', 'which', 'who', 'whose',
    'many', 'much', 'some', 'any', 'all', 'every', 'each', 'both',
    'cause', 'reason', 'method', 'way', 'case', 'example', 'type', 'kind',
    'part', 'side', 'aspect', 'feature', 'characteristic',
    'system', 'systems', 'process', 'processes',
    'form', 'forms', 'state', 'states', 'condition', 'conditions',
    'problem', 'task', 'goal', 'result', 'results', 'outcome', 'outcomes',
    'information', 'data', 'knowledge', 'details',
    'section', 'chapter', 'page', 'text', 'word', 'name',
    'number', 'amount', 'quantity', 'quality',
    'level', 'degree', 'measure', 'category', 'class', 'group',
    'list', 'set', 'collection', 'complex',
    'main', 'major', 'minor', 'important', 'significant',
    'general', 'specific', 'common', 'rare', 'typical', 'atypical',
    'normal', 'abnormal', 'regular', 'irregular',
    'different', 'similar', 'same', 'various', 'varied',
    'known', 'unknown', 'new', 'old', 'recent', 'previous',
    'big', 'small', 'large', 'tiny', 'huge',
    'good', 'bad', 'better', 'worse',
    'high', 'low', 'middle', 'medium',
    // [STAGE-7A FIX] "stage" и "grade" как single-token — слишком общие
    // (могут означать stage of disease, grade of tumor, stage of life и т.д.).
    // Добавляем в COMMON_GENERIC_WORDS чтобы Tier 2 (shape) ловил их как generic
    // ДО Tier 3 (subsubject dict, где "stage"/"grade" есть в SUBSUBJECT_TERMS).
    // Phrase-level matches ("stage 2", "high grade") обрабатываются отдельно:
    // STAGE_REGEX в extractSpeciesAndEntities + STAGE-7A cache pre-population.
    // "high"/"low" уже присутствуют выше (строка 882), дублируем здесь для
    // явности (Set автоматически дедуплицирует).
    'stage', 'grade',
    'first', 'last', 'next', 'previous',
    'affect', 'influence',
    'show', 'demonstrate', 'reveal', 'indicate', 'suggest',
    'find', 'found', 'discover', 'identify',
    'include', 'contain', 'involve', 'consist',
    'produce', 'generate', 'create', 'form', 'make',
    'use', 'using', 'used', 'apply', 'applied',
    'compare', 'contrast', 'differ',
    'describe', 'explain', 'define', 'outline', 'summarize',
    'present', 'absent', 'exist', 'occur', 'happen',
]);

/**
 * [BUG-1 FIX] Pre-computed stems of COMMON_GENERIC_WORDS for fast declined-form
 * matching. Contains `word.slice(0, -2)` for every Russian word ≥ 6 chars in
 * COMMON_GENERIC_WORDS.
 *
 * Used by ConceptClassifier Tier 2b to catch declined forms like:
 *   "информацию" (accusative) → stem "информац" → match → generic
 *   "причину"    (accusative) → stem "причин"  → match → generic
 *   "методу"     (dative)     → stem "метод"   → match → generic
 *
 * Without this, declined forms fall through to Tier 6 default → nosology
 * (isMain=true, weight 3.0) — polluting mainConcept and disabling soft-filter.
 *
 * False positive risk: two different words could share a stem (e.g.
 * "информация" and "информатор" both stem to "информац"). But classifying
 * "информатор" as generic (weight 0.5) is much less harmful than classifying
 * "информацию" as nosology (weight 3.0, isMain=true). Conservative trade-off.
 *
 * Only Russian words ≥ 6 chars are stemmed (shorter words produce stems
 * that are too ambiguous — e.g. "метод" → "мет" would match "метеор").
 */
export const COMMON_GENERIC_STEMS: ReadonlySet<string> = (() => {
    const stems = new Set<string>();
    for (const word of COMMON_GENERIC_WORDS) {
        // Only stem Russian words ≥ 6 chars (same threshold as Tier 1c).
        if (word.length >= 6 && /[а-яё]/i.test(word)) {
            const stem = word.slice(0, -2);
            // Stem must be ≥ 4 chars to be specific enough.
            if (stem.length >= 4) {
                stems.add(stem);
            }
        }
    }
    return stems;
})();

// ============================================================================
//  [STAGE 1] Morphological patterns
// ============================================================================

export const NOSOLOGY_SUFFIXES: RegExp[] = [
    // Russian
    /ома$/i,           // мастоцитома, лимфома, меланома, гемангиома, карцинома
    /ит$/i,            // миокардит, энтерит, гепатит, нефрит, дерматит, перитонит
    /ите$/i,           // [PHASE 3-Б1 / N1] предложный падеж -ит-нозологий:
                       // «при отите/гастрите/перитоните» — частейшая клиническая
                       // конструкция. ДО: Tier 6 ошибочно считал «-ите» глаголом
                       // (повелительное «лежите») → болезнь исчезала из концептов.
                       // Trade-off (осознанный): повелительные глаголы на -ите
                       // («скажите») станут nosology с weight 1.5 (non-main после
                       // демоушна 3-А1) — в ветеринарном запросе практически
                       // не встречаются.
    /оз$/i,            // лейкоз, ихтиоз, фиброз, некроз, туберкулёз
    /ация$/i,          // минерализация, кальцификация, дегенерация, гиперпигментация
    /емия$/i,          // гиперкальциемия, гипогликемия, анемия, бактериемия
    /урия$/i,          // гематурия, протеинурия, бактериурия
    /патия$/i,        // кардиомиопатия, нейропатия, энцефалопатия, гепатопатия
    /плазия$/i,       // неоплазия, дисплазия, метаплазия, гиперплазия
    /генез$/i,        // патогенез, канцерогенез, гистогенез
    /карцинома$/i,    // аденокарцинома, плоскоклеточная карцинома
    /саркома$/i,      // гемангиосаркома, остеосаркома, фибросаркома, липосаркома
    /стоз$/i,         // поликистоз, фиброз (частично)
    /склероз$/i,      // атеросклероз, гиалиноз
    /фиброз$/i,       // фиброз, цирроз
    // English (Latin)
    /oma$/i,           // mastocytoma, lymphoma, melanoma, carcinoma, sarcoma
    /itis$/i,          // myocarditis, hepatitis, dermatitis, peritonitis
    /osis$/i,          // leukosis, ichthyosis, tuberculosis, candidiasis
    /iasis$/i,         // candidiasis, tuberculosis, leishmaniasis
    /emia$/i,          // hypercalcemia, anemia, bacteremia, septicemia
    /aemia$/i,         // anaemia (British)
    /uria$/i,          // hematuria, proteinuria, bacteriuria
    /pathy$/i,        // cardiomyopathy, neuropathy, encephalopathy
    /plasia$/i,       // neoplasia, dysplasia, metaplasia, hyperplasia
    /genesis$/i,      // pathogenesis, carcinogenesis, histogenesis
    /carcinoma$/i,
    /sarcoma$/i,
    /syndrome$/i,     // Cushing's syndrome
    /disease$/i,      // Addison's disease, Lyme disease
    /fever$/i,        // Queensland fever
    /complex$/i,      // Cushing's complex
];

export const DRUG_SUFFIXES: RegExp[] = [
    // Russian
    /ин$/i,            // аспирин, левомицетин
    /ол$/i,            // парацетамол, метронидазол
    /зол$/i,           // омепразол, пантопразол
    /цин$/i,           // пенициллин, ампициллин
    // [HOTFIX 8.1 / полевые испытания Ф8] Глюкокортикоиды и гормоны на -он
    // НЕ покрывались морфологией: «преднизолон» (-лон), «дексаметазон» (-азон),
    // «преднизон» (-изон) падали в Tier 6 default 'nosology' → mainConcept без
    // class 'drug' → thematic-буст книги с тегом «фармакология» НЕ срабатывал
    // (запрос «дозировка преднизолон у кошки», книга с #фармакология проиграла).
    // Суффиксы редки в неродственных русских словах; guard длины ≥5 в
    // classifyByMorphology отсекает мусор.
    /олон$/i,          // преднизолон, триамцинолон, метилпреднизолон
    /азон$/i,          // дексаметазон, бетаметазон
    /изон$/i,          // преднизон
    // English INN
    /cillin$/i,        // amoxicillin, ampicillin, cloxacillin
    /mycin$/i,         // gentamicin, doxycycline, neomycin
    /cycline$/i,       // doxycycline, tetracycline
    /floxacin$/i,      // enrofloxacin, ciprofloxacin, marbofloxacin
    /azole$/i,         // fenbendazole, omeprazole, ketoconazole, itraconazole
    /profen$/i,        // carprofen, ketoprofen, ibuprofen
    /caine$/i,         // lidocaine, bupivacaine, procaine
    /tidine$/i,        // famotidine, ranitidine, cimetidine
    /terol$/i,         // terbutaline, salbutamol, clenbuterol
    /olol$/i,          // propranolol, atenolol, metoprolol
    /pril$/i,          // enalapril, benazepril, ramipril
    /sartan$/i,        // telmisartan, losartan
    /statin$/i,        // atorvastatin, simvastatin
    /parin$/i,         // heparin, enoxaparin
    /mab$/i,           // monoclonal antibodies: cetuximab, rituximab
    /nib$/i,           // kinase inhibitors: imatinib, masitinib
    /pine$/i,          // amlodipine, nifedipine
    /zepam$/i,         // diazepam, clonazepam, midazolam
    /lam$/i,           // midazolam, albendazol (mixed)
    /vir$/i,           // antivirals: acyclovir, famciclovir
    /barbital$/i,      // phenobarbital, pentobarbital
    // [HOTFIX 8.1] EN-кортикостероиды (та же лакуна, что и RU -он)
    /sone$/i,          // prednisone, dexamethasone, hydrocortisone
    /lone$/i,          // prednisolone, triamcinolone, methylprednisolone
];

export const ANATOMY_INDICATORS: Set<string> = new Set([
    // Русские
    'аорта', 'аорты', 'аортального', 'аортальный',
    'миокард', 'миокарда', 'миокардный',
    'эндокард', 'перикард', 'эпикард',
    'желудочек', 'предсердие', 'желудочков', 'предсердий',
    'селезенка', 'селезенки', 'селезеночный',
    'печень', 'печени', 'печеночный',
    'почки', 'почка', 'почечный',
    'легкие', 'легкое', 'легких', 'легочный',
    'кожа', 'кожи', 'кожный', 'кожных',
    'лимфоузел', 'лимфоузлы', 'лимфатический',
    'желчный', 'желчь', 'желчного',
    'мозг', 'мозга', 'мозговой',
    'сердце', 'сердца', 'сердечный',
    'желудок', 'желудка', 'желудочный',
    'кишечник', 'кишечника', 'кишечный',
    'трахея', 'трахеи', 'трахейный',
    'пищевод', 'пищевода', 'пищеводный',
    'поджелудочная', 'поджелудочной',
    'щитовидная', 'щитовидной', 'щитовидный',
    'надпочечник', 'надпочечники', 'надпочечников',
    'яичник', 'яичники', 'яичников',
    'семенник', 'семенники', 'семенников',
    'матка', 'матки', 'маточный',
    // [DOMAIN] Добавлены anatomy terms для multi-concept search.
    'молочная', 'молочной', 'молочный',
    'гепатоидная', 'гепатоидной', 'гепатоидный',
    'железа', 'железы', 'желез',
    'предстательная', 'предстательной',
    'параанальная', 'параанальной',
    'аортального', 'тельца', // часто встречается в "опухоль аортального тельца"
    // English
    'aorta', 'aortic', 'myocardium', 'myocardial',
    'endocardium', 'pericardium', 'epicardium',
    'ventricle', 'atrium', 'ventricular', 'atrial',
    'spleen', 'splenic', 'liver', 'hepatic',
    'kidney', 'renal', 'lung', 'pulmonary',
    'skin', 'cutaneous', 'dermal',
    'lymph', 'node', 'lymphatic',
    'bile', 'biliary', 'brain', 'cerebral',
    'heart', 'cardiac', 'stomach', 'gastric',
    'intestine', 'intestinal', 'bowel',
    'trachea', 'tracheal', 'esophagus', 'esophageal',
    'pancreas', 'pancreatic', 'thyroid', 'parathyroid',
    'adrenal', 'ovary', 'ovarian', 'testis', 'testicular',
    'uterus', 'uterine',
]);

export const ENTITY_PATTERNS: RegExp[] = [
    /^[A-Z][a-z]{3,}$/,           // Patnaik, Bostock, Kiupel, Meuten
    /^[A-Z]{2,6}$/,               // MCT, IHC, PCR, WHO, NSAID, FeLV
    /^[A-Z][a-z]+\s+[a-z]+$/,    // Canis lupus, Felis catus (scientific names)
    // [LIB-Q8 FIX] Cyrillic ALL-CAPS abbreviations: МРТ, ПЦР, КТ, АЛТ, АСТ
    /^[А-ЯЁ]{2,6}$/,
];

export const SPECIES_PATTERNS: RegExp[] = [
    // [V6 FIX] \b не работает с кириллицей — заменён на explicit boundary char classes:
    // (?:^|\s|[:,.;!?«»"'()\[\]{}])…(?=\s|$|[:,.;!?«»"'()\[\]{}]).
    //
    // [W1 / SPECIES-COLON FIX — OVERHAUL v3, 2026-10-01] Двоеточие добавлено
    // в оба граничных класса: «The Cat: Clinical Medicine» / «…собак и кошек:
    // мастоцитома» прежде НЕ матчились (видовое слово прямо перед «:»
    // проваливало lookahead). Критично для species-каскада по имени книги
    // (noteName) — заголовки книг с двоеточием массовый случай. Найдено
    // гейт-скриптом W1 (verify_w1_species.mjs).
    //
    // [SPECIES-COV FIX 2026-09-21] Покрытие выровнено с реальной практикой:
    //   - все падежные формы существительных (было: выборочные — «кошками»,
    //     «собаке», «лошадям», «корове» и т.п. пропускались);
    //   - прилагательные кошач(ий…)/собач(ий…) — паритет кошки/собаки:
    //     «кошачья лейкемия» теперь видит cat, как «собачья» — dog;
    //   - детёныши основных видов (котёнок/щенок/жеребёнок/телёнок/
    //     поросёнок/ягнёнок/козлёнок/цыплёнок/крольчонок);
    //   - экзоты и мелкие питомцы: хомяк, морская свинка, хорёк, черепаха,
    //     попугай, змеи/рептилии, ёж.
    // ⚠ ПОЗИЦИОННАЯ СВЯЗЬ: SPECIES_KEYS в LibraryScoring.ts спарен с этим
    // массивом ПО ИНДЕКСУ (extractSpeciesMentioned) — любое изменение здесь
    // требует синхронной правки SPECIES_KEYS. Порядок: 10 «больших» видов,
    // затем 7 строк экзотов.
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(кош(ка|ки|ке|ку|кой|кам|ках|ками|ек)|кот(а|у|е|ом|ы|ов|ам|ами)?|кошач(ий|ья|ье|ьи|ьего|ьему|ьим|ьими|ьих)|котён(ок|ка|ку|ке|ком)|котят(а|ы|ам|ами|ах)?|cat|cats|feline|kitten|kittens)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(собак(а|и|е|у|ой|ам|ах|ами|)|пёс|пса|псу|псом|псы|псов|псам|собач(ий|ья|ье|ьи|ьего|ьему|ьим|ьими|ьих)|щен(ок|ка|ки|ку|ке|ком|ков|кам|ками|ках)|dog|dogs|canine|puppy|puppies)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(лошад(ь|и|ей|ьми|ям|ях)|конь|коня|коню|конем|конём|кони|коней|коням|жеребён(ок|ка|ку|ком|ке)|жеребят(а|ы|ам|ами|ах)?|horses?|equine|foal|foals)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(кор(ова|овы|ове|ову|овой|овам|овах|овами|ов)|бык|быка|быку|быком|быки|быков|телён(ок|ка|ку|ком|ке)|телят(а|ы|ам|ами|ах)?|cattle|bovine|cow|cows|bull|bulls|calf|calves)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(овц(а|ы|е|у|ой|ам|ах|ами)|овец|баран|барана|барану|бараном|бараны|баранов|ягнён(ок|ка|ку|ком|ке)|ягнят(а|ы|ам|ами|ах)?|sheep|ovine|ram|rams|ewe|ewes|lamb|lambs)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(коз(а|ы|е|у|ой|ам|ах|ами|)|козёл|козла|козлу|козлом|козлён(ок|ка|ку|ком|ке)|козлят(а|ы|ам|ами|ах)?|goat|goats|caprine)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    // «guinea pig» не должен одновременно считаться pig: двойной ключ {guinea_pig,pig}
    // в заголовке нейтрализует species-штраф (правило «≥2 видов → нейтрально»),
    // поэтому EN-токен pig/пigs закрыт negative lookbehind от «guinea ».
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(свин(ья|ьи|ье|ью|ьёй|ьей|ьям|ьях|ьями|ей)|хряк|хряка|хряку|хряком|поросён(ок|ка|ку|ком|ке)|поросят(а|ы|ам|ами|ах)?|(?<!guinea\s)pigs?|porcine|swine|boar|sow|sows|piglet|piglets)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(кролик|кролика|кролику|кроликом|кролики|кроликов|кроликам|кроликами|кроликах|крольч(онок|онка|онку|онком)|крольчат(а|ы|ам|ами|ах)?|rabbit|rabbits|lapine|bunny|bunnies)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(птиц(а|ы|е|у|ей|ам|ах|ами|)?|куриц(а|ы|е|у|ей|ам|ах|ами)|кур|цыплён(ок|ка|ку|ком|ке)|цыплят(а|ы|ам|ами|ах)?|bird|birds|avian|chicken|poultry|chick|chicks)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(мыш(ь|и|ью|ам|ах|ами)|мышей|мышат(а|ы|ам|ами|ах)?|крыс(а|ы|е|у|ой|ам|ах|ами|)?|mouse|mice|rat|rats|murine)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    // [SPECIES-COV FIX 2026-09-21] Экзоты/мелкие питомцы — грызуны, хорьки,
    // черепахи, попугаи, рептилии, ежи: третья по частоте группа пациентов
    // мелкой ветпрактики после кошек и собак.
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(хомяк(а|у|ом|и|ов|ам|ами|ах)?|хомяч(ок|ка|ку|ком|ки|ков|кам|ками|ках)|hamster|hamsters)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(морск(ая|ой|ую|им|их|ими|ие)\s+свинк(а|и|у|е|ой|ам|ах|ами|ок)|guinea\s+pigs?)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(хор(ёк|ька|ьку|ьком|ьки|ьков|ькам|ьками|ьках|ь|я)|ferret|ferrets)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(черепах(а|и|у|е|ой|ам|ах|ами|)?|turtle|turtles|tortoise|tortoises)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(попуга(й|я|ю|ем|и|ев|ам|ами|ах)|попугайч(ик|ика|ику|иком|ики|ов)|parrot|parrots)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(зме(я|и|ю|ёй|ей|й|ями|ях)|рептили(я|и|ю|ей|ями|ях|й)|snake|snakes|lizard|lizards|reptile|reptiles)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
    /(?:^|\s|[:,.;!?«»"'()\[\]{}])(ёж|ежа|ежу|ежом|ежи|ежей|ежам|ежами|ежах|ежон(ок|ка|ку|ком)|ежат(а|ы|ам|ами|ах)?|hedgehog|hedgehogs)(?=\s|$|[:,.;!?«»"'()\[\]{}])/i,
];

// ============================================================================
//  Pure helpers
// ============================================================================

// [FIX-5.B] DEAD CODE — zero callers found. Commented out. Uncomment if needed.
// /**
//  * Извлечь ВСЕ ключевые термины из запроса (не только самый длинный).
//  * Возвращает все слова ≥4 символов, не stop, не verb.
//  */
// export function findSubjectWordsForAliases(query: string): string[] {
//     const t = (query || '').toLowerCase().trim();
//     if (!t) return [];
//
//     const words = t
//         .split(/[\s,;.!?()«»"'-]+/)
//         .map(w => w.trim())
//         .filter(w => w.length >= 4);
//
//     if (words.length === 0) return [];
//
//     const filtered = words.filter(w => !isStop(w) && !isVerbWord(w));
//     if (filtered.length === 0) return [];
//
//     return [...new Set(filtered)];
// }

/**
 * Расширить tokens двуязычными aliases.
 *
 * [STAGE 1.1 HOTFIX] Defensive init через ensureAliasStateFields().
 *
 * Мутирует `state.bilingualReverseMap` (lazily built при первом вызове).
 */
export function expandBilingualTokens(tokens: string[], state: AliasState): string[] {
    if (!tokens || tokens.length === 0) return [];

    // [STAGE 1.1 HOTFIX] Defensive init
    ensureAliasStateFields(state);

    const expanded = new Set<string>(tokens);

    // Строим reverse map (en → ru) один раз (ленивая инициализация).
    if (!state.bilingualReverseMap) {
        state.bilingualReverseMap = new Map<string, string[]>();

        // Из QUERY_BILINGUAL_ALIASES
        for (const [ru, enList] of Object.entries(QUERY_BILINGUAL_ALIASES)) {
            for (const en of enList) {
                if (!state.bilingualReverseMap.has(en)) {
                    state.bilingualReverseMap.set(en, []);
                }
                state.bilingualReverseMap.get(en)!.push(ru);
            }
        }

        // Из FALLBACK_MEDICAL_TRANSLATIONS_V2
        for (const [ru, entry] of Object.entries(FALLBACK_MEDICAL_TRANSLATIONS_V2)) {
            for (const en of entry.aliases) {
                if (!state.bilingualReverseMap.has(en)) {
                    state.bilingualReverseMap.set(en, []);
                }
                state.bilingualReverseMap.get(en)!.push(ru);
            }
        }

        // Из aliasCache (user JSON)
        for (const [ru, enList] of state.aliasCache.entries()) {
            for (const en of enList) {
                if (!state.bilingualReverseMap.has(en)) {
                    state.bilingualReverseMap.set(en, []);
                }
                state.bilingualReverseMap.get(en)!.push(ru);
            }
        }
    }

    for (const token of tokens) {
        // ru → en (прямой lookup)
        let enAliases = QUERY_BILINGUAL_ALIASES[token];
        if (!enAliases) {
            const v2Entry = FALLBACK_MEDICAL_TRANSLATIONS_V2[token];
            if (v2Entry) enAliases = v2Entry.aliases;
        }
        if (!enAliases) {
            enAliases = state.aliasCache.get(token);
        }

        // Stem-normalized lookup для русских слов
        if (!enAliases && token.length >= 6 && /[а-яё]/i.test(token)) {
            const stem = token.slice(0, -2);
            if (stem.length >= 4) {
                // [BUG-6 FIX] Longest-match-wins instead of first-match-wins.
                // Previously: each loop broke on the first key.startsWith(stem)
                // match — so "преднизона" (genitive of "преднизон") matched
                // "преднизолон" (which appears BEFORE "преднизон" in FALLBACK_V2)
                // and returned WRONG aliases (prednisolone instead of prednisone).
                //
                // Fix: collect ALL candidates from ALL three dictionaries, then
                // pick the one with minimum |key.length - token.length| (closest
                // length = most likely the correct base form).
                let bestKey: string | null = null;
                let bestEnAliases: string[] | undefined = undefined;
                let bestLenDelta = Infinity;

                const consider = (key: string, aliases: string[] | undefined) => {
                    if (!aliases || !key.startsWith(stem)) return;
                    const delta = Math.abs(key.length - token.length);
                    if (delta < bestLenDelta) {
                        bestLenDelta = delta;
                        bestKey = key;
                        bestEnAliases = aliases;
                    }
                };

                // QUERY_BILINGUAL_ALIASES
                for (const key of Object.keys(QUERY_BILINGUAL_ALIASES)) {
                    consider(key, QUERY_BILINGUAL_ALIASES[key]);
                }
                // FALLBACK_V2
                for (const [key, entry] of Object.entries(FALLBACK_MEDICAL_TRANSLATIONS_V2)) {
                    consider(key, entry.aliases);
                }
                // aliasCache (user JSON) — [SPRINT-4.2] use stemPrefixIndex for O(1) lookup.
                // Index is built from aliasMetadata, which has same keys as aliasCache.
                const cacheCandidates = state.stemPrefixIndex?.get(stem);
                if (cacheCandidates && cacheCandidates.size > 0) {
                    for (const key of cacheCandidates) {
                        consider(key, state.aliasCache.get(key));
                    }
                } else {
                    // Fallback: O(N) scan (if stemPrefixIndex not built yet).
                    for (const [key, aliases] of state.aliasCache.entries()) {
                        consider(key, aliases);
                    }
                }

                if (bestEnAliases) {
                    enAliases = bestEnAliases;
                }
            }
        }

        if (enAliases) {
            for (const en of enAliases) expanded.add(en);
        }

        // en → ru (reverse lookup)
        const ruAliases = state.bilingualReverseMap.get(token);
        if (ruAliases) {
            for (const ru of ruAliases) expanded.add(ru);
        }
    }

    return [...expanded];
}

// ============================================================================
//  Translations file load / save
// ============================================================================

/**
 * [STAGE 1.1 HOTFIX] Lazy load medical-translations.json из vault.
 *
 * ВАЖНО: Defensive init через ensureAliasStateFields() — LibraryRetriever.ts
 * может инициализировать state старым форматом (без aliasMetadata/synonymForwardMap).
 * Без этого fix'а падает TypeError: Cannot read properties of undefined (reading 'set').
 *
 * Поддерживает ДВА формата:
 *   1. V2 (new): { "Category": { "term": { "aliases": [...], "class": "...", "synonyms": [...] } } }
 *   2. V1 (legacy): { "Category": { "term": ["en1", "en2"] } }  — backward compat
 *
 * V1 entries загружаются как V2 с class: "generic" (default).
 */

/**
 * [SPRINT-4.2] Build a prefix index for O(1) stem-lookup.
 *
 * For each key in aliasMetadata that is a Russian word ≥6 chars, computes
 * `key.slice(0, -2)` (stem, ≥4 chars) and adds the key to the Set at that stem.
 *
 * Lookup: given a token, compute its stem, then `index.get(stem)` returns
 * all canonical keys that start with that stem — typically 1-3 keys.
 * Caller then applies longest-wins (min |key.length - token.length|).
 *
 * This replaces O(N) scans in:
 *   - ConceptClassifier.classifyByDictionary Tier 1c
 *   - ConceptClassifier.classifyBySubsubjectDict Tier 4d
 *   - LibraryAliasDictionary.expandBilingualTokens stem-lookup
 *
 * Only Russian words are indexed (Latin words don't need stem-lookup —
 * English morphology is handled via aliases, not stemming).
 */
function buildStemPrefixIndex(
    aliasMetadata: Map<string, { class?: ConceptClass; synonyms?: string[]; domain?: string | string[]; parents?: string[]; source?: 'llm' }> | undefined,
): Map<string, Set<string>> {
    const index = new Map<string, Set<string>>();
    if (!aliasMetadata) return index;
    for (const key of aliasMetadata.keys()) {
        // Only Russian words ≥6 chars (same threshold as Tier 1c stem-lookup).
        if (key.length >= 6 && /[а-яё]/i.test(key)) {
            // [STEM-FIX] Index key under MULTIPLE stem lengths (1, 2, 3 chars removed).
            // Problem: slice(0, -2) always removes 2 chars, but Russian endings can be
            // 1 char ("а", "ы", "у") or 2 chars ("ов", "ам", "ой") or 3 chars ("ами", "ями").
            // When key ends in 1-char ending (e.g., "ретикулоциты" ends in "ы"),
            // slice(-2) removes "ты" (part of root + ending) → wrong stem "ретикулоци".
            // Token "ретикулоцитов" → slice(-2) removes "ов" → correct stem "ретикулоцит".
            // Stems don't match → lookup fails.
            // Fix: index key under slice(-1), slice(-2), slice(-3) → token's stem
            // will match one of them regardless of ending length.
            for (const removeLen of [1, 2, 3]) {
                if (key.length - removeLen < 4) continue;  // stem must be ≥4 chars
                const stem = key.slice(0, -removeLen);
                let bucket = index.get(stem);
                if (!bucket) {
                    bucket = new Set();
                    index.set(stem, bucket);
                }
                bucket.add(key);
            }
        }
    }
    return index;
}

/**
 * [HOTFIX v1.2.1 / ИМПОРТ] Локальная копия isMultiWordKey из
 * concepts/ConceptClassifier ([HOTFIX-13], дословно): buildSynonymStemIndex
 * (волна 1) и buildPhraseHeadIndex (волна 3) ссылались на неё БЕЗ импорта —
 * ReferenceError: isMultiWordKey is not defined в loadTranslationsFile на
 * первом же словарном запросе. Локально (прецедент isAdjectiveEndingLocal),
 * НЕ импортом: concepts/ConceptClassifier сам импортирует отсюда
 * типы/CLASS_WEIGHTS — импорт создал бы цикл library↔concepts.
 */
function isMultiWordKeyLocal(key: string): boolean {
    return /\s/.test(key) || (key.includes('-') && key.replace(/[^а-яёa-z]-/gi, '').includes('-'));
}

/**
 * [WAVE-1 / FS2 — вариант B, S1] Stem-индекс однословных RU-синонимов.
 *
 * Зеркально buildStemPrefixIndex, но по ЗНАЧЕНИЯМ synonyms (не по ключам):
 * однословные RU-синонимы ≥6 симв. индексируются под стемами slice(−1/−2/−3)
 * при стеме ≥4 — те же пороги/guard'ы, что у Tier 1c. Пас 1b.5 в
 * classifyByDictionary находит через индекс падежные формы синонимов
 * («уролитиазе» → синоним «уролитиаз» → канон «мочекаменная болезнь»).
 *
 * Многословные синонимы НЕ индексируются (guard): совпадение стема первого
 * слова не значит, что запрос содержит остальные слова — их территория
 * Stage 1 extractMultiWordPhrases (ConceptBuilder).
 *
 * Коллизии стемов синоним↔ключ (общий стем ≥8 у разных канонов) разрешаются
 * на стороне classifyByDictionary (1b.5 раньше 1c, min-delta) — см. отчёт
 * волны 1, §4.1 спеки: пары редки, видимость — miss-report (волна 5).
 */
function buildSynonymStemIndex(
    aliasMetadata: Map<string, { class?: ConceptClass; synonyms?: string[]; domain?: string | string[]; parents?: string[]; source?: 'llm' }> | undefined,
): Map<string, Set<string>> {
    const index = new Map<string, Set<string>>();
    if (!aliasMetadata) return index;
    for (const meta of aliasMetadata.values()) {
        const syns = meta && meta.synonyms;
        if (!Array.isArray(syns)) continue;
        for (const rawSyn of syns) {
            const s = String(rawSyn ?? '').toLowerCase().trim();
            if (s.length < 6 || !/[а-яё]/i.test(s)) continue;
            if (isMultiWordKeyLocal(s)) continue; // многословные — Stage 1 [HOTFIX v1.2.1: локальная копия, см. выше]
            for (const removeLen of [1, 2, 3]) {
                if (s.length - removeLen < 4) continue; // стем ≥4, как у 1c
                const stem = s.slice(0, -removeLen);
                let bucket = index.get(stem);
                if (!bucket) {
                    bucket = new Set();
                    index.set(stem, bucket);
                }
                bucket.add(s);
            }
        }
    }
    return index;
}

/**
 * [WAVE-3 / G4-phraseHead] Индекс голов фразовых ключей (Task 19 + спека
 * волны 3 §3.1). Для каждого многословного RU-ключа aliasMetadata с class:
 * голова = первый noun-like токен (номинативная форма ключа: adj-финалы
 * пропускаются решёткой RU_ADJ_FINALS с основой ≥3 — зеркало adjCandidates;
 * генитивная цепочка начинается с номинативной головы — «первый noun-like»
 * покрывает и adj+N, и N+Gen). Guard'ы виртуализации:
 *   G1 — консенсус класса всех фраз с головой (конфликт → записи нет);
 *   G2 — незанятость лексемы: реальная запись aliasMetadata / чужой синоним
 *        synonymForwardMap / ANATOMY_INDICATORS / COMMON_GENERIC_WORDS
 *        (+STEMS при стеме ≥4) / SUBSUBJECT_TERMS / Tier-4 суффикс
 *        (K6: tier4-morpho сильнее виртуала — блок на сборке, чтобы 1d
 *        не затенял Tier 4);
 *   G3 — только головы (комплементы не индексируются — построение);
 *   G4 — только класс: aliases/synonyms/domain фразы не переносятся.
 * SPECIES_DIRECT живёт в ConceptClassifier (circular import) — его проверка
 * на стороне потребителя (пас 1d classifyByDictionary).
 * Головы могут быть 5 симв. (в отличие от stemPrefixIndex с ключами ≥6) —
 * зона выигрыша: «живота» −1 → «живо» находит голову «живот» (5).
 * Детерминизм: итерация aliasMetadata (вставка), removeLens [1,2,3] фиксированы.
 */
function buildPhraseHeadIndex(
    aliasMetadata: Map<string, { class?: ConceptClass; synonyms?: string[]; domain?: string | string[]; parents?: string[]; source?: 'llm' }> | undefined,
    synonymForwardMap: Map<string, string> | undefined,
): Map<string, PhraseHeadEntry[]> {
    const index = new Map<string, PhraseHeadEntry[]>();
    if (!aliasMetadata) return index;
    // Сбор голов + множества классов по каждой голове.
    const byHead = new Map<string, { classes: Set<ConceptClass>; phrases: string[] }>();
    for (const [key, meta] of aliasMetadata.entries()) {
        if (!meta || !meta.class) continue;
        if (!isMultiWordKeyLocal(key)) continue; // [HOTFIX v1.2.1: локальная копия, см. выше]
        if (!/[а-яё]/i.test(key)) continue;
        let head: string | null = null;
        for (const w of key.toLowerCase().split(/[\s-]+/)) {
            if (!w || w.length <= 3) continue;
            if (isStop(w)) continue;
            if (!/[а-яё]/i.test(w)) continue;
            let adj = false;
            for (const entry of RU_ADJ_FINALS) {
                const fin = entry[0];
                if (w.length - fin.length >= 3 && w.endsWith(fin)) { adj = true; break; }
            }
            if (adj) continue;
            head = w;
            break;
        }
        if (!head) continue;
        let rec = byHead.get(head);
        if (!rec) { rec = { classes: new Set(), phrases: [] }; byHead.set(head, rec); }
        rec.classes.add(meta.class);
        rec.phrases.push(key);
    }
    // Guard'ы G1/G2 + индексация под стемами −1/−2/−3 (как buildStemPrefixIndex).
    for (const [head, rec] of byHead.entries()) {
        if (rec.classes.size !== 1) continue;
        if (aliasMetadata.has(head)) continue;
        if (synonymForwardMap && synonymForwardMap.has(head)) continue;
        if (ANATOMY_INDICATORS.has(head)) continue;
        if (COMMON_GENERIC_WORDS.has(head)) continue;
        const stem2 = head.slice(0, -2);
        if (stem2.length >= 4 && COMMON_GENERIC_STEMS.has(stem2)) continue;
        if (SUBSUBJECT_TERMS.has(head)) continue;
        let morphoHit = false;
        for (const re of NOSOLOGY_SUFFIXES) { if (re.test(head)) { morphoHit = true; break; } }
        if (!morphoHit && head.length >= 5) {
            for (const re of DRUG_SUFFIXES) { if (re.test(head)) { morphoHit = true; break; } }
        }
        if (morphoHit) continue;
        const cls = rec.classes.values().next().value as ConceptClass;
        for (const removeLen of [1, 2, 3]) {
            if (head.length - removeLen < 4) continue;
            const stem = head.slice(0, -removeLen);
            let bucket = index.get(stem);
            if (!bucket) { bucket = []; index.set(stem, bucket); }
            if (!bucket.some(e => e.head === head)) {
                bucket.push({ head, class: cls, phrases: rec.phrases.slice() });
            }
        }
    }
    return index;
}

// [HOTFIX 8.2 / DICT-FIRST] Категория medical-translations.json → класс
// концепта. Используется, когда у записи нет явного поля `class` (или оно
// невалидно): словарь остаётся источником классификации, запись не
// деградирует до 'generic' (вес 0.5, isMain=false — теряла и thematic-буст,
// и weighted coverage).
const DICTIONARY_CATEGORY_CLASS: Record<string, ConceptClass> = {
    // RU-категории (реальный словарь пользователя)
    'нозологии': 'nosology',
    'препараты': 'drug',
    'анатомия': 'anatomy',
    'процедуры': 'procedure',
    'биохимия': 'laboratory',
    'subsubjects': 'subsubject',
    'виды': 'species',
    // EN-эквиваленты (англоязычные заголовки категорий)
    'nosology': 'nosology',
    'nosologies': 'nosology',
    'drugs': 'drug',
    'medications': 'drug',
    'anatomy': 'anatomy',
    'procedures': 'procedure',
    'biochemistry': 'laboratory',
    'species': 'species',
};

const VALID_CONCEPT_CLASSES: ReadonlySet<string> = new Set(Object.keys(CLASS_WEIGHTS));

/** Split both old and new glossary entries without rewriting the user's file. */
function dictionaryAliasRoles(
    term: string, aliases: readonly string[], synonyms: readonly string[] = [],
    retrievalAliases: readonly string[] = [],
): { aliases: string[]; synonyms: string[]; retrievalAliases?: string[] } {
    const key = (value: string) => value.toLowerCase().trim().replace(/\s+/gu, ' ');
    // Legacy glossary rows put these broad terms in synonyms or aliases.
    // Keep the curated discovery terms when a user glossary overrides synonyms.
    const curated = FALLBACK_MEDICAL_TRANSLATIONS_V2[term]?.retrievalAliases ?? [];
    const discovery = new Set([...curated, ...retrievalAliases].map(key).filter(Boolean));
    const exact = term === 'аденома гепатоидной железы' ? [...aliases, 'perianal gland adenoma'] : aliases;
    return {
        aliases: [...new Set(exact.filter(alias => !discovery.has(key(alias))))],
        synonyms: synonyms.filter(alias => !discovery.has(key(alias))),
        retrievalAliases: discovery.size ? [...discovery] : undefined,
    };
}

/**
 * [HOTFIX 8.2 / DICT-FIRST-1] Разрешить класс словарной записи:
 *   1. явное поле `class` (валидное значение ConceptClass — регистронезависимо);
 *   2. подсказка категории словаря («Препараты» → drug);
 *   3. 'generic' (последний fallback, только для неизвестных категорий).
 */
function resolveDictionaryClass(rawClass: unknown, category: string): ConceptClass {
    if (typeof rawClass === 'string') {
        const c = rawClass.toLowerCase().trim();
        if (VALID_CONCEPT_CLASSES.has(c)) return c as ConceptClass;
    }
    const hint = DICTIONARY_CATEGORY_CLASS[category.toLowerCase().trim()];
    if (hint) return hint;
    return 'generic';
}

export async function loadTranslationsFile(
    app: App,
    translationsFilePath: string,
    state: AliasState,
): Promise<void> {
    // [STAGE 1.1 HOTFIX] Defensive init — гарантировать наличие всех полей
    ensureAliasStateFields(state);

    // [FAST PATH] Already loaded — instant return.
    if (state.aliasCacheLoaded) return;

    // [PR-14 FIX C-BUG-2 / BUG-G2-1 FIX] Promise-dedup: проверять _aliasLoadPromise
    // ПЕРЕД aliasCacheLoaded. Раньше aliasCacheLoaded=true ставилось ДО async read
    // внутри IIFE → concurrent caller видел aliasCacheLoaded=true (стр. выше) и
    // возвращался с только FALLBACK_V2. Теперь: проверка inflight ПЕРВЫМ,
    // aliasCacheLoaded — ВТОРЫМ (после завершения IIFE).
    const inflight = (state as any)._aliasLoadPromise as Promise<void> | undefined;
    if (inflight) return inflight;

    // [Phase 9 / v24] Capture generation before any async work — if
    // invalidateAliasCache fires during the build (clearing maps mid-flight),
    // myGen will differ from state._aliasCacheGen at commit time, and we
    // abort instead of writing into half-cleared maps + setting aliasCacheLoaded = true.
    const myGen = state._aliasCacheGen ?? 0;

    // [DOMAIN-BOOST / LOOP-FIX] Создаём Promise, который выполнится когда JSON будет загружен.
    //
    // КРИТИЧНО: _aliasLoadPromise присваивается СИНХРОННО сразу после создания IIFE.
    // Раньше присваивание шло ПОСЛЕ IIFE declaration, что давало окно между
    // созданием Promise и его присвоением в state._aliasLoadPromise. В это окно
    // concurrent caller (например, BodySearchCache.ensureDictionarySet) не видел
    // inflight promise → запускал ВТОРОЙ IIFE → оба грузили JSON параллельно,
    // создавая race condition и потенциально бесконечный loop при ошибке.
    //
    // Решение: объявляем promise переменную, присваиваем IIFE синхронно,
    // НЕМЕДЛЕННО регистрируем в state._aliasLoadPromise, и только потом await'им.
    // Теперь concurrent callers видят inflight и возвращают его (один IIFE на всех).
    let loadPromise: Promise<void>;

    // [DOMAIN-BOOST] Shared JSON-processing function — используется ОБЕИМИ path
    // (main TFile path и adapter fallback path).
    //
    // Раньше adapter path не парсил _domains секцию и не сохранял domain field
    // per term → domainRegistry оставался пустым → UI показывал "registry пуст".
    // Теперь обе ветки используют одну и ту же функцию для консистентности.
    const processParsedJson = (parsed: any) => {
        // [DOMAIN v3] Parse _domains section into domainRegistry (FIRST — before terms).
        if (parsed._domains && typeof parsed._domains === 'object') {
            for (const [domainKey, domainDef] of Object.entries(parsed._domains as Record<string, any>)) {
                if (typeof domainDef !== 'object' || domainDef === null) continue;
                state.domainRegistry!.set(domainKey, {
                    tags: Array.isArray(domainDef.tags) ? domainDef.tags : [],
                    chapterPatterns: Array.isArray(domainDef.chapterPatterns) ? domainDef.chapterPatterns : [],
                    description: typeof domainDef.description === 'string' ? domainDef.description : undefined,
                });
            }
            DebugLogger.lib?.info?.('[DOMAIN] domainRegistry loaded', {
                domains: state.domainRegistry.size,
                keys: Array.from(state.domainRegistry.keys()).slice(0, 10),
            });
        }

        for (const [category, items] of Object.entries(parsed)) {
            if (category.startsWith('_')) continue;  // skip _meta, _domains
            if (typeof items !== 'object' || items === null) continue;

            for (const [term, rawValue] of Object.entries(items as Record<string, any>)) {
                const lower = term.toLowerCase().trim();
                if (!lower) continue;

                // V1 (legacy): rawValue — массив строк
                if (Array.isArray(rawValue)) {
                    const cleanAliases = rawValue
                        .map((a: any) => String(a).toLowerCase().trim())
                        .filter((a: string) => a.length > 0);
                    const role = dictionaryAliasRoles(lower, cleanAliases);
                    if (cleanAliases.length > 0) {
                        state.aliasCache.set(lower, role.aliases);
                        const old = state.aliasMetadata!.get(lower);
                        if (old && role.retrievalAliases) {
                            state.aliasMetadata!.set(lower, { ...old, retrievalAliases: role.retrievalAliases });
                        } else if (!old) {
                            // [HOTFIX 8.2 / DICT-FIRST-1] V1-запись без класса:
                            // подсказка категории вместо 'generic'.
                            state.aliasMetadata!.set(lower, {
                                class: resolveDictionaryClass(undefined, category),
                                abbreviations: abbreviationAliases([term, ...rawValue.filter(alias => role.aliases.includes(String(alias).toLowerCase().trim()))]),
                                retrievalAliases: role.retrievalAliases,
                            });
                        }
                    }
                    continue;
                }

                // V2/v3: structured dictionary entry.
                if (typeof rawValue === 'object' && rawValue !== null) {
                    const strings = (value: unknown): string[] => Array.isArray(value)
                        ? value.filter((a): a is string => typeof a === 'string' && !!a.trim()) : [];
                    const rawAliases = strings(rawValue.aliases);
                    const { aliases, synonyms, retrievalAliases } = dictionaryAliasRoles(lower,
                        rawAliases.map(a => a.toLowerCase().trim()), strings(rawValue.synonyms), strings(rawValue.retrievalAliases));
                    for (const alias of retrievalAliases ?? []) {
                        // The fallback entry may have registered an alias before
                        // the user classified it as discovery-only.
                        if (state.synonymForwardMap!.get(alias) === lower) state.synonymForwardMap!.delete(alias);
                    }

                    // [HOTFIX 8.2 / DICT-FIRST-2] Записи БЕЗ aliases больше НЕ
                    // выбрасываются целиком. Раньше `if (aliases.length === 0)
                    // continue;` молча выкидывал термин из словаря: ни class, ни
                    // synonyms не попадали в aliasMetadata → Tier 1 не видел
                    // термин ВООБЩЕ, классификация падала в морфологию/Tier 6.
                    // Теперь термин регистрируется со своим class и synonyms;
                    // aliases=[] — валидное «EN-переводов нет».
                    if (rawAliases.length > 0 || aliases.length > 0) {
                        state.aliasCache.set(lower, aliases);
                    } else {
                        const previous = state.aliasCache.get(lower) ?? [];
                        state.aliasCache.set(lower, dictionaryAliasRoles(lower, previous, [], retrievalAliases).aliases);
                    }

                    // [DOMAIN v3] domain can be string or string[] (multi-domain).
                    // domainTags/domainChapterPatterns resolved from domainRegistry.
                    const domainRaw = rawValue.domain;
                    const domain = typeof domainRaw === 'string'
                        ? domainRaw
                        : (Array.isArray(domainRaw) ? domainRaw : undefined);
                    // [HOTFIX 8.2 / DICT-FIRST-1] Словарь — первый источник
                    // классификации: явное поле class → подсказка категории →
                    // 'generic'. Категории словаря однозначны («Препараты»→drug),
                    // поэтому запись без явного/валидного class больше НЕ
                    // деградирует до 'generic' (вес 0.5, isMain=false).
                    state.aliasMetadata!.set(lower, {
                        class: resolveDictionaryClass(rawValue.class, category),
                        abbreviations: Array.isArray(rawValue.abbreviations)
                            ? rawValue.abbreviations.filter((a: unknown): a is string => typeof a === 'string').map((a: string) => a.toLowerCase().trim()).filter(Boolean)
                            : abbreviationAliases([term, ...rawAliases.filter(alias => aliases.includes(alias.toLowerCase().trim())), ...synonyms]),
                        synonyms: Array.isArray(rawValue.synonyms) ? synonyms : undefined,
                        retrievalAliases,
                        domain,
                        parents: Array.isArray(rawValue.parents) ? rawValue.parents : undefined,
                    });

                    // Построить synonym forward map
                    for (const syn of synonyms) {
                        state.synonymForwardMap!.set(
                            String(syn).toLowerCase().trim(),
                            lower
                        );
                    }
                    // [HOTFIX 8.2 / DICT-FIRST-4] EN-aliases регистрируются как
                    // синонимы канонического термина: одиночный EN-токен
                    // ('prednisolone') классифицируется Tier 1b по словарю
                    // (canonical → class), а не падает в морфологию/Tier 6.
                    // Пользовательский JSON пишет БЕЗ guard — перезаписывает
                    // FALLBACK-регистрации тех же алиасов.
                    for (const alias of aliases) {
                        if (alias !== lower) {
                            state.synonymForwardMap!.set(alias, lower);
                        }
                    }
                }
            }
        }

        state.bilingualReverseMap = null;
    };

    loadPromise = (async () => {
    // [P0-FIX-30] Загружаем FALLBACK_V2 как baseline.
    for (const [term, entry] of Object.entries(FALLBACK_MEDICAL_TRANSLATIONS_V2)) {
        const lower = term.toLowerCase().trim();
        if (!state.aliasCache.has(lower)) {
            state.aliasCache.set(lower, entry.aliases);
            state.aliasMetadata!.set(lower, {
                class: entry.class ?? 'generic',
                abbreviations: abbreviationAliases([term, ...entry.aliases, ...(entry.synonyms ?? [])]),
                synonyms: entry.synonyms,
                retrievalAliases: entry.retrievalAliases,
                // [DOMAIN v3] domain (string | string[]) + parents (optional override).
                // domainTags/domainChapterPatterns resolved from domainRegistry.
                domain: (entry as any).domain,
                parents: (entry as any).parents,
            });
            // Построить synonym forward map
            for (const syn of entry.synonyms ?? []) {
                state.synonymForwardMap!.set(syn.toLowerCase().trim(), lower);
            }
            // [HOTFIX 8.2 / DICT-FIRST-4] EN-aliases → synonymForwardMap и для
            // FALLBACK-словаря (с guard: пользовательский JSON ниже перезапишет
            // совпадающие алиасы своим каноническим термином).
            for (const alias of entry.aliases) {
                const al = alias.toLowerCase().trim();
                if (al && al !== lower && !state.synonymForwardMap!.has(al)) {
                    state.synonymForwardMap!.set(al, lower);
                }
            }
        }
    }

    // [BUG-G2-1 FIX] aliasCacheLoaded переносится в КОНЕЦ IIFE (после async read).
    // Раньше стоял ЗДЕСЬ (до async read) → concurrent caller видел true и
    // возвращался с только FALLBACK_V2.

    try {
        const file = app.vault.getAbstractFileByPath(translationsFilePath);

        if (file instanceof TFile) {
            const content = await app.vault.read(file);
            const parsed = JSON.parse(content);

            // [DIAGNOSTIC] Log JSON load
            DebugLogger.lib?.info?.('loadTranslationsFile: JSON file found and parsed', {
                path: translationsFilePath,
                contentLength: content.length,
                categories: Object.keys(parsed).filter(k => !k.startsWith('_')),
            });

            // [DOMAIN-BOOST] Используем shared processParsedJson для консистентности
            // с adapter path. Раньше здесь был inline-код, который парсил _domains
            // и сохранял domain field per term — но adapter path этого не делал.
            processParsedJson(parsed);

            // [DIAGNOSTIC] Verify key terms loaded
            DebugLogger.lib?.info?.('loadTranslationsFile: JSON loaded successfully', {
                path: translationsFilePath,
                cacheSize: state.aliasCache.size,
                domainRegistrySize: state.domainRegistry?.size ?? 0,
                дозировка: state.aliasCache.get('дозировка'),
                циклоспорин: state.aliasCache.get('циклоспорин'),
                собаки: state.aliasCache.get('собаки'),
            });
        } else {
            // [HOTFIX] getAbstractFileByPath returns null for files in .obsidian/plugins/
            // because Obsidian doesn't index those paths. Try adapter directly.
            const exists = await app.vault.adapter.exists(translationsFilePath);
            if (exists) {
                DebugLogger.lib?.info?.('loadTranslationsFile: file found via adapter (not indexed by vault)', {
                    path: translationsFilePath,
                });
                const content = await app.vault.adapter.read(translationsFilePath);
                const parsed = JSON.parse(content);

                DebugLogger.lib?.info?.('loadTranslationsFile: JSON parsed via adapter', {
                    path: translationsFilePath,
                    contentLength: content.length,
                    categories: Object.keys(parsed).filter(k => k !== '_meta'),
                });

                // [DOMAIN-BOOST] Используем shared processParsedJson — теперь adapter path
                // тоже парсит _domains секцию и сохраняет domain field per term.
                // Раньше adapter path не делал этого → domainRegistry оставался пустым,
                // даже если medical-translations.json был валиден.
                processParsedJson(parsed);

                DebugLogger.lib?.info?.('loadTranslationsFile: JSON loaded via adapter', {
                    path: translationsFilePath,
                    cacheSize: state.aliasCache.size,
                    domainRegistrySize: state.domainRegistry?.size ?? 0,
                });
            } else {
                // [DIAGNOSTIC] File not found
                DebugLogger.lib?.warn?.('loadTranslationsFile: JSON file NOT found at path', {
                    path: translationsFilePath,
                    fileExists: !!file,
                    adapterExists: false,
                });

                // Файл не существует — создать дефолтный
                DebugLogger.lib?.warn?.('loadTranslationsFile: creating default file', {
                    path: translationsFilePath,
                });
                await createDefaultTranslationsFile(app, translationsFilePath, state);
            }
        }
    } catch (e) {
        DebugLogger.lib?.warn?.('loadTranslationsFile: JSON load failed, using FALLBACK only', {
            error: e instanceof Error ? e.message : String(e),
            path: translationsFilePath,
        });
    }
    // [BUG-G2-1 FIX] aliasCacheLoaded = true ТОЛЬКО после завершения async read.
    // Теперь concurrent callers через _aliasLoadPromise дождутся полного load.
    // [Phase 9 / v24] Invalidated mid-flight — abort, don't commit stale data.
    if (myGen !== state._aliasCacheGen) {
        DebugLogger.lib?.warn?.('loadTranslationsFile: gen mismatch — aborting commit (invalidated mid-flight)', {
            myGen,
            currentGen: state._aliasCacheGen,
        });
        return;
    }
    // [SPRINT-4.2] Build stemPrefixIndex from aliasMetadata — O(1) stem-lookup
    // replaces O(N) scans in ConceptClassifier Tier 1c/4d and expandBilingualTokens.
    state.stemPrefixIndex = buildStemPrefixIndex(state.aliasMetadata);
    // [WAVE-1 / FS2] Синонимный стем-индекс — рядом с key-индексом, тот же
    // жизненный цикл (сборка на коммите загрузки; gen-механика Phase 9/v24
    // отменяет полузавершённые сборки, invalidateAliasCache очищает поле).
    state.synonymStemIndex = buildSynonymStemIndex(state.aliasMetadata);
    // [WAVE-3 / G4-phraseHead] Индекс голов фразовых ключей — тот же
    // жизненный цикл (сборка на коммите загрузки; gen-механика Phase 9/v24
    // отменяет полузавершённые сборки, invalidateAliasCache очищает поле).
    state.phraseHeadIndex = buildPhraseHeadIndex(state.aliasMetadata, state.synonymForwardMap);
    state.aliasCacheLoaded = true;
    DebugLogger.lib?.info?.('loadTranslationsFile: load complete — aliasCacheLoaded=true', {
        cacheSize: state.aliasCache.size,
        domainRegistrySize: state.domainRegistry?.size ?? 0,
        aliasMetadataSize: state.aliasMetadata?.size ?? 0,
    });
    })();

    // [LOOP-FIX] Регистрируем promise СИНХРОННО после создания IIFE.
    // Это закрывает race condition: concurrent caller, который зайдёт в
    // loadTranslationsFile в момент между созданием IIFE и этим присваиванием,
    // увидит _aliasLoadPromise === undefined и запустит ВТОРОЙ IIFE.
    // С этим fix'ом — он увидит inflight promise и вернёт его (один IIFE на всех).
    (state as any)._aliasLoadPromise = loadPromise;

    try {
        await loadPromise;
    } finally {
        // Очищаем in-flight promise — aliasCacheLoaded=true теперь единственный guard.
        (state as any)._aliasLoadPromise = undefined;
    }
}

/**
 * [STAGE 1] Создать дефолтный medical-translations.json в V2 формате.
 */
export async function createDefaultTranslationsFile(
    app: App,
    translationsFilePath: string,
    state: AliasState,
): Promise<void> {
    // [STAGE 1.1 HOTFIX] Defensive init
    ensureAliasStateFields(state);

    try {
        const dir = translationsFilePath.substring(0, translationsFilePath.lastIndexOf('/'));
        // [HOTFIX] Используем adapter вместо getAbstractFileByPath — .obsidian/ не индексируется vault
        if (dir) {
            const dirExists = await app.vault.adapter.exists(dir);
            if (!dirExists) {
                try { await app.vault.adapter.mkdir(dir); } catch { /* may already exist */ }
            }
        }

        // Группировать FALLBACK_V2 по классам для удобного просмотра
        const grouped: Record<string, Record<string, AliasEntry>> = {
            'Нозологии': {},
            'Препараты': {},
            'Анатомия': {},
            'Процедуры': {},
        };

        for (const [term, entry] of Object.entries(FALLBACK_MEDICAL_TRANSLATIONS_V2)) {
            const category = entry.class === 'nosology' ? 'Нозологии'
                : entry.class === 'drug' ? 'Препараты'
                : entry.class === 'anatomy' ? 'Анатомия'
                : entry.class === 'procedure' ? 'Процедуры'
                : entry.class === 'laboratory' ? 'Лабораторные показатели'  // [LAB-CLASS]
                : 'Прочее';
            if (!grouped[category]) grouped[category] = {};
            grouped[category][term] = entry;
        }

        const defaultContent = {
            _meta: {
                description: 'Словарь медицинских переводов для Library Retriever (V2 format)',
                // [Q3 FIX 2026-09-21] Поле version убрано: его никто не читал
                // (парсер пропускает _-секции), а фактическая «версия» словаря —
                // content-hash cyrb53 (dictionaryVersion в BodySearchCache).
                // Остальные поля _meta — документация для человека, редактирующего
                // файл; кодом не читаются.
                format: 'Each entry: { "aliases": [EN...], "class": "nosology|drug|anatomy|procedure|subsubject|species|generic", "synonyms": [equivalent names], "retrievalAliases": [discovery terms] }',
                note: 'Плагин создаёт этот файл автоматически. Пользователь может расширять его. class поле используется для weighted scoring.',
                classes: {
                    nosology: 'Конкретная болезнь (мастоцитома, лимфома) — weight 3.0',
                    drug: 'Конкретный препарат (преднизолон) — weight 3.0',
                    anatomy: 'Анатомическая локализация (аорта) — weight 2.0',
                    procedure: 'Процедура/метод (биопсия) — weight 2.0',
                    subsubject: 'Аспект/секция (дозировка) — weight 1.5',
                    species: 'Вид (кошки) — weight 1.0',
                    generic: 'Прочие термины — weight 0.5',
                },
            },
            ...grouped,
        };

        const jsonContent = JSON.stringify(defaultContent, null, 2);
        // [HOTFIX] Используем adapter.write вместо vault.create — .obsidian/ не индексируется vault
        await app.vault.adapter.write(translationsFilePath, jsonContent);

        // aliasCache + aliasMetadata уже заполнены из FALLBACK выше
    } catch (e) {
        DebugLogger.lib?.debug?.('createDefaultTranslationsFile failed', {
            error: e instanceof Error ? e.message : String(e),
        });
    }
}

/**
 * [STAGE 1] Сохранить LLM-generated alias в JSON файл (V2 format).
 *
 * [Q3 FIX 2026-09-21] Merge-семантика вместо слепой перезаписи:
 *   1) термин уже есть в кураторской секции — LLM-копия НЕ создаётся
 *      (иначе processParsedJson при загрузке, идя по порядку JSON,
 *      перезаписал бы кураторский класс записью из 'LLM-generated');
 *   2) при записи без явного classField прежний валидный class записи
 *      сохраняется — 'generic' больше не затирает осмысленный класс.
 * LLM-алиасы при пропуске persist остаются доступны в сессионном кеше.
 * Non-fatal: errors suppressed.
 */
export async function saveAliasToFile(
    app: App,
    translationsFilePath: string,
    term: string,
    aliases: string[],
    classField?: ConceptClass,
): Promise<void> {
    try {
        // [HOTFIX] Используем adapter вместо getAbstractFileByPath/vault.read/vault.modify
        // .obsidian/plugins/ не индексируется vault abstraction.
        const exists = await app.vault.adapter.exists(translationsFilePath);
        if (!exists) return;

        const content = await app.vault.adapter.read(translationsFilePath);
        const parsed = JSON.parse(content);

        // [Q3 FIX / MERGE-1] Кураторская запись термина уже есть — не создавать
        // конкурирующую LLM-копию (иначе она перезапишет класс при следующей
        // загрузке — aliasMetadata.set в processParsedJson безусловен).
        const termLower = term.toLowerCase().trim();
        for (const [category, items] of Object.entries(parsed)) {
            if (category.startsWith('_') || category === 'LLM-generated') continue;
            if (!items || typeof items !== 'object') continue;
            if (Object.keys(items).some((k) => String(k).toLowerCase().trim() === termLower)) {
                DebugLogger.lib?.info?.('saveAliasToFile: term already in curator section — LLM write skipped', {
                    term, category,
                });
                return;
            }
        }

        if (!parsed['LLM-generated']) parsed['LLM-generated'] = {};

        // [Q3 FIX / MERGE-2] Не писать 'generic' поверх валидного класса.
        const existingEntry = parsed['LLM-generated'][term];
        const existingClass = (existingEntry && typeof existingEntry === 'object'
            && typeof existingEntry.class === 'string' && existingEntry.class !== 'generic')
            ? existingEntry.class : undefined;
        parsed['LLM-generated'][term] = {
            aliases: aliases,
            class: classField ?? existingClass ?? 'generic',
        };

        const jsonContent = JSON.stringify(parsed, null, 2);
        await app.vault.adapter.write(translationsFilePath, jsonContent);
    } catch (e) {
        DebugLogger.lib?.debug?.('saveAliasToFile: non-fatal error suppressed', {
            error: e instanceof Error ? e.message : String(e),
        });
    }
}

/**
 * Сгенерировать английские aliases для русского термина.
 *
 * [STAGE 1.1 HOTFIX] Defensive init через ensureAliasStateFields().
 *
 * @returns Массив английских aliases (может быть пустым)
 */
export async function generateEnglishAliases(
    app: App,
    plugin: NoteAIAssistantPlugin,
    translationsFilePath: string,
    state: AliasState,
    term: string,
): Promise<string[]> {
    // [STAGE 1.1 HOTFIX] Defensive init
    ensureAliasStateFields(state);

    const tl = term.toLowerCase().trim();
    if (!tl || tl.length < 3) return [];

    const cached = state.aliasCache.get(tl);
    if (cached && cached.length > 0) return cached;

    // [N5 FIX / ВОЛНА 6] Fuzzy-ветвь УДАЛЕНА (могила).
    // Было (до волны 6): промах по кешу → донор из aliasCache с общим
    // префиксом max(5, ⌊len·2/3⌋) и разницей длин ≤3; у НОВОГО терма
    // tlMeta = aliasMetadata.get(tl) === undefined → LS-M3-guard «классы
    // должны совпасть» не срабатывал НИКОГДА (требует оба класса); первый
    // совпавший донор побеждал, и результат кэшировался ДО КОНЦА СЕССИИ —
    // LLM даже не вызывался. Прогон V2 на словаре аудита: 8/10 отравлений
    // (лимфома→алиасы лимфоцита, гепатит→гепатоцита, …); смежно S4/L-40
    // (та же ветвь не сбрасывала bilingualReverseMap — закрыто транзитивно:
    // ветви больше нет). Мусорные алиасы хуже их отсутствия: termPages/
    // coverage/билингвальный поиск бустятся нерелевантными словами.
    // Теперь: промах по кешу → ТОЛЬКО LLM (ниже). Осознанный размен: при
    // недоступном LLM/лимите словарные промахи остаются без EN-форм (RU-поиск
    // по ним всё равно работает); +1 LLM-вызов на уникальный промах (кэш
    // результата LLM-ветви). Условия восстановления (ВП-11): сначала
    // классифицировать новый терм (classifyConceptSync) и требовать совпадение
    // класса с донором — цепочка опирается на дефектный Tier 1c (N8.2,
    // волна 7), поэтому возврат — только после его фикса и по данным трафика.

    // LLM вызов
    const aiEngine = (plugin as any).aiEngine;
    if (!aiEngine?.processText) return [];

    const utilityModel = plugin.utilityModel();
    try {
        const systemPrompt =
            'You are a veterinary pathology translator. ' +
            'Translate the Russian medical/veterinary term to English. ' +
            'Return ONLY English synonyms and translations, one per line. ' +
            'No explanations, no numbering, no markdown formatting. ' +
            'Include both common names and Latin/scientific terms if applicable. ' +
            'Maximum 5 translations.';

        const response = await aiEngine.processText(
            systemPrompt,
            `Translate: ${term}`,
            undefined,
            utilityModel.model || undefined,
            utilityModel.provider || undefined,
            { temperature: 0.1, reasoningEnabled: false }
        );

        const aliases = (response || '')
            .split('\n')
            .map(s => s.trim().toLowerCase())
            .filter(s => s.length >= 3 && s.length <= 100)
            .filter(s => !/^(translation|перевод|answer|ответ|here|вот|это|the|a|an)\b/i.test(s))
            .filter(s => !/[а-яё]/i.test(s))
            .filter((s, i, arr) => arr.indexOf(s) === i)
            .slice(0, 5);

        state.aliasCache.set(tl, aliases);
        // [HOTFIX WARM-POISON / T1-решётка 2026-09-19] БЫЛО: { class: 'generic' }.
        // Tier 1a (classifyByDictionary) читает aliasMetadata.get(tl).class как
        // словарную истину → после первого LLM-перевода термина его класс
        // «замораживался» в generic → концепт отбрасывался Stage 3 Pass 2
        // (Pass 1 непуст) во ВСЕХ последующих запросах сессии с этим токеном.
        // Механизм тёплой деградации golden-набора (comb-5 «норма температуры
        // кошки»: [норма 3, температура 3, кошки 2] → [кошки]; kind-1: 7 → 3
        // концепта; решётка T1: деградация во всех 4 ячейках, переживает
        // cold-инвалидаторы и bodySearchCacheEnabled=false — живёт именно здесь).
        // Теперь: маркер source:'llm' БЕЗ class — Tier 1a пропускает запись
        // (meta?.class falsy), классификация идёт по Tier 2–6 как до LLM;
        // сами алиасы по-прежнему в aliasCache и работают в Stage 3 terms.
        if (!state.aliasMetadata!.has(tl)) {
            state.aliasMetadata!.set(tl, { source: 'llm' });
        }
        // [PR-10 FIX C-BUG-1] НЕ пишем LLM-generated aliases в JSON автоматически.
        // LLM (даже при temperature=0.1) недетерминирован — один и тот же термин
        // может получить разные aliases в разные моменты → разные search terms →
        // разные списки глав для идентичного запроса. Persist в JSON должен быть
        // явным (через EnrichReviewModal), не автоматическим.
        //
        // Aliases кешируются в state.aliasCache на сессию — этого достаточно
        // для текущего запроса и follow-up.
        //
        // Дополнительно: помечаем bilingualReverseMap как stale (C-BUG-3 fix) —
        // следующий expandBilingualTokens перестроит её с новыми aliases.
        state.bilingualReverseMap = null;
        DebugLogger.lib?.info?.('LLM aliases generated (NOT persisted to JSON — use EnrichReviewModal to save)', {
            term: tl, aliasesCount: aliases.length, aliases: aliases.slice(0, 5),
        });
        return aliases;
    } catch (e) {
        return [];
    }
}

// ============================================================================
//  [STAGE 1] Backward compat: FALLBACK_MEDICAL_TRANSLATIONS (V1 format)
// ============================================================================

/**
 * [LEGACY] V1 format FALLBACK_MEDICAL_TRANSLATIONS — для backward compat.
 *
 * Возвращает V2 entries как string[] (без class/synonyms).
 * Используется старым кодом, который ожидает Record<string, string[]>.
 *
 * Новый код должен использовать FALLBACK_MEDICAL_TRANSLATIONS_V2 напрямую.
 */
export const FALLBACK_MEDICAL_TRANSLATIONS: Record<string, string[]> = (() => {
    const v1: Record<string, string[]> = {};
    for (const [term, entry] of Object.entries(FALLBACK_MEDICAL_TRANSLATIONS_V2)) {
        v1[term] = entry.aliases;
    }
    return v1;
})();

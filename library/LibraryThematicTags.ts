import type { ConceptClass } from './LibraryAliasDictionary';

/**
 * Тематические теги: сопоставление классов/доменов концептов запроса с тегами
 * книги и расчёт множителей thematic-буста.
 *
 * Потребители:
 *   • LibraryCandidateCollector — теги доменов собираются один раз на
 *     collectCandidates, буст применяется в collectBuildOneCandidate;
 *   • LibraryExtendedPass — тот же буст для кандидатов расширенного пасса;
 *   • LibraryDomainIndex.buildDomainChaptersCache — getEffectiveDomainTags
 *     задаёт scope domain-поиска по body (единый источник тегов домена);
 *   • ThematicBookBoostSection (настройки) — редакторы class-тегов, слайдеры
 *     бустов и живой превью значений.
 *
 * Два ортогональных сигнала матча:
 *   - class: классы main-концептов → предпочитаемые теги CLASS_TAG_MAPPING
 *     (или override settings.customClassTagMapping);
 *   - domain: домены main-концептов → теги из _domains-секции
 *     medical-translations.json (domainRegistry в AliasState).
 * Domain-сигнал более специфичен: домен приписан в JSON явно, а класс
 * выводится из морфологии (ConceptClassifier; финальный Tier 6 по умолчанию
 * даёт nosology и может ошибаться на неизвестных терминах).
 *
 * Нозология ниже — только ОБЩИЕ патологические теги; специфичные
 * подкатегории (онкология, инфекции, дерматология, …) покрываются
 * domain-матчингом и здесь не дублируются: иначе «панкреатит» (домен
 * gastroenterology) матчил бы книгу «Онкология» по общему class-тегу, а
 * книга с тегом онкологии при домене oncology получает сигнал только от
 * domain-матча.
 */
export const CLASS_TAG_MAPPING: Record<ConceptClass, string[]> = {
    drug: ['фармакология', 'pharmacology', 'препараты', 'drugs', 'лекарства',
           'фармакотерапия', 'фармакология и токсикология'],
    // Только ОБЩИЕ патологические теги: специфичные подкатегории (онкология,
    // инфекции, дерматология, …) покрываются domain-матчингом (matchBookTags с
    // domainTags) — не дублировать их здесь.
    nosology: ['патология', 'pathology', 'болезни', 'diseases',
               'патологическая анатомия', 'внутренние болезни',
               'внутренняя медицина', 'internal medicine'],
    anatomy: ['анатомия', 'anatomy', 'гистология', 'histology'],
    procedure: ['процедуры', 'methods', 'диагностика', 'diagnostics',
                'клиническая патология', 'clinical pathology'],
    species: ['кошки', 'собаки', 'виды', 'feline', 'canine',
              'мелкие животные', 'small animal'],
    subsubject: [],
    generic: [],
    entity: [],
    laboratory: ['лаборатория', 'laboratory', 'биохимия', 'biochemistry',
                 'гематология', 'hematology', 'анализы', 'лабораторные исследования',
                 'clinical pathology', 'клиническая патология'],
};

/**
 * Эффективное отображение class→теги: CLASS_TAG_MAPPING + пользовательский
 * override (settings.customClassTagMapping). Запись для класса ЗАМЕНЯЕТ
 * дефолт целиком (не дополняет); пустые/не-массивные записи игнорируются —
 * дефолт остаётся.
 */
export function getEffectiveClassTagMapping(
    customMapping?: Record<string, string[]>,
): Record<ConceptClass, string[]> {
    if (!customMapping || Object.keys(customMapping).length === 0) {
        return CLASS_TAG_MAPPING;
    }
    const result: Record<string, string[]> = { ...CLASS_TAG_MAPPING };
    for (const [cls, tags] of Object.entries(customMapping)) {
        if (Array.isArray(tags) && tags.length > 0) {
            result[cls] = tags;
        }
    }
    return result as Record<ConceptClass, string[]>;
}

// ── Composition-модель буста ───────────────────────────────────────────────
//
// Итоговый множитель зависит от того, какой сигнал(ы) совпал:
//   - class only  → cfg.classBoost  (дефолт ×2.0)
//   - domain only → cfg.domainBoost (дефолт ×2.5)
//   - both        → cfg.bothBoost   (дефолт ×3.0)
//   - none        → ×1.0
// Значения резолвятся resolveThematicBoostConfig из трёх абсолютных
// множителей настроек. Константы ниже — legacy-относительные множители
// (поверх базового): напрямую бустом не являются, служат только дефолтами
// вывода domain/both из старых полей (domainBookBoost*).

/**
 * Legacy-относительный множитель domain-матча (×1.25 поверх базового).
 * В текущей модели — только дефолт вывода domainBoost в
 * resolveThematicBoostConfig (поле domainBookBoostMultiplier не задано).
 */
const DOMAIN_BOOST_MULTIPLIER = 1.25;

/**
 * Legacy-относительный множитель both-матча (×1.5 поверх базового).
 * В текущей модели — только дефолт вывода bothBoost в
 * resolveThematicBoostConfig (поле domainBookBoostBothMultiplier не задано).
 */
const DOMAIN_BOOST_BOTH_MULTIPLIER = 1.5;

/**
 * Результат матча тегов книги: какие сигналы совпали.
 *
 * matchKind:
 *   'class'  — совпали только class-теги;
 *   'domain' — только domain-теги;
 *   'both'   — оба сигнала (наивысший confidence: ортогональные сигналы сошлись);
 *   'none'   — совпадений нет.
 *
 * Множитель по matchKind вычисляет computeThematicBoostByKind.
 * matched/matchedTags — общий итог (его читают все вызыватели);
 * classMatchedTags/domainMatchedTags — подмножества по источнику сигнала
 * (трейс/диагностика).
 */
export interface TagMatchResult {
    matched: boolean;
    matchedTags: string[];
    matchKind: 'class' | 'domain' | 'both' | 'none';
    /** Теги, совпавшие по class-матчингу (подмножество matchedTags). */
    classMatchedTags: string[];
    /** Теги, совпавшие по domain-матчингу (подмножество matchedTags). */
    domainMatchedTags: string[];
}

/**
 * Матчит теги книги против предпочитаемых тегов классов main-концептов
 * и/или доменов запроса.
 *
 * Классы проверяются ВСЕ — их тег-множества объединяются (multi-class слово
 * вроде «инсулин» = drug + entity даёт объединение тегов обоих классов;
 * классы без тегов — subsubject/generic/entity по умолчанию — вклада не дают).
 *
 * При переданном domainTags дополнительно матчатся доменные теги: сигналы
 * ортогональны, оба могут сработать одновременно (matchKind='both').
 *
 * @param bookTags      теги книги из outline-заметки (регистр любой —
 *                      приводится к нижнему внутри);
 * @param mainClasses   классы mainConcepts; пустой массив — class-матч
 *                      пропускается;
 * @param customMapping override из settings.customClassTagMapping
 *                      (REPLACE-семантика на класс);
 * @param domainTags    теги доменов запроса (регистр любой); undefined/пусто —
 *                      domain-матч пропускается;
 * @returns            TagMatchResult с дискриминатором matchKind.
 */
export function matchBookTags(
    bookTags: string[],
    mainClasses: ConceptClass[],
    customMapping?: Record<string, string[]>,
    domainTags?: string[],
): TagMatchResult {
    const empty: TagMatchResult = {
        matched: false, matchedTags: [], matchKind: 'none',
        classMatchedTags: [], domainMatchedTags: [],
    };

    if (!bookTags || bookTags.length === 0) return empty;
    if ((!mainClasses || mainClasses.length === 0) && (!domainTags || domainTags.length === 0)) {
        return empty;
    }

    // Эффективное отображение классов (учитывает пользовательский override).
    const tagMapping = getEffectiveClassTagMapping(customMapping);

    // Тег-множество всех main-классов (объединение).
    const classPreferred = new Set<string>();
    if (mainClasses && mainClasses.length > 0) {
        for (const cls of mainClasses) {
            const tags = tagMapping[cls] ?? [];
            for (const tag of tags) {
                classPreferred.add(tag.trim().replace(/^#/, '').toLowerCase());
            }
        }
    }

    // Тег-множество доменов запроса.
    const domainPreferred = new Set<string>();
    if (domainTags && domainTags.length > 0) {
        for (const tag of domainTags) {
            if (tag) domainPreferred.add(tag.trim().replace(/^#/, '').toLowerCase());
        }
    }

    if (classPreferred.size === 0 && domainPreferred.size === 0) return empty;

    // Теги книги — в нижнем регистре (сравнение регистронезависимое).
    const bookTagsLower = bookTags.map(t => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean);
    const matchedTags: string[] = [];
    const classMatchedTags: string[] = [];
    const domainMatchedTags: string[] = [];

    // Сегментный матч по границе: pref === bt, pref начинается с bt+'/' или
    // bt+'-', либо bt начинается с pref+'/'. Граница сегмента защищает от
    // подстрочных ложных срабатываний («educational» не матчит «cat»).
    // Обе стороны иерархии: тег книги может быть и РОДИТЕЛЕМ предпочитаемого
    // («фармакология» покрывает pref «фармакология/антибиотики»), и ПОТОМКОМ
    // (книга с тегом «фармакология/кортикостероиды» матчится на pref
    // «фармакология») — важно для vault'ов с иерархическими тегами.
    const checkAndCollect = (preferred: Set<string>, target: string[]): void => {
        for (const pref of preferred) {
            for (const bt of bookTagsLower) {
                if (pref === bt
                    || pref.startsWith(bt + '/')
                    || pref.startsWith(bt + '-')
                    || bt.startsWith(pref + '/')) {
                    if (!matchedTags.includes(bt)) matchedTags.push(bt);
                    if (!target.includes(bt)) target.push(bt);
                }
            }
        }
    };

    if (classPreferred.size > 0) checkAndCollect(classPreferred, classMatchedTags);
    if (domainPreferred.size > 0) checkAndCollect(domainPreferred, domainMatchedTags);

    const classMatched = classMatchedTags.length > 0;
    const domainMatched = domainMatchedTags.length > 0;

    const matchKind: TagMatchResult['matchKind'] =
        classMatched && domainMatched ? 'both'
        : classMatched ? 'class'
        : domainMatched ? 'domain'
        : 'none';

    return {
        matched: matchedTags.length > 0,
        matchedTags,
        matchKind,
        classMatchedTags,
        domainMatchedTags,
    };
}

/**
 * Эффективные теги домена: registry-теги или override целиком + нормализация.
 *
 * Потребители (единый источник тегов домена для всех):
 *   • LibraryCandidateCollector — теги доменов запроса для thematic-буста
 *     (матчится matchBookTags с domainTags);
 *   • LibraryExtendedPass — то же для кандидатов расширенного пасса;
 *   • LibraryDomainIndex.buildDomainChaptersCache — какие заметки входят в
 *     scope domain-поиска по body.
 * Override: settings.customDomainTagMapping[domainKey] ЗАМЕНЯЕТ registry-теги
 * (REPLACE-семантика, как у getEffectiveClassTagMapping) — обе задачи видят
 * одни и те же эффективные теги.
 *
 * Нормализация: нижний регистр, ведущий '#' срезается. Теги домена могут
 * прийти с '#' (JSON _domains) или без '#' (frontmatter книги), а
 * matchBookTags сравнивает строки напрямую — единая форма «без '#'».
 * buildDomainChaptersCache дублирует '#'-нормализацию на своей стороне —
 * работает любая из форм.
 *
 * @param domainKey     ключ домена ('oncology', 'gastroenterology', …);
 * @param domainRegistry registry из AliasState (секция _domains JSON);
 *                      undefined → [];
 * @param customDomainTagMapping override из настроек;
 * @returns             теги в нижнем регистре без '#'; пустой массив при
 *                      неизвестном домене/отсутствии тегов; undefined не
 *                      возвращается — безопасно спредить.
 */
export function getEffectiveDomainTags(
    domainKey: string,
    domainRegistry: Map<string, { tags: string[]; chapterPatterns: string[]; description?: string }> | undefined,
    customDomainTagMapping?: Record<string, string[]>,
): string[] {
    if (!domainKey) return [];

    // Override побеждает (REPLACE-семантика — как в getEffectiveClassTagMapping).
    const custom = customDomainTagMapping?.[domainKey];
    const rawTags = Array.isArray(custom) && custom.length > 0
        ? custom
        : (domainRegistry?.get(domainKey)?.tags ?? []);

    // Нормализация: нижний регистр + срез ведущего '#'.
    return rawTags
        .map(t => (typeof t === 'string' ? t.toLowerCase().replace(/^#/, '') : ''))
        .filter(t => t.length > 0);
}

/**
 * Дефолт базового (class-only) множителя тематического буста — ×2.0.
 * В текущей модели используется только внутри resolveThematicBoostConfig
 * (дефолт legacy-базы).
 */
const THEMATIC_BOOST_MULTIPLIER = 2.0;

// ══ Composition-модель: три АБСОЛЮТНЫХ множителя ══
//
// Каждый вид матча — свой независимый множитель со своим слайдером (1.0–8.0,
// шаг 0.1, настройки ThematicBookBoostSection):
//   class-only  → thematicClassBoostMultiplier        (дефолт ×2.0)
//   domain-only → thematicDomainBoostMultiplier       (дефолт ×2.5)
//   both        → thematicDomainClassBoostMultiplier  (дефолт ×3.0)
// Потолок итога — searchEngine.domainBoostCap (дефолт 10.0, диапазон 1–10):
// верх слайдеров 8.0 — при дефолте кап не вмешивается. Применяется при
// domainPriorityMode ON (computeThematicBoostByKind).
//
// Новые поля НЕ входят в DEFAULT_SETTINGS: пока пользователь не тронул
// слайдер, значение ВЫВОДИТСЯ из legacy-полей (базовый множитель ×
// legacy-относительный множитель) — старый data.json воспроизводит прежние
// эффективные бусты; записанное поле перекрывает вывод.

/** Дефолт абсолютного class-only буста (×2.0 — уровень прежнего базового). */
export const THEMATIC_CLASS_BOOST_DEFAULT = 2.0;
/** Дефолт абсолютного domain-only буста (×2.5 = 2.0 × 1.25 legacy). */
export const THEMATIC_DOMAIN_BOOST_DEFAULT = 2.5;
/** Дефолт абсолютного both-буста (×3.0 = 2.0 × 1.5 legacy). */
export const THEMATIC_DOMAIN_CLASS_BOOST_DEFAULT = 3.0;
/** Верхняя граница слайдеров абсолютных множителей (в настройках: 1.0–8.0, шаг 0.1). */
export const THEMATIC_BOOST_SLIDER_MAX = 8.0;
/** Резолвнутая конфигурация thematic-буста (см. resolveThematicBoostConfig). */
export interface ThematicBoostConfig {
    /** Master-выключатель всего буста (settings.thematicBookBoostEnabled, дефолт true). */
    enabled: boolean;
    /** Гейт ТОЛЬКО чистого domain-матча (settings.domainBookBoostEnabled,
     *  дефолт true); на 'both' не влияет. */
    domainEnabled: boolean;
    /** Абсолютный множитель class-only матча. */
    classBoost: number;
    /** Абсолютный множитель domain-only матча. */
    domainBoost: number;
    /** Абсолютный множитель both-матча (class + domain). */
    bothBoost: number;
    /** Потолок итогового буста (searchEngine.domainBoostCap, дефолт 10.0,
     *  диапазон 1–10). */
    cap: number;
    /** Применять кап ([ВОЛНА 16 / R-4] searchEngine.thematicCapEnabled —
     *  включён при любом значении, кроме явного false; дефолт true). Прежде
     *  гейтом был domainPriorityMode — его OFF снимал потолок и с CLASS-буста
     *  (settings-overlap §5.2/F-3). */
    capEnabled: boolean;
}

function finiteNum(v: unknown, dflt: number): number {
    return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

/**
 * Резолвит конфигурацию бустов из настроек (абсолютная модель с legacy-выводом).
 *
 * Приоритет источников для каждого множителя:
 *   classBoost  ← thematicClassBoostMultiplier ?? thematicBookBoostMultiplier (legacy) ?? 2.0
 *   domainBoost ← thematicDomainBoostMultiplier ?? legacyBase × domainBookBoostMultiplier
 *   bothBoost   ← thematicDomainClassBoostMultiplier ?? legacyBase × domainBookBoostBothMultiplier
 * где legacyBase — СТАРОЕ базовое поле thematicBookBoostMultiplier, НЕ
 * резолвнутый classBoost (см. ниже почему).
 *
 * Пока новые поля не записаны (их нет и в DEFAULT_SETTINGS), вывод
 * воспроизводит прежнюю относительную модель в точности: data.json без новых
 * ключей ведёт себя идентично (пример: base=3.0, domain=1.25 → domain=3.75).
 *
 * @param settings настройки плагина (полные или структурный срез);
 * @param se       группа searchEngine (thematicCapEnabled / domainBoostCap —
 *                 [ВОЛНА 16 / R-4] гейт капа разъединён с domainPriorityMode);
 *                 при отсутствии se кап выключен, потолок — 10.0.
 */
export function resolveThematicBoostConfig(
    settings: {
        thematicBookBoostEnabled?: boolean;
        thematicBookBoostMultiplier?: number;
        thematicClassBoostMultiplier?: number;
        thematicDomainBoostMultiplier?: number;
        thematicDomainClassBoostMultiplier?: number;
        domainBookBoostEnabled?: boolean;
        domainBookBoostMultiplier?: number;
        domainBookBoostBothMultiplier?: number;
    } | null | undefined,
    // [ВОЛНА 16 / R-4] thematicCapEnabled опционален: отсутствует только у
    // внеплагинных частичных se; отсутствующий трактуется как «кап ON».
    se: { domainPriorityMode: boolean; domainBoostCap: number; thematicCapEnabled?: boolean } | null | undefined,
): ThematicBoostConfig {
    // Legacy-база = старое поле «базовый множитель» (семантика class-only):
    // оно — legacy-представление class-буста И база вывода domain/both.
    // ⚠️ Вывод идёт от legacy-базы, НЕ от резолвнутого classBoost: иначе
    // движение class-слайдера утаскивало бы за собой domain/both — ту самую
    // связку, которую разграничение убирает.
    const legacyBase = finiteNum(settings?.thematicBookBoostMultiplier, THEMATIC_BOOST_MULTIPLIER);
    const classBoost = finiteNum(settings?.thematicClassBoostMultiplier, legacyBase);

    // Домножение legacy-базы: старые относительные поля → абсолютные
    // значения (base=3.0, domain=1.25 → domain=3.75).
    const legacyDomainRel = finiteNum(settings?.domainBookBoostMultiplier, DOMAIN_BOOST_MULTIPLIER);
    const legacyBothRel = finiteNum(settings?.domainBookBoostBothMultiplier, DOMAIN_BOOST_BOTH_MULTIPLIER);
    const domainBoost = finiteNum(settings?.thematicDomainBoostMultiplier, legacyBase * legacyDomainRel);
    const bothBoost = finiteNum(settings?.thematicDomainClassBoostMultiplier, legacyBase * legacyBothRel);

    return {
        enabled: settings?.thematicBookBoostEnabled !== false,
        domainEnabled: settings?.domainBookBoostEnabled !== false,
        classBoost,
        domainBoost,
        bothBoost,
        cap: finiteNum(se?.domainBoostCap, 10.0),
        // [ВОЛНА 16 / R-4] Гейт капа — тематическое поле (не «доменный» флаг):
        // явный false выключает кап, отсутствие/true — включает (дефолт ON).
        // Отсутствие se ЦЕЛИКОМ — прежняя защитная семантика «кап выкл».
        capEnabled: se ? se.thematicCapEnabled !== false : false,
    };
}

/**
 * Итоговый множитель по matchKind — единая точка вычисления для точек
 * применения (LibraryCandidateCollector.collectBuildOneCandidate,
 * LibraryExtendedPass) и живого превью в настройках (ThematicBookBoostSection).
 *
 * Кап (при thematicCapEnabled ON — [ВОЛНА 16 / R-4], прежде domainPriorityMode)
 * клэмпит итог сверху. Нюанс: domainEnabled
 * выключает доменную составляющую: 'domain' → ×1.0, 'both' → classBoost;
 * 'none' → ×1.0.
 */
export function computeThematicBoostByKind(
    cfg: ThematicBoostConfig,
    matchKind: 'class' | 'domain' | 'both' | 'none',
): number {
    if (!cfg.enabled) return 1.0;
    let boost =
        matchKind === 'both' ? (cfg.domainEnabled ? cfg.bothBoost : cfg.classBoost)
        : matchKind === 'domain' && cfg.domainEnabled ? cfg.domainBoost
        : matchKind === 'class' ? cfg.classBoost
        : 1.0;
    if (cfg.capEnabled) boost = Math.min(boost, cfg.cap);
    return boost;
}

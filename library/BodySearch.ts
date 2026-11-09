import { awaitSearch, mapSearchLimited } from './SearchExecution';
import { chapterCandidatePages, collectChapterMatches, type ChapterSearchOptions, type ChapterEvidence } from './ChapterSearch';
import { concentrationPageScore } from './LibraryBodySearchScoring';
import type { CorpusStatistics } from './SearchStatistics';
// ============================================================================
//  BodySearch.ts — линейный body-поиск + body-подтверждение deep-хитов.
//
//  Содержит:
//    1. TranslationIndex — двухфазный инвертированный индекс поверх
//       .translations.md (фолбэк-движок body-поиска: работает, когда кеш
//       BodySearchCache выключен/недоступен — см. LibraryBodyContour.
//       tryBodyFallback);
//    2. BodyConfirmer — подтверждение top-N LibraryHit'ов по телу PDF:
//       окно страниц вокруг pdfPage → покрытие концептов → bodyBoost
//       (1.0..2.0) + bodySnippet;
//    3. Типы BodyMatch, ConfirmedHit, SearchOptions, ConfirmHitsOptions;
//    4. Concept — только импорт типа (канонический источник —
//       concepts/ConceptBuilder).
//
//  ПОДТВЕРЖДЁННЫЕ ПОТРЕБИТЕЛИ (grep по дереву):
//    • LibraryRetriever — new TranslationIndex(app, plugin) /
//      new BodyConfirmer(app, pdfHelper);
//    • LibraryBodyContour.tryBodyFallback — findRareTerms (фолбэк-ветка
//      при выключенном кеше/ошибке) и getAllTransPathsSync;
//    • LibraryDeepSearch — bodyConfirmer.confirmHits (deep-подтверждение:
//      finalScore = originalScore × bodyBoost, swap-логика, вставка
//      bodySnippet);
//    • LibraryRetriever / LibraryBodyContour — импортируют типы
//      BodyMatch / ConfirmedHit; SearchTrace читает hit.bodyBoost.
//
//  АРХИТЕКТУРА TranslationIndex:
//    Фаза 1 (файловый фильтр): Map<filePath, Set<term>> — компактный набор
//            уникальных терминов файла (~500КБ на 100 книг, всегда в памяти).
//            Строится лениво при первом findRareTerms.
//    Фаза 2 (постраничный скан): LRU-кеш распарсенных файлов (~5МБ на файл,
//            максимум 10). Точное постраничное сопоставление.
//    Инвалидация: vault modify/delete/rename/create листенеры на
//            .translations.md (регистрируются в конструкторе через
//            plugin.registerEvent).
//
//  АРХИТЕКТУРА BodyConfirmer (на каждый LibraryHit с pdfName + pdfPage):
//    1. Резолв pdfName → TFile (делегат LibraryPdfResolution.resolvePdfFile,
//       4 стратегии: викилинк → прямой путь → basename → fuzzy-префикс).
//    2. findTranslationFile(pdfFile) → TFile перевода (через PdfTranslationHelper).
//    3. getTranslationForPages — окно страниц вокруг pdfPage одним парсом.
//    4. По каждой странице — покрытие концептов (checkConceptsCoverage:
//       word-boundary + стем).
//    5. Лучшая страница (максимум покрытия, см. findBestPage).
//    6. bodyBoost = 1.0 + min(1.0, взвешенное покрытие) — computeWeightedCoverage,
//       диапазон [1.0, 2.0].
//    7. bodySnippet вокруг лучшего кластера концептов (windowChars).
//    8. ConfirmedHit[] с bodyBoost/bodySnippet/bodyPage.
//    Вызыватель (LibraryDeepSearch) сортирует по finalScore = originalScore ×
//    bodyBoost и подмешивает bodySnippet в итоговый текст.
//
//  ФОРМАТ .translations.md (инварианты парсинга):
//    • страницы разделены заголовками `## Page N`;
//    • перед текстовым блоком — overlay `%% {"r":{l,t,w,h},"page":N,
//      "ot":"EN text"} %%`; кегль в реальных файлах лежит в массиве `ofs`
//      (ofs[0]) и здесь не читается; поле `fs` в overlay отсутствует;
//    • путь к исходному PDF — в frontmatter-поле pdf-source.
//
//  ⚠ МЁРТВЫЕ ЧАСТИ (код не удаляем, помечаем):
//    • [FIX P3-40 = C3.2 / OVERHAUL] onInvalidate/notifyInvalidate (мост
//      WS-6) УДАЛЕНЫ — мёртвый API без подписчиков (double-confirmed A+B).
// ============================================================================

import { App, TFile, TAbstractFile } from 'obsidian';
import { translationScopePredicate } from './LibrarySearchScope';
import { conceptPages, searchTermKey, foldYo, cyrb53, tokenize, wbContainsStem, checkConceptsCoverage, extractBestSnippet, passesBodyConceptFilter, passesBodyConceptFilterV2, yieldToEventLoop,} from '../TextUtils';
import { resolvePdfFile as resolvePdfFileHelper } from './LibraryPdfResolution';
import { DebugLogger } from '../DebugLogger';
import { isMainConcept } from '../concepts/ConceptBuilder';
import type { Concept } from '../concepts/ConceptBuilder';
import { computeWeightedCoverage } from './LibraryScoring';
import { isLikelyReferences } from './BodySearchScoring';
import { findTranslationPluginFast } from '../PluginDiscovery';
import type { LibraryHit } from './LibraryRetrieverTypes';

// ============================================================================
//  BodyMatch — результат TranslationIndex.findRareTerms (и, структурно,
//  BodySearchCache.searchInFiles — поля идентичны).
//
//  Потребляется LibraryBodyContour.gatherDeepFromBodyMatches
//  (bodyFetchPage, bodyBuildShelf, bodyBuildCursor читают эти поля).
// ============================================================================
export interface BodyMatch {
    chapterEvidence?: ChapterEvidence;
    /** Путь к .translations.md файлу, где найден match. */
    transFilePath: string;
    /** Путь к исходному PDF (из frontmatter translations-файла). Обязательное
     *  поле: пустая строка при отсутствии frontmatter — потребители
     *  (bodyFetchPage, resolvePdfFileCached, makeCiteWithAlias) обращаются к
     *  top.pdfPath без undefined-проверок. */
    pdfPath: string;
    /** Номер страницы (заголовок ## Page N в translations.md). */
    page: number;
    /** Сниппет страницы (окно ~800 симв. вокруг лучшего кластера концептов;
     *  источник — ru-текст, en при коротком ru). */
    snippet: string;
    /** Сколько концептов запроса matched на этой странице. */
    matchedConcepts: number;
    /** Какие концепты нашлись (параллельно массиву concepts, переданному
     *  в findRareTerms): perConcept[i] === true → concepts[i] найден на
     *  странице; используется для разбора мэтча (трейс/скоринг). */
    perConcept?: boolean[];
    /** Очки ранжирования (matchedConcepts × 10 + бонусы покрытия, см.
     *  scoreMatch). */
    score: number;
    /**
     * Находка в доменном файле (полный обход): буст ×(1 + 0.25·domainMatch)
     * уже применён к score; тег переносится на ShelfEntry (метка на полке +
     * приоритет L0-очереди верификации). Заполняется ТОЛЬКО при полном
     * обходе (не в domain-скоупе — анти-двойной-счёт).
     */
    domainPriority?: boolean;
    /** [Ф2b / Р3-1] Концентрационный скор страницы (CD = gmean_main(d_c) ×
     *  gmean_add(d_a + ε_a) × ln(1 + Σ TF_c); плотность TF/КБ, стем-подсчёт).
     *  Заполняется в BodySearchCache.searchInFiles при включённом
     *  deepSearchConcentrationMode и в линейном поиске выбранной книги.
     *  Потребитель — bodyBuildShelf: сортировка
     *  внутри глав по CD, агрегат G = max CD × (1 + ln(1 + coPages)). */
    cdScore?: number;
    /** [Ф2b / Р3-1] Длина страницы в КБ (база плотности cdScore; диагностика
     *  плотностей + трейс). Только при deepSearchConcentrationMode. */
    lenKb?: number;
    /** [KM-14 / P0-d / Спринт 1 §3.6] Маркер происхождения: запись порождена
     *  ЛИНЕЙНЫМ движком-фолбэком (findRareTerms), НЕ кеш-движком v6.
     *  Сырая шкала (matchedConcepts × 10 + бонусы) несоизмерима с CD/G
     *  каскада → потребитель (bodyBuildShelf) не смешивает полосы и не
     *  даёт линейной странице вытеснить G-якорь главы (D-3). Кеш-движок
     *  поле не пишет (undefined ≡ каскадная запись). */
    isLinear?: boolean;
}

// ============================================================================
//  ConfirmedHit — LibraryHit + поля body-доказательства.
//
//  Тип возврата BodyConfirmer.confirmHits. Потребитель — LibraryDeepSearch
//  (deep-подтверждение): finalScore = originalScore × hit.bodyBoost, swap
//  топ-кандидата при bodyBoost=1.0, вставка bodySnippet; SearchTrace читает
//  c.bodyBoost. bodyBoost обязателен (number), остальные поля опциональны.
//
//  LibraryRetriever передаёт LibraryHit[] в confirmHits; ConfirmedHit
//  расширяет эту форму body-полями.
// ============================================================================
export interface ConfirmedHit extends LibraryHit {
    /** Множитель body-покрытия (≥1.0; 1.0 — нет мэтча, до 2.0 — полное). */
    bodyBoost: number;
    /** Сниппет тела, где нашлись концепты (для вставки в контекст). */
    bodySnippet?: string;
    /** Номер страницы с body-мэтчем (для bodyPageBoost в курсоре). */
    bodyPage?: number;
    /**
     * [Ф1c / Р5-3] Якорная страница (bodyPage) — список литературы
     * (isLikelyReferences: плотность годов ≥ 3/КБ). ТОЛЬКО ПОМЕТКА для
     * бейджа на полке — скоринг/порядок НЕ меняет (решение Р5-3:
     * под CD страницы литературы опускаются сами, без штрафа).
     */
    isReferences?: boolean;
}

// ============================================================================
//  SearchOptions — опции TranslationIndex.findRareTerms
//  (зеркалируется в BodySearchCache.SearchOptions).
// ============================================================================
export interface SearchOptions extends ChapterSearchOptions {
    execution?: import('./SearchExecution').SearchExecution;
    /** Request-local, per-file memo; incomplete corpus passes can still reuse finished files. */
    linearScanMemo?: Map<string, Map<string, BodyMatch[]>>;
    /** Request-local raw driver pages; independent of changing outline ranges. */
    driverPagesMemo?: Map<string, Map<string, number[]>>;
    maxResults?: number;
    minConcepts?: number;
    maxFilesToScan?: number;
    /** Build and search the linear vocabulary for all scoped translation files. */
    fullScan?: boolean;
    /** Use vocabulary scanning rather than L0 postings while retaining the normal work budget. */
    forceLinear?: boolean;
    /** Optional telemetry: an unindexed portion was left unchecked or unreadable. */
    onIncomplete?: (detail: { reason: 'unindexed-files' | 'linear-files'; total: number; remaining: number }) => void;
    /** Если передан — body search только в этих файлах (domain-скоуп). */
    scopeFiles?: string[];
    /** Exact translation paths for an explicitly selected source. */
    exactScopeFiles?: string[];
    /** Explicit one-book search keeps all matching pages and ranks by concentration. */
    bookSearch?: boolean;
    /** [Ф2b] Концентрационный режим (deepSearchConcentrationMode): считать
     *  cdScore/lenKb для каждой кандидатной страницы + пер-файловый отбор
     *  (30 страниц/файл по BM25 — recall-канал Р7-1) вместо глобального
     *  среза maxResults. Устанавливается acquireBodyMatches по флагу. */
    concentrationMode?: boolean;
    /** [KH-7 / P0-d / Спринт 1 §3.2] ЧАСТИЧНЫЙ фолбэк (partial stem-fallback):
     *  концепты, по которым ИЩЕТ линейный движок (uncovered-подмножество),
     *  передаются первым аргументом; здесь — ПОЛНЫЙ набор концептов запроса
     *  для ре-верификации полного AND на каждой странице (гейт Фазы 2 —
     *  passesBodyConceptFilter по verifyConcepts с verifyMinConcepts).
     *  Не передан → прежняя семантика (гейт по первому аргументу). */
    verifyConcepts?: Concept[];
    /** [KH-7] Порог полного AND для ре-верификации (mainCount запроса);
     *  не передан → minConcepts. */
    verifyMinConcepts?: number;
    /** [P0-b / Спринт 1 §10.3 стадии 4–5] Индексы R_hard в ПЕРЕДАННОМ массиве
     *  concepts (план S0.5): full-AND v2 — passesBodyConceptFilterV2 (все
     *  жёсткие концепты обязаны присутствовать; ветка mainCount===0/E5
     *  закрыта). Не передан — прежний mainCount-фильтр. */
    hardConceptIdx?: number[];
    /** [P0-b / §8 шаг 4] Индекс драйвера в concepts: кандидатные страницы =
     *  постинг-лист драйвера (∩ страницы R_hard) — редчайшее слово задаёт
     *  объём работы (модель R3: 634 → 21). */
    driverConceptIdx?: number;
    /** [S2-E / Р5-3 — Спринт 2] Политика REFERENCES-страниц: 'exclude'
     *  (default; жёсткий гейт P0-b) | 'badge' (до-P0-b: не исключать,
     *  пометить бейджем в confirm-стадии, скор не меняется — канал A/B
     *  и отката). Не передан → 'exclude'. Зеркалируется в
     *  BodySearchCache.SearchOptions.referencesPolicy. */
    referencesPolicy?: 'exclude' | 'badge';
}

// ============================================================================
//  ConfirmHitsOptions — опции BodyConfirmer.confirmHits.
// ============================================================================
export interface ConfirmHitsOptions {
    execution?: import('./SearchExecution').SearchExecution;
    /** Сколько страниц вокруг pdfPage сканировать (дефолт 10). */
    pagesPerHit?: number;
    /** Размер окна в символах для сниппета (дефолт 800). */
    windowChars?: number;
    /** Максимум сниппетов на hit (дефолт 1 — только лучшая страница). */
    maxSnippets?: number;
}

// ============================================================================
//  TranslationIndex — линейный движок body-поиска.
//
//  Двухфазная архитектура (см. шапку файла). Используется как фолбэк,
//  когда персистентный кеш BodySearchCache выключен/недоступен.
//  [KS-3 / §5.3] Фаза 1: L0 (termPages кеша v6) / L1 (ленивый fileTerms);
//  L2 (eager-обход всего корпуса) — только явный фоновой warm-up.
// ============================================================================
interface PageText {
    /** Русский перевод (строки между overlay-комментариями). */
    ru: string;
    /** Английский оригинал (поля ot в overlay `%% {...} %%`). */
    en: string;
}

interface ParsedFile {
    path: string;
    pdfPath: string;
    contentHash: number;
    pages: Map<number, PageText>;
    /** Все уникальные термины файла (для быстрого file-level фильтра). */
    allTerms: Set<string>;
}

// ============================================================================
//  [KS-3 / Спринт 1 §5.3] Диспетчер источников линейного движка
// ============================================================================

/** [KS-3 / §5.3] Дефолтный кап L1 (ленивая доборка словаря по кандидатным
 *  книгам: «точечно, ≤ maxFilesToScan книг»; до фикса — весь корпус). */
export const LINEAR_L1_MAX_FILES_DEFAULT = 60;

/**
 * [KS-3 / Спринт 1 §5.3] Чистая функция выбора источника Фазы 1 линейного
 * движка (тестируемая отдельно — мера риска §5.3-б):
 *   - L0: кеш v6 включён и имеет записи → файлы концепта = постинг-листы
 *     termPages (+стем-ключи) БЕЗ чтения файлов и БЕЗ ensureFileTermsBuilt
 *     (приёмка (а): холодный запрос, кеш ON — 0 файлов прочитано для
 *     словаря, старт < 100 мс);
 *   - L1: кеш выключен/пуст → ленивая доборка fileTerms только для
 *     кандидатных книг (≤ LINEAR_L1_MAX_FILES_DEFAULT), стартовое
 *     ранжирование — по именам книг (outline-хот-лист каскада внутри
 *     движка недоступен — спецификация §5.3-п.2 допускает этот прокси:
 *     «хот-листу outline/по именам»).
 * L2 (полный eager-обход корпуса, прежнее поведение ensureFileTermsBuilt
 * в пути запроса) — ТОЛЬКО явный фоновой warm-up (bodyLinearWarmup='idle');
 * в путь запроса L2 не попадает никогда (инвариант «резервный движок не
 * дороже заменяемого пути», §5.3).
 */
export function pickLinearSource(
    _concepts: ReadonlyArray<{ terms: string[] }>,
    cacheState: { enabled: boolean; filesCount: number },
): 'L0' | 'L1' {
    if (cacheState.enabled && cacheState.filesCount > 0) return 'L0';
    return 'L1';
}

/**
 * [KS-3 / §5.3-память] Интернинг токенов корпуса: словари книг пересекаются
 * на 70–80% — без интернинга каждый файл держал СОБСТВЕННЫЕ копии строк
 * (200–600 МБ на корпус из 100 книг); с общим словарём строки разделяются,
 * Set'ы файлов хранят только ссылки. Оценка после L0/L1-диспетчеризации
 * + интернинга — ~40–120 МБ (в бюджет ≤ 150 МБ, приёмка §5.3-г).
 */
function internToken(vocab: Map<string, string>, t: string): string {
    const ex = vocab.get(t);
    if (ex !== undefined) return ex;
    vocab.set(t, t);
    return t;
}

export class TranslationIndex {
    // ── Компактный кеш (всегда в памяти) ────────────────────────────
    /** путь файла → множество уникальных терминов (lowercase, ≥3 симв.) */
    private fileTermsCache: Map<string, Set<string>> = new Map();
    private fileHashes: Map<string, number> = new Map();
    private fileTermsBuilt: boolean = false;
    // Счётчик поколений: поднимается при invalidateFile — строящийся
    // ensureFileTermsBuilt запоминает gen на старте и прерывается перед
    // фиксацией результата, если поколение изменилось (не пишет устаревшее).
    private fileTermsGen: number = 0;

    // ── LRU-кеш распарсенных страниц ─────────────────────────────────
    private parsedPagesCache: Map<string, ParsedFile> = new Map();
    private cacheOrder: string[] = [];
    private readonly MAX_PARSED_CACHE = 10;

    // ── Дедуп in-flight парсинга ─────────────────────────────────────
    // Map<path, Promise<ParsedFile|null>>. Параллельные parseFile(path)
    // делят один Promise — иначе оба видели бы «кеша нет», оба читали/парсили
    // и оба пушали бы path в cacheOrder (дубль → LRU выселяет не тот файл,
    // кеш рассогласован). Чистится в finally parseFile.
    private inflightParses: Map<string, Promise<ParsedFile | null>> = new Map();

    // ── Кеш результатов запросов ─────────────────────────────────────
    private queryCache: Map<string, BodyMatch[]> = new Map();
    private readonly MAX_QUERY_CACHE = 50;

    // ── Ссылки на плагины ──────────────────────────────────────────────
    private translationPlugin: any = null;
    private eventsRegistered: boolean = false;

    // ── [KS-3 / Спринт 1 §5.3] Словарь-интерн + флаги L2-warm-up ──────
    /** [KS-3] Общий корпусный словарь токенов (интернинг строк между
     *  файлами — см. internToken). */
    private tokenVocabulary: Map<string, string> = new Map();
    /** [KS-3] L2-warm-up прерван первым пользовательским запросом
     *  («отмена при первом пользовательском запросе», §5.3-п.3). */
    private warmupAborted: boolean = false;
    /** [KS-3] warm-up уже запланирован (идемпотентность повторных вызовов). */
    private warmupScheduled: boolean = false;

    // [FIX P3-40 = C3.2 / OVERHAUL] Мёртвый мост WS-6 УДАЛЁН: onInvalidate/
    // notifyInvalidate существовали «для BodySearchCache», но подписчиков
    // не было НИКОГДА (main.ts подписывает кеш напрямую на vault-события,
    // см. BodySearchCache.subscribeToVaultEvents) — коллбэки фактически
    // не вызывались. Двойное подтверждение аудитов A+B.

    constructor(
        private app: App,
        private plugin: any,
    ) {
        this.registerEvents();
    }

    /**
     * Регистрация vault-листенеров для инвалидации кеша.
     * Вызывается из конструктора; идемпотентно (флаг eventsRegistered).
     * Все четыре события: modify / delete / rename (старый и новый пути) /
     * create (новые .translations.md должны попадать в файловый фильтр).
     */
    private registerEvents(): void {
        if (this.eventsRegistered) return;
        try {
            this.plugin.registerEvent(
                this.app.vault.on('modify', (file: TAbstractFile) => {
                    if (!(file instanceof TFile) || !file.path.endsWith('.translations.md')) return;
                    this.invalidateFile(file.path);
                })
            );
            this.plugin.registerEvent(
                this.app.vault.on('delete', (file: TAbstractFile) => {
                    if (!(file instanceof TFile) || !file.path.endsWith('.translations.md')) return;
                    this.invalidateFile(file.path);
                })
            );
            this.plugin.registerEvent(
                this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
                    if (typeof oldPath === 'string' && oldPath.endsWith('.translations.md')) {
                        this.invalidateFile(oldPath);
                    }
                    if (file instanceof TFile && file.path.endsWith('.translations.md')) {
                        this.invalidateFile(file.path);
                    }
                })
            );
            // create-листенер: новый .translations.md должен попасть в
            // fileTermsCache, иначе body-поиск молча не видит его, пока
            // какое-то событие не дёрнет другой файл. Здесь же — уведомление
            // подписчиков о новом файле (конкретный path, НЕ wildcard '*':
            // полный сброс тут не нужен; если файла ещё нет в кеше
            // потребителя — тот достроит его при первом обращении).
            this.plugin.registerEvent(
                this.app.vault.on('create', (file: TAbstractFile) => {
                    if (!(file instanceof TFile) || !file.path.endsWith('.translations.md')) return;
                    this.invalidateFileTermsCache();
                })
            );
            this.eventsRegistered = true;
        } catch { /* plugin may not be ready */ }
    }

    /**
     * Инвалидация файлового терменого кеша (при создании нового
     * .translations.md). Следующий findRareTerms дозаберёт файлы
     * инкрементально (ensureFileTermsBuilt — только новые пути).
     * queryCache очищается: новый файл может содержать ранее не найденные результаты.
     * fileTermsBuilt тоже НЕ сбрасываем — иначе каждый следующий поиск
     * делал бы полный обход вместо инкрементального.
     */
    private invalidateFileTermsCache(): void {
        this.fileTermsGen++;
        // fileTermsBuilt не сбрасываем: ensureFileTermsBuilt инкрементален
        // (пропускает файлы, уже лежащие в fileTermsCache).
        // A newly created document can change prior query results, even if those
        // results themselves did not reference it.
        this.queryCache.clear();
        // Уведомление подписчикам инвалидации — по каждому новому файлу
        // (конкретный path, НЕ wildcard '*').
    }

    /**
     * Инвалидация кеша одного файла (из vault-листенеров).
     * Чистит также queryCache (результаты могли ссылаться на этот файл).
     */
    private invalidateFile(path: string): void {
        // Поколение поднимаем ДО чистки мап: строящийся ensureFileTermsBuilt
        // запомнил старое gen и перед фиксацией fileTermsBuilt = true сверит —
        // не совпало → прерывается, не пишет устаревшее.
        this.fileTermsGen++;
        this.fileTermsCache.delete(path);
        this.fileHashes.delete(path);
        this.parsedPagesCache.delete(path);
        this.cacheOrder = this.cacheOrder.filter(p => p !== path);
        this.queryCache.clear();
        // In-flight парсинг этого файла удаляем — parseFileInner проверяет
        // наличие своей записи в inflightParses перед записью в кеш и
        // пропускает запись, если её нет (файл инвалидирован в середине парсинга).
        this.inflightParses.delete(path);
    }

    // [FIX P3-40 / OVERHAUL] onInvalidate/notifyInvalidate удалены (WS-6):
    // мёртвый API без единого подписчика (см. комментарий поля выше).

    // ── Доступ к translation plugin ────────────────────────────────────

    /**
     * Найти инстанс плагина-переводчика в app.plugins.plugins.
     * Делегирует единой точке обнаружения findTranslationPluginFast
     * (PluginDiscovery): manifest.id 'openrouter-pdf-translator', затем
     * детерминированный (сортированный) duck-scan — первый кандидат в
     * порядке Object.keys не детерминирован при двух плагинах-кандидатах.
     */
    private getTranslationPlugin(): any {
        if (this.translationPlugin) return this.translationPlugin;
        this.translationPlugin = findTranslationPluginFast(this.app);
        return this.translationPlugin;
    }

    /** Все пути translations-файлов (из pdfToMdMap плагина-переводчика). */
    private getAllTransPaths(): string[] {
        const tp = this.getTranslationPlugin();
        if (!tp?.pdfToMdMap) {
            DebugLogger.lib?.warn?.('TranslationIndex.getAllTransPaths: translation plugin or pdfToMdMap not available', {
                hasPlugin: !!tp,
                hasMap: !!tp?.pdfToMdMap,
            });
            return [];
        }
        const paths = [...tp.pdfToMdMap.values()];
        DebugLogger.lib?.info?.('TranslationIndex.getAllTransPaths: found paths', {
            count: paths.length,
            sample: paths.slice(0, 3).map(p => p.split('/').pop()),
        });
        return paths;
    }

    /**
     * Публичный sync-аксессор к getAllTransPaths.
     * Используется LibraryBodyContour.tryBodyFallback: список путей для
     * BodySearchCache.searchInFiles при полном обходе.
     *
     * @returns Пути .translations.md; пусто, если плагин-переводчик не
     *          загружен или pdfToMdMap отсутствует.
     */
    getAllTransPathsSync(): string[] {
        return this.getAllTransPaths();
    }

    // ── Парсинг одного файла ───────────────────────────────────────────

    /**
     * Разбор одного .translations.md (с LRU-кешем).
     * Возвращает ParsedFile: Map страниц + Set всех терминов + contentHash;
     * null — файл не найден/не читается.
     *
     * Дедуп гонок: параллельные parseFile(path) делят один in-flight Promise.
     * Без него оба вызова видели бы «кеша нет», оба делали бы async-чтение и
     * парсинг, и оба звали бы cacheOrder.push(path) — дубль в порядке LRU →
     * выселяется не тот файл, кеш рассогласован. Общий Promise лежит в
     * inflightParses и удаляется в finally — последующие вызовы после
     * резолва снова смотрят в LRU и парсят только если файла всё ещё нет
     * (например, прошлая попытка вернула null из-за I/O-ошибки).
     */
    private async parseFile(path: string, staleRetries = 0): Promise<ParsedFile | null> {
        const startGeneration = this.fileTermsGen;
        const cached = this.parsedPagesCache.get(path);
        if (cached) {
            this.cacheOrder = this.cacheOrder.filter(p => p !== path);
            this.cacheOrder.push(path);
            return cached;
        }

        // Дедуп: если другой вызыватель уже парсит этот же путь — отдаём его Promise.
        const inflight = this.inflightParses.get(path);
        if (inflight) {
            const result = await inflight;
            // The shared read can be invalidated while this caller awaits it.
            if (!result && this.fileTermsGen !== startGeneration && staleRetries < 1)
                return this.parseFile(path, staleRetries + 1);
            return result;
        }

        // Install the slot before starting I/O; an invalidated task must neither
        // commit nor remove a newer task for the same path.
        const promise = Promise.resolve().then(() =>
            this.parseFileInner(path, () => this.inflightParses.get(path) === promise));
        this.inflightParses.set(path, promise);
        try {
            const result = await promise;
            // Retry at most once on an actual invalidation, not on I/O failure.
            if (!result && this.fileTermsGen !== startGeneration && staleRetries < 1)
                return this.parseFile(path, staleRetries + 1);
            return result;
        } finally {
            if (this.inflightParses.get(path) === promise) this.inflightParses.delete(path);
        }
    }

    /**
     * Внутренний воркер parseFile — фактическое чтение + разбор + заполнение
     * кеша. Вызывается один раз на in-flight путь; результат разделяется
     * через дедуп parseFile.
     */
    private async parseFileInner(path: string, isCurrent: () => boolean): Promise<ParsedFile | null> {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) return null;

        let content: string;
        try {
            content = await this.app.vault.cachedRead(file);
        } catch { return null; }

        const contentHash = typeof this.hashContentCooperatively === 'function'
            ? await this.hashContentCooperatively(content, undefined, isCurrent) : cyrb53(content);
        if (contentHash === null || !isCurrent()) return null;
        const pages = typeof this.parsePagesCooperatively === 'function'
            ? await this.parsePagesCooperatively(content, undefined, isCurrent) : this.parsePages(content);
        if (!isCurrent()) return null;
        const pdfPath = this.extractPdfPath(content);

        const allTerms = new Set<string>();
        let pagesSinceYield = 0;
        for (const { ru, en } of pages.values()) {
            const combined = (ru + ' ' + en).toLowerCase();
            // minLen=3 — синхронизировано с MIN_TERM_LEN (TextUtils):
            // 3-символьные термины («пцр», «алт», «зуб») индексируются И
            // искомятся (запросы ≥3 принимаются ниже).
            for (const t of tokenize(combined, 3)) {
                allTerms.add(this.tokenVocabulary ? internToken(this.tokenVocabulary, t) : t);
            }
            // Parsing is shared by concurrent consumers. Yield without tying the
            // shared task to one caller's cancellation signal.
            if (++pagesSinceYield >= 8) {
                pagesSinceYield = 0;
                await yieldToEventLoop();
                if (!isCurrent()) return null;
            }
        }

        const parsed: ParsedFile = { path, pdfPath, contentHash, pages, allTerms };

        // An invalidated read is not evidence about the current version. In
        // particular another in-flight read for the same path is not our slot.
        if (!isCurrent()) return null;

        this.parsedPagesCache.set(path, parsed);
        this.cacheOrder.push(path);
        if (this.cacheOrder.length > this.MAX_PARSED_CACHE) {
            const oldest = this.cacheOrder.shift()!;
            this.parsedPagesCache.delete(oldest);
        }

        this.fileTermsCache.set(path, allTerms);
        this.fileHashes.set(path, contentHash);

        return parsed;
    }

    /**
     * Разбор всех секций `## Page N` из .translations.md.
     * Возвращает Map<номер страницы, PageText{ru, en}>.
     */
    private parsePages(content: string): Map<number, PageText> {
        const pages = new Map<number, PageText>();
        // Толерантный regex — переживает хвостовые пробелы, лишние пробелы и
        // текст после номера ('## Page 12 ' или '##  Page  12 (index)');
        // строгий /^## Page (\d+)$/gm молча терял такие заголовки.
        const pageRegex = /^##\s+Page\s+(\d+)/gm;
        const matches = [...content.matchAll(pageRegex)];

        for (let i = 0; i < matches.length; i++) {
            const pageNum = parseInt(matches[i][1], 10);
            if (isNaN(pageNum)) continue;

            const start = matches[i].index! + matches[i][0].length;
            const end = i + 1 < matches.length ? matches[i + 1].index! : content.length;
            const section = content.slice(start, end);

            const { ru, en } = this.parsePageSection(section);
            if (ru || en) pages.set(pageNum, { ru, en });
        }
        return pages;
    }

    /** cyrb53-compatible content hash, split into short cancellable slices. */
    private async hashContentCooperatively(content: string, execution?: SearchOptions['execution'],
        current?: () => boolean): Promise<number | null> {
        let h1 = 0xdeadbeef, h2 = 0x41c6ce57, nextCheck = 65536;
        for (let i = 0; i < content.length;) {
            const ch = content.codePointAt(i)!;
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
            i += ch > 0xffff ? 2 : 1;
            if (i >= nextCheck) {
                execution?.check();
                if (current && !current()) return null;
                if (execution?.needsYield()) await execution.yield();
                nextCheck = i + (execution ? 65536 : 262144);
                if (!execution) await yieldToEventLoop();
            }
        }
        execution?.check();
        if (current && !current()) return null;
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return 4294967296 * (2097151 & h2) + (h1 >>> 0);
    }

    /** Same parser as parsePages, but release the UI between page sections. */
    private async parsePagesCooperatively(content: string, execution?: SearchOptions['execution'],
        current?: () => boolean): Promise<Map<number, PageText>> {
        const pages = new Map<number, PageText>();
        const re = /^##\s+Page\s+(\d+)/gm;
        let match = re.exec(content), processed = 0;
        while (match) {
            execution?.check();
            if (current && !current()) return pages;
            const next = re.exec(content);
            const page = parseInt(match[1], 10);
            const section = content.slice(match.index + match[0].length, next?.index ?? content.length);
            const { ru, en } = this.parsePageSection(section);
            if (!isNaN(page) && (ru || en)) pages.set(page, { ru, en });
            match = next;
            if (execution?.needsYield()) await execution.yield();
            else if (!execution && ++processed % 8 === 0) await yieldToEventLoop();
        }
        return pages;
    }

    /**
     * Разбор одной секции страницы: русский текст (строки между overlay)
     * и английский (поля ot в overlay `%% {...} %%`).
     *
     * Викилинки на страницы PDF ([[...]]) пропускаются. Overlay парсится
     * как JSON; его поле ot (если есть) попадает в английский текст.
     * В отличие от кеш-движка (BodySearchCache.parsePageSectionSorted),
     * сортировки блоков по r.t/r.l здесь нет — порядок строк следует файлу.
     */
    parsePageSection(section: string): { ru: string; en: string } {
        const lines = section.split('\n');
        const ruLines: string[] = [];
        const enLines: string[] = [];

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            // Overlay-блок: %% {...} %%
            if (trimmed.startsWith('%%') && trimmed.endsWith('%%')) {
                const jsonStr = trimmed.slice(2, -2).trim();
                try {
                    const obj = JSON.parse(jsonStr);
                    if (obj.ot && typeof obj.ot === 'string') {
                        enLines.push(obj.ot);
                    }
                } catch {
                    // Не JSON — пропускаем
                }
                continue;
            }

            // Викилинк на страницу PDF — пропускаем
            if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) continue;

            // Обычный переведённый текст (русский)
            ruLines.push(trimmed);
        }

        return {
            ru: ruLines.join('\n').trim(),
            en: enLines.join('\n').trim(),
        };
    }

    /**
     * Извлечь pdf-source из frontmatter (например, `pdf-source: [[book.pdf]]`).
     * Возвращает имя файла без [[]] / #якоря / |алиаса; пустая строка при
     * отсутствии frontmatter или поля. Опечатки/кавычки/подчёркивания не
     * поддерживаются (только точное 'pdf-source' — толерантная версия
     * в BodySearchCache.extractPdfPath). Неудача проходит молча.
     */
    extractPdfPath(content: string): string {
        const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
        if (!fmMatch) return '';
        const fm = fmMatch[1];
        // Кавычная форма: pdf-source: "[[book.pdf]]" (YAML допускает кавычки;
        // некоторые файлы перевода оборачивают викилинк в двойные кавычки).
        // Сначала она, затем — некавычная ветка ниже.
        const quotedMatch = fm.match(/pdf-source:\s*"?\[\[([^\]]+)\]\]"?/);
        if (quotedMatch) return quotedMatch[1].split('|')[0].split('#')[0].trim();
        // Некавычная (в т.ч. pdf-source: book.pdf без скобок)
        const plainMatch = fm.match(/pdf-source:\s*(.+)/);
        return plainMatch ? plainMatch[1].trim() : '';
    }

    // ── Файловый терменый кеш ───────────────────────────────────────

    /**
     * Ленивая сборка fileTermsCache при первом findRareTerms.
     * Обходит все .translations.md из pdfToMdMap, читает каждый файл,
     * токенизирует страницы, строит Set<string>.
     *
     * Флаг fileTermsBuilt ставится ТОЛЬКО после успешного прохода — упавшая
     * первая сборка повторится при следующем вызове.
     *
     * Два сценария нулевого результата:
     *   (a) плагин-переводчик ещё не загружен → pdfToMdMap пуст → путей 0.
     *       Флаг НЕ ставим — следующий findRareTerms повторит попытку
     *       после загрузки плагина;
     *   (b) плагин загружен, но все пути невалидны/нечитаемы → путей > 0,
     *       собрано 0. Повтор бессмысленен (пути стабильны до vault-событий)
     *       — флаг ставим, чтобы не устроить retry-шторм.
     */
    private async ensureFileTermsBuilt(): Promise<void> {
        // Кеш уже построен → инкрементальная проверка: fileTermsBuilt не
        // сбрасывается при create (см. invalidateFileTermsCache), поэтому
        // проверяем только пути, которых ещё нет в fileTermsCache.

        // Запоминаем поколение ДО await'ов: инвалидация во время сборки
        // (modify/delete/rename) → gen не совпадёт при фиксации → прерываемся,
        // не пишем устаревшее и не ставим fileTermsBuilt = true.
        const myGen = this.fileTermsGen;

        const allPaths = this.getAllTransPaths();

        // (a) Плагин не загружен — без флага, повторим при следующем поиске.
        if (allPaths.length === 0) {
            if (!this.fileTermsBuilt) {
                DebugLogger.lib?.info?.('TranslationIndex.ensureFileTermsBuilt: no paths yet (translation plugin not loaded?) — deferring', {});
            }
            return;
        }

        // Инкрементально: если кеш построен, добираем только НОВЫЕ пути
        // (которых нет в fileTermsCache) — O(newFiles) вместо O(allFiles).
        if (this.fileTermsBuilt) {
            const newPaths = allPaths.filter(p => !this.fileTermsCache.has(p));
            if (newPaths.length === 0) return;  // кеш актуален, ничего нового

            DebugLogger.lib?.info?.('TranslationIndex: incremental build for new files', {
                newFiles: newPaths.length,
                totalFiles: allPaths.length,
            });

            for (const path of newPaths) {
                if (myGen !== this.fileTermsGen) return;  // инвалидировано в процессе
                // [KS-3 / L2] Отмена при первом пользовательском запросе
                if (this.warmupAborted) {
                    DebugLogger.lib?.info?.('[KS-3/L2] warm-up инкрементального добора отменён пользовательским запросом', {
                        processed: 0, remaining: newPaths.length,
                    });
                    return;
                }
                const file = this.app.vault.getAbstractFileByPath(path);
                if (!(file instanceof TFile)) continue;
                try {
                    const content = await this.app.vault.cachedRead(file);
                    const hash = typeof this.hashContentCooperatively === 'function'
                        ? await this.hashContentCooperatively(content, undefined, () => myGen === this.fileTermsGen && !this.warmupAborted) : cyrb53(content);
                    if (hash === null || this.warmupAborted || myGen !== this.fileTermsGen) return;
                    const pages = typeof this.parsePagesCooperatively === 'function'
                        ? await this.parsePagesCooperatively(content, undefined, () => myGen === this.fileTermsGen && !this.warmupAborted)
                        : this.parsePages(content);
                    if (myGen !== this.fileTermsGen || this.warmupAborted) return;
                    const allTerms = new Set<string>();
                    let processedPages = 0;
                    for (const { ru, en } of pages.values()) {
                        if (myGen !== this.fileTermsGen) return;
                        for (const t of tokenize((ru + ' ' + en).toLowerCase(), 3)) {
                            allTerms.add(t);
                        }
                        if (++processedPages % 8 === 0) {
                            await yieldToEventLoop();
                            if (this.warmupAborted || myGen !== this.fileTermsGen) return;
                        }
                    }
                    this.fileTermsCache.set(path, allTerms);
                    this.fileHashes.set(path, hash);
                } catch { /* skip */ }
                // [FREEZE-FIX Ф2 / AUDIT_DEEP_FREEZE §7] Macrotask-yield на
                // каждый файл: read+parsePages+tokenize ≈ 178 мс CPU одним
                // чанком (замер K1b), а cachedRead резолвится микрозадачей —
                // цепочка из ~200 файлов занимает главный поток на десятки
                // секунд без единого кадра рендера (звено 11 диагноза).
                // Результаты не меняет (только тайминг).
                await yieldToEventLoop();
            }
            return;  // инкрементальная сборка готова, fileTermsBuilt остаётся true
        }

        // Полная сборка (первый раз или после ручной очистки)
        DebugLogger.lib?.info?.('TranslationIndex: building file-term cache', {
            filesCount: allPaths.length,
        });

        const t0 = Date.now();
        let builtCount = 0;
        for (const path of allPaths) {
            if (this.fileTermsCache.has(path)) { builtCount++; continue; }
            // [KS-3 / L2] Отмена при первом пользовательском запросе
            // (§5.3-п.3: L2 — фоновой хот-ап, не конкурент запросу).
            if (this.warmupAborted) {
                DebugLogger.lib?.info?.('[KS-3/L2] warm-up отменён пользовательским запросом', {
                    filesCached: builtCount, totalFiles: allPaths.length,
                });
                return;
            }
            const file = this.app.vault.getAbstractFileByPath(path);
            if (!(file instanceof TFile)) continue;
            try {
                const content = await this.app.vault.cachedRead(file);
                const hash = typeof this.hashContentCooperatively === 'function'
                    ? await this.hashContentCooperatively(content, undefined, () => myGen === this.fileTermsGen && !this.warmupAborted) : cyrb53(content);
                if (hash === null || this.warmupAborted || myGen !== this.fileTermsGen) return;
                if (this.fileHashes.get(path) === hash) { builtCount++; continue; }

                const pages = typeof this.parsePagesCooperatively === 'function'
                    ? await this.parsePagesCooperatively(content, undefined, () => myGen === this.fileTermsGen && !this.warmupAborted)
                    : this.parsePages(content);
                if (myGen !== this.fileTermsGen || this.warmupAborted) return;
                const allTerms = new Set<string>();
                let processedPages = 0;
                for (const { ru, en } of pages.values()) {
                    for (const t of tokenize((ru + ' ' + en).toLowerCase(), 3)) {
                        allTerms.add(t);
                    }
                    if (++processedPages % 8 === 0) {
                        await yieldToEventLoop();
                        if (this.warmupAborted || myGen !== this.fileTermsGen) return;
                    }
                }
                this.fileTermsCache.set(path, allTerms);
                this.fileHashes.set(path, hash);
                builtCount++;
            } catch { /* skip */ }
            // [FREEZE-FIX Ф2 / AUDIT_DEEP_FREEZE §7] То же дыхание в цикле
            // полной сборки: холодная сессия (~200 файлов × 178 мс ≈ 35.6 с
            // CPU, замер K1) больше не монополизирует поток сплошным чанком.
            await yieldToEventLoop();
        }

        // (b) Пути были (плагин загружен). Даже при нуле собранных — ставим
        // флаг: повтор просто перечитал бы те же невалидные пути. Изменения
        // придут через vault-листенеры (invalidateFile + очистка queryCache),
        // fileTermsBuilt остаётся true (пути стабильны; инвалидация
        // по-файловая).
        // Инвалидировано в процессе — прерываемся без фиксации.
        if (myGen !== this.fileTermsGen) {
            return;
        }
        this.fileTermsBuilt = true;

        DebugLogger.lib?.info?.('TranslationIndex: file-term cache built', {
            durationMs: Date.now() - t0,
            filesCached: builtCount,
            totalFiles: this.fileTermsCache.size,
        });
    }

    // ── [KS-3 / Спринт 1 §5.3] L0/L1/L2-диспетчеризация ─────────────────────

    /**
     * [KS-3 / L0] Плагиновый экземпляр BodySearchCache (источник termPages-
     * постинг-листов для Фазы 1), либо null — кеш недоступен → L1.
     */
    private getBodySearchCache(): object | null {
        try {
            const bsc = (this.plugin as any)?.bodySearchCache;
            return (bsc && typeof bsc === 'object') ? bsc : null;
        } catch { return null; }
    }

    /**
     * [KS-3 / L1] Ленивая доборка fileTerms ТОЛЬКО для кандидатных книг:
     * стартовое ранжирование путей — по имени файла (термы концептов в
     * basename, lowercase substring; outline-хот-лист каскада внутри движка
     * недоступен — допущение спецификации §5.3-п.2), кап ≤ maxFiles.
     * Каждый файл: read + parsePages + tokenize с интернингом + yield.
     */
    private async buildFileTermsForCandidates(
        concepts: ReadonlyArray<{ terms: string[]; abbreviations?: string[] }>,
        maxFiles: number,
        scopeFiles?: readonly string[],
        execution?: SearchOptions['execution'],
        exactScopeFiles?: readonly string[],
    ): Promise<void> {
        const allPaths = exactScopeFiles ? [...new Set(exactScopeFiles)]
            : this.getAllTransPaths().filter(translationScopePredicate(scopeFiles));
        if (allPaths.length === 0) return;
        const myGen = this.fileTermsGen;

        // Ранжирование по именам: score = число термов, встречающихся в
        // basename файла (косвенный «хот-лист» — книги с релевантными именами
        // вероятнее содержат тему запроса).
        const termsLower = [...new Set(
            concepts.flatMap(c => c.terms.map(t => t.toLowerCase())).filter(t => t.length >= 3),
        )];
        const scored = allPaths
            .filter(p => !this.fileTermsCache.has(p))
            .map(p => {
                const base = (p.split('/').pop() ?? p).toLowerCase()
                    .replace(/\.translations\.md$/i, '').replace(/^pdf-/i, '');
                let s = 0;
                for (const t of termsLower) {
                    if (base.includes(t)) s++;
                }
                return { p, s };
            })
            .sort((a, b) => b.s - a.s)
            // [KS-3] кап = maxFiles вызывателя (default 60; явный
            // больший safety-valve вызывателя уважается; Infinity —
            // нормализуем к стандартному лимиту L1).
            .slice(0, Math.max(1, Number.isFinite(maxFiles) ? maxFiles : LINEAR_L1_MAX_FILES_DEFAULT));

        if (scored.length === 0) return;
        DebugLogger.lib?.info?.('[KS-3/L1] ленивая доборка словаря по кандидатным книгам', {
            candidates: scored.length,
            cap: Math.max(1, Number.isFinite(maxFiles) ? maxFiles : LINEAR_L1_MAX_FILES_DEFAULT),
            totalFiles: allPaths.length,
        });

        for (const { p } of scored) {
            execution?.check();
            if (myGen !== this.fileTermsGen) return; // инвалидировано в процессе
            const file = this.app.vault.getAbstractFileByPath(p);
            if (!(file instanceof TFile)) continue;
            try {
                const content = await this.app.vault.cachedRead(file);
                // A modify/create/delete while awaiting I/O invalidates this
                // worker's whole snapshot. Never repopulate stale vocabulary.
                if (myGen !== this.fileTermsGen) return;
                const hash = typeof this.hashContentCooperatively === 'function'
                    ? await this.hashContentCooperatively(content, execution, () => myGen === this.fileTermsGen) : cyrb53(content);
                if (hash === null) return;
                if (this.fileHashes.get(p) !== hash) {
                    const pages = typeof this.parsePagesCooperatively === 'function'
                        ? await this.parsePagesCooperatively(content, execution, () => myGen === this.fileTermsGen)
                        : this.parsePages(content);
                    execution?.check();
                    if (myGen !== this.fileTermsGen) return;
                    const allTerms = new Set<string>();
                    for (const { ru, en } of pages.values()) {
                        execution?.check();
                        if (myGen !== this.fileTermsGen) return;
                        if (execution?.needsYield()) await execution.yield();
                        if (myGen !== this.fileTermsGen) return;
                        for (const t of tokenize((ru + ' ' + en).toLowerCase(), 3)) {
                            // [KS-3 / память] интернинг — строки разделяются
                            // между файлами (70–80% пересечения словарей).
                            allTerms.add(internToken(this.tokenVocabulary, t));
                        }
                    }
                    if (myGen !== this.fileTermsGen) return;
                    this.fileTermsCache.set(p, allTerms);
                    this.fileHashes.set(p, hash);
                    // The next phase commonly opens the same candidate. Reuse
                    // this parse instead of reading and tokenizing it again.
                    if (this.parsedPagesCache && this.cacheOrder && typeof this.extractPdfPath === 'function') {
                        this.parsedPagesCache.set(p, { path: p, pdfPath: this.extractPdfPath(content), contentHash: hash, pages, allTerms });
                        this.cacheOrder = this.cacheOrder.filter(path => path !== p);
                        this.cacheOrder.push(p);
                        while (this.cacheOrder.length > this.MAX_PARSED_CACHE) this.parsedPagesCache.delete(this.cacheOrder.shift()!);
                    }
                }
            } catch { execution?.check(); /* skip unreadable source */ }
            await yieldToEventLoop();
        }
    }

    /**
     * [KS-3 / L1] Скоринг файлов по уже собранному fileTermsCache (точный
     * ключ ∪ стем-совпадение — прежняя семантика Фазы 1, вынесена в метод
     * для переиспользования L0-доборкой).
     */
    private scoreFilesFromTermsCache(
        concepts: ReadonlyArray<{ terms: string[]; abbreviations?: string[] }>,
        fileScores: Map<string, number>,
        scopeFiles?: readonly string[],
        exactScopeFiles?: readonly string[],
    ): void {
        // This cache knows file-level vocabulary, not positions. A synthetic
        // posting page is only a recall-preserving candidate filter; phase 2
        // still verifies phrase adjacency and all required concepts on real text.
        const candidatePage = [1];
        const exact = exactScopeFiles ? new Set(exactScopeFiles) : null;
        const inScope = exact ? (path: string) => exact.has(path) : translationScopePredicate(scopeFiles);
        for (const [path, tokens] of this.fileTermsCache) {
            if (!inScope(path)) continue;
            const postings = new Map<string, number[]>();
            for (const token of tokens) {
                const word = foldYo(token.toLowerCase());
                postings.set(word, candidatePage);
                postings.set(searchTermKey(word), candidatePage);
            }
            for (const concept of concepts) {
                const hasShortAcronym = concept.terms.some(term => term.trim().length === 2
                    && (concept.abbreviations ?? []).some(a => foldYo(a.trim().toLowerCase()) === foldYo(term.trim().toLowerCase())));
                // Vocabulary excludes two-character tokens. Such a term is an
                // unknown, not a negative file match; verify it on real pages.
                if (hasShortAcronym || conceptPages(postings, concept.terms).length > 0)
                    fileScores.set(path, (fileScores.get(path) ?? 0) + 1);
            }
        }
    }

    /**
     * [KS-3 / L2] Фоновой warm-up словаря корпуса (прежний eager-обход):
     * запуск ТОЛЬКО настройкой bodyLinearWarmup='idle' (default 'off') —
     * setTimeout(0), yield на файл, прогресс в debug-лог, отмена при первом
     * пользовательском запросе (warmupAborted ставится в findRareTerms).
     */
    scheduleLinearWarmup(): void {
        if (this.warmupScheduled) return;
        const settings = (this.plugin as any)?.settings;
        const mode = settings?.searchEngine?.bodyLinearWarmup ?? settings?.bodyLinearWarmup;
        if (mode !== 'idle') return;
        this.warmupScheduled = true;
        DebugLogger.lib?.info?.('[KS-3/L2] linear warm-up scheduled (idle)', {});
        setTimeout(() => {
            this.warmupAborted = false;
            this.ensureFileTermsBuilt().then(() => {
                DebugLogger.lib?.info?.('[KS-3/L2] linear warm-up complete', {
                    filesCached: this.fileTermsCache.size,
                    aborted: this.warmupAborted,
                });
            }).catch(() => { /* warm-up не критичен */ });
        }, 0);
    }

    // ── Главный API: findRareTerms ─────────────────────────────────────

    /**
     * Найти страницы в .translations.md с редкими терминами запроса
     * (не из заголовков/outline-заметок). Линейный движок — фолбэк
     * кеш-движка BodySearchCache.searchInFiles (паритет по политикам).
     *
     * Двухфазный поиск:
     *   Фаза 1 (файловый фильтр): по каждому концепту — файлы, чей allTerms
     *     содержит термин (точное совпадение) или стем-префикс (русские
     *     слова ≥6 симв. — инфлексия: «желчная» в запросе может лежать в
     *     файле как «желчной»). Файлы ранжируются покрытием концептов,
     *     верхние maxFilesToScan идут дальше.
     *   Фаза 2 (постраничный скан): каждый файл парсится (LRU-кеш),
     *     постраничное покрытие через checkConceptsCoverage; страницы с
     *     покрытием ≥ minConcepts → BodyMatch.
     *
     * @param concepts  Массив Concept (каждый с terms: string[]).
     * @param opts      SearchOptions (maxResults, minConcepts, maxFilesToScan,
     *                  scopeFiles).
     * @returns         BodyMatch[] по убыванию score, максимум maxResults;
     *                  пусто, если ни один файл не прошёл Фазу 1 или ни одна
     *                  страница — Фазу 2.
     */
    async findRareTerms(
        concepts: Concept[],
        opts: SearchOptions = {},
    ): Promise<BodyMatch[]> {
        opts.execution?.check();
        const cacheKey = this.hashConcepts(concepts, opts);
        const chapterMode = opts.matchScope === 'chapter' && !!opts.resolveChapter && Array.isArray(opts.hardConceptIdx);
        // Chapter boundaries depend on the current outline, not only translation generation.
        const cached = chapterMode ? undefined : this.queryCache.get(cacheKey);
        // [H-2 FIX / ВОЛНА 3] Возврат из кеша — КОПИЯ, не ссылка: потребители
        // (BodyContour:461-464 домен-буст ×1.25; :620-622 emergency-IDF
        // ×(1+idfSum·0.25)) мутируют m.score, и повтор идентичного запроса
        // применял множители ПОВТОРНО к уже накрученным скорам (компаунд
        // score₀×(1+k)ⁿ); тег domainPriority протекал между вызовами.
        // Кеш хранит pristine-снапшот, мутации вызывателя его не касаются.
        if (cached) return cached.map(m => ({ ...m }));

        const maxResults = opts.maxResults ?? 40;
        // [KH-7 / P0-d / Спринт 1 §3.2 — часть 1] Кламп порога размером
        // входного набора: частичный фолбэк передаёт ПОДМНОЖЕСТВО uncovered
        // с порогом ПОЛНОГО набора → Фаза 1 требовала files ≥ minConcepts
        // из подмножества длиной < minConcepts → пусто всегда (no-op P2-12,
        // TX2). Кламп внутри движка защищает и других вызывателей; для
        // полного вызова — no-op (minConcepts ≤ concepts.length по построению).
        const minConcepts = Math.min(
            opts.minConcepts ?? Math.min(2, concepts.length),
            Math.max(1, concepts.length),
        );
        // Дефолтного капа НЕТ — паритет с кеш-движком (полный обход).
        // maxFilesToScan — опциональный safety-valve: если передан явно
        // конечным числом, применяется ПОСЛЕ coverage-сортировки Фазы 1
        // (slice ниже — уже по отсортированному списку): отсекаются худшие
        // по coverage файлы, а не случайные.
        const maxFilesToScan = opts.fullScan ? Infinity : opts.maxFilesToScan ?? Infinity;

        // [KS-3 / §5.3] L2-warm-up прерывается первым пользовательским
        // запросом («отмена при первом пользовательском запросе»). До фикта
        // холодный findRareTerms ОДНИМ вызовом строил словарь всего корпуса
        // (18–40 с + 200–600 МБ, KS-3) в пути запроса.
        this.warmupAborted = true;

        // ── [KS-3 / §5.3] Диспетчеризация Фазы 1: L0 / L1 ───────────────
        // L0: postings-листы termPages кеша v6 (без чтения файлов, без
        // ensureFileTermsBuilt). L1: ленивая доборка fileTerms по
        // кандидатным книгам (ранжирование по именам, стандартный кап 60).
        // Комбинированный кандидат-набор (риск §5.3-а): концепты, не
        // найденные в L0 (не-словарные/редкие формы), добираются через L1.
        const bodySearchCache = this.getBodySearchCache();
        const cacheState = {
            enabled: bodySearchCache !== null
                && (this.plugin as any)?.settings?.bodySearchCacheEnabled !== false,
            filesCount: bodySearchCache ? (bodySearchCache as any).getStats?.()?.filesCount
                ?? (bodySearchCache as any).filesCount ?? 0 : 0,
        };
        let bookDfSnapshot: CorpusStatistics | null = null;
        if (opts.bookSearch && opts.concentrationMode && cacheState.enabled) {
            try { bookDfSnapshot = (bodySearchCache as any)?.getDfCorpus?.() ?? null; }
            catch { opts.execution?.check(); }
        }
        // A forced full pass cannot use partial exact-term postings as a
        // complete file filter: an inflected match in another file may be
        // absent even when the same concept has a posting elsewhere.
        const hasShortAcronym = concepts.some(c => c.terms.some(term => term.trim().length === 2
            && (c.abbreviations ?? []).some(a => foldYo(a.trim().toLowerCase()) === foldYo(term.trim().toLowerCase()))));
        const linearSource = opts.fullScan || opts.forceLinear || hasShortAcronym ? 'L1' : pickLinearSource(concepts, cacheState);

        DebugLogger.lib?.info?.('TranslationIndex.findRareTerms: starting', {
            conceptsCount: concepts.length,
            conceptsTerms: concepts.map(c => c.terms.slice(0, 3)),
            linearSource,
            cacheFiles: cacheState.filesCount,
            fileTermsCacheSize: this.fileTermsCache.size,
            minConcepts,
            verifyConcepts: opts.verifyConcepts ? opts.verifyConcepts.length : undefined,
        });

        // ── Фаза 1: файловый фильтр (со стем-сопоставлением) ────────
        // Стем для русских слов: «желчная» в запросе может лежать в файле
        // как «желчной», «желчным» и т.д.
        const fileScores = new Map<string, number>();
        let incomplete = false;
        const reportIncomplete = (reason: 'unindexed-files' | 'linear-files', paths: string[]) => {
            const remaining = paths.filter(path => !this.fileTermsCache.has(path)).length;
            if (!remaining) return;
            incomplete = true;
            const detail = { reason, total: paths.length, remaining };
            DebugLogger.lib?.warn?.('findRareTerms: files remain unchecked or unreadable', detail);
            try { opts.onIncomplete?.(detail); } catch { /* telemetry cannot break search */ }
        };
        const allScopedPaths = opts.exactScopeFiles ?? (typeof this.getAllTransPaths === 'function'
            ? this.getAllTransPaths().filter(translationScopePredicate(opts.scopeFiles)) : []);
        const l0MissingConcepts: Array<{ terms: string[] }> = [];
        if (linearSource === 'L0' && bodySearchCache
            && typeof (bodySearchCache as any).filesWithTerm === 'function') {
            // [KS-3 / L0] Файлы концепта = termPages.get(терм).length > 0
            // ∪ стем-ключи — та же дисциплина, что Phase A кеш-движка.
            // O(термы × файлы) лукапов по готовым постинг-листам — 0 чтений.
            for (const concept of concepts) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                const matchingFiles = new Set<string>();
                for (const term of concept.terms) {
                    opts.execution?.check();
                    if (opts.execution?.needsYield()) await opts.execution.yield();

                    const tl = term.toLowerCase();
                    if (tl.length < 3) continue;
                    try {
                        for (const f of (bodySearchCache as any).filesWithTerm(tl) as string[]) {
                            opts.execution?.check();
                            if (opts.execution?.needsYield()) await opts.execution.yield();

                            matchingFiles.add(f);
                        }
                    } catch { opts.execution?.check(); /* L0-лукап не имеет права ломать Фазу 1 */ }
                }
                if (matchingFiles.size === 0) {
                    l0MissingConcepts.push(concept);
                    continue;
                }
                for (const f of matchingFiles) {
                    opts.execution?.check();
                    if (opts.execution?.needsYield()) await opts.execution.yield();

                    fileScores.set(f, (fileScores.get(f) || 0) + 1);
                }
            }
            // A posting is evidence only about files actually present in the
            // persistent index. Recently invalidated or not-yet-indexed files
            // need their own bounded linear lookup even if the term occurs in
            // some other indexed file.
            const unknown = typeof (bodySearchCache as any).hasIndexedFile === 'function'
                ? allScopedPaths.filter(path => !(bodySearchCache as any).hasIndexedFile(path)) : allScopedPaths;
            const l1Budget = Math.max(1, Number.isFinite(opts.maxFilesToScan)
                ? opts.maxFilesToScan! : LINEAR_L1_MAX_FILES_DEFAULT);
            const beforeL1 = this.fileTermsCache.size;
            if (unknown.length) {
                await awaitSearch(opts.execution, () => this.buildFileTermsForCandidates(concepts, l1Budget, unknown, opts.execution,
                    opts.exactScopeFiles ? unknown : undefined));
            }
            const usedL1 = Math.max(0, this.fileTermsCache.size - beforeL1);
            const remainingBudget = Math.max(0, l1Budget - usedL1);
            if (l0MissingConcepts.length > 0) {
                DebugLogger.lib?.info?.('[KS-3/L0] концепты вне termPages-индекса — L1-доборка по именам', {
                    missing: l0MissingConcepts.map(c => c.terms[0]?.slice(0, 30)),
                });
                if (remainingBudget > 0) {
                    await awaitSearch(opts.execution, () => this.buildFileTermsForCandidates(l0MissingConcepts, remainingBudget, opts.scopeFiles, opts.execution, opts.exactScopeFiles));
                }
                this.scoreFilesFromTermsCache(l0MissingConcepts, fileScores, opts.scopeFiles, opts.exactScopeFiles);
            }
            if (unknown.length) {
                // L0 missed these paths entirely. Recompute their score from
                // all concepts, without double-counting l0MissingConcepts.
                for (const path of unknown) fileScores.delete(path);
                this.scoreFilesFromTermsCache(concepts, fileScores, unknown, opts.exactScopeFiles ? unknown : undefined);
                reportIncomplete('unindexed-files', unknown);
            }
            if (l0MissingConcepts.length) reportIncomplete('linear-files', allScopedPaths);
        } else {
            // [KS-3 / L1] Кеш выключен/пуст: ленивая доборка словаря ТОЛЬКО по
            // кандидатным книгам (≤ LINEAR_L1_MAX_FILES_DEFAULT; ранжирование
            // по именам — outline-хот-лист недоступен внутри движка, §5.3-п.2).
            // Прежнее поведение (eager-обход ВСЕГО корпуса первым вызовом)
            // — только L2-warm-up (scheduleLinearWarmup, ниже).
            await awaitSearch(opts.execution, () => this.buildFileTermsForCandidates(concepts,
                opts.fullScan ? Number.MAX_SAFE_INTEGER : opts.maxFilesToScan ?? LINEAR_L1_MAX_FILES_DEFAULT,
                opts.scopeFiles, opts.execution, opts.exactScopeFiles));
            this.scoreFilesFromTermsCache(concepts, fileScores, opts.scopeFiles, opts.exactScopeFiles);
            reportIncomplete('linear-files', allScopedPaths);
        }

        const candidateFiles = [...fileScores.entries()]
            .filter(([_, c]) => c >= minConcepts)
            .sort((a, b) => b[1] - a[1])
            .map(([f]) => f);

        // [DOMAIN] Если передан scopeFiles — фильтруем candidateFiles.
        let scopedCandidateFiles = candidateFiles;
        if (opts.exactScopeFiles || (opts.scopeFiles && opts.scopeFiles.length > 0)) {
            const exact = opts.exactScopeFiles ? new Set(opts.exactScopeFiles) : null;
            scopedCandidateFiles = candidateFiles.filter(exact ? path => exact.has(path) : translationScopePredicate(opts.scopeFiles));
            // Фолбэка к НЕскоупным кандидатам НЕТ: если домен-скоуп нашёл
            // translation-файлы, но ни в одном нет терминов — возвращаем пусто
            // (не полный поиск по vault). Вызыватель (tryDomainThenBody-
            // Fallback) сделает полный body-поиск отдельным шагом — честное
            // domain-first поведение.
            DebugLogger.lib?.info?.('findRareTerms: domain scope filtering', {
                scopeFiles: opts.exactScopeFiles?.length ?? opts.scopeFiles?.length ?? 0,
                candidatesBefore: candidateFiles.length,
                candidatesAfter: scopedCandidateFiles.length,
            });
        }

        // Restrict to the requested domain before applying the work budget;
        // otherwise unrelated files can occupy every slot without being read.
        if (Number.isFinite(maxFilesToScan) && scopedCandidateFiles.length > maxFilesToScan) {
            incomplete = true;
            try { opts.onIncomplete?.({ reason: 'linear-files', total: scopedCandidateFiles.length,
                remaining: scopedCandidateFiles.length - maxFilesToScan }); } catch { /* telemetry is best effort */ }
        }
        scopedCandidateFiles = scopedCandidateFiles.slice(0, maxFilesToScan);
        DebugLogger.lib?.info?.('TranslationIndex.findRareTerms: phase 1 done', {
            conceptsCount: concepts.length,
            fileScoresSize: fileScores.size,
            candidatesCount: scopedCandidateFiles.length,
            totalFiles: this.fileTermsCache.size,
        });

        if (scopedCandidateFiles.length === 0) return [];

        // ── Фаза 2: постраничный скан ────────────────────────────────
        const matches: BodyMatch[] = [];
        let totalPagesScanned = 0;
        let totalPagesMatched = 0;
        let filesReused = 0;
        let driverPagesChecked = 0;
        let driverFilesReused = 0;
        let unreadableFiles = 0;
        // The global query cache deliberately excludes incomplete searches. Keep
        // completed *individual files* within this request instead, so rescue
        // and exhaustive background waves do not reread the previous wave.
        // Chapter mode depends on live outline boundaries and is kept separate.
        const memoGeneration = this.fileTermsGen;
        const memoKey = !chapterMode && opts.linearScanMemo
            ? this.hashConcepts(concepts, { ...opts, scopeFiles: undefined, maxFilesToScan: undefined,
                maxResults: undefined, forceLinear: undefined, fullScan: undefined }) : undefined;
        let fileMemo = memoKey ? opts.linearScanMemo!.get(memoKey) : undefined;
        if (memoKey && !fileMemo) {
            fileMemo = new Map();
            opts.linearScanMemo!.set(memoKey, fileMemo);
            // Keep request memory bounded even if multiple rescue variants run.
            while (opts.linearScanMemo!.size > 8) opts.linearScanMemo!.delete(opts.linearScanMemo!.keys().next().value!);
        }
        for (const [fileIndex, path] of scopedCandidateFiles.entries()) {
            opts.execution?.check();
            if (opts.execution?.needsYield()) await opts.execution.yield();

            if (!opts.bookSearch && !opts.fullScan && !chapterMode && matches.length >= maxResults * 5) {
                incomplete = true;
                try { opts.onIncomplete?.({ reason: 'linear-files', total: scopedCandidateFiles.length,
                    remaining: scopedCandidateFiles.length - fileIndex }); } catch { /* telemetry is best effort */ }
                break;
            }
            const fileStart = matches.length;

            const remembered = this.fileTermsGen === memoGeneration ? fileMemo?.get(path) : undefined;
            if (remembered) {
                matches.push(...remembered.map(m => ({ ...m, perConcept: m.perConcept?.slice() })));
                filesReused++;
                if (!opts.bookSearch && opts.fullScan && matches.length > maxResults * 5) {
                    matches.sort((a, b) => b.score - a.score);
                    matches.length = maxResults * 5;
                }
                continue;
            }

            const parsed = await awaitSearch(opts.execution, () => this.parseFile(path));
            if (!parsed) { unreadableFiles++; continue; }

            DebugLogger.lib?.info?.('TranslationIndex.findRareTerms: scanning file', {
                file: path.split('/').pop(),
                pagesCount: parsed.pages.size,
                pdfPath: parsed.pdfPath,
            });

            let chapterPages: Set<number> | undefined;
            const fullConcepts = opts.verifyConcepts?.length ? opts.verifyConcepts : concepts;
            const driver = opts.driverConceptIdx;
            if (chapterMode && driver !== undefined && opts.hardConceptIdx!.includes(driver) && fullConcepts[driver]) {
                const concept = fullConcepts[driver];
                const key = JSON.stringify([memoGeneration, [...concept.terms].sort(), [...(concept.abbreviations ?? [])].sort()]);
                let memo = opts.driverPagesMemo?.get(key);
                if (opts.driverPagesMemo && !memo) {
                    opts.driverPagesMemo.set(key, memo = new Map());
                    while (opts.driverPagesMemo.size > 8) opts.driverPagesMemo.delete(opts.driverPagesMemo.keys().next().value!);
                }
                const cachedPages = this.fileTermsGen === memoGeneration ? memo?.get(path) : undefined;
                const driverPages: number[] = cachedPages ? cachedPages.slice() : [];
                if (cachedPages) driverFilesReused++;
                if (!cachedPages) {
                    for (const [page, text] of parsed.pages) {
                        opts.execution?.check();
                        if (opts.execution?.needsYield()) await opts.execution.yield();
                        driverPagesChecked++;
                        if (checkConceptsCoverage(`${text.ru}\n\n${text.en}`, [concept]).perConcept[0]) driverPages.push(page);
                    }
                    if (memo && this.fileTermsGen === memoGeneration && driverPages.length <= 4096) {
                        memo.set(path, driverPages.slice());
                        while (memo.size > 160) memo.delete(memo.keys().next().value!);
                    }
                }
                chapterPages = await awaitSearch(opts.execution, () => chapterCandidatePages(parsed.pdfPath, driverPages, parsed.pages.keys(), opts.resolveChapter!, opts.execution));
            }
            for (const [page, { ru, en }] of parsed.pages) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                if (chapterPages && !chapterPages.has(page)) continue;
                totalPagesScanned++;
                const combined = ru + '\n\n' + en;
                // [KH-7 / P0-d / §3.2 — часть 2] Полный AND: при частичном
                // фолбэке (verifyConcepts передан) покрытие и гейт считаются
                // по ПОЛНОМУ набору концептов запроса — additional-only
                // страницы (E5: «терапия+кошки» без «поджелудочной железы»)
                // НЕ проходят, словоформные — проходят (TX2). Скор/разбор
                // мэтча — тоже по полному набору (честная полнота страницы).
                const verify = opts.verifyConcepts;
                const gateConcepts = verify && verify.length > 0 ? verify : concepts;
                const gateMinConcepts = verify && verify.length > 0
                    ? (opts.verifyMinConcepts ?? minConcepts) : minConcepts;
                const coverage = checkConceptsCoverage(combined, gateConcepts);

                // AND-фильтр по главным концептам: если minConcepts равен
                // числу главных — требуются ВСЕ главные. Не даёт страницам
                // из одних частых терминов («собака») проходить фильтр.
                // passesBodyConceptFilter (TextUtils, канонический источник)
                // считает ТОЛЬКО главные концепты — additional (species/
                // subsubject) бустят scoreMatch, но НЕ замещают отсутствующие
                // главные (иначе страница «алопеция+зуд+собака» проходила бы
                // при mains={алопеция,зуд,эозинофилы}).
                // [P0-b / §10.3 стадия 4-5] Full-AND v2: все R_hard обязаны
                // присутствовать (hardConceptIdx передан вместе с полным
                // набором концептов); не передан — прежний фильтр.
                if (chapterMode) {
                    if (coverage.matchedConcepts === 0) continue;
                } else if (Array.isArray(opts.hardConceptIdx)) {
                    if (!passesBodyConceptFilterV2(coverage, gateConcepts, opts.hardConceptIdx)) continue;
                } else if (!passesBodyConceptFilter(coverage, gateConcepts, gateMinConcepts)) continue;

                // [P0-b / R4 + S2-E / Р5-3 — Спринт 2] REFERENCES-гейт
                // линейного пути: детектор по тексту (isLikelyReferences:
                // годы ≥ 8 и ≥ 3/КБ — тот же источник, что у индексации
                // pageFlags). Политика: 'exclude' (default) — исключение;
                // 'badge' — не исключать (до-P0-b поведение; пометка —
                // confirm-стадия, ConfirmedHit.isReferences).
                if (opts.referencesPolicy !== 'badge' && isLikelyReferences(combined)) continue;

                // Пропуск индексных страниц (оглавления).
                const lines = combined.split('\n').filter(l => l.trim().length > 0);
                const shortLines = lines.filter(l => l.trim().length < 80).length;
                const pageRefCount = (combined.match(/\b\d{1,3}\b/g) || []).length;
                const isLikelyIndex = lines.length > 20 && shortLines / lines.length > 0.7
                    && pageRefCount > lines.length * 0.3;
                if (isLikelyIndex) {
                    DebugLogger.lib?.debug?.('[BodySearch] Skipping index page', { page });
                    continue;
                }

                totalPagesMatched++;
                // [KH-7] сниппет — по концептам ГЕЙТА (полный набор при
                // verify): окно лучшего кластера ищется по всем словам запроса.
                // Prefer the language which actually covers more of this query;
                // short translated text can be the only meaningful match.
                const snippetSource = chapterMode ? combined
                    : (checkConceptsCoverage(ru, gateConcepts).matchedConcepts >= checkConceptsCoverage(en, gateConcepts).matchedConcepts && ru.trim()
                        ? ru : (en || ru));
                let snippet = extractBestSnippet(snippetSource, gateConcepts as Concept[], 800);
                if (chapterMode) {
                    // Preserve page-local evidence for every covered hard term;
                    // a single 800-character window can omit distant matches.
                    for (const i of opts.hardConceptIdx ?? []) {
                        if (!coverage.perConcept[i] || !gateConcepts[i]
                            || checkConceptsCoverage(snippet, [gateConcepts[i]]).perConcept[0]) continue;
                        let extra = extractBestSnippet(combined, [gateConcepts[i]], 800);
                        // extractBestSnippet uses literal positions; recover
                        // inflected aliases with overlapping verified windows.
                        if (!checkConceptsCoverage(extra, [gateConcepts[i]]).perConcept[0]) {
                            for (let start = 0; start < combined.length; start += 400) {
                                const window = combined.slice(start, start + 1200);
                                if (checkConceptsCoverage(window, [gateConcepts[i]]).perConcept[0]) { extra = window; break; }
                            }
                        }
                        if (extra && !snippet.includes(extra)) snippet += `\n\n${extra}`;
                    }
                }
                // [KH-7] скор — по полному набору (честная полнота страницы).
                const score = this.scoreMatch(coverage, gateConcepts.length);
                const cd = opts.bookSearch && opts.concentrationMode
                    ? concentrationPageScore(combined, gateConcepts, bookDfSnapshot, { bookSearch: true }) : null;

                matches.push({
                    transFilePath: path,
                    pdfPath: parsed.pdfPath,
                    page,
                    snippet,
                    matchedConcepts: coverage.matchedConcepts,
                    perConcept: coverage.perConcept,  // разбор мэтча — по концептам гейта (KH-7: полный набор при verify)
                    score,
                    cdScore: cd?.cd,
                    lenKb: cd?.lenKb,
                    // [KM-14 / P0-d] Маркер линейного происхождения: шкала
                    // (×10 + бонусы) несоизмерима с CD/G каскада — полки
                    // не смешиваются (bodyBuildShelf), телеметрия — доля
                    // линейных в топ-полке.
                    isLinear: true,
                });
            }
            // Cache only completed, reasonably sized file scans and only while
            // the source generation is unchanged; unreadable/stale files never
            // become negative evidence. Keep independent copies from consumers.
            if (fileMemo && this.fileTermsGen === memoGeneration && matches.length - fileStart <= 256) {
                fileMemo.delete(path);
                fileMemo.set(path, matches.slice(fileStart).map(m => ({ ...m, perConcept: m.perConcept?.slice() })));
                while (fileMemo.size > 160) fileMemo.delete(fileMemo.keys().next().value!);
            }
            if (chapterMode) {
                const fileMatches = matches.splice(fileStart);
                matches.push(...await awaitSearch(opts.execution, () => collectChapterMatches(fileMatches, opts.hardConceptIdx!, opts.driverConceptIdx, opts.resolveChapter!, opts.execution, opts.bookSearch === true)));
            } else if (!opts.bookSearch && opts.fullScan && matches.length > maxResults * 5) {
                // Scan the full corpus while keeping only the best bounded
                // set; sorting is stable for equally scored matches.
                matches.sort((a, b) => b.score - a.score);
                matches.length = maxResults * 5;
            }
        }

        if (unreadableFiles) {
            incomplete = true;
            try { opts.onIncomplete?.({ reason: 'linear-files', total: scopedCandidateFiles.length, remaining: unreadableFiles }); }
            catch { /* telemetry cannot break search */ }
        }

        DebugLogger.lib?.info?.('TranslationIndex.findRareTerms: phase 2 done', {
            totalPagesScanned,
            totalPagesMatched,
            filesReused,
            driverPagesChecked,
            driverFilesReused,
            driver: opts.driverConceptIdx === undefined ? undefined : (opts.verifyConcepts ?? concepts)[opts.driverConceptIdx]?.source,
            matchesCount: matches.length,
        });

        matches.sort((a, b) => b.score - a.score);
        const top = opts.bookSearch ? matches : matches.slice(0, maxResults);

        // [H-2 FIX / ВОЛНА 3] Храним pristine-снапшот (копии), мутации
        // вызывателя (бусты/сортировка/теги) не касаются записи кеша.
        const snapshot = top.map(m => ({ ...m }));
        opts.execution?.check();
        if (!chapterMode && !incomplete) this.queryCache.set(cacheKey, snapshot);
        if (this.queryCache.size > this.MAX_QUERY_CACHE) {
            const firstKey = this.queryCache.keys().next().value;
            if (firstKey !== undefined) {
                this.queryCache.delete(firstKey);
            }
        }

        // H-2: вызывающий получает ту же частную копию, что и кеш-промах —
        // единая семантика владения для обоих путей.
        return top;
    }

    // ── Скоринг совпадений ─────────────────────────────────────────────

    /**
     * Скор страницы: matchedConcepts × 10 + бонусы за высокое покрытие.
     *
     * Усиление страниц с полным покрытием:
     *   - 75%+ покрытия (3/4, 4/4): +20;
     *   - 100% (все термины): ещё +10.
     * Страницы со всеми клиническими признаками доминируют над частичными
     * совпадениями. Пример для 4-концептного запроса:
     *   4/4 → 40+20+10 = 70;  3/4 → 30+20 = 50;  2/4 → 20;  1/4 → 10
     *   (отсеивается minConcepts=2).
     * Сниппет в скоринге не участвует (единая политика с кеш-движком/BM25;
     * штраф за длину сниппета снят — он был квазиконстантой ~−4 и смещал
     * порядок, параметр snippet из сигнатуры удалён).
     */
    private scoreMatch(
        coverage: { matchedConcepts: number },
        totalConcepts: number,
    ): number {
        let s = coverage.matchedConcepts * 10;
        // Бонусы за высокое покрытие (см. докблок метода)
        const coverageRatio = coverage.matchedConcepts / Math.max(1, totalConcepts);
        if (coverageRatio >= 0.75) s += 20;
        if (coverage.matchedConcepts === totalConcepts) s += 10;
        return s;
    }

    // ── Хелперы ──────────────────────────────────────────────────────────

    /**
     * Хэш массива концептов для ключа кеша запроса — стабилен относительно
     * порядка вызова (термины сортируются внутри концепта, концепты —
     * между собой).
     *
     * В ключе также SearchOptions, влияющие на результат:
     *   - scopeFiles (domain-скоуп vs полный поиск — разные результаты);
     *   - maxResults (сколько мэтчей возвращается);
     *   - minConcepts (какие страницы проходят фильтр);
     *   - maxFilesToScan (какие файлы сканируются).
     * Без этого domain-скоуп поиск мог бы получить закешированный результат
     * полного поиска с теми же концептами — молчаливая потеря полноты/скоупа.
     */
    private hashConcepts(concepts: Concept[], opts: SearchOptions = {}): string {
        // Concept order matters: coverage vectors and driver indices are positional.
        const describe = (items: Concept[]) => items.map(c => ({
            ...c, terms: [...c.terms].sort(),
        }));
        return cyrb53(JSON.stringify({
            concepts: describe(concepts),
            // Only result-affecting options belong in this key. Execution is
            // per request and mutable; resolveChapter bypasses this cache.
            options: {
                maxResults: opts.maxResults, minConcepts: opts.minConcepts,
                maxFilesToScan: opts.maxFilesToScan, fullScan: opts.fullScan, forceLinear: opts.forceLinear,
                scopeFiles: opts.scopeFiles?.slice().sort(), exactScopeFiles: opts.exactScopeFiles?.slice().sort(), bookSearch: opts.bookSearch,
                concentrationMode: opts.concentrationMode, verifyMinConcepts: opts.verifyMinConcepts,
                verifyConcepts: describe(opts.verifyConcepts ?? []), hardConceptIdx: opts.hardConceptIdx,
                driverConceptIdx: opts.driverConceptIdx, referencesPolicy: opts.referencesPolicy,
                matchScope: opts.matchScope,
            },
            generation: this.fileTermsGen,
        })).toString(36);
    }
}

// ============================================================================
//  BodyConfirmer — body-подтверждение top-N кандидатов deep-поиска.
//
//  Для каждого LibraryHit (кандидат с зарезолвленным pdfName + pdfPage):
//    1. Резолв pdfName → TFile (linktext → файл vault).
//    2. findTranslationFile(pdfFile) → TFile перевода (PdfTranslationHelper).
//    3. getTranslationForPages — окно страниц вокруг pdfPage одним парсом.
//    4. По каждой странице — покрытие концептов (checkConceptsCoverage:
//       word-boundary + стем).
//    5. Лучшая страница (максимум различных концептов).
//    6. bodyBoost = 1.0 + min(1.0, взвешенное покрытие) —
//       computeWeightedCoverage; диапазон [1.0, 2.0]: 1.0 = нет мэтча
//       (без перестановки), 2.0 = полное покрытие.
//    7. bodySnippet вокруг лучшего кластера концептов (windowChars).
//    8. ConfirmedHit[] с bodyBoost/bodySnippet/bodyPage.
//
//  Вызыватель (LibraryDeepSearch) сортирует по finalScore = originalScore ×
//  bodyBoost и подмешивает bodySnippet в итоговый текст, если
//  winner.bodyBoost > 1.0.
//
//  КОНСТРУКТОР: вторым аргументом принимает pdfHelper (так вызывает
//  LibraryRetriever); текст страниц берётся через
//  PdfTranslationHelper.findTranslationFile + getTranslationForPages.
// ============================================================================
export class BodyConfirmer {
    /**
     * @param app       Инстанс Obsidian App.
     * @param pdfHelper PdfTranslationHelper — findTranslationFile +
     *                  getTranslationForPages (доставка текста страниц).
     */
    constructor(
        private app: App,
        private pdfHelper: any,
    ) {
        // Без собственных кешей — BodyConfirmer без состояния; кеширование
        // текста страниц — на стороне pdfHelper (structuredTextCache).
    }

    /**
     * Переранжирование top-N LibraryHit'ов по body-доказательствам.
     *
     * Для каждого hit:
     *   - резолв pdfName → TFile;
     *   - findTranslationFile → TFile перевода;
     *   - getTranslationForPages для окна ПОЛНОГО размера pagesPerHit вокруг
     *     pdfPage: [p−⌊pagesPerHit/2⌋ … p+pagesPerHit−⌊pagesPerHit/2⌋−1]
     *     (при pagesPerHit=10 → [p−5, p+4] — ровно 10 страниц, НЕ «±10»);
     *   - страница с максимумом покрытия концептов;
     *   - bodyBoost (1.0..2.0);
     *   - bodySnippet (windowChars симв. вокруг лучшего кластера концептов).
     *
     * Хиты без резолвимого PDF/файла перевода → bodyBoost=1.0 (без эффекта
     * переранжирования — исходный порядок сохраняется).
     *
     * @param hits      LibraryHit[] (top-N кандидаты с зарезолвленными PDF-ссылками).
     * @param concepts  Concept[] (концепты запроса для body-мэтчинга).
     * @param opts      ConfirmHitsOptions (pagesPerHit — дефолт 10,
     *                  windowChars — дефолт 800).
     * @returns         ConfirmedHit[] — той же длины; bodyBoost заполнен у
     *                  каждого. НЕ пересортирован (финальную сортировку по
     *                  originalScore × bodyBoost делает вызыватель).
     */
    async confirmHits(
        hits: LibraryHit[],
        concepts: Concept[],
        opts?: ConfirmHitsOptions,
    ): Promise<ConfirmedHit[]> {
        opts.execution?.check();
        const pagesPerHit = opts?.pagesPerHit ?? 10;
        const windowChars = opts?.windowChars ?? 800;

        // Защита: пустой вход → пустой выход.
        if (!hits || hits.length === 0) return [];

        // Защита: нет концептов → bodyBoost не посчитать; возвращаем как есть.
        if (!concepts || concepts.length === 0) {
            return hits.map(h => ({ ...h, bodyBoost: 1.0 }) as ConfirmedHit);
        }

        DebugLogger.lib?.info?.('BodyConfirmer.confirmHits: starting', {
            hitsCount: hits.length,
            conceptsCount: concepts.length,
            pagesPerHit,
            windowChars,
            hits: hits.map(h => ({
                heading: h.heading?.slice(0, 40),
                pdfName: h.pdfName,
                pdfPage: h.pdfPage,
            })),
        });

        // До трёх независимых проверок одновременно; отмена прекращает добор партии.
        // Внешний try/catch: непредвиденный сбой confirmOneHit → отдаём все
        // хиты с bodyBoost=1.0 (без эффекта переранжирования) вместо
        // проброса ошибки вверх в gatherDeep → gather → баннер ошибки чата.
        let confirmed: ConfirmedHit[];
        try {
            confirmed = await awaitSearch(opts.execution, () => mapSearchLimited(hits, 3,
                hit => this.confirmOneHit(hit, concepts, pagesPerHit, windowChars, opts.execution), opts.execution));
        } catch (e) {
            opts.execution?.check();
            DebugLogger.lib?.warn?.('BodyConfirmer.confirmHits: unexpected error, returning hits with bodyBoost=1.0', {
                error: String(e),
                hitsCount: hits.length,
            });
            return hits.map(h => ({ ...h, bodyBoost: 1.0 }) as ConfirmedHit);
        }

        DebugLogger.lib?.info?.('BodyConfirmer.confirmHits: done', {
            results: confirmed.map(c => ({
                heading: c.heading?.slice(0, 40),
                bodyBoost: c.bodyBoost.toFixed(3),
                bodyPage: c.bodyPage,
                hasSnippet: !!c.bodySnippet,
            })),
        });

        return confirmed;
    }

    /**
     * Подтверждение одного LibraryHit: резолв PDF, доставка текста для
     * окна полного размера pagesPerHit вокруг hit.pdfPage ([p−5, p+4] при
     * pagesPerHit=10 — ровно 10 страниц, не «±10»), bodyBoost + сниппет.
     *
     * Возвращает ConfirmedHit с bodyBoost=1.0 при сбое любого шага
     * (PDF не найден / нет файла перевода / пустой текст страницы).
     */
    private async confirmOneHit(
        hit: LibraryHit,
        concepts: Concept[],
        pagesPerHit: number,
        windowChars: number,
        execution?: import('./SearchExecution').SearchExecution,
    ): Promise<ConfirmedHit> {
        execution?.check();
        const base: ConfirmedHit = { ...hit, bodyBoost: 1.0 };

        // Для подтверждения нужны pdfName + pdfPage.
        if (!hit.pdfName || typeof hit.pdfPage !== 'number') {
            return base;
        }

        // Резолв pdfName (linktext) → TFile.
        const pdfFile = this.resolvePdfFile(hit.pdfName);
        if (!pdfFile) {
            DebugLogger.lib?.warn?.('BodyConfirmer: could not resolve pdfFile', {
                pdfName: hit.pdfName,
                heading: hit.heading?.slice(0, 40),
            });
            return base;
        }

        // Файл перевода для этого PDF.
        let translationFile: TFile | null;
        try {
            translationFile = await awaitSearch(execution, () => this.pdfHelper.findTranslationFile(pdfFile, execution));
        } catch (e) {
            execution?.check();
            DebugLogger.lib?.warn?.('BodyConfirmer: findTranslationFile threw', {
                pdfName: hit.pdfName, error: String(e),
            });
            return base;
        }
        if (!translationFile) {
            DebugLogger.lib?.warn?.('BodyConfirmer: no translation file for PDF', {
                pdfName: hit.pdfName,
                heading: hit.heading?.slice(0, 40),
            });
            return base;
        }

        // Страницы для загрузки: окно ПОЛНОГО размера pagesPerHit вокруг
        // hit.pdfPage ([p−5, p+4] при 10) — строит buildPagesWindow.
        const pagesToFetch = this.buildPagesWindow(hit.pdfPage, pagesPerHit);
        if (pagesToFetch.length === 0) return base;

        // Загрузка текстов страниц пачкой (один парсинг через
        // getTranslationForPages).
        let pageTexts: Map<number, string>;
        try {
            pageTexts = await awaitSearch(execution, () => this.pdfHelper.getTranslationForPages(
                translationFile,
                pagesToFetch,
                pdfFile,
                undefined,  // libraryHeading
                false,      // skipSemantic
             execution));
        } catch (e) {
            execution?.check();
            DebugLogger.lib?.warn?.('BodyConfirmer: getTranslationForPages threw', {
                pdfName: hit.pdfName, error: String(e),
            });
            return base;
        }
        if (!pageTexts || pageTexts.size === 0) return base;

        // Схема приоритетов зависит от того, содержит ли ЗАГОЛОВОК хита
        // main-концепт:
        //   - заголовок содержит main (обычный каскадный кандидат — main уже
        //     найден в названии) → additional-приоритет (additional×2 +
        //     main×1.5): ищем НЕДОСТАЮЩЕЕ — страницу с additional-концептом;
        //   - заголовок НЕ содержит main (parents/explosion-кандидаты) →
        //     СИММЕТРИЯ: main и additional равнозначны (каждый ×2) — важно
        //     найти И main, И additional.
        // Проверка — тем же механизмом, что и скоринг страниц
        // (checkConceptsCoverage: word-boundary + стем), только по заголовку.
        const mainConceptsArr = concepts.filter(isMainConcept);
        let headingHasMain = true; // дефолт — консервативно, схема additional-приоритета
        if (mainConceptsArr.length > 0 && hit.heading) {
            const headingCov = checkConceptsCoverage(hit.heading, mainConceptsArr);
            headingHasMain = (headingCov?.matchedConcepts ?? 0) > 0;
        }

        // Страница с максимумом покрытия концептов.
        const best = this.findBestPage(pageTexts, concepts, headingHasMain);
        if (!best || best.matchedConcepts === 0) {
            // Текст найден, но концептов нет — bodyBoost остаётся 1.0.
            return base;
        }

        // bodyBoost — ВЗВЕШЕННОЕ покрытие (computeWeightedCoverage, тот же,
        // что в каскаде для computeCoveragePenalty), а не плоский счёт
        // matchedConcepts/totalConcepts: вид не должен весить как нозология —
        // иначе страница с 1 нозологией из 3 концептов (3.0/5.5 = 55%)
        // получала бы меньше буста, чем страница с видом+под-темой (2.5/5.5).
        // Диапазон [1.0, 2.0]: 1.0 — нет мэтчей, 2.0 — полное (весовое)
        // покрытие. Порядок страниц в findBestPage не меняется — меняется
        // только величина буста.
        const totalConcepts = Math.max(1, concepts.length);
        const coverage = Math.min(1.0, computeWeightedCoverage(best.matchedConceptList, concepts));
        const bodyBoost = 1.0 + coverage;

        // Сниппет вокруг лучшего кластера концептов.
        const snippet = extractBestSnippet(best.text, concepts, windowChars);

        DebugLogger.lib?.info?.('BodyConfirmer: hit confirmed', {
            heading: hit.heading?.slice(0, 40),
            pdfName: hit.pdfName,
            pdfPage: hit.pdfPage,
            bestPage: best.page,
            matchedConcepts: best.matchedConcepts,
            totalConcepts,
            weightedCoverage: coverage.toFixed(3), // фактическая база буста
            bodyBoost: bodyBoost.toFixed(3),
            snippetLength: snippet.length,
        });

        return {
            ...hit,
            bodyBoost,
            bodySnippet: snippet,
            bodyPage: best.page,
            // [Ф1c / Р5-3] пометка якоря на странице литературы — скор не меняет.
            isReferences: isLikelyReferences(best.text),
        };
    }

    /**
     * Резолв pdfName (linktext, возможно с суффиксом #page= или |алиасом)
     * в TFile. Делегирует LibraryPdfResolution.resolvePdfFile
     * (4 стратегии: викилинк → прямой путь → basename → fuzzy-префикс).
     */
    private resolvePdfFile(pdfName: string): TFile | null {
        return resolvePdfFileHelper(this.app, pdfName, '');
    }

    /**
     * Список номеров страниц для загрузки: окно ПОЛНОГО размера pagesPerHit —
     * [centerPage−⌊pagesPerHit/2⌋ … +pagesPerHit−1], ровно pagesPerHit
     * страниц. Пример: centerPage=50, pagesPerHit=10 → [45..54].
     * НЕ «±halfWindow»: симметричное ±5/±10 дало бы вдвое большее окно.
     * Нижняя граница зажата ≥1.
     */
    private buildPagesWindow(centerPage: number, pagesPerHit: number): number[] {
        if (pagesPerHit <= 0 || centerPage < 1) {
            return centerPage >= 1 ? [centerPage] : [];
        }
        const half = Math.floor(pagesPerHit / 2);
        const start = Math.max(1, centerPage - half);
        const pages: number[] = [];
        for (let p = start; p < start + pagesPerHit; p++) {
            pages.push(p);
        }
        return pages;
    }

    /**
     * Страница (из pageTexts) с максимумом различных концептов.
     * Возвращает { page, text, matchedConcepts, matchedConceptList } или null.
     *
     * Сопоставление концептов — делегат TextUtils.checkConceptsCoverage
     * (word-boundary + стем — русская инфлексия).
     *
     * headingHasMain — содержит ли заголовок хита main-концепт (считает
     * вызывающий):
     *   true  → additional-приоритет: additional×2 + main×1.5
     *           (main уже в названии главы — ищем недостающее);
     *   false → симметрия: (main + additional) × 2 каждый (заголовок без main,
     *           родители/explosion — оба типа концептов равнозначны).
     * Дефолт true — консервативное поведение для вызовов без заголовка.
     */
    private findBestPage(
        pageTexts: Map<number, string>,
        concepts: Concept[],
        headingHasMain: boolean = true,
    ): { page: number; text: string; matchedConcepts: number; matchedConceptList: Concept[] } | null {
        if (pageTexts.size === 0) return null;

        // Умеренный additional-приоритет: additional×2 + main×1.5.
        //   - только main на странице A, только additional на B → B побеждает
        //     (2.0 > 1.5);
        //   - main+additional на A, только main на B → A побеждает (3.5 > 1.5).
        const mainConcepts = concepts.filter(c => c.isMain);
        const additionalConcepts = concepts.filter(c => !c.isMain);

        let best: { page: number; text: string; matchedConcepts: number; matchedConceptList: Concept[]; finalScore: number } | null = null;

        for (const [pageNum, text] of pageTexts) {
            if (!text || typeof text !== 'string') continue;

            // Понижение индексных страниц (оглавлений).
            const lines = text.split('\n').filter(l => l.trim().length > 0);
            const shortLines = lines.filter(l => l.trim().length < 80).length;
            const pageRefCount = (text.match(/\b\d{1,3}\b/g) || []).length;
            const isLikelyIndex = lines.length > 20 && shortLines / lines.length > 0.7
                && pageRefCount > lines.length * 0.3;
            if (isLikelyIndex) {
                DebugLogger.lib?.debug?.('[BodySearch] Index page detected, penalizing', {
                    page: pageNum, lines: lines.length, shortLines, pageRefCount,
                });
            }

            const coverage = checkConceptsCoverage(text, concepts);
            const matchedConcepts = coverage.matchedConcepts;

            // Разделяем концепты на main/additional для приоритизации.
            let mainMatched = 0;
            let additionalMatched = 0;
            const matchedList: Concept[] = []; // список найденных — для weighted-coverage
            for (let i = 0; i < concepts.length; i++) {
                if (!coverage.perConcept[i]) continue;
                if (isMainConcept(concepts[i])) mainMatched++;
                else additionalMatched++;
                matchedList.push(concepts[i]);
            }

            // Базовые веса по схеме (см. докблок метода).
            let baseScore = headingHasMain
                ? additionalMatched * 2 + mainMatched * 1.5
                : (mainMatched + additionalMatched) * 2;

            // Штраф индексных страниц.
            if (isLikelyIndex) {
                baseScore = baseScore / 3;
            }

            // Множитель плотности — предпочтение страницам с высокой
            // плотностью концептов.
            const totalMatched = mainMatched + additionalMatched;
            const density = concepts.length > 0 ? totalMatched / concepts.length : 0;
            const finalScore = baseScore * (1 + density);

            if (!best || finalScore > best.finalScore) {
                best = { page: pageNum, text, matchedConcepts, matchedConceptList: matchedList, finalScore };
            }
        }

        if (!best) return null;
        DebugLogger.lib?.info?.('BodyConfirmer: findBestPage result', {
            bestPage: best.page,
            bestScore: best.finalScore.toFixed(2),
            mainConceptsCount: mainConcepts.length,
            additionalConceptsCount: additionalConcepts.length,
            headingHasMain, // какая схема применена
        });
        return { page: best.page, text: best.text, matchedConcepts: best.matchedConcepts, matchedConceptList: best.matchedConceptList };
    }
}

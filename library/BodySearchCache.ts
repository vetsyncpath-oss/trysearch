import { awaitSearch, isSearchCancelled, mapSearchLimited, SharedSearchWork, type SearchExecution } from './SearchExecution';
import { getTranslationDocumentStore, StaleTranslationDocumentError } from '../pdf/TranslationDocumentStore';
import type { TranslationDocument } from '../pdf/TranslationDocumentStore';
import { verifyConceptPageEvidence, type ConceptPageEvidence } from './ChapterSearch';
import { chapterCandidatePages, collectChapterMatches, type ChapterSearchOptions, type ChapterEvidence } from './ChapterSearch';
import { snapshotConceptDf, type CorpusStatistics } from './SearchStatistics';
// ============================================================================
//  BodySearchCache.ts
//
//  [BODY-SEARCH-CACHE v1.0] Персистентный кеш для body search.
//
//  ЗАМЕНЯЕТ TranslationIndex.findRareTerms как primary body search engine.
//  TranslationIndex остаётся как fallback (если cache miss или feature flag off).
//
//  ПРИНЦИПЫ:
//    1. Cross-session persistence — cache file .body-search-cache.json в plugin data folder.
//    2. Background lazy build — workspace.onLayoutReady + setTimeout yields.
//    3. Manual rebuild — кнопка в Settings + command palette.
//    4. Domain-independent — cache работает ВСЕГДА, даже если domain не определён.
//       Domain лишь сужает scopeFiles (optimisation), не является gate.
//    5. Subscribe, don't duplicate — подписывается на TranslationIndex invalidation
//       callbacks, НЕ добавляет свои vault listeners.
//       [PHASE 1-Б / Д1] Update: V2 (main.ts:612) now ALSO subscribes DIRECTLY
//       to vault events via subscribeToVaultEvents() — TranslationIndex bridge
//       (subscribeToInvalidation) was never wired and stays optional/legacy.
//    6. Gen-key protection — cache key включает cacheGen (как queryCache в TranslationIndex).
//    7. Promise-dedup — concurrent cache misses share one Promise (как inflightParses).
//    8. Atomic save — write to .tmp, then rename. .bak backup.
//    9. Backward compatible — если cache file отсутствует/повреждён, fallback на TranslationIndex.
//
//  ARCHITECTURE:
//    ┌─ BodySearchCache.ts ──────────────────────────────────────┐
//    │  load() / save() (atomic)                                  │
//    │  get(transPath) → FileCacheEntry | null                    │
//    │  rebuildAll(onProgress?) — background build                │
//    │  rebuildFile(transPath) — on-demand single file            │
//    │  clear() / abortBuild()                                    │
//    │  getStatus() → { ready, filesCount, lastBuilt, sizeBytes } │
//    │  searchInFiles(transPaths, concepts) → BodyMatch[]         │
//    │  subscribeToInvalidation() — subscribe to TranslationIndex │
//    │  invalidateFile(transPath) — called by TranslationIndex    │
//    └────────────────────────────────────────────────────────────┘
//
//  CACHE FILE FORMAT (.body-search-cache.json):
//    {
//      "version": 6,
//      "dictionaryVersion": "abc123",
//      "lastBuilt": 1691234567890,
//      "files": {
//        "pdf-Papich.translations.md": {
//          "transPath": "...",
//          "pdfPath": "...",
//          "contentHash": 1234567890,
//          "mtime": 1691200000000,
//          "pages": [{ "page": 799, "ru": "...", "en": "..." }],
//          "termPages": { "преднизолон": [799, 800, 801], ... },
//          "topicPages": { "799": ["Стадирование …", …], ... },  // [W2] v5
//          "pillStems": { "стадирование …": ["стадирован", …] },  // [Ф2a] v6
//          "pageFlags": { "references": [198, 199] },              // [Ф2a] v6
//          "lastUsed": 1691234567890
//        }
//      }
//    }
//
//  LOGGING: DebugLogger.cache (см. DebugLogger.ts).
// ============================================================================

import { App, TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { cyrb53, tokenize, wbContainsStem, checkConceptsCoverage, conceptPages, phraseIntersectPages, passesBodyConceptFilter, passesBodyConceptFilterV2, extractBestSnippet, foldYo, searchTermKey, stemRuLight, splitPhraseWords, termPagesGet, normalizePdfPath } from '../TextUtils';
import { extractChapterMapPage } from './ChapterMapExtraction';
import { STRUCTURAL_TERMS } from './LibraryAliasDictionary';
import {
    scorePage,
    isLikelyIndexPage,
    isLikelyReferences,
    type ScoringConcept,
    type ScoringFileEntry,
} from './BodySearchScoring';
// [Ф2b / REWORK] Концентрационный скоринг (за флагом deepSearchConcentration
// Mode): CD считается ЗДЕСЬ — тексты кандидатных страниц уже прочитаны
// (pagesMap), ноль дополнительного I/O; снапшот dfCorpus — антишум additional.
import { concentrationPageScore, type CdDfCorpusSnapshot } from './LibraryBodySearchScoring';

// ============================================================================
//  Constants
// ============================================================================

/** Schema version for cache file. Bump on breaking changes to force rebuild. */
// [N7 FIX / ВОЛНА 4] 3→4: foldYo в tokenize/wbContains*/stemRuLight меняет
// termPages-ключи («лёгкие»≡«легкие» — один токен); однократный ребилд на
// первом запуске после обновления (механизм версионирования ниже, :446).
// [W2 / OVERHAUL v3] 4→5: topicPages — eager-индекс «как будто заголовков»
// (extractPseudoHeadingTopics по RU-тексту каждой страницы, до 3 строк).
// Сквозной версионный ребилд при первом запуске после обновления (новое
// поле нужно ВСЕМ записям). Размер: ~+12KB/файл (~+60% к termPages-части).
// [Ф2a / REWORK] 5→6: стем-ключи termPages (cutRuInflection-основы словарных
// термов, UNION списков страниц — закрывает слепую зону 25-52%: страницы с
// «кроликов» видны лукапом «кролик»), pillStems (Р1-2: пословные основы
// строк пилюль — стем-ветка К1/К2 без счёта на лету), pageFlags.references
// (Р5-3: страницы-литературы для бейджа).
// chapterLevel (Р4-2) в записи НЕ хранится — отклонение от спеки §2,
// осознанное: запись тела живёт по mtime trans-заметки, outline — отдельный
// .md со своим mtime (OutlineIndexState.outlineParseCache); хранение L в
// записи тела даёт stale-L при правке outline без правки тела. Вместо этого
// L считается на лету из outline-кеша: computeChapterLevel (TextUtils,
// pure, O(4·H) — микросекунды на книгу) поверх headings из parseOutlineFile
// (кеш по mtime уже есть). Свежесть по конструкции; потребитель — Ф2b.
// Размер: ~+20-35% к termPages-части (стем-ключи) + ~+15-20% к topicPages
// (pillStems). Сквозной ребилд при первом запуске — все три поля нужны
// каждой записи (деградация без них — только легаси-семантика).
export const BODY_SEARCH_CACHE_VERSION = 11;  // v11: chapter-map structural keywords beside topicPages; v10: unified RU/EN inflection keys; v7: dfCorpus-delta; v6: stem-keys/pillStems/pageFlags; v5: topicPages; v4: foldYo; v3: minLen=3

/** [S2-E / Р5-3 — Спринт 2] Кап журнала заголовков исключённых REFERENCES-страниц
 * (ручная проверка владельцем на ложные срабатывания — первые за сессию). */
const REFERENCE_FP_CAP = 10;

/** Cache file name (hidden — starts with dot). */
export const CACHE_FILENAME = '.body-search-cache.json';

/** Backup file name. */
export const CACHE_BAK_FILENAME = '.body-search-cache.json.bak';

/** Temp file name (during atomic save). */
export const CACHE_TMP_FILENAME = '.body-search-cache.json.tmp';

/** Debounce delay for save (ms). Coalesces multiple markDirty() calls. */
const SAVE_DEBOUNCE_MS = 5000;

/**
 * [v5] Debounce delay for background lazy rebuild (ms).
 * Когда .translations.md файл изменён/удалён/переименован/создан, его path
 * добавляется в rebuildQueue. Timer срабатывает через REBUILD_DEBOUNCE_MS
 * и запускает rebuild для всех queued paths.
 *
 * 3000ms = 3 секунды. Достаточно, чтобы собрать batch изменений (например,
 * при bulk import или множественных saves от translation плагина) и
 * обработать их одним проходом.
 */
const REBUILD_DEBOUNCE_MS = 3000;

/**
 * [v5] Максимальное количество файлов в одной batch rebuild итерации.
 * Если в очереди больше файлов — обрабатываем батчами, отдавая UI
 * между батчами. Предотвращает UI freeze при массовых изменениях.
 */
const REBUILD_BATCH_SIZE = 5;

/**
 * [v5] Delay между batch'ами (ms). Даём UI поток отрисовать.
 */
const REBUILD_BATCH_DELAY_MS = 100;

/** Yield to UI every N files during rebuild (prevents UI blocking). */
const YIELD_EVERY_N_FILES = 3;

/** Periodic save interval during rebuild (every N files). */
const PERIODIC_SAVE_EVERY_N_FILES = 50;

// [FIX-5.C] DEAD CODE — never enforced, no LRU eviction implemented.
// /** LRU eviction threshold (MB). Future — not enforced in v1.0. */
// const MAX_CACHE_SIZE_MB = 50;

// ============================================================================
//  Types
// ============================================================================

/**
 * One page in a translation file.
 * - ru: Russian translated text (sorted by overlay r.t, then r.l).
 * - en: English original text (from overlay `ot` fields).
 *
 * Both are pre-sorted during buildFileIndex to ensure correct reading order
 * (overlay blocks may appear in random order in the .translations.md file).
 *
 * NOTE: Pages are NOT stored in cache (would duplicate translations content →
 * 187MB for 233 files). Instead, page text is loaded on-demand during search
 * via vault.cachedRead + parsePagesSorted. Cache stores only termPages index.
 */
export interface PageEntry {
    page: number;
    ru: string;
    en: string;
}

/**
 * Per-file cache entry (COMPACT — no page text stored).
 *
 * - pages: REMOVED from cache (was 187MB for 233 files). Loaded on-demand.
 * - termPages: Map<term_lower, page_numbers[]> — only dictionary terms
 *   (NOT all tokens — saves ~50x memory vs full tokenization).
 * - contentHash: cyrb53 of file content — for invalidation (future).
 * - mtime: file modification time — for invalidation (primary check).
 * - lastUsed: timestamp of last cache.get() hit — for LRU eviction (future).
 *
 * Size: ~20KB per file (vs 1-5MB with pages). 233 files = ~5MB total.
 */
/** [P0-b / R4] Set страниц-литературы записи (pageFlags v6); пустой — быстрый путь. */
function referencesPagesOf(entry: { pageFlags?: { references?: number[] } }): Set<number> {
    const refs = entry.pageFlags?.references;
    if (!refs || refs.length === 0) return EMPTY_REFS;
    return new Set(refs);
}
const EMPTY_REFS: Set<number> = new Set();

export interface FileCacheEntry {
    transPath: string;
    pdfPath: string;
    contentHash: number;
    mtime: number;
    pagesCount: number;  // number of pages (for diagnostics, not the text)
    termPages: Map<string, number[]>;
    /** [W2 / OVERHAUL v3] Eager chapter map: страница → строки-«как будто
     *  заголовки» (до 3/страницу, extractPseudoHeadingTopics — тот же
     *  источник, что у ленивой карты курсора). Словарь НЕ нужен для сборки —
     *  topicPages НЕ перестраивается при смене словаря (rebuildTermPages
     *  трогает только termPages). Потребители: map-rescue B1 (тиры T1/T2/T3
     *  в дропе №3), species-каскад (mapText), мгновенные пилюли «ещё в главе». */
    topicPages?: Map<string, string[]>;
    /** Structural keywords extracted from the same raw RU page projection as topicPages. */
    topicKeywords?: Map<string, string[]>;
    /** [Ф2a / Р1-2] Пословные stemRuLight-основы уникальных строк пилюль:
     *  ключ = lowercase(строка пилюли), значение = основы слов. Дедуп по
     *  строке (~300 уникальных пилюль/книга против ~1000 страниц-вхождений,
     *  ~40-60КБ/книга). Потребители: К1 matchTopicLineForPass (ExtendedPass),
     *  К2 evaluateMapRescue (Collector/CursorNavigator) — стем-сравнение
     *  БЕЗ счёта на лету (решение Р1-2). Отсутствие (v5-запись) — эти
     *  каналы работают легаси-семантикой wbContainsStem. */
    pillStems?: Map<string, string[]>;
    /** [Ф2a / Р5-3] Флаги страниц: references — номера страниц-литературы
     *  (isLikelyReferences при индексации: ≥8 годов И ≥3 года/КБ).
     *  Потребитель — бейдж «[литература]» (Ф1c); скор не меняется. */
    pageFlags?: { references?: number[] };
    lastUsed: number;
}

/**
 * Top-level cache data structure.
 *
 * - version: schema version (current = 1).
 * - dictionaryVersion: cyrb53 of medical-translations.json content.
 *   If mismatch on load → rebuildTermPages (fast, ~5ms per file).
 * - lastBuilt: timestamp of last rebuildAll() completion.
 * - files: Map<transPath, FileCacheEntry>.
 */
export interface CacheData {
    version: number;
    dictionaryVersion: string;
    lastBuilt: number;
    files: Map<string, FileCacheEntry>;
}

// ── [KH-2 / P0-a / R4] Чистые хелперы df-агрегата без страниц-литературы ──

/**
 * Set номеров REFERENCES-страниц записи (для df-агрегата); null — флага нет,
 * все страницы считаются обычными (быстрый путь без аллокаций).
 */
function dfReferencesSet(entry: FileCacheEntry): Set<number> | null {
    const refs = entry.pageFlags?.references;
    if (!refs || refs.length === 0) return null;
    return new Set(refs);
}

/**
 * Число страниц постинг-листа, учитываемых в df: без REFERENCES-страниц.
 * Чистая функция — один и тот же результат в rebuildDfCorpus (полный
 * пересчёт) и applyDfDelta (инкремент), иначе дельта и полный пересчёт
 * расходились бы и df дрейфовал (инвариант 3: modify-цикл не меняет r).
 */
function dfEffectiveCount(list: number[], refs: Set<number>): number {
    if (refs.size === 0) return list.length;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        if (!refs.has(list[i])) n++;
    }
    return n;
}

/**
 * Progress callback for rebuildAll().
 * Used by Settings UI to show progress bar.
 */
export interface BuildProgress {
    total: number;
    processed: number;
    current: string;
    errors: string[];
}

/**
 * Options for searchInFiles().
 * Mirrors TranslationIndex.SearchOptions for backward compatibility.
 */
export interface SearchOptions extends ChapterSearchOptions {
    execution?: import('./SearchExecution').SearchExecution;
    maxResults?: number;
    minConcepts?: number;
    maxFilesToScan?: number;
    scopeFiles?: string[];
    /** [Ф2b] Зеркало BodySearch.SearchOptions.concentrationMode — см. там. */
    concentrationMode?: boolean;
    /** Explicit one-book search keeps every matching page for chapter ranking. */
    bookSearch?: boolean;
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
     * (default; гейт P0-b) | 'badge' (до-P0-b: не исключать, пометить бейджем
     *  в confirm-стадии, скор не меняется). Не передан → 'exclude'.
     * Зеркало BodySearch.SearchOptions.referencesPolicy. */
    referencesPolicy?: 'exclude' | 'badge';
}

/**
 * BodyMatch — result of searchInFiles().
 * MUST be compatible with existing gatherDeepFromBodyMatches (LR:5751).
 *
 * Mirrors BodySearch.BodyMatch interface (BodySearch.ts:64-88) for backward compat.
 */
export interface BodySearchBatch {
    matches: BodyMatch[];
    conceptHitMask: boolean[];
    aliasDiagnostics: { indexed: number; total: number };
    cacheGeneration: number;
}

export interface BodyMatch {
    chapterEvidence?: ChapterEvidence;
    transFilePath: string;
    pdfPath: string;
    page: number;
    snippet: string;
    matchedConcepts: number;
    perConcept?: boolean[];
    score: number;
    /** [Ф2b / Р3-1] Зеркало BodySearch.BodyMatch.cdScore — CD-скор страницы
     *  (заполняется при concentrationMode; см. докблок там). */
    cdScore?: number;
    /** [Ф2b / Р3-1] Зеркало BodySearch.BodyMatch.lenKb. */
    lenKb?: number;
    /** [KM-14 / P0-d] Зеркало BodySearch.BodyMatch.isLinear — маркер линейного
     *  происхождения (полки не смешиваются; см. докблок там). Кеш-движок
     *  поле не пишет. */
    isLinear?: boolean;
}

/**
 * Invalidation callback type.
 * TranslationIndex calls this when a .translations.md file is modified/deleted.
 * - path === '*': wildcard — clear entire cache.
 * - path === specific: invalidate single file.
 */
export type InvalidationCallback = (path: string) => void;

// ============================================================================
//  BodySearchCache class
// ============================================================================

/**
 * Persists per-file body search index to disk.
 *
 * Lifecycle:
 *   1. Constructor: receives App + Plugin references.
 *   2. load(): reads cache file from disk (if exists).
 *   3. subscribeToInvalidation(): subscribes to TranslationIndex callbacks.
 *   4. preloadIfStale(): background rebuild if cache empty or files changed.
 *   5. searchInFiles(): primary search API — replaces TranslationIndex.findRareTerms.
 *   6. save(): persists dirty cache to disk (debounced).
 *
 * Thread safety:
 *   - JavaScript single-threaded — no true parallelism.
 *   - Promise-dedup for concurrent rebuildFile calls (inflightRebuilds).
 *   - Gen-counter for in-flight search protection (cacheGen).
 *
 * Error handling:
 *   - All public methods catch errors, log via DebugLogger.cache, return null/empty.
 *   - Caller (LibraryRetriever) falls back to TranslationIndex on null/empty.
 */
export class BodySearchCache {
    private app: App;
    private plugin: any;

    private cache: CacheData | null = null;
    private dictionarySet: Set<string> | null = null;
    private dictionaryVersion: string | null = null;
    // [N13 FIX / ВОЛНА 6] mtime словаря на момент построения множества —
    // основа дешёвого poll'а в ensureDictionarySet (вотчер vault не видит
    // файл в .obsidian/plugins — не индексируется; правка словаря
    // замораживала body-индекс до перезапуска: автоприём куратора честно
    // звал invalidateAliasCache, но dictionarySet нигде не занулялся —
    // ensureDictionarySet выходил досрочно, комментарий Retriever:1162
    // «синонимы видны со следующего запроса» лгал).
    private dictionaryMtime: number | null = null;

    // [Ф2a / v6] Множество основ словарных термов (cutRuInflection, основа
    // ≥4, только однословные dt — многословные срезаются по хвосту фразы):
    // фильтр стем-ключей при индексации termPages. Перестраивается вместе с
    // dictionarySet (тот же жизненный цикл: ensureDictionarySetInner строит,
    // resetDictionarySet сбрасывает) — иначе частичный ребилд termPages
    // вернул бы v5-семантику при schema v6.
    private stemDictSet: Set<string> | null = null;

    // [Ф2a / Р2-1] Корпусный df — in-memory агрегат termPages всех файлов
    // (НЕ на диске: нет invalidation-логики, нет рассинхрона при частичных
    // ребилдах — свежесть по конструкции). dfCorpus[ключ] = Σ по файлам
    // длин списков ключа; corpusPages = Σ pagesCount. Пересчитывается
    // лениво при первом обращении после load()/clear(), поддерживается
    // инкрементально в rebuildFileInner/точках удаления (± вклад файла).
    // Потребители: topics-pass df-префильтр (Р2-1), антишум additional и
    // страховка BM25 (Ф2b).
    private dfCorpus: Map<string, number> | null = null;
    private corpusSnapshot: CorpusStatistics | null = null;
    private corpusPages: number = 0;

    private buildInProgress: boolean = false;
    private buildAbortController: AbortController | null = null;

    private inflightRebuilds = new Map<string, SharedSearchWork<FileCacheEntry | null>>();

    /**
     * [v5] Background lazy rebuild queue.
     * Когда TranslationIndex инвалидировал entry (modify/delete/rename/create),
     * path добавляется в эту очередь. Debounced timer (REBUILD_DEBOUNCE_MS)
     * запускает background rebuild для всех queued paths.
     *
     * Queue — это Set (не Map), т.к. нам важны уникальные paths, не порядок.
     * Rebuild обрабатывает paths последовательно (не параллельно) — это
     * предотвращает I/O contention и CPU spikes при массовых изменениях
     * (например, bulk import .translations.md файлов).
     *
     * Если path уже в-flight (inflightRebuilds.has(path)) — пропускаем
     * (rebuildFile сам сделает Promise-dedup).
     *
     * Если rebuild падает — path НЕ возвращается в queue (логируем error,
     * пользователь может нажать "Rebuild" вручную).
     */
    private rebuildQueue: Set<string> = new Set();
    private rebuildTimer: number | null = null;
    private rebuildInFlight: boolean = false;

    /** Body pages share the raw document and bounded view lifetime with PDF extraction. */
    private async getPagesMapCached(path: string, execution?: SearchExecution): Promise<Map<number, { ru: string; en: string }> | null> {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) return null;
        const store = getTranslationDocumentStore(this.app);
        try {
            const doc = await store.get(file, execution?.signal);
            execution?.check();
            return await awaitSearch(execution, () => this.getDocumentPages(doc, execution));
        } catch (error) {
            if (isSearchCancelled(error)) throw error;
            if (error instanceof StaleTranslationDocumentError) return null;
            throw error;
        }
    }

    private getDocumentPages(doc: TranslationDocument, execution?: SearchExecution): Promise<Map<number, { ru: string; en: string }>> {
        const store = getTranslationDocumentStore(this.app);
        return store.viewAsync(doc, BodySearchCache.prototype.parsePagesSorted, 'body-pages-v1',
            async (content, work) => {
                const pages = new Map<number, { ru: string; en: string }>();
                for (const [number, page] of this.parseDocumentPages(content)) {
                    if (work.needsYield()) {
                        await work.yield();
                        if (!store.isCurrent(doc)) throw new StaleTranslationDocumentError();
                    }
                    if (page.ru || page.en) pages.set(number, page);
                }
                return pages;
            }, pages => {
                let bytes = 0;
                for (const page of pages.values()) bytes += (page.ru.length + page.en.length) * 2 + 96;
                return bytes;
            }, execution?.signal);
    }

    public trimPagesLru(keepPaths: ReadonlySet<string>): number {
        return getTranslationDocumentStore(this.app).trimToPaths(keepPaths);
    }

    /** Cache generation — bumped on invalidateFile/clear. In-flight searches capture gen at start. */
    private cacheGen: number = 0;

    // [S2-E / Р5-3 — Спринт 2] Сессионная наблюдаемость REFERENCES-политики
    // 'exclude' (жёсткий гейт P0-b): сколько страниц-литературы исключено
    // за окно наблюдения + журнал первых REFERENCE_FP_CAP заголовков
    // исключённых страниц (ручная проверка владельцем на ложные срабатывания
    // — таблицы с годами рискуют попасть под исключение; Р4-дискуссия).
    // Сброс — только перезапуск сессии (план: ≥2 недель наблюдения, затем
    // фиксация default). Потребитель — runMissReportCurator (пакет куратора)
    // через getReferenceStats().
    private refExcludedTotal = 0;
    private readonly refFalsePositives: string[] = [];

    /** [S2-E / Р5-3] Публичный снимок сессионной статистики REFERENCES-гейта. */
    public getReferenceStats(): { excludedTotal: number; falsePositives: string[] } {
        return {
            excludedTotal: this.refExcludedTotal,
            falsePositives: this.refFalsePositives.slice(),
        };
    }

    /** Dirty flag — set on any mutation. Cleared on save. */
    private dirty: boolean = false;

    /** Debounced save timer. */
    private saveTimer: number | null = null;

    /**
     * [v4 FIX] In-flight save Promise — для dedup параллельных save() вызовов.
     * Пока save() в-flight, markDirty() НЕ запускает новый save — ждёт завершения
     * текущего. Это предотвращает race condition, который создавал дубликаты
     * файлов `.body-search-cache (1).json`, `(2).json` (rename на существующий
     * target в Obsidian создаёт `(1)` вариант).
     */
    private savePromise: Promise<void> | null = null;

    /** Invalidation callbacks from TranslationIndex. */
    private invalidationUnsubscribers: (() => void)[] = [];

    /**
     * [PHASE 1-Б / Д1] Guard against double-registration of the vault event
     * listeners installed by subscribeToVaultEvents(). Obsidian dev hot-reload
     * can re-run startup without teardown — without this flag every event
     * would fire N times (N× invalidate + N× rebuild work).
     */
    private _vaultEventsBound: boolean = false;

    /**
     * [PHASE 1-FIX / startup-rebuild regression] Armed only after
     * workspace.onLayoutReady. Obsidian REPLAYS the 'create' event for EVERY
     * existing file when a plugin loads — listeners registered synchronously
     * in onload receive thousands of bogus 'create' events, which (with the
     * Phase 1-Б wiring now actually live) queued a FULL cache rebuild on every
     * startup even though nothing changed. Registration is deferred to
     * onLayoutReady (by then the initial replay has already fired), and every
     * handler is additionally guarded by this flag.
     */
    private _vaultEventsArmed: boolean = false;

    /**
     * [PHASE 1-Б / Д1] Vault EventRefs from subscribeToVaultEvents().
     * Populated ONLY on the fallback path (plugin.registerEvent unavailable);
     * the primary path hands refs to plugin.registerEvent (auto-cleanup on
     * unload). Released in unsubscribeFromInvalidation() to avoid leaks.
     */
    private vaultEventRefs: any[] = [];

    /**
     * [PHASE 1-Б / Д1] Per-file invalidation epochs — in-memory only, NOT
     * persisted (cache JSON format unchanged, version NOT bumped; load()
     * ignores unknown fields anyway).
     *
     * Replaces the global cacheGen bump in invalidateFile() for single-file
     * invalidation: rebuildFileInner() captures the epoch of ITS file at start
     * and aborts only if THAT epoch changed. Invalidating file B no longer
     * aborts an in-flight rebuild of file A (bulk reindex survives).
     *
     * The global cacheGen is still bumped by clear() and the wildcard ('*')
     * invalidation — genuine global resets that must abort everything.
     */
    private fileEpoch: Map<string, number> = new Map();

    /** Progress callback — set by Settings UI during rebuildAll. */
    public onProgress?: (progress: BuildProgress) => void;

    // ── Constructor ─────────────────────────────────────────────────

    constructor(app: App, plugin: any) {
        this.app = app;
        this.plugin = plugin;
        DebugLogger.cache?.debug?.('BodySearchCache constructed', {
            pluginDir: plugin?.manifest?.dir,
        });
    }

    // ── Public API (stubs — implemented in subsequent phases) ───────

    /**
     * Load cache from disk.
     * - Reads .body-search-cache.json via vault.adapter (NOT getAbstractFileByPath —
     *   .obsidian/ paths are not indexed by Obsidian vault).
     * - Validates schema version.
     * - On error → creates empty cache (no throw).
     *
     * Phase 2: implementation.
     */
    async load(): Promise<void> {
        const cachePath = this.getCachePath();

        // [v4 FIX] Cleanup дубликатов файлов, созданных из-за race condition
        // в предыдущих версиях (save() без Promise-dedup).
        // Obsidian adapter.rename на существующий target создавал:
        //   .body-search-cache (1).json, .body-search-cache (2).json, и т.д.
        // Также cleanup .bak и .tmp дубликатов.
        await this.cleanupDuplicateCacheFiles();

        try {
            // [FIX] Use adapter.exists + adapter.read (NOT getAbstractFileByPath).
            // Cache file is in .obsidian/plugins/ which Obsidian doesn't index.
            // getAbstractFileByPath returns null for these paths.
            // [FIX P3-27 / OVERHAUL] Основной путь + аварийный .bak: атомарный
            // save (tmp→bak→remove→rename) оставляет окно без main-файла — при
            // краше в нём прежний load() сбрасывался на ПУСТОЙ кеш (полная
            // переиндексация), хотя .bak содержит последнюю валидную версию.
            // Теперь: main непригоден (read/parse/version fail) → пробуем .bak
            // ДО сброса (тот же валидатор/десериализатор).
            let data: string | null = null;
            const exists = await this.app.vault.adapter.exists(cachePath);
            if (exists) {
                data = await this.app.vault.adapter.read(cachePath);
            } else {
                DebugLogger.cache?.info?.('load: cache file does not exist, trying .bak', {
                    path: cachePath,
                });
            }
            let parsed: any = null;
            let usedBak = false;
            try {
                parsed = data != null ? JSON.parse(data) : null;
            } catch {
                parsed = null;
            }
            const isReadableCacheVersion = (version: unknown): boolean =>
                version === BODY_SEARCH_CACHE_VERSION || version === BODY_SEARCH_CACHE_VERSION - 1;
            if (!parsed || !isReadableCacheVersion(parsed.version)) {
                // [FIX P3-27] аварийный .bak (parse-fail или версия не сошлась)
                try {
                    if (await this.app.vault.adapter.exists(cachePath + '.bak')) {
                        const bakData = await this.app.vault.adapter.read(cachePath + '.bak');
                        const parsedBak = JSON.parse(bakData);
                        if (parsedBak && isReadableCacheVersion(parsedBak.version)) {
                            parsed = parsedBak;
                            usedBak = true;
                            DebugLogger.cache?.info?.('load: main cache unreadable — recovered from .bak', {
                                bakPath: cachePath + '.bak',
                            });
                        }
                    }
                } catch { /* bak тоже непригоден — честный fresh ниже */ }
            }
            if (!parsed) {
                if (!exists) {
                    DebugLogger.cache?.info?.('load: no cache file and no .bak, starting fresh', {
                        path: cachePath,
                    });
                } else {
                    DebugLogger.cache?.warn?.('load: cache unreadable (main and .bak), starting fresh', {
                        path: cachePath,
                    });
                }
                this.cache = this.createEmptyCache();
                return;
            }
            if (usedBak) {
                // [FIX P3-27] .bak восстановлен: пометить dirty стандартным
                // markDirty — отложенный save перезапишет main-файл валидной
                // копией (окно без main закрывается само).
                this.markDirty();
            }

            // Validate schema version
            if (!isReadableCacheVersion(parsed.version)) {
                DebugLogger.cache?.info?.('load: schema version mismatch, starting fresh', {
                    expected: BODY_SEARCH_CACHE_VERSION,
                    got: parsed.version,
                });
                this.cache = this.createEmptyCache();
                return;
            }

            // Deserialize files: object → Map
            // termPages is serialized as { term: [pages] } object — convert to Map
            // NOTE: pages[] is NOT stored in cache (compact size) — loaded on-demand.
            const filesMap = new Map<string, FileCacheEntry>();
            if (parsed.files && typeof parsed.files === 'object') {
                for (const [transPath, entryRaw] of Object.entries(parsed.files)) {
                    const entry = entryRaw as any;
                    if (!entry || typeof entry !== 'object') continue;

                    // Validate required fields
                    if (typeof entry.transPath !== 'string' ||
                        typeof entry.pdfPath !== 'string') {
                        DebugLogger.cache?.warn?.('load: skipping invalid entry', { transPath });
                        continue;
                    }

                    // Deserialize termPages: object → Map
                    const termPages = new Map<string, number[]>();
                    if (entry.termPages && typeof entry.termPages === 'object') {
                        for (const [term, pages] of Object.entries(entry.termPages)) {
                            if (Array.isArray(pages)) {
                                termPages.set(term, pages.filter(p => typeof p === 'number'));
                            }
                        }
                    }

                    // [W2 / v5] Deserialize topicPages: { "799": ["…", …] } → Map.
                    // Отсутствие поля — пустая карта: map-rescue просто не
                    // срабатывает (деградация, не отказ).
                    const topicPages = new Map<string, string[]>();
                    if (entry.topicPages && typeof entry.topicPages === 'object') {
                        for (const [pageStr, lines] of Object.entries(entry.topicPages)) {
                            if (Array.isArray(lines)) {
                                topicPages.set(pageStr, lines.filter(l => typeof l === 'string' && l.length > 0));
                            }
                        }
                    }

                    // v11 adds structural chapter-map keywords. Older entries
                    // remain readable and are rebuilt lazily by get(); topicPages
                    // remains intact for B1/B2 while the legacy map route works.
                    let topicKeywords: Map<string, string[]> | undefined;
                    if (entry.topicKeywords && typeof entry.topicKeywords === 'object') {
                        topicKeywords = new Map<string, string[]>();
                        for (const [pageStr, values] of Object.entries(entry.topicKeywords)) {
                            if (Array.isArray(values)) {
                                topicKeywords.set(pageStr, values.filter(v => typeof v === 'string' && v.length > 0));
                            }
                        }
                    }

                    // [Ф2a / v6] Deserialize pillStems: { "строка пилюли": [основа, …] } → Map.
                    // Отсутствие (v5-запись до ребилда) — undefined: К1/К2
                    // работают легаси-семантикой (деградация, не отказ).
                    let pillStems: Map<string, string[]> | undefined;
                    if (entry.pillStems && typeof entry.pillStems === 'object') {
                        pillStems = new Map<string, string[]>();
                        for (const [line, stems] of Object.entries(entry.pillStems)) {
                            if (Array.isArray(stems)) {
                                pillStems.set(line, stems.filter(s => typeof s === 'string' && s.length > 0));
                            }
                        }
                        if (pillStems.size === 0) pillStems = undefined;
                    }

                    // [Ф2a / v6] Deserialize pageFlags: { references: [стр…] }.
                    let pageFlags: { references?: number[] } | undefined;
                    if (entry.pageFlags && typeof entry.pageFlags === 'object') {
                        const refs = entry.pageFlags.references;
                        if (Array.isArray(refs)) {
                            const pages = refs.filter(p => typeof p === 'number');
                            if (pages.length > 0) pageFlags = { references: pages };
                        }
                    }

                    filesMap.set(transPath, {
                        transPath: entry.transPath,
                        pdfPath: entry.pdfPath,
                        contentHash: entry.contentHash ?? 0,
                        mtime: entry.mtime ?? 0,
                        pagesCount: entry.pagesCount ?? 0,
                        termPages,
                        topicPages,
                        topicKeywords,
                        pillStems,
                        pageFlags,
                        lastUsed: entry.lastUsed ?? 0,
                    });
                }
            }

            this.cache = {
                // v10 is structurally readable; get() rebuilds individual entries
                // whose new topicKeywords projection is absent.
                version: BODY_SEARCH_CACHE_VERSION,
                dictionaryVersion: parsed.dictionaryVersion ?? '',
                lastBuilt: parsed.lastBuilt ?? 0,
                files: filesMap,
            };
            // [Ф2a / Р2-1] Новый набор записей — dfCorpus перестраивается
            // лениво при первом getDfCorpus (агрегат от предыдущего load
            // недействителен).
            this.dfCorpus = null;
            this.corpusSnapshot = null;
            this.corpusPages = 0;

            DebugLogger.cache?.info?.('load: cache loaded', {
                filesCount: this.cache.files.size,
                lastBuilt: this.cache.lastBuilt,
                dictionaryVersion: this.cache.dictionaryVersion,
                sizeBytes: data.length,
            });
        } catch (e) {
            // File may not exist (first run) or be corrupted
            const errStr = e instanceof Error ? e.message : String(e);
            DebugLogger.cache?.info?.('load: starting fresh (no cache file or parse error)', {
                error: errStr,
            });
            this.cache = this.createEmptyCache();
        }
    }

    /**
     * Save cache to disk (atomic).
     * - Writes to .tmp, then renames to main.
     * - Backs up previous to .bak.
     *
     * [C-3 FIX] save() теперь — dedup wrapper. savePromise устанавливается
     * ВНУТРИ save() (а не только в markDirty). Прямые вызовы save() из
     * rebuildAll/preloadIfStale/main.ts теперь корректно дедуплицируются.
     *
     * Реальная логика вынесена в doSave() — это гарантирует, что savePromise
     * установлен ДО начала async I/O, и любой concurrent save() вернёт тот же Promise.
     *
     * Phase 2: implementation.
     */
    async save(): Promise<void> {
        if (!this.cache) {
            DebugLogger.cache?.warn?.('save: cache not initialized, skipping', {});
            return;
        }

        // [C-3 FIX] Dedup: если save уже in-flight, возвращаем тот же Promise.
        // Это покрывает ВСЕ callers: markDirty timer, rebuildAll final save,
        // preloadIfStale save, main.ts unload save.
        // Раньше savePromise устанавливался только в markDirty, прямые save()
        // обходили dedup → race condition → corruption + дубликаты файлов.
        if (this.savePromise) {
            DebugLogger.cache?.debug?.('save: already in-flight, sharing Promise', {});
            return this.savePromise;
        }

        // [C-3 FIX] Устанавливаем savePromise ДО вызова doSave().
        // .finally() очищает его после завершения (success или error).
        // Любой concurrent save() в течение doSave() вернёт этот же Promise.
        this.savePromise = this.doSave().finally(() => {
            this.savePromise = null;
        });
        return this.savePromise;
    }

    /**
     * [C-3 FIX] Реальная логика save — вынесена из save() для dedup.
     *
     * Вызывается ТОЛЬКО из save() (где установлен savePromise).
     * Никогда не вызывается напрямую — иначе bypass'ится dedup.
     *
     * Atomic save: write .tmp → backup .bak → remove main → rename .tmp → main
     */
    private async doSave(): Promise<void> {
        const cachePath = this.getCachePath();
        const tmpPath = this.getCacheTmpPath();
        const bakPath = this.getCacheBakPath();

        // Serialize: Map → object for JSON
        // NOTE: pages[] is NOT stored in cache (compact size) — only termPages.
        const filesObj: Record<string, any> = {};
        for (const [transPath, entry] of this.cache!.files.entries()) {
            filesObj[transPath] = {
                transPath: entry.transPath,
                pdfPath: entry.pdfPath,
                contentHash: entry.contentHash,
                mtime: entry.mtime,
                pagesCount: entry.pagesCount,
                termPages: Object.fromEntries(entry.termPages),
                // [W2 / v5] topicPages — пустые не пишутся (JSON.stringify
                // молча опускает undefined — экономия на файлах без строк).
                topicPages: entry.topicPages && entry.topicPages.size > 0
                    ? Object.fromEntries(entry.topicPages) : undefined,
                topicKeywords: entry.topicKeywords
                    ? Object.fromEntries(entry.topicKeywords) : undefined,
                // [Ф2a / v6] pillStems / pageFlags — те же правила:
                // отсутствующие/пустые не пишутся (v5-эквивалент на диске).
                pillStems: entry.pillStems && entry.pillStems.size > 0
                    ? Object.fromEntries(entry.pillStems) : undefined,
                pageFlags: entry.pageFlags && (entry.pageFlags.references?.length ?? 0) > 0
                    ? { references: entry.pageFlags.references } : undefined,
                lastUsed: entry.lastUsed,
            };
        }

        const data = JSON.stringify({
            version: this.cache!.version,
            dictionaryVersion: this.cache!.dictionaryVersion,
            lastBuilt: this.cache!.lastBuilt,
            files: filesObj,
        });

        try {
            // Step 1: Write to .tmp file
            await this.app.vault.adapter.write(tmpPath, data);

            // Step 2: Backup previous (if exists) to .bak
            try {
                const previous = await this.app.vault.adapter.read(cachePath);
                await this.app.vault.adapter.write(bakPath, previous);
                DebugLogger.cache?.debug?.('save: previous cache backed up', { bakPath });
            } catch {
                // No previous file — ok, skip backup
            }

            // Step 3: Remove existing main cache file (if exists) before rename.
            // [FIX] vault.adapter.rename does NOT overwrite existing target file —
            // it throws "Destination file already exists!".
            // Must explicitly remove the target first.
            try {
                await this.app.vault.adapter.remove(cachePath);
            } catch {
                // File may not exist on first save — ok
            }

            // Step 4: Atomic rename .tmp → main
            // Note: vault.adapter.rename(oldPath, newPath) — moves/renames file
            await this.app.vault.adapter.rename(tmpPath, cachePath);

            DebugLogger.cache?.info?.('save: cache saved', {
                filesCount: this.cache!.files.size,
                sizeBytes: data.length,
                sizeMB: (data.length / 1024 / 1024).toFixed(2),
            });
        } catch (e) {
            const errStr = e instanceof Error ? e.message : String(e);
            DebugLogger.cache?.error?.('save: failed', { error: errStr });

            // Cleanup .tmp if rename failed
            try {
                await this.app.vault.adapter.remove(tmpPath);
            } catch { /* ignore */ }

            throw e;
        }
    }

    /** Warm routing hints only: never load/rebuild an index to plan a body read. */
    public peek(transPath: string): FileCacheEntry | null {
        const entry = this.cache?.files.get(transPath);
        if (!entry) return null;
        const file = this.app.vault.getAbstractFileByPath(transPath);
        if (!(file instanceof TFile) || file.stat.mtime !== entry.mtime) return null;
        return entry;
    }

    /**
     * Get cache entry for a translation file.
     * - Cache hit + mtime valid → return cached entry.
     * - Cache miss → on-demand rebuildFile.
     * - mtime mismatch → rebuildFile.
     * - Updates lastUsed.
     *
     * Phase 6: implementation.
     *
     * @param transPath  Path to .translations.md file.
     * @returns          FileCacheEntry or null if file not found / build failed.
     */
    async get(transPath: string, execution?: SearchExecution): Promise<FileCacheEntry | null> {
        execution?.check();
        if (!this.cache) await awaitSearch(execution, () => this.load());

        const cached = this.cache!.files.get(transPath);

        // Validate TFile exists
        const file = this.app.vault.getAbstractFileByPath(transPath);
        if (!(file instanceof TFile)) {
            // File deleted — remove from cache
            if (cached) {
                // [PHASE 1-Б / Д1] Shared removal helper (also prunes per-file epoch).
                this.removeCacheEntry(transPath, 'get: file not found');
            }
            return null;
        }

        // Cache miss → on-demand rebuild
        if (!cached) {
            DebugLogger.cache?.debug?.('get: cache miss, rebuilding', { transPath });
            return await this.rebuildFile(transPath, execution);
        }

        // mtime mismatch → rebuild
        if (file.stat.mtime !== cached.mtime) {
            DebugLogger.cache?.debug?.('get: mtime mismatch, rebuilding', {
                transPath,
                cached: cached.mtime,
                actual: file.stat.mtime,
            });
            return await this.rebuildFile(transPath, execution);
        }

        // Cache hit — update lastUsed
        cached.lastUsed = Date.now();
        // Don't markDirty for lastUsed update — too frequent, would cause save storms.
        // lastUsed is persisted on next real mutation (rebuildFile/invalidateFile).

        return cached;
    }

    /** Load an entry for the chapter-map UI, upgrading v10 projections locally. */
    public async getChapterMapEntry(transPath: string, execution?: SearchExecution): Promise<FileCacheEntry | null> {
        const entry = await this.get(transPath, execution);
        if (!entry || entry.topicKeywords) return entry;
        DebugLogger.cache?.debug?.('getChapterMapEntry: legacy projection missing, rebuilding this file', { transPath });
        return this.rebuildFile(transPath, execution);
    }

    /** Verify indexed candidate pages against current text; stale reads are unverified. */
    public async getConceptPageEvidence(
        path: string, concepts: { terms: string[]; abbreviations?: string[] }[], from: number, to: number,
        execution?: SearchExecution,
    ): Promise<ConceptPageEvidence> {
        const generation = this.cacheGen;
        const epoch = this.getFileEpoch(path);
        const entry = await awaitSearch(execution, () => this.get(path, execution));
        execution?.check();
        // Empty postings do not prove absence in a dictionary-limited index.
        // Avoid parsing a whole book when there are no indexed candidates.
        if (!entry || !concepts.some(c => conceptPages(entry.termPages, c.terms, from, to).length > 0)) {
            return { verified: false, perConceptPages: concepts.map(() => []) };
        }
        const pages = await this.getPagesMapCached(path, execution);
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!entry || !pages || generation !== this.cacheGen || epoch !== this.getFileEpoch(path)
            || !(file instanceof TFile) || entry.mtime !== file.stat.mtime) {
            return { verified: false, perConceptPages: concepts.map(() => []) };
        }
        return verifyConceptPageEvidence(entry.termPages, concepts, pages, from, to);
    }

    /**
     * [FIX-3.2 / Fix 9] Get pages where term appears (exact match in termPages index).
     * Used by findBestPagesForTerms for fast O(1) lookup instead of PDF scan.
     *
     * @param transPath  Path to .translations.md file.
     * @param term       Term to search (lowercase, length >= 3).
     * @returns          Array of page numbers where term appears, empty if not found.
     */
    async getTermPages(transPath: string, term: string): Promise<number[]> {
        if (!this.cache) await this.load();
        const entry = await this.get(transPath);
        if (!entry || !entry.termPages) return [];
        // [FIX P1-8 / OVERHAUL] foldYo-паритет лукапа: ключи termPages свёрнуты
        // на стороне индексации (tokenize) — алиас с «ё» («жёлчный») не находил
        // ключ «желчный» и термин молча терялся на уровне Layer 0.
        const termLower = foldYo(term.toLowerCase());
        if (termLower.length < 3) return [];
        const pages = termPagesGet(entry.termPages, termLower);
        return pages ? [...pages] : [];
    }

    // ── [Ф2a / Р2-1] Корпусный df (in-memory агрегат, не на диске) ──────

    /**
     * Снимок корпусного df для потребителей (topics-pass префильтр, Ф2b).
     *
     * Лениво строит агрегат при первом вызове после load/clear (~10^6
     * операций на 233 файла — миллисекунды); далее поддерживается
     * инкрементально rebuildFile/точками удаления. Возвращает прямые
     * ссылки снимка — вызывающий НЕ мутирует Map. Снимок переиспользуется
     * до изменения индекса; счётчики концептов мемоизированы.
     *
     * @returns null, если кеш ещё не загружен (потребители — fail-open).
     */
    public getDfCorpus(): CorpusStatistics | null {
        if (!this.cache) return null;
        if (!this.dfCorpus) this.rebuildDfCorpus();
        return this.corpusSnapshot ??= { df: new Map(this.dfCorpus!), corpusPages: this.corpusPages, conceptDf: snapshotConceptDf(this.cache.files.values()) };
    }

    /** Полный пересчёт dfCorpus по текущему this.cache (load/clear/инициализация). */
    private rebuildDfCorpus(): void {
        const df = new Map<string, number>();
        let pages = 0;
        if (this.cache) {
            for (const entry of this.cache.files.values()) {
                // [KH-2 / P0-a / R4] df считается БЕЗ страниц-литературы:
                // терм, живущий только на REFERENCES-страницах, не должен
                // притворяться редким/частым и вообще попадать в статистику
                // драйвера. N_corpus (corpusPages) при этом остаётся Σ
                // pagesCount — знаменатель описывает весь корпус.
                const refs = dfReferencesSet(entry);
                for (const [term, list] of entry.termPages) {
                    const n = refs ? dfEffectiveCount(list, refs) : list.length;
                    if (n > 0) df.set(term, (df.get(term) ?? 0) + n);
                }
                pages += entry.pagesCount;
            }
        }
        this.corpusSnapshot = null;
        this.dfCorpus = df;
        this.corpusPages = pages;
        DebugLogger.cache?.debug?.('dfCorpus: rebuilt', {
            keys: df.size,
            corpusPages: pages,
        });
    }

    /**
     * Инкрементальный вклад entry в dfCorpus (sign +1 новый / -1 удаляемый).
     * Вызывается ТОЛЬКО при готовом this.dfCorpus (иначе — ленивый полный
     * пересчёт при первом getDfCorpus).
     */
    private applyDfDelta(entry: FileCacheEntry, sign: 1 | -1): void {
        this.corpusSnapshot = null;
        if (!this.dfCorpus) return;
        // [KH-2 / P0-a / R4] симметрично rebuildDfCorpus: вклад страницы-литературы
        // не учитывается (иначе remove/add-дельта рассинхронизировалась бы с полным
        // пересчётом и df дрейфовал бы).
        const refs = dfReferencesSet(entry);
        for (const [term, list] of entry.termPages) {
            const n = refs ? dfEffectiveCount(list, refs) : list.length;
            const next = (this.dfCorpus.get(term) ?? 0) + sign * n;
            if (next > 0) this.dfCorpus.set(term, next);
            else this.dfCorpus.delete(term);
        }
        this.corpusPages += sign * entry.pagesCount;
    }

    /**
     * [KS-3 / L0 / Спринт 1 §5.3] Файлы, где терм присутствует (для Фазы 1
     * линейного движка): точный ключ ∪ стем-ключ; для фразы — пересечение
     * страниц её слов, как в Phase A кеш-движка (conceptPages). 0 чтений
     * файлов — готовые постинг-листы. Pure-лукап по всем записям кеша.
     *
     * @param term Терм (lowercase, ≥3 симв.).
     * @returns transPath-ы записей, где терм проиндексирован.
     */
    public filesWithTerm(term: string): string[] {
        const out: string[] = [];
        if (!this.cache || !term) return out;
        const termLower = foldYo(term.toLowerCase());
        if (termLower.length < 3) return out;
        for (const [transPath, entry] of this.cache.files) {
            // termPages stores words, not phrase strings. Use the same candidate
            // lookup as corpus DF and page search; adjacency is verified on text.
            const pages = conceptPages(entry.termPages, [termLower]);
            if (pages.length > 0) out.push(transPath);
        }
        return out;
    }

    /** Whether this exact translation has a current index entry. A missing,
     * deleted or changed file is unknown, not negative search evidence. */
    public hasIndexedFile(transPath: string): boolean {
        const entry = this.cache?.files.get(transPath);
        if (!entry) return false;
        try {
            const file = this.app.vault.getAbstractFileByPath(transPath);
            return file instanceof TFile && file.stat.mtime === entry.mtime;
        } catch { return false; }
    }

    /**
     * [KS-3 / L0] Снимок числа записей кеша (для pickLinearSource; до загрузки
     * кеша — 0 → линейный движок честно уходит в L1).
     */
    public getStats(): { filesCount: number } {
        return { filesCount: this.cache ? this.cache.files.size : 0 };
    }

    /**
     * [FIX-3.2 / Fix 9] Get translation file path for PDF file.
     * Uses pdfToMdMap from translation plugin if available.
     *
     * @param pdfPath  Path to PDF file.
     * @returns        Translation file path or null if not found.
     */
    async getTransPathForPdf(pdfPath: string): Promise<string | null> {
        const plugin = (this as any).translationPlugin
            ?? (this.app as any)?.plugins?.getPlugin?.('pdf-plus-md')
            ?? (this.app as any)?.plugins?.getPlugin?.('pdf-plus');
        if (!plugin?.pdfToMdMap) return null;
        const mdPath = plugin.pdfToMdMap.get(pdfPath);
        return mdPath ?? null;
    }

    /**
     * [W1 / A1 — SPECIES/A1 OVERHAUL v3] Reverse-lookup пути translations-файла
     * по имени PDF из викилинка заголовка кандидата ([[pdf-Book.pdf#page=N]]).
     *
     * В отличие от getTransPathForPdf (зависит от runtime-карты стороннего
     * плагина pdfToMdMap), работает по САМОМУ кешу: каждая FileCacheEntry
     * несёт pdfPath (из frontmatter translations-файла). Сопоставление:
     *   1) basename pdfPath === basename linktext (точное);
     *   2) fallback: transPath заканчивается на «<имя-без-.pdf>.translations.md»
     *      (конвенция нейминга переводческого плагина: «pdf-Book.pdf» →
     *      «pdf-Book.translations.md»).
     *
     * O(files) на вызов (~233 записи, строковые сравнения — микросекунды);
     * вызывается раз на additional-only кандидата вне пирамиды, не на каждый.
     * Асинхронный — чтобы гарантировать load() кеша при холодном старте.
     *
     * @param pdfLinktext  Linktext из extractPdfWikilink (например «pdf-Book.pdf»).
     * @returns            Путь .translations.md или null (нет в кеше/кеш пуст).
     */
    async findTransPathByPdfName(pdfLinktext: string): Promise<string | null> {
        if (!pdfLinktext) return null;
        try {
            if (!this.cache) await this.load();
        } catch { return null; }
        if (!this.cache) return null;
        const wanted = normalizePdfPath(pdfLinktext);
        const wantedBase = wanted.split('/').pop() ?? '';
        const hasDirectory = wanted.includes('/');
        const matches: string[] = [];
        for (const [transPath, entry] of this.cache.files) {
            const mappedPdf = normalizePdfPath(entry?.pdfPath);
            const mappedBase = mappedPdf.split('/').pop() ?? '';
            const exact = mappedPdf === wanted;
            // Basename fallback is allowed only when no directory was supplied
            // and compares the complete, normalized filename (never substrings).
            const uniqueNameCandidate = !hasDirectory && !!wantedBase && mappedBase === wantedBase;
            if (exact || uniqueNameCandidate) matches.push(transPath);
        }
        return matches.length === 1 ? matches[0] : null;
    }

    /** Exact-path lookup for cursor projection; basename matching is only fallback. */
    async findTransPathByExactPdfPath(pdfPath: string): Promise<string | null> {
        if (!pdfPath) return null;
        try {
            if (!this.cache) await this.load();
        } catch { return null; }
        if (!this.cache) return null;
        const wanted = normalizePdfPath(pdfPath);
        let exactMatch: string | null = null;
        for (const [transPath, entry] of this.cache.files) {
            if (normalizePdfPath(entry?.pdfPath) !== wanted) continue;
            if (exactMatch) return null; // multiple translations point at same PDF
            exactMatch = transPath;
        }
        return exactMatch;
    }

    /**
     * Rebuild cache for a single file (on-demand or during rebuildAll).
     * - Reads file content.
     * - parsePagesSorted + extractPdfPath + buildFileIndex.
     * - Promise-dedup for concurrent calls (inflightRebuilds).
     *
     * Phase 6: implementation.
     *
     * @param transPath  Path to .translations.md file.
     * @returns          FileCacheEntry or null if file not found / build failed.
     */
    async rebuildFile(transPath: string, execution?: SearchExecution): Promise<FileCacheEntry | null> {
        execution?.check();
        if (!this.cache) await awaitSearch(execution, () => this.load());

        // Promise-dedup: if rebuild already in-flight for this path, share Promise
        const inflight = this.inflightRebuilds.get(transPath);
        if (inflight && !inflight.cancelled) {
            DebugLogger.cache?.trace?.('rebuildFile: sharing in-flight Promise', { transPath });
            return inflight.join(execution?.signal);
        }

        const work = new SharedSearchWork(job => this.rebuildFileInner(transPath, job), () => {
            if (this.inflightRebuilds.get(transPath) === work) this.inflightRebuilds.delete(transPath);
        });
        this.inflightRebuilds.set(transPath, work);
        return work.join(execution?.signal);
    }

    /**
     * Inner worker for rebuildFile — does actual I/O + build.
     * Called once per in-flight path; result shared via Promise-dedup.
     */
    private async rebuildFileInner(transPath: string, execution?: SearchExecution): Promise<FileCacheEntry | null> {
        execution?.check();
        // [FIX-0.6] Capture cacheGen at start — a GLOBAL reset (clear() / wildcard '*'
        // invalidation) during any await below must still abort the write to avoid
        // resurrecting a deleted entry in a freshly emptied cache.
        const startGen = this.cacheGen;
        // [PHASE 1-Б / Д1] Capture THIS file's epoch as well. invalidateFile()
        // now bumps a per-file epoch (NOT the global gen), so invalidating a
        // DIFFERENT file no longer aborts this rebuild — only this path's own
        // invalidation (modify/rename/delete of this exact file) does.
        const startEpoch = this.getFileEpoch(transPath);
        const file = this.app.vault.getAbstractFileByPath(transPath);
        if (!(file instanceof TFile)) {
            // File deleted — remove from cache
            // [Ф2a / Р2-1] dfCorpus: вычесть вклад старой записи (если была).
            const oldDel = this.cache!.files.get(transPath);
            if (oldDel && this.dfCorpus) this.applyDfDelta(oldDel, -1);
            this.cache!.files.delete(transPath);
            this.markDirty();
            return null;
        }

        let content: string;
        let document: TranslationDocument;
        let pagesMap: Map<number, { ru: string; en: string }>;
        try {
            document = await getTranslationDocumentStore(this.app).get(file, execution?.signal);
            content = document.content;
            pagesMap = await this.getDocumentPages(document, execution);
        } catch (e) {
            if (isSearchCancelled(e)) throw e;
            DebugLogger.cache?.warn?.('rebuildFile: failed to read file', {
                transPath,
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        }

        try {
            const entry = await this.buildFileIndex(transPath, content, pagesMap, execution);
            execution?.check();
            if (!getTranslationDocumentStore(this.app).isCurrent(document)) return null;
            if (!entry) {
                // Build failed (no pages parsed) — remove from cache
                // [Ф2a / Р2-1] dfCorpus: вычесть вклад старой записи (если была).
                const oldFail = this.cache!.files.get(transPath);
                if (oldFail && this.dfCorpus) this.applyDfDelta(oldFail, -1);
                this.cache!.files.delete(transPath);
                this.markDirty();
                return null;
            }

            // Preserve lastUsed from previous entry (if exists)
            const prev = this.cache!.files.get(transPath);
            if (prev) {
                entry.lastUsed = prev.lastUsed;
            }

            // [FIX-0.6] Gen check before write — global cache reset (clear()/'*')
            // aborts write to avoid resurrecting deleted entries.
            // [PHASE 1-Б / Д1] Per-file check — abort ONLY if THIS file's epoch
            // changed (its own invalidateFile/removeCacheEntry). Sibling rebuilds
            // (other paths invalidated during bulk reindex) survive.
            // Existence re-check: on delete/rename the epoch is PRUNED from
            // fileEpoch (leak prevention), so getFileEpoch() falls back to 0 —
            // which may equal startEpoch. Re-verify the TFile still exists so a
            // pruned epoch cannot let an in-flight rebuild resurrect the entry.
            const fileStillExists = this.app.vault.getAbstractFileByPath(transPath) instanceof TFile;
            if (startGen !== this.cacheGen
                || startEpoch !== this.getFileEpoch(transPath)
                || !fileStillExists) {
                DebugLogger.cache?.debug?.('rebuildFileInner: aborting write (file invalidated/renamed/deleted or cache reset)', {
                    transPath: transPath.split('/').pop(),
                    startGen,
                    currentGen: this.cacheGen,
                    startEpoch,
                    currentEpoch: this.getFileEpoch(transPath),
                    fileStillExists,
                });
                return null;
            }

            this.cache!.files.set(transPath, entry);
            // [Ф2a / Р2-1] dfCorpus-инкремент: −старый вклад файла, +новый
            // (перестановка entry уже произошла выше — prev мог существовать).
            if (this.dfCorpus) {
                if (prev) this.applyDfDelta(prev, -1);
                this.applyDfDelta(entry, 1);
            }
            this.markDirty();

            DebugLogger.cache?.debug?.('rebuildFile: entry cached', {
                transPath: transPath.split('/').pop(),
                pagesCount: entry.pagesCount,
                termPagesCount: entry.termPages.size,
            });

            return entry;
        } catch (e) {
            if (isSearchCancelled(e)) throw e;
            DebugLogger.cache?.warn?.('rebuildFile: build failed', {
                transPath,
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        }
    }

    /**
     * Rebuild cache for all translation files.
     * - Lazy background build with setTimeout yields.
     * - Progress callback for UI.
     * - Abort support.
     *
     * Phase 7: implementation.
     *
     * Algorithm:
     *   1. If buildInProgress → log warning, return.
     *   2. Set buildInProgress, create AbortController.
     *   3. ensureDictionarySet() + getDictionaryVersion().
     *   4. getAllTransPaths() — from translation plugin.
     *   5. sortByStaleFirst(paths) — stale files first.
     *   6. For each path:
     *      a. Check abort signal.
     *      b. Update progress callback.
     *      c. Yield to UI every YIELD_EVERY_N_FILES (3) files.
     *      d. rebuildFile(path).
     *      e. Catch errors, push to progress.errors.
     *      f. Periodic save every PERIODIC_SAVE_EVERY_N_FILES (50) files.
     *   7. Check dictionary version → if changed, rebuildTermPages().
     *   8. Update cache.lastBuilt, save.
     *   9. Clear buildInProgress, buildAbortController.
     *
     * @param onProgress  Optional progress callback for UI.
     */
    async rebuildAll(onProgress?: (progress: BuildProgress) => void): Promise<void> {
        if (this.buildInProgress) {
            DebugLogger.cache?.warn?.('rebuildAll: build already in progress, skipping', {});
            return;
        }

        this.buildInProgress = true;
        this.buildAbortController = new AbortController();
        this.onProgress = onProgress;

        const endGroup = DebugLogger.cache?.group?.('rebuildAll');
        const t0 = Date.now();

        try {
            if (!this.cache) await this.load();

            // Ensure dictionary loaded
            await this.ensureDictionarySet();

            // Get all translation file paths
            const transPaths = await this.getAllTransPaths();
            if (transPaths.length === 0) {
                DebugLogger.cache?.warn?.('rebuildAll: no translation files found (translation plugin not loaded?)', {});
                return;
            }

            const progress: BuildProgress = {
                total: transPaths.length,
                processed: 0,
                current: '',
                errors: [],
            };

            // Sort: stale files first (mtime mismatch), then alphabetical
            const sorted = await this.sortByStaleFirst(transPaths);

            DebugLogger.cache?.info?.('rebuildAll: starting', {
                totalFiles: progress.total,
                staleCount: sorted.filter(p => {
                    const cached = this.cache!.files.get(p);
                    const file = this.app.vault.getAbstractFileByPath(p);
                    return !cached || !(file instanceof TFile) || file.stat.mtime !== cached.mtime;
                }).length,
            });

            for (const transPath of sorted) {
                // Check abort
                if (this.buildAbortController.signal.aborted) {
                    DebugLogger.cache?.info?.('rebuildAll: aborted', {
                        processed: progress.processed,
                        total: progress.total,
                    });
                    break;
                }

                progress.current = transPath.split('/').pop() ?? transPath;
                onProgress?.(progress);

                // Yield to UI every YIELD_EVERY_N_FILES files
                if (progress.processed > 0 && progress.processed % YIELD_EVERY_N_FILES === 0) {
                    await new Promise(r => setTimeout(r, 0));
                }

                try {
                    await this.rebuildFile(transPath);
                } catch (e) {
                    const errStr = e instanceof Error ? e.message : String(e);
                    progress.errors.push(`${transPath}: ${errStr}`);
                    DebugLogger.cache?.warn?.('rebuildAll: file failed', {
                        transPath: transPath.split('/').pop(),
                        error: errStr,
                    });
                }

                progress.processed++;

                // Periodic save
                if (progress.processed % PERIODIC_SAVE_EVERY_N_FILES === 0) {
                    try {
                        await this.save();
                    } catch (e) {
                        DebugLogger.cache?.warn?.('rebuildAll: periodic save failed', {
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                    onProgress?.(progress);
                }
            }

            // Check dictionary version — if changed, rebuild termPages
            const currentDictVersion = this.dictionaryVersion ?? '';
            if (this.cache!.dictionaryVersion !== currentDictVersion) {
                DebugLogger.cache?.info?.('rebuildAll: dictionary version changed, rebuilding termPages', {
                    cached: this.cache!.dictionaryVersion,
                    current: currentDictVersion,
                });
                await this.rebuildTermPages();
                this.cache!.dictionaryVersion = currentDictVersion;
            }

            this.cache!.lastBuilt = Date.now();

            // Final save
            // [FIX C3.1 / OVERHAUL — вторая точка] Тот же порядок, что в
            // markDirty: dirty сбрасывается ДО await this.save() — иначе
            // мутация во время финальной записи rebuildAll (vault-listener)
            // поднимала флаг и планировала таймер, а безусловный dirty=false
            // ПОСЛЕ await его затирал (окно потери — стейл на диске после
            // рестарта). Восстановление флага в catch.
            this.dirty = false;
            try {
                await this.save();
            } catch (e) {
                this.dirty = true;
                DebugLogger.cache?.warn?.('rebuildAll: final save failed', {
                    error: e instanceof Error ? e.message : String(e),
                });
            }

            onProgress?.(progress);

            DebugLogger.cache?.info?.('rebuildAll: complete', {
                processed: progress.processed,
                total: progress.total,
                errors: progress.errors.length,
                durationMs: Date.now() - t0,
                filesCached: this.cache!.files.size,
            });
        } finally {
            this.buildInProgress = false;
            this.buildAbortController = null;
            this.onProgress = undefined;
            endGroup?.();
        }
    }

    /**
     * Sort paths: stale (mtime mismatch) first, then alphabetical.
     *
     * Phase 7: implementation.
     *
     * "Stale" = cache entry missing OR file.stat.mtime !== cached.mtime.
     * Stale files are processed first so user gets most-needed rebuilds early.
     */
    private async sortByStaleFirst(paths: string[]): Promise<string[]> {
        const result: Array<{ path: string; stale: boolean; mtime: number }> = [];

        for (const path of paths) {
            const file = this.app.vault.getAbstractFileByPath(path);
            if (!(file instanceof TFile)) {
                // File doesn't exist — skip entirely
                continue;
            }

            const cached = this.cache?.files.get(path);
            const stale = !cached || cached.mtime !== file.stat.mtime;
            result.push({ path, stale, mtime: file.stat.mtime });
        }

        // Sort: stale first, then alphabetical
        result.sort((a, b) => {
            if (a.stale !== b.stale) return a.stale ? -1 : 1;
            return a.path.localeCompare(b.path);
        });

        return result.map(r => r.path);
    }

    /**
     * Rebuild termPages only (when dictionary version changes).
     * - Reuses cached pages (no re-parse).
     * - Fast: ~5ms per file.
     *
     * Phase 7: implementation.
     *
     * [COMPACT CACHE v2] Pages text NOT in cache — must read file on-demand
     * to rebuild termPages. Slower than before (~30ms per file vs 5ms) but
     * cache stays compact (~5MB vs 187MB).
     *
     * Algorithm:
     *   1. Ensure dictionarySet loaded.
     *   2. For each cache entry:
     *      a. Read file content (vault.cachedRead).
     *      b. parsePagesSorted(content) → pages Map.
     *      c. For each page: tokenize + dict lookup → new termPages.
     *      d. Replace entry.termPages with new map.
     *   3. markDirty.
     */
    private async rebuildTermPages(): Promise<void> {
        // [FIX-0.6] Capture cacheGen at start — if cache invalidated during iteration,
        // abort loop to avoid resurrecting deleted entries.
        const startGen = this.cacheGen;
        if (!this.cache) return;
        if (!this.dictionarySet) await this.ensureDictionarySet();
        if (!this.dictionarySet) {
            DebugLogger.cache?.warn?.('rebuildTermPages: dictionary not available, skipping', {});
            return;
        }

        let rebuiltCount = 0;
        let failedCount = 0;

        for (const [transPath, entry] of this.cache.files) {
            // [FIX-0.6] Gen check at loop iteration start — abort if cache invalidated.
            if (startGen !== this.cacheGen) {
                DebugLogger.cache?.debug?.('rebuildTermPages: cacheGen changed, aborting', {
                    startGen, currentGen: this.cacheGen,
                });
                break;
            }
            try {
                // Read file content on-demand (pages not in cache)
                const file = this.app.vault.getAbstractFileByPath(transPath);
                if (!(file instanceof TFile)) {
                    failedCount++;
                    continue;
                }
                const pagesMap = await this.getPagesMapCached(transPath);
                if (!pagesMap) { failedCount++; continue; }

                const termPages = new Map<string, number[]>();

                // [Ф2a / v6] Тот же цикл, что buildFileIndex: точный ключ
                // словарного токена + стем-ключ (основа ≥4 ∈ stemDictSet),
                // pushUnique — страницы по возрастанию. Дублирование логики
                // ОСОЗНАННО: buildFileIndex работает с FileCacheEntry-сборкой
                // (topicPages/pillStems/pageFlags), здесь — только termPages
                // при смене словаря; общий хелпер тянул бы лишние зависимости.
                // Синхронность двух копий — контракт версии v6 (изменение
                // правил — bump версии).
                const pushUnique = (key: string, page: number): void => {
                    const list = termPages.get(key);
                    if (!list) { termPages.set(key, [page]); return; }
                    if (list[list.length - 1] !== page) list.push(page);
                };
                const sorted = [...pagesMap.entries()].sort((a, b) => a[0] - b[0]);
                for (const [pageNum, pageData] of sorted) {
                    const combined = (pageData.ru + ' ' + pageData.en).toLowerCase();
                    // [SHORT-DICT-TERM FIX] Use minLen=3 (was 4) to include
                    // short dictionary terms like "зуб" (3 chars) in termPages.
                    // Non-dictionary 3-char tokens are still filtered by isStop()
                    // inside tokenize() — only meaningful terms pass.
                    const pageTokens = new Set(tokenize(combined, 3));

                    for (const token of pageTokens) {
                        if (this.dictionarySet.has(token)) {
                            pushUnique(token, pageNum);
                        }
                        const stemKey = searchTermKey(token);
                        if (stemKey.length >= 4 && this.stemDictSet?.has(stemKey)) {
                            pushUnique(stemKey, pageNum);
                        }
                    }
                }

                // [FIX-P1-6] Gen check BEFORE mutation — if cache invalidated during
                // await cachedRead/parsePagesSorted (e.g., clear() or invalidateFile),
                // abort mutation to avoid writing to orphaned/stale entries.
                if (startGen !== this.cacheGen) {
                    DebugLogger.cache?.debug?.('rebuildTermPages: cacheGen changed mid-iteration, aborting mutation', {
                        transPath: transPath.split('/').pop(),
                        startGen, currentGen: this.cacheGen,
                    });
                    break;
                }

                entry.termPages = termPages;
                entry.pagesCount = pagesMap.size;
                rebuiltCount++;
            } catch (e) {
                failedCount++;
                DebugLogger.cache?.warn?.('rebuildTermPages: file failed', {
                    transPath: transPath.split('/').pop(),
                    error: e instanceof Error ? e.message : String(e),
                });
            }
        }

        // [FIX-P1-6] Only markDirty if we actually rebuilt something (not if aborted early).
        if (rebuiltCount > 0) {
            this.markDirty();
            // [Ф2a / Р2-1] termPages всех записей перестроены — dfCorpus
            // недействителен, ленивая перестройка при следующем getDfCorpus.
            this.dfCorpus = null;
            this.corpusSnapshot = null;
        }

        DebugLogger.cache?.info?.('rebuildTermPages: complete', {
            filesRebuilt: rebuiltCount,
            filesFailed: failedCount,
        });
    }

    /**
     * Abort in-progress rebuildAll.
     */
    abortBuild(): void {
        this.buildAbortController?.abort();
        DebugLogger.cache?.info?.('abortBuild: abort requested');
    }

    /**
     * Clear entire cache (memory + disk).
     * - Bumps cacheGen (invalidates in-flight searches).
     * - Removes cache file.
     *
     * Phase 7: implementation (partial — clear memory here, disk in Phase 7).
     */
    async clear(): Promise<void> {
        getTranslationDocumentStore(this.app).clear();
        this.cacheGen++;
        // [PHASE 1-Б / Д1] Global reset — prune per-file epochs as well
        // (the gen bump already aborts all in-flight rebuilds).
        this.fileEpoch.clear();
        this.cache = this.createEmptyCache();  // [Ф2a] сбрасывает и dfCorpus
        this.dirty = false;
        if (this.saveTimer !== null) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        // [v5] Cancel any pending background rebuild — clear() сбрасывает весь cache,
        // перестраивать invalidated entries нет смысла.
        this.cancelPendingRebuild();
        try {
            const cachePath = this.getCachePath();
            // [FIX] Use adapter.exists before remove (avoid error if file doesn't exist)
            const exists = await this.app.vault.adapter.exists(cachePath);
            if (exists) {
                await this.app.vault.adapter.remove(cachePath);
                DebugLogger.cache?.info?.('clear: cache file removed', { path: cachePath });
            } else {
                DebugLogger.cache?.info?.('clear: cache file did not exist (ok)', { path: cachePath });
            }
        } catch (e) {
            // File may not exist — not an error
            DebugLogger.cache?.debug?.('clear: cache file not present (ok)', {});
        }
    }

    /**
     * Get cache status for UI display.
     */
    getStatus(): { ready: boolean; filesCount: number; lastBuilt: number; sizeBytes: number } {
        if (!this.cache) {
            return { ready: false, filesCount: 0, lastBuilt: 0, sizeBytes: 0 };
        }

        // [S2-D / KL-3 — fix] Прежняя реализация СИНХРОННО stringify'ила весь
        // кеш на каждый рендер настроек: (а) Map-поля (topicPages/pillStems,
        // частично termPages) сериализуются в «{}» → sizeBytes ЗАНИЖЕН —
        // пользователь видел ложный размер и принимал решения об очистке
        // кеша по неверным данным; (б) полный stringify — O(весь кеш)
        // блокировки на каждый рендер. Теперь — структурная оценка:
        // каждый компонент учтён осмысленно (длины ключей + счётчики
        // элементов, включая вложенные Map'ы), монотонна росту кеша,
        // O(записи+постинги) арифметики без построения строк — < 10 мс
        // на 100 файлов.
        let sizeBytes = 0;
        try {
            // Фиксированная часть top-level (version/dictionaryVersion/…).
            sizeBytes += 128;
            for (const entry of this.cache.files.values()) {
                let fileBytes = 0;
                // Скалярные поля + пути (UTF-16 → ×2 байта на символ).
                fileBytes += (entry.transPath.length + (entry.pdfPath?.length ?? 0)) * 2 + 64;
                // termPages: ключ-терм + массив номеров страниц (~7 байт на
                // элемент JSON: запятая + 3-4 цифры).
                for (const [term, pages] of entry.termPages) {
                    fileBytes += term.length * 2 + 8 + pages.length * 7;
                }
                // topicPages: топ-уровень осмысленно (не «{}»): ключ страницы
                // + строки-«пилюли» с их фактической длиной.
                if (entry.topicPages) {
                    for (const [pageKey, lines] of entry.topicPages) {
                        fileBytes += pageKey.length + 4;
                        for (const line of lines ?? []) fileBytes += line.length * 2 + 6;
                    }
                }
                // pillStems: строка-пилюля + её стем-основы.
                if (entry.pillStems) {
                    for (const [line, stems] of entry.pillStems) {
                        fileBytes += line.length * 2 + 6;
                        for (const s of stems ?? []) fileBytes += s.length * 2 + 4;
                    }
                }
                // pageFlags: номера references-страниц.
                if (entry.pageFlags?.references) {
                    fileBytes += entry.pageFlags.references.length * 7 + 24;
                }
                sizeBytes += fileBytes;
            }
        } catch {
            sizeBytes = 0;
        }

        return {
            ready: this.cache.files.size > 0,
            filesCount: this.cache.files.size,
            lastBuilt: this.cache.lastBuilt,
            sizeBytes,
        };
    }

    /**
     * Search in specified translation files.
     * - Parallel cache.get for each file.
     * - [HF15] PHASE A: in-memory coverage ranking of files (termPages only).
     * - Collect candidate pages (termPages lookup + phrase-intersection for
     *   multi-word aliases).
     * - Score pages (BM25 + concept weight + proximity + position).
     * - Sort + top maxResults.
     *
     * Phase 8: implementation. [HOTFIX-15]: two-phase rework (см. ниже).
     *
     * Domain-independent: caller passes scopeFiles (domain-scoped or ALL files).
     * This method doesn't care about domain — just searches given files.
     * Domain "отбирает" файлы ДО этого метода (executeDomainScopedBodySearch →
     * scopeFiles), а на полном обходе — поднимает domain-файлы бустом ×1.25
     * в bodyBuildShelf (Ф4). Роль этого метода — честно обойти всё, что ему
     * передано, в порядке убывания coverage.
     *
     * [HOTFIX-15 / К1] — УСТРАНЁН произвольный кап «первые 50 файлов в порядке
     * вставки pdfToMdMap» (аудит deep search, конфликт К1: заявлен «полный
     * обход корпуса», фактически ≤25% корпуса в порядке открытия книг).
     * Теперь:
     *   1. cache.get(path) для ВСЕХ transPaths с ограничением параллелизма.
     *   2. PHASE A (in-memory, дёшево — только termPages, без file I/O):
     *      для каждого файла считается, сколько ГЛАВНЫХ (isMain) и
     *      дополнительных концептов имеют хоть один алиас в индексе
     *      (многословные — через phraseIntersectPages: все слова фразы
     *      проиндексированы). Файлы без единого попадания отбрасываются
     *      БЕЗ чтения файла. Сортировка: mainHits → addHits → aliasHits
     *      (coverage-сортировка: файлы, покрывающие все главные концепты,
     *      сканируются первыми).
     *   3. maxFilesToScan (если передан ЯВНО) применяется к ОТСОРТИРОВАННОМУ
     *      списку — т.е. отсекаются ХУДШИЕ по coverage файлы, а не случайные.
     *      Дефолт — БЕЗ капа: полный обход всех файлов с попаданиями
     *      (стоимость ограничена LRU-кешем страниц + тем, что читаются только
     *      файлы с candidate pages).
     *   4. PHASE B: по каждому файлу в coverage-порядке — candidate pages
     *      (termPages.get(alias) + phraseIntersectPages для многословных
     *      [HF15 / Г1-parity: тот же фикс, что bodyCheckPass в chapters]),
     *      coverage-check на реальном тексте, BM25-скоринг.
     *   5. Sort by score desc. Take top maxResults (default 40).
     *   6. [HOTFIX-16 / В3] Фильтр страниц — AND по ГЛАВНЫМ концептам
     *      (passesBodyConceptFilter): additional-концепты бустят скор BM25,
     *      но НЕ замещают отсутствующие главные. Наблюдаемость:
     *      pagesDroppedByMainOnly в логе 'complete'.
     *   7. [HOTFIX-16 / С1] Caller (bodyBuildShelf) дедупит полку по главам
     *      (dedupeBodyShelfByChapter: ключ outlinePath+chapterFrom, лучшая
     *      страница главы) — декларация из docs hotfix-15 теперь исполняется.
     *
     * @param transPaths  List of .translations.md paths (domain-scoped or ALL).
     * @param concepts    Concepts from query (each has terms, class, weight, isMain).
     * @param opts        SearchOptions (maxResults, minConcepts, maxFilesToScan,
     *                    scopeFiles). maxFilesToScan — опциональный safety-valve
     *                    на ОТСОРТИРОВАННОМ списке (после coverage-ranking),
     *                    НЕ дефолтный обрезатель. minConcepts от tryBodyFallback
     *                    = mainCount → строгий AND «все главные на странице».
     * @returns           BodyMatch[] sorted by score desc, max maxResults.
     */
    /** Compatibility API; orchestration uses the query-local batch metadata. */
    async searchInFiles(transPaths: string[], concepts: any[], opts: SearchOptions = {}): Promise<BodyMatch[]> {
        opts.execution?.check();
        return (await awaitSearch(opts.execution, () => this.searchBatch(transPaths, concepts, opts))).matches;
    }

    async searchBatch(
        transPaths: string[],
        concepts: any[],
        opts: SearchOptions = {},
    ): Promise<BodySearchBatch> {
        opts.execution?.check();
        if (!this.cache) await awaitSearch(opts.execution, () => this.load());

        const maxResults = opts?.maxResults ?? 40;
        const chapterMode = opts.matchScope === 'chapter' && !!opts.resolveChapter && Array.isArray(opts.hardConceptIdx);
        // [Ф2b / Р3-1+Р7-1] Концентрационный режим: пер-файловый отбор (30
        // страниц/файл по BM25 — recall-канал; локальный IDF валиден внутри
        // файла) вместо глобального среза maxResults — G-агрегату bodyBuild
        // Shelf нужны ВСЕ кандидатные страницы L-глав (coPages, max CD), а
        // глобальный top-30 по BM25 слеп к концентрации (глава №2 книги могла
        // не попасть в топ, хотя её CD-якорь лучше). Флаг OFF → байт-в-байт
        // прежний глобальный срез.
        const concentrationMode = opts?.concentrationMode === true;
        const PER_FILE_CANDIDATES = 30;
        // [HOTFIX-15 / К1] Дефолтного капа БОЛЬШЕ НЕТ: полный обход всех
        // переданных файлов. maxFilesToScan — опциональный safety-valve,
        // который (если передан ЯВНО конечным числом) применяется ПОСЛЕ
        // coverage-сортировки Phase A: отсекаются худшие по coverage файлы,
        // а не «первые N в порядке вставки pdfToMdMap» (старое поведение,
        // конфликт К1 аудита deep search: ~25% корпуса в произвольном порядке).
        const explicitFileCap = (
            opts?.maxFilesToScan != null
            && Number.isFinite(opts.maxFilesToScan)
            && (opts.maxFilesToScan as number) > 0
        ) ? (opts.maxFilesToScan as number) : undefined;

        if (transPaths.length === 0 || concepts.length === 0) {
            DebugLogger.cache?.debug?.('searchInFiles: empty input', {
                transPaths: transPaths.length,
                concepts: concepts.length,
            });
            return { matches: [], conceptHitMask: concepts.map(() => false), aliasDiagnostics: { indexed: 0, total: 0 }, cacheGeneration: this.cacheGen };
        }

        // Capture cacheGen at start — if cache invalidated during search,
        // results may be stale, but we still return them (best-effort).
        const startGen = this.cacheGen;

        const endGroup = DebugLogger.cache?.group?.(`searchInFiles (${transPaths.length} files, ${concepts.length} concepts)`);
        const t0 = Date.now();

        try {
            // Cover every path before ranking. A cache miss may read and index a whole book.
            const entries = await mapSearchLimited(transPaths, 3, async path => {
                try {
                    return { path, entry: await this.get(path, opts.execution) };
                } catch (e) {
                    opts.execution?.check();
                    DebugLogger.cache?.warn?.('searchInFiles: cache.get failed', {
                        path: path.split('/').pop(),
                        error: e instanceof Error ? e.message : String(e),
                    });
                    return { path, entry: null };
                }
            }, opts.execution);

            // Adaptive minConcepts: max(1, mainConceptsCount)
            // If query has 1 main concept → require at least 1 match.
            // If query has 2+ main concepts → require all main concepts.
            const mainConceptsCount = concepts.filter(c => c.isMain === true).length;
            const minConcepts = opts?.minConcepts ?? Math.max(1, mainConceptsCount);

            // Convert concepts to ScoringConcept shape (subset of fields)
            const scoringConcepts: ScoringConcept[] = concepts.map(c => ({
                terms: c.terms ?? [],
                abbreviations: c.abbreviations,
                source: c.source ?? '',
                class: c.class ?? 'generic',
                weight: c.weight ?? 1.0,
                isMain: c.isMain,
            }));

            // ── [HOTFIX-15 / К1] PHASE A: coverage-ranking файлов ─────────
            // In-memory (только termPages, без file I/O). Заменяет прежний
            // transPaths.slice(0, 50) в порядке вставки. Файлы, покрывающие
            // БОЛЬШЕ главных концептов, сканируются первыми — зеркалит
            // AND-семантику minConcepts; доп. концепты и число совпавших
            // алиасов — tie-breakers. Многословные алиасы учитываются через
            // phraseIntersectPages (все слова фразы проиндексированы —
            // [HF15 / Г1-parity] с bodyCheckPass в chapters-пути).
            const tPhaseA = Date.now();
            interface FileRank {
                path: string;
                entry: any;
                mainHits: number;
                addHits: number;
                aliasHits: number;
            }
            const ranked: FileRank[] = [];
            let filesNoEntry = 0;
            let filesNoPdfPath = 0;
            let filesNoHit = 0;
            // [ВОЛНА 20 / F5-диагностика] k/N алиасов запроса в словарном
            // termPages-индексе: DISTINCT-алиасы (len ≥3) — N проверенных,
            // k — давших pages хотя бы в одном файле (нулевая цена — цикл по
            // алиасам уже идёт; сташится в aliasDiagnostics для терминала).
            const aliasesSeen = new Set<string>();
            const aliasesIndexed = new Set<string>();
            // [FIX P2-12 / OVERHAUL] OR-маска concept-хитов по всем файлам
            // (параллельна concepts) — см. BodySearchBatch.conceptHitMask.
            const conceptHitGlobal: boolean[] = new Array(concepts.length).fill(false);
            for (const { path, entry } of entries) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                if (!entry) { filesNoEntry++; continue; }

                // Skip files with empty pdfPath (broken frontmatter) —
                // перенесено ИЗ Phase B: такие файлы отбрасываются до I/O.
                if (!entry.pdfPath) {
                    filesNoPdfPath++;
                    DebugLogger.cache?.debug?.('searchInFiles: skipping file with empty pdfPath', {
                        path: path.split('/').pop(),
                    });
                    continue;
                }

                let mainHits = 0;
                let addHits = 0;
                let aliasHits = 0;
                for (let ci = 0; ci < scoringConcepts.length; ci++) {
                    opts.execution?.check();
                    if (opts.execution?.needsYield()) await opts.execution.yield();

                    const concept = scoringConcepts[ci];
                    let conceptHit = false;
                    for (const alias of concept.terms) {
                        opts.execution?.check();
                        if (opts.execution?.needsYield()) await opts.execution.yield();

                        // [FIX P1-8 / OVERHAUL] foldYo на стороне лукапа:
                        // индекс сворачивает ё→е, запросы — нет (асимметрия
                        // «жёлочный»↔ключ «желчный»). Теперь обе стороны
                        // свёрнуты — ё-термы видны Layer 0.
                        const aliasLower = foldYo(alias.toLowerCase());
                        if (aliasLower.length < 3) continue;
                        aliasesSeen.add(aliasLower);
                        // [Ф2a / v6] Стем-лукап: точный ∪ стем-ключ — страницы
                        // со словоформами терма входят в coverage-ранжирование
                        // (закрытие слепой зоны 25-52%, критерий приёмки:
                        // Q5 кандидаты 232 → ≥300/309).
                        let pages = termPagesGet(entry.termPages, aliasLower);
                        // [HF15 / Г1-parity] Многословный алиас: single-token
                        // индекс не содержит его в принципе — пересечение
                        // постраничных списков всех слов фразы (весь файл:
                        // range [1, +∞)); стем-фолбэк слов — v6-кандидаты с
                        // косвенными формами («молочной железы»).
                        if (!pages && aliasLower.includes(' ')) {
                            pages = phraseIntersectPages(
                                entry.termPages, aliasLower.split(/\s+/), 1, Infinity, true);
                        }
                        if (pages && pages.length > 0) {
                            conceptHit = true;
                            aliasHits++;
                            aliasesIndexed.add(aliasLower);
                        }
                    }
                    if (conceptHit) {
                        if (concept.isMain === true) mainHits++;
                        else addHits++;
                        // [FIX P2-12 / OVERHAUL] Глобальная маска хитов
                        // (OR по файлам) — детектор слепой зоны кеша.
                        conceptHitGlobal[ci] = true;
                    }
                }
                // Файл без единого попадания не может дать candidate pages —
                // отбрасывается БЕЗ чтения файла (в старом коде он читался,
                // если попадал в «первые 50»).
                if (mainHits + addHits === 0) { filesNoHit++; continue; }
                ranked.push({ path, entry, mainHits, addHits, aliasHits });
            }

            // Coverage-сортировка: главные концепты → доп. концепты → богатство
            // алиасов. Порядок стабилен при равенстве (сохраняет порядок вставки).
            ranked.sort((a, b) =>
                (b.mainHits - a.mainHits) ||
                (b.addHits - a.addHits) ||
                (b.aliasHits - a.aliasHits));

            const scanList = explicitFileCap != null
                ? ranked.slice(0, explicitFileCap)
                : ranked;

            DebugLogger.cache?.info?.('searchInFiles: phase A (coverage ranking) done', {
                totalPaths: transPaths.length,
                filesWithEntry: ranked.length + filesNoHit + filesNoPdfPath,
                filesRanked: ranked.length,
                filesNoEntry,
                filesNoPdfPath,
                filesNoHit,           // отброшены без file I/O
                fileCap: explicitFileCap ?? 'none (full traversal)',
                filesDroppedByCap: ranked.length - scanList.length,
                topRanked: scanList.slice(0, 3).map(r => ({
                    file: r.path.split('/').pop(),
                    mainHits: r.mainHits, addHits: r.addHits, aliasHits: r.aliasHits,
                })),
                durationMs: Date.now() - tPhaseA,
            });
            // [ВОЛНА 20 / F5-диагностика] k/N алиасов в словарном индексе —
            // сташ сразу после Phase A (полный обход записей закончен) и в
            // complete-лог (R3 аудита: «нет в индексе» vs «нет в корпусе»).
            const aliasDiagnostics = { indexed: aliasesIndexed.size, total: aliasesSeen.size };
            // [FIX P2-12 / OVERHAUL] Маска concept-хитов для частичного
            // фолбэка BodyContour (слепая зона при непустом результате).

            // ── конец PHASE A ──────────────────────────────────────────────

            const matches: BodyMatch[] = [];
            let totalPagesScanned = 0;
            let referencesExcluded = 0; // [P0-b / R4] REFERENCES-гейт
            // [S2-E / Р5-3 — Спринт 2] Политика REFERENCES (гейт ниже):
            // не передана → 'exclude' (default — жёсткий гейт P0-b).
            const referencesPolicy = opts.referencesPolicy === 'badge' ? 'badge' : 'exclude';
            let totalPagesMatched = 0;
            // [HOTFIX-16 / В3] Страницы, отсечённые AND-фильтром по главным
            // концептам (matchedMain < minConcepts, additional не замещают).
            let pagesDroppedByMainOnly = 0;
            // [Ф2b] Снапшот dfCorpus — антишум additional в CD (лениво, один
            // раз на поиск; getDfCorpus(null-безопасен: без кеша → null →
            // fail-open — ничего не исключается).
            let dfcSnapshot: CdDfCorpusSnapshot | null = null;
            if (concentrationMode) {
                const snap = this.getDfCorpus();
                dfcSnapshot = snap && snap.corpusPages > 0 ? snap : null;
            }
            // [Ф2b] Пер-файловый буфер: страницы одного файла перед отбором.
            let fileMatches: BodyMatch[] = [];

            for (const { path, entry } of scanList) {
                opts.execution?.check();
                if (opts.execution?.needsYield()) await opts.execution.yield();

                if (!entry) continue;

                // Collect candidate pages — pages containing at least 1 concept alias
                // [P0-b / §8 шаг 4 / R3] RARE-FIRST: P₀ = постинг-лист ДРАЙВЕРА
                // (редчайшее слово — самый короткий список: модель 634 → 21),
                // ∩ страницы каждого R_hard — по индексу, БЕЗ чтения текста;
                // soft в сужении не участвует (скоросятся). Прежде: OR-объединение
                // постинг-листов ВСЕХ концептов — объём работы задавало частое
                // слово. driverConceptIdx не задан — прежняя семантика.
                const driverIdxOpt = opts.driverConceptIdx;
                const hardIdxOpt = opts.hardConceptIdx;
                const aliasPagesOf = (conceptIdx: number): Set<number> => {
                    const out = new Set<number>();
                    for (const alias of scoringConcepts[conceptIdx].terms) {
                        opts.execution?.check();

                        const aliasLower = foldYo(alias.toLowerCase());
                        if (aliasLower.length < 3) continue;
                        let pages = termPagesGet(entry.termPages, aliasLower);
                        if (!pages && aliasLower.includes(' ')) {
                            pages = phraseIntersectPages(
                                entry.termPages, aliasLower.split(/\s+/), 1, Infinity, true);
                        }
                        if (pages) for (const p of pages) {
                                       opts.execution?.check();
                                       out.add(p);
                                   }
                    }
                    return out;
                };
                let candidatePages: Set<number>;
                if (typeof driverIdxOpt === 'number' && driverIdxOpt >= 0
                    && driverIdxOpt < scoringConcepts.length && Array.isArray(hardIdxOpt)
                    && hardIdxOpt.includes(driverIdxOpt) && !chapterMode) {
                    candidatePages = aliasPagesOf(driverIdxOpt);
                    for (const hi of hardIdxOpt) {
                        opts.execution?.check();
                        if (opts.execution?.needsYield()) await opts.execution.yield();

                        if (hi === driverIdxOpt) continue;
                        if (hi < 0 || hi >= scoringConcepts.length) continue;
                        const hp = aliasPagesOf(hi);
                        candidatePages = new Set([...candidatePages].filter(p => hp.has(p)));
                        if (candidatePages.size === 0) break;
                    }
                } else {
                candidatePages = new Set<number>();
                for (const concept of scoringConcepts) {
                    opts.execution?.check();
                    if (opts.execution?.needsYield()) await opts.execution.yield();

                    for (const alias of concept.terms) {
                        opts.execution?.check();
                        if (opts.execution?.needsYield()) await opts.execution.yield();

                        // [FIX P1-8 / OVERHAUL] foldYo-паритет лукапа (см.
                        // aliasesSeen-фикс выше): ё-алиасы находят свёрнутые
                        // ключи termPages.
                        const aliasLower = foldYo(alias.toLowerCase());
                        if (aliasLower.length < 3) continue;
                        // [Ф2a / v6] Стем-лукап (точный ∪ стем-ключ) —
                        // страницы-кандидаты со словоформами терма.
                        let pages = termPagesGet(entry.termPages, aliasLower);
                        // [HF15 / Г1-parity] Многословный алиас («аспирационная
                        // пневмония», "aspiration pneumonia"): single-token
                        // termPages-индекс не содержит его в принципе — прямое
                        // get() молча проваливается и страницы с фразой НЕ
                        // становятся кандидатами. Пересекаем постраничные
                        // списки всех слов (≥3 симв.) фразы — тот же фикс,
                        // что bodyCheckPass в chapters-пути ([PHASE 1-A / Г1]);
                        // стем-фолбэк слов — v6 (косвенные формы).
                        if (!pages && aliasLower.includes(' ')) {
                            pages = phraseIntersectPages(
                                entry.termPages, aliasLower.split(/\s+/), 1, Infinity, true);
                        }
                        if (pages) {
                            for (const p of pages) {
                                opts.execution?.check();
                                if (opts.execution?.needsYield()) await opts.execution.yield();
                                candidatePages.add(p);
                            }
                        }
                    }
                }
                } // [P0-b] конец else-ветви прежнего OR-объединения

                if (chapterMode && typeof driverIdxOpt === 'number'
                    && driverIdxOpt >= 0 && driverIdxOpt < scoringConcepts.length
                    && hardIdxOpt?.includes(driverIdxOpt)) {
                    candidatePages = await awaitSearch(opts.execution, () => chapterCandidatePages(
                        entry.pdfPath, aliasPagesOf(driverIdxOpt), candidatePages, opts.resolveChapter!,
                    opts.execution));
                }

                if (candidatePages.size === 0) continue;

                // [COMPACT CACHE] Pages text NOT in cache — load on-demand.
                // [PHASE 5-Г] Через LRU-кэш страниц (mtime-валидация): повторные
                // поиски по тем же книгам больше не перечитывают файлы.
                let pagesMap: Map<number, { ru: string; en: string }>;
                try {
                    pagesMap = (await this.getPagesMapCached(path, opts.execution))!;
                } catch (e) {
                    opts.execution?.check();
                    DebugLogger.cache?.warn?.('searchInFiles: failed to read/parse file', {
                        path: path.split('/').pop(),
                        error: e instanceof Error ? e.message : String(e),
                    });
                    continue;
                }
                if (!pagesMap) continue;

                if (pagesMap.size === 0) continue;

                // Build ScoringFileEntry for BM25 (needs page count + termPages for IDF)
                const scoringEntry: ScoringFileEntry = {
                    pages: [...pagesMap.entries()].map(([page, data]) => ({
                        page,
                        ru: data.ru,
                        en: data.en,
                    })),
                    termPages: entry.termPages,
                };

                // Scan candidate pages
                for (const page of candidatePages) {
                    opts.execution?.check();
                    if (opts.execution?.needsYield()) await opts.execution.yield();

                    totalPagesScanned++;

                    const pageData = pagesMap.get(page);
                    if (!pageData) continue;

                    const combined = (pageData.ru + '\n\n' + pageData.en).toLowerCase();
                    if (!combined.trim()) continue;

                    // Coverage check (with stem matching)
                    const coverage = checkConceptsCoverage(combined, concepts);

                    // [HOTFIX-16 / В3] AND-семантика по ГЛАВНЫМ концептам:
                    // additional (species/subsubject) не могут замещать
                    // отсутствующие главные — декларация tryBodyFallback
                    // «ALL main present; additional contribute to score but
                    // don't filter». Второй проход forceBodySearch-all-concepts
                    // до этого фикса возвращал страницы вида «алопеция+зуд+
                    // собака» при mains={алопеция,зуд,эозинофилы}.
                    // [P0-b / §10.3 стадия 4-5] Full-AND v2: арбитр допуска —
                    // ВСЕ концепты R_hard (план S0.5; R1: «main задаёт только
                    // точку входа»), ветка mainCount===0 (E5: additional-only)
                    // закрыта. hardConceptIdx не передан — прежний фильтр.
                    if (chapterMode) {
                        if (coverage.matchedConcepts === 0) continue;
                    } else if (Array.isArray(opts.hardConceptIdx)) {
                        if (!passesBodyConceptFilterV2(coverage, concepts, opts.hardConceptIdx)) {
                            pagesDroppedByMainOnly++;
                            continue;
                        }
                    } else if (!passesBodyConceptFilter(coverage, concepts, minConcepts)) {
                        pagesDroppedByMainOnly++;
                        continue;
                    }

                    // [P0-b / R4 / §10.3 стадия 4 + S2-E / Р5-3 — Спринт 2]
                    // REFERENCES-политика: 'exclude' (default) — страницы
                    // литературы (pageFlags v6 — isLikelyReferences при
                    // индексации) исключаются из кандидатов, REFERENCES не
                    // порождают хитов (замечание R4); наблюдаемость —
                    // счётчик + журнал ложных срабатываний (первые 10
                    // заголовков за сессию). 'badge' — канал A/B/отката к
                    // до-P0-b поведению: НЕ исключать (пометка — в
                    // confirm-стадии ConfirmedHit.isReferences, скор не
                    // меняется).
                    if (referencesPolicy !== 'badge' && referencesPagesOf(entry).has(page)) {
                        referencesExcluded++;
                        this.refExcludedTotal++;
                        // Журнал FP: первая непустая строка страницы как
                        // «заголовок» для ручной проверки владельцем.
                        if (this.refFalsePositives.length < REFERENCE_FP_CAP) {
                            const headLine = combined.split('\n')
                                .map(l => l.trim()).find(l => l.length > 0);
                            if (headLine) {
                                this.refFalsePositives.push(
                                    `стр. ${page} (${path.split('/').pop()}): ${headLine.slice(0, 80)}`);
                            }
                        }
                        continue;
                    }

                    // Skip index/TOC pages
                    if (isLikelyIndexPage(combined)) {
                        DebugLogger.cache?.trace?.('searchInFiles: skipping index page', {
                            page,
                            path: path.split('/').pop(),
                        });
                        continue;
                    }

                    totalPagesMatched++;

                    // Compute hybrid score
                    const score = scorePage({
                        text: combined,
                        page,
                        concepts: scoringConcepts,
                        coverage,
                        entry: scoringEntry,
                    });

                    // [Ф2b / Р3-1] Концентрационный скор страницы (CD): тот
                    // же текст, что у BM25 (единая база плотностей);
                    // additional-антишум — по снапшоту dfCorpus. Скор — в
                    // параллельном поле cdScore (score/BM25 остаётся
                    // recall-каналом пер-файлового отбора ниже — Р7-1).
                    const cd = concentrationMode
                        ? concentrationPageScore(combined, scoringConcepts, dfcSnapshot, { bookSearch: opts.bookSearch })
                        : null;

                    // [Э5.5 / C-7 — 2026-09-20] ЕДИНАЯ сниппет-политика с
                    // линейным движком: extractBestSnippet — окно вокруг лучшего
                    // кластера концептов, источник — ru-текст (en при коротком
                    // ru), а НЕ первые 800 симв. страницы. Прежний slice(0,800)
                    // деградировал качество сниппета (аудит C-7) и нёс ложный
                    // комментарий «around best concept cluster» + ложное
                    // «bodyFetchPage will load full page, not from snippet» —
                    // на деле top.snippet попадает в hit.text (bodyFetchPage:
                    // finalText = snippet + [Полная страница…]). Golden-дельта
                    // (заявлена в CHANGES_E5 §дельта-лист): textPreview/textChars
                    // top-хитов body-запросов; скоринг/полки не затронуты.
                    const snippetSource = chapterMode ? combined
                        : (checkConceptsCoverage(pageData.ru, concepts).matchedConcepts >= checkConceptsCoverage(pageData.en, concepts).matchedConcepts && pageData.ru.trim()
                            ? pageData.ru : (pageData.en || pageData.ru));
                    let snippet = extractBestSnippet(snippetSource, concepts, 800);
                    if (chapterMode) {
                        // Keep separate local windows when a page proves hard
                        // concepts that do not fit in one snippet.
                        for (const i of opts.hardConceptIdx ?? []) {
                            if (!coverage.perConcept[i] || !concepts[i]
                                || checkConceptsCoverage(snippet, [concepts[i]]).perConcept[0]) continue;
                            let extra = extractBestSnippet(combined, [concepts[i]], 800);
                            // extractBestSnippet uses literal positions; recover
                            // inflected aliases with overlapping verified windows.
                            if (!checkConceptsCoverage(extra, [concepts[i]]).perConcept[0]) {
                                for (let start = 0; start < combined.length; start += 400) {
                                    const window = combined.slice(start, start + 1200);
                                    if (checkConceptsCoverage(window, [concepts[i]]).perConcept[0]) { extra = window; break; }
                                }
                            }
                            if (extra && !snippet.includes(extra)) snippet += `\n\n${extra}`;
                        }
                    }

                    // [Ф2b] Пер-файловый буфер: страницы файла копятся здесь,
                    // отбор (top-30 по BM25) — в конце итерации файла.
                    fileMatches.push({
                        transFilePath: path,
                        pdfPath: entry.pdfPath,
                        page,
                        snippet,
                        matchedConcepts: coverage.matchedConcepts,
                        perConcept: coverage.perConcept,
                        score,
                        // [Ф2b] CD-скор + база плотности (только при флаге).
                        cdScore: cd ? cd.cd : undefined,
                        lenKb: cd ? Math.round(cd.lenKb * 10) / 10 : undefined,
                    });
                }

                if (chapterMode) {
                    fileMatches = await awaitSearch(opts.execution, () => collectChapterMatches(fileMatches, opts.hardConceptIdx!, opts.driverConceptIdx, opts.resolveChapter!, opts.execution, opts.bookSearch === true));
                }

                // [Ф2b / Р7-1] Пер-файловый отбор: топ-30 страниц файла по
                // BM25-score (recall-канал) — капанирует локальный максимум
                // I/O-эквивалентности (сегодняшний глобальный топ-30 мог
                // обнулить целые книги). Отобранные страницы уходят в общий
                // matches БЕЗ глобального среза — дедуп по L-главам и G
                // сделают своё сжатие в bodyBuildShelf.
                if (concentrationMode && !opts.bookSearch && fileMatches.length > PER_FILE_CANDIDATES) {
                    fileMatches.sort((a, b) => b.score - a.score);
                    fileMatches = fileMatches.slice(0, PER_FILE_CANDIDATES);
                }
                matches.push(...fileMatches);
                fileMatches = [];
            }

            // Sort by score desc
            matches.sort((a, b) => b.score - a.score);

            // Take top maxResults (легаси-глобальный срез; при concentration
            // Mode среза НЕТ — пер-файловый отбор уже выполнен выше, а
            // maxResults интерпретируется acquireBodyMatches как пер-файловый
            // потолок).
            const top = concentrationMode || opts.bookSearch ? matches : matches.slice(0, maxResults);

            DebugLogger.cache?.info?.('searchInFiles: complete', {
                // [HF15] filesScanned теперь = реально просканированные файлы
                // (в coverage-порядке), а не «все загруженные записи кеша».
                filesScanned: scanList.length,
                filesRanked: ranked.length,  // прошли Phase A (имеют попадания)
                filesNoHit,         // отброшены без file I/O
                filesDroppedByCap: ranked.length - scanList.length,
                totalPagesScanned,
                totalPagesMatched,
                // [HOTFIX-16 / В3] Наблюдаемость AND-фильтра: сколько страниц
                // прошли по total-matchedConcepts, но провалили matchedMain
                // (до фикса — именно они «замещали» отсутствующие главные).
                pagesDroppedByMainOnly,
                // [ВОЛНА 20 / ZERO-HIT CASCADE — R3 аудита] k/N алиасов
                // запроса в словарном termPages-индексе: k=0 при пустом
                // результате = слепая зона индекса (терм вне словаря),
                // k>0 при пустом = индексирован, но совпадений нет.
                aliasesInDictIndex: `${aliasesIndexed.size}/${aliasesSeen.size}`,
                // [S2-E / Р5-3] Наблюдаемость политики: сколько страниц
                // исключено в ЭТОМ поиске + действующая политика.
                referencesPolicy,
                referencesExcluded,
                matchesCount: matches.length,
                returnedCount: top.length,
                durationMs: Date.now() - t0,
                cacheGen: startGen,
                topScore: top[0]?.score?.toFixed(2),
                // [Ф2b] Диагностика концентрационного режима.
                concentrationMode,
                topCdScore: concentrationMode && top[0]?.cdScore !== undefined
                    ? top[0].cdScore.toFixed(3) : undefined,
            });

            return { matches: top, conceptHitMask: conceptHitGlobal, aliasDiagnostics, cacheGeneration: startGen };
        } finally {
            endGroup?.();
        }
    }

    /**
     * Subscribe to TranslationIndex invalidation callbacks.
     * - TranslationIndex.onInvalidate(cb) → cb(path) on file modify/delete.
     * - path === '*' → clear entire cache.
     * - path === specific → invalidate single file.
     *
     * Phase 9: implementation.
     *
     * IMPORTANT: TranslationIndex must be constructed BEFORE calling this.
     * If TranslationIndex not available → log warning, skip subscription
     * (cache won't auto-invalidate, but rebuild button works).
     *
     * @param translationIndex  TranslationIndex instance (from LibraryRetriever).
     */
    subscribeToInvalidation(translationIndex: any): void {
        if (!translationIndex) {
            DebugLogger.cache?.warn?.('subscribeToInvalidation: translationIndex not provided, skipping', {});
            return;
        }

        // Check if TranslationIndex has onInvalidate method (added in Phase 9)
        if (typeof translationIndex.onInvalidate !== 'function') {
            DebugLogger.cache?.warn?.('subscribeToInvalidation: TranslationIndex.onInvalidate not available (old version?), skipping', {});
            return;
        }

        // Subscribe to invalidation callbacks
        const unsubscribe = translationIndex.onInvalidate((path: string) => {
            if (path === '*') {
                getTranslationDocumentStore(this.app).clear();
                // Wildcard — clear entire cache
                DebugLogger.cache?.info?.('subscribeToInvalidation: wildcard invalidation, clearing cache', {});
                this.cacheGen++;
                // [PHASE 1-Б / Д1] Wildcard is a genuine global reset — prune all
                // per-file epochs too (global gen bump already aborts in-flight
                // rebuilds; this just prevents Map growth).
                this.fileEpoch.clear();
                if (this.cache) {
                    this.cache.files.clear();
                    // [KH-2 / P0-a] Агрегат строился по старым записям — сбросить,
                    // иначе после wildcard-очистки dfCorpus продолжал бы отдавать
                    // статистику удалённых записей до первого ленивого rebuild
                    // (он происходит только при следующем getDfCorpus).
                    this.dfCorpus = null;
                    this.corpusSnapshot = null;
                    this.corpusPages = 0;
                    this.markDirty();
                }
            } else {
                // Specific file — invalidate single entry
                this.invalidateFile(path);
            }
        });

        this.invalidationUnsubscribers.push(unsubscribe);

        DebugLogger.cache?.info?.('subscribeToInvalidation: subscribed to TranslationIndex', {
            unsubscribeCount: this.invalidationUnsubscribers.length,
        });
    }

    /**
     * Unsubscribe from all invalidation callbacks (called in onunload).
     * [v5] Also cancels pending background rebuild timer.
     */
    unsubscribeFromInvalidation(): void {
        for (const unsub of this.invalidationUnsubscribers) {
            try {
                unsub();
            } catch (e) {
                DebugLogger.cache?.warn?.('unsubscribeFromInvalidation: failed', {
                    error: e instanceof Error ? e.message : String(e),
                });
            }
        }
        this.invalidationUnsubscribers = [];
        // [PHASE 1-Б / Д1] Release fallback vault event refs (only non-empty when
        // plugin.registerEvent was unavailable in subscribeToVaultEvents) and
        // re-arm the idempotency guard so a future re-subscribe works.
        for (const ref of this.vaultEventRefs) {
            try {
                (this.app.vault as any).offref?.(ref);
            } catch { /* ignore */ }
        }
        this.vaultEventRefs = [];
        this._vaultEventsBound = false;
        // [v5] Cancel pending rebuild — on unload, no point processing queue.
        this.cancelPendingRebuild();
        DebugLogger.cache?.debug?.('unsubscribeFromInvalidation: all unsubscribed', {});
    }

    /**
     * [PHASE 1-Б / Д1] Subscribe DIRECTLY to vault events for *.translations.md
     * files.
     *
     * This is the method main.ts calls at startup (main.ts:612). It previously
     * DID NOT EXIST (phantom method): the TypeError was swallowed by main.ts'
     * try/catch, the success log never printed, and the entire [v5] background
     * rebuild queue (scheduleRebuild/processRebuildQueue) was unreachable —
     * stale termPages persisted after PDF reindex, and entries for deleted or
     * renamed .translations.md files were NEVER pruned (only lazily fixed
     * per-path via the mtime check in get()).
     *
     * Idempotent: guarded by _vaultEventsBound — double registration (hot
     * reload, repeated init) is a no-op.
     *
     * [PHASE 1-FIX / startup-rebuild regression] Registration is DEFERRED to
     * workspace.onLayoutReady: Obsidian replays 'create' for every existing
     * file during plugin load, and binding during onload caused a full-corpus
     * rebuild on every startup (files unchanged, settings build date stale).
     * Additionally, a 'create' for a path whose cache entry is already fresh
     * (mtime matches) is a no-op — replay-style storms cannot queue rebuilds.
     *
     * Event mapping (reuses existing invalidateFile / removeCacheEntry /
     * scheduleRebuild machinery — same patterns TranslationIndex used):
     *   - 'create' / 'modify'  → invalidateFile(path): remove entry + bump
     *     per-file epoch + schedule debounced background rebuild.
     *   - 'delete'            → removeCacheEntry(path): drop the entry entirely
     *     and schedule a save (markDirty). No rebuild — the file is gone;
     *     undo-delete fires 'create', which rebuilds.
     *   - 'rename'(file, oldPath) → removeCacheEntry(oldPath) + invalidateFile(
     *     file.path): old entry pruned, new path invalidated + rebuilt.
     *
     * Registration prefers plugin.registerEvent (Obsidian auto-cleanup on
     * unload); falls back to storing refs for unsubscribeFromInvalidation().
     */
    subscribeToVaultEvents(): void {
        if (this._vaultEventsBound) {
            DebugLogger.cache?.debug?.('subscribeToVaultEvents: already bound, skipping (idempotent)', {});
            return;
        }
        // Mark as requested immediately so a second call before layout-ready
        // is a no-op (armListeners runs exactly once either way).
        this._vaultEventsBound = true;

        const isTransFile = (f: TFile | null | undefined): boolean =>
            !!f && f instanceof TFile && f.path.endsWith('.translations.md');

        const register = (ref: any): void => {
            if (typeof this.plugin?.registerEvent === 'function') {
                this.plugin.registerEvent(ref); // auto-cleanup on plugin unload
            } else {
                this.vaultEventRefs.push(ref); // manual cleanup fallback
            }
        };

        // create/modify → invalidate + schedule background rebuild of that path
        const onUpsert = (file: TFile, event: string): void => {
            if (!this._vaultEventsArmed) return; // [PHASE 1-FIX] pre-ready replay guard
            if (!isTransFile(file)) return;
            // [PHASE 1-FIX] 'create' for an already-cached FRESH entry is a
            // replay artifact (Obsidian fires 'create' for existing files on
            // plugin load / mobile index refresh) — not a real change. Skip.
            if (event === 'create' && this.cache?.files) {
                const cached = this.cache.files.get(file.path);
                if (cached && cached.mtime === file.stat.mtime) {
                    DebugLogger.cache?.debug?.('subscribeToVaultEvents: create replay skipped (entry fresh)', { path: file.path });
                    return;
                }
            }
            DebugLogger.cache?.debug?.(`subscribeToVaultEvents: ${event}`, { path: file.path });
            this.invalidateFile(file.path);
        };

        // delete → remove cache entry entirely + schedule save (no rebuild)
        const onDelete = (file: TFile): void => {
            if (!this._vaultEventsArmed) return; // [PHASE 1-FIX] pre-ready replay guard
            if (!isTransFile(file)) return;
            DebugLogger.cache?.debug?.('subscribeToVaultEvents: delete', { path: file.path });
            this.removeCacheEntry(file.path, 'vault delete');
        };

        // rename → remove entry for oldPath, invalidate + rebuild the new path
        const onRename = (file: TFile, oldPath: string): void => {
            if (!this._vaultEventsArmed) return; // [PHASE 1-FIX] pre-ready replay guard
            if (!(file instanceof TFile)) return; // folders can be renamed too
            if (typeof oldPath === 'string' && oldPath.endsWith('.translations.md') && oldPath !== file.path) {
                DebugLogger.cache?.debug?.('subscribeToVaultEvents: rename (old path pruned)', {
                    oldPath,
                    newPath: file.path,
                });
                this.removeCacheEntry(oldPath, 'vault rename (old path)');
            }
            if (isTransFile(file) && file.path !== oldPath) {
                DebugLogger.cache?.debug?.('subscribeToVaultEvents: rename (new path invalidated)', {
                    oldPath,
                    newPath: file.path,
                });
                this.invalidateFile(file.path);
            }
        };

        const armListeners = (): void => {
            try {
                register(this.app.vault.on('create', (file: TFile) => onUpsert(file, 'create')));
                register(this.app.vault.on('modify', (file: TFile) => onUpsert(file, 'modify')));
                register(this.app.vault.on('delete', onDelete));
                register(this.app.vault.on('rename', onRename));
                this._vaultEventsArmed = true;
                DebugLogger.cache?.info?.('subscribeToVaultEvents: vault listeners ARMED after layout-ready (create-replay guard active)', {});
            } catch (e) {
                // Failed to arm — unbind so a later retry is possible.
                this._vaultEventsBound = false;
                DebugLogger.cache?.error?.('subscribeToVaultEvents: failed to register vault listeners', {
                    error: e instanceof Error ? e.message : String(e),
                });
            }
        };

        // [PHASE 1-FIX / startup-rebuild regression] DEFER registration until
        // the workspace layout is ready. Obsidian replays 'create' for every
        // existing file during plugin load; registering synchronously in
        // onload turned that replay into a full-corpus rebuild queue. By
        // layout-ready the replay has already fired — our listeners start
        // clean. onLayoutReady executes immediately if layout is already up.
        try {
            this.app.workspace.onLayoutReady(() => armListeners());
        } catch (e) {
            // onLayoutReady itself unavailable (very old API?) — arm now.
            armListeners();
        }
    }

    /**
     * [PHASE 1-В / Д1-followup] Real unload() — main.ts:775 has been calling
     * this method since v2, but it never existed (the call was swallowed by
     * try/catch, same class of phantom-method bug as subscribeToVaultEvents).
     *
     * Teardown sequence:
     *   1. Unsubscribe vault listeners (fallback refs; plugin.registerEvent
     *      refs are auto-released by Obsidian on plugin unload).
     *   2. Cancel the pending rebuild-queue timer and drop queued paths —
     *      rebuilding after the plugin is unloaded would resurrect I/O on a
     *      dead instance.
     *   3. Cancel the debounced save timer, then flush a final save() if
     *      dirty (awaited — caller in onUnload already awaits).
     */
    async unload(): Promise<void> {
        try {
            this.unsubscribeFromInvalidation();
        } catch (e) {
            DebugLogger.cache?.warn?.('unload: unsubscribe failed', {
                error: e instanceof Error ? e.message : String(e),
            });
        }
        if (this.rebuildTimer !== null) {
            window.clearTimeout(this.rebuildTimer);
            this.rebuildTimer = null;
        }
        if (this.rebuildQueue.size > 0) {
            DebugLogger.cache?.info?.('unload: dropping pending rebuild queue', {
                dropped: this.rebuildQueue.size,
            });
            this.rebuildQueue.clear();
        }
        if (this.saveTimer !== null) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.dirty) {
            await this.save();
        }
        this._vaultEventsBound = false;
        this._vaultEventsArmed = false; // [PHASE 1-FIX] full lifecycle reset
    }

    /**
     * Preload cache if stale (called from workspace.onLayoutReady).
     * - Loads cache from disk (if not already loaded).
     * - If cache empty → log (user must rebuild manually).
     * - If cache exists but some files are stale or missing → silently rebuild
     *   ONLY those files in background (non-blocking, setTimeout yields).
     * - If dictionary version changed → rebuild termPages.
     * - Does NOT do full rebuildAll (that's manual only).
     *
     * This ensures cache is always usable after restart, even if new translation
     * files were added or some files were modified since last build.
     */
    async preloadIfStale(): Promise<void> {
        try {
            if (!this.cache) await this.load();

            const status = this.getStatus();
            if (!status.ready || status.filesCount === 0) {
                DebugLogger.cache?.info?.('preloadIfStale: cache empty (use Rebuild command to populate)', {
                    filesCount: status.filesCount,
                });
                return;
            }

            // Get all translation files
            const transPaths = await this.getAllTransPaths();

            // Find stale files (mtime mismatch) and missing files (not in cache)
            const staleFiles: string[] = [];
            let missingCount = 0;
            for (const path of transPaths) {
                const file = this.app.vault.getAbstractFileByPath(path);
                if (!(file instanceof TFile)) continue;
                const cached = this.cache!.files.get(path);
                if (!cached) {
                    missingCount++;
                    staleFiles.push(path);
                } else if (cached.mtime !== file.stat.mtime) {
                    staleFiles.push(path);
                }
            }

            // Check dictionary version
            const currentDictVersion = await this.getDictionaryVersion();
            const dictChanged = this.cache!.dictionaryVersion !== currentDictVersion;
            // [v8 FIX] Guard от false positives: getDictionaryVersion может вернуть 'unknown'
            // если medical-translations.json временно недоступен (I/O error, файл перемещается).
            // В этом случае dictChanged = true, но файл НЕ изменился — просто не удалось прочитать.
            // Запускаем rebuildTermPages ТОЛЬКО при реальном изменении:
            //   - currentDictVersion !== 'unknown' (файл успешно прочитан)
            //   - dictChanged = true (версия отличается от cached)
            // Это покрывает:
            //   - '' → 'hash' (first build) ✓
            //   - 'unknown' → 'hash' (file appeared) ✓
            //   - 'hash1' → 'hash2' (real change) ✓
            //   - 'hash' → 'unknown' (file disappeared) ✗ — НЕ запускаем (might be temporary)
            //   - 'hash' → 'hash' (no change) ✗ — НЕ запускаем
            const isRealDictChange = dictChanged && currentDictVersion !== 'unknown';

            if (staleFiles.length > 0) {
                DebugLogger.cache?.info?.('preloadIfStale: silently rebuilding stale/missing files', {
                    totalFiles: transPaths.length,
                    cachedFiles: status.filesCount,
                    staleFiles: staleFiles.length,
                    missingFiles: missingCount,
                    dictChanged,
                    isRealDictChange,
                });

                // Silently rebuild ONLY stale/missing files (not full rebuild)
                // Use setTimeout yields to avoid blocking UI
                void (async () => {
                    try {
                        await this.ensureDictionarySet();
                        // [v8 FIX] Запускаем rebuildTermPages при РЕАЛЬНОМ изменении
                        // medical-translations.json (не при 'unknown' — это I/O error).
                        if (isRealDictChange) {
                            DebugLogger.cache?.info?.('preloadIfStale: dictionary changed, rebuilding termPages', {
                                oldVersion: this.cache!.dictionaryVersion,
                                newVersion: currentDictVersion,
                            });
                            await this.rebuildTermPages();
                            this.cache!.dictionaryVersion = currentDictVersion;
                        }
                        for (const path of staleFiles) {
                            await new Promise(r => setTimeout(r, 0));
                            try {
                                await this.rebuildFile(path);
                            } catch (e) {
                                DebugLogger.cache?.warn?.('preloadIfStale: failed to rebuild file', {
                                    path: path.split('/').pop(),
                                    error: e instanceof Error ? e.message : String(e),
                                });
                            }
                        }
                        this.cache!.lastBuilt = Date.now();
                        await this.save();
                        DebugLogger.cache?.info?.('preloadIfStale: background rebuild complete', {
                            rebuiltFiles: staleFiles.length,
                            totalFiles: this.cache!.files.size,
                        });
                    } catch (e) {
                        DebugLogger.cache?.warn?.('preloadIfStale: background rebuild failed', {
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                })();
            } else if (isRealDictChange) {
                // [v8 FIX] Запускаем rebuildTermPages при реальном изменении dictionary.
                // 'unknown' currentDictVersion НЕ триггерит — это I/O error, не реальное изменение.
                DebugLogger.cache?.info?.('preloadIfStale: dictionary changed, rebuilding termPages', {
                    cachedDictVersion: this.cache!.dictionaryVersion,
                    currentDictVersion,
                });
                void (async () => {
                    try {
                        await this.ensureDictionarySet();
                        await this.rebuildTermPages();
                        this.cache!.dictionaryVersion = currentDictVersion;
                        await this.save();
                        DebugLogger.cache?.info?.('preloadIfStale: termPages rebuild complete', {
                            newDictVersion: currentDictVersion,
                        });
                    } catch (e) {
                        DebugLogger.cache?.warn?.('preloadIfStale: termPages rebuild failed', {
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                })();
            } else if (dictChanged && currentDictVersion === 'unknown') {
                // [v8] Dictionary file temporarily unavailable — DON'T rebuild, DON'T update version.
                // При следующем старте (когда файл снова доступен) — сработает нормально.
                DebugLogger.cache?.warn?.('preloadIfStale: dictionary version is "unknown" (file unavailable), skipping termPages rebuild', {
                    cachedDictVersion: this.cache!.dictionaryVersion,
                });
            } else {
                DebugLogger.cache?.info?.('preloadIfStale: cache fresh', {
                    filesCount: status.filesCount,
                    totalTransFiles: transPaths.length,
                });
            }
        } catch (e) {
            DebugLogger.cache?.warn?.('preloadIfStale: failed', {
                error: e instanceof Error ? e.message : String(e),
            });
        }
    }

    /**
     * Invalidate single file (called by TranslationIndex callback).
     * - Removes entry from cache.
     * - Bumps cacheGen.
     * - markDirty.
     * - [v5] Schedule background lazy rebuild — entry будет перестроен
     *   автоматически через REBUILD_DEBOUNCE_MS.
     */
    invalidateFile(transPath: string): void {
        getTranslationDocumentStore(this.app).invalidate(transPath);
        if (!this.cache) return;
        // [KH-2 / P0-a] Вычесть вклад записи из dfCorpus ДО удаления — иначе
        // отложенный rebuildFileInner не найдёт prev (files уже без записи) и
        // −1-дельта никогда не применится: каждый modify-цикл удваивал df
        // файла (E7: r 0,13 → 0,26 за один цикл, дрейф порогов 0,25/0,6).
        // Паттерн уже использовался в removeCacheEntry — здесь тот же.
        const invalidated = this.cache.files.get(transPath);
        if (invalidated && this.dfCorpus) this.applyDfDelta(invalidated, -1);
        const existed = this.cache.files.delete(transPath);
        // [FIX-P2-7 / PHASE 1-Б / Д1] Always bump THIS FILE's epoch — even if the
        // entry didn't exist. This lets an in-flight rebuildFileInner for this
        // exact path detect the invalidation and abort, preventing a stale entry
        // write when the file was modified during the rebuild.
        //
        // Д1 (was [FIX-P2-7]): the bump used to hit the GLOBAL cacheGen, so during
        // bulk reindex invalidating file B aborted the in-flight rebuild of file A
        // (rebuildFileInner aborted on ANY gen mismatch) → searchInFiles got null
        // entries and silently skipped those files. Now only this file's epoch
        // changes; the global gen is reserved for clear() / wildcard resets.
        this.bumpFileEpoch(transPath);
        if (existed) {
            this.markDirty();
            DebugLogger.cache?.debug?.('invalidateFile: entry removed', { transPath });
        } else {
            DebugLogger.cache?.debug?.('invalidateFile: entry did not exist, epoch bumped anyway', { transPath });
        }
        // [v5] Schedule background rebuild regardless of whether entry existed.
        // Для modify — entry был, нужно перестроить.
        // Для create — entry не было (existed=false), но файл теперь существует — rebuild.
        // Для delete — файла нет, rebuildFileInner вернёт null (файл не найден).
        //   Но schedule всё равно — если файл восстановлен (undo delete), rebuild сработает.
        this.scheduleRebuild(transPath);
    }

    /**
     * [PHASE 1-Б / Д1] Current invalidation epoch for a path (0 if never
     * invalidated / pruned). In-memory only — see fileEpoch field docs.
     */
    private getFileEpoch(transPath: string): number {
        return this.fileEpoch.get(transPath) ?? 0;
    }

    /**
     * [PHASE 1-Б / Д1] Bump the per-file invalidation epoch. Any in-flight
     * rebuildFileInner for this path that captured an older epoch aborts
     * before writing; rebuilds for OTHER paths are unaffected.
     */
    private bumpFileEpoch(transPath: string): number {
        const next = (this.fileEpoch.get(transPath) ?? 0) + 1;
        this.fileEpoch.set(transPath, next);
        return next;
    }

    /**
     * [PHASE 1-Б / Д1] Remove a cache entry ENTIRELY (delete / rename-old-path
     * / lazy get() cleanup) + prune its per-file epoch state to avoid Map
     * growth (leak prevention). Schedules a debounced save via markDirty()
     * when an entry was actually removed. Does NOT schedule a rebuild —
     * callers decide (delete: no rebuild; rename: invalidateFile on new path).
     *
     * Safety note: pruning the epoch means getFileEpoch() falls back to 0, so
     * rebuildFileInner additionally re-verifies the TFile still exists before
     * writing — an in-flight rebuild can never resurrect a pruned entry.
     */
    private removeCacheEntry(transPath: string, reason: string): boolean {
        getTranslationDocumentStore(this.app).invalidate(transPath);
        if (!this.cache) return false;
        // [Ф2a / Р2-1] Вычесть вклад удаляемой записи из dfCorpus ДО delete
        // (после — entry уже недоступен).
        const removed = this.cache.files.get(transPath);
        if (removed && this.dfCorpus) this.applyDfDelta(removed, -1);
        const existed = this.cache.files.delete(transPath);
        this.fileEpoch.delete(transPath);
        if (existed) {
            this.markDirty();
        }
        DebugLogger.cache?.debug?.(`removeCacheEntry (${reason})`, { transPath, existed });
        return existed;
    }

    /**
     * [v5] Schedule background lazy rebuild for a file.
     *
     * Добавляет path в rebuildQueue и запускает debounced timer.
     * Timer срабатывает через REBUILD_DEBOUNCE_MS и вызывает processRebuildQueue.
     *
     * Lazy — rebuild запускается только если плагин активен (chat view открыт
     * или библиотечный поиск используется). Если плагин неактивен — paths
     * остаются в очереди, rebuild запустится при следующей активности.
     *
     * @param transPath  Path to .translations.md file.
     */
    scheduleRebuild(transPath: string): void {
        if (!transPath || !transPath.endsWith('.translations.md')) return;

        this.rebuildQueue.add(transPath);

        // Reset timer (debounce) — coalesce multiple invalidations into one rebuild batch
        if (this.rebuildTimer !== null) {
            window.clearTimeout(this.rebuildTimer);
        }
        this.rebuildTimer = window.setTimeout(() => {
            this.rebuildTimer = null;
            void this.processRebuildQueue();
        }, REBUILD_DEBOUNCE_MS);

        DebugLogger.cache?.trace?.('scheduleRebuild: queued', {
            transPath,
            queueSize: this.rebuildQueue.size,
            debounceMs: REBUILD_DEBOUNCE_MS,
        });
    }

    /**
     * [v5] Process rebuild queue — rebuild all queued files in background.
     *
     * Algorithm:
     *   1. Snapshot queue → array, clear queue.
     *   2. Process in batches of REBUILD_BATCH_SIZE.
     *   3. Between batches — yield to UI (REBUILD_BATCH_DELAY_MS).
     *   4. For each path — call rebuildFile (Promise-dedup via inflightRebuilds).
     *   5. Skip paths already in-flight.
     *   6. If rebuild fails — log error, continue (path NOT re-queued).
     *
     * Sequential (not parallel) — prevents I/O contention and CPU spikes.
     */
    private async processRebuildQueue(): Promise<void> {
        // Guard: if rebuild already in-flight, skip (next timer will pick up new paths)
        if (this.rebuildInFlight) {
            DebugLogger.cache?.trace?.('processRebuildQueue: already running, skipping', {
                queueSize: this.rebuildQueue.size,
            });
            return;
        }

        // Snapshot queue and clear it (new paths can be added during processing)
        const paths = Array.from(this.rebuildQueue);
        this.rebuildQueue.clear();

        if (paths.length === 0) return;

        this.rebuildInFlight = true;
        const startTime = Date.now();
        let successCount = 0;
        let failCount = 0;
        let skipCount = 0;

        DebugLogger.cache?.info?.('processRebuildQueue: starting', {
            queueSize: paths.length,
        });

        try {
            // Process in batches
            for (let i = 0; i < paths.length; i += REBUILD_BATCH_SIZE) {
                const batch = paths.slice(i, i + REBUILD_BATCH_SIZE);

                for (const path of batch) {
                    // Skip if already in-flight (e.g., user triggered manual rebuild)
                    if (this.inflightRebuilds.has(path)) {
                        skipCount++;
                        DebugLogger.cache?.trace?.('processRebuildQueue: skip in-flight', { path });
                        continue;
                    }

                    try {
                        const entry = await this.rebuildFile(path);
                        if (entry) {
                            successCount++;
                        } else {
                            // rebuildFile returns null if file not found (deleted)
                            // — this is expected for delete events, not an error.
                            skipCount++;
                        }
                    } catch (e) {
                        failCount++;
                        DebugLogger.cache?.warn?.('processRebuildQueue: rebuild failed', {
                            path,
                            error: e instanceof Error ? e.message : String(e),
                        });
                    }
                }

                // Yield to UI between batches (except after last batch)
                if (i + REBUILD_BATCH_SIZE < paths.length) {
                    await new Promise(resolve => setTimeout(resolve, REBUILD_BATCH_DELAY_MS));
                }
            }

            // Save cache after batch processing (if any entries were rebuilt)
            if (successCount > 0) {
                this.markDirty();
            }

            DebugLogger.cache?.info?.('processRebuildQueue: complete', {
                total: paths.length,
                success: successCount,
                failed: failCount,
                skipped: skipCount,
                durationMs: Date.now() - startTime,
            });
        } finally {
            this.rebuildInFlight = false;

            // If new paths were added during processing — schedule another run
            if (this.rebuildQueue.size > 0) {
                DebugLogger.cache?.trace?.('processRebuildQueue: new paths added during processing, scheduling next run', {
                    newQueueSize: this.rebuildQueue.size,
                });
                if (this.rebuildTimer !== null) {
                    window.clearTimeout(this.rebuildTimer);
                }
                this.rebuildTimer = window.setTimeout(() => {
                    this.rebuildTimer = null;
                    void this.processRebuildQueue();
                }, REBUILD_DEBOUNCE_MS);
            }
        }
    }

    /**
     * [v5] Cancel any pending rebuild timer (called on unload or clear).
     */
    private cancelPendingRebuild(): void {
        if (this.rebuildTimer !== null) {
            window.clearTimeout(this.rebuildTimer);
            this.rebuildTimer = null;
        }
        // Note: in-flight rebuild is NOT cancelled — let it complete.
        // rebuildFile is atomic (reads file, builds index, writes to cache).
        // Cancelling mid-flight could leave cache in inconsistent state.
        this.rebuildQueue.clear();
        DebugLogger.cache?.debug?.('cancelPendingRebuild: cleared queue and timer', {});
    }

    // ── Private helpers (stubs — implemented in subsequent phases) ──

    /**
     * Get cache file path.
     */
    private getCachePath(): string {
        return `${this.plugin.manifest.dir}/${CACHE_FILENAME}`;
    }

    /**
     * [v4 FIX] Cleanup дубликатов файлов кэша.
     *
     * Race condition в предыдущих версиях (save() без Promise-dedup) создавал
     * дубликаты файлов при параллельных save() вызовах:
     *   - `.body-search-cache (1).json`, `.body-search-cache (2).json`, и т.д.
     *   - `.body-search-cache.json.bak (1)`, и т.д.
     *   - `.body-search-cache.json.tmp (1)`, и т.д.
     *
     * Obsidian adapter.rename на существующий target создаёт `(N)` вариант
     * вместо перезаписи. Этот метод находит и удаляет все такие дубликаты.
     *
     * Вызывается из load() при старте плагина.
     */
    private async cleanupDuplicateCacheFiles(): Promise<void> {
        try {
            const pluginDir = this.plugin.manifest.dir;
            if (!pluginDir) return;

            // List all files in plugin directory
            const files = await this.app.vault.adapter.list(pluginDir);
            if (!files || !Array.isArray(files.files)) return;

            // Patterns to match duplicates:
            //   .body-search-cache (N).json
            //   .body-search-cache.json.bak (N)
            //   .body-search-cache.json.tmp (N)
            const dupPatterns = [
                /\.body-search-cache(?:\.json)? \(\d+\)\.json$/,        // .body-search-cache (1).json
                /\.body-search-cache\.json\.bak(?: \(\d+\))?$/,          // .body-search-cache.json.bak (1)
                /\.body-search-cache\.json\.tmp(?: \(\d+\))?$/,          // .body-search-cache.json.tmp (1)
            ];

            let cleaned = 0;
            for (const filePath of files.files) {
                const basename = filePath.split('/').pop() ?? filePath;
                // Skip the canonical files (no (N) suffix)
                if (basename === CACHE_FILENAME) continue;
                if (basename === CACHE_BAK_FILENAME) continue;
                if (basename === CACHE_TMP_FILENAME) continue;

                // Check if matches any duplicate pattern
                const isDuplicate = dupPatterns.some(p => p.test(basename));
                if (!isDuplicate) continue;

                try {
                    await this.app.vault.adapter.remove(filePath);
                    cleaned++;
                    DebugLogger.cache?.info?.('cleanupDuplicateCacheFiles: removed', { file: basename });
                } catch (e) {
                    DebugLogger.cache?.warn?.('cleanupDuplicateCacheFiles: failed to remove', {
                        file: basename,
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }

            if (cleaned > 0) {
                DebugLogger.cache?.info?.('cleanupDuplicateCacheFiles: cleanup complete', {
                    removedCount: cleaned,
                });
            }
        } catch (e) {
            DebugLogger.cache?.warn?.('cleanupDuplicateCacheFiles: failed', {
                error: e instanceof Error ? e.message : String(e),
            });
        }
    }

    /**
     * Get backup cache file path.
     */
    private getCacheBakPath(): string {
        return `${this.plugin.manifest.dir}/${CACHE_BAK_FILENAME}`;
    }

    /**
     * Get temp cache file path (during atomic save).
     */
    private getCacheTmpPath(): string {
        return `${this.plugin.manifest.dir}/${CACHE_TMP_FILENAME}`;
    }

    /**
     * Create empty cache data structure.
     */
    private createEmptyCache(): CacheData {
        // [Ф2a / Р2-1] Пустой кеш — dfCorpus тоже пуст (ленивая перестройка
        // при первом getDfCorpus после загрузки реальных данных).
        this.dfCorpus = null;
        this.corpusSnapshot = null;
        this.corpusPages = 0;
        return {
            version: BODY_SEARCH_CACHE_VERSION,
            dictionaryVersion: '',
            lastBuilt: 0,
            files: new Map(),
        };
    }

    /**
     * Mark cache as dirty — schedule debounced save.
     *
     * [C-3 FIX] Упрощено: savePromise теперь устанавливается ВНУТРИ save()
     * (не в markDirty). markDirty просто ждёт in-flight save, затем вызывает
     * save() — dedup логика полностью в save().
     *
     * [v4 FIX] (сохранено): если save уже in-flight, ждём его завершения перед
     * запуском нового. Гарантируется max 1 одновременный save().
     */
    private markDirty(): void {
        this.dirty = true;
        if (this.saveTimer !== null) return; // already scheduled
        this.saveTimer = window.setTimeout(async () => {
            this.saveTimer = null;
            if (!this.dirty) return;
            // [C-3 FIX] Если save уже in-flight — ждём его завершения, потом
            // запускаем новый save (если dirty всё ещё true).
            // save() сам установит savePromise (не markDirty).
            if (this.savePromise) {
                try { await this.savePromise; } catch { /* ignore */ }
                // После завершения in-flight save, re-check dirty
                if (!this.dirty) return;
            }
            // [FIX C3.1 / OVERHAUL] dirty сбрасывается ДО await this.save().
            // Прежний порядок (save → dirty=false безусловно) оставлял окно
            // потери: мутация между снапшотом doSave и `dirty=false` поднимала
            // флаг и планировала таймер2, но безусловный `dirty=false` ПОСЛЕ
            // await его затирал — timer2 гасился гардом `!dirty`, мутация
            // оставалась только в памяти до следующей непредсказуемой записи
            // (после рестарта — стейл на диске). Теперь: мутации ПОСЛЕ сброса
            // снова поднимут флаг — их таймер честно сохранит; мутации ДО
            // снапшота попадают в сохраняемый снимок. Аварийное восстановление
            // флага в catch + перезапуск таймера (он уже израсходован).
            this.dirty = false;
            try {
                await this.save();
            } catch (e) {
                this.dirty = true; // снимок не долетел — восстановить потребность
                DebugLogger.cache?.warn?.('markDirty: debounced save failed', {
                    error: e instanceof Error ? e.message : String(e),
                });
                this.markDirty(); // перезапланировать сохранение
            }
        }, SAVE_DEBOUNCE_MS);
    }

    /**
     * Ensure dictionarySet is loaded (lazy).
     * - Gets aliasState from plugin.libraryRetriever.
     * - If aliasCache not yet loaded → explicitly call loadTranslationsFile
     *   (aliasCache is populated lazily on first gather() call; BodySearchCache
     *    may initialize BEFORE any gather() → aliasCache empty → termPagesCount=0).
     * - Builds Set<string> of all canonical + aliases (lowercase).
     *
     * Phase 5: implementation (fixed — explicit loadTranslationsFile call).
     */
    /**
     * [N13 FIX / ВОЛНА 6] Публичный сброс словарного множества: следующий
     * ensureDictionarySet перестроит его по актуальному aliasCache (вызов —
     * Retriever.invalidateAliasCache; автоприём синонимов куратором и ручные
     * правки medical-translations.json становятся видны body-индексу БЕЗ
     * перезапуска). Инвалидация termPages не требуется: множество только
     * фильтрует новые термы при построении индекса — фильтруемые старые
     * записи безвредны (per-term лукап по-прежнему точен).
     */
    public resetDictionarySet(): void {
        this.dictionarySet = null;
        this.dictionaryVersion = null;
        this.dictionaryMtime = null;
        // [Ф2a / v6] Основы словаря — тот же жизненный цикл (см. поле).
        this.stemDictSet = null;
    }

    // [FIX P3-28 / OVERHAUL] In-flight промис перестройки словаря (дедуп
    // thundering herd): холодный старт — Promise.all из ~233 get() → 233
    // параллельных rebuild, каждый зовёт ensureDictionarySet → 233
    // конкурентных loadTranslationsFile/перестроек Set на первом запросе.
    private dictionarySetPromise: Promise<void> | null = null;

    private async ensureDictionarySet(): Promise<void> {
        // [N13 FIX / ВОЛНА 6] mtime-poll: дешёвый stat на каждый вызов
        // (вотчер не работает — файл в .obsidian/plugins). Расхождение mtime
        // → сброс множества и полная перестройка ниже (покрывает РУЧНЫЕ
        // правки словаря, которые vault-события не видят вовсе).
        const dictPathN13 = `${this.plugin?.manifest?.dir ?? ''}/medical-translations.json`;
        let currentMtime: number | null = null;
        try {
            const st = await this.app.vault.adapter.stat(dictPathN13);
            currentMtime = st?.mtime ?? null;
        } catch { /* файл отсутствует/адаптер недоступен — как сегодня */ }
        if (this.dictionarySet && this.dictionaryVersion
            && this.dictionaryMtime !== null && currentMtime !== null
            && currentMtime !== this.dictionaryMtime) {
            DebugLogger.cache?.info?.('ensureDictionarySet: dictionary mtime changed → rebuild set', {
                was: this.dictionaryMtime,
                now: currentMtime,
            });
            this.dictionarySet = null;
            this.dictionaryVersion = null;
        }
        if (this.dictionarySet && this.dictionaryVersion) return;
        // [FIX P3-28 / OVERHAUL] Перестройка — под in-flight-дедупом: параллельные
        // вызовы (233 rebuild-а холодного старта) ждут ОДНО построение.
        if (this.dictionarySetPromise) return this.dictionarySetPromise;
        // [Ф0 / Critical-fix] currentMtime передаётся параметром: переменная
        // объявлена в объемлющем ensureDictionarySet и в скоупе Inner недоступна
        // (TS2304 на type-check / ReferenceError на esbuild-transpile — первый
        // rebuild сессии reject'ился ПОСЛЕ установки dictionarySet/Version,
        // dictionaryMtime оставался null навсегда и N13 mtime-poll был мёртв).
        this.dictionarySetPromise = this.ensureDictionarySetInner(currentMtime).finally(() => {
            this.dictionarySetPromise = null;
        });
        return this.dictionarySetPromise;
    }

    private async ensureDictionarySetInner(currentMtime: number | null): Promise<void> {
        const libraryRetriever = this.plugin?.libraryRetriever;
        if (!libraryRetriever) {
            throw new Error('libraryRetriever not available');
        }

        const aliasState = libraryRetriever.getAliasState?.();
        if (!aliasState?.aliasCache) {
            throw new Error('AliasState not available — libraryRetriever not initialized');
        }

        // [FIX] aliasCache is populated lazily by loadTranslationsFile(), which
        // is normally called inside gather(). If BodySearchCache initializes
        // BEFORE any gather() (e.g., during preloadIfStale at startup),
        // aliasCache is empty → termPagesCount=0 for all files.
        // Solution: explicitly trigger loadTranslationsFile if aliasCache is empty.
        //
        // NOTE: We check aliasCache.size === 0 (NOT aliasCacheLoaded flag)
        // because loadTranslationsFile uses an async IIFE that populates
        // aliasCache BEFORE setting aliasCacheLoaded=true. During concurrent
        // access, aliasCache may have data while flag is still false.
        // What matters is: does aliasCache have entries?
        if (aliasState.aliasCache.size === 0) {
            DebugLogger.cache?.info?.('ensureDictionarySet: aliasCache empty, triggering loadTranslationsFile', {
                aliasCacheLoaded: aliasState.aliasCacheLoaded,
                aliasCacheSize: aliasState.aliasCache.size,
            });
            // loadTranslationsFile is private on LibraryRetriever, but we can
            // access it via (lr as any) to access private method.
            try {
                await (libraryRetriever as any).loadTranslationsFile();
            } catch (e) {
                DebugLogger.cache?.warn?.('ensureDictionarySet: loadTranslationsFile failed', {
                    error: e instanceof Error ? e.message : String(e),
                });
            }
        }

        // Re-check after load — if aliasCache still empty, dictionary is unusable
        if (aliasState.aliasCache.size === 0) {
            DebugLogger.cache?.error?.('ensureDictionarySet: aliasCache still empty after loadTranslationsFile', {
                aliasCacheLoaded: aliasState.aliasCacheLoaded,
                aliasCacheSize: aliasState.aliasCache.size,
            });
            throw new Error('aliasCache empty even after loadTranslationsFile — medical-translations.json may be missing or invalid');
        }

        this.dictionarySet = new Set<string>();
        for (const [term, aliases] of aliasState.aliasCache.entries()) {
            this.dictionarySet.add(term.toLowerCase());
            if (Array.isArray(aliases)) {
                for (const alias of aliases) {
                    if (typeof alias === 'string') {
                        this.dictionarySet.add(alias.toLowerCase());
                    }
                }
            }
        }

        // Also add aliasMetadata keys + RU-synonyms.
        // [WAVE-1 / FV0' — S2-ханк] RU-синонимы → в dictionarySet: termPages
        // начинает индексировать синонимные вхождения, L1 presence/DF видят
        // страницы, где концепт живёт только синонимом (раньше индексировались
        // только EN-алиасы из aliasCache — асимметрия S2).
        // [WAVE-1 / FV0'' — 3.5M-ханк] Многословные термы (ключи, синонимы,
        // EN-алиасы) индексируются ПОСЛОВНО: каждое слово ≥3 симв. попадает в
        // dictionarySet → phraseIntersectPages на лукапе (HF15/Г1-parity в
        // searchInFiles) получает постраничные списки всех слов фразы —
        // многословный main получает L1-верификацию (single-token индекс не
        // содержал фраз в принципе). Целые многословные строки остаются в сете
        // — безвредно (токены однословны) и аддитивно для точных лукапов.
        // Смоук: scripts/smoke_wave1_stem_fv.js (49/49), отчёт wave1-smoke-report.md.
        const addDictTerm = (raw: unknown): void => {
            if (typeof raw !== 'string') return;
            const t = raw.toLowerCase().trim();
            if (!t) return;
            this.dictionarySet.add(t);
            if (t.includes(' ')) {
                for (const word of t.split(/\s+/)) {
                    if (word.length >= 3) this.dictionarySet.add(word);
                }
            }
        };
        if (aliasState.aliasMetadata) {
            for (const [term, meta] of aliasState.aliasMetadata.entries()) {
                addDictTerm(term);
                if (meta && Array.isArray(meta.synonyms)) {
                    for (const syn of meta.synonyms) addDictTerm(syn);
                }
            }
        }
        for (const aliases of aliasState.aliasCache.values()) {
            if (Array.isArray(aliases)) {
                for (const alias of aliases) addDictTerm(alias);
            }
        }

        // [Ф2a / v6] Основы словарных термов — фильтр стем-ключей termPages.
        // Только однословные (см. поле); основа ≥4 синхронно cutRuInflection.
        // Включая без-срезные («кролик» — основа самого себя): иначе страницы
        // с формой при словарной ОСНОВЕ и словарной ФОРМЕ теряли бы друг друга
        // (словарь «ретикулоциты» + страница «ретикулоцит»: токен без среза,
        // должен индексироваться под свою основу-строку).
        this.stemDictSet = new Set<string>();
        for (const dt of this.dictionarySet) {
            if (dt.includes(' ')) continue;
            const stem = searchTermKey(dt);
            if (stem.length >= 4) this.stemDictSet.add(stem);
        }

        // Compute dictionary version (cyrb53 of medical-translations.json content)
        this.dictionaryVersion = await this.getDictionaryVersion();
        // [Ф0] mtime построения — из параметра (снапшот до rebuild'а; смена
        // словаря В процессе перестройки будет замечена следующим вызовом
        // ensureDictionarySet — расхождение mtime → повторный rebuild).
        this.dictionaryMtime = currentMtime; // [N13 FIX] запоминаем mtime построения

        DebugLogger.cache?.info?.('ensureDictionarySet: dictionary loaded', {
            termsCount: this.dictionarySet.size,
            dictionaryVersion: this.dictionaryVersion,
            aliasCacheSize: aliasState.aliasCache.size,
            aliasCacheLoaded: aliasState.aliasCacheLoaded,
        });
    }

    /**
     * Get dictionary version hash (cyrb53 of medical-translations.json).
     */
    private async getDictionaryVersion(): Promise<string> {
        try {
            const dictPath = `${this.plugin.manifest.dir}/medical-translations.json`;
            // [FIX] Use adapter.exists + adapter.read (file in .obsidian/plugins/)
            const exists = await this.app.vault.adapter.exists(dictPath);
            if (!exists) {
                DebugLogger.cache?.warn?.('getDictionaryVersion: medical-translations.json not found', {
                    path: dictPath,
                });
                return 'unknown';
            }
            const content = await this.app.vault.adapter.read(dictPath);
            // [WAVE-1 / FV0'+FV0''] Схема словаря изменилась (RU-синонимы +
            // пословная индексация фраз): суффикс гарантирует mismatch со
            // старыми персистентными кешами → rebuildAll/rebuildTermPages
            // перестраивают termPages по новым правилам (сравнение строк в
            // rebuildAll и onDictionaryChange-ветке; JSON не менялся).
            return cyrb53(content).toString(36) + '|dict-w1';
        } catch (e) {
            DebugLogger.cache?.warn?.('getDictionaryVersion: failed to read dictionary', {
                error: e instanceof Error ? e.message : String(e),
            });
            return 'unknown';
        }
    }

    /**
     * Get all translation file paths (from translation plugin's pdfToMdMap).
     * Same logic as TranslationIndex.getAllTransPaths (BodySearch.ts:296).
     */
    private async getAllTransPaths(): Promise<string[]> {
        const plugins = (this.app as any).plugins?.plugins;
        if (!plugins) return [];

        let translationPlugin: any = null;
        for (const id of Object.keys(plugins)) {
            const p = plugins[id];
            if (p?.pdfToMdMap && p?.storage?.parseMarkdownOverlay) {
                translationPlugin = p;
                break;
            }
        }

        if (!translationPlugin?.pdfToMdMap) {
            DebugLogger.cache?.warn?.('getAllTransPaths: translation plugin not loaded or pdfToMdMap missing', {});
            return [];
        }

        const paths = [...translationPlugin.pdfToMdMap.values()];
        DebugLogger.cache?.debug?.('getAllTransPaths: found paths', { count: paths.length });
        return paths;
    }

    /**
     * Build index for a single file.
     * - parsePagesSorted(content) → pages Map.
     * - extractPdfPath(content) → pdfPath.
     * - For each page: tokenize + dict lookup → termPages.
     *
     * Phase 5: implementation.
     *
     * termPages содержит ТОЛЬКО dictionary terms (не все tokens).
     * Это даёт ~50x экономию памяти vs full tokenization
     * (20KB per file vs 500KB-1MB).
     *
     * @param transPath  Path to .translations.md file.
     * @param content    File content (already read by caller).
     * @returns          FileCacheEntry or null if file empty/invalid.
     */
    private async buildFileIndex(
        transPath: string,
        content: string,
        pagesMap: Map<number, { ru: string; en: string }> = this.parsePagesSorted(content),
        execution?: SearchExecution,
    ): Promise<FileCacheEntry | null> {
        const file = this.app.vault.getAbstractFileByPath(transPath);
        if (!(file instanceof TFile)) {
            DebugLogger.cache?.warn?.('buildFileIndex: file not found', { transPath });
            return null;
        }

        // Parse pages with overlay sorting by r.t
        if (pagesMap.size === 0) {
            DebugLogger.cache?.warn?.('buildFileIndex: no pages parsed', { transPath });
            return null;
        }

        // Extract PDF path from frontmatter
        const pdfPath = this.extractPdfPath(content);
        if (!pdfPath) {
            DebugLogger.cache?.warn?.('buildFileIndex: pdfPath empty (broken frontmatter)', {
                transPath,
            });
            // Continue anyway — pages are still useful for body search,
            // but bodyFetchPage won't be able to resolve PDF file.
            // Cache stores empty pdfPath; gatherDeepFromBodyMatches handles it.
        }

        // Ensure dictionary is loaded
        await awaitSearch(execution, () => this.ensureDictionarySet());
        const dictionarySet = this.dictionarySet;
        const stemDictSet = this.stemDictSet;
        if (!dictionarySet) {
            throw new Error('Dictionary not available');
        }

        // Build termPages index — only dictionary terms
        const termPages = new Map<string, number[]>();
        // [W2 / v5] Eager chapter map — строки-«как будто заголовки» по страницам.
        const topicPages = new Map<string, string[]>();
        const topicKeywords = new Map<string, string[]>();
        // [Ф2a / v6] pillStems — пословные основы уникальных строк пилюль (Р1-2).
        const pillStems = new Map<string, string[]>();
        // [Ф2a / Р5-3] pageFlags.references — страницы-литературы.
        const referencesPages: number[] = [];

        // Sort pages by page number ascending for consistent output
        const sortedPages = [...pagesMap.entries()].sort((a, b) => a[0] - b[0]);
        const aliasCache: ReadonlyMap<string, string[]> | undefined = this.plugin?.libraryRetriever?.getAliasState?.()?.aliasCache;
        // The dictionary cache can be refreshed while a file build yields.
        const chapterAliases = execution && aliasCache ? new Map<string, string[]>() : undefined;
        if (chapterAliases && aliasCache) {
            for (const term of STRUCTURAL_TERMS) {
                const aliases = aliasCache.get(term);
                if (aliases !== undefined) chapterAliases.set(term, Array.isArray(aliases) ? [...aliases] : aliases);
            }
        }

        // [DIAGNOSTIC] Sample tokens from first page to verify parsing works
        let sampleTokens: string[] = [];
        if (sortedPages.length > 0) {
            const firstPage = sortedPages[0][1];
            const firstCombined = (firstPage.ru + ' ' + firstPage.en).toLowerCase();
            sampleTokens = tokenize(firstCombined, 3).slice(0, 10);
        }

        // [Ф2a / v6] Push без дубля: страницы идут по возрастанию — достаточно
        // сравнения с последним элементом списка ключа (O(1) на пуш).
        const pushUnique = (map: Map<string, number[]>, key: string, page: number): void => {
            const list = map.get(key);
            if (!list) { map.set(key, [page]); return; }
            if (list[list.length - 1] !== page) list.push(page);
        };

        // [Ф2a / Р1-2] Основы строки пилюли (стем один раз при индексации;
        // дедуп по строке — пилюля повторяется на каждой странице секции).
        const stemsForPill = (pillLine: string): string[] => {
            const key = pillLine.toLowerCase();
            const cached = pillStems.get(key);
            if (cached) return cached;
            const stems: string[] = [];
            for (const w of splitPhraseWords(pillLine)) {
                const s = stemRuLight(w);
                if (s.length >= 3 && !stems.includes(s)) stems.push(s);
            }
            pillStems.set(key, stems);
            return stems;
        };

        for (const [pageNum, pageData] of sortedPages) {
            if (execution?.needsYield()) await execution.yield();
            const combined = (pageData.ru + ' ' + pageData.en).toLowerCase();
            // Tokenize with minLen=3 ([FIX P3-5/NEW-2 / OVERHAUL] док-синхронизация:
            // код ниже вызывает tokenize(combined, 3) — комментарий враил «4»;
            // актуальный кросс-контракт: индекс 3, Intake-запрос 3 (после FIX
            // P2-5), длина ≥3 единая)
            const pageTokens = new Set(tokenize(combined, 3));

            for (const token of pageTokens) {
                // Only index dictionary terms (compact cache)
                if (dictionarySet.has(token)) {
                    pushUnique(termPages, token, pageNum);
                }
                // [Ф2a / v6] Стем-ключ: основа ≥4, если она — основа словарного
                // терма (stemDictSet). UNION со списком точного ключа: страницы
                // с «кроликов» попадают в ключ «кролик», закрывая слепую зону
                // 25-52% (аудит). Точный ключ при этом остаётся точным для
                // словарного токена (легаси-инвариант потребителей .get()).
                // Основы <4 («кож» от «кожи») — граница П1, ручной словарь.
                const stemKey = searchTermKey(token);
                if (stemKey.length >= 4 && stemDictSet?.has(stemKey)) {
                    pushUnique(termPages, stemKey, pageNum);
                }
            }

            // Canonical page projection for the eager and cursor chapter maps.
            // Source is the parsed RU overlay; page verification still uses
            // PdfTranslationHelper's rendered text and is intentionally separate.
            const chapterMapPage = extractChapterMapPage(pageData.ru ?? '', chapterAliases ?? aliasCache);
            if (chapterMapPage.topics.length > 0) {
                const topics = chapterMapPage.topics;
                topicPages.set(String(pageNum), topics);
                for (const pillLine of topics) stemsForPill(pillLine);
            }
            if (chapterMapPage.keywords.length > 0) {
                topicKeywords.set(String(pageNum), chapterMapPage.keywords);
            }

            // [Ф2a / Р5-3] Страницы-литературы (пометка, скор не меняется).
            if (isLikelyReferences(combined)) {
                referencesPages.push(pageNum);
            }
        }

        if (execution?.needsYield()) await execution.yield();
        const entry: FileCacheEntry = {
            transPath,
            pdfPath,
            contentHash: cyrb53(content),
            mtime: file.stat.mtime,
            pagesCount: sortedPages.length,  // count only, not text
            termPages,
            topicPages,  // [W2 / v5] eager chapter map
            topicKeywords,
            pillStems: pillStems.size > 0 ? pillStems : undefined,  // [Ф2a / v6]
            pageFlags: referencesPages.length > 0 ? { references: referencesPages } : undefined,
            lastUsed: Date.now(),
        };

        DebugLogger.cache?.debug?.('buildFileIndex: built', {
            transPath: transPath.split('/').pop(),
            pagesCount: entry.pagesCount,
            termPagesCount: entry.termPages.size,
            topicPagesCount: entry.topicPages?.size ?? 0,  // [W2 / v5]
            pillStemsCount: entry.pillStems?.size ?? 0,  // [Ф2a / v6]
            referencesPages: referencesPages.length,  // [Ф2a / v6]
            pdfPath: entry.pdfPath ? entry.pdfPath.split('/').pop() : '(empty)',
            dictionarySetSize: this.dictionarySet?.size ?? 0,
            sampleTokens,
            sampleTermPages: entry.termPages.size > 0
                ? [...entry.termPages.keys()].slice(0, 5)
                : [],
        });

        return entry;
    }

    /**
     * Parse .translations.md content into Map<pageNum, {ru, en}>.
     * - Sorts blocks by overlay r.t, then r.l (correct reading order).
     *
     * Phase 3: implementation.
     *
     * PUBLIC — accessible from LibraryRetriever.bodyFetchPage for chrome fallback.
     *
     * Format:
     *   ## Page 799
     *   [[pdf#page=799|→ View page]]
     *   %% {"r":{"l":0.1,"t":0.05,"w":0.8,"h":0.01},"page":799,"ot":"English text","ff":"serif"} %%
     *   Russian translation
     *   %% {"r":{"l":0.1,"t":0.1,"w":0.8,"h":0.05},"page":799,"ot":"","ff":"serif"} %%
     *   More Russian text
     *
     * Output: Map<pageNum, { ru: "Russian text\nMore Russian text" (sorted by r.t),
     *                        en: "English text" }>
     */
    parsePagesSorted(content: string): Map<number, { ru: string; en: string }> {
        const pages = new Map<number, { ru: string; en: string }>();
        for (const [number, page] of this.parseDocumentPages(content)) {
            if (page.ru || page.en) pages.set(number, page);
        }
        return pages;
    }

    private *parseDocumentPages(content: string): Generator<[number, { ru: string; en: string }]> {
        // [L-PARSE-1 FIX] Tolerant regex — handles trailing whitespace, extra spaces
        const pageRegex = /^##\s+Page\s+(\d+)/gm;
        let current = pageRegex.exec(content);
        while (current) {
            const next = pageRegex.exec(content);
            const start = current.index + current[0].length;
            const section = content.slice(start, next?.index ?? content.length);
            yield [parseInt(current[1], 10), this.parsePageSectionSorted(section)];
            current = next;
        }
    }

    /**
     * Parse a single page section — extract RU + EN, sorted by r.t.
     *
     * Phase 3: implementation.
     *
     * Algorithm:
     *   1. Split section by newlines.
     *   2. Iterate lines:
     *      - Overlay block `%% {...} %%` → JSON.parse → extract r.t, r.l, ot.
     *        Create block { t, l, en: ot }. Push to blocks[].
     *        Track as currentBlock for following text.
     *      - Wikilink `[[...]]` → skip.
     *      - Regular text → attach to currentBlock.ru (if empty) or create new block
     *        at t + 0.001 (slightly after current, preserves file order within same overlay).
     *      - Text before first overlay → block at t=0, l=0.
     *   3. Sort blocks by t asc, then l asc.
     *   4. Join ru lines and en lines separately.
     *
     * Edge cases:
     *   - Empty section → { ru: '', en: '' }.
     *   - Broken JSON in overlay → skip overlay, log debug.
     *   - Empty `ot` → skip en, keep ru.
     *   - Multiple text lines after one overlay → each gets incrementing t.
     *   - Text before first overlay → block at t=0 (will sort first).
     */
    private parsePageSectionSorted(section: string): { ru: string; en: string } {
        const lines = section.split('\n');

        interface Block {
            t: number;
            l: number;
            ru?: string;
            en?: string;
        }
        const blocks: Block[] = [];
        let currentBlock: Block | null = null;
        let nextTIncrement = 0.001; // for multiple text lines after one overlay

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            // Overlay block: %% {...} %%
            if (trimmed.startsWith('%%') && trimmed.endsWith('%%')) {
                const jsonStr = trimmed.slice(2, -2).trim();
                try {
                    const obj = JSON.parse(jsonStr);
                    currentBlock = {
                        t: obj.r?.t ?? 0,
                        l: obj.r?.l ?? 0,
                        en: (obj.ot && typeof obj.ot === 'string' && obj.ot.length > 0)
                            ? obj.ot
                            : undefined,
                    };
                    blocks.push(currentBlock);
                    nextTIncrement = 0.001; // reset for new overlay
                } catch {
                    // Не JSON — пропускаем overlay, не создаём block
                    currentBlock = null;
                }
                continue;
            }

            // Wikilink to PDF page — skip
            if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) continue;

            // Regular text — attach to current block or create new
            if (currentBlock) {
                if (!currentBlock.ru) {
                    // First text line after overlay → attach to current block
                    currentBlock.ru = trimmed;
                } else {
                    // Additional text line → create new block at t + increment
                    // (preserves file order within same overlay position)
                    const newBlock: Block = {
                        t: currentBlock.t + nextTIncrement,
                        l: currentBlock.l,
                        ru: trimmed,
                    };
                    nextTIncrement += 0.001;
                    blocks.push(newBlock);
                    currentBlock = newBlock;
                }
            } else {
                // Text before first overlay — create block at t=0, l=0
                const block: Block = { t: 0, l: 0, ru: trimmed };
                blocks.push(block);
                currentBlock = block;
                nextTIncrement = 0.001;
            }
        }

        // Sort by t asc, then l asc — restores correct reading order
        blocks.sort((a, b) => a.t - b.t || a.l - b.l);

        const ruLines = blocks.map(b => b.ru).filter((s): s is string => !!s && s.length > 0);
        const enLines = blocks.map(b => b.en).filter((s): s is string => !!s && s.length > 0);

        return {
            ru: ruLines.join('\n').trim(),
            en: enLines.join('\n').trim(),
        };
    }

    /**
     * Extract PDF path from frontmatter (robust — handles \r\n, typos).
     *
     * Phase 4: implementation.
     *
     * Supported formats:
     *   ---
     *   pdf-source: [[book.pdf]]
     *   ---
     *
     *   ---
     *   pdf-source: "[[book.pdf]]"  (quoted YAML)
     *   ---
     *
     *   ---
     *   pdf_source: book.pdf  (underscore, unquoted)
     *   ---
     *
     *   ---
     *   pdf-sourse: [[book.pdf]]  (typo — tolerated)
     *   ---
     *
     * Returns empty string if:
     *   - No frontmatter (no ---\n...\n--- block).
     *   - No pdf-source field (or typo'd variant).
     *   - Frontmatter uses \r\n on Windows (handled).
     *
     * Logs warning on failure (not silent, unlike BodySearch.ts:481).
     */
    private extractPdfPath(content: string): string {
        // Match frontmatter — support both \n and \r\n line endings
        const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        if (!fmMatch) {
            DebugLogger.cache?.warn?.('extractPdfPath: no frontmatter found', {});
            return '';
        }
        const fm = fmMatch[1];

        // Try quoted form first: pdf-source: "[[book.pdf]]"
        // Typo-tolerant: pdf-source, pdf_source, pdf-sourse, pdf-soucre,
        // pdf-suorce, pdfsource
        // [FIX P3-6 = C3.3 / OVERHAUL] Прежний паттерн so?u?rce НЕ матчил
        // заявленные же в доке typo-варианты: «sourse» (rse ≠ rce) и
        // «soucre»/«suorce» (перестановки). Книга с таким typo ЦЕЛИКОМ
        // выпадала из body-поиска молча. Паттерн s(?:ou|uo)[rc][rcs]e
        // покрывает source/sourse/soucre/suorce и только их (двойное
        // подтверждение аудитов A+B; проверка — probes/suite.mjs P3-6).
        const quotedMatch = fm.match(
            /pdf[_-]?s(?:ou|uo)[rc][rcs]e:\s*"?\[\[([^\]]+)\]\]"?/i
        );
        if (quotedMatch) {
            const raw = quotedMatch[1];
            const clean = raw.split('|')[0].split('#')[0].trim();
            if (clean) return clean;
        }

        // Then unquoted: pdf-source: book.pdf OR pdf-source: [[book.pdf]]
        // [FIX P3-6 / OVERHAUL] Тот же typo-толерантный паттерн (см. выше).
        const plainMatch = fm.match(/pdf[_-]?s(?:ou|uo)[rc][rcs]e:\s*(.+)/i);
        if (plainMatch) {
            let raw = plainMatch[1].trim();
            // Strip trailing comment (# comment in YAML)
            const hashIdx = raw.indexOf('#');
            if (hashIdx > 0) raw = raw.slice(0, hashIdx).trim();
            // Strip [[, ]], |alias, #anchor
            raw = raw.replace(/^\[\[/, '').replace(/\]\]/g, '');
            raw = raw.split('|')[0].split('#')[0].trim();
            // Strip quotes if any
            raw = raw.replace(/^["']|["']$/g, '').trim();
            if (raw) return raw;
        }

        DebugLogger.cache?.warn?.('extractPdfPath: pdf-source field not found in frontmatter', {});
        return '';
    }
}

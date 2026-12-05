import { isRelatedNeoplasmHeading } from './RelatedTopic';
import { assessRetrieval, searchRequirements, isShelfAlternative, validateSearchBundle, qualityRank, compareEvidencePriority, type SearchRequirement } from './RetrievalQuality';
import { confirmedTopicPages } from './TopicEvidence';
import { CANDIDATE_PAGE_READ_LIMIT, verifyCandidatePages } from './CandidatePageProof';
import { awaitSearch, awaitSearchWithTimeout, isSearchCancelled, scheduleSearchTask } from './SearchExecution';
import { parentBodyCandidates, verifyParentBodyCandidates } from './ParentBodySearch';
import { checkConceptsCoverage } from '../TextUtils';
import { supportedResultCount, supportedSourceCount } from './SearchEvidence';
import { buildSearchPlanFromProvider } from './LibrarySearchPlanner';
import { mergeSearchIncomplete, removeIncompleteReasons, searchIncompleteDetails } from './SearchIncomplete';
// ============================================================================
//  LibraryExtendedPass.ts — [Э3.3 / модуль 5 карты §5.1] Расширенный пасс
//  (S3): fallback-цепочка при 0 результатах, раунд родителей, explosion,
//  domain-scoped body, отложенный (deferred) фоновый пасс.
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   in : ось 6 (result-conditioned: results === 0, candidates < порога,
//        1..N−1 на полке); флаги `unifiedExtendedPass`, `parentsAsConcepts`
//        (ON → раунд родителей, OFF → explosion), `deferredExtendedPass`
//        (фон), `deferredDomainRound2` (фоновой раунд 2 — форс-домен по
//        оригинальным концептам, волна 10), `domainPriorityMode` ×
//        `domainFastPath`.
//   out: кандидаты/полка-расширения в единой шкале [Э2: explosion
//        нормализуется до слияния — C-1 закрыт]; deferred-расширение через
//        onExpansionReady-коллбэки.
//   рёбра: фасад gatherInner → runQueryFallbackChain; CandidateCollector ←
//        filterAndFallback (триггер deferred); BodyContour →
//        tryBodyFallback («попытайся body, верни бандл или null»);
//        DomainIndex → getDomainChapters; QueryIntake ← queryDomains.
//   примечание: deferred-пасс несёт ССЫЛКУ на qs исходного запроса (R-5,
//        Э3.1) — SE-снапшот честно живёт в фоновой цепочке.
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { TraceCollector } from './SearchTrace';
import { wbContainsStem, wbContainsStemLoose, cleanHeadingForScoring, extractPdfWikilink, stripPdfWikilinks, normalizePdfPath, MIN_TERM_LEN, yieldToEventLoop, buildMapRescueQueryPack, buildTopicsPassKeys, mapStemContains, matchTopicLineForPass, topicsPassKeyAllowed, topicsPassCoversMain, topicsPassDfRatio, TOPICS_PASS_DF_MAX_RATIO, type TopicsPassKeyType, type TopicsPassKeyFrequency } from '../TextUtils';
import { TranslationIndex, BodyConfirmer } from './BodySearch';
import type { Concept } from '../concepts/ConceptBuilder';
import { matchBookTags, getEffectiveDomainTags, resolveThematicBoostConfig, computeThematicBoostByKind } from './LibraryThematicTags';
import { librarySourceFiles } from './LibrarySearchScope';
import { buildParentRoundConcepts, isMainConcept, isLowConfidenceMainAnchor } from '../concepts/ConceptBuilder';
import type { LibraryBundle, ShelfEntry, LibraryGatherOptions, Candidate, OutlineMatch } from './LibraryRetrieverTypes';
import { extractSectionFromOutline, buildHeadingChain, extractHeadingsWithPages } from './LibraryOutlineIndex';
import { countParentsInHeading, extendedPassVerificationScore, filterNewShelfEntries, shelfEntryKey, computeMatchedTerms, noteName } from './LibraryScoring';
import { resultKey } from './ResultIdentity';
import { finalizeShelfScores } from './LibraryShelfFinalizer';
import type { QueryState, DeferredPassCtx } from './LibraryQueryState';
import type { ScoredCandidateData } from './LibraryCandidateCollector';
import type { LibraryRetriever } from './LibraryRetriever';

/**
 * [W3 / B2 — OVERHAUL v3] Антишумовые лимиты topics-pass вынесены в
 * TextUtils (единый источник для гейт-скриптов): TOPICS_PASS_MAX_FILES
 * (файловая фреквенсия, ключи 2/3) + TOPICS_PASS_MAX_HITS_PER_KEY
 * ([FIX v3.2 / RARE-SUBJECT] хитовая фреквенсия ключа 3 — концентрированный
 * шум «Дозировка»-класса в одном формуляре). Решение — topicsPassKeyAllowed.
 */

/** [W3 / B2] Кап кандидатов topics-pass на запрос (после ранжирования). */
const TOPICS_PASS_MAX_CANDIDATES = 12;

/** [W3 / B2] Кап хитов на резолв outline (до группировки по главам). */
const TOPICS_PASS_MAX_HITS = 48;

/**
 * [ВОЛНА 9 / DEEP-YIELD] Задержки кооперативного планировщика фонового
 * расширенного пасса. Старт — ПОСЛЕ возврата gather(): именно в этот момент
 * ChatView переключает лоадер на «Генерирую ответ…» и вызывает LLM.
 * [FREEZE-FIX Ф1 / AUDIT_DEEP_FREEZE §7] Прежний расчёт «1200 мс — окно, в
 * котором первые токены успевают отрисоваться» умер вместе с рендерингом
 * чанков (v1.2 Phase 12.1: buffer-стриминг, partial-коллбэк пуст) — в окне
 * нечего отрисовывать, а тяжёлый проход занимает главный поток на ~97-98%
 * ровно в окне генерации ответа (жалоба владельца «the app freezes»).
 * Новая семантика Ф1 «ждать простоя»: старт прохода — когда ни один чат не
 * в активном LLM-ходу (plugin.llmBusy(): isProcessing от sendMessage до
 * finally после рендера). DEFERRED_PASS_START_DELAY_MS остаётся базовым
 * окном завершения поисковой фазы/лоадера; дальше — перепланирование
 * каждые DEFERRED_PASS_IDLE_RETRY_MS, не дольше DEFERRED_PASS_IDLE_RETRY_CAP
 * попыток (~30 с: непрерывная переписка не откладывает фоновое обогащение
 * бесконечно — после cap проход идёт, отзывчивость страхуют Ф2-yield'ы).
 * [ВОЛНА 10 / DOMAIN-R2] Раунд 2 — форс-переход изначального запроса в
 * domain search по ОРИГИНАЛЬНЫМ концептам с БОЛЬШИМ распределением по
 * времени: окно DEFERRED_DOMAIN_R2_DELAY_MS = 1600 мс (запрос владельца
 * «с большим распределением по времени»; [FIX P3-14] док-синхронизация:
 * прежнее «= 2× раунда 1» — арифметически неверно, стартовая задержка
 * раунда 1 = DEFERRED_PASS_START_DELAY_MS; 1600 — независимая
 * константа) + кооперативные yield между шагами.
 *
 * [ITER-2 / PROGRESSIVE-REDESIGN 2026-11-30] Редизайн «позднего» поиска:
 * вместо одной фоновой волны + выключенного по умолчанию раунда 2 —
 * автоматическая ЦЕПОЧКА волн до порога достаточности. Уроки overlay-ветки
 * (search-fixes): ранний возврат непроверенных hits делал выдачу
 * нерелевантной — здесь каждая волна держит ЕДИНЫЙ с основным поиском гейт
 * (supportedResultCount считает только direct/parent-confirmed записи,
 * buildDeferredShelfEntries отбрасывает непрошедших), подгрузка происходит
 * в живую полку без кнопки «подгрузить ещё», между волнами пауза и
 * llmBusy-гейт — движок не напрягается в момент генерации ответа.
 */
const DEFERRED_PASS_START_DELAY_MS = 600;
const DEFERRED_DOMAIN_R2_DELAY_MS = 800;
const DEFERRED_PASS_IDLE_RETRY_MS = 1000;
const DEFERRED_PASS_IDLE_RETRY_CAP = 30;
/**
 * [ITER-2] Пауза между автоматическими волнами: полка достаточно
 * «продышалась» после предыдущей мутации, UI успевает пере-рендер, а
 * LLM-ход (если начался) успевает занять llmBusy-гейт до старта следующей.
 */
const DEFERRED_WAVE_GAP_MS = 800;
/**
 * [ITER-2] Максимум автоматических волн на запрос (настройка
 * deferredMaxWaves, cap 1–5). Волна 1 — раунд родителей/topics, волна 2 —
 * форс-домен по оригинальным концептам, волна 3+ — повтор domain-прохода с
 * расширенным scope (последний всегда ограничен этим cap'ом).
 */
const DEFERRED_MAX_WAVES_DEFAULT = 3;
/**
 * [ITER-3 / TIME-BOX] Общий бюджет фоновой цепочки волн (мс). Редкие термины
 * почти никогда не достигают порога достаточности — без бюджета цепочка
 * гоняла все волны до тупика (600 мс старт + 3 × (800 пауза + llmBusy-ожидание
 * до 30 с + волна)) — минута+ на пустых повторах. Бюджет отсекает хвост:
 * волна, начавшаяся до исчерпания, доигрывает; следующая не стартует.
 */
const DEFERRED_CHAIN_BUDGET_MS_DEFAULT = 15_000;
/**
 * [ITER-3 / TIME-BOX] Фоновый llmBusy-cap: ожидание простоя движка между
 * волнами ограничено 8 повторами (≤ 8 с). Прежний cap 30 наследовался от
 * гейта старта, но фон не критичен: если движок занят дольше — волна
 * пропускается, пользователь не ждёт её ответа (ответ уже выдан).
 */
const DEFERRED_WAVE_IDLE_RETRY_CAP = 8;
/**
 * [ITER-3 / DIMINISHING RETURNS] Волна, добавившая < 30% от лучшего прироста
 * предыдущей волны, останавливает цепочку: сигнал исчерпан, дальнейшие
 * повторы не окупают паузу + llmBusy-ожидание. (Тупик-детект «ровно 0»
 * ловил только полный ноль — «+1 запись за волну» крутил цепочку впустую.)
 */
const DEFERRED_WAVE_MIN_GAIN_RATIO = 0.3;

/**
 * [REGRESSION-FIX v3.1 / TOPICS-SHORT-CIRCUIT] Мердж двух списков
 * extended-кандидатов (parents/explosion + topics-pass) с дедупом по
 * (filePath, lowercase heading) — тот же ключ, что у полки (shelfEntryKey).
 *
 * Правила:
 *   - приоритет у `primary` (полный скоринг-цикл раунда родителей /
 *     explosion-верификация); дубликаты из `extra` отбрасываются;
 *   - выживший наследует mapRescuePages дубликата (page-focus при
 *     переключении главы — точные страницы map-хита не теряются);
 *   - pure-функция: не мутирует входы (кандидаты клонируются только при
 *     переносе mapRescuePages).
 */
function mergeExtendedCandidates(primary: Candidate[], extra: Candidate[]): Candidate[] {
    if (!extra || extra.length === 0) return primary;
    if (!primary || primary.length === 0) return extra;
    const seen = new Set<string>(primary.map(c => resultKey(c.filePath, String(c.heading ?? ''), c.headingRaw)));
    const out: Candidate[] = [...primary];
    for (const c of extra) {
        const key = resultKey(c.filePath, String(c.heading ?? ''), c.headingRaw);
        if (seen.has(key)) {
            // Дубликат: переносим page-hints, если у выжившего их нет.
            const survivor = out.find(o => resultKey(o.filePath, String(o.heading ?? ''), o.headingRaw) === key);
            if (survivor && !(survivor as any).mapRescuePages && Array.isArray((c as any).mapRescuePages)) {
                (survivor as any).mapRescuePages = [...(c as any).mapRescuePages];
            }
            continue;
        }
        seen.add(key);
        out.push(c);
    }
    return out;
}

export class LibraryExtendedPass {
    constructor(public readonly host: LibraryRetriever) {}

    private async executeDomainScopedBodySearch(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<LibraryBundle | null> {
        qs.execution?.check();
        const domains = this.host.intake.detectDomainsFromConcepts(concepts);
        if (domains.length === 0) return null;

        // [ВОЛНА 10 / DOMAIN-R2] Скоуп вынесен в resolveDomainScope — тот же
        // резолвер обслуживает и синхронный domain-поиск, и фоновый раунд 2
        // (форс-переход изначального запроса в domain search): один скоуп —
        // нулевая дивергенция каналов. Поведение синхронного пути дословно
        // (те же вызовы/логи/порядок).
        const scope = await awaitSearch(qs.execution, () => this.resolveDomainScope(domains, qs.execution));
        if (!scope) return null;
        const debug = DebugLogger.lib;
        debug?.info?.('executeDomainScopedBodySearch: scope resolved', {
            domainOutlineNotes: scope.domainOutlineNotes,
            translationFilesFound: scope.scopeTransPaths.size,
            sample: Array.from(scope.scopeTransPaths).slice(0, 3),
        });

        if (scope.scopeTransPaths.size === 0) {
            debug?.info?.('executeDomainScopedBodySearch: no translation files found for domain outline notes, falling through to full search', {});
            return null;
        }

        // The body builder mutates the passed bundle. Keep a failed scoped
        // attempt isolated so that it neither contaminates nor blocks the full
        // fallback and cannot overwrite a pre-existing cursor.
        const scopedInput: LibraryBundle = {
            ...bundle, hits: [...bundle.hits], alternatives: bundle.alternatives?.slice(), cursor: undefined,
        };
        const previousHits = new Set(scopedInput.hits);
        const scopedBundle = await awaitSearch(qs.execution, () => this.host.bodyContour.tryBodyFallback(concepts, opts, scopedInput, scoreTokens, qs, {
            scopeFiles: Array.from(scope.scopeTransPaths),
        }));
        if (scopedBundle?.hits?.some(hit => !previousHits.has(hit))) {
            scopedBundle.searchPath = 'domain';
            return scopedBundle;
        }
        return null;
    }

    /**
     * [ВОЛНА 10 / DOMAIN-R2] Резолвер доменного скоупа, извлечён из
     * executeDomainScopedBodySearch (дословно): домены → outline-заметки
     * (discoverDomainHeadings; fallback — все файлы с доменными тегами) →
     * translation-файлы (уникальные PDF-linktext'ы по ВСЕМ outline-заметкам,
     * мемо-резолвы resolvePdfFileCached + findTranslationFile — P0-B).
     * null — доменных глав нет (тихий выход синхронного пути, как прежде);
     * { scopeTransPaths, domainOutlineNotes } — иначе. Потребители:
     * синхронный domain-поиск + фоновый раунд 2 (DOMAIN-R2).
     */
    private async resolveDomainScope(
        domains: string[],
        execution?: import('./SearchExecution').SearchExecution,
    ): Promise<{ scopeTransPaths: Set<string>; domainOutlineNotes: number } | null> {
        execution?.check();
        // [SPRINT-2 / DOMAIN-EXPLODING] Step 1: Discover domain-matched headings.
        // If found, scope body search to only those files (still uses all pages
        // of those files — BodySearch.findRareTerms works at file level, not
        // page level). This narrows from "all .translations.md" to "files that
        // have a chapter matching domain patterns".
        const domainHeadings = await awaitSearch(execution, () => this.host.domainIndex.discoverDomainHeadings(domains));
        const debug = DebugLogger.lib;
        if (domainHeadings.length > 0) {
            debug?.info?.('executeDomainScopedBodySearch: domain headings discovered', {
                count: domainHeadings.length,
                sample: domainHeadings.slice(0, 3).map(h => ({ heading: h.heading, page: h.page, domain: h.domain })),
            });
        }

        // Build scopeFiles: prefer files with matched headings; fallback to all domain files.
        const allDomainChapters = new Set<string>();
        if (domainHeadings.length > 0) {
            for (const h of domainHeadings) {
                execution?.check();
                if (execution?.needsYield()) await execution.yield();
                allDomainChapters.add(h.filePath);
            }
        } else {
            // No heading matches — use all files tagged with domain tags/patterns.
            for (const domain of domains) {
                execution?.check();
                if (execution?.needsYield()) await execution.yield();

                const chapters = await awaitSearch(execution, () => this.host.domainIndex.getDomainChapters(domain));
                for (const ch of chapters) {
                    execution?.check();
                    if (execution?.needsYield()) await execution.yield();
                    allDomainChapters.add(ch);
                }
            }
        }
        if (allDomainChapters.size === 0) return null;

        // [DS-7 FIX] Convert outline note paths to translation file paths.
        // Problem: scopeFiles contained outline note paths (e.g. "Дерматология/Алопеция.md"),
        // but findRareTerms searches .translations.md files named after PDFs (e.g.
        // "Small Animal Dermatology.translations.md"). Basename matching failed →
        // empty scope → fallback to full vault search.
        // Fix: for each domain outline note, extract PDF linktext from headings,
        // find the corresponding translation file, and pass ITS path as scopeFile.
        // A link is relative to its outline. Deduplicate link/source pairs first,
        // then resolved PDF paths, rather than treating same-named links from
        // different folders as one book.
        const scopeTransPaths = new Set<string>();
        const uniqueLinktexts = new Map<string, { pdfLinktext: string; outlinePath: string }>();
        const contentCache = new Map<string, string>();
        for (const outlinePath of allDomainChapters) {
            execution?.check();
            if (execution?.needsYield()) await execution.yield();

            try {
                const file = this.host.app.vault.getAbstractFileByPath(outlinePath);
                if (!(file instanceof TFile)) continue;
                let content = contentCache.get(outlinePath);
                if (!content) {
                    content = await awaitSearch(execution, () => this.host.app.vault.cachedRead(file));
                    contentCache.set(outlinePath, content);
                }
                // Extract all PDF wikilinks from the outline note content
                const linkRegex = /\[\[([^\]]+\.pdf)[^\]]*\]\]/gi;
                let match;
                while ((match = linkRegex.exec(content)) !== null) {
                    execution?.check();
                    if (execution?.needsYield()) await execution.yield();

                    const pdfLinktext = match[1].split('|')[0].split('#')[0].trim();
                    if (pdfLinktext) {
                        const key = `${outlinePath}\u0000${pdfLinktext}`;
                        if (!uniqueLinktexts.has(key)) uniqueLinktexts.set(key, { pdfLinktext, outlinePath });
                    }
                }
            } catch { execution?.check(); /* skip */ }
        }
        const resolvedPdfs = new Set<string>();
        for (const { pdfLinktext, outlinePath } of uniqueLinktexts.values()) {
            execution?.check();
            if (execution?.needsYield()) await execution.yield();

            try {
                const pdfFile = this.host.resolvePdfFileCached(pdfLinktext, outlinePath);
                if (pdfFile instanceof TFile) {
                    if (resolvedPdfs.has(pdfFile.path)) continue;
                    resolvedPdfs.add(pdfFile.path);
                    const transFile = await awaitSearch(execution, () => this.host.pdfHelper.findTranslationFile(pdfFile, execution));
                    if (transFile) {
                        scopeTransPaths.add(transFile.path);
                    }
                }
            } catch { execution?.check(); /* skip */ }
        }

        return { scopeTransPaths, domainOutlineNotes: allDomainChapters.size };
    }

    /**
     * [Phase 3 / v24] Domain-first body fallback: domain-scoped search FIRST,
     * full body search LAST.
     *
     * Used in all fallback points to ensure domain routing is tried before
     * falling back to full body search. Without this, a missing translation
     * on top candidate → full body search (slow, broad, often irrelevant).
     *
     * Behavior:
     *   1. If concepts have `domain` field → executeDomainScopedBodySearch
     *      (searches only files tagged with domain tags or matching basename
     *      patterns). Faster + more relevant than full body search.
     *   2. If domain search returns null OR concepts have no domain → full
     *      tryBodyFallback (TranslationIndex.findRareTerms across ALL files).
     *
     * Skip domain step when:
     *   - opts.forceLibraryMode = true (user explicitly forbids body search)
     *   - opts.forceBodySearch = true (user explicitly requested full body
     *     search — skip domain scoping)
     */

    // =========================================================================
    // [K-EXPLOSION] Chapter Explosion — Level 2 in 4-level search hierarchy.
    //
    // Triggered when Phase 1 (library search) gives 0 candidates AND main concept
    // has `parents` field (links to existing dictionary items: anatomy, патпроцессы).
    //
    // Two methods (Способ A + Способ B):
    //   A: heading contains ALL parents (stem matching via wbContainsStem)
    //   B: parent heading + sub-heading (1-2 levels deeper, both orders)
    //
    // Body verification: quick check 1-2 pages — if main concept term not found
    // in body text, candidate is rejected.
    //
    // Scoring: parentMatchCount + bodyMatchCount.
    // Dedup: by (filePath, heading).
    // Searches ALL outline files (not domain-scoped).
    // For main concept only (isMain=true).
    // =========================================================================


    private async executeChapterExplosion(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        qs: QueryState, // [Э3.1] состояние запроса
        o?: { restrictToFiles?: Set<string>; priorityFiles?: Set<string> },
    ): Promise<Candidate[] | null> {
        qs.execution?.check();
        // CE-Q9: Find main concept (isMain=true) with parents.
        const mainConcept = concepts.find(c => isMainConcept(c) && c.parents && c.parents.length > 0);
        if (!mainConcept) {
            DebugLogger.lib?.debug?.('chapter explosion: no main concept with parents, skipping');
            return null;
        }

        const parents = mainConcept.parents!;
        const mainConceptTerms = mainConcept.terms;
        DebugLogger.lib?.info?.('chapter explosion: starting', {
            mainConcept: mainConcept.source,
            parents,
            termsCount: mainConceptTerms.length,
        });

        // CE-Q2: Collect aliases for each parent from existing dictionary items.
        const parentAliases = parents.map(p => {
            const meta = this.host.aliasState.aliasMetadata.get(p);
            const aliases = this.host.aliasState.aliasCache.get(p) ?? [];
            // CE-Q3: If parent not in dictionary, use self only (no aliases).
            return {
                parent: p,
                aliases: meta ? [p, ...aliases] : [p],
            };
        });

        // Get all outline files (markdown files, excluding .translations.md and Templates/).
        // [Ф4 / E6 — Док. 5, III.5.5] restrictToFiles: domain-scoped под-пасс скан
        // заголовки ТОЛЬКО доменных книг (расширение области, не сужение: за ним
        // при пустом результате следует общий скан — вызывающий).
        const allFiles = librarySourceFiles(this.host, qs.domains ?? []);
        const outlineFiles = allFiles.filter(f =>
            !f.path.endsWith('.translations.md') && !f.path.startsWith('Templates/')
            && (!opts.forceBook || f.path === opts.forceBook)
            && (!o?.restrictToFiles || o.restrictToFiles.has(f.path))
        );
        if (o?.priorityFiles?.size) {
            const priorityFiles = o.priorityFiles;
            outlineFiles.sort((a, b) => Number(priorityFiles.has(b.path)) - Number(priorityFiles.has(a.path)));
        }
        if (o?.restrictToFiles) {
            DebugLogger.lib?.info?.('[Ф4/E6] executeChapterExplosion: domain-scoped скан', {
                domainFiles: outlineFiles.length,
                totalFiles: allFiles.length,
            });
        }

        const candidates: Candidate[] = [];
        const seen = new Set<string>();  // CE-Q10: dedup by (filePath, heading)

        // PERF-Q2: Batched parallel (5 files at a time).
        const BATCH_SIZE = 5;
        for (let i = 0; i < outlineFiles.length; i += BATCH_SIZE) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const batch = outlineFiles.slice(i, i + BATCH_SIZE);
            const batchResults = await awaitSearch(qs.execution, () => Promise.all(
                batch.map(file => this.scanOutlineForChapterExplosion(
                    file, parentAliases, mainConceptTerms, seen, qs,
                )),
            ));
            for (const result of batchResults) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                if (result) candidates.push(...result);
            }
            // [ВОЛНА 9 / DEEP-YIELD] Macrotask-yield после каждого батча (5
            // файлов): рендер (rAF/paint/стриминг ответа) получает слот между
            // батчами — скан перестаёт монополизировать главный поток.
            // Работает и в СИНХРОННОЙ цепочке (0 кандидатов): +~4 мс на 5
            // файлов, UI дышит и во время поиска (A-9). Результаты не меняет
            // (только тайминг): seen/кандидаты локальны для вызова.
            await awaitSearch(qs.execution, () => yieldToEventLoop());
        }

        DebugLogger.lib?.info?.('chapter explosion: complete', {
            filesScanned: outlineFiles.length,
            candidatesFound: candidates.length,
        });

        if (o?.priorityFiles?.size) {
            for (const candidate of candidates) {
                if (o.priorityFiles.has(candidate.filePath)) candidate.domainPriority = true;
            }
        }
        const { parentConcepts } = buildParentRoundConcepts([mainConcept], this.host.aliasState, this.host.classifierCache);
        return this.verifyParentBodies(candidates, concepts, qs, opts, scoreTokens, parentConcepts);
    }


    private async scanOutlineForChapterExplosion(
        outlineFile: TFile,
        parentAliases: { parent: string; aliases: string[] }[],
        mainConceptTerms: string[],
        seen: Set<string>,
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<Candidate[] | null> {
        qs.execution?.check();
        try {
            const cache = this.host.app.metadataCache.getFileCache(outlineFile);
            const headings = cache?.headings;
            if (!headings || headings.length === 0) return null;

            const content = await awaitSearch(qs.execution, () => this.host.app.vault.cachedRead(outlineFile));
            // Extract headings with page numbers (reuse existing helper).
            const headingsWithPages = await awaitSearch(qs.execution, () => this.host.chapterMap.extractHeadingsWithPages(
                headings as any,
                content,
                outlineFile.path,
            ));
            if (!headingsWithPages || headingsWithPages.length === 0) return null;

            const results: Candidate[] = [];

            // CE-Q4 + [Ф3 / III.4.4]: Способ A — ≥2-of-N parents в ОДНОМ
            // заголовке (замена ALL-parents; N=1 вырождается в ALL=1).
            // Способ B (parent + sub-heading 1-2 уровня глубже = chain) — ниже.

            // --- Способ A: heading contains ≥threshold-of-N parents (stem matching) ---
            if (parentAliases.length >= 1) {
                // Retrieval needs one parent; original body evidence is checked on output.
                const threshold = 1;
                for (const [headingIdx, h] of headingsWithPages.entries()) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    if (!h.page) continue;
                    const headingLow = h.heading.toLowerCase();
                    // CE-Q5 + [Ф3]: stem matching, СЧЁТ разных parents
                    // (parentCombinationCount — компонент ранжирующей верификации).
                    const parentCombinationCount = countParentsInHeading(headingLow, parentAliases);
                    if (parentCombinationCount >= threshold) {
                        const candidate = await awaitSearch(qs.execution, () => this.verifyAndBuildExplosionCandidate(
                            outlineFile, h, mainConceptTerms, 'explosion-combined',
                            seen, parentCombinationCount, qs, { headingChain: buildHeadingChain(headingsWithPages, headingIdx) },
                        ));
                        if (candidate) results.push(candidate);
                    }
                }
            }

            // --- Способ B: parent heading + sub-heading (1-2 levels deeper, both orders) ---
            // [Ф3 / III.4.4] Chain: parent в заголовке + parent в под-заголовке
            // на 1-2 уровня глубже — считается комбинацией из ≥2 parents.
            if (parentAliases.length >= 2) {
                for (let i = 0; i < parentAliases.length; i++) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    for (let j = 0; j < parentAliases.length; j++) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        if (i === j) continue;
                        const p1 = parentAliases[i];  // parent heading
                        const p2 = parentAliases[j];  // sub-heading

                        for (let h1Idx = 0; h1Idx < headingsWithPages.length; h1Idx++) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            const h1 = headingsWithPages[h1Idx];
                            if (!h1.page) continue;
                            const h1Low = h1.heading.toLowerCase();
                            if (!p1.aliases.some(a => wbContainsStem(h1Low, a.toLowerCase()))) continue;

                            // Find sub-headings within h1's range (1-2 levels deeper)
                            for (let h2Idx = h1Idx + 1; h2Idx < headingsWithPages.length; h2Idx++) {
                                qs.execution?.check();
                                if (qs.execution?.needsYield()) await qs.execution.yield();

                                const h2 = headingsWithPages[h2Idx];
                                if (h2.level <= h1.level) break;  // exited parent's range
                                if (h2.level > h1.level + 2) continue;  // too deep
                                if (!h2.page) continue;

                                const h2Low = h2.heading.toLowerCase();
                                if (p2.aliases.some(a => wbContainsStem(h2Low, a.toLowerCase()))) {
                                    // [Ф3] Chain-комбинация: p1 (родитель) + p2 (потомок)
                                    // = 2 разных parents в цепочке заголовков.
                                    const chainCombinationCount = 2;
                                    const candidate = await awaitSearch(qs.execution, () => this.verifyAndBuildExplosionCandidate(
                                        outlineFile, h2, mainConceptTerms, 'explosion-parent-sub',
                                        seen, chainCombinationCount, qs, { parentHeading: h1, headingChain: buildHeadingChain(headingsWithPages, h2Idx) },
                                    ));
                                    if (candidate) results.push(candidate);
                                }
                            }
                        }
                    }
                }
            }

            return results.length > 0 ? results : null;
        } catch (e) {
            qs.execution?.check();
            DebugLogger.lib?.debug?.('chapter explosion: scan error', {
                file: outlineFile.path,
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        }
    }


    private async verifyAndBuildExplosionCandidate(
        outlineFile: TFile,
        heading: { heading: string; page: number; level: number; linktext?: string | null },
        mainConceptTerms: string[],
        matchKind: string,
        seen: Set<string>,
        parentCount: number,
        qs: QueryState, // [Э3.1] состояние запроса
        parentInfo?: { parentHeading?: { heading: string; page: number; level: number }; headingChain?: string[] },
    ): Promise<Candidate | null> {
        qs.execution?.check();
        // CE-Q10: Dedup by (filePath, heading)
        const headingRaw = heading.linktext
            ? `${heading.heading} [[${heading.linktext}#page=${heading.page}]]` : heading.heading;
        const dedupKey = resultKey(outlineFile.path, heading.heading, headingRaw);
        if (seen.has(dedupKey)) return null;
        seen.add(dedupKey);

        // Get chapter page range
        // [C-1 FIX / ВОЛНА 0] Убран лишний первый аргумент `this.host.app`:
        // обёртка ShelfAssembly.chapterPageRange(outlinePath, link, cache, headingText?)
        // не принимает App (сигнатура ShelfAssembly:178). Передача app первым
        // аргументом сдвигала все параметры (outlinePath=App, link=строка пути,
        // cache=литерал, headingText=Map) → helper тихо возвращал null →
        // ветка chapter-explosion была мертва (tsc-сигнал TS2345).
        // Эталон корректного вызова — ChapterSummary/DeepSearch/CursorNavigator.
        // [C-1 FIX, часть 2] Третий параметр helper'а — кеш КОНТЕНТА
        // outline-файла (Map<path, string>, LibraryPdfResolution:829-834),
        // а не кеш PDF-резолюции: прежний `pdfResolutionState.cache`
        // (Map<string, TFile|null>) — другой кеш другого назначения; с ним
        // helper получал бы TFile вместо строки контента. Передаём свежую
        // Map, как все корректные caller'ы; повторные чтения гасит
        // vault.cachedRead (in-memory).
        const range = await awaitSearch(qs.execution, () => this.host.shelfAssembly.chapterPageRange(
            outlineFile.path,
            { linktext: heading.linktext ?? outlineFile.basename, page: heading.page },
            new Map<string, string>(),
        ));
        if (!range) return null;

        // [Ф3 / III.4.1 + III.4.5] Границы главы через ЕДИНЫЙ getChapterRange
        // (глава±1 для верификации; PR-21-фолбэк «вперёд 5 стр.» без outline).
        const unified = qs.se.unifiedExtendedPass === true;
        const chapterRange = unified
            ? await awaitSearch(qs.execution, () => this.host.getChapterRange(outlineFile.path, heading.heading, heading.page, heading.linktext ?? outlineFile.basename))
            : null;
        const verifyFrom = chapterRange ? Math.max(1, chapterRange.from - 1) : range.from;
        // [S2-B / KH-6] range — ChapterRange: поле toInclusive (инклюзивная
        // конвенция; семантика значения та же, что прежний to).
        const verifyTo = chapterRange ? chapterRange.to + 1 : (range.toInclusive ?? range.from + 30);

        // CE-Q6 + [Ф3 / III.4.5]: Body verification — РАНЖИРУЮЩАЯ, не бинарная.
        //   bodyMainPresent — main-термин в окне глава±1;
        //   bodyMainPages   — на скольких страницах окна.
        // Флаг OFF → прежняя бинарная семантика (1-2 страницы, reject при 0).
        let bodyMatchCount = 0;
        let bodyMainPages = 0;
        let bodyMainPresent = false;
        try {
            const pdfFile = await awaitSearch(qs.execution, () => this.host.resolvePdfFileCached(
                heading.linktext ?? outlineFile.basename, outlineFile.path,
            ));
            if (pdfFile) {
                const transFile = await awaitSearch(qs.execution, () => this.host.pdfHelper.findTranslationFile(pdfFile, qs.execution));
                if (transFile) {
                    if (unified) {
                        // [Ф3] Окно глава±1 (getChapterRange), до 12 страниц —
                        // бюджет верификации (латентность: см. III.4-«ранжирующая
                        // верификация»; точные IDF-веса — Ф5/L2).
                        const pagesToCheck: number[] = [];
                        for (let p = verifyFrom; p <= verifyTo && pagesToCheck.length < 12; p++) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            pagesToCheck.push(p);
                        }
                        // [ВОЛНА 16 / EXPLOSION-BODYFIX] Порядок аргументов выровнен
                        // с сигнатурой getTranslationForPages(translationFile, pages,
                        // pdfFile?, libraryHeading?) — как во всех 7 прочих call-сайтах
                        // набора (DeepSearch/BodyContour/ChapterSummary). Прежний
                        // порядок (pdfFile, transFile, pages, heading) ронял хелпер в
                        // TypeError (for..of по TFile) с ВНУТРЕННИМ catch → пустая
                        // Map → body-подтверждение explosion-кандидатов всегда «не
                        // найдено» (unified=ON — терялся ранжирующий сигнал 20/3,
                        // unified=OFF — бинарный reject ВСЕХ кандидатов).
                        const pageTexts = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                            transFile, pagesToCheck.length > 0 ? pagesToCheck : [range.from], pdfFile, heading.heading,
                         undefined, qs.execution));
                        for (const [, text] of pageTexts) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            if (!text) continue;
                            const found = mainConceptTerms.some(term =>
                                wbContainsStem(text.toLowerCase(), term.toLowerCase()),
                            );
                            if (found) {
                                bodyMainPresent = true;
                                bodyMainPages++;
                                bodyMatchCount++;
                            }
                        }
                    } else {
                        const pagesToCheck = [range.from, range.from + 1].filter(
                            p => p <= (range.toInclusive ?? range.from + 30), // [S2-B / KH-6] ChapterRange
                        );
                        // [ВОЛНА 16 / EXPLOSION-BODYFIX] Тот же порядок аргументов,
                        // что в unified-ветке выше (EP-1): transFile, pages, pdfFile,
                        // heading — эталон остальных call-сайтов набора.
                        const pageTexts = await awaitSearch(qs.execution, () => this.host.pdfHelper.getTranslationForPages(
                            transFile, pagesToCheck, pdfFile, heading.heading,
                         undefined, qs.execution));
                        // Check if any mainConceptTerm is in pageTexts
                        for (const term of mainConceptTerms) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            const found = Array.from(pageTexts.values()).some(text =>
                                wbContainsStem(text.toLowerCase(), term.toLowerCase()),
                            );
                            if (found) bodyMatchCount++;
                        }
                    }
                }
            }
        } catch (e) {
            qs.execution?.check();
            DebugLogger.lib?.debug?.('chapter explosion: body verification error', {
                heading: heading.heading.slice(0, 50),
                error: e instanceof Error ? e.message : String(e),
            });
            // Sampling failed; the common verifier still decides admission.
            bodyMatchCount = 0;
        }
        // A two-page sample cannot disprove a match elsewhere in the chapter.
        // Both modes defer admission to the common original-body verifier.
        // [Ф3] Флаг ON: кандидат БЕЗ body-подтверждения НЕ отбрасывается —
        // ранжируется ниже (B4: слабые parent-кандидаты не вытесняют body-находки,
        // но и не возглавляют полку). Метка unverified — на полке (Ф5-интеграция).

        // CE-Q7 + [Ф3 / III.4.5]: Score.
        // Флаг OFF → формула базовой линии 50 + 30p + 15b (дословно;
        // [FIX P3-1] НА УНИФИЦИРОВАННОМ пути актуальна 40+25p+20·present+
        // 3·min(pages,5) — см. computeExtendedPassScore).
        // Флаг ON  → ранжирующая верификация extendedPassVerificationScore:
        //   40 + 25×parentCombinationCount + 20×bodyMainPresent + 3×min(bodyMainPages,5)
        // (переходная формула; в Ф5 компоненты уходят в L0-ключ + inChapterScore).
        const score = unified
            ? extendedPassVerificationScore(parentCount, bodyMainPresent, bodyMainPages)
            : 50 + parentCount * 30 + bodyMatchCount * 15;

        // Build section text from outline note
        // [S2-B / KH-1 — fix] ТРОЙНОЕ подтверждённый дефект: единственный вызов
        // передавал (outlineFile.path, heading.heading, heading.level) — а
        // сигнатура (content: string, heading: string, headingRaw: string)
        // (ChapterMapIndex:324 / OutlineIndex:92). Внутри реализации
        // headingRaw.trim() вызывался на ЧИСЛЕ → TypeError → глотался catch →
        // sectionText = '' ВСЕГДА: explosion-кандидаты ранжировались без текста
        // секций, сравнение теряло вторую главу. Фикс: читаем контент
        // outline-ноты через vault.cachedRead (кеш хоста in-memory — тот же
        // слой, что у extractPdfLink/chapterPageRange) и вызываем с правильной
        // сигнатурой; headingRaw у этого типа heading отсутствует → heading.
        let sectionText = '';
        try {
            const content = await awaitSearch(qs.execution, () => this.host.app.vault.cachedRead(outlineFile));
            sectionText = this.host.chapterMap.extractSectionFromOutline(
                content, heading.heading, heading.heading,
            ) ?? '';
        } catch (e) {
            qs.execution?.check();
            // [S2-B / KH-1] catch сохранён (best-effort), но логируется:
            // молчаливое глотание и скрыло исходный дефект.
            DebugLogger.lib?.debug?.('chapter explosion: extractSectionFromOutline failed', {
                heading: heading.heading.slice(0, 50),
                file: outlineFile.basename,
                error: e instanceof Error ? e.message : String(e),
            });
        }

        DebugLogger.lib?.info?.('chapter explosion: candidate confirmed', {
            heading: heading.heading.slice(0, 60),
            file: outlineFile.basename,
            page: heading.page,
            matchKind,
            parentHeading: parentInfo?.parentHeading?.heading.slice(0, 40),
            score,
            bodyMatchCount,
            // [Ф3] компоненты ранжирующей верификации:
            parentCombinationCount: parentCount,
            bodyMainPresent,
            bodyMainPages,
            chapterRange: chapterRange ? { from: verifyFrom, to: verifyTo, fallback: chapterRange.fallback } : null,
        });

        return {
            filePath: outlineFile.path,
            noteName: outlineFile.basename,
            heading: heading.heading,
            headingRaw,
            headingChain: parentInfo?.headingChain,
            sectionText,
            bookPrior: 0,
            chapterEvidence: score,
            score: score,
            matchKind: 'heading',  // treat as heading match for scoring pipeline
            conceptCoverage: 0.5,
            matchedConceptCount: bodyMatchCount,
            headingMatchedConcepts: 1,
            headingDiversityBonus: 1.0,
            coveragePenalty: 1.0,
            // [Ф3 / III.4.5] Тег parentCandidate (только при флаге ON — строгая
            // обратимость): bypass L0-префильтра (Ф5) + метка на полке.
            ...(unified ? { parentCandidate: true } : {}),
        } as Candidate;
    }

    // =========================================================================
    // [Ф3 / unifiedExtendedPass — Док. 5, III.4.2-3] Двухуровневый
    // fallbackChain-оркестратор (Изм. H + ревизия F1: топология — 10 точек).
    //
    //   runQueryFallbackChain — query-level точки (шаг [3] gatherInner,
    //     filterAndFallbackCandidates, вход gatherDeep): расширенный пасс
    //     (если ещё не пробовали) → domain → body;
    //   runBodyFallback — 5 deep-recovery точек + forceBodySearch: домен/тело
    //     БЕЗ расширенного пасса — heading-скан в середине deep-конвейера
    //     семантически неверен (кандидаты уже есть, сломался резолв).
    //
    // Флаг unifiedExtendedPass=OFF → цепочки деградируют до базовой семантики
    // (расширенный пасс не запускается вовсе; tryDomainThenBodyFallback как был).
    // =========================================================================

    /** Результат query-level цепочки: кандидаты расширенного пасса ИЛИ бандл body-фолбэка. */


    /**
     * [HOTFIX-13 / PARENTS-AS-CONCEPTS] Раунд родителей: parents main-концептов
     * как ПОЛНОЦЕННЫЕ концепты нового раунда (запрос пользователя 2026-09-11:
     * «parents — это другие items словаря, со своими синонимами и aliases;
     * они становятся концептами для нового раунда, и для них применяется
     * полноценный поиск концептов (включая бусты и все циклы концептов)").
     *
     * Конвейер — тот же, что у основного запроса:
     *   1. buildParentRoundConcepts — концепты из словаря (класс, алиасы,
     *      синонимы, домен, isMain); дедуп; ОДИН уровень (parents-родителей
     *      не разворачиваем);
     *   2. executeMultiPassSearch — ПОЛНЫЙ цикл поиска: PASS 1 (точный) +
     *      PASS 2 (anatomy-локализация — «все циклы концептов»);
     *   3. collectCandidates — ПОЛНЫЙ скоринг: evidence (per-concept + плотность
     *      + стемминг токенов), headingBoost, diversity/concentration,
     *      orderBonus (evidenceCtx), thematic class/domain/both, coverageFilter,
     *      kind — как родному запросу;
     *   4. Проверка сочетания в заголовках и страницах главы: единственный
     *      родитель, два разных родителя, один anatomy или многословный parent.
     *      После этого обязательны доказательства исходного запроса в тексте.
     *
     * Пример: «карцинома гепатоидной железы» (parents: [опухоль, гепатоидная
     * железа]) → концепты [опухоль (nosology), гепатоидная железа (anatomy)]
     * → главы «Опухоли гепатоидной железы», «Перианальная аденома...» — где
     * в заголовке/цепочке сочетаются ОБА родителя.
     *
     * Флаг parentsAsConcepts=OFF → вызов не происходит (runExtendedPassCore
     * идёт в legacy executeChapterExplosion) — канал отката.
     *
     * @returns отфильтрованные кандидаты или null (нет parents / нет api /
     *          поиск ничего не нашёл / сочетание не выполнено).
     */
    public async executeParentsConceptRound(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        scoreTokens: string[],
        trace: TraceCollector | null,
        qs: QueryState, // [Э3.1] состояние запроса (поглотило evidenceCtx)
    ): Promise<Candidate[] | null> {
        qs.execution?.check();
        const debug = DebugLogger.lib;

        // 1. Концепты родителей из словаря (все main-концепты, дедуп).
        const { parentConcepts, parentNames, sourceConcepts } =
            buildParentRoundConcepts(concepts, this.host.aliasState, this.host.classifierCache);
        if (parentConcepts.length === 0) {
            debug?.debug?.('[Ф3/HF13] раунд родителей: нет словарных parents — пропуск');
            return null;
        }

        qs.execution?.reportProgress?.('related');

        // A single dictionary parent can open a route, regardless of class;
        // parent eligibility never replaces original-query body verification.

        // 2. Полный цикл поиска концептов (PASS 1 + PASS 2 anatomy + re-rank).
        const api = this.host.libraryApi();
        if (!api) {
            debug?.debug?.('[Ф3/HF13] раунд родителей: library plugin недоступен — пропуск');
            return null;
        }
        // A bounded anatomy-first round can establish a source before the broad
        // parent union. The latter remains a resumable background continuation.
        if (api.searchByTerms && qs.exhaustiveCoverage && !qs.parentBodyFullPass
            && !qs.specificParentTried
            && (opts.deferredExtendedPass ?? qs.se.deferredExtendedPass) === true && !opts.backgroundParentPass
            && !opts.forceBook && !opts.forceLibraryMode) {
            const early = await this.executeSpecificParentFirst(api, parentConcepts, parentNames,
                concepts, opts, scoreTokens, trace, qs);
            if (early?.length) return early;
        }

        // Retrieve by parents so a noisy original acronym cannot saturate the
        // provider's result limit again. Keep the original concepts for scoring.
        const originalMainConcepts = concepts.filter(c => isMainConcept(c)
            && !parentNames.includes(String(c.source ?? '').toLowerCase()));
        const searchConcepts = parentConcepts;
        const scoringConcepts = [...parentConcepts, ...originalMainConcepts];
        // Isolate round state; the original query's plan must never be overwritten.
        const originalQs = qs;
        qs = { ...qs, parentRoundConcepts: parentConcepts, resolvedConcepts: searchConcepts, plan: buildSearchPlanFromProvider(searchConcepts,
            () => this.host.plugin?.bodySearchCache?.getDfCorpus?.()) };

        const parentQueryStr = parentNames.join(' ');
        // scoreTokens раунда: токены запроса (непокрытые токены исходного
        // запроса дают стемминг-вклад: «карциномы» в главе про карциному) +
        // термины родителей (концепт-вклад) + термины исходных main.
        const parentTerms = scoringConcepts
            .flatMap(c => c.terms).filter(t => t.length >= MIN_TERM_LEN);
        const roundScoreTokens = [...new Set([...scoreTokens, ...parentTerms])];

        debug?.info?.('[Ф3/HF13] раунд родителей: запуск (полный цикл концептов)', {
            sourceConcepts,
            parents: parentNames,
            parentClasses: parentConcepts.map(c => `${c.source}:${c.class}`),
            originalMainTerms: originalMainConcepts.map(c => c.source),
            parentTermsCount: parentTerms.length,
            deferredRound: qs.deferredCtx !== null, // [Э3.1] бывший evidenceCtxProvided
        });

        let results: any[] = [];
        try {
            const multi = await awaitSearch(qs.execution, () => this.host.cascade.executeMultiPassSearch(
                api, null, [], [], [], opts, searchConcepts, parentQueryStr,
                qs, // [Э3.1] состояние запроса (deferred: ctx.qs исходного)
                trace, // [Э0.4 / U-8] трейс раунда параметром (в фоне — null, фантомов нет)
            ));
            if (multi.searchTimedOut) originalQs.searchIncomplete ??= { reason: 'provider-timeout', total: 1, remaining: 1 };
            else if (multi.searchFailed || multi.searchPartialFailure)
                originalQs.searchIncomplete ??= { reason: 'provider-error', total: 1, remaining: 1 };
            if (multi.shouldReturn) {
                // [FIX M2.9 / OVERHAUL] Дохлая развилка реализована честно:
                // shouldReturn = «поискового пути нет, caller завершает»
                // (CascadeSearch: контракт executeMultiPassSearch) — ранний
                // выход раунда без продолжения. Прежде обе ветки присваивали
                // одно и то же (dead-conditional, нереализованное намерение —
                // маскировка при рефакторинге).
                debug?.info?.('[Ф3/HF13] раунд родителей: поискового пути нет (shouldReturn) — раунд пуст');
                return null;
            }
            results = multi.results ?? [];
        } catch (e) {
            qs.execution?.check();
            originalQs.searchIncomplete ??= { reason: 'provider-error', total: 1, remaining: 1 };
            debug?.warn?.('[Ф3/HF13] раунд родителей: поиск упал (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        }
        if (!results || results.length === 0) {
            debug?.info?.('[Ф3/HF13] раунд родителей: поиск не нашёл результатов', {
                parentTerms: parentTerms.slice(0, 10),
            });
            return null;
        }

        // [ВОЛНА 9 / DEEP-YIELD / Ф1] Слот рендера между тяжёлыми owner-вызовами
        // раунда (executeMultiPassSearch → collectCandidates): граница шагов —
        // единственный безопасный уровень гранулярности без правки файлов
        // владельца (CascadeSearch/CandidateCollector).
        // [Ф1] Здесь же — пауза «ждать простоя»: если пользователь начал новый
        // ход, проход ждёт (deferred-режим; см. deferredRoundBoundaryYield).
        await awaitSearch(qs.execution, () => opts.backgroundParentPass ? this.deferredRoundBoundaryYield(qs) : yieldToEventLoop());

        // 3. Полный скоринг кандидатов — все бусты основного конвейера.
        //    noteTags=[] (якорь не участвует), wBook=1.0 (нейтрально —
        //    приоритет книги решают thematic/domain-бусты, не bookPrior).
        //    [W3] searchConcepts = родители + исходные main (композиция выше).
        let candidates: Candidate[];
        try {
            candidates = await awaitSearch(qs.execution, () => this.host.collector.collectCandidates(
                results, roundScoreTokens, [], scoringConcepts, 1.0,
                opts.forceLibraryMode === true, qs,
                trace, // [Э0.4 / U-8] трейс раунда параметром (в фоне — null)
            ));
        } catch (e) {
            qs.execution?.check();
            debug?.warn?.('[Ф3/HF13] раунд родителей: collectCandidates упал (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
            return null;
        }
        if (candidates.length === 0) {
            debug?.info?.('[Ф3/HF13] раунд родителей: кандидаты после скоринга/фильтров пусты');
            return null;
        }

        // [ВОЛНА 9 / DEEP-YIELD / Ф1] Второй слот рендера (после collectCandidates
        // с bodyCheck-пирамидой — чтение/парсинг .translations.md) + пауза
        // «ждать простоя» для deferred-режима (как у первого слота выше).
        await awaitSearch(qs.execution, () => opts.backgroundParentPass ? this.deferredRoundBoundaryYield(qs) : yieldToEventLoop());

        // A heading-only gate would discard combinations that appear in the
        // chapter itself. Verify candidate pages once for both the parent
        // combination and the mandatory original-query evidence.
        const specificParents = parentConcepts.filter(c => c.class === 'anatomy'
            || c.source.trim().split(/\s+/u).length > 1);
        const routeCounts = { exact: 0, specific: 0, broad: 0 };
        const highPriority: Array<{ heading: string; file: string; priority: number }> = [];
        for (const candidate of candidates) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();
            const title = stripPdfWikilinks(candidate.heading);
            const pathTitle = [...(candidate.headingChain ?? []), title].map(stripPdfWikilinks).join('\n');
            const exact = originalMainConcepts.length > 0
                && checkConceptsCoverage(title, originalMainConcepts).perConcept.some(Boolean);
            const specific = !exact && specificParents.length > 0
                && checkConceptsCoverage(pathTitle, specificParents).perConcept.some(Boolean);
            const priority = exact ? 2 : specific ? 1 : 0;
            candidate.parentRoutePriority = priority;
            routeCounts[exact ? 'exact' : specific ? 'specific' : 'broad']++;
            if (priority && highPriority.length < 12) {
                highPriority.push({ heading: title, file: candidate.filePath, priority });
                qs.execution?.diagnostics?.watchCandidate?.(
                    resultKey(candidate.filePath, candidate.heading, candidate.headingRaw),
                    { heading: title, path: candidate.filePath, stage: 'parents.route', priority },
                );
            }
        }
        qs.execution?.diagnostics?.record('parents.routes', {
            providerRows: results.length, candidates: candidates.length, parents: parentNames,
            specificParents: specificParents.map(c => c.source), tiers: routeCounts, highPriority,
        }, routeCounts);
        // Preserve anatomically specific neoplasm headings while their original
        // diagnosis is still awaiting page verification.
        const requirements = searchRequirements(concepts, originalQs);
        const originalQuery = originalQs.roleTelemetry?.tokens.map(token => token.token).join(' ') ?? '';
        const related: Candidate[] = [];
        for (const candidate of candidates) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();
            if (!isRelatedNeoplasmHeading(candidate.heading, candidate.headingChain ?? [], concepts)) continue;
            const headingQuality = assessRetrieval(candidate.heading, '', requirements, originalQuery);
            if (headingQuality.reason === 'species-conflict' || headingQuality.reason === 'opposite-direction') continue;
            candidate.relatedTopic = true;
            related.push({
                ...candidate,
                relatedTopic: true,
                queryEvidence: 'related',
                sectionText: '',
                originalBodyEvidence: undefined,
                resolvedPageProof: undefined,
                retrievalQuality: { ...headingQuality, reason: 'related-heading' },
            });
        }
        if (related.length) {
            const previous = originalQs.shelfCandidates ?? [];
            const protectedKeys = new Set(previous.filter(candidate =>
                candidate.retrievalQuality?.status === 'direct'
                || (candidate.originalBodyEvidence?.status === 'confirmed'
                    && candidate.originalBodyEvidence.current?.() === true)
                || candidate.resolvedPageProof?.current?.() === true,
            ).map(candidate => resultKey(candidate.filePath, candidate.heading, candidate.headingRaw)));
            const reserve = related.filter(candidate => !protectedKeys.has(
                resultKey(candidate.filePath, candidate.heading, candidate.headingRaw)));
            const newKeys = new Set(reserve.map(candidate => resultKey(candidate.filePath, candidate.heading, candidate.headingRaw)));
            originalQs.shelfCandidates = [...reserve, ...previous.filter(candidate =>
                !newKeys.has(resultKey(candidate.filePath, candidate.heading, candidate.headingRaw)))].slice(0, 96);
            qs.execution?.diagnostics?.record('parents.related-headings', {
                count: related.length, examples: related.slice(0, 8).map(candidate => ({
                    heading: candidate.heading, file: candidate.filePath,
                })),
            });
        }
        const verified = await this.verifyParentBodies(candidates, concepts, originalQs, opts, scoreTokens, parentConcepts);
        trace?.funnel({ parentsRoundScanned: candidates.length, parentsRoundKept: verified?.length ?? 0 });
        return verified;
    }


    private async executeSpecificParentFirst(
        api: import('./LibraryRetrieverTypes').LibraryPluginLike, parentConcepts: Concept[],
        parentNames: string[], concepts: Concept[], opts: LibraryGatherOptions,
        scoreTokens: string[], trace: TraceCollector | null, qs: QueryState,
    ): Promise<Candidate[] | null> {
        const anatomy = concepts.filter(c => c.class === 'anatomy'
            && c.terms.some(term => term.trim().split(/\s+/u).length > 1));
        if (!anatomy.length || !api.searchByTerms
            || !concepts.some(c => c.isMain && c.class === 'nosology'
                && /(?:опухол|неоплаз|новообразован|tumou?r|neoplas|cancer|malignan|аденом|карцином|adenom|carcinom)/iu
                    .test([c.source, ...(c.parents ?? []), ...c.terms].join(' ')))) return null;
        const terms = [...new Set(anatomy.flatMap(c => c.terms)
            .map(term => term.trim()).filter(term => term.split(/\s+/u).length > 1))];
        if (!terms.length) return null;
        let rows: any[];
        try {
            const result = await awaitSearchWithTimeout(qs.execution, () => api.searchByTerms!(terms), 1500);
            rows = Array.isArray(result) ? result : [];
        } catch (error) {
            qs.execution?.check();
            qs.execution?.diagnostics?.record('parents.specific-provider', { outcome: 'unavailable', error: String(error) });
            return null;
        }
        const matching: any[] = [];
        for (const row of rows) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();
            if (!row?.filePath || !Array.isArray(row.matches)) continue;
            const matches = row.matches.filter((match: any) =>
                ['heading', 'callout', 'callout-title', 'frontmatter', 'filename'].includes(match?.kind)
                && isRelatedNeoplasmHeading(
                    String(match.kind === 'frontmatter' || match.kind === 'filename'
                        ? row.noteName ?? match.label ?? '' : match.label ?? ''), [], concepts,
                ));
            if (matches.length) matching.push({ ...row, matches });
        }
        // Select one heading per source before revisiting a source so one long
        // book cannot occupy the entire early verification window.
        const selected: any[] = [];
        let count = 0;
        for (let depth = 0; count < 12; depth++) {
            let found = false;
            for (const row of matching) {
                const match = row.matches[depth];
                if (!match) continue;
                found = true;
                selected.push({ ...row, matches: [match] });
                if (++count >= 12) break;
            }
            if (!found) break;
        }
        qs.execution?.diagnostics?.record('parents.specific-provider', { outcome: 'ok', files: rows.length, selected: count });
        if (!selected.length) return null;
        const main = concepts.filter(c => isMainConcept(c)
            && !parentNames.includes(String(c.source ?? '').toLowerCase()));
        const scoringConcepts = [...parentConcepts, ...main];
        const roundQs: QueryState = {
            ...qs, trace: null, shelfCandidates: [], parentRoundConcepts: parentConcepts,
            resolvedConcepts: parentConcepts,
            plan: buildSearchPlanFromProvider(parentConcepts, () => this.host.plugin?.bodySearchCache?.getDfCorpus?.()),
        };
        const roundTokens = [...new Set([...scoreTokens, ...scoringConcepts.flatMap(c => c.terms)])];
        let candidates: Candidate[];
        try {
            candidates = await awaitSearch(qs.execution, () => this.host.collector.collectCandidates(
                selected, roundTokens, [], scoringConcepts, 1, false, roundQs, null,
            ));
        } catch (error) {
            qs.execution?.check();
            qs.execution?.diagnostics?.record('parents.specific-provider', { outcome: 'candidate-error', error: String(error) });
            return null;
        }
        candidates = parentBodyCandidates(candidates.filter(candidate => isRelatedNeoplasmHeading(
            candidate.heading, candidate.headingChain ?? [], concepts,
        )), 4);
        for (const candidate of candidates) {
            candidate.parentRoutePriority = 1;
            candidate.relatedTopic = true;
            qs.execution?.diagnostics?.watchCandidate?.(
                resultKey(candidate.filePath, candidate.heading, candidate.headingRaw),
                { heading: candidate.heading, path: candidate.filePath, stage: 'parents.specific-route', priority: 1 },
            );
        }
        if (!candidates.length) return null;
        const requirements = searchRequirements(concepts, qs);
        const query = qs.roleTelemetry?.tokens.map(token => token.token).join(' ') ?? '';
        const previous = qs.shelfCandidates ?? [];
        const previousByKey = new Map(previous.map(candidate => [
            resultKey(candidate.filePath, candidate.heading, candidate.headingRaw), candidate,
        ]));
        const reserve: Candidate[] = [];
        for (const candidate of candidates) {
            const key = resultKey(candidate.filePath, candidate.heading, candidate.headingRaw);
            const old = previousByKey.get(key);
            if (old?.retrievalQuality?.status === 'direct'
                || (old?.originalBodyEvidence?.status === 'confirmed'
                    && old.originalBodyEvidence.current?.() === true)
                || old?.resolvedPageProof?.current?.() === true) continue;
            const quality = assessRetrieval(candidate.heading, '', requirements, query);
            if (quality.reason === 'species-conflict' || quality.reason === 'opposite-direction') continue;
            reserve.push({ ...candidate, queryEvidence: 'related', relatedTopic: true, sectionText: '',
                originalBodyEvidence: undefined, resolvedPageProof: undefined,
                retrievalQuality: { ...quality, reason: 'related-heading' } });
        }
        const keys = new Set(reserve.map(candidate => resultKey(candidate.filePath, candidate.heading, candidate.headingRaw)));
        qs.shelfCandidates = [...reserve, ...previous.filter(candidate =>
            !keys.has(resultKey(candidate.filePath, candidate.heading, candidate.headingRaw)))].slice(0, 96);
        const previousIncomplete = qs.searchIncomplete;
        const previousContinuation = qs.parentBodyContinuation;
        const verified = await this.verifyParentBodies(candidates, concepts, qs,
            { ...opts, deferredExtendedPass: true }, scoreTokens, parentConcepts, 4);
        const direct = (verified ?? []).filter(candidate => {
            const proof = candidate.originalBodyEvidence;
            if (proof?.status !== 'confirmed' || proof.current?.() !== true || !proof.pages.length) return false;
            const pages = proof.pages.map(page => ({ page: page.page, text: page.snippet }));
            const quality = assessRetrieval(candidate.heading, pages.map(page => page.text).join('\n\n'),
                requirements, query, { pages, chapter: { from: proof.from, to: proof.to, verified: true } });
            if (quality.status !== 'direct') return false;
            candidate.retrievalQuality = quality;
            return true;
        });
        if (!direct.length) {
            qs.parentBodyContinuation = previousContinuation;
            qs.searchIncomplete = previousIncomplete;
            return null;
        }

        let scopedContinuation = qs.parentBodyContinuation;
        let broadContinuation: QueryState['parentBodyContinuation'];
        let scopedIncomplete = scopedContinuation?.getIncomplete?.();
        let broadIncomplete: QueryState['searchIncomplete'];
        let broadStarted = false;
        const broadOpts = { ...opts, backgroundParentPass: true };
        const continuation: NonNullable<QueryState['parentBodyContinuation']> = {
            concepts, opts, scoreTokens,
            hasPending: () => !broadStarted || scopedContinuation?.hasPending?.() === true
                || broadContinuation?.hasPending?.() === true,
            getIncomplete: () => mergeSearchIncomplete(
                scopedIncomplete,
                !broadStarted ? { reason: 'parent-incomplete', total: 1, remaining: 1 } : broadIncomplete,
            ),
            resume: async options => {
                const execution = options?.execution ?? qs.execution;
                execution?.check();
                if (scopedContinuation?.hasPending?.()) {
                    const next = await scopedContinuation.resume(options);
                    scopedIncomplete = scopedContinuation.getIncomplete?.();
                    if (!scopedContinuation.hasPending?.()) scopedContinuation = undefined;
                    return next;
                }
                if (!broadStarted) {
                    const backgroundQs: QueryState = {
                        ...qs, execution, parentBodyContinuation: undefined,
                        searchIncomplete: removeIncompleteReasons(qs.searchIncomplete, ['parent-incomplete']),
                    };
                    const next = await this.executeParentsConceptRound(
                        concepts, broadOpts, scoreTokens, null, backgroundQs,
                    );
                    execution?.check();
                    broadContinuation = backgroundQs.parentBodyContinuation;
                    broadIncomplete = backgroundQs.searchIncomplete;
                    broadStarted = true;
                    if (qs.shelfCandidates && backgroundQs.shelfCandidates) {
                        qs.shelfCandidates.splice(0, qs.shelfCandidates.length, ...backgroundQs.shelfCandidates);
                    } else {
                        qs.shelfCandidates = backgroundQs.shelfCandidates;
                    }
                    qs.searchIncomplete = backgroundQs.searchIncomplete;
                    return next;
                }
                const next = await broadContinuation?.resume(options) ?? null;
                if (broadContinuation?.getIncomplete) {
                    broadIncomplete = mergeSearchIncomplete(
                        removeIncompleteReasons(broadIncomplete, ['parent-incomplete']), broadContinuation.getIncomplete(),
                    );
                }
                if (!broadContinuation?.hasPending?.()) broadContinuation = undefined;
                return next;
            },
        };
        qs.parentBodyContinuation = continuation;
        qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'parent-incomplete', total: 1, remaining: 1 });
        trace?.funnel({ specificParentCandidates: candidates.length, specificParentConfirmed: direct.length });
        return direct;
    }

    /** Parents retrieve candidates; only original-query body evidence admits them. */
    private async verifyParentBodies(candidates: Candidate[], concepts: Concept[], qs: QueryState,
        opts: LibraryGatherOptions = {}, scoreTokens: string[] = [],
        parentConcepts?: Concept[], foregroundMaxTurns?: number,
    ): Promise<Candidate[] | null> {
        if (candidates.length) qs.execution?.reportProgress?.('proof');
        return verifyParentBodyCandidates(this.host, candidates, concepts, qs,
            (background, execution) => background ? this.deferredRoundBoundaryYield({ ...qs, execution })
                : execution?.yield() ?? Promise.resolve(), opts, scoreTokens, parentConcepts, foregroundMaxTurns);
    }

    public async runExtendedPass(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        reason: string,
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<Candidate[] | null> {
        qs.execution?.check();
        const debug = DebugLogger.lib;
        // Анти-двойной-запуск: один расширенный пасс на запрос (инвариант G3-д).
        if (qs.extendedPassTried) {
            debug?.debug?.('[Ф3] runExtendedPass: уже пробовали в этом запросе — пропуск', { reason });
            return null;
        }
        qs.extendedPassTried = true;
        qs.trace?.pass('explosion'); // [PHASE 0 / G0] счётчик (инвариант: ≤1/запрос)
        // [HOTFIX-11] Вся логика — в ядре без query-state (trace передаётся
        // параметром, чтобы фоновый проход не трогал qs.trace).
        return this.runExtendedPassCore(concepts, opts, bundle, scoreTokens, reason, qs.trace, qs);
    }


    /**
     * [HOTFIX-11] Ядро расширенного пасса БЕЗ query-state: не трогает
     * _extendedPassTried и читает trace ТОЛЬКО из параметра. Безопасно для
     * фонового вызова (runDeferredExtendedPass): параллельный/следующий
     * запрос не пострадает от гонок по _trace/_extendedPassTried; se() вне
     * активного запроса честно резолвит текущие настройки, queryDomains()
     * пересчитывает домены из концептов (чистая функция).
     *
     * [HOTFIX-13 / PARENTS-AS-CONCEPTS] evidenceCtx — ЯВНЫЙ контекст запроса
     * для фонового раунда родителей (юниты порядка + непокрытые токены:
     * instance-поля уже сброшены finally). Sync-путь (0-кандидатный каскад)
     * передаёт undefined → collectBuildOneCandidate читает instance-поля
     * активного запроса (как прежде).
     */
    private async runExtendedPassCore(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        reason: string,
        trace: TraceCollector | null,
        qs: QueryState, // [Э3.1] состояние запроса (поглотило evidenceCtx)
    ): Promise<Candidate[] | null> {
        qs.execution?.check();
        const debug = DebugLogger.lib;

        // [Ф3 / III.4.7] Tier-6 гейт: все главные концепты — низконадёжные якоря
        // → расширенный пасс по шумовому слову не оправдан. ИСКЛЮЧЕНИЕ —
        // концепты со словарными parents (по определению не шумовые).
        const hasDictionaryParents = concepts.some(c =>
            isMainConcept(c) && c.parents && c.parents.length > 0);
        const lowConfidence = isLowConfidenceMainAnchor(concepts);
        if (lowConfidence && !hasDictionaryParents && !opts.forceBodySearch) {
            debug?.info?.('[Ф3] runExtendedPass: SKIPPED (low-confidence anchor, нет словарных parents)', { reason });
            return null;
        }

        // [HOTFIX-13 / PARENTS-AS-CONCEPTS] Флаг ON → родители main-концептов
        // становятся ПОЛНОЦЕННЫМИ концептами нового раунда: полный цикл поиска
        // (multi-pass + Phase 2 re-rank + все бусты + coverageFilter) с
        // проверкой сочетаний и обязательных исходных концептов в главе.
        // Прежний заголовочный скан (executeChapterExplosion
        // с формулой 50+30p+15b) остаётся каналом отката (флаг OFF).
        // [ВОЛНА 10 / DOMAIN-R2] explosion-канал раунда 2 (skipParentsRound,
        // волна 9) удалён: раунд 2 теперь — доменный проход по ОРИГИНАЛЬНЫМ
        // концептам (runDeferredDomainRound), ядро снова безусловно
        // одноканальное — как до волны 9.
        if (qs.se.parentsAsConcepts === true) {
            const parentCandidates = await awaitSearch(qs.execution, () => this.executeParentsConceptRound(
                concepts, opts, scoreTokens, trace, qs,
            ));
            trace?.funnel({ parentsRoundCandidates: parentCandidates?.length ?? 0 });
            if (parentCandidates && parentCandidates.length > 0) {
                debug?.info?.('[Ф3/HF13] раунд родителей: кандидаты найдены (полный цикл концептов)', {
                    reason, count: parentCandidates.length,
                    top: parentCandidates.slice(0, 5).map(c => ({
                        heading: c.heading.slice(0, 50),
                        score: Math.round(c.score),
                        parentsMatched: (c as any)._parentRoundMatched ?? 0,
                    })),
                });
                return parentCandidates;
            }
            // Раунд родителей пуст → chain продолжает в domain/body
            // (пост-hoc thematic/kind-блоки ниже неприменимы: кандидатов нет).
            debug?.info?.('[Ф3/HF13] раунд родителей: расширений не найдено → цепочка идёт в domain/body', { reason });
            return null;
        }

        // Domain membership controls ordering and the shelf label, never the
        // set of outlines searched. One verifier also preserves continuation.
        const domainOutlinePaths = new Set<string>();
        const domains = this.host.intake.queryDomains(qs, concepts);
        if (qs.se.domainPriorityMode === true && domains.length > 0) {
            try {
                for (const d of domains) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    try {
                        const chapters = await awaitSearch(qs.execution, () => this.host.domainIndex.getDomainChapters(d));
                        for (const ch of chapters) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();
                            domainOutlinePaths.add(ch);
                        }
                    } catch { qs.execution?.check(); /* skip domain */ }
                }
            } catch (e) {
                qs.execution?.check();
                DebugLogger.lib?.debug?.('[Ф4/E6] domain-scoped под-пасс error (non-fatal)', {
                    error: e instanceof Error ? e.message : String(e),
                });
            }
        }
        const candidates = await awaitSearch(qs.execution, () => this.executeChapterExplosion(
            concepts, opts, bundle, scoreTokens, qs,
            domainOutlinePaths.size ? { priorityFiles: domainOutlinePaths } : undefined,
        ));
        for (const candidate of candidates ?? []) {
            if (domainOutlinePaths.has(candidate.filePath)) candidate.domainPriority = true;
        }
        trace?.funnel({ explosionCandidates: candidates?.length ?? 0 });

        if (!candidates || candidates.length === 0) return null;
        // [Ф3 / III.4.8] thematicBoost для кандидатов расширенного пасса —
        // composition тем же matchBookTags-механизмом, что и library-каскад
        // (G-а: у кандидатов есть filePath — теги книги тем же кешом чтения).
        // Сбор mainClasses/domainTags — в точности паттерн collectCandidates
        // (getEffectiveDomainTags уважает settings.customDomainTagMapping).
        try {
            const mainClasses = [...new Set(
                concepts.filter(isMainConcept).map(c => c.class),
            )];
            const customDomainTagMapping = (this.host.plugin as any)?.settings?.customDomainTagMapping;
            const domainKeys = new Set<string>();
            for (const c of concepts) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                if (!isMainConcept(c) || !c.domain) continue;
                const domains = Array.isArray(c.domain) ? c.domain : [c.domain];
                for (const d of domains) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();
                    if (d) domainKeys.add(d);
                }
            }
            const domainTags: string[] = [];
            for (const d of domainKeys) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const tags = getEffectiveDomainTags(
                    d, this.host.aliasState?.domainRegistry, customDomainTagMapping,
                );
                for (const t of tags) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();
                    domainTags.push(t);
                }
            }
            if (mainClasses.length > 0 || domainTags.length > 0) {
                const settings = (this.host.plugin as any).settings;
                // [THEMATIC-V2] Тот же resolveThematicBoostConfig, что и в
                // collectBuildOneCandidate — единая composition class/domain/both
                // (абсолютные множители + кап domainBoostCap при domainPriorityMode).
                const tbc = resolveThematicBoostConfig(settings, qs.se);
                if (tbc.enabled) {
                    for (const c of candidates) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        const bookTags = this.host.readTagsByPath(c.filePath);
                        if (bookTags.length === 0) continue;
                        const result = matchBookTags(
                            bookTags, mainClasses,
                            settings?.customClassTagMapping,
                            domainTags.length > 0 ? domainTags : undefined,
                        );
                        if (!result.matched) continue;
                        const thematicBoost = computeThematicBoostByKind(tbc, result.matchKind);
                        if (thematicBoost > 1.0) {
                            c.score = c.score * thematicBoost;
                            (c as any)._thematicBoosted = true;
                            (c as Candidate & ScoredCandidateData).thematicBoost = thematicBoost;
                            debug?.debug?.('[Ф3] extended-pass: thematic boost', {
                                heading: c.heading.slice(0, 50), matchKind: result.matchKind, boost: thematicBoost,
                            });
                        }
                    }
                }
            }
        } catch (e) {
            qs.execution?.check();
            debug?.debug?.('[Ф3] extended-pass: thematic boost error (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
            });
        }

        // [Ф2-интеграция] kind для extended-кандидатов — тем же kind-кешом.
        if (qs.se.kindAwareCollection === true) {
            const uniquePaths = [...new Set(candidates.map(c => c.filePath))];
            await awaitSearch(qs.execution, () => Promise.all(uniquePaths.map(async p => {
                try { await awaitSearch(qs.execution, () => this.host.resolveFileKindCached(p, null, 0)); }
                catch { qs.execution?.check(); /* non-fatal */ }
            })));
            for (const c of candidates) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();
                c.kind = this.host.kindCache.get(c.filePath)?.kind;
            }
        }

        // [Э2.4 / волна 2 — C-1] Explosion-кандидаты нормализуются НА ВЫХОДЕ
        // продюсера (best партии = 100, floor 0.01, rawScore-стэш R11 — сырая
        // формула 50+30p+15b / verificationScore×thematic сохранена) — ДО
        // слияния с каскадными (merge в filterAndFallbackCandidates, ветка
        // earlyCandidates) и до сортировки. Раньше сырые 40–150 шли в полку
        // как есть: непроверенный single-parent (сырой 65) обгонял честного
        // каскадного (нормализованный 50) — баг C-1, латентный при дефолтах
        // (parents-раунд), активный в канале отклика parentsAsConcepts=OFF.
        // ТОЧКА ВЫБРАНА ЗДЕСЬ, а не на входе слияния: parents-раунд (дефолт)
        // выходит ранним return выше и уже нормализован ПОЛНЫМ циклом
        // collectCandidates, причём ПОСЛЕ фильтра сочетания (executeParents-
        // ConceptRound шаг 4) лучший партии мог быть отфильтрован → best < 100,
        // и нормализация на входе слияния меняла бы их скоры → дефолт-регрессия.
        // Сюда попадают ТОЛЬКО explosion-кандидаты (E6/общий скан + thematic).
        finalizeShelfScores(candidates, 'explosion', { stashRawScore: true });
        debug?.info?.('[Ф3] runExtendedPass: кандидаты найдены', {
            reason, count: candidates.length,
        });
        return candidates;
    }


    /**
     * [Ф3 / III.4.3] Query-level цепочка: расширенный пасс → domain → body.
     * Вызывается из ТРЁХ точек (шаг [3], filterAndFallback, вход gatherDeep).
     *
     * @param o.baselineExplosion — флаг OFF: воспроизводить базовый explosion-
     *        блок filterAndFallback (сегодняшнее поведение). Шаг [3] в базовой
     *        линии explosion НЕ запускал — поэтому там false.
     */
    public async runQueryFallbackChain(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        reason: string,
        qs: QueryState, // [Э3.1] состояние запроса
        o: { baselineExplosion?: boolean } = {},
    ): Promise<{ extendedCandidates: Candidate[]; bodyBundle: LibraryBundle | null }> {
        qs.execution?.check();
        const debug = DebugLogger.lib;
        // [W3 / B2 — OVERHAUL v3] Topics-pass — ПЕРВАЯ ступень цепочки, ДО
        // explosion/parents: O(1)-лукапы eager-индекса (topicPages v5) по
        // исходным термам запроса вместо full-vault скана. Решение владельца
        // D3: «давай их смотреть как первый rescue-шаг до explosion, в т.ч.
        // для несловарных терминов». Гейт жёстче B1 (кандидат создаётся с нуля):
        // полная фраза / конъюнкция uncovered+main / словарный терм с
        // корпус-фреквенсией ≤ TOPICS_PASS_MAX_FILES (антишум «прогноз»-класса).
        //
        // [REGRESSION-FIX v3.1 / TOPICS-SHORT-CIRCUIT] Прежняя семантика
        // «нашёл ≥1 кандидата → explosion и body-fallback пропущены» — регрессия
        // против v2 для запросов БЕЗ словарных parents («острая задержка мочи
        // кошка»: main-фразы нет в заголовках outline, Phase1 → 0 кандидатов;
        // topics-pass находит 1-2 строки карты → explosion/parents (пусто без
        // parents) И domain/body-fallback (в v2 давали rich body-полку) не
        // запускались вовсе → полка из 1-2 записей). Теперь topics-pass
        // «выигрывает» (explosion пропускается) ТОЛЬКО при достаточной полке —
        // тот же порог, что у фоновой подгрузки (extendedPassMinCandidates);
        // ниже порога его кандидаты идут в мердж, а цепочка продолжается
        // (parents/explosion → domain/body) — v2-семантика восстановлена.
        let topicsMerge: Candidate[] = [];
        // A small anatomy-specific lookup can establish a supported source
        // before the corpus-wide topic scan. Both B2 and the broad parent round
        // remain scheduled behind the returned foreground result.
        if (qs.se.unifiedExtendedPass === true && qs.se.parentsAsConcepts === true
            && qs.exhaustiveCoverage && !qs.parentBodyFullPass && !qs.extendedPassTried
            && !qs.specificParentTried && (opts.deferredExtendedPass ?? qs.se.deferredExtendedPass) === true
            && !opts.forceBook && !opts.forceLibraryMode && !opts.backgroundParentPass) {
            const api = this.host.libraryApi();
            if (api?.searchByTerms) {
                qs.specificParentTried = true;
                const { parentConcepts, parentNames } =
                    buildParentRoundConcepts(concepts, this.host.aliasState, this.host.classifierCache);
                if (parentConcepts.length) {
                    qs.execution?.reportProgress?.('related');
                    const early = await this.executeSpecificParentFirst(
                        api, parentConcepts, parentNames, concepts, opts, scoreTokens, qs.trace, qs,
                    );
                    if (early?.length && qs.parentBodyContinuation) {
                        qs.extendedPassTried = true;
                        if (qs.se.topicsPass !== false && (qs as any).topicsPassTried !== true) {
                            qs.deferredTopicsPending = true;
                            qs.execution?.diagnostics?.record('topics.deferred', { reason: 'specific-parent-confirmed' });
                        }
                        return { extendedCandidates: early, bodyBundle: null };
                    }
                }
            }
        }
        // [FIX P2-11 / OVERHAUL] Гейт unifiedExtendedPass: topics-pass — часть
        // НОВОЙ топологии. Прежде при unifiedExtendedPass=OFF (заявлено:
        // «OFF: прежняя семантика executeChapterExplosion… канал отката
        // дословно», инвариант обратимости G/I7-1) topics-pass всё равно
        // исполнялся с порогом 1 и ЗАВЕРШАЛ цепочку на своих кандидатах —
        // легаси explosion-блок был достижим только при пустом topics-пассе:
        // пользователь при OFF получал третью топологию, не совпадающую ни с
        // новой, ни со старой семантикой. Теперь OFF → топики не запускаются
        // вовсе (сразу explosion-блок), ON → прежнее поведение.
        if (!opts.forceLibraryMode && qs.se.unifiedExtendedPass === true
            && concepts.length >= 1
            && qs.se.topicsPass !== false && (qs as any).topicsPassTried !== true) {
            (qs as any).topicsPassTried = true; // анти-двойной-запуск (как extendedPassTried)
            const foundTopics = await awaitSearch(qs.execution, () => this.executeTopicsPass(concepts, qs, opts.forceBook));
            const topicCandidates = opts.forceBook ? foundTopics?.filter(c => c.filePath === opts.forceBook) : foundTopics;
            qs.trace?.pass('topicsPass');
            qs.trace?.funnel({ topicsPassCandidates: topicCandidates?.length ?? 0 });
            // Порог достаточности: unifiedExtendedPass=ON → extendedPassMinCandidates
            // (симметрия с deferred-полкой maybeLaunchDeferredExtendedPass); OFF → 1
            // (базовая семантика триггера «0-only» — поведение OFF не меняется).
            const topicsMinHits = qs.se.unifiedExtendedPass === true
                ? Math.max(1, Math.round(qs.se.extendedPassMinCandidates))
                : 1;
            if (topicCandidates?.length) {
                const proofStart = Date.now();
                await verifyCandidatePages(this.host, topicCandidates, concepts, qs);
                const verified = topicCandidates.filter(candidate => candidate.retrievalQuality?.status === 'direct');
                qs.execution?.diagnostics?.record('topics.proof', {
                    candidates: topicCandidates.length, verified: verified.length,
                    threshold: topicsMinHits, readLimit: CANDIDATE_PAGE_READ_LIMIT,
                    elapsedMs: Date.now() - proofStart,
                });
                if (supportedResultCount(verified) >= topicsMinHits && topicsPassCoversMain(concepts, verified)) {
                    qs.trace?.pass('topicsPassWon');
                    finalizeShelfScores(topicCandidates, 'explosion', { stashRawScore: true });
                    debug?.info?.('[W3/B2] topics-pass: кандидатов достаточно (explosion пропущен)', {
                        reason, count: topicCandidates.length, minHits: topicsMinHits,
                        top: topicCandidates.slice(0, 3).map(c => c.heading.slice(0, 50)),
                    });
                    return { extendedCandidates: topicCandidates, bodyBundle: null };
                }
                qs.trace?.funnel({ topicsPassMainGate: 1 });
                debug?.info?.('[W3/B2] topics-pass: подтверждённых источников недостаточно — поиск продолжается', {
                    reason, count: topicCandidates.length, verified: verified.length, minHits: topicsMinHits,
                    mains: concepts.filter(c => c.isMain === true).map(c => c.source?.slice(0, 40)),
                    top: topicCandidates.slice(0, 3).map(c => c.heading.slice(0, 50)),
                });
            }
            topicsMerge = topicCandidates ?? [];
            // [FIX P3-24 / OVERHAUL] Нормализация topics-партии ДО всех мерджей:
            // прежде сырые скоры (70/68/62/52 + 4×хиты кап +16) попадали в
            // нормализованные [0.01,100] партии (unified-мердж с extended,
            // body-полка, last-resort) — смешение шкал искажало порядок
            // слияния (инвариант Э2/C-1 «единая шкала до слияния»). Won-ветка
            // выше финализирует свою копию; last-resort ниже — БЕЗ повторной
            // финализации: партия уже нормализована этим вызовом (KC-2 —
            // один вызов на партию; финализатор идемпотентен, но повтор
            // не нужен и удалён в P0-c).
            if (topicsMerge.length > 0) {
                finalizeShelfScores(topicsMerge, 'explosion', { stashRawScore: true });
            }
            if (topicsMerge.length > 0) {
                debug?.info?.('[W3/B2] topics-pass: кандидаты сохраняются, поиск продолжается', {
                    reason, count: topicsMerge.length, minHits: topicsMinHits,
                });
            }
        }
        const unified = qs.se.unifiedExtendedPass === true;
        if (unified && !opts.forceLibraryMode && concepts.length >= 1) {
            // (1) Расширенный пасс — унифицированная семантика (анти-двойной-запуск
            // внутри runExtendedPass через _extendedPassTried).
            const extended = await awaitSearch(qs.execution, () => this.runExtendedPass(concepts, opts, bundle, scoreTokens, reason, qs));
            if (extended && extended.length > 0) {
                // [REGRESSION-FIX v3.1] Мердж topics + extended: recall обоих
                // каналов, дедуп по (filePath, heading) — выживший сохраняет
                // mapRescuePages дубликата (page-focus при переключении главы).
                const merged = mergeExtendedCandidates(extended, topicsMerge);
                return { extendedCandidates: merged, bodyBundle: null };
            }
        } else if (!unified && o.baselineExplosion === true && !opts.forceLibraryMode
            && concepts.length >= 1 && !qs.extendedPassTried) {
            // (1-legacy) Флаг OFF → базовый explosion-блок filterAndFallback
            // (Док. 5, III.4.3: «сегодняшний блок explosion + body сливаются в
            // один вызов цепи» — при OFF воспроизводим его дословно).
            qs.extendedPassTried = true;
            qs.trace?.pass('explosion'); // [PHASE 0 / G0] счётчик пассов
            const explosionCandidates = await awaitSearch(qs.execution, () => this.executeChapterExplosion(concepts, opts, bundle, scoreTokens, qs));
            qs.trace?.funnel({ explosionCandidates: explosionCandidates?.length ?? 0 }); // [PHASE 0 / G0]
            if (explosionCandidates && explosionCandidates.length > 0) {
                // [Э2.4 / C-1] Legacy-explosion (unifiedExtendedPass=OFF) — та же
                // нормализация на выходе продюсера, что и в едином пути
                // (runExtendedPassCore): raw 50+30p+15b → [0.01, 100] до слияния.
                // [REGRESSION-FIX v3.1] topics-кандидаты мерджатся ДО нормализации
                // (единая шкала батча; при OFF порог topicsMinHits=1 — мердж
                // практически не встречается, симметрия сохранена).
                const mergedLegacy = explosionCandidates.length > 0 && topicsMerge.length > 0
                    ? mergeExtendedCandidates(explosionCandidates, topicsMerge)
                    : explosionCandidates;
                finalizeShelfScores(mergedLegacy, 'explosion', { stashRawScore: true });
                return { extendedCandidates: mergedLegacy, bodyBundle: null };
            }
        }
        // (2) Domain → body (прежняя семантика до Ф4).
        debug?.debug?.('[Ф3] runQueryFallbackChain: расширенный пасс пуст/выключен → domain/body', { reason });
        const bodyBundle = await awaitSearch(qs.execution, () => this.tryDomainThenBodyFallback(concepts, opts, bundle, scoreTokens, qs));
        if (bodyBundle && topicsMerge.length > 0 && bodyBundle.cursor?.shelf) {
            // [REGRESSION-FIX v3.1] Body-бандл победил (v2-семантика для
            // parentless-mains), но topics-главы не теряем: конверсия в записи
            // полки (тот же паттерн, что у фоновой подгрузки) + дедуп + бейджи.
            try {
                const newEntries = this.buildDeferredShelfEntries(topicsMerge, scoreTokens, bodyBundle.cursor.shelf, false, searchRequirements(concepts, qs), qs.roleTelemetry?.tokens.map(t => t.token).join(' '));
                if (newEntries.length > 0) {
                    try { await awaitSearch(qs.execution, () => this.host.shelfAssembly.preResolveShelfTranslations(newEntries)); } catch { qs.execution?.check(); /* non-fatal */ }
                    bodyBundle.cursor.shelf.push(...newEntries);
                    debug?.info?.('[W3/B2] topics-pass: главы добавлены в body-полку', {
                        added: newEntries.length,
                        shelfCount: bodyBundle.cursor.shelf.length,
                        top: newEntries.slice(0, 3).map(e => e.heading.slice(0, 50)),
                    });
                }
            } catch (e) {
                qs.execution?.check();
                debug?.debug?.('[W3/B2] topics→body-shelf мердж упал (non-fatal)', {
                    error: e instanceof Error ? e.message : String(e),
                });
            }
        }
        if (bodyBundle) return { extendedCandidates: [], bodyBundle };
        if (topicsMerge.length > 0) {
            // Body пуст — topics-кандидаты лучше честного нуля (v2 здесь
            // возвращал пусто; канал — те же map-строки, что и в победной ветке).
            // [KC-2 / P0-c] Повторный вызов finalizeShelfScores УДАЛЁН: партия
            // уже нормализована на normalize-before-merge выше — двойная
            // финализация давала 100/rawMax×100 = 142,86 > 100 (E8/T1,
            // инвариант 1). Трейс last-resort сохранён.
            qs.trace?.pass('topicsPassLastResort');
            return { extendedCandidates: topicsMerge, bodyBundle: null };
        }
        return { extendedCandidates: [], bodyBundle: null };
    }

    // =========================================================================
    // [W3 / B2 — OVERHAUL v3] Topics-pass: recall по строкам карты глав.
    //
    // Класс запросов: терм отсутствует в заголовках outline (Phase1 слепа),
    // но живёт как СЕКЦИЯ внутри главы — «катаген» (дерматопатология, раздел
    // волосяного фолликула), «солидная карцинома» (подзаголовок классификации).
    // Источник — eager-индекс topicPages (BodySearchCache v5).
    // [S2-D / KM-5 — fix] ЧЕСТНЫЙ комментарий (прежде обещал «O(1)-лукапы…
    // вместо full-vault скана» — ложь): это ПОЛНЫЙ скан topicPages всех
    // файлов кеша (файлы × страницы × строки), С УСТУПКАМИ потоку —
    // yieldToEventLoop каждые 8 файлов (100 файлов × тысячи topic-строк =
    // секунды блокировки без уступок). Аккумуляторы hits/freqByKey локальны
    // итерации файла — вставка yield чиста, результаты идентичны.
    // Телеметрия: topicsScanFiles / topicsScanMs (mark/measure).
    //
    // Ключи (по убыванию специфичности):
    //   0 — multi-word фразы main-концептов (все слова в ОДНОЙ строке);
    //   1 — конъюнкция uncovered + main-стем в ОДНОЙ строке (T1-семантика);
    //   2 — однословный main-терм ≥5 симв. (корpus-фреквенсия ≤ MAX_FILES);
    //   3 — словарный терм не-main концепта (subsubject/anatomy/procedure,
    //       ≥5 симв., corpus-фреквенсия ≤ MAX_FILES) — канал катагена.
    // Несловарные uncovered-токины участвуют ТОЛЬКО в ключе 1 (конъюнкция) —
    // одиночное редкое слово без main не создаёт кандидата (антишум).
    //
    // Хит → resolveOutlineChapterForPdfPage → кандидат (литерал как у
    // explosion-кандидатов: matchKind 'heading', parentCandidate НЕ ставится);
    // mapRescuePages = страница хита (page-focus в deep). Сырой скор
    // 70/68/62/52 + 4×(строки-хиты) кап +16 — нормализация единая
    // (finalizeShelfScores 'explosion', вызов — в runQueryFallbackChain).
    // =========================================================================

    private async executeTopicsPass(
        concepts: Concept[],
        qs: QueryState, // [Э3.1] состояние запроса
        requestedOutline: string | undefined = qs.forceBook,
    ): Promise<Candidate[] | null> {
        qs.execution?.check();
        const debug = DebugLogger.lib;
        const bodySearchCache = (this.host.plugin as any).bodySearchCache;
        if (!bodySearchCache || typeof bodySearchCache.get !== 'function') return null;
        try {
            if (!(bodySearchCache as any).cache) await awaitSearch(qs.execution, () => (bodySearchCache as any).load());
        } catch { qs.execution?.check(); return null; }
        const cacheData = (bodySearchCache as any).cache as
            { files: Map<string, { pdfPath?: string | null; topicPages?: Map<string, string[]>; pillStems?: Map<string, string[]> }> } | null;
        if (!cacheData?.files || cacheData.files.size === 0) return null;

        qs.execution?.reportProgress?.('related');

        // ── Ключи (pure-хелпер TextUtils — единая логика с гейт-скриптом W3) ──
        const keys = buildTopicsPassKeys(concepts as any, qs.uncoveredTokens ?? []);
        const anatomy = concepts.filter(c => c.class === 'anatomy' && !c.isMain && !c.isPhraseFragment
            && c.terms.some(term => /\s/u.test(term.trim())));
        const contextTerms = anatomy.length && keys.uncovered.length && concepts.filter(c => c.isMain).length === 1
            ? buildMapRescueQueryPack(concepts, keys.uncovered).mainStems : [];
        if (keys.mainPhrases.length === 0 && keys.mainTerms.length === 0 && keys.dictTerms.length === 0) {
            return null; // ключей нет (напр. только species/generic)
        }

        // ── [Ф2a / Р2-1] dfCorpus-префильтр однословных ключей 2/3 ──────
        // Лукап агрегата вместо скана строк карты: экстремально частые
        // термы («дозировка»-класс) срезаются ДО прохода по topicPages. Все
        // ключи ушли и фраз нет → ранний выход БЕЗ скана корпуса (самый
        // дорогой скрытый проход — по строкам карты всех файлов — не
        // запускается вовсе). Fail-open: нет dfCorpus/ключ вне индекса —
        // ключ остаётся (префильтр только сужает, не расширяет).
        const dfc = typeof bodySearchCache.getDfCorpus === 'function'
            ? bodySearchCache.getDfCorpus() : null;
        if (dfc && dfc.corpusPages > 0) {
            const before = keys.mainTerms.length + keys.dictTerms.length;
            keys.mainTerms = keys.mainTerms.filter(t =>
                topicsPassDfRatio(t, dfc.df, dfc.corpusPages) <= TOPICS_PASS_DF_MAX_RATIO);
            keys.dictTerms = keys.dictTerms.filter(t =>
                topicsPassDfRatio(t, dfc.df, dfc.corpusPages) <= TOPICS_PASS_DF_MAX_RATIO);
            const after = keys.mainTerms.length + keys.dictTerms.length;
            if (after < before) {
                debug?.debug?.('[Ф2a] topics-pass: dfCorpus-префильтр ключей 2/3', {
                    before, after,
                    corpusPages: dfc.corpusPages,
                });
            }
            if (keys.mainPhrases.length === 0 && keys.mainTerms.length === 0 && keys.dictTerms.length === 0) {
                debug?.info?.('[Ф2a] topics-pass: все ключи за dfCorpus-порогом — скан корпуса не нужен', {});
                return null;
            }
        }

        // ── Скан корпуса (один проход по topicPages; матчинг — pure-хелпер) ──
        type PassKeyType = Exclude<TopicsPassKeyType, -1>;
        interface TopicHit {
            keyType: PassKeyType;
            key: string;
            transPath: string;
            pdfPath: string;
            page: number;
            contextual?: boolean;
        }
        const hits: TopicHit[] = [];
        // Антишум-статистика на ключ: файлы + ХИТЫ ([FIX v3.2] хиты режут
        // концентрированный шум «Дозировка»-класса: 40 секций в ОДНОМ
        // формуляре проходили файловый лимит насквозь).
        const freqByKey = new Map<string, TopicsPassKeyFrequency>();
        // [S2-D / KM-5 — fix] Телеметрия скана: файлы/мс + уступки потоку.
        const tScan = qs.trace && typeof qs.trace.mark === 'function' ? qs.trace.mark() : undefined;
        const tScanStart = Date.now();
        let scanFiles = 0;
        let scanYield = 0;
        const allowedPaths = qs.translationPaths?.();
        for (const [transPath, entry] of cacheData.files) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();
            if (allowedPaths && !allowedPaths.has(transPath)) continue;

            // [S2-D / KM-5] Уступка главному потоку каждые 8 файлов (образец —
            // resolveYield в :resolve-цикле ниже): без неё 100-файловый корпус
            // блокирует поток на секунды внутри fallback-цепочки. Результаты
            // идентичны — аккумуляторы hits/freqByKey локальны итерации файла.
            if (++scanYield % 8 === 0) await awaitSearch(qs.execution, () => yieldToEventLoop());
            const topicPages = entry?.topicPages;
            if (!topicPages || typeof topicPages.get !== 'function') continue;
            const pdfPath = String(entry?.pdfPath ?? '');
            if (!pdfPath) continue; // без frontmatter-пути резолв outline невозможен
            scanFiles++;
            // [Ф2a / Р1-2] Стем-основы строк карты — из индекса pillStems (v6):
            // лукап по lowercase(строке пилюли), БЕЗ счёта на лету. v5-запись
            // (до ребилда) — undefined у всех строк: К1 работает легаси.
            const pillStems = entry?.pillStems;
            for (const [pageStr, lines] of topicPages) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const page = parseInt(pageStr, 10);
                if (!Number.isFinite(page)) continue;
                for (const rawLine of lines ?? []) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    const line = String(rawLine).toLowerCase();
                    if (!line) continue;
                    const stems = pillStems?.get(line);
                    let keyType = matchTopicLineForPass(line, keys, stems);
                    const contextTerm = keyType === -1 && keys.uncovered.every(token => wbContainsStemLoose(line, token))
                        ? contextTerms.find(term => mapStemContains(line, term, stems)) : undefined;
                    if (contextTerm) keyType = 3;
                    if (keyType === -1) continue;
                    const passKeyType = keyType as Exclude<TopicsPassKeyType, -1>;
                    // Имя ключа для антишум-гейта: конкретный терм или класс ключа.
                    const keyName = contextTerm ? `context:${contextTerm}` : keyType === 0 ? 'phrase'
                        : keyType === 1 ? 'T1'
                            : keyType === 2 ? 'main'
                                : (keys.dictTerms.find(dt => wbContainsStem(line, dt)) ?? 'dict');
                    hits.push({ keyType: passKeyType, key: keyName, transPath, pdfPath, page, contextual: !!contextTerm });
                    if (keyType === 2 || keyType === 3) {
                        const freq = freqByKey.get(keyName) ?? { files: new Set<string>(), hits: 0 };
                        freq.files.add(transPath); freq.hits += 1;
                        freqByKey.set(keyName, freq);
                    }
                }
            }
        }
        if (tScan !== undefined && qs.trace && typeof qs.trace.measure === 'function') {
            qs.trace.measure('topicsScan', tScan);
        }
        // [S2-D / KM-5] Телеметрия: размер скана + длительность (бенч-приёмка
        // «ни одного блокирующего интервала > 50 мс» наблюдаема в трейсе).
        debug?.info?.('[S2-D/KM-5] topics-pass: scan complete', {
            topicsScanFiles: scanFiles,
            topicsScanMs: Date.now() - tScanStart,
            cacheFiles: cacheData.files.size,
        });
        qs.trace?.funnel?.({ topicsScanFiles: scanFiles, topicsScanMs: Date.now() - tScanStart });
        qs.execution?.diagnostics?.record('topics.scan', {
            scopedBook: qs.forceBook, indexedFiles: cacheData.files.size,
            scanned: scanFiles, matchedLines: hits.length, elapsedMs: Date.now() - tScanStart,
        }, { scanned: scanFiles, matchedLines: hits.length });
        const funnel = {
            matchedLines: hits.length, frequencyDropped: 0, resolveLimitDropped: 0,
            unresolvedOutline: 0, outOfScope: 0, contextMismatch: 0, resolveError: 0,
            chapters: 0, chaptersChecked: 0, proofUnavailable: 0, proofMissing: 0,
            fullProof: 0, contextualProof: 0, candidateLimitSkipped: 0, outlineResolveMs: 0, pageProofMs: 0,
        };
        const examples: Array<{ heading: string; path: string; outcome: string; pages: number[] }> = [];
        const reportFunnel = () => qs.execution?.diagnostics?.record('topics.funnel', { ...funnel, examples });
        if (hits.length === 0) { reportFunnel(); return null; }

        // Антишум ([TextUtils] topicsPassKeyAllowed — единый источник):
        //   ключ 2 — файловый лимит (без изменений);
        //   ключ 3 — файловый И хитовый лимиты ([FIX v3.2] инверсия порога
        //            key-3-win чинится: частые subsubject = структурные
        //            подзаголовки, а не тема запроса);
        //   ключи 0/1 — exempt (фраза/конъюнкция самодостаточно специфичны).
        const gated = hits.filter(h => topicsPassKeyAllowed(h.keyType, freqByKey.get(h.key)));
        funnel.frequencyDropped = hits.length - gated.length;
        if (gated.length === 0) {
            reportFunnel();
            debug?.info?.('[W3/B2] topics-pass: хиты есть, но все ключи за антишум-лимитом', {
                hits: hits.length,
                keyFiles: [...freqByKey.entries()].map(([k, f]) => `${k}:files=${f.files.size},hits=${f.hits}`),
            });
            return null;
        }

        // Приоритизация: специфичность ключа → страница; кап резолвов.
        gated.sort((a, b) => a.keyType - b.keyType || a.page - b.page);
        const toResolve = gated.slice(0, TOPICS_PASS_MAX_HITS);
        funnel.resolveLimitDropped = gated.length - toResolve.length;

        // ── Резолв outline-глав + группировка по главам ──
        interface ChapterAgg {
            outline: OutlineMatch;
            headingRaw?: string;
            transPath: string;
            bestType: PassKeyType;
            pages: Set<number>;
            contextPages: Set<number>;
        }
        const chapters = new Map<string, ChapterAgg>();
        const resolveStarted = Date.now();
        let resolveYield = 0;
        for (const hit of toResolve) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            try {
                const outline = await awaitSearch(qs.execution, () => this.host.chapterMap.resolveOutlineChapterForPdfPage(hit.pdfPath, hit.page));
                if (!outline) { funnel.unresolvedOutline++; continue; }
                if (requestedOutline && outline.outlinePath !== requestedOutline) { funnel.outOfScope++; continue; }
                // A short heading is a page hint only inside its own known chapter.
                if (hit.contextual && (hit.page !== outline.chapterFrom && (!outline.chapterEndKnown
                    || hit.page < outline.chapterFrom || hit.page >= outline.chapterTo))) { funnel.contextMismatch++; continue; }
                if (hit.contextual && !checkConceptsCoverage(stripPdfWikilinks(outline.heading), anatomy).perConcept.every(Boolean)) {
                    funnel.contextMismatch++;
                    continue;
                }
                const raw = outline.headingRaw || (outline.headingPage
                    ? `[[${hit.pdfPath}#page=${outline.headingPage}]]` : undefined);
                const dedupKey = resultKey(outline.outlinePath, outline.heading, raw);
                const existing = chapters.get(dedupKey);
                if (existing) {
                    existing.pages.add(hit.page);
                    if (hit.contextual) existing.contextPages.add(hit.page);
                    if (hit.keyType < existing.bestType) existing.bestType = hit.keyType;
                } else {
                    chapters.set(dedupKey, {
                        outline,
                        headingRaw: raw,
                        transPath: hit.transPath,
                        bestType: hit.keyType,
                        pages: new Set([hit.page]),
                        contextPages: new Set(hit.contextual ? [hit.page] : []),
                    });
                }
            } catch { qs.execution?.check(); funnel.resolveError++; }
            // [ВОЛНА 9 / DEEP-YIELD] Слот рендера между резолвами.
            if (++resolveYield % 8 === 0) await awaitSearch(qs.execution, () => yieldToEventLoop());
        }
        funnel.outlineResolveMs = Date.now() - resolveStarted;
        funnel.chapters = chapters.size;
        if (!chapters.size) { reportFunnel(); return null; }

        // ── Кандидаты ──
        const KEY_BASE: Record<PassKeyType, number> = { 0: 70, 1: 68, 2: 62, 3: 52 };
        const out: Candidate[] = [];
        const pageProofStarted = Date.now();
        const ordered = [...chapters.values()].sort((a, b) =>
            (KEY_BASE[b.bestType] + Math.min(16, (b.pages.size - 1) * 4))
            - (KEY_BASE[a.bestType] + Math.min(16, (a.pages.size - 1) * 4)));
        for (const agg of ordered) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (out.length >= TOPICS_PASS_MAX_CANDIDATES) break;
            funnel.chaptersChecked++;
            const proposed = [...agg.pages].sort((a, b) => a - b);
            const required = qs.plan?.R_hard.map(p => p.idx)
                ?? concepts.map((c, i) => isMainConcept(c) ? i : -1).filter(i => i >= 0);
            let pages: number[] = [];
            let hasFullCoverage = false;
            let proofUnavailable = false;
            try {
                const verificationConcepts = agg.contextPages.size
                    ? [...concepts, { terms: contextTerms }]
                    : concepts;
                const evidence = await awaitSearch(qs.execution, () => bodySearchCache.getConceptPageEvidence(
                    agg.transPath, verificationConcepts, proposed[0], proposed[proposed.length - 1], qs.execution));
                pages = confirmedTopicPages(agg.outline.heading, proposed, required, evidence);
                hasFullCoverage = pages.length > 0;
                if (pages.length === 0 && agg.contextPages.size) {
                    pages = confirmedTopicPages(agg.outline.heading, [...agg.contextPages], [concepts.length], evidence);
                }
            } catch (error) {
                qs.execution?.check();
                proofUnavailable = true;
                debug?.debug?.('topics-pass: page verification unavailable', {
                    heading: agg.outline.heading, error: String(error),
                });
            }
            const outcome = proofUnavailable ? 'proof-unavailable' : hasFullCoverage ? 'full-proof'
                : pages.length ? 'contextual-proof' : 'proof-missing';
            if (proofUnavailable) funnel.proofUnavailable++;
            else if (hasFullCoverage) funnel.fullProof++;
            else if (pages.length) funnel.contextualProof++;
            else funnel.proofMissing++;
            if (examples.length < 8) examples.push({
                heading: agg.outline.heading, path: agg.outline.outlinePath,
                outcome, pages: (pages.length ? pages : proposed).slice(0, 8),
            });
            if (!pages.length) {
                debug?.debug?.('topics-pass: rejected unconfirmed map candidate', {
                    heading: agg.outline.heading, proposed, required,
                });
                continue;
            }
            const raw = KEY_BASE[agg.bestType] + Math.min(16, (pages.length - 1) * 4);
            const candidate = {
                filePath: agg.outline.outlinePath,
                noteName: agg.outline.bookName,
                heading: agg.outline.heading,
                headingRaw: agg.headingRaw || agg.outline.heading,
                sectionText: '',
                bookPrior: 0,
                chapterEvidence: raw,
                score: raw,
                matchKind: 'heading', // строка карты = структурный заголовок секции
                queryEvidence: 'topic',
                conceptCoverage: hasFullCoverage ? required.length / Math.max(1, concepts.length) : 0,
                matchedConceptCount: hasFullCoverage ? required.length : 0,
                retrievalQuality: hasFullCoverage
                    ? undefined
                    : assessRetrieval('', '', searchRequirements(concepts, qs)),
                headingMatchedConcepts: 0,
                headingDiversityBonus: 1.0,
                coveragePenalty: 1.0,
                indexPageHints: {
                    translationPath: agg.transPath,
                    from: proposed[0],
                    to: proposed[proposed.length - 1],
                    pages,
                },
            } as Candidate;
            // [W2 page-focus] Страница хита — стартовая для deep (курсор).
            (candidate as any).mapRescuePages = pages;
            // [FIX v3.2 / RARE-SUBJECT] Лучший тип ключа главы → main-coverage
            // гейт победы (topicsPassCoversMain в runQueryFallbackChain и в
            // фоновой второй ступени): key-3-only кандидаты не «выигрывают»
            // цепочку при живом main-субъекте.
            (candidate as any).topicsPassKeyType = agg.bestType;
            out.push(candidate);
        }
        funnel.candidateLimitSkipped = chapters.size - funnel.chaptersChecked;
        funnel.pageProofMs = Date.now() - pageProofStarted;
        reportFunnel();
        debug?.info?.('[W3/B2] topics-pass: complete', {
            hits: hits.length,
            gated: gated.length,
            chapters: chapters.size,
            candidates: out.length,
            top: out.slice(0, 3).map(c => ({ heading: c.heading.slice(0, 50), score: Math.round(c.score) })),
        });
        return out.length > 0 ? out : null;
    }


    /**
     * [Ф3 / III.4.3 — Изм. H] Body-фолбэк для deep-recovery точек и
     * forceBodySearch: БЕЗ расширенного пасса (heading-скан в середине
     * deep-конвейера семантически неверен — кандидаты уже есть, сломался
     * резолв). Единая точка, где Ф4 вводит domain-без-исключения и
     * force-семантику полного обхода.
     */
    public async runBodyFallback(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        reason: string,
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<LibraryBundle | null> {
        qs.execution?.check();
        DebugLogger.lib?.debug?.('[Ф3] runBodyFallback (deep-recovery/force)', { reason });
        return this.tryDomainThenBodyFallback(concepts, opts, bundle, scoreTokens, qs);
    }


    /**
     * [Ф4-б / domain-boost-among-candidates — 2026-09-11] Доменные PDF
     * БАЗНЕЙМЫ (строковый Set), БЕЗ резолва translation-файлов.
     *
     * ЗАЧЕМ: прежняя collectDomainTranslationPaths для КАЖДОГО pdf-wikilink
     * в КАЖДОЙ domain-outline-заметке вызывала resolvePdfFileCached +
     * findTranslationFile (slow path: await isReady + storage-обход). У книги
     * без перевода (Veterinary Surgical Oncology в запросе «пропофол
     * дозировка») ~40 chapter-ссылок на один и тот же PDF → 40× slow path
     * «зациклено надолго» (жалоба пользователя: «зачем-то проверяет ВСЕ
     * файлы на translations, хотя должен был среди кандидатов»).
     *
     * СЕМАНТИКА: буст применяется к УЖЕ НАЙДЕННЫМ body-мэтчам — нужно лишь
     * знать, является ли PDF мэтча доменным. Сравнение по нормализованному
     * basename (normalizePdfPath: NFC + lowercase + strip brackets) —
     * БЕЗ обращения к translation plugin и БЕЗ чтения .translations.md.
     */
    public async collectDomainPdfBasenames(domains: string[]): Promise<Set<string>> {
        const out = new Set<string>();
        if (!domains || domains.length === 0) return out;
        try {
            // Приоритет — файлы с доменными heading-мэтчами (discoverDomainHeadings),
            // fallback — все файлы с доменными тегами (getDomainChapters).
            const domainHeadings = await this.host.domainIndex.discoverDomainHeadings(domains);
            const allDomainChapters = new Set<string>();
            if (domainHeadings.length > 0) {
                for (const h of domainHeadings) allDomainChapters.add(h.filePath);
            } else {
                for (const domain of domains) {
                    const chapters = await this.host.domainIndex.getDomainChapters(domain);
                    for (const ch of chapters) allDomainChapters.add(ch);
                }
            }
            if (allDomainChapters.size === 0) return out;

            // Чисто СТРОКОВАЯ экстракция pdf-basenames из outline-заметок.
            // Дедупликация по basename бесплатна (Set) — 40 ссылок на одну
            // книгу дают ОДИН элемент, ноль обращений к файловой системе.
            const contentCache = new Map<string, string>();
            for (const outlinePath of allDomainChapters) {
                try {
                    const file = this.host.app.vault.getAbstractFileByPath(outlinePath);
                    if (!(file instanceof TFile)) continue;
                    let content = contentCache.get(outlinePath);
                    if (content === undefined) {
                        content = await this.host.app.vault.cachedRead(file);
                        contentCache.set(outlinePath, content);
                    }
                    const linkMatches = content.match(/\[\[([^\]\[]+\.pdf)[^\]\[]*\]\]/gi) ?? [];
                    for (const lm of linkMatches) {
                        const match = lm.match(/\[\[([^\]#|]+)/i);
                        if (!match) continue;
                        const pdfLinktext = match[1].split('|')[0].split('#')[0].trim();
                        const base = normalizePdfPath(pdfLinktext.split('/').pop());
                        if (base && base.endsWith('.pdf')) out.add(base);
                    }
                } catch { /* skip */ }
            }
        } catch { /* non-fatal */ }
        return out;
    }


    private async resolveForcedBookTranslations(
        outlinePath: string,
        execution?: import('./SearchExecution').SearchExecution,
    ): Promise<string[]> {
        execution?.check();
        if (/\.translations\.md$/i.test(outlinePath)) return [outlinePath];
        try {
            const outline = this.host.app.vault.getAbstractFileByPath(outlinePath);
            if (!(outline instanceof TFile)) return [];
            const content = await awaitSearch(execution, () => this.host.app.vault.cachedRead(outline));
            const paths = new Set<string>();
            for (const match of content.matchAll(/\[\[([^\]#|]+\.pdf)(?:[^\]]*)\]\]/gi)) {
                execution?.check();
                const pdf = this.host.resolvePdfFileCached(match[1].trim(), outlinePath);
                if (!(pdf instanceof TFile)) continue;
                const translation = await awaitSearch(execution, () => this.host.pdfHelper.findTranslationFile(pdf, execution));
                if (translation) paths.add(translation.path);
            }
            return [...paths];
        } catch { execution?.check(); return []; }
    }

    private async tryDomainThenBodyFallback(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<LibraryBundle | null> {
        qs.execution?.check();
        const debug = DebugLogger.lib;
        // [PHASE 2-В / Б3] Гейт по надёжности якоря: если ВСЕ главные концепты
        // — Tier-6 (lowConfidenceAnchor из ConceptBuilder.normalizeAnchorConcepts),
        // тяжёлые body-обходы корпуса не оправданы: поиск по шумовому слову
        // («худеет», «свинки») почти всегда даст 0 или мусор, а стоит секунд.
        // Исключение — ЯВНЫЙ запрос пользователя (кнопка 🔍 Force Deep Search
        // = forceBodySearch): ручное действие всегда выполняется полностью.
        if (!opts.forceBodySearch && isLowConfidenceMainAnchor(concepts)) {
            debug?.info?.('tryDomainThenBodyFallback: SKIPPED (low-confidence anchor — heavy body scan not justified)', {
                anchor: concepts.find(c => (c as any).lowConfidenceAnchor)?.source,
                hint: 'user can still run 🔍 Force Deep Search explicitly',
            });
            qs.trace?.pass('bodySkippedLowConfidence'); // [PHASE 0 / G0] счётчик пассов
            return null;
        }

        if (opts.forceBook && !opts.forceLibraryMode) {
            const paths = opts.bookSearch ? (opts.bookTranslationPaths ?? [])
                : await awaitSearch(qs.execution, () => this.resolveForcedBookTranslations(opts.forceBook!, qs.execution));
            if (!paths.length) return null;
            const scoped = await awaitSearch(qs.execution, () => this.host.bodyContour.tryBodyFallback(
                concepts, opts, bundle, scoreTokens, qs, { scopeFiles: paths },
            ));
            if (scoped) {
                scoped.searchPath = 'body';
                if (scoped.cursor) scoped.cursor.searchPath = 'body';
            }
            return scoped;
        }

        // [Ф4 / domainPriorityMode — Док. 5, III.5.4 + I.4] ДОМЕН = ПРИОРИТЕТ,
        // НЕ ФИЛЬТР. Прежний порядок (domain-hard-scope → полный обход) заменён:
        //   - domainFastPath=ON (D1, default OFF — качество > скорости): domain-скоуп
        //     как fast-path; полный обход доступен через Force Deep Search и
        //     срабатывает сам при слабом domain-результате;
        //   - domainFastPath=OFF (default): ПОЛНЫЙ обход корпуса с domain-бустом
        //     в скоринге (×(1 + 0.25·domainMatch)) и тегом domainPriority.
        //     Ни один кандидат не исключается по причине «не тот домен» —
        //     superset-гарантия проверяема на воротах G4-а.
        // Анти-двойной-счёт (III.5.6): fast-path и буст НЕ суммируются — буст
        // применяется только при полном обходе.
        const domains = this.host.intake.queryDomains(qs, concepts); // [Ф4] S0-снапшот домена
        const isDirect = (candidate: LibraryBundle | null): boolean => {
            if (!candidate) return false;
            const requirements = searchRequirements(concepts, qs);
            const previous = new Set(bundle.hits);
            const hits = candidate.hits.filter(hit => !previous.has(hit)).map(hit => ({ ...hit }));
            if (!requirements.length) return hits.length > 0;
            // Run precisely the final gate on isolated hit objects: this also
            // applies its outline-only, verified Markdown and comparison rules.
            // Never let the probe mutate the candidate or the caller's cursor.
            const checked = validateSearchBundle({
                ...candidate, hits, cursor: undefined,
                comparisonParticipants: candidate.comparisonParticipants ?? candidate.cursor?.comparisonParticipants,
            }, concepts, qs);
            return (!checked.comparisonParticipants || !checked.additionalNotFound)
                && checked.hits.some(hit => hit.retrievalQuality?.status === 'direct');
        };
        let partialDomain: LibraryBundle | null = null;
        if (qs.se.domainPriorityMode === true) {
            if (qs.se.domainFastPath === true && !opts.forceBodySearch
                && domains.length > 0 && !opts.forceLibraryMode) {
                debug?.info?.('[Ф4] tryDomainThenBodyFallback: domainFastPath — domain-scoped быстрый путь', { domains });
                qs.trace?.pass('domainScopedBody'); // [PHASE 0 / G0]
                partialDomain = await awaitSearch(qs.execution, () => this.executeDomainScopedBodySearch(concepts, opts, bundle, scoreTokens, qs));
                if (isDirect(partialDomain)) return partialDomain; // буст НЕ применяется (скоуп уже отобрал)
            }
            debug?.info?.('[Ф4] tryDomainThenBodyFallback: ПОЛНЫЙ обход с domain-бустом (без исключений)', {
                domains, fastPath: qs.se.domainFastPath === true,
            });
            qs.trace?.pass('fullBodySearch'); // [PHASE 0 / G0] счётчик пассов
            const full = await awaitSearch(qs.execution, () => this.host.bodyContour.tryBodyFallback(concepts, opts, bundle, scoreTokens, qs, { domainBoost: true }));
            return full?.hits?.length ? full : partialDomain;
        }

        // Domain scope is an explicit fast-path choice independent of whether
        // domain scoring is enabled. With fast-path off, search all files.
        if (qs.se.domainFastPath === true && domains.length > 0 && !opts.forceLibraryMode && !opts.forceBodySearch) {
            debug?.info?.('tryDomainThenBodyFallback: trying domain-scoped body search', { domains });
            qs.trace?.pass('domainScopedBody'); // [PHASE 0 / G0] счётчик пассов (домен определён и запрошен скоуп — до Ф4 это hard-scope)
            partialDomain = await awaitSearch(qs.execution, () => this.executeDomainScopedBodySearch(concepts, opts, bundle, scoreTokens, qs));
            if (isDirect(partialDomain)) return partialDomain;
        }
        // Full body search as last resort
        debug?.info?.('tryDomainThenBodyFallback: trying full body search', {
            domainsTried: domains.length,
        });
        qs.trace?.pass('fullBodySearch'); // [PHASE 0 / G0] счётчик пассов
        const full = await awaitSearch(qs.execution, () => this.host.bodyContour.tryBodyFallback(concepts, opts, bundle, scoreTokens, qs));
        return full?.hits?.length ? full : partialDomain;
    }


    /**
     * [HOTFIX-11] Решение о запуске фонового прохода — по факту построенной
     * полки (конвейер deep/не-deep уже вернул бандл). Условия:
     *   - контекст 'defer' был выставлен в filterAndFallbackCandidates
     *     (1..N-1 кандидатов, флаг ON, пасс ещё не срабатывал);
     *   - бандл library/chapter-explosion (body/obsidian-фолбэк — не тот
     *     сценарий: у них своя полка и семантика «расширения глав» неприменима);
     *   - полка < minHits (запрос пользователя: «при <5 hits на полке»);
     *   - анти-двойной-запуск: _extendedPassTried не взведён (шаг [3]).
     * Запуск БЕЗ await: мутация полки происходит после возврата gather,
     * подписчики (ChatView) получают expansionReady по cursorId.
     */
    /** Continue a verified body result without changing the delivered answer. */
    public maybeLaunchDeferredBodySearch(qs: QueryState, bundle: LibraryBundle | null): void {
        const task = qs.deferredBodySearch;
        const cursor = bundle?.cursor;
        if (!task || !bundle || !cursor || !Array.isArray(cursor.shelf) || qs.execution?.signal.aborted) return;
        qs.deferredBodySearch = undefined;
        const schedule = (attempt: number): void => {
            scheduleSearchTask(qs.execution, () => {
                if (bundle.cursor !== cursor) return;
                if (this.llmBusy() && attempt < DEFERRED_PASS_IDLE_RETRY_CAP) {
                    schedule(attempt + 1);
                    return;
                }
                void this.runDeferredBodySearch(qs, bundle, cursor, task).catch(error => {
                    if (!isSearchCancelled(error)) {
                        bundle.searchIncomplete ??= { reason: 'linear-files', total: 1, remaining: 1 };
                        DebugLogger.lib?.warn?.('Deferred body search failed', { error: String(error) });
                    }
                });
            }, attempt ? DEFERRED_PASS_IDLE_RETRY_MS : DEFERRED_PASS_START_DELAY_MS);
        };
        schedule(0);
    }

    private async runDeferredBodySearch(qs: QueryState, bundle: LibraryBundle, cursor: NonNullable<LibraryBundle['cursor']>,
        task: (execution?: import('./SearchExecution').SearchExecution) => AsyncIterable<ShelfEntry[]>): Promise<{ added: number; updated: number }> {
        const progress = { added: 0, updated: 0 };
        for await (const entries of task(qs.execution)) {
            qs.execution?.check();
            if (bundle.cursor !== cursor || !Array.isArray(cursor.shelf)) return progress;
            const existing = new Map(cursor.shelf.map(entry => [shelfEntryKey(entry), entry]));
            const canImprove = entries.some(entry => {
                const old = existing.get(shelfEntryKey(entry));
                return old && compareEvidencePriority(old, entry) > 0;
            });
            const pending = this.mergeDomainShelfEntries(entries, cursor.shelf);
            if (!pending.length && !canImprove) continue;
            try { await awaitSearch(qs.execution, () => this.host.shelfAssembly.preResolveShelfTranslations(pending)); }
            catch { qs.execution?.check(); }
            qs.execution?.check();
            if (bundle.cursor !== cursor) return progress;
            // Other lanes can add a row while translation badges are loading.
            const live = new Map(cursor.shelf.map(entry => [shelfEntryKey(entry), entry]));
            let updated = 0;
            for (const entry of entries) {
                const old = live.get(shelfEntryKey(entry));
                if (!old || compareEvidencePriority(old, entry) <= 0) continue;
                const navigation = { visited: old.visited, selected: old.selected, isTopMatch: old.isTopMatch, currentPage: old.currentPage };
                Object.assign(old, entry, {
                    parentCandidate: entry.parentCandidate, originalBodyEvidence: entry.originalBodyEvidence,
                    chapterEvidence: entry.chapterEvidence, needsSourceCheck: entry.needsSourceCheck,
                    isWeakAlternative: entry.isWeakAlternative,
                }, navigation);
                updated++;
            }
            const added = this.mergeDomainShelfEntries(pending, cursor.shelf);
            if (!added.length && !updated) continue;
            progress.added += added.length;
            progress.updated += updated;
            const selected = cursor.shelf[cursor.currentIndex];
            cursor.shelf.push(...added);
            // Scale linear and indexed lanes against their GLOBAL maxima,
            // rather than against whichever other books shared a batch.
            const bodyRows = cursor.shelf.filter(entry => entry.scoreOrigin === 'body' && Number.isFinite(entry.bodyRawScore ?? entry.rawScore));
            const laneMax = (linear: boolean) => Math.max(0, ...bodyRows.filter(e => (e.isLinear === true) === linear)
                .map(e => e.bodyRawScore ?? e.rawScore ?? 0));
            const linearMax = laneMax(true), indexedMax = laneMax(false);
            const linearScale = linearMax > 0 && indexedMax > 0 && linearMax > indexedMax * 0.99
                ? indexedMax * 0.99 / linearMax : 1;
            for (const row of bodyRows) row.rawScore = (row.bodyRawScore ?? row.rawScore ?? 0) * (row.isLinear ? linearScale : 1);
            finalizeShelfScores(bodyRows, 'body');
            // Preserve the selected entry and the already delivered hit.
            cursor.shelf.sort((a, b) => compareEvidencePriority(a, b)
                || (Number.isFinite(b.score) ? b.score : 0) - (Number.isFinite(a.score) ? a.score : 0));
            if (selected) cursor.currentIndex = cursor.shelf.indexOf(selected);
            this.host._lastExpansion = { cursorId: cursor.cursorId, addedCount: added.length, shelf: cursor.shelf, at: Date.now() };
            qs.execution?.diagnostics?.record('shelf.body-publication', {
                newRows: added.length, proofUpdates: updated, shelf: cursor.shelf.length,
                examples: added.slice(0, 6).map(entry => ({
                    heading: entry.heading, path: entry.outlinePath, score: entry.score,
                    quality: entry.retrievalQuality?.status, reason: entry.retrievalQuality?.reason,
                })),
            }, { newRows: added.length, proofUpdates: updated });
            for (const entry of added) qs.execution?.diagnostics?.recordCandidate?.(shelfEntryKey(entry), {
                stage: 'body.shelf', status: entry.retrievalQuality?.status,
                reason: entry.retrievalQuality?.reason, score: entry.score,
            });
            DebugLogger.lib?.info?.('deferred body search: shelf updated', { added: added.length, updated, shelfCount: cursor.shelf.length });
            for (const cb of this.host.expansionReadyCallbacks) {
                qs.execution?.check();
                if (bundle.cursor !== cursor) return progress;
                try { cb(cursor, added.length); } catch { qs.execution?.check(); }
            }
        }
        return progress;
    }

    /** Examine each available translation batch and alternate it with parent verification. */
    public maybeLaunchLibraryCoverage(qs: QueryState, bundle: LibraryBundle, opts: LibraryGatherOptions): boolean {
        const cursor = bundle.cursor;
        const concepts = qs.resolvedConcepts;
        if (!cursor || !concepts?.length || opts.forceBook || opts.forceLibraryMode
            || opts.rescueRound || bundle.comparisonParticipants?.length || cursor.comparisonParticipants?.length
            || qs.execution?.signal.aborted) return false;
        if (bundle.source !== 'library' && !cursor.shelfOnly) return false;

        const ctx: DeferredPassCtx = {
            ...qs.deferredCtx, concepts, opts, qs,
            scoreTokens: qs.deferredCtx?.scoreTokens ?? [...new Set(concepts.flatMap(concept => concept.terms))],
            minHits: qs.deferredCtx?.minHits ?? qs.se.extendedPassMinCandidates ?? 5,
        };
        const startParents = opts.forceBodySearch !== true
            && (!!qs.parentBodyContinuation || !qs.extendedPassTried);
        qs.deferredCtx = ctx;
        qs.deferredBodySearch = undefined;
        const pendingProof = searchIncompleteDetails(bundle.searchIncomplete).find(detail => detail.reason === 'parent-incomplete');
        cursor.searchCoverage = {
            status: 'running', filesFinished: 0, filesTotal: 0, bodyUnavailable: 0,
            parentRemaining: pendingProof?.remaining,
        };
        const cancelBeforeStart = () => {
            const coverage = cursor.searchCoverage;
            if (coverage?.status !== 'running') return;
            coverage.status = 'cancelled';
            qs.execution?.diagnostics?.record('coverage.terminal', {
                ...coverage, shelf: cursor.shelf.length, scheduler: qs.execution.stats(),
            });
        };
        qs.execution?.signal.addEventListener('abort', cancelBeforeStart, { once: true });
        // Give the foreground result an event-loop turn before the first text batch.
        scheduleSearchTask(qs.execution, () => {
            qs.execution?.signal.removeEventListener('abort', cancelBeforeStart);
            if (bundle.cursor !== cursor) {
                cancelBeforeStart();
                return;
            }
            void this.runLibraryCoverage(ctx, bundle, cursor, startParents).catch(error => {
                if (!isSearchCancelled(error)) DebugLogger.lib?.warn?.('Library coverage failed', { error: String(error) });
            });
        }, 0);
        return true;
    }

    private async runLibraryCoverage(ctx: DeferredPassCtx, bundle: LibraryBundle, cursor: NonNullable<LibraryBundle['cursor']>,
        startParents: boolean): Promise<void> {
        const qs = ctx.qs;
        const execution = qs.execution;
        const coverage = cursor.searchCoverage!;
        let paths: string[] = [];
        let parentsPending = startParents || qs.deferredTopicsPending === true;
        let parentFailure = false;
        let publishedProgress: string | undefined;
        const publishProgress = (shelfPublished = false) => {
            if (execution?.signal.aborted || bundle.cursor !== cursor) return;
            const snapshot = [coverage.status, coverage.filesTotal, coverage.filesFinished,
                coverage.bodyUnavailable, coverage.parentRemaining].join(':');
            if (publishedProgress === snapshot) return;
            publishedProgress = snapshot;
            if (shelfPublished) return;
            for (const cb of this.host.expansionReadyCallbacks) {
                if (execution?.signal.aborted || bundle.cursor !== cursor) break;
                try { cb(cursor, 0, false); } catch { /* Subscriber failure cannot block coverage. */ }
            }
        };
        try {
            const allowed = qs.translationPaths?.();
            paths = [...new Set(this.host.translationIndex.getAllTransPathsSync())]
                .filter(path => !allowed || allowed.has(path));
            coverage.filesTotal = paths.length;
            publishProgress();
            const domains = qs.se.deferredDomainRound2 !== false
                ? this.host.intake.detectDomainsFromConcepts(ctx.concepts) : [];
            execution?.diagnostics?.record('coverage.start', { files: paths.length, domains, parentsPending });
            const earlyBatchSize = 3;
            const earlyFileCount = 6;
            const batchSize = 20;
            const requirements = searchRequirements(ctx.concepts, qs);
            let offset = 0;
            while (offset < paths.length || parentsPending) {
                execution?.check();
                if (bundle.cursor !== cursor) return;
                if (offset === earlyFileCount && offset < paths.length && domains.length) {
                    // Run the first text batch before resolving domain metadata for the remainder.
                    try {
                        const domain = await awaitSearch(execution, () => this.resolveDomainScope(domains, execution));
                        const priority = domain?.scopeTransPaths;
                        if (priority?.size) {
                            const pending = paths.slice(offset).sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
                            paths = [...paths.slice(0, offset), ...pending];
                        }
                    } catch { execution?.check(); }
                }
                const limit = offset < earlyFileCount ? earlyBatchSize : batchSize;
                const pathsInBatch = paths.slice(offset, offset + limit);
                offset += pathsInBatch.length;
                if (pathsInBatch.length) {
                    const bodyQs: QueryState = { ...qs, trace: null, searchIncomplete: undefined };
                    let shelf: ShelfEntry[] = [];
                    try {
                        shelf = await awaitSearch(execution, () => this.host.bodyContour.searchDomainShelfEntries(
                            ctx.concepts, ctx.opts, ctx.scoreTokens, bodyQs, pathsInBatch, true,
                        ));
                        execution?.check();
                        if (bundle.cursor !== cursor) return;
                        const reasons = searchIncompleteDetails(bodyQs.searchIncomplete);
                        const unverified = reasons.reduce((max, detail) => Math.max(max, detail.remaining), 0);
                        coverage.bodyUnavailable += Math.min(pathsInBatch.length, unverified);
                    } catch (error) {
                        execution?.check();
                        coverage.bodyUnavailable += pathsInBatch.length;
                        execution?.diagnostics?.record('coverage.batch-error', { error: String(error), files: pathsInBatch.length });
                    }
                    coverage.filesFinished += pathsInBatch.length;
                    const verified = this.mergeDomainShelfEntries(shelf, [], requirements);
                    const progress = verified.length
                        ? await this.runDeferredBodySearch(bodyQs, bundle, cursor, async function* () { yield verified; })
                        : undefined;
                    publishProgress(!!(progress?.added || progress?.updated));
                    execution?.diagnostics?.record('coverage.batch', {
                        filesFinished: coverage.filesFinished, total: paths.length, unavailable: coverage.bodyUnavailable,
                        shelf: cursor.shelf.length,
                    }, { filesAttempted: pathsInBatch.length });
                }

                if (parentsPending && bundle.cursor === cursor && (offset >= earlyFileCount || offset >= paths.length)) {
                    try {
                        await this.runDeferredExtendedPass(ctx, bundle);
                        parentsPending = qs.parentBodyContinuation?.hasPending?.() === true || qs.deferredTopicsPending === true;
                        coverage.parentRemaining = searchIncompleteDetails(bundle.searchIncomplete)
                            .find(value => value.reason === 'parent-incomplete')?.remaining ?? 0;
                        parentFailure ||= searchIncompleteDetails(mergeSearchIncomplete(bundle.searchIncomplete, qs.searchIncomplete))
                            .some(value => value.reason === 'provider-timeout' || value.reason === 'provider-error' || value.reason === 'translation-error');
                    } catch (error) {
                        execution?.check();
                        parentFailure = true;
                        parentsPending = false;
                        execution?.diagnostics?.record('coverage.parents-error', { error: String(error) });
                    }
                    publishProgress();
                }
                if (execution) await execution.yield();
                else await yieldToEventLoop();
            }
            coverage.status = !paths.length || coverage.bodyUnavailable > 0 || parentFailure || coverage.parentRemaining
                ? 'partial' : 'complete';
        } finally {
            if (coverage.status === 'running') coverage.status = execution?.signal.aborted || bundle.cursor !== cursor
                ? 'cancelled' : 'partial';
            execution?.diagnostics?.record('coverage.terminal', { ...coverage, shelf: cursor.shelf.length, scheduler: execution.stats() });
            publishProgress();
        }
    }

    public maybeLaunchDeferredExtendedPass(qs: QueryState, bundle: LibraryBundle | null): void {
        if (qs.execution?.signal.aborted || qs.deferredPassScheduled) return;
        const continuation = qs.parentBodyContinuation;
        const ctx: DeferredPassCtx | null = qs.deferredCtx ? { ...qs.deferredCtx, qs } : (continuation ? {
            concepts: continuation.concepts, opts: continuation.opts, scoreTokens: continuation.scoreTokens,
            minHits: qs.se.extendedPassMinCandidates ?? 5, qs,
        } : null);
        if (!ctx) return;
        if (!bundle) return;
        // [Ф3/HF11] source='library' — родная полка каскада (бандлы body/
        // obsidian-фолбэка — другой сценарий: своя полка, семантика «расширения
        // глав» неприменима; source='none' — искать нечего).
        if (bundle.source !== 'library') {
            DebugLogger.lib?.debug?.('[Ф3/HF11] фоновый проход не запускается: бандл не library (source=' + bundle.source + ')');
            return;
        }
        const cursor = bundle.cursor;
        const shelf = cursor?.shelf;
        if (!cursor || !shelf) {
            DebugLogger.lib?.debug?.('[Ф3/HF11] фоновый проход не запускается: нет курсора/полки');
            return;
        }
        const sourceCount = ctx.minSources ? supportedSourceCount(shelf) : null;
        const diversitySatisfied = !ctx.minSources || sourceCount === null || sourceCount >= ctx.minSources;
        if (!continuation && supportedResultCount(shelf) >= ctx.minHits && diversitySatisfied) {
            DebugLogger.lib?.info?.('[Ф3/HF11] фоновый проход не нужен: полка достаточна', {
                shelfCount: shelf.length, minHits: ctx.minHits, supportedSources: sourceCount, minSources: ctx.minSources,
            });
            return;
        }
        if (!continuation && qs.extendedPassTried) {
            DebugLogger.lib?.debug?.('[Ф3/HF11] фоновый проход пропущен: пасс уже сработал синхронно');
            return;
        }
        qs.deferredCtx = ctx;
        qs.deferredPassScheduled = true;
        qs.execution?.diagnostics?.record('expansion.scheduled', {
            cursorId: cursor.cursorId, continuation: !!continuation, shelf: shelf.length,
            supported: supportedResultCount(shelf), target: ctx.minHits, sources: sourceCount, sourceTarget: ctx.minSources,
        });
        DebugLogger.lib?.info?.('[Ф3/HF11] запуск ФОНОВОГО расширенного пасса', {
            parentContinuation: !!continuation,
            shelfCount: shelf.length,
            minHits: ctx.minHits,
            supportedSources: sourceCount, minSources: ctx.minSources,
            cursorId: cursor.cursorId,
        });
        // [ВОЛНА 9 / DEEP-YIELD] Отложенный кооперативный старт вместо
        // немедленного void-запуска. Anti-staleness: курсор проверяется
        // ПОВТОРНО после задержки — пользователь мог уйти дальше (расширение
        // гонки HOTFIX-11 на таймаут старта). Ошибка планировщика — non-fatal (I9-3).
        //
        // [FREEZE-FIX Ф1 / AUDIT_DEEP_FREEZE §7] Планировщик «ждать простоя»:
        // после базовой задержки (1200 мс — завершение поисковой фазы и
        // переключение лоадера) проход стартует ТОЛЬКО когда ни один чат не
        // в активном LLM-ходу (llmBusy: поиск → генерация → рендер). Пока
        // занят — перепланирование каждые 1000 мс (cap 30, ~30 с). Окно
        // генерации/рендера ответа полностью свободно — фриз из жалобы
        // владельца исчезает; проход бежит, пока пользователь читает ответ
        // (настоящий idle). После cap (непрерывная переписка) — идём:
        // отзывчивость страхуют Ф2-yield'ы в горячих циклах. Семантика
        // события не меняется: Notice/бейдж «+N» уже асинхронные.
        const launchCursorId = cursor.cursorId;
        const scheduleLaunch = (attempt: number): void => {
            scheduleSearchTask(qs.execution, () => {
                try {
                    const current = bundle.cursor;
                    if (!current || current.cursorId !== launchCursorId) {
                        DebugLogger.lib?.debug?.('[Ф3/HF11] фоновой проход отменён до старта: курсор заменён за задержку', {
                            launchCursorId,
                            currentCursorId: current?.cursorId,
                        });
                        return;
                    }
                    // [Ф1] Активный LLM-ход (генерация/рендер ответа) — ждать простоя.
                    if (this.llmBusy() && attempt < DEFERRED_PASS_IDLE_RETRY_CAP) {
                        DebugLogger.lib?.debug?.('[Ф1] фоновой проход отложен: активный LLM-ход (ждать простоя)', {
                            attempt: attempt + 1,
                            cap: DEFERRED_PASS_IDLE_RETRY_CAP,
                            stepMs: DEFERRED_PASS_IDLE_RETRY_MS,
                        });
                        scheduleLaunch(attempt + 1);
                        return;
                    }
                    if (attempt > 0) {
                        DebugLogger.lib?.info?.('[Ф1] фоновой проход: LLM свободен (или cap попыток) — старт', {
                            attemptsWaited: attempt,
                        });
                    }
                    const started = Date.now();
                    void this.runDeferredPassWithRounds(ctx, bundle).then(() => {
                        qs.execution?.diagnostics?.record('expansion.terminal', {
                            outcome: supportedResultCount(bundle.cursor?.shelf ?? []) >= ctx.minHits ? 'sufficient' : 'finished-below-target',
                            elapsedMs: Date.now() - started, incomplete: bundle.searchIncomplete, shelf: bundle.cursor?.shelf.length,
                            waitForInteractionMs: qs.execution?.getInteractionWaitMs(),
                        });
                    }).catch(error => {
                        const cancelled = isSearchCancelled(error);
                        qs.execution?.diagnostics?.record('expansion.terminal', {
                            outcome: cancelled ? 'cancelled' : 'failed', elapsedMs: Date.now() - started, error: String(error),
                        });
                        if (!cancelled) DebugLogger.lib?.warn?.('Deferred search failed', { error: String(error) });
                    });
                } catch (e) {
                    DebugLogger.lib?.warn?.('[ВОЛНА 9 / DEEP-YIELD] планировщик фоновой подгрузки упал (non-fatal)', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }, attempt === 0 ? DEFERRED_PASS_START_DELAY_MS : DEFERRED_PASS_IDLE_RETRY_MS);
        };
        scheduleLaunch(0);
    }

    /**
     * [FREEZE-FIX Ф1 / AUDIT_DEEP_FREEZE §7] Занят ли хоть один чат активным
     * LLM-ходом (поиск → генерация → рендер ответа). Источник — plugin.llmBusy()
     * (main.ts: скан листов ChatView × isBusy, тот же сигнал, что у
     * Orchestrator). Обращение defensive (as any): в гейт-стендах/тестах с
     * заглушкой плагина метода нет — нет сигнала занятости → нет паузы
     * (поведение тайминга вырождается в v3.4, детерминизм замеров).
     */
    private llmBusy(): boolean {
        try {
            const fn = (this.host.plugin as any)?.llmBusy;
            return typeof fn === 'function'
                ? fn.call(this.host.plugin) === true
                : false;
        } catch {
            return false; // сигнал недоступен — фон не блокируем (non-fatal)
        }
    }

    /**
     * [FREEZE-FIX Ф1 / AUDIT_DEEP_FREEZE §7] Граница шагов фоновой цепочки:
     * обычный macrotask-yield волны 9 + ПАУЗА, если пользователь начал новый
     * LLM-ход, пока проход уже бежит (проход приостанавливается до простоя,
     * не конкурирует с генерацией/рендером).
     *
     * Пауза действует ТОЛЬКО в deferred-режиме (qs.deferredCtx !== null — тот
     * же предикат, что в логе раунда :785): синхронная цепочка (0 кандидатов)
     * сама исполняется ВНУТРИ хода — isProcessing=true от её старта, ожидание
     * простоя там = самоостановка до cap. Ожидание — теми же шагами/cap, что
     * у планировщика старта (после cap — продолжаем: чанки ≤ 1 файла/батча,
     * Ф2). Результаты не меняет (только тайминг).
     */
    private async deferredRoundBoundaryYield(qs: QueryState): Promise<void> {
        qs.execution?.check();
        await awaitSearch(qs.execution, () => yieldToEventLoop());
        if (!qs.deferredCtx || qs.exhaustiveCoverage) return;
        let waited = 0;
        while (this.llmBusy() && waited < DEFERRED_PASS_IDLE_RETRY_CAP) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (waited === 0) {
                DebugLogger.lib?.debug?.('[Ф1] фоновой проход приостановлен на границе шага: активный LLM-ход');
            }
            await awaitSearch(qs.execution, () => new Promise<void>(resolve => { setTimeout(resolve, DEFERRED_PASS_IDLE_RETRY_MS); }));
            waited++;
        }
    }


    /**
     * [ВОЛНА 9 / DEEP-YIELD → ВОЛНА 10 / DOMAIN-R2] Оркестратор фоновых
     * раундов (максимум 2):
     *   раунд 1 — ядро расширенного пасса (при parentsAsConcepts=ON — раунд
     *   родителей: полный цикл концептов; при OFF — explosion-скан), с
     *   кооперативными yield между тяжёлыми шагами и инкрементальным пушем
     *   записей в cursor.shelf (существующая семантика runDeferredExtendedPass);
     *   раунд 2 (тумблер deferredDomainRound2, дефолт OFF) — УСЛОВНЫЙ
     *   «форс-переход изначального запроса в domain search» (правка владельца
     *   к волне 9: НЕ по parents-терминам, а по ОРИГИНАЛЬНЫМ концептам):
     *     - только если после раунда 1 полка ВСЁ ЕЩЁ < minHits (A-3);
     *     - НЕ зависит от parentsAsConcepts (каналы ортогональны: раунд 1 —
     *       родители/explosion по заголовкам, раунд 2 — доменные тела по
     *       оригинальным термам; повтор НЕ детерминированно пуст);
     *     - задержка DEFERRED_DOMAIN_R2_DELAY_MS (1600 мс = 2× раунда 1 —
     *       «с большим распределением по времени», D6) + повторная проверка
     *       курсора И полки после неё (D6/D8, A-5/A-6);
     *     - сам раунд — runDeferredDomainRound: домены и термы ТОЛЬКО
     *       оригинальных концептов (ctx.concepts), скоуп — доменные
     *       translation-файлы (resolveDomainScope), body-поиск по main-концептам
     *       (AND-фильтр), записи полки body-качества с дедупом против текущей
     *       полки (mergeDomainShelfEntries) и меткой extendedPass.
     *   Ошибка любого раунда — non-fatal (I9-3): раунд 2 не стартует без
     *   завершённого раунда 1 (частичное состояние не расширяется).
     */
    private async runDeferredPassWithRounds(
        ctx: DeferredPassCtx,
        bundle: LibraryBundle,
    ): Promise<void> {
        const qs = ctx.qs;
        qs.execution?.check();
        const debug = DebugLogger.lib;
        // [ITER-2] Автоматическая цепочка волн: после каждой волны полка
        // проверяется тем же гейтом, что и основной поиск
        // (supportedResultCount — только direct/parent-confirmed записи).
        // Достаточно → стоп. Нет → следующая волна (максимум deferredMaxWaves).
        // Волны идут с паузой DEFERRED_WAVE_GAP_MS и llmBusy-гейтом —
        // «подгрузить ещё» вручную больше не нужно: полка сама дорастает до
        // порога, а движок не стартует тяжёлый проход в активный LLM-ход.
        const maxWaves = Math.max(1, Math.min(5, Math.round(
            (qs.se as { deferredMaxWaves?: number }).deferredMaxWaves ?? DEFERRED_MAX_WAVES_DEFAULT)));
        // [ITER-3 / TIME-BOX] Бюджет цепочки. Настройка deferredChainBudgetMs
        // (0 = без бюджета, прежнее поведение). Волна, стартовавшая до
        // исчерпания, доигрывает — бюджет проверяется только между волнами.
        const budgetMs = Math.max(0, Math.round(
            (qs.se as { deferredChainBudgetMs?: number }).deferredChainBudgetMs ?? DEFERRED_CHAIN_BUDGET_MS_DEFAULT));
        const chainStart = Date.now();
        const interactionWaitAtStart = qs.execution?.getInteractionWaitMs() ?? 0;
        let waves = 0;
        // [ITER-3 / DIMINISHING RETURNS] Лучший прирост волн — база для
        // сравнения следующей (волна 1 задаёт планку; далее — относительный
        // прирост: <30% от лучшего = сигнал исчерпан).
        let bestGain = 0;
        // [ITER-2] Индикатор для футера: пока цепочка живёт — «running».
        // Defensive (as any): в гейт-стендах/тестах с заглушкой плагина
        // retriever-поля нет — индикатор просто некуда писать (поведение
        // цепочки не зависит от UI-статуса).
        const setWaveStatus = (v: 'running' | 'settled' | undefined): void => {
            const retriever = this.host as { expansionWaveStatus?: 'running' | 'settled' | undefined } | undefined;
            if (retriever && typeof retriever === 'object') retriever.expansionWaveStatus = v;
        };
        const stopForBudget = (shelf: ShelfEntry[]): boolean => {
            const interactionWait = (qs.execution?.getInteractionWaitMs() ?? 0) - interactionWaitAtStart;
            const elapsedMs = Date.now() - chainStart - interactionWait;
            if (budgetMs <= 0 || elapsedMs < budgetMs) return false;
            debug?.info?.('[ITER-3] бюджет цепочки исчерпан — автоподгрузка остановлена', {
                wave: waves + 1, elapsedMs, budgetMs,
                supported: supportedResultCount(shelf), minHits: ctx.minHits,
            });
            setWaveStatus('settled');
            qs.execution?.diagnostics?.record('expansion.stop', { reason: 'between-wave-budget', elapsedMs, budgetMs });
            return true;
        };
        setWaveStatus('running');
        while (waves < maxWaves) {
            qs.execution?.check();
            const cursor0 = bundle.cursor;
            if (!cursor0 || !Array.isArray(cursor0.shelf)) return;
            // Anti-staleness: только волна 1 обязана стартовать по свежему
            // курсору; каждая следующая перепроверяет ссылку после паузы.
            if (waves > 0) {
                await awaitSearch(qs.execution, () => new Promise<void>(resolve => { setTimeout(resolve, DEFERRED_WAVE_GAP_MS); }));
                qs.execution?.check();
                if (bundle.cursor !== cursor0) {
                    debug?.debug?.('[ITER-2] волна отменена: курсор заменён за паузу между волнами', {
                        wave: waves + 1, launchCursorId: cursor0.cursorId,
                    });
                    return;
                }
                if (supportedResultCount(cursor0.shelf) >= ctx.minHits) {
                    debug?.info?.('[ITER-2] следующая волна не нужна: полка доросла до порога за паузу', {
                        wave: waves + 1, shelfCount: cursor0.shelf.length, minHits: ctx.minHits,
                    });
                    return;
                }
                // [ITER-3 / TIME-BOX] Бюджет исчерпан — хвост цепочки не
                // стартует. Редкий термин не «выжигает» минуту на пустых
                // повторы; то, что нашлось, остаётся на полке.
                if (stopForBudget(cursor0.shelf)) return;
                // llmBusy-гейт между волнами — копия гейта старта (Ф1), но с
                // фоновым cap (ITER-3): фон не критичен, долгий простой
                // движка пропускает волну, а не ждёт до 30 с.
                for (let gapAttempt = 0; gapAttempt < DEFERRED_WAVE_IDLE_RETRY_CAP; gapAttempt++) {
                    qs.execution?.check();
                    if (!this.llmBusy()) break;
                    await awaitSearch(qs.execution, () => new Promise<void>(resolve => { setTimeout(resolve, DEFERRED_PASS_IDLE_RETRY_MS); }));
                    if (bundle.cursor !== cursor0) return;
                    if (stopForBudget(cursor0.shelf)) return;
                }
                if (bundle.cursor !== cursor0) return;
            }
            const waveIndex = waves + 1;
            // Волна 1 — раунд родителей/topics (runDeferredExtendedPass).
            // Волна 2 — форс-домен по оригинальным концептам (бывший раунд 2,
            // deferredDomainRound2, теперь часть цепочки по умолчанию; тумблер
            // OFF вырезает domain-волны — паттерн отката прежнего поведения).
            // Волна 3+ — повтор domain-прохода: расширенный scope тех же
            // доменов (лимит новых записей гейтит дедуп полки).
            const domainAllowed = qs.se.deferredDomainRound2 !== false;
            let added = 0;
            try {
                if (waveIndex === 1) {
                    const chunkStarted = Date.now();
                    for (let chunk = 0; chunk < 12; chunk++) {
                        qs.execution?.check();
                        if (bundle.cursor !== cursor0) return;
                        added += await awaitSearch(qs.execution, () => this.runDeferredExtendedPass(ctx, bundle));
                        if (bundle.cursor !== cursor0 || !qs.parentBodyContinuation?.hasPending?.()
                            || supportedResultCount(cursor0.shelf) >= ctx.minHits) break;
                        if (Date.now() - chunkStarted >= 15000) break;
                        if (qs.execution) await qs.execution.yield();
                    }
                } else if (domainAllowed) {
                    added = await awaitSearch(qs.execution, () => this.runDeferredDomainRound(ctx, bundle));
                } else {
                    debug?.info?.('[ITER-2] domain-волна пропущена: тумблер deferredDomainRound2 OFF', {
                        wave: waveIndex,
                    });
                    setWaveStatus(supportedResultCount(bundle.cursor?.shelf ?? []) >= ctx.minHits ? undefined : 'settled');
                    return;
                }
            } catch (e) {
                qs.execution?.check();
                debug?.warn?.('[ITER-2] волна упала (non-fatal, цепочка продолжается)', {
                    wave: waveIndex, error: e instanceof Error ? e.message : String(e),
                });
            }
            waves++;
            const cursor = bundle.cursor;
            if (!cursor || !Array.isArray(cursor.shelf)) return;
            const supported = supportedResultCount(cursor.shelf);
            qs.execution?.diagnostics?.record('expansion.wave', {
                wave: waveIndex, added, supported, target: ctx.minHits, wavesLeft: maxWaves - waves,
            });
            debug?.info?.('[ITER-2] волна завершена', {
                wave: waveIndex, wavesLeft: maxWaves - waves, added,
                shelfCount: cursor.shelf.length, supported, minHits: ctx.minHits,
            });
            // ЕДИНЫЙ гейт достаточности с основным поиском: считаются только
            // проверенные записи. Порог достигнут (или волна не добавила и
            // предыдущая тоже — тупик) → цепочка закончена.
            if (supported >= ctx.minHits) {
                debug?.info?.('[ITER-2] полка достигла порога достаточности — автоподгрузка завершена', {
                    supported, minHits: ctx.minHits, waves,
                });
                setWaveStatus(undefined);
                return;
            }
            if (added === 0 && waveIndex >= 2) {
                debug?.info?.('[ITER-2] domain-волна ничего не добавила — автоцепочка остановлена (тупик)', {
                    wave: waveIndex, supported, minHits: ctx.minHits,
                });
                qs.execution?.diagnostics?.record('expansion.stop', { reason: 'no-gain', wave: waveIndex });
                setWaveStatus('settled');
                return;
            }
            // [ITER-3 / DIMINISHING RETURNS] Прирост волны сравнивается с
            // лучшим из предыдущих: < 30% — сигнал исчерпан, цепочка
            // останавливается до исчерпания волн/бюджета. Волна 1 задаёт
            // планку; нулевой bestGain (волна 1 пустая) не блокирует волну 2 —
            // у domain-прохода другой механизм (тупик-детект выше).
            if (waveIndex >= 2 && bestGain > 0 && added < Math.max(1, bestGain * DEFERRED_WAVE_MIN_GAIN_RATIO)) {
                debug?.info?.('[ITER-3] убывающая отдача — автоцепочка остановлена', {
                    wave: waveIndex, added, bestGain,
                    ratio: Number((added / bestGain).toFixed(2)), minRatio: DEFERRED_WAVE_MIN_GAIN_RATIO,
                });
                qs.execution?.diagnostics?.record('expansion.stop', { reason: 'diminishing-returns', wave: waveIndex });
                setWaveStatus('settled');
                return;
            }
            if (added > bestGain) bestGain = added;
        }
        debug?.info?.('[ITER-2] достигнут cap волн — автоподгрузка завершена', { waves: maxWaves });
        setWaveStatus('settled');
    }

    /**
     * [HOTFIX-11] Фоновый проход: ядро explosion БЕЗ query-state (см.
     * runExtendedPassCore — не трогает _extendedPassTried/_trace), конверсия
     * кандидатов в записи полки (дедуп против текущей полки), подгрузка
     * (push в cursor.shelf), оповещение expansionReady.
     *
     * Гонки:
     *   - новый запрос пользователя во время прохода → cursorId-фолбэк:
     *     мутация старой полки безвредна (UI на новом курсоре), событие
     *     отфильтруется подписчиком по cursorId;
     *   - параллельный gather → ядро не трогает _extendedPassTried/_deferredPassCtx,
     *     se() честно резолвит текущие настройки, queryDomains() пересчитывает
     *     домены из концептов (чистая функция);
     *   - [Э0.4 / U-8-фикс, замена известной гонки HOTFIX-13] РАУНД РОДИТЕЛЕЙ
     *     (полный конвейер) получает трейс ПАРАМЕТРОМ и передаёт его вниз по
     *     стеку (executeMultiPassSearch / collectCandidates / bodyCheckPass):
     *     в фоне — null (все записи no-op), в sync-пути — this.host._trace. Раньше
     *     вложенный конвейер читал this.host._trace напрямую — при параллельном
     *     запросе его трейс получал фантомные pass/funnel-счётчики. Проверка —
     *     golden-решёткой (GoldenRunner.runModeLattice, deferred-фантом-чек).
     *     Полное обобщение — QueryState в Э3.1 (поглощает этот фикс).
     */
    private async runDeferredExtendedPass(
        ctx: DeferredPassCtx,
        bundle: LibraryBundle,
    ): Promise<number> {
        const qs = ctx.qs;
        qs.execution?.check();
        const debug = DebugLogger.lib;
        const t0 = Date.now();
        const cursor = bundle.cursor;
        const cursorId = cursor?.cursorId;
        // Parent proof objects may be mutated in-place while the asynchronous
        // continuation runs. Preserve what the shelf displayed before awaiting.
        const parentLevelBefore = new Map((cursor?.shelf ?? []).map(entry => [entry,
            entry.originalBodyEvidence?.current?.() === false ? -1 : entry.originalBodyEvidence?.parentProximity?.level ?? -1]));
        this.host._activeExpansionCursorId = cursorId;
        try {
            // [Ф3/HF11] Ядро без трейса; trace=null — фоновый проход не
            // загрязняет трейс НИ текущего (уже финализирован), ни следующего
            // запроса (детерминизм G0). [Э0.4] с трейсом-параметром вниз по
            // конвейеру (раунд родителей) это гарантировано на всех уровнях,
            // а не только для прямых funnel-записей раунда.
            // [Э3.1 / R-5] qs — ссылка на состояние ИСХОДНОГО запроса (из
            // deferredCtx): SE-снапшот и домены запроса честно доступны
            // фоновой цепочке; трейс — явно null (паритет: меток нет).
            const continuation = qs.parentBodyContinuation;
            qs.parentBodyContinuation = undefined;
            let candidates: Candidate[] | null = null;
            if (qs.deferredTopicsPending) {
                qs.deferredTopicsPending = false;
                (qs as any).topicsPassTried = true;
                try {
                    const bgQs: QueryState = { ...qs, trace: null };
                    const found = await awaitSearch(qs.execution, () =>
                        this.executeTopicsPass(ctx.concepts, bgQs, ctx.opts.forceBook));
                    candidates = ctx.opts.forceBook ? found?.filter(c => c.filePath === ctx.opts.forceBook) ?? null : found;
                    if (candidates?.length) {
                        const proofStart = Date.now();
                        await verifyCandidatePages(this.host, candidates, ctx.concepts, bgQs);
                        const verified = candidates.filter(c => c.retrievalQuality?.status === 'direct');
                        qs.execution?.diagnostics?.record('topics.proof', {
                            phase: 'background', candidates: candidates.length, verified: verified.length,
                            readLimit: CANDIDATE_PAGE_READ_LIMIT, elapsedMs: Date.now() - proofStart,
                        });
                        finalizeShelfScores(candidates, 'explosion', { stashRawScore: true });
                    }
                    qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, bgQs.searchIncomplete);
                } catch (error) {
                    qs.execution?.check();
                    qs.execution?.diagnostics?.record('topics.deferred-error', { error: String(error) });
                }
            } else {
                candidates = continuation
                    ? await awaitSearch(qs.execution, () => continuation.resume({ maxTurns: qs.exhaustiveCoverage ? 4 : 12, execution: qs.execution }))
                    : await awaitSearch(qs.execution, () => this.runExtendedPassCore(
                        ctx.concepts, { ...ctx.opts, backgroundParentPass: true }, bundle, ctx.scoreTokens,
                        'deferred-shelf-low-hits', null, ctx.qs,
                    ));
            }
            // A parent queue can now finish work that was incomplete when
            // the answer was returned. Update only its own status and only
            // while the original cursor is still current.
            if (continuation?.hasPending?.()) qs.parentBodyContinuation = continuation;
            let parentStatusChanged = false;
            if ((continuation || qs.parentBodyContinuation || qs.searchIncomplete?.reason === 'parent-incomplete')
                && bundle.cursor === cursor) {
                const previous = bundle.searchIncomplete;
                const current = continuation?.getIncomplete ? continuation.getIncomplete() : qs.searchIncomplete;
                bundle.searchIncomplete = mergeSearchIncomplete(removeIncompleteReasons(previous, ['parent-incomplete']), current);
                parentStatusChanged = JSON.stringify(previous) !== JSON.stringify(bundle.searchIncomplete);
            }
            // [REGRESSION-FIX v3.1 / TOPICS-SHORT-CIRCUIT] Раунд родителей
            // пуст (нет словарных parents — «острая задержка мочи»-класс) →
            // ВТОРАЯ дешёвая ступень фоновой подгрузки: topics-pass (O(1)
            // лукапы eager-индекса, тот же B2-механизм). Раньше фоновое
            // расширение без родителей молча умирало — полка оставалась
            // тонкой при живых map-строках в переводах. Анти-двойной-запуск:
            // topicsPassTried на qs исходного запроса (синхронная цепочка
            // могла уже исполнять pass — повторного скана корпуса нет).
            if (!continuation && !qs.parentBodyContinuation && (!candidates || candidates.length === 0)
                && ctx.opts.forceLibraryMode !== true
                && ctx.qs.se.topicsPass !== false
                && (ctx.qs as any).topicsPassTried !== true) {
                (ctx.qs as any).topicsPassTried = true;
                try {
                    // [S2-D / KL-2 — fix] Фоновый topics-pass получает КОПИЮ qs
                    // с trace=null: телеметрия скана (topicsScanFiles/
                    // topicsScanMs из KM-5) и прочие записи НЕ мутируют
                    // финализированный трейс запроса. Мутации межраундовых
                    // гардов (topicsPassTried) выполняются на ctx.qs ВЫШЕ —
                    // копия их не теряет. executeTopicsPass qs не пишет.
                    const bgQs: QueryState = { ...ctx.qs, trace: null };
                    const foundTopics = await awaitSearch(qs.execution, () => this.executeTopicsPass(ctx.concepts, bgQs));
                    const topicCandidates = ctx.opts.forceBook ? foundTopics?.filter(c => c.filePath === ctx.opts.forceBook) : foundTopics;
                    // [FIX v3.2 / RARE-SUBJECT] Тот же main-coverage гейт, что и
                    // в синхронной цепочке: key-3-only главы («Дозировка»/
                    // «Терапия»-секции чужих препаратов) не подгружаются в полку
                    // при живом main-субъекте — глубокие уровни (domain R2 / body)
                    // должны дать релевантное, а подзаголовочные главы — шум.
                    // main-субъекта нет (катаген-класс) → темы легитимны.
                    if (topicCandidates && topicCandidates.length > 0
                        && topicsPassCoversMain(ctx.concepts as any, topicCandidates)) {
                        finalizeShelfScores(topicCandidates, 'explosion', { stashRawScore: true });
                        debug?.info?.('[W3/B2] фоновая подгрузка: раунд родителей пуст → topics-pass дал главы', {
                            count: topicCandidates.length,
                            top: topicCandidates.slice(0, 3).map(c => c.heading.slice(0, 50)),
                        });
                        candidates = topicCandidates;
                    } else if (topicCandidates && topicCandidates.length > 0) {
                        debug?.info?.('[W3/B2] фоновая подгрузка: topics-pass дал только key-3 главы (main не покрыт) — отброшены, глубину дают domain/body', {
                            count: topicCandidates.length,
                            mains: ctx.concepts.filter(c => c.isMain === true).map(c => c.source?.slice(0, 40)),
                            top: topicCandidates.slice(0, 3).map(c => c.heading.slice(0, 50)),
                        });
                    }
                } catch (e) {
                    qs.execution?.check();
                    debug?.debug?.('[W3/B2] фоновый topics-pass упал (non-fatal)', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }
            if (ctx.opts.forceBook && candidates) candidates = candidates.filter(c => c.filePath === ctx.opts.forceBook);
            const relatedCandidates = (ctx.qs.shelfCandidates ?? []).filter(candidate =>
                candidate.relatedTopic && (!ctx.opts.forceBook || candidate.filePath === ctx.opts.forceBook));
            if ((!candidates || candidates.length === 0) && !relatedCandidates.length) {
                debug?.info?.('[Ф3/HF11] фоновый проход: расширений не найдено', { durationMs: Date.now() - t0 });
                if (parentStatusChanged && cursor && bundle.cursor === cursor) {
                    for (const cb of this.host.expansionReadyCallbacks) {
                        qs.execution?.check();
                        try { cb(cursor, 0, false); } catch { qs.execution?.check(); }
                    }
                }
                return 0;
            }
            if (!cursor || !Array.isArray(cursor.shelf)) {
                debug?.debug?.('[Ф3/HF11] фоновый проход: курсор/полка исчезли — результат отброшен');
                return 0;
            }
            // [FIX P1-3 = C1.1 / OVERHAUL] Anti-staleness по ССЫЛКЕ, а не по
            // полю. Прежняя проверка `cursor.cursorId !== cursorId` читала
            // поле ТОГО ЖЕ объекта, ссылка на который захвачена ДО поиска —
            // условие константно false, guard никогда не срабатывал, а
            // результаты пушлись в полку осиротевшего (закрытого) курсора.
            // Замена курсора всегда происходит как bundle.cursor = {…} —
            // НОВЫЙ объект; старый неизменен. Re-fetch + сравнение ссылок —
            // паттерн соседних функций (maybeLaunchDeferredExtendedPass /
            // runDeferredPassWithRounds). Работает и для перелистывания
            // (клон с тем же cursorId — CursorNavigator:722-752), и для
            // свитча главы (после P2-16 — ещё и id ротируется).
            if (bundle.cursor !== cursor) {
                debug?.debug?.('[Ф3/HF11] фоновый проход: курсор заменён (stale) — результат отброшен', {
                    launchCursorId: cursorId, currentCursorId: bundle.cursor?.cursorId,
                });
                return 0;
            }
            const requirements = searchRequirements(ctx.concepts, ctx.qs);
            const query = ctx.qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
            candidates ??= [];
            let newEntries = this.buildDeferredShelfEntries(candidates, ctx.scoreTokens, cursor.shelf, true, requirements, query);
            const shelfKeys = new Set([...cursor.shelf, ...newEntries].map(shelfEntryKey));
            for (const candidate of relatedCandidates) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();
                const entry: ShelfEntry = {
                    outlinePath: candidate.filePath, bookName: candidate.noteName,
                    heading: candidate.heading, headingRaw: candidate.headingRaw,
                    headingChain: candidate.headingChain, kind: candidate.kind,
                    score: candidate.score, relatedTopic: true, needsSourceCheck: true,
                    isWeakAlternative: true, queryEvidence: 'related', extendedPass: true,
                    retrievalQuality: candidate.retrievalQuality,
                };
                const key = shelfEntryKey(entry);
                if (shelfKeys.has(key)) continue;
                shelfKeys.add(key);
                newEntries.push(entry);
            }
            // [HOTFIX-9/FIX-1] Бейджи «без перевода» для новых записей — тот же
            // fast-path, что и для родной полки (extractPdfWikilink из заголовка).
            if (newEntries.length) try {
                await awaitSearch(qs.execution, () => this.host.shelfAssembly.preResolveShelfTranslations(newEntries));
            } catch { qs.execution?.check(); /* non-fatal: бейджи останутся undefined */ }
            qs.execution?.check();
            if (bundle.cursor !== cursor) return 0;
            newEntries = newEntries.filter(e => !e.parentCandidate ||
                (e.originalBodyEvidence?.status === 'confirmed' && e.originalBodyEvidence.current?.() === true));
            // A resumed parent route may strengthen evidence for a chapter that
            // is already displayed. Refresh that entry in place without moving
            // the cursor or adding another row. Do this only after the last
            // await and re-check the proof guard immediately before mutation.
            const existing = new Map(cursor.shelf.map(entry => [shelfEntryKey(entry), entry]));
            let updated = 0;
            for (const candidate of candidates) {
                qs.execution?.check();
                const entry = existing.get(shelfEntryKey({ outlinePath: candidate.filePath, heading: candidate.heading, headingRaw: candidate.headingRaw }));
                const proof = candidate.originalBodyEvidence;
                if (!entry || !proof || proof.status !== 'confirmed' || proof.current?.() !== true) continue;
                const previous = entry.originalBodyEvidence;
                // The continuation can mutate the exact proof object already
                // referenced by the shelf. Compare with its last displayed
                // quality snapshot, not that now-mutated proof object.
                const oldProximity = entry.retrievalQuality?.proximity
                    ?? (previous !== proof ? previous?.proximity : undefined);
                const oldLevel = previous?.current?.() === false ? -1 : oldProximity?.level ?? -1;
                const newLevel = proof.proximity?.level ?? -1;
                const improved = newLevel > oldLevel || (newLevel === oldLevel && newLevel >= 0
                    && (proof.proximity?.span ?? Infinity) < (oldProximity?.span ?? Infinity));
                const parentImproved = (proof.parentProximity?.level ?? -1) > (parentLevelBefore.get(entry) ?? -1);
                if (!improved && !parentImproved) continue;
                const support = proof.pages.map(p => p.snippet).join('\n\n');
                const quality = assessRetrieval(candidate.heading, support, requirements, query, {
                    pages: proof.pages.map(p => ({ page: p.page, text: p.snippet })),
                    chapter: { from: proof.from, to: proof.to, verified: true },
                });
                if (proof.current?.() !== true) continue;
                entry.originalBodyEvidence = proof;
                if (qualityRank(quality) >= qualityRank(entry.retrievalQuality)) entry.retrievalQuality = quality;
                entry.matchExcerpt = quality.evidence || support || undefined;
                entry.mapRescuePages = proof.pages.map(p => p.page);
                entry.queryEvidence = candidate.queryEvidence;
                if (quality.status === 'direct') {
                    entry.needsSourceCheck = false;
                    entry.isWeakAlternative = false;
                    entry.relatedTopic = false;
                    entry.parentCandidate = candidate.parentCandidate;
                }
                qs.execution?.diagnostics?.recordCandidate?.(shelfEntryKey(entry), {
                    stage: 'parents.shelf', outcome: 'proof-updated', status: entry.retrievalQuality?.status,
                    matchedPages: proof.pages.slice(0, 8).map(page => page.page),
                });
                updated++;
            }
            if (!newEntries.length && !updated) {
                if (parentStatusChanged) for (const cb of this.host.expansionReadyCallbacks) {
                    qs.execution?.check();
                    if (bundle.cursor !== cursor) break;
                    try { cb(cursor, 0, false); } catch { qs.execution?.check(); }
                }
                return 0;
            }
            cursor.shelf.push(...newEntries);
            for (const entry of newEntries) qs.execution?.diagnostics?.recordCandidate?.(shelfEntryKey(entry), {
                stage: 'parents.shelf', outcome: 'added', status: entry.retrievalQuality?.status,
                reason: entry.retrievalQuality?.reason, score: entry.score,
            });
            // Reorder only the parent rows; keep other rows stable and preserve
            // the selected entry by identity when its position changes.
            const currentEntry = cursor.currentIndex >= 0 ? cursor.shelf[cursor.currentIndex] : undefined;
            const parentPositions = cursor.shelf.flatMap((entry, index) => entry.parentCandidate ? [index] : []);
            const parentRows = parentPositions.map(index => cursor.shelf[index]);
            parentRows.sort((a, b) => {
                const strength = (entry: ShelfEntry) => entry.originalBodyEvidence?.status === 'confirmed'
                    && entry.originalBodyEvidence.current?.() === true
                    ? entry.originalBodyEvidence.parentProximity?.level ?? 0 : 0;
                return strength(b) - strength(a) || compareEvidencePriority(a, b);
            });
            parentPositions.forEach((position, index) => { cursor.shelf[position] = parentRows[index]; });
            if (currentEntry) cursor.currentIndex = cursor.shelf.indexOf(currentEntry);
            this.host._lastExpansion = { cursorId, addedCount: newEntries.length, shelf: cursor.shelf, at: Date.now() };
            qs.execution?.diagnostics?.record('shelf.publication', {
                lane: 'parents/topics', newRows: newEntries.length, proofUpdates: updated,
                shelf: cursor.shelf.length, supported: supportedResultCount(cursor.shelf),
                examples: newEntries.slice(0, 8).map(entry => ({ heading: entry.heading, file: entry.outlinePath })),
                incomplete: bundle.searchIncomplete,
            }, { newRows: newEntries.length, proofUpdates: updated });
            debug?.info?.('[Ф3/HF11] фоновый проход: главы ПОДГРУЖЕНЫ в полку', {
                added: newEntries.length,
                updated,
                shelfCount: cursor.shelf.length,
                topAdded: newEntries.slice(0, 5).map(e => ({
                    heading: e.heading.slice(0, 50), book: e.bookName.slice(0, 30), score: Math.round(e.score),
                })),
                durationMs: Date.now() - t0,
            });
            // Пассивное событие: без подписчиков — просто мутация полки
            // (следующее открытие dropdown увидит записи).
            for (const cb of this.host.expansionReadyCallbacks) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();
                if (bundle.cursor !== cursor) return newEntries.length;

                try { cb(cursor, newEntries.length); } catch { qs.execution?.check(); /* подписчик не валит движок */ }
            }
            // [ВОЛНА 9 / DEEP-YIELD] Возврат added-count оркестратору раундов
            // (runDeferredPassWithRounds решает по ПОСЛЕ-РАУНДНОЙ полке, не
            // по данным этого счётчика — но честный возврат дешевле второго чтения).
            return newEntries.length;
        } catch (e) {
            qs.execution?.check();
            debug?.warn?.('[Ф3/HF11] фоновый проход упал (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
                durationMs: Date.now() - t0,
            });
            return 0;
        } finally {
            if (this.host._activeExpansionCursorId === cursorId) this.host._activeExpansionCursorId = undefined;
        }
    }


    /**
     * [ВОЛНА 10 / DOMAIN-R2] Фоновый раунд 2 — форс-переход ИСХОДНОГО запроса
     * в domain search (правка владельца к волне 9: «не по parents-терминам, а
     * по оригинальным концептам»): домены определяются по ОРИГИНАЛЬНЫМ
     * концептам (ctx.concepts — ссылка, не копия и не родители), скоуп —
     * доменные translation-файлы (тот же resolveDomainScope, что у
     * синхронного domain-поиска), тело ищется body-движком по оригинальным
     * концептам (AND-фильтр main-концептов — как у domain search).
     *
     * Распределение по времени («с большим распределением» — запрос
     * владельца): старт только после окна 1600 мс (оркестратор),
     * yieldToEventLoop между КАЖДЫМ шагом раунда (домены → скоуп → поиск →
     * мердж), anti-staleness повторной проверкой курсора ПОСЛЕ тяжёлой
     * операции (семантика раунда 1: мутация отстранённого курсора безвредна —
     * UI на новом курсоре, событие фильтруется подписчиком по cursorId).
     *
     * Результат — записи полки body-качества (outline-резолв, дедуп по главам,
     * matchedTerms, matchExcerpt, species-штраф — bodyBuildShelf), дедуп
     * против текущей полки (mergeDomainShelfEntries), метка extendedPass —
     * та же UI-подсветка «подгружено фоном», что у раунда 1. Любая ошибка —
     * non-fatal (I9-3): полка не расширяется, движок жив.
     */
    private async runDeferredDomainRound(
        ctx: DeferredPassCtx,
        bundle: LibraryBundle,
    ): Promise<number> {
        const qs = ctx.qs;
        qs.execution?.check();
        const debug = DebugLogger.lib;
        const t0 = Date.now();
        const cursor = bundle.cursor;
        const cursorId = cursor?.cursorId;
        // Форс-домен не имеет смысла, если body-канал запрещён режимом сбора
        // (forceBodySearch НЕ гейтит — прецедент DS-1 FIX: domain-exploring
        // работает и для Force Deep Search).
        if (ctx.opts.forceLibraryMode === true) {
            debug?.info?.('[Ф3/HF11-R2D] раунд 2 пропущен: forceLibraryMode — body-канал запрещён');
            return 0;
        }
        // ОРИГИНАЛЬНЫЕ концепты запроса — НЕ родители, НЕ explosion-термы.
        const concepts = ctx.concepts;
        const domains = this.host.intake.detectDomainsFromConcepts(concepts);
        if (domains.length === 0) {
            debug?.info?.('[Ф3/HF11-R2D] раунд 2 пропущен: у оригинальных концептов нет доменов', {
                concepts: concepts.length,
            });
            return 0;
        }
        this.host._activeExpansionCursorId = cursorId;
        try {
            // [FIX P2-10 / OVERHAUL] Каждый шаг раунда 2 — через
            // deferredRoundBoundaryYield (yieldToEventLoop + llmBusy-ожидание),
            // как у раунда 1 (:823-824, :851). Прежние голые yieldToEventLoop
            // уступали только макрозадачу — ожидания простоя LLM не было.
            await awaitSearch(qs.execution, () => this.deferredRoundBoundaryYield(ctx.qs));
            const scope = await awaitSearch(qs.execution, () => this.resolveDomainScope(domains, qs.execution));
            const allowedTranslations = qs.translationPaths?.();
            if (scope && allowedTranslations) {
                scope.scopeTransPaths = new Set([...scope.scopeTransPaths].filter(path => allowedTranslations.has(path)));
            }
            if (scope && ctx.opts.forceBook) {
                const allowed = new Set(await this.resolveForcedBookTranslations(ctx.opts.forceBook, qs.execution));
                scope.scopeTransPaths = new Set([...scope.scopeTransPaths].filter(path => allowed.has(path)));
            }
            await awaitSearch(qs.execution, () => this.deferredRoundBoundaryYield(ctx.qs));
            if (!scope || scope.scopeTransPaths.size === 0) {
                debug?.info?.('[Ф3/HF11-R2D] раунд 2: доменный скоуп пуст — расширять нечем', {
                    domains,
                });
                return 0;
            }
            // [S2-D / KL-2 — fix] Фоновый доменный раунд получает КОПИЮ qs с
            // trace=null: вложенный конвейер (acquireBodyMatches →
            // collectCandidates → a1/b1/coverage-счётчики) пишет в null —
            // финализированный трейс запроса не мутируется постфактум
            // (класс U-8). SE-снапшот/домены доступны через spread; мутации
            // диагностики фонового раунда (bodyCacheAliasDiag) на копии —
            // терять их и нужно (фон не должен трогать стейт запроса).
            const bgQs: QueryState = { ...ctx.qs, trace: null };
            const entries = await awaitSearch(qs.execution, () => this.host.bodyContour.searchDomainShelfEntries(
                concepts, ctx.opts, ctx.scoreTokens, bgQs, Array.from(scope.scopeTransPaths),
            ));
            await awaitSearch(qs.execution, () => this.deferredRoundBoundaryYield(ctx.qs));
            // Anti-staleness ПОСЛЕ тяжёлой операции: курсор мог замениться,
            // пока шёл body-поиск. [FIX P1-3 / OVERHAUL] Сверка по ССЫЛКЕ —
            // прежняя cursorId-таутология была константно false (поле того
            // же объекта), результаты уходили в осиротевшую полку.
            if (!cursor || !Array.isArray(cursor.shelf) || bundle.cursor !== cursor) {
                debug?.debug?.('[Ф3/HF11-R2D] раунд 2: курсор заменён (stale) — результат отброшен', {
                    launchCursorId: cursorId, currentCursorId: bundle.cursor?.cursorId,
                });
                return 0;
            }
            if (entries.length === 0) {
                debug?.info?.('[Ф3/HF11-R2D] раунд 2: доменный поиск по оригинальным концептам пуст', {
                    domains, durationMs: Date.now() - t0,
                });
                return 0;
            }
            // [ITER-2] Требования ОРИГИНАЛЬНОГО запроса — тот же гейт, что и
            // у основного поиска (buildDeferredShelfEntries волны родителей).
            const verifiedEntries = this.mergeDomainShelfEntries(entries, [], searchRequirements(concepts, qs));
            const progress = await this.runDeferredBodySearch(qs, bundle, cursor, async function* () { yield verifiedEntries; });
            debug?.info?.('[Ф3/HF11-R2D] раунд 2: доменный проход завершён', {
                ...progress,
                shelfCount: cursor.shelf.length,
                durationMs: Date.now() - t0,
            });
            return progress.added + progress.updated;
        } catch (e) {
            qs.execution?.check();
            debug?.warn?.('[Ф3/HF11-R2D] раунд 2 упал (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
                durationMs: Date.now() - t0,
            });
            return 0;
        } finally {
            if (this.host._activeExpansionCursorId === cursorId) this.host._activeExpansionCursorId = undefined;
        }
    }

    /**
     * [ВОЛНА 10 / DOMAIN-R2] Мердж записей доменного раунда в текущую полку:
     * дедуп по (outlinePath, heading) — тот же ключ, что у раунда 1
     * (shelfEntryKey); body-специфика сбрасывается (visited/isTopMatch/
     * currentPage — фоновая запись не занимает слот активного выбора и не
     * подделывает «top match» подсветку), метка extendedPass: true — та же
     * UI-подсветка «подгружено фоном»/«🔎+», что у раунда 1; сниппет
     * matchExcerpt сохраняется (tooltip волны 8 — контекст находки).
     */
    private mergeDomainShelfEntries(
        entries: ShelfEntry[],
        existingShelf: ShelfEntry[],
        // [ITER-2 / единая верификация] НЕНУЛЕВОЙ массив требований включает
        // гейт основного поиска (domain-волна): запись без retrievalQuality
        // или слабее shelf-alternative не попадает на полку — тот же порог,
        // что у bodyBuildShelf → selectShelfEntries. Undefined (body-волны
        // континуации) — прежняя семантика «только дедуп»: их записи уже
        // прошли свой конвейер (bodyBuildShelf) и в тестовых генераторах
        // могут нести только score.
        requirements?: SearchRequirement[],
    ): ShelfEntry[] {
        const gate = Array.isArray(requirements) && requirements.length > 0 ? requirements : null;
        const existingKeys = new Set<string>(existingShelf.map(shelfEntryKey));
        const out: ShelfEntry[] = [];
        for (const e of entries) {
            const key = shelfEntryKey(e);
            if (existingKeys.has(key)) continue;
            if (gate && (!e.retrievalQuality
                || (e.retrievalQuality.status !== 'direct'
                    && !isShelfAlternative(e.retrievalQuality, gate)))) continue;
            existingKeys.add(key);
            out.push({
                ...e,
                visited: false,
                isTopMatch: undefined,
                currentPage: undefined,
                extendedPass: true,
            });
        }
        return out;
    }


    /**
     * [HOTFIX-11] Конверсия extended-кандидатов в записи полки — паттерн
     * deepResolveChapterAndShelf (цепочка заголовков из metadataCache,
     * matchedTerms по чистке wikilink, kind/parentCandidate/domainPriority),
     * плюс дедуп против существующей полки (filterNewShelfEntries) и метка
     * extendedPass: true (UI-подсветка «подгруженных» записей).
     */
    private buildDeferredShelfEntries(
        candidates: Candidate[],
        scoreTokens: string[],
        existingShelf: ShelfEntry[],
        // [FIX P3-25 / OVERHAUL] Метка extendedPass = «подгружено ФОНОМ» —
        // только для записей фоновой подгрузки. Синхронная цепочка (topics→
        // body-полка, вызов из runQueryFallbackChain) прежде тоже получала
        // метку — tooltip «🔎+ подгружено расширенным поиском (фоном)» лгал
        // о происхождении синхронно добавленных глав.
        background: boolean = true,
        requirements: SearchRequirement[] = [],
        query: string = '',
    ): ShelfEntry[] {
        const existingKeys = new Set<string>(existingShelf.map(shelfEntryKey));
        // [HOTFIX-11] Ключ дедупа кандидата — по filePath (outline-заметка) как
        // outlinePath записи полки (Candidate не несёт поля outlinePath).
        const incoming = candidates.map(c => ({ outlinePath: c.filePath, heading: c.heading, headingRaw: c.headingRaw }));
        const keep = filterNewShelfEntries(existingKeys, incoming);
        const out: ShelfEntry[] = [];
        const headingsByFile = new Map<string, Array<{ level: number; heading: string }>>();
        for (const idx of keep) {
            const c = candidates[idx];
            if (requirements.length) {
                const proofCurrent = c.parentCandidate ? c.originalBodyEvidence?.current?.() === true : c.originalBodyEvidence?.current?.() !== false;
                const support = proofCurrent
                    ? c.originalBodyEvidence?.pages?.map(p => p.snippet).join('\n\n') ?? '' : '';
                c.retrievalQuality = assessRetrieval(c.heading, `${c.sectionText ?? ''}\n\n${support}`, requirements, query, c.originalBodyEvidence?.status === 'confirmed' && proofCurrent ? {
                    pages: c.originalBodyEvidence.pages.map(p => ({page: p.page, text: p.snippet})),
                    chapter: {from: c.originalBodyEvidence.from, to: c.originalBodyEvidence.to, verified: true},
                } : undefined);
                if (c.retrievalQuality.status !== 'direct' && !isShelfAlternative(c.retrievalQuality, requirements)) continue;
            }
            let chain: string[] = c.headingChain ?? [];
            try {
                if (c.filePath && !headingsByFile.has(c.filePath)) {
                    const file = this.host.app.vault.getAbstractFileByPath(c.filePath);
                    if (file instanceof TFile) {
                        const cache = this.host.app.metadataCache.getFileCache(file);
                        headingsByFile.set(c.filePath, cache?.headings ?? []);
                    } else {
                        headingsByFile.set(c.filePath, []);
                    }
                }
                const fileHeadings = headingsByFile.get(c.filePath) ?? [];
                if (!chain.length && fileHeadings.length > 0 && c.heading) {
                    const raw = c.headingRaw.replace(/^\s*#{1,6}\s*/, '').trim().toLowerCase();
                    const exact = fileHeadings.map((h, i) => ({ h, i })).filter(({ h }) => h.heading.toLowerCase() === raw);
                    const labels = fileHeadings.map((h, i) => ({ h, i })).filter(({ h }) => h.heading.toLowerCase() === c.heading.toLowerCase());
                    const headingIdx = exact.length === 1 ? exact[0].i : labels.length === 1 ? labels[0].i : -1;
                    if (headingIdx >= 0) chain = this.host.chapterMap.buildHeadingChain(fileHeadings, headingIdx);
                }
            } catch { /* chain — необязательный бонус для tooltip */ }
            // [WIKILINK-CLEAN] Та же чистка PDF-wikilink, что и родной полке.
            const matchedTerms = this.host.computeMatchedTerms(
                scoreTokens,
                stripPdfWikilinks(cleanHeadingForScoring(c.heading)),
                chain.map(ch => stripPdfWikilinks(cleanHeadingForScoring(ch))),
            );
            out.push({
                outlinePath: c.filePath,
                bookName: c.noteName,
                heading: c.heading,
                headingRaw: c.headingRaw,
                score: c.score,
                visited: false,
                matchedTerms,
                headingChain: chain.length > 0 ? chain : undefined,
                kind: c.kind,
                originalBodyEvidence: c.originalBodyEvidence,
                queryEvidence: c.queryEvidence,
                retrievalQuality: c.retrievalQuality,
                matchExcerpt: c.retrievalQuality?.evidence || c.sectionText || undefined,
                parentCandidate: c.parentCandidate === true ? true : undefined,
                domainPriority: c.domainPriority === true ? true : undefined,
                // [REGRESSION-FIX v3.1 / D4] Page-hints map-хитов (B1/topics-pass)
                // переживают конверсию в запись полки — фокус при переключении главы.
                mapRescuePages: Array.isArray((c as any).mapRescuePages)
                    ? [...(c as any).mapRescuePages] : undefined,
                extendedPass: background === true ? true : undefined, // [FIX P3-25] только фон — «подгружено фоном»
            });
        }
        return out;
    }

}

import { verifyCandidatePages } from './CandidatePageProof';
import { assessRetrieval, evidenceHeading, searchRequirements, freshSearchBundle, isShelfAlternative } from './RetrievalQuality';
import { directionConflict } from './QueryConstraints';
import { awaitSearch } from './SearchExecution';
import { chapterBounds } from './ChapterSearch';
import { countParentConceptsInText } from './LibraryScoring';
import { inspectSearchEvidence, supportedResultCount, supportedSourceCount, type AliasEvidence } from './SearchEvidence';
import { searchAliasCount, termPagesGet } from '../TextUtils';
import { resultKey } from './ResultIdentity';
// ============================================================================
//  LibraryCandidateCollector.ts — сборка кандидатов библиотечного поиска
//  (этап S2 конвейера gather).
//
//  Обязанности:
//   - collectCandidates: построение кандидатов из результатов каскада (S1)
//     с полной evidence-декомпозицией (ScoredCandidateData), kind-заполнение,
//     L0-очередь верификации пирамиды, body-проверка (v1/v2), coverage-фильтр
//     с мягкими штрафами и нормализация партии к шкале полки [0.01, 100];
//     [FIX D / v3.6] канальный evidence-пол — реальный канальный матч
//     (frontmatter/filename/callout-title/callout-body/list) при формульном
//     evidence 0 переживает жёсткий дроп №1 (внизу полки);
//   - filterAndFallbackCandidates: финальный фильтр + решение о расширенном
//     пассе — синхронная цепочка или отложенный фоновый проход (qs.deferredCtx).
//
//  Потребители: фасад LibraryRetriever (gatherInner → collectCandidates /
//  filterAndFallbackCandidates), LibraryExtendedPass (раунд родителей →
//  collectCandidates с собственным трейсом). Цепочка заголовков кандидата —
//  через host.chapterMap (LibraryChapterMapIndex.buildHeadingChain).
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { TraceCollector } from './SearchTrace';
import { wbContainsStem, wbContainsStemLoose, checkConceptsCoverage, cleanHeadingForScoring, extractPdfWikilink, stripPdfWikilinks, phraseIntersectPages, buildMapRescueQueryPack, evaluateMapRescue, yieldToEventLoop } from '../TextUtils';
import { isMainConcept } from '../concepts/ConceptBuilder';
import type { Concept } from '../concepts/ConceptBuilder';
// [ВОЛНА 18 / RELATIONS] Тир-множитель отношения запроса (чистый модуль).
import { computeRelationTier } from '../concepts/QueryRelationDetector';
import type { ConceptClass } from './LibraryAliasDictionary';
import { matchBookTags, getEffectiveDomainTags, resolveThematicBoostConfig, computeThematicBoostByKind } from './LibraryThematicTags';
import type { TagMatchResult } from './LibraryThematicTags';
import type { BodySearchCache } from './BodySearchCache';
import type { LibraryBundle, LibraryGatherOptions, Candidate } from './LibraryRetrieverTypes';

import { computeRawChapterEvidence, applySoftPenalties, combineHeadingBlock, candidateOrderComparator, candidateOrderComparatorV2, HEADING_BLOCK_CAP, computeSpeciesMismatchPenalty, computeWeightedCoverage, computeSoftFilterPenalty, computeCoveragePenalty, computeCoverageBonus, computeBodyMatchBonus, computeSubjectSubsubjectBoost, computeHeadingDiversityBonus, computeHeadingConcentrationBonus, computeMatchKindBoost, resolveExtendedPassTrigger, computeInChapterScore, idfFile, InChapterPresenceEntry, hasPriorityTag, hasPriorityMarkerInHeading, computePriorityTagBoost, resolvePriorityTagNames, PRIORITY_TAG_BOOST_DEFAULT, computeAnchorBoost, computeMapBoost, dedupCandidatesByShelfKey, ScoredCandidate } from './LibraryScoring';
import type { SpeciesMismatchResult } from './LibraryScoring';
import { finalizeShelfScores } from './LibraryShelfFinalizer';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

// ── [FIX D / v3.6 / CHANNEL EVIDENCE-FLOOR] ─────────────────────────────────
// Аудит Task 26 («центробласт»/«иммунобласт», deep search → пустой контекст):
// «поиск нашёл — скоринг выбросил». Поисковый движок засчитывает матчи в
// frontmatter / имени файла / callout-title / callout-body / списках, а
// формула evidence (computeRawChapterEvidence) видит ТОЛЬКО heading/body/chain
// — для редких несловарных терминов канальное место оказывается ЕДИНСТВЕННЫМ
// местом матча → evidence 0 → preScore 0 → жёсткий дроп №1 (score <= 0)
// убивал НАЙДЕННОЕ (в трейсе: «soft-penalty summary: total 1/3, kept 0»).
//
// Решение (владелец, «D + E», 2026-10-02): канальный evidence-пол — если матч
// пришёл из реального канального kind'а, а формула дала 0, кандидат получает
// минимальный evidence CHANNEL_EVIDENCE_FLOOR вместо нуля: переживает дроп №1
// и стоит ВНИЗУ полки — matchKindBoost (×0.8–×2.0 по каналу), softFilterPenalty
// (×0.3 — main запроса не сматчен) и coveragePenalty (×0.3) держат его ниже
// любого кандидата с формульным evidence (слабейший ≈ 1.0). Поле chapterEvidence
// кандидата остаётся ЧЕСТНЫМ (0) — пол живёт только в score; полка
// (LibraryShelfAssembly «совпало токенов») и трейс не показывают фантом.
//
// Виды каналов: frontmatter / filename / callout-title / callout-body / list —
// места матча, НЕ попадающие в heading/sectionText формулы evidence.
// 'heading'/'body' НЕ входят: их место матча формула считает сама (0 там —
// фантом, а не разрыв семантик); легаси 'callout' — вне списка (современные
// версии плагина эмитят callout-title/callout-body).
const CHANNEL_EVIDENCE_FLOOR_KINDS: ReadonlySet<string> = new Set([
    'frontmatter', 'filename', 'callout-title', 'callout-body', 'list',
]);
/** Минимальный evidence канального матча: 10× ниже слабейшего формульного
 *  (bodyScore 1 × bodyBoost 1 = 1.0) — порядок полки не искажается. */
const CHANNEL_EVIDENCE_FLOOR = 0.1;

/**
 * Локальное расширение Candidate полями LibraryScoring (ScoredCandidate +
 * мягкие штрафы). Базовый Candidate общий для всего проекта и не меняется
 * здесь — расширение через пересечение типов.
 *
 * Названия списков: headingMatchedConcepts на Candidate — ЧИСЛО (счётчик для
 * debug-лога), поэтому Concept[]-версия названа headingMatchedConceptsList,
 * чтобы не конфликтовать с ScoredCandidate.headingMatchedConcepts (Concept[]).
 *
 * Назначение полей — входы collectCoverageFilter и трейс-декомпозиция:
 *   - *MatchedConceptsList — какие концепты совпали (heading / body / все);
 *   - headingScore/bodyScore/chainScore/boosts — сырые компоненты evidence;
 *   - score-chain множители (thematicBoost, headingConcentrationBonus,
 *     matchKindBoostValue, bookFactor, orderBonus, headingBlock) — значения
 *     уже посчитаны в collectBuildOneCandidate и хранятся только для лога
 *     'candidate: score-chain' (в сам скор попадают позже, через цепочку
 *     штрафов);
 *   - поля пирамиды (unverified, inChapterScore, inChapterVerified, l1*) —
 *     verified-first сортировка и диагностика;
 *   - priority/priorityTagBoost/anchorNote/anchorBoostValue — теги приоритета
 *     и якорные сигналы.
 */
export type ScoredCandidateData = {
    headingChain?: string[];
    matchedConceptsList?: Concept[];
    headingMatchedConceptsList?: Concept[];
    bodyMatchedConceptsList?: Concept[];
    headingScore?: number;
    bodyScore?: number;
    chainScore?: number;
    headingBoost?: number;
    bodyBoost?: number;
    chainBoost?: number;
    softFilterPenalty?: number;
    subsubjectBoost?: number;
    weightedCoverage?: number;
    // Поля body-проверки (заполняет bodyCheckPass).
    bodyMatchCount?: number;        // страниц с main-концептом в теле (окно главы)
    bodyMatchBonus?: number;         // ×1.0 / ×1.2 / ×1.5 по bodyMatchCount
    bodyChecked?: boolean;          // тело реально проверялось bodyCheckPass
                                    // (диагностика/трейс; читателей-решателей
                                    // нет — судьбу кандидата определяет
                                    // правило additional-only в coverage-фильтре)
    // [W1 / A1 — OVERHAUL v3] Кандидат получил «гражданство» через termPages-
    // лукап вне пирамиды (main найден в теле главы). Диагностика/трейс;
    // судьбу кандидата это уже решило (main в matchedConceptsList →
    // additional-only дроп №3 не срабатывает, floor-штрафа НЕТ — доказательство
    // сильнее uncovered-токена). Читается логом и golden-счётчиком
    // a1BodyUpgrades.
    a1Upgraded?: boolean;
    // [W2 / B1 — OVERHAUL v3] Вердикты map-rescue (строки карты главы,
    // b1MapRescuePass ДО coverage-фильтра): тир/floor/страницы тира
    // (page-focus в deep), подтверждённый вид. mapRescueText — строки карты
    // для species-каскада (уровень 3); speciesPreResult — превердикт по
    // заголовку+имени книги (переиспользуется при пустой карте).
    mapRescueTier?: 0 | 1 | 2 | 3;
    mapRescueFloor?: number;
    mapRescuePages?: number[];
    /** [W5] Сколько РАЗНЫХ фраз совпало в строках тира (T2b-компонент буста). */
    mapRescuePhraseCount?: number;
    mapRescueSpeciesConfirmed?: boolean;
    mapRescueText?: string;
    speciesPreResult?: SpeciesMismatchResult;
    // Множители полной мультипликативной цепочки — собираются в
    // collectBuildOneCandidate, логируются как 'candidate: score-chain'
    // в collectCoverageFilter. Диагностика, не математика.
    thematicBoost?: number;              // ×1.0–×3.75 (class/domain/both)
    headingConcentrationBonus?: number;  // ×0.7–×2.0
    matchKindBoostValue?: number;        // ×1.0 / ×1.5 / ×2.0 по типу матча
    bookFactor?: number;                 // (1 + wBook × bookPrior)
    // Порядок слов запроса в заголовке (×1.0/×1.3/×1.5) — уже включён в
    // chapterEvidence; хранится для score-chain лога (декомпозиция).
    orderBonus?: number;
    orderMatchedUnits?: number;
    orderAdjacentPairs?: number;
    // Комбинированный заголовочный блок (≤ HEADING_BLOCK_CAP).
    headingBlock?: number;
    headingBlockSaturated?: boolean;
    // [FIX D / v3.6 / CHANNEL EVIDENCE-FLOOR] Канальный evidence-пол применён
    // (поиск нашёл термин в frontmatter/filename/callout-title/callout-body/
    // list, а формула evidence дала 0): кандидат живёт на полке внизу, а не
    // умирает в дропе №1. Диагностика (score-chain лог + funnel-счётчик);
    // глава уже решена score'ом на этапе построения.
    channelEvidenceFloor?: number;
    aliasEvidence?: AliasEvidence[];
    // Штраф видового несоответствия — хранится на кандидате для
    // трейс-декомпозиции (SearchTrace.harvestCandidates читает через
    // any-cast). Диагностическое поле: итог уже посчитан applySoftPenalties.
    speciesMismatchPenalty?: number;
    // [ВОЛНА 18 / RELATIONS] Тир отношения запроса (T1/T2/T3/S1/S2/S0/cmp)
    // — диагностика (лог '[Relation] conj tiers', полка DeepSearch не читает).
    relationTierLabel?: string;
    // Поля пирамиды верификации:
    unverified?: boolean;          // вне L0-очереди или cache-miss
    inChapterScore?: number;       // L2: λ·IDF-presence + μ·coPage + ν·notInHeading
    inChapterVerified?: boolean;   // L2 посчитан (verified-first tie-break)
    l1Presence?: unknown;          // L1 per-concept presence (диагностика)
    l1CoPage?: boolean;            // L1 co-page (диагностика)
    l1IdfApprox?: boolean;         // L1 idfApprox-пометка
    // Теги приоритета и якоря.
    priority?: boolean;            // H1/H2 тег — bypass L0 + метка на полке
    priorityTagBoost?: number;     // ×1.25, кап priorityTagCap — в penalty-цепочке
    anchorNote?: boolean;          // книга поднята якорными сигналами A2/A3
    anchorBoostValue?: number;     // диагностика bookFactor × anchorBoost
};

export class LibraryCandidateCollector {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Сбор кандидатов из результатов каскада: построение (цепочки заголовков,
     * evidence, бусты), body-проверка, coverage-фильтр, сортировка и
     * нормализация к шкале полки.
     */
    public async collectCandidates(
        results: any[],
        scoreTokens: string[],
        noteTags: string[],
        concepts: Concept[],
        wBook: number,
        forceLibraryMode: boolean = false,
        qs: QueryState, // состояние запроса (настройки, трейс, контекст)
        trace?: TraceCollector | null, // трейс раунда родителей (иначе qs.trace)
    ): Promise<Candidate[]> {
        qs.execution?.check();
        // Точка инструметрации: переданный трейс (раунд родителей) либо
        // qs.trace (основной конвейер).
        const tr = trace !== undefined ? trace : qs.trace;
        const headingsByFile = new Map<string, Array<{ level: number; heading: string }>>();
        const chainMemo = new Map<string, string[]>();

        // Кеш bookTags по filePath на ОДИН вызов collectCandidates: без него
        // readTagsByPath читался бы на каждый (результат × матч), по 5-20 раз
        // за gather. Кеш не сессионный — теги могли измениться между gather.
        const bookTagsCache = new Map<string, string[]>();
        const getBookTags = (filePath: string): string[] => {
            if (!filePath) return [];
            if (!bookTagsCache.has(filePath)) {
                bookTagsCache.set(filePath, this.host.readTagsByPath(filePath));
            }
            return bookTagsCache.get(filePath) ?? [];
        };

        // mainClasses считаются ОДИН раз на вызов. Предикат main — флаг
        // isMain (ConceptBuilder — единственный источник истины); дедуп
        // сохраняет порядок вставки. Мульти-классовые концепты дают все
        // свои классы (инсулин: drug + entity).
        const mainClasses: ConceptClass[] = [];
        const mainClassesSeen = new Set<string>();
        for (const c of concepts) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (isMainConcept(c) && !mainClassesSeen.has(c.class)) {
                mainClassesSeen.add(c.class);
                mainClasses.push(c.class);
            }
        }

        // Доменные теги — тоже один раз на вызов. domainKeys собираются из
        // main-концептов (классы drug/nosology/entity/laboratory), теги —
        // через getEffectiveDomainTags (учитывает override
        // settings.customDomainTagMapping — REPLACE, не append), затем
        // lowercase и передаются в collectBuildOneCandidate.
        // Пустой domain (нет _domains в JSON или у концепта нет поля) →
        // domainTags = [] — matchBookTags работает только по классам.
        const customDomainTagMapping = (this.host.plugin as any)?.settings?.customDomainTagMapping;
        const domainKeys = new Set<string>();
        for (const c of concepts) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!isMainConcept(c)) continue;
            if (!c.domain) continue;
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

        // Sub-step 1: построение кандидатов из результатов поиска.
        const candidates = await awaitSearch(qs.execution, () => this.collectBuildCandidates(
            results, scoreTokens, noteTags, concepts, wBook, forceLibraryMode,
            headingsByFile, chainMemo,
            getBookTags, mainClasses, domainTags,
            qs,
            trace,
        ));

        // Трейс-воронка: доля кандидатов новых каналов (filename/list/callout-*).
        if (tr && candidates.length > 0) {
            const NEW_CHANNEL_KINDS = new Set(['filename', 'list', 'callout-title', 'callout-body']);
            let newChannel = 0;
            for (const c of candidates) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();
                if (NEW_CHANNEL_KINDS.has(c.matchKind)) newChannel++;
            }
            tr.funnel({ newChannelCandidates: newChannel });
        }
        tr?.funnel({ candidatesBuilt: candidates.length }); // посылки S2 (билд + дедуп)

        // kind — свойство файла, известное ДО скоринга: ленивое заполнение
        // kind-кеша на уникальный filePath (батчинг), затем Candidate.kind.
        // Флаг OFF → Candidate.kind не заполняется (kind детектируется
        // пост-поиском в deep-резолвах).
        if (qs.se.kindAwareCollection === true && candidates.length > 0) {
            const uniquePaths = [...new Set(candidates.map(c => c.filePath))];
            await awaitSearch(qs.execution, () => Promise.all(uniquePaths.map(async p => {
                try { await awaitSearch(qs.execution, () => this.host.resolveFileKindCached(p, null, 0)); }
                catch { qs.execution?.check(); /* kind не имеет права ломать сбор кандидатов */ }
            })));
            let withKind = 0;
            for (const c of candidates) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const k = this.host.kindCache.get(c.filePath)?.kind;
                if (k) { c.kind = k; withKind++; }
            }
            // Трейс: доля кандидатов с kind.
            tr?.funnel({ candidatesWithKind: withKind });
        }

        // L0-префильт — очередь верификации пирамиды: сортировка по
        // (теги-bypass, headingScore); top-N + тегированные bypass, жёсткий
        // потолок maxQueue. Кандидаты ВНЕ очереди остаются на полке с меткой
        // unverified (обрезка режет только проверку, не выдачу). Флаг OFF →
        // очередь не строится, bodyCheckPass работает по базовой семантике
        // (только штрафники 0.7).
        let pyramidQueue: Set<Candidate> | null = null;
        // Parent headings are retrieval routes. Original-query body proof is done
        // once by ParentBodySearch, not by three expanded-parent body passes here.
        const parentRouteOnly = !!qs.parentRoundConcepts?.length;
        // [F2 FIX / ВОЛНА 3] Ранк L0 (область видимости — как у pyramidQueue:
        // объявлен до if-блока, присваивается при построении ordered).
        let l0Rank: Map<Candidate, number> | undefined;
        if (!parentRouteOnly && qs.se.pyramidVerification === true && candidates.length > 0) {
            const topN = Math.max(5, Math.min(50, Math.round(qs.se.pyramidTopN)));
            // [FIX P2-7 / OVERHAUL] «Жёсткий потолок» очереди — ЧЕСТНЫЙ:
            // прежде maxQueue = Math.max(topN, pyramidMaxQueue) — topN работал
            // только нижней границей (плацебо-настройка: снижение topN ничего
            // не меняло; topN=50 при queue=20 раздувал «потолок» до 50).
            // Теперь maxQueue = pyramidMaxQueue без инфляции, а topN реально
            // ограничивает L1-верификацию (см. bodyCheckPassV2: слайс по
            // L0-рангу). UI-описание «L1-лимит (top-N) — сколько кандидатов
            // проходят постраничную верификацию» соответствует коду.
            const maxQueue = Math.max(1, Math.round(qs.se.pyramidMaxQueue));
            // L0-ключ: heading-score → parentCombination (parentCandidate-тег
            // расширенного пасса несёт ≥2 parents в heading) → tags (bypass).
            const ordered = [...candidates].sort((a, b) => {
                const scA = (a as Candidate & ScoredCandidateData).headingScore ?? 0;
                const scB = (b as Candidate & ScoredCandidateData).headingScore ?? 0;
                const tagA = (a.parentCandidate === true || a.domainPriority === true) ? 1 : 0;
                const tagB = (b.parentCandidate === true || b.domainPriority === true) ? 1 : 0;
                return (tagB - tagA) || (scB - scA); // тегированные всегда наверху (bypass)
            });
            // [F2 FIX / ВОЛНА 3] Ранк-мэп L0: позиция кандидата в L0-порядке
            // (теги-bypass → headingScore). Нужен bodyCheckPassV2 для честного
            // top-M: раньше top-M брался в «порядке построения» (файл-за-
            // файлом по byTransPath), вопреки комментарию очереди и
            // UI pyramidTopM («сколько верифицированных кандидатов идёт в
            // финальный скоринг» — SearchEngineSection:294).
            l0Rank = new Map<Candidate, number>(ordered.map((c, i) => [c, i]));
            // priority-тег — тоже bypass L0 (очередь пирамиды).
            const isTagged = (c: Candidate) => c.parentCandidate === true
                || c.domainPriority === true || c.priority === true;
            const tagged = ordered.filter(isTagged);
            const untagged = ordered.filter(c => !isTagged(c));
            const queue = new Set<Candidate>();
            for (const c of tagged.slice(0, maxQueue)) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();
                queue.add(c);
            } // теги вытесняют хвост
            for (const c of untagged) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                if (queue.size >= maxQueue) break;
                queue.add(c);
            }
            // Непрошедшие в очередь — метка unverified (L1/L2 их пропускают;
            // verified-first tie-break в компараторе опускает их ниже равных).
            let unverifiedCount = 0;
            for (const c of candidates) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                if (!queue.has(c)) {
                    (c as Candidate & ScoredCandidateData).unverified = true;
                    unverifiedCount++;
                }
            }
            pyramidQueue = queue;
            tr?.funnel({ pyramidQueue: queue.size, pyramidUnverified: unverifiedCount });
            DebugLogger.lib?.info?.('[Ф5] L0-префильт: очередь верификации построена', {
                candidates: candidates.length,
                queue: queue.size,
                taggedBypass: Math.min(tagged.length, maxQueue),
                unverified: unverifiedCount,
                topN, maxQueue,
            });
        }

        // Body-проверка: кандидаты с дискриминативным матчем, но без main —
        // проверка тела через BodySearchCache (апгрейд штрафа при находке).
        // [F2 FIX] l0Rank передаётся вниз (см. построение выше).
        if (!parentRouteOnly) {
            await awaitSearch(qs.execution, () => this.bodyCheckPass(candidates, concepts, qs, pyramidQueue, trace, l0Rank));

            // [W1 / A1 — OVERHAUL v3] termPages-гражданство ВНЕ пирамиды: те же
            // additional-only кандидаты, что не покрыты bodyCheckPass[V2] (вне
            // очереди пирамиды, либо из outline-заметок — не .translations.md).
            // ДО coverage-фильтра: main, найденный в теле главы, снимает
            // additional-only дроп без floor-штрафа.
            await awaitSearch(qs.execution, () => this.a1TermPagesCitizenship(candidates, concepts, qs, pyramidQueue, tr));

            // [W2 / B1 — OVERHAUL v3] Map-rescue (тиры T1/T2/T3) + mapText для
            // species-каскада. ПОСЛЕ A1: гражданство приоритетнее (main в теле
            // снимает additional-only без floor); ДО coverage-фильтра: вердикты
            // читает дроп №3 (sync-контекст не может в async-кеш).
            await awaitSearch(qs.execution, () => this.b1MapRescuePass(candidates, concepts, qs, tr));
        } else {
            DebugLogger.lib?.debug?.('parents: expanded body passes skipped', { candidates: candidates.length });
        }

        // Sub-step 2: coverage-фильтр.
        const filtered = this.collectCoverageFilter(candidates, concepts, forceLibraryMode, qs, tr);
        // Keep real, lower-scored sources as shelf-only alternatives even if
        // the answer-quality filter rejects them. They are never primary hits.
        const vault = this.host.app?.vault;
        const reserve = candidates.filter(c => {
            if (!Number.isFinite(c.score) || c.score <= 0 || !c.filePath || !c.heading) return false;
            if (typeof vault?.getAbstractFileByPath !== 'function') return true;
            try { return vault.getAbstractFileByPath(c.filePath) instanceof TFile; } catch { return false; }
        })
            .slice().sort((a, b) => b.score - a.score);
        qs.shelfCandidates = dedupCandidatesByShelfKey([...(qs.shelfCandidates ?? []), ...filtered, ...reserve]).slice(0, 96);
        // Отбраковки S2: coverage-фильтр (посылки/kept/dropped).
        tr?.funnel({ coverageKept: filtered.length, coverageDropped: candidates.length - filtered.length });

        // Диагностика покрытия CLASS_TAG_MAPPING: main-классы в запросе есть,
        // но НИ один кандидат не получил thematic-буст → лог (не Notice и не
        // фильтр — конвейер продолжает ранжировать всех кандидатов).
        if (mainClasses.length > 0) {
            const anyTagged = filtered.some(c => (c as any)._thematicBoosted === true);
            if (!anyTagged) {
                DebugLogger.lib?.info?.('thematic: no tagged book found, fallback to all', {
                    mainClasses,
                    candidatesCount: filtered.length,
                });
            }
        }

        // Sub-step 3: лог результатов.
        this.collectLogResults(filtered);

        return filtered;
    }

    // ── Sub-step 1: построение кандидатов ───────────────────────────────
    // domainTags/mainClasses/getBookTags — контекст, посчитанный один раз
    // в collectCandidates (см. выше); здесь только потребляется.

    private async collectBuildCandidates(
        results: any[],
        scoreTokens: string[],
        noteTags: string[],
        concepts: Concept[],
        wBook: number,
        forceLibraryMode: boolean,
        headingsByFile: Map<string, Array<{ level: number; heading: string }>>,
        chainMemo: Map<string, string[]>,
        getBookTags: (filePath: string) => string[],
        mainClasses: ConceptClass[],
        domainTags: string[],
        qs: QueryState, // состояние запроса (настройки, трейс, контекст)
        trace?: TraceCollector | null, // трейс раунда родителей (иначе qs.trace)
    ): Promise<Candidate[]> {
        qs.execution?.check();
        // Точка инструметрации: переданный трейс либо qs.trace.
        const tr = trace !== undefined ? trace : qs.trace;
        const candidates: Candidate[] = [];

        // Каналы внешнего плагина: callout-title / callout-body (kind'и
        // callout-механики), filename (имя файла — главный канал статей), list.
        // Легаси-канал 'callout' сохранён (старые версии плагина эмитят его).
        // Вес каналов — computeMatchKindBoost (LibraryScoring):
        // filename ×0.9 / list ×0.8 — систематически ниже heading.
        // Флаг OFF → фильтр дословно базовый (обратимость).
        const channelsOpen = qs.se.matchKindChannels === true;
        for (const r of results) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const matches = (r?.matches ?? []).filter((m: any) =>
                m?.kind === 'heading' || m?.kind === 'callout' ||
                m?.kind === 'body' || m?.kind === 'frontmatter' ||
                (channelsOpen && (
                    m?.kind === 'callout-title' || m?.kind === 'callout-body' ||
                    m?.kind === 'filename' || m?.kind === 'list'
                ))
            );

            // Заголовки файла (кеш на файл).
            let fileHeadings: Array<{ level: number; heading: string }> = [];
            if (r.filePath && !headingsByFile.has(r.filePath)) {
                try {
                    const file = this.host.app.vault.getAbstractFileByPath(r.filePath);
                    if (file instanceof TFile) {
                        const cache = this.host.app.metadataCache.getFileCache(file);
                        fileHeadings = cache?.headings ?? [];
                    }
                } catch (e) { qs.execution?.check(); DebugLogger.lib?.debug?.('headings cache failed', { error: e instanceof Error ? e.message : String(e) }); }
                headingsByFile.set(r.filePath, fileHeadings);
            } else if (r.filePath) {
                fileHeadings = headingsByFile.get(r.filePath)!;
            }

            for (const m of matches) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const candidate = this.collectBuildOneCandidate(
                    r, m, scoreTokens, noteTags, concepts, wBook, forceLibraryMode,
                    fileHeadings, chainMemo,
                    getBookTags, mainClasses, domainTags,
                    qs,
                );
                if (candidate) candidates.push(candidate);
            }
        }

        // [FIX D / v3.6] Трейс-воронка: сколько кандидатов держит канальный
        // evidence-пол (реальные канальные матчи с формульным evidence 0).
        if (tr && candidates.length > 0) {
            let floored = 0;
            for (const c of candidates) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                if ((c as Candidate & ScoredCandidateData).channelEvidenceFloor) floored++;
            }
            if (floored > 0) tr.funnel({ channelEvidenceFloor: floored });
        }

        // Дедупликация по (filePath, heading): один и тот же раздел достижим
        // через несколько каналов (heading + callout-title + filename).
        // [FIX P3-34 / OVERHAUL] При коллизии ключа выживает канал с БОЛЬШИМ
        // сигнальным весом (computeMatchKindBoost), а не первый по порядку
        // эмиссии: прежний комментарий заявлял «каналы идут в порядке
        // сигнальности», фактический порядок — обход результатов плагина
        // (frontmatter ×0.8 мог вытеснить filename ×0.9). Позиция в выводе —
        // позиция ПЕРВОГО вхождения ключа (Map: set на существующем ключе
        // порядок не меняет).
        // Флаг OFF → дедупликация не выполняется.
        if (channelsOpen && candidates.length > 0) {
            const byKey = new Map<string, Candidate>();
            for (const c of candidates) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const key = resultKey(c.filePath, c.heading || '', c.headingRaw);
                const prev = byKey.get(key);
                if (!prev || computeMatchKindBoost(c.matchKind) > computeMatchKindBoost(prev.matchKind)) {
                    byKey.set(key, c);
                }
            }
            const deduped: Candidate[] = [...byKey.values()];
            if (deduped.length < candidates.length) {
                DebugLogger.lib?.debug?.('collectBuildCandidates: dedup (filePath, heading)', {
                    before: candidates.length, after: deduped.length,
                });
                tr?.funnel({ dedupedCandidates: candidates.length - deduped.length });
            }
            return deduped;
        }

        return candidates;
    }

    // ── Построение одного кандидата из мэтча поиска ───────────────────────
    // Все множители/контексты приходят параметрами: qs несёт юниты порядка
    // и непокрытые токены запроса — для ФОНОВОГО раунда родителей это важно:
    // его собственный qs живёт дольше основного (instance-полей больше нет,
    // параллельный запрос не может прочитать чужой контекст).

    private collectBuildOneCandidate(
        r: any, m: any,
        scoreTokens: string[], noteTags: string[],
        concepts: Concept[], wBook: number, forceLibraryMode: boolean,
        fileHeadings: Array<{ level: number; heading: string }>,
        chainMemo: Map<string, string[]>,
        getBookTags: (filePath: string) => string[],
        mainClasses: ConceptClass[],
        domainTags: string[],
        qs: QueryState, // состояние запроса (юниты порядка, непокрытые токены)
    ): Candidate | null {
        qs.execution?.check();
        let heading = String(m.label ?? '').trim();
        const sectionText = String(m.sectionContent ?? '').trim();
        const headingRaw = String(m.headingRaw ?? '');
        if (m.kind === 'frontmatter') heading = r.noteName || heading || 'Article';
        // filename-мэтч: label плагина = file.basename — становится заголовком
        // кандидата (аналог frontmatter-механики выше). Для статей это
        // ЕДИНСТВЕННЫЙ канал генерации (файл без outline-глав).
        if (m.kind === 'filename') heading = r.noteName || heading;
        if (!heading && !sectionText) return null;

        // headingForScoring — очищенный заголовок для скоринга: срезает
        // ведущие номера глав (1.6.2, 278 -), markdown-маркеры, одиночные
        // числа. Викилинки СОХРАНЯЮТСЯ (имена PDF работают на частичный матч
        // запроса). ВАЖНО: исходный heading (с викилинками) — для
        // extractPdfLink, chapterPageRange, отображения и candidate.heading;
        // headingForScoring — только для скоринг-функций (ложные совпадения
        // на числах).
        const headingForScoring = cleanHeadingForScoring(heading);

        // Цепочка заголовков-родителей (memo-кеш).
        let chain: string[] = [];
        if (fileHeadings.length > 0 && heading) {
            const memoKey = resultKey(r.filePath, heading, headingRaw);
            if (chainMemo.has(memoKey)) {
                chain = chainMemo.get(memoKey)!;
            } else {
                const rawHeading = headingRaw.replace(/^\s*#{1,6}\s*/, '').trim().toLowerCase();
                const exact = fileHeadings.map((h, i) => ({ h, i })).filter(({ h }) =>
                    h.heading.toLowerCase() === rawHeading);
                const labels = fileHeadings.map((h, i) => ({ h, i })).filter(({ h }) =>
                    h.heading.toLowerCase() === heading.toLowerCase());
                // An ambiguous label cannot establish which ancestry is real.
                const headingIdx = exact.length === 1 ? exact[0].i : labels.length === 1 ? labels[0].i : -1;
                if (headingIdx >= 0) chain = this.host.chapterMap.buildHeadingChain(fileHeadings, headingIdx);
                chainMemo.set(memoKey, chain);
            }
        }

        const evidenceFields = [
            { field: 'heading', text: heading, topic: true },
            { field: 'headingChain', text: chain.join(' '), topic: true },
            { field: 'sectionContent', text: sectionText },
        ];
        if (m.kind === 'frontmatter') {
            const file = this.host.app?.vault?.getAbstractFileByPath(r.filePath);
            const fm = file instanceof TFile ? this.host.app.metadataCache.getFileCache(file)?.frontmatter : null;
            if (fm) evidenceFields.push({ field: 'frontmatter', text: JSON.stringify(fm) });
        }
        const originalWords = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
        if (directionConflict(originalWords, heading)) {
            DebugLogger.lib?.debug?.('candidate: rejected query contradiction', {
                heading, reason: 'opposite-direction', query: originalWords,
            });
            return null;
        }
        const sourceEvidence = inspectSearchEvidence(evidenceFields, concepts);
        const headingText = stripPdfWikilinks(heading);
        const relatedTopic = !qs.parentRoundConcepts?.length && concepts.some(concept =>
            concept.isMain === true && concept.retrievalAliases?.some(alias => searchAliasCount(headingText, alias, [], 1)));
        if (concepts.length > 0 && sourceEvidence.matches.length === 0 && !relatedTopic) {
            DebugLogger.lib?.debug?.('candidate: rejected unconfirmed provider match', {
                heading, kind: m.kind, reason: 'no-source-alias-match',
            });
            return null;
        }

        // Теги книги — через кеш getBookTags (см. collectCandidates):
        // bookPrior нужен на каждом кандидате, без кеша readTagsByPath
        // читался бы 5-20 раз за gather.
        const bookTags = getBookTags(r.filePath);
        const bookPrior = this.host.computeBookPrior(bookTags, noteTags);

        // Якорный вклад в bookFactor — отдельный множитель computeAnchorBoost
        // (теги якорной заметки ∩ теги книги + [[Book.pdf]]-outlinks якоря) со
        // СВОИМ капом anchorBoostCap: не складывается с bookPrior нелинейно.
        // Флаг anchorSignals OFF → ×1.0.
        let anchorBoost = 1.0;
        if (qs.se.anchorSignals === true && qs.anchorInfo) {
            anchorBoost = computeAnchorBoost(
                qs.anchorInfo.tags,
                qs.anchorInfo.outlinks,
                bookTags, r.filePath ?? '',
                String(m?.headingRaw ?? '').match(/\[\[([^\]#|]+\.pdf)/i)?.[1],
                qs.se.anchorBoostCap,
            );
            if (anchorBoost > 1.0) {
                DebugLogger.lib?.debug?.('[Ф7] anchor boost', {
                    book: String(r?.noteName ?? '').slice(0, 40),
                    anchorBoost, cap: qs.se.anchorBoostCap,
                });
            }
        }

        // Теги приоритета: H1 — frontmatter outline-заметки книги (bookTags);
        // H2 — маркер в строке заголовка (единый парсер hasPriorityMarkerInHeading
        // для всех точек). Имена и буст настраиваются:
        // settings.priorityTagNames («через запятую», дефолт «приоритет, priority")
        // и settings.priorityTagBoost (дефолт ×1.25); кап —
        // searchEngine.priorityTagCap (дефолт 3.0, диапазон 1–3). Флаг
        // priorityTags OFF → без буста/тега.
        let priorityTagged = false;
        let priorityTagBoost = 1.0;
        if (qs.se.priorityTags === true) {
            const priorityNames = resolvePriorityTagNames(
                (this.host.plugin as any)?.settings?.priorityTagNames,
            );
            priorityTagged = hasPriorityTag(bookTags, priorityNames)
                || hasPriorityMarkerInHeading(heading, priorityNames);
            if (priorityTagged) {
                const configuredBoost = (this.host.plugin as any)?.settings?.priorityTagBoost;
                priorityTagBoost = computePriorityTagBoost(
                    true, configuredBoost, qs.se.priorityTagCap,
                );
                DebugLogger.lib?.debug?.('[Ф7] priority tag', {
                    book: String(r?.noteName ?? '').slice(0, 40),
                    heading: heading.slice(0, 50),
                    boost: priorityTagBoost,
                    configuredBoost: typeof configuredBoost === 'number' ? configuredBoost : PRIORITY_TAG_BOOST_DEFAULT,
                    cap: qs.se.priorityTagCap,
                });
            }
        }

        // Тематический буст книги — два ортогональных сигнала:
        //   1. Class-based — классы main-концептов (drug/nosology/entity/
        //      laboratory) → теги CLASS_TAG_MAPPING (или override
        //      customClassTagMapping);
        //   2. Domain-based — поле domain main-концептов → теги domainRegistry
        //      (или override customDomainTagMapping).
        // Domain-матч специфичнее (domain явно приписан в JSON, класс выводится
        // из морфологии и Tier 6 default=nosology может ошибаться).
        //
        // ТРИ АБСОЛЮТНЫХ множителя (каждый — свой слайдер 1.0–8.0; для старого
        // data.json выводится из legacy-полей относительной модели):
        //   'class'  → thematicClassBoostMultiplier       (дефолт ×2.0)
        //   'domain' → thematicDomainBoostMultiplier      (дефолт ×2.5)
        //   'both'   → thematicDomainClassBoostMultiplier (дефолт ×3.0)
        //   'none'   → ×1.0
        // Кап domainBoostCap (дефолт 10.0 — верх диапазона, по умолчанию НЕ
        // клэмпит слайдеры) срезает итог сверху ТОЛЬКО при явном
        // domainPriorityMode=true. Вычисление — resolveThematicBoostConfig /
        // computeThematicBoostByKind (единая точка для каскада и расширенного
        // пасса; превью — в настройках).
        //
        // Выключатели: thematicBookBoostEnabled (master, дефолт true),
        // domainBookBoostEnabled (domain-ветка, дефолт true).
        let thematicBoost = 1.0;
        let thematicMatchedTags: string[] = [];
        let thematicMatchKind: TagMatchResult['matchKind'] = 'none';

        const hasClassSignal = mainClasses.length > 0;
        const hasDomainSignal = domainTags.length > 0;

        if ((hasClassSignal || hasDomainSignal) && bookTags.length > 0) {
            const result: TagMatchResult = matchBookTags(
                bookTags, mainClasses,
                (this.host.plugin as any)?.settings?.customClassTagMapping,
                hasDomainSignal ? domainTags : undefined,
            );

            if (result.matched) {
                // Конфигурация по kind'у матча: class/domain/both — абсолютные
                // множители + кап (domainPriorityMode → domainBoostCap).
                const tbc = resolveThematicBoostConfig(
                    (this.host.plugin as any)?.settings, qs.se,
                );

                if (tbc.enabled) {
                    thematicBoost = computeThematicBoostByKind(tbc, result.matchKind);
                }

                thematicMatchedTags = result.matchedTags;
                thematicMatchKind = result.matchKind;
            }
        }

        // Сырой evidence — computeRawChapterEvidence (LibraryScoring): score
        // + покомпонентная декомпозиция (headingScore/bodyScore/chainScore,
        // boosts). Вход — headingForScoring (очищенный): номера глав не
        // накачивают headingScore; концепты — для concept-level headingBoost.
        // perConceptEvidence ON → evidence per-concept: Σ по концептам, внутри
        // max по алиасам (+ density-вес evidenceDensityWeight). OFF →
        // токен-формула дословно.
        // Дополнительно передаются юниты порядка и непокрытые токены:
        //   - queryUnits → orderBonus («бактериального цистита» → «острый
        //     бактериальный цистит»: порядок сохранён ×1.3, соседние слова ×1.5);
        //   - uncoveredTokens → стемминг непокрытых словарём токенов в
        //     per-concept evidence;
        //   - tokenOrderBoost (searchEngine) — общий гейт: OFF → без
        //     orderBonus/uncoveredTokens.
        const tokenOrderOn = qs.se.tokenOrderBoost === true;
        // Юниты порядка/непокрытые токены — из qs (снимок разбора запроса).
        const effOrderUnits = qs.orderUnits;
        const effUncovered = qs.uncoveredTokens;
        const orderUnits = tokenOrderOn && effOrderUnits.length >= 2 ? effOrderUnits : undefined;
        const rawEvidence = computeRawChapterEvidence(
            scoreTokens, headingForScoring, sectionText, chain, concepts,
            qs.se.perConceptEvidence === true
                ? {
                    perConcept: true, densityWeight: qs.se.evidenceDensityWeight,
                    queryUnits: orderUnits,
                    tokenOrderBoost: tokenOrderOn || undefined,
                    uncoveredTokens: tokenOrderOn ? effUncovered : undefined,
                }
                : (orderUnits
                    ? { queryUnits: orderUnits, tokenOrderBoost: true }
                    : undefined),
        );
        const chapterEvidence = rawEvidence.evidence;

        // [FIX D / v3.6 / CHANNEL EVIDENCE-FLOOR] Канальный матч при нулевом
        // формульном evidence: поисковый движок НАШЁЛ термин (frontmatter /
        // filename / callout-title / callout-body / list), но формула видит
        // только heading/body/chain → 0 → дроп №1. Пол ставит минимальный
        // evidence (константа и обоснование — в шапке файла): кандидат живёт
        // ВНИЗУ полки. chapterEvidence остаётся честным (0): пол — только в
        // score, полка/трейс не показывают фантомное «совпало токенов».
        const channelEvidenceFloor = !(chapterEvidence > 0)
            && sourceEvidence.matches.length > 0
            && CHANNEL_EVIDENCE_FLOOR_KINDS.has(String(m?.kind ?? ''))
            ? CHANNEL_EVIDENCE_FLOOR : 0;
        const effectiveEvidence = chapterEvidence > 0
            ? chapterEvidence : Math.max(channelEvidenceFloor, relatedTopic ? CHANNEL_EVIDENCE_FLOOR : 0);

        // Вес канала матча — computeMatchKindBoost (LibraryScoring):
        // heading=1.0; callout и callout-title=2.0; callout-body=1.2;
        // filename=0.9; list=0.8; frontmatter=0.8 (метаданные, не контент
        // главы); body=1.0.
        const matchKindBoost = computeMatchKindBoost(m.kind);

        // Какие концепты совпали (Concept[]), а не только счётчик: взвешенное
        // покрытие, мягкий фильтр и subsubject-бусту нужны сами концепты
        // (поля .class/.weight/.source/.canonicalSubsubject).
        // Три корзины:
        //   - matchedConcepts        — heading ИЛИ цепочка ИЛИ body;
        //   - headingMatchedConcepts — только heading (без цепочки/body);
        //   - bodyMatchedConcepts    — sectionText (body).
        let matchedConcepts: Concept[] = [];
        let headingMatchedConceptsList: Concept[] = [];
        let bodyMatchedConceptsList: Concept[] = [];
        let conceptCoverage = 0;
        let matchedConceptCount = 0;
        let headingMatchedCount = 0;
        if (concepts.length > 0) {
            // Проверки покрытия — по headingForScoring: ведущие номера глав
            // ("1.6.2", "278 -") не должны быть токенами. Викилинки в
            // headingForScoring СОХРАНЕНЫ (имена PDF работают на частичный матч
            // запроса — "Dogs and Cats" матчит запросы про "кошки").
            const headingChainText = chain.length > 0
                ? `${headingForScoring} ${chain.map(c => cleanHeadingForScoring(c)).join(' ')}`
                : headingForScoring;
            const headingChainCoverage = checkConceptsCoverage(headingChainText, concepts);
            const bodyCoverage = checkConceptsCoverage(sectionText, concepts);
            // Для heading-ONLY-покрытия (вход diversity ×4/×8/×12 и
            // concentration ×0.7–×2.0) PDF-викилинки вычищаются: имя файла —
            // атрибут КНИГИ, а не заголовка секции; «Cats»/«Diagnosis» в
            // [[..Dog and Cat.pdf..]] иначе дают фантомные heading-мэтчи
            // species/subsubject у КАЖДОЙ секции книги (мусорный diversity-буст).
            // Coverage/evidence/matchedConcepts (recall-каналы) видят ПОЛНЫЙ
            // заголовок — recall не тронут.
            const headingOnlyCoverage = checkConceptsCoverage(
                stripPdfWikilinks(headingForScoring), concepts);

            matchedConcepts = concepts.filter((_, i) => headingChainCoverage.perConcept[i] || bodyCoverage.perConcept[i]);
            headingMatchedConceptsList = concepts.filter((_, i) => headingOnlyCoverage.perConcept[i]);
            bodyMatchedConceptsList = concepts.filter((_, i) => bodyCoverage.perConcept[i]);

            // Взвешенное покрытие — вход computeCoveragePenalty в
            // collectCoverageFilter (и debug-лог).
            conceptCoverage = computeWeightedCoverage(matchedConcepts, concepts);
            matchedConceptCount = matchedConcepts.length;
            headingMatchedCount = headingMatchedConceptsList.length;
        }

        // ScoredCandidate для скоринг-API LibraryScoring. Секционные маркеры
        // (## Diagnosis) в этом пути не читаются; у computeSubjectSubsubjectBoost
        // единственный достижимый тир: ×1.3 — subject в heading + subsubject
        // в body.
        const scored: ScoredCandidate = {
            heading,
            headingChain: chain,
            sectionText,
            headingScore: rawEvidence.headingScore,
            bodyScore: rawEvidence.bodyScore,
            chainScore: rawEvidence.chainScore,
            headingBoost: rawEvidence.headingBoost,
            bodyBoost: rawEvidence.bodyBoost,
            chainBoost: rawEvidence.chainBoost,
            matchedConcepts,
            headingMatchedConcepts: headingMatchedConceptsList,
            bodyMatchedConcepts: bodyMatchedConceptsList,
            matchKind: m.kind,
            headingDiversityCount: headingMatchedCount,
        };

        // Diversity-буст заголовка — computeHeadingDiversityBonus: число
        // уникальных концептов запроса в heading: 4+ → ×12.0, 3 → ×8.0,
        // 2 → ×4.0, 1 → ×1.0, 0 → ×0.5 (×0.8 в forceLibrary). Усиленные
        // множители — чтобы heading с 3+ концептами доминировал над body-heavy
        // матчами.
        const headingDiversityBonus = computeHeadingDiversityBonus(scored, forceLibraryMode);

        // Concentration-буст — ДОЛЯ уникальных концептов запроса в heading
        // (не абсолютный счётчик, в отличие от diversity): ≥75% → ×2.0,
        // ≥50% → ×1.3, ≥25% → ×1.0, >0 → ×0.8, 0 → ×0.7.
        // Пример: "Feline Leukemia Virus Infection" + запрос [virus, leukemia,
        // cats, diagnosis] → 3/4 = 75% → ×2.0; "GIANT CELL DERMATOSIS IN
        // FeLV-POSITIVE CATS" + тот же запрос → 2/4 = 50% (FeLV=alias, cats) →
        // ×1.3. В сочетании с diversity это даёт ~×3 преимущество
        // heading-concentrated кандидату.
        const headingConcentrationBonus = computeHeadingConcentrationBonus(scored, concepts);

        // Комбинированный заголовочный блок: headingBoost × diversity ×
        // concentration, потолок HEADING_BLOCK_CAP = ×50 (насыщаются только
        // экстремумы; типичный кандидат ≪ капа — порядок не меняется).
        const headingBlock = combineHeadingBlock(
            rawEvidence.headingBoost, headingDiversityBonus, headingConcentrationBonus);



        // Дебаг-декомпозиция headingBoost (concept-level vs alias-level).
        DebugLogger.lib?.debug?.('headingBoost breakdown', {
            heading: headingForScoring.slice(0, 60),
            conceptCount: concepts.length,
            conceptsInHeading: concepts.filter(c =>
                c.terms.some(t => {
                    const tl = t.toLowerCase();
                    return tl.length >= 3 && wbContainsStem(headingForScoring.toLowerCase(), tl);
                })
            ).length,
            headingBoost: rawEvidence.headingBoost.toFixed(3),
            headingScore: rawEvidence.headingScore,
            bodyScore: rawEvidence.bodyScore,
            evidence: rawEvidence.evidence.toFixed(2),
            headingDiversityBonus: headingDiversityBonus.toFixed(2),
            headingConcentrationBonus: headingConcentrationBonus.toFixed(2),
            // порядок слов запроса в заголовке
            orderBonus: rawEvidence.orderBonus ?? 1,
            orderMatchedUnits: rawEvidence.orderMatchedUnits ?? 0,
            orderAdjacentPairs: rawEvidence.orderAdjacentPairs ?? 0,
        });

        // Формула preScore (честный скор, БЕЗ ручных тегов):
        //   preScore = chapterEvidence (∨ канальный пол [FIX D / v3.6] при 0)
        //              × matchKindBoost × (1 + wBook × bookPrior)
        //              × anchorBoost × headingBlock(≤50)
        //
        // [FIX P2-1 / OVERHAUL] headingBlock — ЕДИНСТВЕННОЕ применение
        // заголовочного множителя: headingBoost убран из evidence формулы
        // LibraryScoring.computeRawChapterEvidence (раньше — headingBoost²,
        // до ×36 до капа; сейчас — один раз с diversity/concentration).
        //
        // Мягкие штрафы и бусты (softFilterPenalty, coveragePenalty,
        // subsubjectBoost, thematicBoost, coverageBonus, bodyMatchBonus …)
        // применяются ПОЗЖЕ, единым вызовом applySoftPenalties в
        // collectCoverageFilter — без двойного учёта. thematicBoost и
        // priorityTagBoost — ПОСЛЕ честного скора (численно произведение
        // коммутативно, но позиция фиксирует порядок «скор → тег» и убирает
        // влияние тега на промежуточные сортировки/логи между build и filter).
        const score = effectiveEvidence * matchKindBoost * (1 + wBook * bookPrior)
            * anchorBoost * headingBlock;
        // thematicBoost НЕ входит в preScore — применяется в applySoftPenalties
        // ПОСЛЕ штрафов (см. collectCoverageFilter).
        const finalScore = score;
        const thematicBoosted = thematicBoost > 1.0;

        // Детальный per-candidate лог скоринга (DEBUG, не INFO).
        DebugLogger.lib?.debug?.('candidate: scoring', {
            heading: heading.slice(0, 60),
            book: String(r?.noteName ?? r?.filePath ?? '').slice(0, 40),
            matchKind: m.kind,
            headingMatched: headingMatchedConceptsList.map(c => c.source),
            bodyMatched: bodyMatchedConceptsList.map(c => c.source),
            allMatched: matchedConcepts.map(c => `${c.source}(${c.class})`),
            coverage: `${(conceptCoverage * 100).toFixed(0)}%`,
            headingDiversityBonus,
            headingConcentrationBonus,
            // [FIX D / v3.6] канальный evidence-пол (null — не применён)
            channelEvidenceFloor: channelEvidenceFloor > 0 ? channelEvidenceFloor : null,
            preScore: score,
            thematicBoost,
            thematicBoosted,
            thematicMatchKind,
            mainClasses,
            domainTagsCount: domainTags.length,
            matchedTags: thematicMatchedTags,
            bookTags: bookTags.slice(0, 5),
        });

        // Лог тематического буста — ТОЛЬКО когда буст применён (шум от
        // кандидатов без матча тегов не нужен). Печатает matchKind
        // ('class'|'domain'|'both'), rawBoost (до капа) + cap/capApplied
        // (если domainBoostCap срезал слайдер — прямое объяснение кейса
        // «установил 8, в логе 3») и newScore — проекцию ПОСЛЕ буста (итог
        // считается в penalty-цепи, где поверх ещё штрафы/бонусы).
        if (thematicBoosted) {
            const tbcDebug = resolveThematicBoostConfig(
                (this.host.plugin as any)?.settings, qs.se,
            );
            const rawBoostByKind = thematicMatchKind === 'both' ? tbcDebug.bothBoost
                : thematicMatchKind === 'domain' ? tbcDebug.domainBoost
                : tbcDebug.classBoost;
            DebugLogger.lib?.debug?.('candidate: thematic boost', {
                heading: heading.slice(0, 60),
                book: String(r?.noteName ?? '').slice(0, 40),
                mainClasses,
                matchKind: thematicMatchKind,
                matchedTags: thematicMatchedTags,
                boost: thematicBoost,
                rawBoost: Math.max(rawBoostByKind, thematicBoost),
                cap: tbcDebug.capEnabled ? tbcDebug.cap : null,
                capApplied: thematicBoost < rawBoostByKind
                    ? `слайдер ${rawBoostByKind} срезан капом ${tbcDebug.cap}`
                    : null,
                // проекция после буста (итог считается в penalty-цепи)
                newScore: finalScore * thematicBoost,
            });
            if (thematicBoost < rawBoostByKind) {
                DebugLogger.lib?.warn?.('[THEMATIC-V2] кап срезал пользовательский буст', {
                    heading: heading.slice(0, 50),
                    configured: rawBoostByKind,
                    applied: thematicBoost,
                    cap: tbcDebug.cap,
                    hint: 'Подними «Кап итогового thematic-буста» (секция «Поисковый движок») или сбрось к 10',
                });
            }
        }

        return {
            queryEvidence: relatedTopic && sourceEvidence.matches.length === 0 ? 'related' : sourceEvidence.queryEvidence,
            relatedTopic: relatedTopic || undefined,
            aliasEvidence: sourceEvidence.matches,
            filePath: r.filePath, noteName: r.noteName,
            heading, headingRaw, sectionText,
            bookPrior, chapterEvidence, score: finalScore,
            matchKind: m.kind, conceptCoverage,
            // coveragePenalty / headingDiversityBonus — для debug-лога
            // (collectLogResults читает их); реальные значения
            // пересчитываются в collectCoverageFilter.
            coveragePenalty: 1.0,
            matchedConceptCount,
            headingMatchedConcepts: headingMatchedCount,
            headingDiversityBonus,
            // Поля ScoredCandidateData — входы collectCoverageFilter.
            headingChain: chain,
            matchedConceptsList: matchedConcepts,
            headingMatchedConceptsList,
            bodyMatchedConceptsList,
            headingScore: rawEvidence.headingScore,
            bodyScore: rawEvidence.bodyScore,
            chainScore: rawEvidence.chainScore,
            headingBoost: rawEvidence.headingBoost,
            bodyBoost: rawEvidence.bodyBoost,
            chainBoost: rawEvidence.chainBoost,
            // Маркер для пост-проверки в collectCandidates ("НИ один кандидат
            // не получил буст → лог fallback-to-all"). Transient-поле через
            // `as any` — не расширяем публичный тип Candidate.
            _thematicBoosted: thematicBoosted,
            // Теги: priority (H1/H2 — bypass L0 + метка на полке) и anchorNote
            // (книга поднята якорными сигналами).
            priority: priorityTagged || undefined,
            anchorNote: anchorBoost > 1.0 || undefined,
            priorityTagBoost,
            // Диагностика для единого лога 'candidate: score-chain' в
            // collectCoverageFilter — значения уже посчитаны выше, на скор не
            // влияют.
            thematicBoost,
            headingConcentrationBonus,
            // комбинированный блок (для score-chain лога)
            headingBlock,
            headingBlockSaturated: headingBlock >= HEADING_BLOCK_CAP,
            // [FIX D / v3.6] канальный evidence-пол применён (диагностика
            // score-chain/трейса; значение — величина пола, не evidence)
            channelEvidenceFloor: channelEvidenceFloor > 0 ? channelEvidenceFloor : undefined,
            matchKindBoostValue: matchKindBoost,
            bookFactor: 1 + wBook * bookPrior,
            // порядок слов запроса в заголовке (уже включён в chapterEvidence;
            // диагностика для score-chain)
            orderBonus: rawEvidence.orderBonus ?? 1,
            orderMatchedUnits: rawEvidence.orderMatchedUnits ?? 0,
            orderAdjacentPairs: rawEvidence.orderAdjacentPairs ?? 0,
        } as Candidate & ScoredCandidateData;
    }

    // ── bodyCheckPass v2 — L1+L2 верификация пирамиды ────────────────────
    //
    // L1 (presence): ВСЯ очередь пирамиды (не только штрафники 0.7);
    //   концепты main + additional + parents main-концептов; окно =
    //   getChapterRange ±1 (fallback [h-1, h+31] без outline); IDF-веса
    //   (df из termPages, N = entry.pagesCount — наблюдаемые страницы).
    // L2 (inChapterScore): top-M после L1 — λ·IDF-presence + μ·coPage +
    //   ν·notInHeading (computeInChapterScore, LibraryScoring).
    // Cache-miss → метка unverified (непереведённые книги верификации не
    //   подлежат — benefit-of-the-doubt сохранён).
    // Батчинг по transPath: один get() на уникальный файл.

    private async bodyCheckPassV2(
        candidates: Candidate[],
        concepts: Concept[],
        pyramidQueue: Set<Candidate>,
        bodySearchCache: BodySearchCache,
        qs: QueryState, // состояние запроса (настройки, трейс)
        trace?: TraceCollector | null, // трейс раунда родителей (иначе qs.trace)
        l0Rank?: Map<Candidate, number>, // [F2 FIX / ВОЛНА 3] ранг L0 для честного top-M
    ): Promise<void> {
        qs.execution?.check();
        // Точка инструметрации: переданный трейс либо qs.trace.
        const tr = trace !== undefined ? trace : qs.trace;
        const se = qs.se;
        const lambda = se.inChapterLambda, mu = se.inChapterMu, nu = se.inChapterNu;
        const topM = Math.max(3, Math.min(20, Math.round(se.pyramidTopM)));
        const mainConcepts = concepts.filter(isMainConcept);
        const additionalConcepts = concepts.filter(c => !isMainConcept(c));
        // Концепты проверки: main + additional + parents; parents — словарные
        // (алиасы из aliasCache, не шумовые).
        // [F6 FIX / ВОЛНА 1] Три дефекта кустарной копипасты родителей:
        //   (а) дедупа нет — общий родитель N main-концептов входил в
        //       checkConcepts N раз → его вклад в λ·Σ/ν·Σ умножался ×N
        //       (до +0.95·(λ+ν)·(N−1) за каждый дубль);
        //   (б) class 'anatomy' захардкожен — родитель болезни не анатомия;
        //       реальный класс доступен в aliasState.aliasMetadata;
        //   (в) `as Concept` глушит отсутствие обязательного поля synonyms
        //       (ConceptBuilder:130) — любой читатель .synonyms получал
        //       undefined. Теперь литерал соответствует интерфейсу целиком.
        const parentConcepts: Concept[] = [];
        const seenParents = new Set<string>();
        for (const mc of mainConcepts) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            for (const p of mc.parents ?? []) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const name = String(p ?? '').trim().toLowerCase();
                if (!name || seenParents.has(name)) continue; // (а) дедуп
                seenParents.add(name);
                const aliasEntry = this.host.aliasState?.aliasMetadata?.get(name);
                const aliases = this.host.aliasState?.aliasCache?.get(name) ?? [];
                parentConcepts.push({
                    source: name,                          // нормализованный источник
                    class: aliasEntry?.class ?? 'anatomy', // (б) реальный класс
                    isMain: false, weight: 1,
                    terms: [name, ...aliases], abbreviations: aliasEntry?.abbreviations ?? [], parents: [],
                    synonyms: aliasEntry?.synonyms ?? [],  // (в) обязательное поле
                });
            }
        }
        const checkConcepts = [...mainConcepts, ...additionalConcepts, ...parentConcepts];
        // L1-очередь (candidate -> transPath + окно). Только .translations.md.
        // [N4 FIX / ВОЛНА 0] Очередь несёт linktext из викилинка заголовка —
        // до фикса извлечённый pdfLink выбрасывал всё, кроме .page, и основной
        // путь точных границ getChapterRange(:686 if (linktext)) оставался
        // мёртвым для L1 даже после C-1 (двойное подтверждение S2/B-6).
        const queueItems: Array<{ candidate: Candidate & ScoredCandidateData; transPath: string; headingPage: number; linktext?: string | null }> = [];
        for (const c of candidates) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!pyramidQueue.has(c)) continue; // вне очереди → unverified (L0 пометил)
            if (!c.filePath || !c.filePath.endsWith('.translations.md')) continue;
            const pdfLink = extractPdfWikilink(c.heading);
            const headingPage = pdfLink?.page ?? 1;
            queueItems.push({ candidate: c as Candidate & ScoredCandidateData, transPath: c.filePath, headingPage, linktext: pdfLink?.linktext });
        }
        if (queueItems.length === 0) return;

        // [FIX P2-7 / OVERHAUL] L1-верификация ограничена РЕАЛЬНЫМ topN (в
        // L0-порядке: теги-bypass → headingScore). Прежде постраничную
        // проверку проходила ВСЯ очередь maxQueue (default 30) — topN (default
        // 20) был декоративен; бюджет L2 top-M=10 не масштабировался.
        // Непрошедшие — честная метка unverified (verified-first тай-брейк
        // компаратора опускает их ниже равных, как у внеочередных).
        if (l0Rank && queueItems.length > 0) {
            const topNL1 = Math.max(5, Math.min(50, Math.round(se.pyramidTopN)));
            if (queueItems.length > topNL1) {
                queueItems.sort((a, b) =>
                    (l0Rank.get(a.candidate) ?? Infinity) - (l0Rank.get(b.candidate) ?? Infinity));
                const beyond = queueItems.splice(topNL1);
                let beyondCount = 0;
                for (const item of beyond) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    if (item.candidate.unverified !== true) {
                        item.candidate.unverified = true;
                        beyondCount++;
                    }
                }
                if (beyondCount > 0) {
                    DebugLogger.lib?.info?.('[Ф5] L1: topN-лимит — кандидаты за top-N не верифицируются', {
                        verified: topNL1, beyond: beyondCount, queue: pyramidQueue.size,
                    });
                    tr?.funnel({ pyramidL1TopN: topNL1, pyramidL1Beyond: beyondCount });
                }
            }
        }

        DebugLogger.lib?.info?.('[Ф5] bodyCheckPass v2 (L1): starting', {
            queue: pyramidQueue.size, checkable: queueItems.length,
            concepts: checkConcepts.length, topM,
        });

        const byTransPath = new Map<string, typeof queueItems>();
        for (const item of queueItems) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!byTransPath.has(item.transPath)) byTransPath.set(item.transPath, []);
            byTransPath.get(item.transPath)!.push(item);
        }

        let upgraded = 0;
        let cacheMiss = 0;
        let l2Computed = 0;
        let l2TailUpgraded = 0; // L2 за top-M (только L1-удачники)
        // Порядок очереди для top-M: L0-порядок (queueItems) — headingScore/теги.
        const l2Order: Array<{ candidate: Candidate & ScoredCandidateData; presence: InChapterPresenceEntry[]; coPage: boolean; idfApprox: boolean; mainFound: boolean }> = [];

        for (const [transPath, group] of byTransPath) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            // [FREEZE-FIX Ф2 / AUDIT_DEEP_FREEZE §7] Macrotask-yield между
            // группами файлов: bodySearchCache.get при cache-miss делает
            // on-demand rebuildFile (чтение+парсинг+индексация целого файла
            // ≈ 178 мс — звено 12 диагноза) прямо в цикле проверки кандидатов;
            // без дыхания раунд родителей гонит эти чанки цепочкой микрозадач
            // (cachedRead/кеш-хиты не отдают управление рендеру). Результаты
            // не меняет (только тайминг); работает и в синхронной цепочке.
            await awaitSearch(qs.execution, () => yieldToEventLoop());
            let entry: any = null;
            try {
                entry = await awaitSearch(qs.execution, () => bodySearchCache.get(transPath));
            } catch (e) {
                qs.execution?.check();
                DebugLogger.lib?.warn?.('bodyCheckPass v2: cache.get failed', {
                    transPath: transPath.split('/').pop(),
                    error: e instanceof Error ? e.message : String(e),
                });
            }
            if (!entry?.termPages) {
                // Cache-miss: верификация недоступна → unverified, 0.7 сохранён.
                cacheMiss += group.length;
                for (const item of group) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();
                    (item.candidate as any).unverified = true;
                }
                continue;
            }
            const totalPages: number = entry.pagesCount ?? 0;

            for (const item of group) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const c = item.candidate;
                c.bodyChecked = true;
                // Подтверждённая граница главы; без неё проверяется только страница-якорь.
                // [N4 FIX / ВОЛНА 0] 4-м аргументом передаётся linktext (см. тип
                // очереди выше) — основной путь точных границ больше не мёртв.
                const chapterRange = await awaitSearch(qs.execution, () => this.host.getChapterRange(
                    c.filePath, c.heading, item.headingPage, item.linktext,
                ).catch(() => null));
                const { from: rangeStart, to: rangeEnd } = chapterBounds(chapterRange, item.headingPage);
                const evidence = await awaitSearch(qs.execution, () => bodySearchCache.getConceptPageEvidence(
                    transPath, checkConcepts, rangeStart, rangeEnd,
                 qs.execution).catch(() => null));
                if (!evidence?.verified) {
                    c.unverified = true;
                    c.bodyChecked = false;
                    continue;
                }

                // L1: presence + IDF по каждому концепту (per-alias aggregate).
                const presence: InChapterPresenceEntry[] = [];
                const perConceptPages: Set<number>[] = [];
                let matchedMain: Concept | null = null;
                const headingLow = cleanHeadingForScoring(c.heading).toLowerCase();
                let idfApprox = checkConcepts.some(c => c.terms.some(t => /\s/.test(t)) || !!c.abbreviations?.length);

                for (const [ci, concept] of checkConcepts.entries()) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    const conceptPages = new Set<number>(evidence.perConceptPages[ci]);
                    perConceptPages.push(conceptPages);
                    // Union-DF: документная частота — по ВСЕМ алиасам концепта
                    // (union страниц ВСЕГО документа), а не по первому алиасу
                    // длиной ≥3: редкий первый алиас иначе завышал IDF (термин
                    // выглядел «редким», хотя частые синонимы покрывали документ),
                    // частый первый — занижал. Union согласован с построением
                    // conceptPages (многословные алиасы — через
                    // phraseIntersectPages по всему документу — файл-уровень,
                    // как у однословных).
                    let df = 0;
                    {
                        const unionPages = new Set<number>();
                        for (const alias of concept.terms) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();

                            const aliasLower = alias.toLowerCase();
                            if (aliasLower.length < 3) continue;
                            const pages = termPagesGet(entry.termPages, aliasLower)
                                ?? (aliasLower.includes(' ')
                                    ? phraseIntersectPages(entry.termPages, aliasLower.split(/\s+/), 1, Number.MAX_SAFE_INTEGER)
                                    : undefined);
                            if (pages) for (const p of pages) {
                                           qs.execution?.check();
                                           if (qs.execution?.needsYield()) await qs.execution.yield();
                                           unionPages.add(p);
                                       }
                        }
                        df = unionPages.size;
                    }
                    if (conceptPages.size === 0 && df === 0) idfApprox = true;
                    const idf = idfFile(df, totalPages);
                    const inHeading = checkConceptsCoverage(headingLow, [concept]).perConcept[0];
                    presence.push({ idf, present: conceptPages.size > 0, inHeading });
                    if (isMainConcept(concept) && conceptPages.size > 0 && !matchedMain) {
                        matchedMain = concept;
                    }
                }

                // coPage: все MAIN+ADDITIONAL концепты имеют общую страницу.
                // [F3 FIX / ВОЛНА 1] Предикат «общая страница ВСЕХ концептов»:
                // ∃p ∈ first: p ∈ ∀s. Раньше проверялось ∀s: first ∩ s ≠ ∅
                // («пересечение с первым») — для 2 концептов эквивалентно,
                // от 3+ давало ложные coPage (контрпример A={1,5}, B={1},
                // C={5}: пересечения с A есть у всех, общей страницы нет) →
                // незаслуженная μ·1 = +0.3 к множителю inChapterScore.
                const corePages = perConceptPages.slice(0, mainConcepts.length + additionalConcepts.length);
                let coPage = corePages.length > 0 && corePages.every(s => s.size > 0);
                if (coPage) {
                    const [first, ...rest] = corePages;
                    coPage = [...first].some(p => rest.every(s => s.has(p)));
                }

                // Preserve page addresses for bounded source verification before recovery.
                const pageCounts = new Map<number, number>();
                for (const pages of corePages) for (const page of pages) pageCounts.set(page, (pageCounts.get(page) ?? 0) + 1);
                c.indexPageHints = { translationPath: transPath, from: rangeStart, to: rangeEnd,
                    pages: [...pageCounts.keys()].sort((a, b) => pageCounts.get(b)! - pageCounts.get(a)! || a - b).slice(0, 3) };

                // L1-результаты на кандидата (для трейса/дебага + L2).
                (c as any).l1Presence = presence;
                (c as any).l1CoPage = coPage;
                (c as any).l1IdfApprox = idfApprox;

                if (matchedMain) {
                    // Апгрейд 0.7 → 1.0 (main найден в теле — попадает в
                    // matchedConceptsList, и computeSoftFilterPenalty вернёт 1.0).
                    const allMatchingPages = new Set<number>();
                    for (const s of perConceptPages.slice(0, mainConcepts.length)) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        for (const p of s) {
                            qs.execution?.check();
                            if (qs.execution?.needsYield()) await qs.execution.yield();
                            allMatchingPages.add(p);
                        }
                    }
                    c.bodyMatchCount = allMatchingPages.size;
                    const existing = c.matchedConceptsList ?? [];
                    if (!existing.some(m => m === matchedMain)) {
                        c.matchedConceptsList = [...existing, matchedMain];
                    }
                    const existingBody = c.bodyMatchedConceptsList ?? [];
                    if (!existingBody.some(m => m === matchedMain)) {
                        c.bodyMatchedConceptsList = [...existingBody, matchedMain];
                    }
                    upgraded++;
                }

                l2Order.push({ candidate: c, presence, coPage, idfApprox, mainFound: matchedMain !== null });
            }
        }

        // L2: inChapterScore для top-M очереди.
        // [F2 FIX / ВОЛНА 3] ДО slice — сортировка по L0-рангу: top-M берёт
        // ЛУЧШИХ по L0 (теги-bypass → headingScore), а не «первые M по порядку
        // построения» (раньше l2Order собирался файл-за-файлом итерацией
        // byTransPath — прежний комментарий «L0-порядок сохранён» был ложен).
        // Тегированные bypass-кандидаты стоят в ordered первыми — сортировка
        // по рангу автоматически даёт им приоритет в top-M.
        if (l0Rank && l2Order.length > 1) {
            l2Order.sort((a, b) =>
                (l0Rank.get(a.candidate) ?? Infinity) - (l0Rank.get(b.candidate) ?? Infinity));
        }
        for (const item of l2Order.slice(0, topM)) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const ics = computeInChapterScore(item.presence, item.coPage, lambda, mu, nu);
            item.candidate.inChapterScore = ics;
            item.candidate.inChapterVerified = true;
            l2Computed++;
        }
        // L2-удачники ЗА top-M: кандидат, у которого L1 нашёл main-концепт в
        // теле главы (mainFound), получает inChapterScore и за пределами top-M —
        // верифицированный факт влияет на скор, а не только на verified-статус.
        // Остальные за-top-M — без L2 (множитель 1.0 + verified-статус).
        // Счётчик l2TailScored в трейсе; дельта ожидаема только у multi-книга
        // запросов с длинной очередью пирамиды (funnel.pyramidQueue > topM).
        for (const item of l2Order.slice(topM)) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!item.mainFound) continue;
            const ics = computeInChapterScore(item.presence, item.coPage, lambda, mu, nu);
            item.candidate.inChapterScore = ics;
            item.candidate.inChapterVerified = true;
            l2Computed++;
            l2TailUpgraded++;
        }

        tr?.funnel({ l1Checked: queueItems.length, l2Scored: l2Computed, l2TailScored: l2TailUpgraded, bodyCheckUpgraded: upgraded });
        DebugLogger.lib?.info?.('[Ф5] bodyCheckPass v2: complete', {
            queue: queueItems.length, upgraded, cacheMiss, l2Computed, l2TailUpgraded, topM,
            sample: l2Order.slice(0, 3).map(x => ({
                heading: x.candidate.heading.slice(0, 40),
                inChapterScore: x.candidate.inChapterScore,
                coPage: x.coPage, idfApprox: x.idfApprox,
            })),
        });
    }

    // ── Sub-step 1.5: body-проверка (базовая семантика, без пирамиды) ────
    //
    // Асинхронный проход между collectBuildCandidates и collectCoverageFilter:
    // для кандидатов с предварительным softFilterPenalty = 0.7 (дискриминативный
    // класс совпал в heading, main-концепт НЕ совпал) — проверка тела через
    // BodySearchCache: есть ли main-концепт в тексте главы.
    //
    // Исходы:
    //   - Main найден в теле → апгрейд 0.7 → 1.0 (main добавляется в
    //     matchedConceptsList; вычисляется bodyMatchCount → bodyMatchBonus).
    //   - Main НЕ найден → 0.7 провизорно; дальше в collectCoverageFilter такой
    //     кандидат попадает под правило additional-only: либо удаляется (main
    //     не найден нигде и нет rescue-токена), либо получает floor ×0.3 (rescue
    //     непокрытым токеном). «Остаётся с 0.7» — не бывает.
    //   - Cache-miss (нет записи в BodySearchCache) → 0.7 провизорно, судьба
    //     кандидата — та же, что и в предыдущем пункте.
    //
    // Окно: [headingPage-1, headingPage+31] — типичная глава (≤30 страниц по
    // MAX_CHAPTER_SPAN) + по странице запаса с каждой стороны.
    //
    // Батчинг: группировка по transPath — cache.get() один раз на уникальный
    // файл, а не на кандидата.

    private async bodyCheckPass(
        candidates: Candidate[],
        concepts: Concept[],
        qs: QueryState, // состояние запроса (настройки, трейс)
        pyramidQueue?: Set<Candidate> | null,
        trace?: TraceCollector | null, // трейс раунда родителей (иначе qs.trace)
        l0Rank?: Map<Candidate, number>, // [F2 FIX / ВОЛНА 3] ранг L0 (передача в V2)
    ): Promise<void> {
        qs.execution?.check();
        const bodySearchCache = (this.host.plugin as any).bodySearchCache as BodySearchCache | undefined;
        const cacheEnabled = this.host.plugin.settings?.bodySearchCacheEnabled !== false;

        if (!cacheEnabled || !bodySearchCache || typeof bodySearchCache.get !== 'function') {
            return;  // нет кеша → все кандидаты остаются с провизорным 0.7
        }

        // Пирамида ON → L1 проверяет ВСЮ очередь (top-N + теги), не только
        // штрафников 0.7; концепты — main + additional + parents; окно —
        // getChapterRange ±1 (fallback [h-1, h+31]); IDF-веса. Затем L2
        // (inChapterScore) для top-M очереди.
        if (qs.se.pyramidVerification === true && pyramidQueue && pyramidQueue.size > 0) {
            return await awaitSearch(qs.execution, () => this.bodyCheckPassV2(candidates, concepts, pyramidQueue, bodySearchCache, qs, trace, l0Rank));
        }

        // Кандидаты для проверки: дискриминативный матч есть, main — нет
        // (по matchedConceptsList).
        const mainConcepts = concepts.filter(isMainConcept);
        if (mainConcepts.length === 0) return;  // нет main в запросе → проверять нечего

        const needsCheck: Array<{ candidate: Candidate & ScoredCandidateData; transPath: string; headingPage: number; linktext?: string }> = [];

        for (const c of candidates) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const sc = c as Candidate & ScoredCandidateData;
            const matched = sc.matchedConceptsList ?? [];
            // Только кандидаты с дискриминативным матчем БЕЗ main (провизор 0.7).
            const hasMain = matched.some(isMainConcept);
            if (hasMain) continue;  // main уже совпал — проверка не нужна

            // Дискриминативные классы — anatomy/species; 'entity' в этом
            // предикате недостижим (entity — main-класс и ловится hasMain выше).
            const hasDiscriminative = matched.some(m =>
                m.class === 'anatomy' || m.class === 'species' || m.class === 'entity');
            if (!hasDiscriminative) continue;  // без дискриминатива штраф 0.3, не 0.7

            // BodySearchCache индексирует только .translations.md — остальные
            // файлы пропускаем.
            if (!c.filePath || !c.filePath.endsWith('.translations.md')) continue;
            const transPath = c.filePath;

            // Страница главы — из викилинка в заголовке.
            const pdfLink = extractPdfWikilink(c.heading);
            const headingPage = pdfLink?.page ?? 1;

            needsCheck.push({ candidate: sc, transPath, headingPage, linktext: pdfLink?.linktext });
        }

        if (needsCheck.length === 0) return;

        DebugLogger.lib?.info?.('bodyCheckPass: starting', {
            candidatesToCheck: needsCheck.length,
            mainConceptsCount: mainConcepts.length,
        });

        // Группировка по transPath — батч I/O (дедупликация).
        const byTransPath = new Map<string, typeof needsCheck>();
        for (const item of needsCheck) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!byTransPath.has(item.transPath)) byTransPath.set(item.transPath, []);
            byTransPath.get(item.transPath)!.push(item);
        }

        let upgraded = 0;
        let keptAdaptive = 0;
        let cacheMiss = 0;
        // Многословные алиасы — через пересечение пословных множеств страниц.
        let phraseAliases = 0;

        // Батч: одна запись кеша на уникальный transPath.
        for (const [transPath, group] of byTransPath) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            // [FREEZE-FIX Ф2 / AUDIT_DEEP_FREEZE §7] То же дыхание между
            // группами файлов (on-demand rebuildFile в cache.get — см.
            // комментарий в bodyCheckPass v2 выше). Результаты не меняет.
            await awaitSearch(qs.execution, () => yieldToEventLoop());
            let entry: any = null;
            try {
                entry = await awaitSearch(qs.execution, () => bodySearchCache.get(transPath));
            } catch (e) {
                qs.execution?.check();
                DebugLogger.lib?.warn?.('bodyCheckPass: cache.get failed', {
                    transPath: transPath.split('/').pop(),
                    error: e instanceof Error ? e.message : String(e),
                });
            }

            if (!entry?.termPages) {
                // Cache-miss → все кандидаты группы остаются с 0.7.
                cacheMiss += group.length;
                keptAdaptive += group.length;
                continue;
            }

            for (const item of group) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const chapterRange = await awaitSearch(qs.execution, () => this.host.getChapterRange(
                    item.candidate.filePath, item.candidate.heading, item.headingPage, item.linktext,
                ).catch(() => null));
                const { from: rangeStart, to: rangeEnd } = chapterBounds(chapterRange, item.headingPage);
                const evidence = await awaitSearch(qs.execution, () => bodySearchCache.getConceptPageEvidence(
                    transPath, mainConcepts, rangeStart, rangeEnd,
                 qs.execution).catch(() => null));
                if (!evidence?.verified) {
                    item.candidate.unverified = true;
                    item.candidate.bodyChecked = false;
                    continue;
                }

                // Диагностическая метка: тело реально проверялось (трейс/
                // декомпозиция скоринга). Судьбу кандидата определяет правило
                // additional-only в coverage-фильтре (удаление / floor ×0.3).
                item.candidate.bodyChecked = true;

                // Агрегация страниц по ВСЕМ совпавшим алиасам ВСЕХ main-концептов
                // (уникальные страницы — bodyMatchCount не занижается).
                const allMatchingPages = new Set<number>();
                let matchedMain: Concept | null = null;

                for (const [ci, concept] of mainConcepts.entries()) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    const conceptPages = new Set<number>(evidence.perConceptPages[ci]);
                    for (const page of conceptPages) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();
                        allMatchingPages.add(page);
                    }
                    phraseAliases += concept.terms.filter(t => /\s/.test(t)).length;
                    // Концепт совпал хотя бы на одной странице → matchedMain.
                    if (conceptPages.size > 0 && !matchedMain) {
                        matchedMain = concept;
                    }
                }

                const bodyMatchCount = allMatchingPages.size;

                if (matchedMain) {
                    // Апгрейд 0.7 → 1.0: bodyMatchCount — для bodyMatchBonus в
                    // collectCoverageFilter; main добавляется в
                    // matchedConceptsList (пересчёт покрытия).
                    item.candidate.bodyMatchCount = bodyMatchCount;
                    const existing = item.candidate.matchedConceptsList ?? [];
                    if (!existing.some(m => m === matchedMain)) {
                        item.candidate.matchedConceptsList = [...existing, matchedMain!];
                    }
                    // bodyMatchedConceptsList тоже обновляется: его читает
                    // computeSubjectSubsubjectBoost (subjectInBody) — без этого
                    // апгрейднутые кандидаты не получают свой ×1.3.
                    const existingBody = item.candidate.bodyMatchedConceptsList ?? [];
                    if (!existingBody.some(m => m === matchedMain)) {
                        item.candidate.bodyMatchedConceptsList = [...existingBody, matchedMain!];
                    }
                    upgraded++;
                } else {
                    // Main не найден в теле → 0.7 (benefit of the doubt).
                    keptAdaptive++;
                }
            }
        }

        DebugLogger.lib?.info?.('bodyCheckPass: complete', {
            totalChecked: needsCheck.length,
            upgraded,          // 0.7 → 1.0 (main found in body)
            keptAdaptive,      // stayed at 0.7
            cacheMiss,         // BodySearchCache had no entry
            phraseAliases,     // многословные алиасы через пословное пересечение
        });
    }

    // ── [W1 / A1 — OVERHAUL v3] termPages-гражданство вне пирамиды ─────────
    //
    // Проблема (live-кейс «солидная карцинома молочной железы собаки»):
    // Phase1 находит правильные главы онкосправочника по осколкам
    // (anatomy «молочной железы»), но main («аденокарцинома молочных желез»,
    // словарный канон поглотил head-слово «карциному») в заголовке/цепочке
    // отсутствует → дроп №3 (additional-only) убивает кандидата ДО ранжирования.
    // bodyCheckPass не спасает: при pyramidVerification=ON проверяется только
    // L0-очередь top-N (осколочные мэтчи ранжируются по headingScore ниже
    // хвоста), а ограничение `.translations.md` оставляет вне проверки
    // кандидатов из outline-заметок (filePath = заметка, не перевод).
    //
    // A1: ДО coverage-фильтра — O(1) лукапы termPages по окну главы для ВСЕХ
    // additional-only кандидатов, не покрытых пирамидой/legacy-проходом.
    // Translations-файл кандидата разрешается двумя путями: прямой filePath
    // (.translations.md) либо pdf-викилинк заголовка + reverse-lookup кеша
    // (BodySearchCache.findTransPathByPdfName — по frontmatter pdfPath).
    // Main, найденный в теле (страницы окна главы в termPages) → ГРАЖДАНСТВО:
    // main добавляется в matchedConceptsList/bodyMatchedConceptsList —
    // additional-only условие дропа №3 больше не выполняется, floor-штрафа
    // НЕТ (доказательство сильнее uncovered-токена; см. Task 15, W1).
    //
    // Скоуп main-терминов: только термы MAIN-концептов (не осколки — осколки
    // поглощённой фразы суть отдельные anatomy-концепты, не main; не
    // structural). Окно — getChapterRange ±1 (точные границы по PDF-структуре),
    // fallback [h-1, h+31] как в legacy bodyCheckPass.

    private async a1TermPagesCitizenship(
        candidates: Candidate[],
        concepts: Concept[],
        qs: QueryState,
        pyramidQueue: Set<Candidate> | null,
        // [S2-D / KL-2 — fix] Scoped-трейс под-пасса (Э0.4-паттерн: переданный
        // трейс либо null — НЕ qs.trace): фоновый раунд родителей долбился
        // в уже финализированный трейс запроса — счётчики искажались
        // постфактум. Активный трейс пишет только синхронная ветка конвейера.
        tr?: TraceCollector | null,
    ): Promise<void> {
        qs.execution?.check();
        const bodySearchCache = (this.host.plugin as any).bodySearchCache as BodySearchCache | undefined;
        const cacheEnabled = this.host.plugin.settings?.bodySearchCacheEnabled !== false;
        if (!cacheEnabled || !bodySearchCache || typeof bodySearchCache.get !== 'function') return;

        const mainConcepts = concepts.filter(isMainConcept);
        if (mainConcepts.length === 0) return; // без main additional-only не возникает

        // Отбор: additional-only кандидаты (дискриминатив есть, main нет),
        // не покрытые предыдущими проходами (bodyChecked от legacy/V2 либо
        // членство в очереди пирамиды — V2 уже верифицировал).
        const pending: Array<{
            c: Candidate & ScoredCandidateData;
            transPath: string;
            headingPage: number;
            linktext?: string | null;
        }> = [];
        for (const c of candidates) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const sc = c as Candidate & ScoredCandidateData;
            if (sc.bodyChecked === true) continue;      // уже верифицирован (legacy/V2)
            if (pyramidQueue?.has(c)) continue;         // в очереди — V2 обработал
            const matched = sc.matchedConceptsList ?? [];
            if (matched.length === 0) continue;
            if (matched.some(isMainConcept)) continue;  // main уже совпал
            if (!matched.some(m => m.class === 'anatomy' || m.class === 'species' || m.class === 'entity')) continue;

            // Translations-файл: общий резолвер (прямой путь или pdf-викилинк
            // + reverse-lookup кеша) — общий с b1MapRescuePass.
            const resolved = await awaitSearch(qs.execution, () => this.resolveCandidateTransPath(c, bodySearchCache));
            if (!resolved) continue; // книги без переводов — corpus boundary (честно пропускаем)

            pending.push({ c: sc, transPath: resolved.transPath, headingPage: resolved.headingPage, linktext: resolved.linktext });
        }
        if (pending.length === 0) return;

        // Батч по transPath — cache.get один раз на файл.
        const byTransPath = new Map<string, typeof pending>();
        for (const item of pending) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!byTransPath.has(item.transPath)) byTransPath.set(item.transPath, []);
            byTransPath.get(item.transPath)!.push(item);
        }

        let upgraded = 0;
        let checked = 0;
        let noEntry = 0;
        for (const [transPath, group] of byTransPath) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            let entry: any = null;
            try {
                entry = await awaitSearch(qs.execution, () => bodySearchCache.get(transPath));
            } catch (e) {
                qs.execution?.check();
                DebugLogger.lib?.warn?.('[W1/A1] cache.get failed', {
                    transPath: transPath.split('/').pop(),
                    error: e instanceof Error ? e.message : String(e),
                });
            }
            if (!entry?.termPages) {
                noEntry += group.length; // кеш-мисс → кандидат остаётся на воле дропа №3
                continue;
            }

            for (const item of group) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const c = item.c;
                checked++;
                // Общие границы и текстовая верификация — как в bodyCheckPass/V2.
                const chapterRange = await awaitSearch(qs.execution, () => this.host.getChapterRange(
                    c.filePath, c.heading, item.headingPage, item.linktext,
                ).catch(() => null));
                const { from: rangeStart, to: rangeEnd } = chapterBounds(chapterRange, item.headingPage);
                const evidence = await awaitSearch(qs.execution, () => bodySearchCache.getConceptPageEvidence(
                    transPath, mainConcepts, rangeStart, rangeEnd,
                 qs.execution).catch(() => null));
                if (!evidence?.verified) {
                    c.unverified = true;
                    c.bodyChecked = false;
                    continue;
                }

                // Агрегация реально подтверждённых страниц по main-концептам.
                let matchedMain: Concept | null = null;
                let bodyMatchCount = 0;
                const matchedPages = new Set<number>();
                for (const [ci, concept] of mainConcepts.entries()) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    const conceptPages = new Set<number>(evidence.perConceptPages[ci]);
                    for (const page of conceptPages) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();
                        matchedPages.add(page);
                    }
                    if (conceptPages.size > 0) {
                        bodyMatchCount = matchedPages.size;
                        if (!matchedMain) matchedMain = concept;
                    }
                }

                if (matchedMain) {
                    // Гражданство: main найден в теле главы. Апгрейд БЕЗ floor.
                    c.bodyChecked = true;
                    c.bodyMatchCount = (c.bodyMatchCount ?? 0) + bodyMatchCount;
                    const existing = c.matchedConceptsList ?? [];
                    if (!existing.some(m => m === matchedMain)) {
                        c.matchedConceptsList = [...existing, matchedMain];
                    }
                    const existingBody = c.bodyMatchedConceptsList ?? [];
                    if (!existingBody.some(m => m === matchedMain)) {
                        c.bodyMatchedConceptsList = [...existingBody, matchedMain];
                    }
                    c.a1Upgraded = true;
                    upgraded++;
                    DebugLogger.lib?.info?.('[W1/A1] termPages-гражданство: main найден в теле (вне пирамиды)', {
                        heading: c.heading.slice(0, 60),
                        main: matchedMain.source,
                        pages: bodyMatchCount,
                        window: [rangeStart, rangeEnd],
                    });
                }
            }
        }

        if (pending.length > 0) {
            tr?.pass('a1Candidates', checked);
            if (upgraded > 0) tr?.pass('a1BodyUpgrades', upgraded);
            DebugLogger.lib?.info?.('[W1/A1] termPages-гражданство: complete', {
                pending: pending.length,
                checked,               // проверено с валидной записью кеша
                upgraded,              // main найден → гражданство (дроп №3 снят)
                noEntry,               // кеш-мисс (книга без переводов и т.п.)
            });
        }
    }

    /**
     * [W1/A1 + W2/B1] Разрешить translations-файл кандидата: прямой filePath
     * (.translations.md) либо pdf-викилинк заголовка + reverse-lookup кеша
     * (findTransPathByPdfName — frontmatter pdfPath + конвенция имён).
     * Возвращает также страницу/linktext викилинка (окно главы).
     */
    private async resolveCandidateTransPath(
        c: Candidate,
        bodySearchCache: BodySearchCache,
    ): Promise<{ transPath: string; headingPage: number; linktext: string | null } | null> {
        const pdfLink = extractPdfWikilink(c.headingRaw || c.heading) ?? extractPdfWikilink(c.heading);
        if (c.filePath && c.filePath.endsWith('.translations.md')) {
            return { transPath: c.filePath, headingPage: pdfLink?.page ?? 1, linktext: pdfLink?.linktext ?? null };
        }
        if (pdfLink?.linktext) {
            try {
                const pdf = this.host.resolvePdfFileCached?.(pdfLink.linktext, c.filePath);
                const transPath = pdf
                    ? await bodySearchCache.getTransPathForPdf(pdf.path) ?? await bodySearchCache.findTransPathByExactPdfPath(pdf.path)
                    : await bodySearchCache.findTransPathByPdfName(pdfLink.linktext);
                if (transPath) {
                    return { transPath, headingPage: pdfLink.page, linktext: pdfLink.linktext };
                }
            } catch { /* fallthrough — книги без переводов */ }
        }
        return null;
    }

    // ── [W2 / B1 — OVERHAUL v3] Map-rescue: тиры T1/T2/T3 + mapText ───────
    //
    // Строки карты главы (topicPages eager-индекса, окно главы) как
    // промежуточный слой между heading и body (решение владельца D3/D4):
    //   T1 ×0.7 — uncovered-токен + main-stem в ОДНОЙ строке («Солидная
    //             карцинома» — лечит молочный кейс);
    //   T2 ×0.5 — полная фраза main/anatomy в строке («…образований молочной
    //             железы у собак»);
    //   T3 ×0.3 — глава-конъюнкция (в разных строках) — уровень сегодняшнего
    //             uncovered-спасения.
    // Осколки поглощённых фраз исключены из mainStems ПАКЕТОМ
    // (buildMapRescueQueryPack) — железа-коллизии не открываются.
    // Дополнительно: mapRescueText (строки карты) — уровень 3 species-каскада
    // (computeSpeciesMismatchPenalty) для кандидатов, нейтральных по
    // заголовку/имени книги.
    // Полный проход — pure-логика в TextUtils (evaluateMapRescue),
    // гейт-скрипт W2.

    private async b1MapRescuePass(
        candidates: Candidate[],
        concepts: Concept[],
        qs: QueryState,
        // [S2-D / KL-2 — fix] Scoped-трейс под-пасса (см. a1TermPagesCitizenship):
        // прежние 4 блока писали qs.trace напрямую — фантомные счётчики
        // финализированного трейса при фоновом раунде (класс U-8).
        tr?: TraceCollector | null,
    ): Promise<void> {
        qs.execution?.check();
        const bodySearchCache = (this.host.plugin as any).bodySearchCache as BodySearchCache | undefined;
        const cacheEnabled = this.host.plugin.settings?.bodySearchCacheEnabled !== false;
        if (!cacheEnabled || !bodySearchCache || typeof bodySearchCache.get !== 'function') return;

        const hasMain = concepts.some(isMainConcept);
        const hasSpecies = concepts.some(c => c.class === 'species');
        if (!hasMain && !hasSpecies) return;

        // Пакет запроса: mainStems (осколки исключены), фразы, uncovered,
        // видовые стемы. Без main — пакета нет (rescue не возникает).
        const pack = hasMain
            ? buildMapRescueQueryPack(concepts as any, qs.uncoveredTokens ?? [])
            : null;

        // Отбор: additional-only (вердикты тиров + mapText) и/или
        // species-нейтральные по заголовку+имени (mapText — уровень 3).
        const pending: Array<{
            c: Candidate & ScoredCandidateData;
            transPath: string; headingPage: number; linktext: string | null;
            additionalOnly: boolean;
        }> = [];
        for (const c of candidates) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            const sc = c as Candidate & ScoredCandidateData;
            const matched = sc.matchedConceptsList ?? [];
            const additionalOnly = hasMain && matched.length > 0 && !matched.some(isMainConcept);
            let needMapText = false;
            if (hasSpecies) {
                // Превердикт по заголовку+имени книги: mapText нужен только
                // нейтральным — приговорённые/совпавшие уже решены сильнее.
                const pre = computeSpeciesMismatchPenalty(c.heading, concepts, { noteName: c.noteName });
                sc.speciesPreResult = pre;
                if (!pre.mismatch) needMapText = true;
            }
            if (!additionalOnly && !needMapText) continue;
            const resolved = await awaitSearch(qs.execution, () => this.resolveCandidateTransPath(c, bodySearchCache));
            if (!resolved) continue;
            pending.push({ c: sc, ...resolved, additionalOnly });
        }
        if (pending.length === 0) return;

        // Батч по transPath — cache.get один раз на файл.
        const byTransPath = new Map<string, typeof pending>();
        for (const item of pending) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            if (!byTransPath.has(item.transPath)) byTransPath.set(item.transPath, []);
            byTransPath.get(item.transPath)!.push(item);
        }

        let rescued = 0;
        const tierCounts = [0, 0, 0, 0];
        let mapTextFilled = 0;
        for (const [transPath, group] of byTransPath) {
            qs.execution?.check();
            if (qs.execution?.needsYield()) await qs.execution.yield();

            let entry: any = null;
            try {
                entry = await awaitSearch(qs.execution, () => bodySearchCache.get(transPath));
            } catch { qs.execution?.check(); entry = null; }
            // v4-запись без topicPages (до ребилда v5) — тиры недоступны,
            // деградация без отказа (uncovered-спасение работает как прежде).
            if (!entry?.topicPages || typeof entry.topicPages.get !== 'function') continue;

            for (const item of group) {
                qs.execution?.check();
                if (qs.execution?.needsYield()) await qs.execution.yield();

                const c = item.c;
                const chapterRange = await awaitSearch(qs.execution, () => this.host.getChapterRange(
                    c.filePath, c.heading, item.headingPage, item.linktext,
                ).catch(() => null));
                const rangeStart = chapterRange ? Math.max(1, chapterRange.from - 1) : item.headingPage - 1;
                const rangeEnd = chapterRange ? chapterRange.to + 1 : item.headingPage + 31;

                // Строки карты в окне главы.
                // [Ф2a / Р1-2] Каждая строка несёт стем-основы из pillStems
                // (v6): evaluateMapRescue матчит main/фразы минимальными
                // словоформами без счёта на лету. v5-запись — stems
                // undefined, легаси-матчинг wbContainsStem.
                const pillStems = (entry as any).pillStems as Map<string, string[]> | undefined;
                const lines: Array<{ page: number; text: string; stems?: readonly string[] }> = [];
                for (const [pageStr, texts] of entry.topicPages as Map<string, string[]>) {
                    qs.execution?.check();
                    if (qs.execution?.needsYield()) await qs.execution.yield();

                    const page = parseInt(pageStr, 10);
                    if (!Number.isFinite(page) || page < rangeStart || page > rangeEnd) continue;
                    for (const text of texts ?? []) {
                        qs.execution?.check();
                        if (qs.execution?.needsYield()) await qs.execution.yield();

                        lines.push({ page, text, stems: pillStems?.get(String(text).toLowerCase()) });
                    }
                }

                // mapText для species-каскада (уровень 3).
                if (lines.length > 0 && hasSpecies && !c.mapRescueText) {
                    c.mapRescueText = lines.map(l => l.text).join(' ');
                    mapTextFilled++;
                }

                // Вердикт тиров — только additional-only (граждане A1 уже не тут).
                if (item.additionalOnly && pack) {
                    const verdict = evaluateMapRescue(lines, pack);
                    if (verdict.tier > 0) {
                        c.mapRescueTier = verdict.tier;
                        c.mapRescueFloor = verdict.floor;
                        c.mapRescuePages = verdict.matchedLines.map(l => l.page);
                        c.mapRescuePhraseCount = verdict.matchedPhraseCount;
                        c.mapRescueSpeciesConfirmed = verdict.speciesConfirmed;
                        rescued++;
                        tierCounts[verdict.tier]++;
                    }
                }
            }
        }

        if (rescued > 0 || mapTextFilled > 0) {
            if (rescued > 0) {
                // [S2-D / KL-2] Scoped-трейс (не qs.trace): фоновый раунд не
                // мутирует финализированный трейс запроса.
                tr?.pass('mapRescued', rescued);
                tr?.pass('mapRescueT1', tierCounts[1]);
                tr?.pass('mapRescueT2', tierCounts[2]);
                tr?.pass('mapRescueT3', tierCounts[3]);
            }
            DebugLogger.lib?.info?.('[W2/B1] map-rescue: complete', {
                pending: pending.length,
                rescued,
                t1: tierCounts[1], t2: tierCounts[2], t3: tierCounts[3],
                mapTextFilled,
            });
        }
    }

    // ── Sub-step 2: coverage-фильтр и мягкие штрафы ───────────────────────
    //
    // Канонические функции LibraryScoring:
    //   - computeWeightedCoverage(matched, all) — Σ(вес совпавших) / Σ(вес всех);
    //   - computeSoftFilterPenalty(all, matched) — ×1.0 / ×0.7 / ×0.3;
    //   - computeCoveragePenalty(coverage, forceLibrary) — ×1.0 / ×0.7
    //     (×0.5 forceLibrary) / ×0.3;
    //   - computeSubjectSubsubjectBoost(scored, concepts) — ×1.3 / ×1.0;
    //   - итог — applySoftPenalties (см. ниже).
    //
    // Семантика мягких штрафов: кандидаты с любым матчем > 0 остаются в полке
    // (ранжируются по скору) — вся литература доступна через «Показать ещё»
    // в футере. Жёстко удаляются только: score === 0 (нет evidence вовсе),
    // species-only матч и additional-only без rescue (см. ниже).
    //
    // Полная формула (applySoftPenalties):
    //   finalScore = max(0.01, preScore × softFilterPenalty × coveragePenalty
    //                     × subsubjectBoost × thematicBoost × coverageBonus
    //                     × bodyMatchBonus (или inChapterScore) × kindGroupWeight
    //                     × priorityTagBoost × speciesMismatchPenalty)
    //
    // где preScore = chapterEvidence × matchKindBoost × (1 + wBook × bookPrior)
    // × anchorBoost × headingBlock(≤50) — считается в collectBuildOneCandidate.

    private collectCoverageFilter(
        candidates: Candidate[],
        concepts: Concept[],
        forceLibraryMode: boolean,
        qs: QueryState, // состояние запроса (настройки, флаги режимов)
        // [S2-D / KL-2 — fix] Scoped-трейс под-пасса (Э0.4-паттерн; НЕ qs.trace):
        // species/mapBoost-счётчики фонового раунда не мутируют
        // финализированный трейс запроса (класс U-8).
        tr?: TraceCollector | null,
    ): Candidate[] {
        qs.execution?.check();
        // [FIX P1-6 / OVERHAUL] Инвариант шкалы [0.01, 100] не зависит от
        // наличия концептов. Раньше пустые концепты (запрос из вне-словарных
        // термов — «центробласт») выходили ДО дропа №1, applySoftPenalties,
        // сортировки компаратором и finalizeShelfScores('cascade'): сырые
        // мультипликативные каскадные скоры попадали на полку без origin-метки,
        // а scaleCheck GoldenRunner их не видел (гейт инварианта слеп к
        // немаркированным партиям). Теперь лёгкий путь: дроп score<=0/NaN,
        // канонический порядок, нормализация каскада — как у полного пути.
        if (concepts.length === 0) {
            const kept = candidates.filter(c =>
                Number.isFinite(c.score) && c.score > 0);
            kept.sort(candidateOrderComparator);
            finalizeShelfScores(kept, 'cascade');
            return kept;
        }

        const before = candidates.length;
        let dropped = 0;
        let keptWithSoftPenalty = 0;
        let keptNoPenalty = 0;

        // [ВОЛНА 18 / RELATIONS] Счётчики тиров отношения (гистограмма для
        // INFO-лога/трейса после фильтра; заполняются в map ниже).
        const relationActive = qs.queryRelation != null && qs.se.relationMode === true;
        const relationTierCounts: Record<string, number> = {};

        const adjusted = candidates.map(c => {
            // Жёсткий дроп №1: score === 0 (нет evidence вовсе — в полке
            // такому не место). [FIX D / v3.6] канальные матчи (frontmatter/
            // filename/callout-title/callout-body/list) с формульным 0
            // приходят с preScore > 0 (канальный evidence-пол) — их дроп №1
            // уже не убивает; ниже формульного минимума их держат
            // matchKindBoost/softFilter/coverage-штрафы (внизу полки).
            if (!c.score || c.score <= 0) {
                dropped++;
                return null;
            }

            // Поля ScoredCandidateData, заполненные в collectBuildOneCandidate
            // (защита от кандидатов из другого пути — недостающие значения
            // выводятся из полей Candidate).
            const sc = c as Candidate & ScoredCandidateData;
            const matchedConcepts = sc.matchedConceptsList ?? [];
            const headingMatchedList = sc.headingMatchedConceptsList ?? [];
            const bodyMatchedList = sc.bodyMatchedConceptsList ?? [];

            // Взвешенное покрытие — Σ(вес совпавших) / Σ(вес всех).
            const weightedCoverage = computeWeightedCoverage(matchedConcepts, concepts);

            // Мягкий фильтр — ×0.3/×0.7, если в запросе есть main-концепты, а
            // кандидат их не сматчил. Никогда ×0.0.
            let softFilterPenalty = computeSoftFilterPenalty(concepts, matchedConcepts);

            // Жёсткий дроп №2: species-only матч при main в запросе.
            // Проблема: «подсчет ретикулоцитов у кошек» (ретикулоциты main +
            // кошки species) возвращает главы вроде «Гастроэнтерология собак и
            // кошек», совпавшие ТОЛЬКО по «кошек» — нерелевантный шум полки.
            // Решение: main в запросе + матч ТОЛЬКО species → DROP.
            const parentScope = qs.parentRoundConcepts;
            const parentRetrievalCandidate = !!parentScope?.length
                && countParentConceptsInText([
                    stripPdfWikilinks(c.heading),
                    ...(sc.headingChain ?? []).map(h => stripPdfWikilinks(h)),
                    stripPdfWikilinks(String(c.sectionText ?? '')),
                ].join(' '), parentScope) >= 1;
            if (parentRetrievalCandidate) {
                c.parentCandidate = true;
                c.queryEvidence = 'related';
            }
            const hasMainInQuery = concepts.some(isMainConcept); // единый предикат
            const hasOnlySpeciesMatch = matchedConcepts.length > 0
                && matchedConcepts.every(m => m.class === 'species');
            if (hasMainInQuery && hasOnlySpeciesMatch && !parentRetrievalCandidate && !c.relatedTopic) {
                DebugLogger.lib?.debug?.('candidate: dropped (species-only match, query has main concept)', {
                    heading: c.heading.slice(0, 60),
                    matchedClasses: matchedConcepts.map(m => m.class),
                    queryMainClasses: concepts.filter(c => c.isMain).map(c => c.class),
                });
                dropped++;
                return null;
            }

            // Жёсткий дроп №3 (с rescue-побегом): additional-only матч.
            // Species и другие additional-веса не остаются в полке, если ни
            // heading, ни глава не содержат main. Проверка «главы» = chapter
            // chain + sectionText + bodyCheckPass (main, найденный телом,
            // попадает в matchedConcepts — апгрейд 0.7→1.0).
            //
            // ИСПОЛНЕНИЕ правила:
            //   1) additional-only = matchedConcepts непусты И ни один не isMain;
            //   2) rescue — заголовок/цепочка/текст главы содержат НЕПОКРЫТЫЙ
            //      концептом токен запроса (не стоп-слово): «маргинальной» из
            //      «маргинальной зоны» (слова нет в словаре — концептом не
            //      стало, но его вхождение в главу — сильный топикальный
            //      сигнал). Резкий штраф (floor ×0.3), в полке остаётся;
            //   3) без rescue → удаление из полки (return null).
            //
            // Замечание: matchedConcepts видят ПОЛНЫЙ заголовок (вкл. викилинки)
            // и могут содержать фантомные мэтчи по PDF-имени файла — правило
            // выносит приговор независимо от источника совпадения.
            if (hasMainInQuery && !parentRetrievalCandidate && !c.relatedTopic && matchedConcepts.length > 0
                && !matchedConcepts.some(isMainConcept)) {
                // Rescue-текст: заголовок (БЕЗ PDF-wikilinks — имя книги не
                // считается), цепочка родителей (также очищенная), текст секции.
                const rescueParts = [
                    stripPdfWikilinks(cleanHeadingForScoring(c.heading)),
                    ...(sc.headingChain ?? []).map(ch => stripPdfWikilinks(cleanHeadingForScoring(ch))),
                    stripPdfWikilinks(String(c.sectionText ?? '')),
                ];
                const rescueText = rescueParts.join(' ').toLowerCase();
                // wbContainsStemLoose (не wbContainsStem!): согласование
                // прилагательных между падежами обязано матчиться —
                // «маргинальной» (запрос) ↔ «Маргинальная зона» (заголовок).
                const rescuedBy = qs.uncoveredTokens.find(t =>
                    t.length >= 3 && wbContainsStemLoose(rescueText, t.toLowerCase()));
                // [W2 / B1 — OVERHAUL v3] Map-rescue: вердикты тиров посчитаны
                // в b1MapRescuePass (строки карты главы из eager-кеша, окно).
                // Сильнейший источник побеждает: floor тира ГЛАЖЕ
                // (T1 ×0.7 > T2 ×0.5 > uncovered ×0.3 > T3 ×0.3).
                const mapTier = sc.mapRescueTier ?? 0;
                let rescueFloor = 0;
                let rescueSource = '';
                if (mapTier > 0 && (sc.mapRescueFloor ?? 0) > rescueFloor) {
                    rescueFloor = sc.mapRescueFloor ?? 0;
                    rescueSource = `map T${mapTier}`;
                }
                if (rescuedBy && rescueFloor < 0.3) {
                    rescueFloor = 0.3;
                    rescueSource = `uncovered «${rescuedBy}»`;
                }
                if (rescueFloor <= 0) {
                    DebugLogger.lib?.debug?.('candidate: dropped (additional-only match, no main in heading/chapter, no uncovered/map rescue)', {
                        heading: c.heading.slice(0, 60),
                        matchedClasses: matchedConcepts.map(m => m.class),
                        uncoveredQueryTokens: qs.uncoveredTokens.slice(0, 8),
                    });
                    dropped++;
                    return null;
                }
                // Спасён (uncovered-словом и/или строкой карты) — штраф по
                // сильнейшему источнику, в полке остаётся.
                softFilterPenalty = Math.min(softFilterPenalty, rescueFloor);
                if (mapTier > 0) tr?.pass('mapRescueApplied'); // [S2-D / KL-2] scoped-трейс
                DebugLogger.lib?.debug?.('candidate: rescued (additional-only)', {
                    heading: c.heading.slice(0, 60),
                    rescueSource,
                    floor: rescueFloor,
                    mapPages: sc.mapRescuePages?.slice(0, 4),
                    speciesConfirmed: sc.mapRescueSpeciesConfirmed === true,
                    matchedClasses: matchedConcepts.map(m => m.class),
                });
            }

            // Ветки «penalty-0.7 + bodyChecked → drop/×0.3» здесь НЕТ — все
            // кандидаты с 0.7 (дискриминативный матч, main нет) перехватываются
            // правилом additional-only выше: либо удаляются (без rescue), либо
            // получают floor ×0.3 (с rescue).

            // Мягкий coverage-штраф — ×1.0 / ×0.7 (×0.5 forceLibrary) / ×0.3
            // по порогам weightedCoverage.
            const coveragePenalty = computeCoveragePenalty(weightedCoverage, forceLibraryMode);

            // subjectSubsubjectBoost — ×1.3 / ×1.0.
            const scored: ScoredCandidate = {
                heading: c.heading,
                headingChain: sc.headingChain ?? [],
                sectionText: c.sectionText,
                headingScore: sc.headingScore ?? 0,
                bodyScore: sc.bodyScore ?? 0,
                chainScore: sc.chainScore ?? 0,
                headingBoost: sc.headingBoost ?? 1,
                bodyBoost: sc.bodyBoost ?? 1,
                chainBoost: sc.chainBoost ?? 1,
                matchedConcepts,
                headingMatchedConcepts: headingMatchedList,
                bodyMatchedConcepts: bodyMatchedList,
                matchKind: c.matchKind,
                headingDiversityCount: c.headingMatchedConcepts,
            };
            const subsubjectBoost = computeSubjectSubsubjectBoost(scored, concepts);

            // [ВОЛНА 18 / RELATIONS] Тир отношения запроса + замена generic
            // subsubjectBoost при активной A2. Сигналы — ТЕ ЖЕ каналы, что у
            // соседних множителей: headingMatchedConceptsList (heading-only,
            // канал computeSubjectSubsubjectBoost) и bodyMatchedConceptsList
            // (sectionText + pyramid bodyCheckPass-апгрейд main).
            // A2 (main + subsubject через «при») — тир ЗАМЕНЯЕТ generic ×1.3
            // (анти-двойной-счёт): при S1/S2 семантику «subsubject в body»
            // несёт тир (×1.8/×0.7); при S0 оба множителя 1.0 — паритет со
            // статус-кво (×1.3 требовал subjectInHeading, которого нет).
            // Отношения нет / флаг OFF → multiplier=1, замена не происходит —
            // произведение байт-в-байт прежнее (uniform-degradation).
            let subsubjectBoostEffective = subsubjectBoost;
            let relationTierMultiplier = 1.0;
            let relationTierLabel: string | null = null;
            if (relationActive) {
                const rel = qs.queryRelation!;
                if (rel.kind === 'conj-subject') {
                    subsubjectBoostEffective = 1.0;
                }
                const tier = computeRelationTier(
                    rel,
                    headingMatchedList.map(c => c.source),
                    bodyMatchedList.map(c => c.source),
                );
                relationTierMultiplier = tier.multiplier;
                relationTierLabel = tier.label;
                relationTierCounts[tier.label] = (relationTierCounts[tier.label] ?? 0) + 1;
            }


            // Локальный totalPenalty (без темат/бонусов) — только для счётчиков
            // keptNoPenalty/keptWithSoftPenalty. subsubjectBoost проверяет
            // subject-in-heading + subsubject-in-body — ДРУГИЕ сигналы, чем
            // headingDiversityBonus (счёт концептов в heading) — двойного
            // взвешивания нет.
            const totalPenalty = softFilterPenalty * coveragePenalty * subsubjectBoostEffective;
            if (totalPenalty >= 1.0) {
                keptNoPenalty++;
            } else {
                keptWithSoftPenalty++;
            }

            // Компоненты штрафов — на кандидате для debug-лога
            // (collectLogResults читает coveragePenalty).
            // НЕ flooring'им до 1: храним float, sort по float, Math.round —
            // только для отображения (округление коллапсировало бы слабых
            // кандидатов в 1 и разрушало дифференциацию в сортировке).
            // coverageBonus — ПОСЛЕ totalPenalty: coveragePenalty не отличал
            // 50% от 100% (оба ×1.0), бонус различает: ×1.5 (100%), ×1.2
            // (≥75%), ×1.0 иначе.
            const coverageBonus = computeCoverageBonus(weightedCoverage);

            // bodyMatchBonus — для кандидатов, апгрейднутых bodyCheckPass
            // (bodyMatchCount проставлен при находке main в теле):
            // ×1.0 (1-2 страницы), ×1.2 (3-5), ×1.5 (6+).
            const bodyMatchCount = sc.bodyMatchCount ?? 0;
            // Пирамида ON → bodyMatchBonus ЗАМЕНЁН inChapterScore (ширину
            // разброса слов забирает book-уровень; здесь — присутствие +
            // сочетание в главе). bodyMatchBonus=1.0 — анти-двойной-счёт.
            // Флаг OFF → прежний bodyMatchBonus.
            const pyramidOn = qs.se.pyramidVerification === true;
            const inChapterScore = pyramidOn ? (sc.inChapterScore ?? 1.0) : undefined;
            const bodyMatchBonus = pyramidOn ? 1.0 : computeBodyMatchBonus(bodyMatchCount);
            // kindGroupWeight: article → α; book при kind-intent «статья» → β.
            // Один множитель, не вторая формула. Флаг kindDispatchOrder OFF →
            // undefined (=1.0).
            let kindGroupWeight: number | undefined;
            if (qs.se.kindDispatchOrder === true && c.kind) {
                const preferArticle = qs.preferKind === 'article';
                kindGroupWeight = c.kind === 'article'
                    ? (preferArticle ? 1.0 : qs.se.kindArticleWeight)
                    : (preferArticle ? qs.se.kindBookWeightBeta : 1.0);
            }
            // Вид в заголовке должен соответствовать виду запроса:
            // «мастоцитома КОШЕК прогноз» не поднимает главу «…У СОБАК»
            // (несовпадающий вид — не доп. matched-концепт; см.
            // LibraryScoring.computeSpeciesMismatchPenalty).
            // [W1 / SPECIES-BY-NAME] Каскад источников: заголовок → имя книги
            // (noteName: «Diseases of Companion Rats» виден и без вида в
            // заголовке) → mapText (W2 — строки карты главы, b1MapRescuePass).
            // Крысиный кейс ×8=800 теперь получает ×0.3 от имени книги.
            const speciesResult = sc.speciesPreResult && !sc.mapRescueText
                ? sc.speciesPreResult
                : computeSpeciesMismatchPenalty(c.heading, concepts, {
                    noteName: c.noteName,
                    mapText: sc.mapRescueText ?? null,
                });
            if (speciesResult.mismatch) {
                // [W1] Счётчик по источнику: speciesPenaltyByHeading /
                // speciesPenaltyByName — телеметрия для golden-сверки.
                // [S2-D / KL-2] Scoped-трейс под-пасса (не qs.trace).
                tr?.pass(speciesResult.source === 'noteName'
                    ? 'speciesPenaltyByName' : 'speciesPenaltyByHeading');
                DebugLogger.lib?.debug?.('candidate: species mismatch penalty', {
                    heading: c.heading.slice(0, 60),
                    source: speciesResult.source ?? 'heading',
                    querySpecies: speciesResult.querySpecies,
                    headingSpecies: speciesResult.headingSpecies,
                    penalty: speciesResult.penalty,
                });
            }
            // [W5 / OVERHAUL v3] Map-буст — ранжирующий тир за строки карты
            // (computeMapBoost: T1/T2a/T2b/speciesConfirmed с глушением дублей:
            // main-in-body гасит T1/T2a, вид-в-заголовке гасит speciesConfirmed).
            // [FIX P2-2 / OVERHAUL] Флаг mapBoost РЕАЛИЗОВАН в схеме настроек
            // (types/searchEngine.ts: поле + дефолт ON + BOOLEAN_FIELDS + UI):
            // прежде поле не существовало, normalizer вырезал unknown-ключи —
            // OFF был недостижим, «Флаг OFF → ×1» лгал. Теперь OFF честно
            // отключает тир (типизированный доступ вместо as any).
            const mapBoost = qs.se.mapBoost === false ? 1 : computeMapBoost({
                tier: sc.mapRescueTier ?? 0,
                matchedPhraseCount: sc.mapRescuePhraseCount ?? 0,
                speciesConfirmed: sc.mapRescueSpeciesConfirmed === true,
                mainInBody: (sc.bodyMatchCount ?? 0) > 0,
                speciesInHeading: !speciesResult.mismatch && speciesResult.source === 'heading',
            });
            if (mapBoost > 1) tr?.pass('mapBoostApplied'); // [S2-D / KL-2] scoped-трейс
            // Единая формула — LibraryScoring.applySoftPenalties: thematic и
            // priorityTagBoost применяются ЗДЕСЬ, после честного скора
            // (произведение коммутативно — итог идентичен, но порядок
            // «скор → тег» фиксирован). Кап priorityTagBoost обеспечен
            // computePriorityTagBoost.
            const priorityTagBoost = qs.se.priorityTags === true
                ? (sc.priorityTagBoost ?? 1) : 1;
            const { finalScore, totalPenalty: fullPenaltyChain } = applySoftPenalties({
                preScore: c.score,                        // preScore без thematic
                softFilterPenalty,
                coveragePenalty,
                subsubjectBoost: subsubjectBoostEffective,
                thematicBoost: sc.thematicBoost ?? 1,
                coverageBonus,
                bodyMatchBonus,
                inChapterScore,                           // (undefined при флаге OFF)
                kindGroupWeight,                          // (undefined при флаге OFF)
                priorityTagBoost,                         // (=1 при флаге OFF)
                speciesMismatchPenalty: speciesResult.penalty,
                relationTier: relationTierMultiplier,     // [ВОЛНА 18] (undefined=1 недостижимо здесь — 1.0 дефолт)
                mapBoost,                                  // [W5 / OVERHAUL v3] (1.0 = без карты/флаг OFF)
            });

            // Единый per-candidate лог декомпозиции скора. Формула:
            //   preScore   = evidence × matchKindBoost × bookFactor × headingBlock(≤50)
            //   finalScore = max(0.01, preScore × softFilter × coverage × subsubject
            //                 × thematic × coverageBonus × bodyMatchBonus
            //                 × inChapterScore × kindGroupWeight × priorityTagBoost
            //                 × speciesMismatch)                     ← applySoftPenalties
            DebugLogger.lib?.debug?.('candidate: score-chain', {
                heading: c.heading.slice(0, 60),
                book: c.noteName.slice(0, 40),
                matchKind: c.matchKind,
                // ── сырой evidence (computeRawChapterEvidence; бусты внутри него) ──
                headingScore: sc.headingScore ?? 0,
                bodyScore: sc.bodyScore ?? 0,
                chainScore: sc.chainScore ?? 0,
                evidenceBoosts: {
                    heading: sc.headingBoost ?? null,
                    body: sc.bodyBoost ?? null,
                    chain: sc.chainBoost ?? null,
                },
                evidence: c.chapterEvidence,
                // [FIX D / v3.6] канальный пол (объясняет preScore > 0 при evidence 0)
                channelEvidenceFloor: sc.channelEvidenceFloor ?? null,
                // ── preScore multipliers (collectBuildOneCandidate) ──
                matchKindBoost: sc.matchKindBoostValue ?? null,
                bookFactor: sc.bookFactor ?? null,           // (1 + wBook × bookPrior)
                headingDiversityBonus: c.headingDiversityBonus,
                headingConcentrationBonus: sc.headingConcentrationBonus ?? null,
                headingBlock: sc.headingBlock ?? null,          // ≤50, насыщен?
                headingBlockSaturated: sc.headingBlockSaturated === true,
                // порядок слов запроса в заголовке (внутри evidence:
                // «бактериального цистита» → «острый бактериальный цистит» → ×1.5)
                orderBonus: sc.orderBonus ?? null,
                orderMatchedUnits: sc.orderMatchedUnits ?? null,
                orderAdjacentPairs: sc.orderAdjacentPairs ?? null,
                // thematic — в penalty-цепочке ниже
                preScore: c.score,
                // ── цепочка мягких штрафов (collectCoverageFilter) ──
                softFilterPenalty,
                coveragePenalty,
                subsubjectBoost: subsubjectBoostEffective,
                relationTier: relationTierMultiplier,      // [ВОЛНА 18] тир отношения
                relationTierLabel,                         // [ВОЛНА 18] T1/T2/T3/S1/S2/S0/cmp/none
                thematicBoost: sc.thematicBoost ?? 1,            // применён ЗДЕСЬ
                coverageBonus,
                bodyMatchBonus,
                // компоненты пирамиды (при флаге OFF — undefined/1.0)
                inChapterScore: inChapterScore ?? null,
                inChapterVerified: sc.inChapterVerified === true,
                unverified: sc.unverified === true,
                bodyMatchCount,
                bodyChecked: sc.bodyChecked ?? false,
                speciesMismatch: speciesResult.mismatch
                    ? { penalty: speciesResult.penalty, query: speciesResult.querySpecies, heading: speciesResult.headingSpecies }
                    : null,
                totalPenalty: fullPenaltyChain,
                // ── result ──
                weightedCoverage,
                finalScore,
                matchedConcepts: matchedConcepts.map(c2 => `${c2.source}(${c2.class})`),
                hasClass1: matchedConcepts.some(isMainConcept),
            });
            
            return {
                ...c,
                score: finalScore,
                coveragePenalty,
                // Компоненты штрафов — на кандидате для отладки/тюнинга.
                softFilterPenalty,
                subsubjectBoost: subsubjectBoostEffective,
                weightedCoverage,
                bodyMatchBonus,
                // Поля пирамиды — для verified-first компаратора и трейса.
                unverified: sc.unverified === true ? true : undefined,
                inChapterVerified: sc.inChapterVerified === true ? true : undefined,
                inChapterScore: sc.inChapterScore,
                bodyMatchCount,
                // Штраф видового несоответствия — для трейс-декомпозиции
                // (SearchTrace.harvestCandidates); итог уже посчитан
                // applySoftPenalties выше.
                speciesMismatchPenalty: speciesResult.penalty,
                // [ВОЛНА 18 / RELATIONS] тир отношения — диагностика.
                relationTierLabel: relationTierLabel ?? undefined,
            } as Candidate & ScoredCandidateData;
        }).filter((c): c is Candidate & ScoredCandidateData => c !== null);

        // Канонический порядок + нормализация к единой шкале.
        // 1) Компаратор с тай-брейками (score → matchedConceptCount → алфавит;
        //    V2 добавляет verified-first): после штрафов многие кандидаты дают
        //    ничьи — без тай-брейков порядок полки зависел бы от порядка обхода
        //    файлов.
        // 2) Нормировка партии к [0.01, 100] (лучший = 100): абсолютные
        //    величины мультипликативного каскада неинтерпретируемы, а
        //    преобразование монотонно — относительный порядок сохраняется
        //    точно; floor 0.01 остаётся floor'ом. Пороговые решения выше
        //    принимались по counts (не по score) — нормировка их не затрагивает.
        // 3) verified-first (V2, при pyramidVerification ON): при равных
        //    score/matchedConceptCount проверенные кандидаты выше
        //    непроверенных (флаг OFF → поле undefined у всех → порядок
        //    идентичен базовому компаратору).
        const pyramidSortOn = qs.se.pyramidVerification === true;
        adjusted.sort(pyramidSortOn ? candidateOrderComparatorV2 : candidateOrderComparator);
        // Нормализация каскада к [0.01, 100] — единый ShelfScoreNormalizer
        // (LibraryShelfFinalizer.finalizeShelfScores): max по score от 0
        // (rawScore у каскада нет), NaN-отравление пропускает партию как есть,
        // floor 0.01 на результат. origin-метка 'cascade' — диагностика
        // происхождения скоров.
        finalizeShelfScores(adjusted, 'cascade');

        // Сводка: top-10 кандидатов после мягких штрафов (один INFO-лог
        // вместо сотни).
        const top10 = adjusted
            .slice(0, 10)
            .map(c => {
                const sc = c as Candidate & ScoredCandidateData;
                return {
                    heading: c.heading.slice(0, 50),
                    book: c.noteName.slice(0, 30),
                    score: c.score,
                    softFilter: sc.softFilterPenalty ?? 1,
                    coverage: sc.weightedCoverage !== undefined ? `${(sc.weightedCoverage * 100).toFixed(0)}%` : '?',
                    hasClass1: sc.matchedConceptsList?.some(isMainConcept) ?? false,
                };
            });
        DebugLogger.lib.info('gather: soft-penalty summary (top-10)', {
            total: before, kept: adjusted.length, dropped,
            forceLibraryMode,
            top10,
        });

        // [ВОЛНА 18 / RELATIONS] Гистограмма тиров отношения по партии
        // кандидатов: сразу видно и сработку (T1/T2/S1…), и деградацию
        // (T1=0 — конъюнкция пуста, «X при Y» без главы с обоими main).
        if (relationActive) {
            const rel = qs.queryRelation!;
            const tierSummary: Record<string, number> = {};
            for (const [label, n] of Object.entries(relationTierCounts)) {
                qs.execution?.check();

                if (n > 0) tierSummary[label] = n;
            }
            const tierKeys = Object.keys(tierSummary);
            DebugLogger.lib.info('[Relation] conj tiers', {
                kind: rel.kind,
                aSource: rel.aSource ?? rel.mainSource ?? null,
                bSource: rel.bSource ?? rel.subSource ?? null,
                tiers: tierSummary,
                topTieredHeading: tierKeys.some(k => k === 'T1' || k === 'S1')
                    ? (adjusted.find(c => ['T1', 'S1'].includes(
                        (c as Candidate & ScoredCandidateData).relationTierLabel ?? ''))
                        ?.heading?.slice(0, 60) ?? null) : null,
                degraded: tierKeys.every(k => k === 'T3' || k === 'S0' || k === 'cmp'),
            });
            tr?.funnel({ relationTiers: tierSummary }); // [S2-D / KL-2] scoped-трейс
        }

        return adjusted;
    }

    // ── Sub-step 3: лог результатов ────────────────────────────────────────

    private collectLogResults(candidates: Candidate[]): void {
        DebugLogger.lib.debug('phase 1 done', {
            candidatesCount: candidates.length,
            topCandidates: candidates.slice(0, 5).map(c => {
                const sc = c as Candidate & ScoredCandidateData;
                return {
                    book: c.noteName, heading: c.heading.slice(0, 50),
                    score: c.score.toFixed(2),
                    coverage: c.conceptCoverage !== undefined ? `${(c.conceptCoverage * 100).toFixed(0)}%` : 'n/a',
                    matched: c.matchedConceptCount ?? 'n/a',
                    penalty: c.coveragePenalty !== undefined && c.coveragePenalty < 1.0
                        ? `×${c.coveragePenalty}` : '—',
                    headingMatched: c.headingMatchedConcepts ?? 'n/a',
                    diversity: c.headingDiversityBonus !== undefined && c.headingDiversityBonus !== 1.0
                        ? `×${c.headingDiversityBonus}` : '—',
                    // компоненты мягких штрафов (из collectCoverageFilter)
                    softFilter: sc.softFilterPenalty !== undefined && sc.softFilterPenalty < 1.0
                        ? `×${sc.softFilterPenalty}` : '—',
                    subsubject: sc.subsubjectBoost !== undefined && sc.subsubjectBoost > 1.0
                        ? `×${sc.subsubjectBoost}` : '—',
                    weightedCoverage: sc.weightedCoverage !== undefined
                        ? `${(sc.weightedCoverage * 100).toFixed(0)}%` : 'n/a',
                };
            }),
        });
    }


    /**
     * Финальный фильтр кандидатов + решение о расширенном пассе и body-fallback.
     * @returns { candidates, fallbackBundle } — fallbackBundle не-null, если
     * поиск по телу забрал выдачу (при 0 кандидатов).
     */
    public async filterAndFallbackCandidates(
        candidates: Candidate[],
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        scoreTokens: string[],
        qs: QueryState, // состояние запроса (настройки, трейс)
    ): Promise<{ candidates: Candidate[]; fallbackBundle: LibraryBundle | null }> {
        qs.execution?.check();
        if (opts.forceBook) {
            qs.forceBook = opts.forceBook;
            candidates = candidates.filter(c => c.filePath === opts.forceBook);
            if (qs.shelfCandidates) qs.shelfCandidates = qs.shelfCandidates.filter(c => c.filePath === opts.forceBook);
        }
        const sourceExists = (c: Candidate): boolean => {
            if (!c.filePath || !c.heading) return false;
            const vault = this.host.app?.vault;
            if (typeof vault?.getAbstractFileByPath !== 'function') return true;
            try { return vault.getAbstractFileByPath(c.filePath) instanceof TFile; } catch { return false; }
        };
        // В force library mode НЕ уходим в body fallback: пользователь явно
        // запросил режим библиотеки — используем существующих кандидатов, даже
        // если это только body-мэтчи или 0 heading-мэтчей. Body fallback
        // отключён, coverage-фильтр уже ослаблен (25%/10%).
        const forceLibraryMode = opts.forceLibraryMode === true;

        // Body-мэтчи НЕ дропаются: остаются в кандидатах (для полки в deep
        // mode) и естественно ранжируются ниже heading-мэтчей — заголовочный
        // сигнал в формуле evidence весит ×10 против телесного ×1
        // (computeRawChapterEvidence: headingScore×10 + bodyScore + chainScore).
        // Primary context (groupAndSelectByBook → top-1 на книгу) всё равно
        // выберет heading-мэтч (скор выше), а body-мэтчи остаются на полке
        // для просмотра.
        const hasHeadingMatches = candidates.some(c => c.matchKind === 'heading' || c.matchKind === 'callout');
        if (hasHeadingMatches && !forceLibraryMode) {
            DebugLogger.lib.info('gather: heading matches present, keeping body-matches in shelf', {
                total: candidates.length,
                headingMatches: candidates.filter(c => c.matchKind === 'heading' || c.matchKind === 'callout').length,
                bodyMatches: candidates.filter(c => c.matchKind === 'body').length,
            });
        } else if (forceLibraryMode) {
            DebugLogger.lib.info('gather: force library mode — keeping all match kinds', {
                candidatesCount: candidates.length,
                hasHeadingMatches,
            });
        }

        // Расширенный пасс (chapter explosion): parents-поиск заголовков ДО
        // падения в body search. Триггер — «кандидатов < extendedPassMinCandidates»
        // (не только 0): результаты (1..N-1 кандидатов после coverageFilter)
        // ДОПОЛНЯЮТСЯ parent-кандидатами (merge), а не заменяются. Флаг
        // unifiedExtendedPass OFF → базовый триггер candidates===0.
        //
        // Решение принимает ЧИСТАЯ функция resolveExtendedPassTrigger
        // (LibraryScoring): расширенный пасс — «дополнительный шанс при <N
        // результатов НА ПОЛКЕ», ответ стартует по найденным кандидатах СРАЗУ,
        // расширение подгружается в полку в фоне:
        //   - 'sync-chain' (0 кандидатов / флаг OFF) → синхронная цепочка ДО
        //     ответа (для 0-случая обязательна — ответу не на чем стоять; для
        //     OFF — канал отката);
        //   - 'defer' (1..N-1 кандидатов, флаг ON) → цепочка НЕ запускается
        //     вовсе: кандидаты идут в конвейер, контекст кладётся в
        //     qs.deferredCtx; запуск фонового прохода — в gather() по факту
        //     построенной полки (maybeLaunchDeferredExtendedPass). Выигрыш:
        //     синхронный путь иначе выполнял бы цепочку domain/body полностью
        //     (холодный кеш — десятки секунд) и отбрасывал результат (bodyBundle
        //     берётся только при 0 кандидатов) — блокировка ответа без пользы.
        const minCandidates = qs.se.unifiedExtendedPass === true
            ? Math.max(1, Math.round(qs.se.extendedPassMinCandidates))
            : 1; // OFF → триггер только при 0 (базовая семантика)
        // Пер-вызов override (GoldenRunner/LexicalSweepRunner передают false —
        // синхронная семантика для детерминизма замеров).
        // [H-5 FIX / ВОЛНА 5] Гейт по способности пути породить курсор:
        // фоновая цепочка maybeLaunchDeferredExtendedPass требует bundle.cursor
        // (ExtendedPass:1376-1381), который строит ТОЛЬКО deep-ветка
        // (Retriever:1798-1834 его не создаёт — grep присваиваний bundle.cursor).
        // Без гейта в не-deep режиме defer ставился (deferralLostNonDeep —
        // счётчик волны 0) и расширенный пасс терялся молча: парадокс —
        // выключение фичи (deferredExtendedPass=false) давало БОЛЬШЕ полноты
        // (sync-chain). Теперь не-deep с 1..N-1 кандидатами получает
        // sync-chain (осознанный размен «полнота vs задержка», ВП-2);
        // deep-пути (ChatVariableResolver/LexicalSweep/GoldenRunner и
        // рекурсия gatherDeep:1525) не затронуты.
        const deferredEnabled = (opts.deferredExtendedPass !== undefined
            ? opts.deferredExtendedPass === true
            : qs.se.deferredExtendedPass === true)
            && opts.deepMode === true;
        if (qs.plan || qs.roleTelemetry) {
            const requirements = searchRequirements(concepts, qs);
            const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
            for (const c of candidates) {
                const proofCurrent = c.parentCandidate ? c.originalBodyEvidence?.current?.() === true : c.originalBodyEvidence?.current?.() !== false;
                const proof = proofCurrent
                    ? c.originalBodyEvidence?.pages?.map(p => p.snippet).join('\n\n') ?? '' : '';
                c.retrievalQuality = assessRetrieval(evidenceHeading(c.heading), `${c.sectionText ?? ''}\n\n${proof}`, requirements, query, c.originalBodyEvidence?.status === 'confirmed' && proofCurrent ? {
                    pages: c.originalBodyEvidence.pages.map(p => ({page: p.page, text: p.snippet})),
                    chapter: {from: c.originalBodyEvidence.from, to: c.originalBodyEvidence.to, verified: true},
                } : undefined);
                if (c.relatedTopic && (c.retrievalQuality.status === 'unverified'
                    || (c.retrievalQuality.reason === 'missing-required-concepts'
                        && !isShelfAlternative(c.retrievalQuality, requirements)))) {
                    c.retrievalQuality = { ...c.retrievalQuality, reason: 'related-heading' };
                }
            }
        }
        // One title with all terms must not prevent other high-scoring sources
        // from proving the same requirements in their translated pages.
        if (supportedResultCount(candidates) < minCandidates) await verifyCandidatePages(this.host, candidates, concepts, qs);
        // Capture alternatives before fallback can replace or return the primary pool.
        qs.shelfCandidates = dedupCandidatesByShelfKey([...candidates, ...(qs.shelfCandidates ?? [])].filter(sourceExists)).slice(0, 96);
        const supportedCount = supportedResultCount(candidates);
        const sourceCount = supportedSourceCount(candidates);
        const minSources = Math.min(3, minCandidates);
        // Diversity is an asynchronous enrichment objective, never a reason to
        // block an otherwise supported answer or override a requested book.
        const diversityShortfall = deferredEnabled && qs.se.unifiedExtendedPass === true
            && !opts.forceBook && supportedCount > 0 && sourceCount !== null && sourceCount < minSources;
        DebugLogger.lib?.info?.('query requirement gate', {
            candidates: candidates.length, supported: supportedCount,
            supportedSources: sourceCount, minSources, diversityShortfall,
            required: searchRequirements(concepts, qs).map(r => r.source),
            soft: qs.plan?.R_soft.map(r => r.concept.source) ?? [],
            top: candidates.slice(0, 3).map(c => ({ heading: c.heading, status: c.retrievalQuality?.status,
                missing: c.retrievalQuality?.missing })),
        });
        const trigger = resolveExtendedPassTrigger({
            deferredEnabled,
            candidatesCount: diversityShortfall ? Math.min(supportedCount, minCandidates - 1) : supportedCount,
            // Blocking fallback repairs missing answers; optional shelf refill
            // may run deferred but must not delay an already supported result.
            minCandidates: deferredEnabled ? minCandidates : 1,
            conceptsCount: concepts.length,
            forceLibraryMode: forceLibraryMode === true,
            extendedPassTried: qs.extendedPassTried === true,
        });
        if (trigger === 'defer') {
            // Отложить: контекст захвачен до сброса query-state в gather()
            // (finally), полка проверяется после её построения.
            qs.deferredCtx = {
                concepts, opts, scoreTokens, minHits: minCandidates,
                minSources: diversityShortfall ? minSources : undefined,
                // Ссылка на qs исходного запроса: значения полей не мутируют
                // после разбора, а SE-снапшот и домены доступны фоновой
                // цепочке напрямую.
                qs,
            };
            qs.trace?.funnel({ deferredExtendedPassPending: 1 }); // диагностика
            // [OVERHAUL v2 / ВОЛНА 0 — ЗАМЕР для H-5 (ВП-2)]: defer поставлен
            // в НЕ-deep режиме. Фоновая цепочка maybeLaunchDeferredExtendedPass
            // требует bundle.cursor (ExtendedPass:1376-1381), который не-deep
            // ветка gatherInner не строит — расширение полки теряется молча.
            // Счётчик меряет потери ДО фикса H-5 (волна 5); ожидание — 0 после.
            if (opts.deepMode !== true) {
                qs.trace?.funnel({ deferredLostNonDeep: 1 });
            }
            DebugLogger.lib?.info?.('[Ф3/HF11] filterAndFallback: кандидатов 1..N-1 → расширенный пасс ОТЛОЖЕН (ответ стартует сразу, расширение подгрузится в полку)', {
                candidatesCount: candidates.length,
                supportedCount,
                supportedSources: sourceCount, minSources: diversityShortfall ? minSources : undefined,
                minCandidates,
                minHits: minCandidates,
            });
        } else if (trigger === 'sync-chain') {
            DebugLogger.lib?.info?.('[Ф3] filterAndFallback: кандидатов ниже порога → query-level цепочка', {
                candidatesCount: candidates.length,
                supportedCount,
                minCandidates: qs.se.unifiedExtendedPass === true ? minCandidates : 'OFF(0-only)',
                deferredMode: deferredEnabled ? 'defer-on' : 'OFF',
            });
            // ЕДИНЫЙ вызов цепочки (расширенный пасс + body). Анти-двойной-
            // запуск: если пасс уже сработал в этом же запросе,
            // runExtendedPass вернёт null и цепочка пойдёт в domain/body.
            const chain = await awaitSearch(qs.execution, () => this.host.extendedPass.runQueryFallbackChain(concepts, opts, freshSearchBundle(bundle), scoreTokens, 'filterAndFallback-low-candidates', qs, { baselineExplosion: true }));
            if (chain.bodyBundle) qs.supplementalBundle = chain.bodyBundle;
            if (chain.extendedCandidates.length > 0) {
                // Confirmed recovery replaces an unsupported primary pool. Relative
                // score=100 in that old pool is not comparable to recovered topics.
                if (supportedCount === 0 && supportedResultCount(chain.extendedCandidates) > 0) {
                    candidates = [];
                }

                // Merge: существующие кандидаты + extended-кандидаты.
                // [KM-6 / P0-d] Дедуп по (filePath, lowercase heading) — ключ
                // полки; выживающий best-score-wins (после KC-2 обе партии в
                // единой шкале [0.01, 100]); mapRescuePages дубликата
                // переносится выжившему (page-focus не теряется). До фикта
                // конкатенация без дедупа давала дубли глав при
                // deferredExtendedPass=OFF + deep.
                const beforeMerge = candidates.length + chain.extendedCandidates.length;
                candidates = dedupCandidatesByShelfKey([
                    ...candidates,
                    ...chain.extendedCandidates,
                ]);
                if (!bundle.searchPath) bundle.searchPath = 'chapter-explosion';
                DebugLogger.lib?.info?.('[Ф3] chapter explosion: кандидаты добавлены (merge, дедуп)', {
                    beforeMerge,
                    afterDedup: candidates.length,
                    duplicatesRemoved: beforeMerge - candidates.length,
                });
            } else if (chain.bodyBundle?.hits.length && supportedCount === 0) {
                // With no supported topic, weak provider matches cannot veto body recovery.
                qs.trace?.pass('bodyFallbackAfterExplosion'); // счётчик пассов
                return { candidates: [], fallbackBundle: chain.bodyBundle };
            }
        }

        // Агрессивного body-fallback при «только body-мэтчах» НЕТ: body-мэтчи —
        // полноценные кандидаты (термины запроса найдены в тексте секции).
        // Top-1 body-мэтч используется как primary context; если у него нет
        // перевода — deep-резолв перейдёт к следующему кандидату. Body search
        // fallback — только при candidates.length === 0 (выше).
        if (!forceLibraryMode && candidates.length > 0) {
            const hasHeadingCandidates = candidates.some(c => c.matchKind === 'heading' || c.matchKind === 'callout');
            if (!hasHeadingCandidates) {
                DebugLogger.lib.info('gather: only body-matches, using top-1 as primary (no body fallback)', {
                    candidatesCount: candidates.length,
                    topScore: candidates[0]?.score,
                    topHeading: candidates[0]?.heading?.slice(0, 50),
                });
            }
        }

        // Provider claims without source evidence may trigger recovery, never become output.
        const beforeEvidenceGate = candidates.length;
        const shelfRequirements = searchRequirements(concepts, qs);
        candidates = candidates.filter(c => !['unverified', 'related', 'abbreviation'].includes(c.queryEvidence ?? '')
            || isShelfAlternative(c.retrievalQuality, shelfRequirements)
            || (c.originalBodyEvidence?.status === 'confirmed' && c.originalBodyEvidence.current?.() === true));
        if (beforeEvidenceGate !== candidates.length) {
            DebugLogger.lib?.info?.('final candidate evidence gate', {
                before: beforeEvidenceGate, kept: candidates.length,
                reason: 'unverified-source',
            });
        }
        qs.shelfCandidates = dedupCandidatesByShelfKey([...(qs.shelfCandidates ?? []), ...candidates].filter(sourceExists)).slice(0, 96);
        return { candidates, fallbackBundle: null };
    }

}

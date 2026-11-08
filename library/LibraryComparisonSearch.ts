import { awaitSearch } from './SearchExecution';
import { mergeSearchIncomplete } from './SearchIncomplete';
// ============================================================================
//  LibraryComparisonSearch.ts — [ВОЛНА 18-d / COMPARISON-ROUNDS] Обособленный
//  пайплайн сравнения: «разница между X и Y» → ДВА почти параллельных раунда
//  поиска (один на участника) + консолидация двух глав в один ответ.
//
//  ПРОБЛЕМА (production-лог v1.9.4): детект comparison срабатывает, участники
//  промоутнуты, НО поиск идёт ОДНИМ смешанным раундом — Phase-1 OR-поиск по
//  объединению термов обоих участников, а конвейер кандидатов после поиска
//  (coverage/soft-penalties + body-проверка с AND-семантикой по mains) меряет
//  главу второго участника термами первого: глава «Лейкопения» без слова
//  «лимфоцитоз» штрафуется/фильтруется → в deep-скор выживает один источник,
//  консолидации B не из чего брать runner-up → single-source ответ.
//
//  РЕШЕНИЕ (правило владельца 2026-09-26): сравнение — ОСОБОЕ СОСТОЯНИЕ
//  (qs.queryRelation.kind === 'comparison', волна 18-c) + ОБОСОБЛЕННЫЙ
//  ПАЙПЛАЙН (этот модуль): ДВА почти параллельных раунда, каждый со СВОИМ
//  скоупом концептов и скор-токенов (без перекрёстных штрафов), затем
//  консолидация двух победителей в ответ сравнения.
//
//  ИЗОЛЯЦИЯ («чтобы не сломать остальные»):
//   - ветка в gatherInner — один guard-блок ДО executeMultiPassSearch; всё,
//     что не comparison / флаг OFF / rescue-раунд / активный курсор /
//     сбой пайплайна — прежний одиночный раунд + консолидация B волны 18
//     (полный канал отката; прочие запросы не задеты вовсе);
//   - раунды вызывают ТЕ ЖЕ компоненты (cascade/collector/shelfAssembly/
//     deep) в ТОМ ЖЕ порядке, что gatherInner S2→S6 — внутренних правок ноль;
//   - kill-switch: searchEngine.relationComparisonRounds (дефолт ON,
//     requires relationMode), тумблер в Settings → Роллаут-флаги.
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   in : ctx S0 — снято gatherInner ПОСЛЕ resolveGatherInput + доменов +
//        якорных сигналов (api/note/tokens/concepts[после промоушена
//        участников и дропа маркеров — волна 18-c]/scoreTokens/noteTags/
//        noteAliases/noteSearchTerms/wBook/maxHits/resolvePdf) + opts + qs;
//   out: LibraryBundle — слитый ответ (глава A + глава B с инструкцией
//        сравнения), курсор первичного раунда; null — guard не прошёл
//        (вызывающий продолжает одиночным раундом статус-кво);
//   рёбра: фасад gatherInner → gatherComparisonRounds; раунды ↓
//        cascade.executeMultiPassSearch / collector.collectCandidates /
//        collector.filterAndFallbackCandidates / shelfAssembly.* /
//        deep.gatherDeep; трейс — счётчики волны 18 (реюз, без новых полей).
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import type { Concept } from '../concepts/ConceptBuilder';
import type {
    LibraryBundle, LibraryHit, LibraryGatherOptions, LibraryPluginLike, AltSource,
} from './LibraryRetrieverTypes';
import type { QueryState } from './LibraryQueryState';
import type { QueryRelation } from '../concepts/QueryRelationDetector';
import type { LibraryRetriever } from './LibraryRetriever';

/**
 * Контекст S0, снятый gatherInner к моменту ветвления: всё, что уже вычислено
 * разбором запроса, — раунды переиспользуют его БЕЗ повторного
 * resolveGatherInput (концепты уже прошли comparison-промоушен/дроп маркеров).
 */
export interface ComparisonRoundCtx {
    api: LibraryPluginLike;
    note: TFile | null;
    tokens: string[];
    /** Концепты ПОСЛЕ applyComparisonPromotion + дропа маркерных (Intake). */
    concepts: Concept[];
    scoreTokens: string[];
    noteTags: string[];
    noteAliases: string[];
    noteSearchTerms: string[];
    wBook: number;
    maxHits: number;
    resolvePdf: boolean;
}

/** Спецификация раунда: участник + скоуп концептов раунда. */
interface RoundSpec {
    label: 'A' | 'B';
    /** Концепт-участник этого раунда (main, промоутнут волной 18-c). */
    concept: Concept;
    /** Концепт ДРУГОГО участника — его термы исключаются из скор-токенов. */
    other: Concept;
    /** Концепты раунда: участник + shared-не-участники (species/generic/…). */
    concepts: Concept[];
}

export class LibraryComparisonSearch {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Главный вход обособленного пайплайна. Guard-цепочка возвращает null →
     * вызывающий (gatherInner) продолжает одиночным раундом статус-кво
     * v1.9.4 (включая консолидацию B волны 18 как канал отката).
     */
    public async gatherComparisonRounds(
        input: TFile | string,
        opts: LibraryGatherOptions,
        qs: QueryState,
        ctx: ComparisonRoundCtx,
    ): Promise<LibraryBundle | null> {
        qs.execution?.check();
        const rel = qs.queryRelation ?? null;
        if (!rel || rel.kind !== 'comparison') return null;        // не сравнение
        if (qs.se.relationComparisonRounds !== true) return null;  // kill-switch
        if (opts.rescueRound === true) return null;                // rescue — одиночный
        if (opts.cursor) return null;                               // курсор не трогаем
        if (!rel.aSource || !rel.bSource) return null;

        const aConcept = ctx.concepts.find(c => c.source === rel.aSource) ?? null;
        const bConcept = ctx.concepts.find(c => c.source === rel.bSource) ?? null;
        if (!aConcept || !bConcept) {
            DebugLogger.lib?.info?.('[Relation] cmp: rounds skipped (participants unavailable)', {
                aSource: rel.aSource ?? null,
                bSource: rel.bSource ?? null,
                conceptsCount: ctx.concepts.length,
            });
            return null;
        }

        const t0 = Date.now();
        DebugLogger.lib?.info?.('[Relation] cmp: rounds STARTING', {
            aSource: rel.aSource,
            bSource: rel.bSource,
            sharedConcepts: ctx.concepts.length - 2,
            deepMode: opts.deepMode === true,
        });

        // Shared-концепты (species/generic/… — НЕ участники): фильтры-контекст
        // ОБЕИХ раундов; участники (ровно 2 — кардинальность детектора) — по одному.
        const shared = ctx.concepts.filter(c => c !== aConcept && c !== bConcept);

        // Per-round QueryState: shallow-клон с обнулёнными per-round полями —
        // раунды НЕ глушат расширенный пасс друг друга (extendedPassTried) и
        // не перехватывают отложенный контекст (deferredCtx) соседа. Общие
        // (se-снапшот/trace/домены/юниты/wordSequence) — read-only: трейс
        // честно аккумулирует счётчики двух раундов (pass +n, funnel —
        // последняя запись).
        const qsA: QueryState = { ...qs, extendedPassTried: false, deferredCtx: null,
            parentBodyContinuation: undefined, deferredPassScheduled: false, parentBodyFullPass: true };
        const qsB: QueryState = { ...qs, extendedPassTried: false, deferredCtx: null,
            parentBodyContinuation: undefined, deferredPassScheduled: false, parentBodyFullPass: true };

        // «Почти параллельные» раунды: Promise.all — I/O поиска/чтений
        // интерливится; Map-кешы контентно-ключевые, однопоточный цикл
        // событий → гонок нет (прецедент: перекрывающиеся gather() R-4/R-5).
        const [bundleA, bundleB] = await awaitSearch(qs.execution, () => Promise.all([
            this.runRound(input, opts, qsA, ctx, {
                label: 'A', concept: aConcept, other: bConcept,
                concepts: [aConcept, ...shared],
            }),
            this.runRound(input, opts, qsB, ctx, {
                label: 'B', concept: bConcept, other: aConcept,
                concepts: [bConcept, ...shared],
            }),
        ]));

        // Round states are isolated; surface incomplete provider/body coverage
        // from either participant on the original request as well.
        const incomplete = [qsA.searchIncomplete, qsB.searchIncomplete].filter(
            (value): value is NonNullable<QueryState['searchIncomplete']> => !!value,
        );
        for (const detail of incomplete) {
            qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, detail);
        }

        const merged = this.mergeRoundBundles(rel, qs, bundleA, bundleB);
        // Сравнение уже сделало ДВА раунда — отложенный третий (HOTFIX-11)
        // не нужен: сбрасываем решение, возможно записанное раундами в ОБЩИЙ qs.
        qs.deferredCtx = null;
        qs.parentBodyContinuation = undefined;

        // [S2-D / KM-18] merged === null («оба раунда пусты») → провал в
        // одиночный путь gatherInner: каскад по полному запросу + при пустоте
        // — zero-results-цепочка (паритет последнего шанса с одиночным
        // запросом). Логи ниже — только при непустом слиянии.
        if (merged) {
            DebugLogger.lib?.info?.('[Relation] cmp: rounds complete', {
                aHits: bundleA.hits.length,
                bHits: bundleB.hits.length,
                mergedHits: merged.hits.length,
                durationMs: Date.now() - t0,
            });
        } else {
            DebugLogger.lib?.info?.('[Relation] cmp: rounds complete (both empty — single-query chain)', {
                aHits: bundleA.hits.length,
                bHits: bundleB.hits.length,
                durationMs: Date.now() - t0,
            });
        }
        return merged;
    }

    // ── Раунд: S2→S6 gatherInner со скоупом ОДНОГО участника ──────────────

    private async runRound(
        input: TFile | string,
        opts: LibraryGatherOptions,
        qs: QueryState,
        ctx: ComparisonRoundCtx,
        round: RoundSpec,
    ): Promise<LibraryBundle> {
        qs.execution?.check();
        const bundle: LibraryBundle = { note: ctx.note, hits: [], source: 'none', alternatives: [] };
        // Скоуп скор-токенов: термы/алиасы/синонимы ДРУГОГО участника
        // исключены — глава этого участника не штрафуется за отсутствие
        // соседа (ядро фикса смешанного раунда).
        const scoreTokens = this.scopeRoundTokens(ctx.scoreTokens, round.other);
        this.host.prepareSearchPlan(round.concepts, qs);

        // [S2] Multi-pass поиск с концептами ТОЛЬКО этого участника:
        // Phase-1 OR идёт по термам участника (+ shared-фильтры).
        const { results, shouldReturn, searchFailed, searchTimedOut, searchPartialFailure } = await awaitSearch(qs.execution, () => this.host.cascade.executeMultiPassSearch(
            ctx.api, ctx.note, ctx.tokens, ctx.noteAliases, ctx.noteSearchTerms,
            opts, round.concepts, input, qs,
        ));
        if (searchTimedOut) qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'provider-timeout', total: 1, remaining: 1 });
        else if (searchFailed || searchPartialFailure) qs.searchIncomplete = mergeSearchIncomplete(qs.searchIncomplete, { reason: 'provider-error', total: 1, remaining: 1 });
        if (shouldReturn) return bundle;

        // Each participant owns its QueryState, so a missing heading result can
        // use the same fallback chain as an ordinary search without consuming
        // the other participant's extended-pass state.
        let candidates;
        if (!Array.isArray(results) || results.length === 0) {
            DebugLogger.lib?.info?.('[Relation] cmp: round entering fallback chain', {
                round: round.label,
                source: round.concept.source,
            });
            if (searchTimedOut && searchFailed) {
                if (opts.forceLibraryMode) return bundle;
                return await awaitSearch(qs.execution, () => this.host.extendedPass.runBodyFallback(
                    round.concepts, opts, bundle, scoreTokens, 'library-provider-timeout', qs,
                )) ?? bundle;
            }
            const chain = await awaitSearch(qs.execution, () => this.host.extendedPass.runQueryFallbackChain(
                round.concepts, opts, bundle, scoreTokens,
                searchFailed ? 'cascade-search-failed' : 'comparison-round-zero-results', qs,
            ));
            if (chain.extendedCandidates.length) {
                candidates = chain.extendedCandidates;
                bundle.searchPath = 'chapter-explosion';
            } else if (chain.bodyBundle) {
                return chain.bodyBundle;
            } else {
                return bundle;
            }
        } else {
            // [S1→S4] Coverage and scoring use this round's concepts only.
            candidates = await awaitSearch(qs.execution, () => this.host.collector.collectCandidates(
                results, scoreTokens, ctx.noteTags, round.concepts, ctx.wBook,
                opts.forceLibraryMode === true, qs,
            ));
        }
        const { candidates: filtered, fallbackBundle } =
            await awaitSearch(qs.execution, () => this.host.collector.filterAndFallbackCandidates(
                candidates, round.concepts, opts, bundle, scoreTokens, qs,
            ));
        if (fallbackBundle) {
            DebugLogger.lib?.info?.('[Relation] cmp: round used body fallback', {
                round: round.label,
                hits: fallbackBundle.hits.length,
            });
            return fallbackBundle;
        }
        if (filtered.length === 0) {
            DebugLogger.lib?.info?.('[Relation] cmp: round has no candidates after filters', {
                round: round.label,
                source: round.concept.source,
            });
            return bundle;
        }

        // [S5/S6] Deep-контур или полка — как в gatherInner, со скоупом раунда.
        if (opts.deepMode) {
            return await awaitSearch(qs.execution, () => this.host.deep.gatherDeep(
                input, opts, filtered, scoreTokens, ctx.noteTags, bundle, round.concepts, qs,
            ));
        }
        const { selected, unselected } = this.host.shelfAssembly.groupAndSelectByBook(
            filtered, opts, ctx.maxHits, qs,
        );
        await awaitSearch(qs.execution, () => this.host.shelfAssembly.resolvePdfAndAlternatives(
            selected, unselected, ctx.resolvePdf, scoreTokens, bundle, round.concepts, qs,
        ));
        if (bundle.hits.length > 0) {
            bundle.source = 'library';
            if (!bundle.searchPath) bundle.searchPath = 'library';
        }
        return bundle;
    }

    // ── Консолидация двух раундов ─────────────────────────────────────────

    /**
     * Слияние бандлов раундов в ответ сравнения.
     *
     * Деградации (зеркало safeguards-матрицы 40-b):
     *   - оба пусты → NULL [S2-D / KM-18]: вызывающий проваливается в
     *     стандартный путь gatherInner — та же zero-results-цепочка
     *     (extended → domain → body), что у одиночного запроса (паритет
     *     последнего шанса, инвариант 11 Спринта 2);
     *   - один пуст → бандл найденного как есть + additionalNotFound
     *     (прецедент Spec A2: Notice в ChatView);
     *   - AB-дедуп: top-хиты совпали по (filePath, heading) → один ответ
     *     + хиты B в alternatives [S2-D / KL-36].
     *
     * Успех: hits = [hitA, hitB] — A первичный
     * (первый упомянутый в запросе — детерминизм; курсор/полка раунда A,
     * прецедент «курсор остаётся на победителе» волны 18), B — вторым хитом
     * без добавления инструкций в текст источника. Лишние хиты раундов (top-1 на книгу при maxHits > 1) →
     * alternatives: контекст сравнения = ровно ДВЕ главы.
     */
    private mergeRoundBundles(
        rel: QueryRelation,
        qs: QueryState,
        bundleA: LibraryBundle,
        bundleB: LibraryBundle,
    ): LibraryBundle | null {
        qs.execution?.check();
        const hitA = bundleA.hits[0] ?? null;
        const hitB = bundleB.hits[0] ?? null;

        if (!hitA && !hitB) {
            // [S2-D / KM-18 — fix] «Пусто-пусто» → null: раньше возвращался
            // непустой объект { source: 'none', hits: [] } → gatherInner
            // выходил ДО zero-results-цепочки (extended → domain → body),
            // которую одиночный запрос выполняет — README-заявление «то же
            // пространство поиска» нарушалось. При null вызывающий
            // проваливается в стандартный путь: каскад по ПОЛНОМУ запросу →
            // при пустоте — та же fallback-цепочка, что у одиночного запроса
            // (последний шанс = правила одиночного запроса — по замыслу).
            // Отвергнутая альтернатива: запускать runQueryFallbackChain внутри
            // сравнения по объединённым концептам — дублирование цепочки,
            // риск дрейфа логики.
            DebugLogger.lib?.info?.('[Relation] cmp: rounds empty (both) — falling through to single-query fallback chain', {
                aSource: rel.aSource,
                bSource: rel.bSource,
            });
            qs.trace?.funnel({ cmpBothEmpty: 1 });
            return null;
        }

        if (!hitA || !hitB) {
            const solo = hitA ? bundleA : bundleB;
            const source = hitA ? rel.aSource! : rel.bSource!;
            (solo as any).comparisonParticipants = [rel.aSource, rel.bSource];
            for (const hit of solo.hits) (hit as any).comparisonParticipants = [source];
            solo.additionalNotFound = true;
            DebugLogger.lib?.info?.('[Relation] cmp: rounds single-source (other participant not found)', {
                foundHeading: (hitA ?? hitB)!.heading.slice(0, 60),
                missingSource: hitA ? rel.bSource : rel.aSource,
            });
            qs.trace?.funnel({ cmpSecondSkipped: 1 });
            return solo;
        }

        if (hitA.filePath === hitB.filePath && hitA.heading === hitB.heading) {
            DebugLogger.lib?.info?.('[Relation] cmp: rounds dedup (both rounds found same chapter)', {
                heading: hitA.heading.slice(0, 60),
            });
            qs.trace?.funnel({ cmpBothInWinner: 1 });
            // [S2-D / KL-36 — fix] Хиты раунда B не теряются: верхний хит
            // совпал с A (дедуп), остальные хиты B (top-1 на книгу при
            // maxHits > 1) уходят в alternatives — видимы, не в контексте
            // (раньше bundleB отбрасывался целиком).
            const bAlternatives = this.hitsToAlternatives(bundleB, hitB);
            if (bAlternatives.length > 0) {
                bundleA.alternatives = this.mergeAlternatives(
                    bundleA.alternatives, bAlternatives,
                );
            }
            (bundleA as any).comparisonParticipants = [rel.aSource, rel.bSource];
            (hitA as any).comparisonParticipants = [rel.aSource, rel.bSource];
            for (const hit of bundleA.hits.slice(1)) (hit as any).comparisonParticipants = [rel.aSource];
            return bundleA;
        }

        const firstHit: LibraryHit = { ...hitA, comparisonParticipants: [rel.aSource!] } as LibraryHit;
        const secondHit: LibraryHit = { ...hitB, comparisonParticipants: [rel.bSource!] } as LibraryHit;

        const merged: LibraryBundle = {
            ...bundleA,
            hits: [firstHit, secondHit],
            comparisonParticipants: [rel.aSource, rel.bSource],
            alternatives: this.mergeAlternatives(
                this.hitsToAlternatives(bundleA, hitA),
                this.hitsToAlternatives(bundleB, hitB),
                bundleA.alternatives,
                bundleB.alternatives,
            ),
        } as LibraryBundle;
        if (merged.hits.length > 0) {
            merged.source = 'library';
            if (!merged.searchPath) merged.searchPath = 'library';
        }

        DebugLogger.lib?.info?.('[Relation] cmp: rounds merged (both chapters in context)', {
            aHeading: hitA.heading.slice(0, 50),
            bHeading: hitB.heading.slice(0, 50),
            aChars: hitA.text.length,
            bChars: secondHit.text.length,
            aSource: rel.aSource,
            bSource: rel.bSource,
        });
        qs.trace?.funnel({ cmpConsolidated: 1 });
        return merged;
    }

    /**
     * Скоуп скор-токенов раунда: исключить термы/алиасы/синонимы ДРУГОГО
     * участника (lowercase-множество) — их отсутствие в главах этого
     * участника больше не штрафуется. Защита от пустоты: если скоуп
     * выкинул всё (дегенеративные shared-токены) — исходные токены.
     */
    private scopeRoundTokens(scoreTokens: string[], other: Concept): string[] {
        const otherTerms = new Set<string>();
        const push = (t: unknown): void => {
            const tl = String(t ?? '').toLowerCase();
            if (tl) otherTerms.add(tl);
        };
        push(other.source);
        for (const t of other.terms ?? []) push(t);
        for (const s of other.synonyms ?? []) push(s);
        const scoped = scoreTokens.filter(t => !otherTerms.has(String(t).toLowerCase()));
        return scoped.length > 0 ? scoped : scoreTokens.slice();
    }

    /** Лишние хиты раунда (кроме top-1) → alternatives (видимы, не в контексте). */
    private hitsToAlternatives(bundle: LibraryBundle, top: LibraryHit): AltSource[] {
        return bundle.hits
            .filter(h => h !== top)
            .map(h => ({
                book: h.noteName,
                cite: h.rawCite ?? h.heading,
                why: `сравнение: ${h.heading}`,
            }));
    }

    /** Дедуп альтернатив по (book, cite), порядок входа сохранён. */
    private mergeAlternatives(...groups: Array<AltSource[] | undefined>): AltSource[] {
        const out: AltSource[] = [];
        const seen = new Set<string>();
        for (const group of groups) {
            for (const alt of group ?? []) {
                const key = `${alt.book}::${alt.cite}`;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push(alt);
            }
        }
        return out;
    }
}

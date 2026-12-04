import { awaitSearch, awaitSearchWithTimeout, SearchProviderTimeoutError } from './SearchExecution';
import { buildSearchPlanFromProvider, planMatchesConcepts, isSearchableConceptTerm } from './LibrarySearchPlanner';
// ============================================================================
//  LibraryCascadeSearch.ts — каскадный поиск по Library Search API
//  (searchLibrary / searchByTerms) — стадия S1 конвейера gather.
//
//  Методы:
//    executeLibrarySearch   — один пасс: термы main-концептов (+discriminative
//                             +forceSearchTerms) → внешний плагин; bailout
//                             при полном отсутствии поисковых терминов.
//    executeMultiPassSearch — PASS 1 (точный) + условный PASS 2 (anatomy-
//                             расширение при <10 результатов); дедуп мерджа.
//    deduplicateResults     — дедуп по (filePath, heading).
//
//  Возвращает сырые результаты внешнего плагина (filePath/heading/matches),
//  без скоринга — очкование делает LibraryCandidateCollector.
//
//  Потребители: фасад LibraryRetriever.gatherInner и расширенный пасс
//  (LibraryExtendedPass, раунд родителей) — оба через executeMultiPassSearch;
//  executeLibrarySearch вызывается только внутри этого модуля.
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { TraceCollector } from './SearchTrace';
import { isMainConcept } from '../concepts/ConceptBuilder';
import type { Concept } from '../concepts/ConceptBuilder';
import type { LibraryGatherOptions, LibraryPluginLike } from './LibraryRetrieverTypes';
import { ANATOMY_INDICATORS } from './LibraryAliasDictionary';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryCascadeSearch {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Один пасс поиска по Library Search API.
     *
     * Обычный запрос: aliases одного driver для плоского OR API; полный
     * набор концептов сохраняется для последующей проверки. Родительский
     * раунд явно использует parent-union, затем подтверждает исходное тело.
     * forceSearchTerms — явное расширение; термы anchor-note не добавляются
     * автоматически к концептному запросу.
     * Возвращает сырые результаты + searchPath (для трейса/лога) + флаг
     * shouldReturn (полное отсутствие поискового пути — caller завершает
     * поиск пустым бандлом).
     */
    public async executeLibrarySearch(
        api: LibraryPluginLike,
        note: TFile | null,
        tokens: string[],
        noteAliases: string[],
        noteSearchTerms: string[],
        opts: LibraryGatherOptions,
        concepts: Concept[],
        plan?: import('./LibrarySearchPlanner').SearchPlan | null,
        retrievalMode: 'driver' | 'parent-union' = 'driver',
    ): Promise<{ results: any[]; searchPath: string; shouldReturn: boolean; searchFailed?: boolean; searchTimedOut?: boolean }> {
        opts.execution?.check();
        // Every caller (including parent and localisation rounds) owns a concept scope.
        if (!plan || !planMatchesConcepts(plan, concepts)) {
            plan = buildSearchPlanFromProvider(concepts, () => this.host.plugin?.bodySearchCache?.getDfCorpus?.());
        }
        let results: any[] = [];
        let searchPath = '';

        // Главные концепты — по флагу isMain (единый предикат isMainConcept
        // из ConceptBuilder, источник истины «какой класс главный»).
        // Концепты без флага isMain (undefined → falsy) считаются additional.
        const class1Concepts = concepts.filter(isMainConcept);
        const class1Terms = [...new Set(
            class1Concepts.flatMap(c => c.terms).filter(t => t.length >= 3)
        )];

        // additional-концепты — термы без length-фильтра (3-символьные
        // ПЦР/МРТ/КТ важны для матчинга); фильтр по длине применяется
        // точечно ниже.
        const additionalConcepts = concepts.filter(c => !isMainConcept(c));
        const additionalTerms = [...new Set(
            additionalConcepts.flatMap(c => c.terms)
        )];

        // otherTokens (tokens минус class1Terms, без алиасов) — нужен только
        // для проверки «поисковый путь отсутствует» ниже; не путать с
        // additionalTerms (те включают EN-алиасы и синонимы).
        const otherTokens = tokens.filter(t => !class1Terms.includes(t));

        // forceSearchTerms добавляются к поисковым термам напрямую, минуя
        // классификацию (режим «тема: X»: полный текст темы + отдельные токены).
        const forceTerms = opts.forceSearchTerms ?? [];
        const timeoutMs = Number.isFinite(opts.providerTimeoutMs) && (opts.providerTimeoutMs ?? 0) > 0
            ? opts.providerTimeoutMs! : 30_000;

        try {
            DebugLogger.lib?.debug?.('[V6] executeLibrarySearch STARTING', {
                concepts: concepts.map(c => ({ source: c.source, class: c.class, weight: c.weight, isMain: c.isMain, terms: c.terms.slice(0, 5) })),
                tokens: tokens.slice(0, 20),
            });

            // Class-1 — смысловой якорь, прочие классы — фильтры/контекст:
            // при общем OR-матчинге слабый терм («дозировка») вытесняет
            // сильный («dexamethasone»).
            const maxHits = opts.maxHits ?? this.host.DEFAULT_MAX_HITS;

            DebugLogger.lib?.info?.('search: concept breakdown', {
                class1Concepts: class1Concepts.map(c => ({ source: c.source, class: c.class, terms: c.terms.slice(0, 5) })),
                class1Terms: class1Terms.slice(0, 15),
                additionalConcepts: additionalConcepts.map(c => ({ source: c.source, class: c.class, terms: c.terms.slice(0, 5) })),
                additionalTerms: additionalTerms.slice(0, 15),
                otherTokens: otherTokens.slice(0, 15),
                allTokens: tokens.slice(0, 20),
                maxHits,
            });

            // Parent alternatives are routes to original-body verification. Normal
            // retrieval uses one seed regardless of species/anatomy/subsubject class.
            const retrievalTerms = retrievalMode === 'parent-union'
                ? concepts.flatMap(c => c.terms.filter(t => isSearchableConceptTerm(c, t)))
                : plan?.phase1SearchTerms ?? [];
            const phase1SearchTerms = [...new Set([...retrievalTerms, ...forceTerms]
                .map(t => t.trim().toLowerCase()).filter(Boolean))];
            const sent = new Set(phase1SearchTerms);
            opts.execution?.diagnostics?.record('provider.request', {
                retrievalMode, terms: phase1SearchTerms, required: plan?.R_hard.map(p => p.concept.source),
            });
            DebugLogger.lib?.info?.('Phase 1: provider retrieval seed', {
                retrievalMode, driver: plan?.driver?.concept.source ?? null,
                requiredConcepts: plan?.R_hard.map(p => p.concept.source) ?? [],
                seedTerms: phase1SearchTerms,
                additionalTermsExcluded: [...new Set(additionalTerms.map(t => t.toLowerCase()))]
                    .filter(t => !sent.has(t)).length,
                forceTermsCount: forceTerms.length,
                noteTermsExcluded: concepts.length > 0 ? noteSearchTerms.length : 0,
            });
            if (phase1SearchTerms.length > 0) {
                if (note && noteSearchTerms.length > 0 && concepts.length === 0) {
                    const phase1Terms = [...new Set([...noteSearchTerms, ...phase1SearchTerms])];
                    searchPath = `Phase1 searchLibrary(note, [${phase1Terms.join(', ')}])`;
                    results = await awaitSearchWithTimeout(opts.execution, () => api.searchLibrary(note, phase1Terms), timeoutMs);
                } else if (typeof api.searchByTerms === 'function') {
                    searchPath = `Phase1 searchByTerms([${phase1SearchTerms.join(', ')}])`;
                    results = await awaitSearchWithTimeout(opts.execution, () => api.searchByTerms(phase1SearchTerms), timeoutMs);
                } else {
                    searchPath = `Phase1 searchLibrary(null, [], [${phase1SearchTerms.join(', ')}])`;
                    results = await awaitSearchWithTimeout(opts.execution, () => api.searchLibrary(null, [], phase1SearchTerms), timeoutMs);
                }
            if (!Array.isArray(results) || results.some(r => !r || typeof r !== 'object'
                || (r.matches != null && !Array.isArray(r.matches)))) {
                throw new TypeError('Library search provider returned an invalid result');
            }
            opts.execution?.diagnostics?.record('provider.result', {
                retrievalMode, path: searchPath, files: results.length,
                top: results.slice(0, 6).map(r => ({ file: r.filePath, headings: r.matches?.length })),
            }, { files: results.length });
            DebugLogger.lib?.debug?.('[V6] Phase 1 search complete', {
                searchPath,
                class1Terms: class1Terms.slice(0, 10),
                resultsCount: Array.isArray(results) ? results.length : 0,
                resultsDetail: Array.isArray(results)
                    ? results.slice(0, 8).map((r: any) => ({
                        filePath: String(r?.filePath ?? '').slice(0, 40),
                        noteName: String(r?.noteName ?? '').slice(0, 30),
                        heading: String(r?.heading ?? '').slice(0, 50),
                        label: String(r?.label ?? '').slice(0, 50),
                        matchesCount: r?.matches?.length ?? 0,
                        matches: (r?.matches ?? []).slice(0, 3).map((m: any) => ({
                            kind: m?.kind ?? '?',
                            label: String(m?.label ?? '').slice(0, 50),
                        })),
                    }))
                    : [],
            });
            }

            // Ранжирование/добавление результатов по additional-термам здесь
            // нет: сигнал «additional в теле» учитывает L1 body-верификация
            // (LibraryCandidateCollector), якорная заметка — мягкие бусты
            // A2/A3 (LibraryScoring.computeAnchorBoost), не замена поиска.

            // ----- Поисковый путь отсутствует -----
            // forceTerms подавляют bailout: «тема: X» ищется всегда.
            if ((!Array.isArray(results) || results.length === 0)
                && phase1SearchTerms.length === 0
                && otherTokens.length === 0
                && !opts.anchorFile) {
                DebugLogger.lib.warn('no search path available', {
                    tokensCount: tokens.length, conceptsCount: concepts.length,
                });
                return { results: [], searchPath, shouldReturn: true };
            }
        } catch (e) {
            opts.execution?.check();
            // [KM-10 / P0-d / Спринт 1 §3.1] Сбой ИНФРАСТРУКТУРЫ (плагин-
            // провайдер недоступен / формат результата неожидан / таймаут) —
            // НЕ терминал: shouldReturn=false + searchFailed=true. Раньше
            // любая ошибка возвращала пустой бандл ДО запуска фолбэк-цепочки
            // (topics → explosion → domain → body) — инверсия приоритетов:
            // сбой поиска заголовков отменял поиск по телу книг, хотя
            // концепты уже построены и кеш тела доступен. Потребитель
            // searchFailed — единственный: gatherInner (Retriever).
            DebugLogger.lib.warn('search failed (фолбэк-цепочка продолжается — KM-10)', { searchPath, error: e });
            opts.execution?.diagnostics?.record('provider.failure', {
                retrievalMode, path: searchPath, error: e instanceof Error ? e.message : String(e),
            });
            return { results: [], searchPath, shouldReturn: false, searchFailed: true,
                searchTimedOut: e instanceof SearchProviderTimeoutError };
        }

        const finalHeadings = Array.isArray(results)
            ? results.slice(0, 10).map((r: any) => ({
                heading: String(r?.heading ?? r?.label ?? '').slice(0, 50),
                book: String(r?.noteName ?? r?.filePath ?? '').slice(0, 40),
                matchKind: r?.matches?.[0]?.kind ?? 'unknown',
            }))
            : [];
        DebugLogger.lib.info('search: ALL DONE', {
            searchPath,
            resultsCount: Array.isArray(results) ? results.length : 0,
            resultsHeadings: finalHeadings,
        });
        // Сводный INFO-лог главных решений: main/additional-концепты,
        // число результатов PASS 1, eligibility тематического буста.
        DebugLogger.lib.info('[PR-24] search summary', {
            mainConcepts: concepts.filter(isMainConcept).map(c => c.source),
            additionalConcepts: concepts.filter(c => !isMainConcept(c)).map(c => c.source),
            phase1Results: Array.isArray(results) ? results.length : 0,
            // phase2Rerank — историческое имя поля: сам re-rank здесь не
            // выполняется, флаг отражает лишь «additionalTerms есть и
            // результаты >0».
            phase2Rerank: additionalTerms.length > 0 && Array.isArray(results) && results.length > 0,
            thematicBoostEligible: concepts.some(isMainConcept),
        });
        return { results, searchPath, shouldReturn: false };
    }


    /**
     * Каскад пассов с условными переходами (порог — число результатов):
     *   PASS 1 — точный поиск (main + discriminative + force-термы);
     *   PASS 2 — anatomy-расширение: добавляет anatomy-термы к
     *            forceSearchTerms и объединяет результаты с дедупом —
     *            только если PASS 1 дал <10 результатов и в запросе есть
     *            anatomy-сигнал; после мерджа ≥5 результатов — стоп.
     * Расширение по parents здесь отсутствует — им занимается расширенный
     * пасс (LibraryExtendedPass).
     */
    public async executeMultiPassSearch(
        api: LibraryPluginLike,
        note: TFile | null,
        tokens: string[],
        noteAliases: string[],
        noteSearchTerms: string[],
        opts: LibraryGatherOptions,
        concepts: Concept[],
        input: TFile | string,
        qs: QueryState, // состояние запроса
        trace?: TraceCollector | null, // трейс параметром (раунд родителей)
    ): Promise<{ results: any[]; searchPath: string; shouldReturn: boolean; searchFailed?: boolean; searchTimedOut?: boolean; searchPartialFailure?: boolean }> {
        qs.execution?.check();
        // Трейс: переданный параметром (раунд родителей: null в фоне,
        // qs.trace в синхронном пути) либо qs.trace основного конвейера.
        const tr = trace !== undefined ? trace : qs.trace;
        // PASS 1: точный поиск
        const pass1 = await awaitSearch(qs.execution, () => this.executeLibrarySearch(api, note, tokens, noteAliases, noteSearchTerms, opts, concepts, qs?.plan ?? null, qs?.parentRoundConcepts?.length ? 'parent-union' : 'driver'));
        tr?.pass('pass1'); // счётчик срабатываний пассов
        if (pass1.shouldReturn) return pass1;
        // [KM-10 / P0-d] Сбой плагина на PASS 1 — НЕ ретраим PASS 2 тем же
        // больным api (гарантированный повторный бросок): сразу наружу с
        // searchFailed — потребитель (gatherInner) уводит запрос в
        // фолбэк-цепочку (инвариант 6: ошибка плагина → body-фолбэк).
        if (pass1.searchFailed === true) {
            return { results: pass1.results || [], searchPath: pass1.searchPath, shouldReturn: false,
                searchFailed: true, searchTimedOut: pass1.searchTimedOut };
        }

        const pass1Results = pass1.results || [];
        tr?.funnel({ pass1Results: pass1Results.length }); // воронка: результаты PASS 1
        const forceTerms = opts.forceSearchTerms ?? [];

        // Проверяем: нужен ли PASS 2?
        const anatomyConcepts = concepts.filter(c => c.class === 'anatomy');
        const queryStr = typeof input === 'string' ? input : (input?.basename ?? '');
        const queryTokens = queryStr.toLowerCase().split(/[\s,;.!?()«»"'-]+/).filter(t => t.length >= 3);
        const hasAnatomy = anatomyConcepts.length > 0
            || forceTerms.some(t => ANATOMY_INDICATORS.has(t.toLowerCase()))
            || queryTokens.some(t => ANATOMY_INDICATORS.has(t.toLowerCase()));

        // Provider rows have not yet passed evidence or source validation;
        // their count cannot establish that anatomical broadening is redundant.
        // Avoid a second call only when it would send exactly the same terms.
        let merged = pass1Results;
        let searchPathExtra = '';
        let anatomyTerms: string[] = [];
        if (hasAnatomy) {
            anatomyTerms = [
                ...anatomyConcepts.flatMap(c => c.terms),
                ...forceTerms.filter(t => ANATOMY_INDICATORS.has(t.toLowerCase())),
                ...queryTokens.filter(t => ANATOMY_INDICATORS.has(t.toLowerCase())),
            ];
            const plan = qs.plan && planMatchesConcepts(qs.plan, concepts) ? qs.plan
                : buildSearchPlanFromProvider(concepts, () => this.host.plugin?.bodySearchCache?.getDfCorpus?.());
            const initialTerms = qs.parentRoundConcepts?.length
                ? concepts.flatMap(c => c.terms.filter(t => isSearchableConceptTerm(c, t)))
                : plan.phase1SearchTerms;
            const alreadySent = new Set([...initialTerms, ...forceTerms].map(t => t.trim().toLowerCase()).filter(Boolean));
            if (!anatomyTerms.some(t => t.trim() && !alreadySent.has(t.trim().toLowerCase()))) return pass1;
            const pass2Opts: LibraryGatherOptions = {
                ...opts,
                forceSearchTerms: [...new Set([...forceTerms, ...anatomyTerms])],
            };
            const pass2 = await awaitSearch(qs.execution, () => this.executeLibrarySearch(api, note, tokens, noteAliases, noteSearchTerms, pass2Opts, concepts, qs?.plan ?? null, qs?.parentRoundConcepts?.length ? 'parent-union' : 'driver'));
            tr?.pass('pass2'); // счётчик срабатываний пассов
            const pass2Results = pass2.results || [];
            merged = this.deduplicateResults([...merged, ...pass2Results]);
            searchPathExtra = ' + PASS2';

            // Preserve the first pass if only expansion timed out, but make
            // the incomplete provider coverage visible to the caller.
            if (pass2.searchTimedOut) return { results: merged, searchPath: `${pass1.searchPath}${searchPathExtra}`,
                shouldReturn: false, searchTimedOut: true };
            if (pass2.searchFailed) return { results: merged, searchPath: `${pass1.searchPath}${searchPathExtra}`,
                shouldReturn: false, searchPartialFailure: true };
        }

        // PASS 3 (OR-blast по broadenNosologyTerms) удалён: расширение по
        // parents выполняет расширенный пасс (фильтр сочетания 2-of-N по
        // цепочке заголовков + ранжирующая верификация); OR-blast по широким
        // термам («опухоль») давал преимущественно шумовых кандидатов,
        // доживающих в полку со штрафом ×0.3.
        return { results: merged, searchPath: `${pass1.searchPath}${searchPathExtra}`, shouldReturn: false };
    }


    public deduplicateResults(results: any[]): any[] {
        const seen = new Map<string, number>();
        const deduped: any[] = [];
        for (const r of results) {
            // Without a source identity it is unsafe to collapse records.
            if (!r?.filePath) { deduped.push(r); continue; }
            const key = JSON.stringify([r.filePath, r.heading ?? '', r.headingRaw ?? '', r.page ?? null]);
            const index = seen.get(key);
            if (index === undefined) { seen.set(key, deduped.length); deduped.push(r); continue; }
            const previous = deduped[index];
            if (Array.isArray(previous.matches) && Array.isArray(r.matches)) {
                // Provider results are often grouped by file, with distinct
                // chapters only inside matches. Keep all evidence from both passes.
                deduped[index] = { ...previous, matches: [...previous.matches, ...r.matches] };
            } else if (Array.isArray(r.matches) || Array.isArray(previous.matches)) {
                // Unlike two equivalent match-less rows, mixed shapes cannot be
                // merged safely; keep the other provider record as well.
                deduped.push(r);
            }
        }
        return deduped;
    }

    // broadenNosologyTerms удалён: PASS 3 OR-blast заменён расширенным пассом
    // (расширение по parents; см. executeMultiPassSearch).
}

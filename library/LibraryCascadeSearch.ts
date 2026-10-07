import { buildSearchPlanFromProvider, planMatchesConcepts } from './LibrarySearchPlanner';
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
import type { ConceptClass } from './LibraryAliasDictionary';
import type { LibraryGatherOptions, LibraryPluginLike } from './LibraryRetrieverTypes';
import { ANATOMY_INDICATORS } from './LibraryAliasDictionary';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryCascadeSearch {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Один пасс поиска по Library Search API.
     *
     * Состав поисковых терминов:
     *   - термы main-концептов (isMain=true: drug/nosology/entity/laboratory)
     *     — первичный смысловой якорь запроса, обязаны попасть в результаты;
     *   - discriminative-термы (anatomy) — сужают поиск к релевантным главам;
     *   - forceSearchTerms (opts) — фраза «тема: X» целиком, минуя классификацию.
     * additional-термы (subsubject/species/generic/procedure) в поиск НЕ идут:
     * species слишком общие («собак» матчит 100+ глав), subsubject встречается
     * везде; их вклад учитывается позже — в L1 body-верификации коллектора.
     *
     * Если main-термов нет вовсе — fallback на additionalTerms (все классы).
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
    ): Promise<{ results: any[]; searchPath: string; shouldReturn: boolean; searchFailed?: boolean }> {
        // Every caller (including parent and localisation rounds) owns a concept scope.
        if (plan && !planMatchesConcepts(plan, concepts)) {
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

            // ----- Pass 1: термы main-концептов + discriminative + forceTerms -----
            // Discriminative-термы сужают поиск к релевантным главам. Species
            // не включаем — общие термы («кошек», «dogs») матчат названия книг
            // и забивают выдачу нерелевантными главами; subsubject встречается
            // везде; procedure может сузить слишком сильно.
            const discriminativeClasses: ConceptClass[] = ['anatomy'];
            const discriminativeTerms = additionalConcepts
                .filter(c => discriminativeClasses.includes(c.class))
                .flatMap(c => c.terms)
                .filter(t => t.length >= 3);
            const discriminativeTermsUnique = [...new Set(discriminativeTerms)];

            let phase1SearchTerms = [...new Set([...class1Terms, ...discriminativeTermsUnique, ...forceTerms])];
            // [P0-b / §10.3 стадия 2 / R1] rare-first: состав поиска от ПЛАНА —
            // { термы driver } ∪ { термы R_hard } ∪ forceTerms. Species больше
            // НЕ выбрасывается (каскад прежде сознательно исключал виды,
            // CascadeSearch:110–114 — в целевой схеме вид-драйвер сам
            // возглавляет поиск, R1: «main задаёт только точку входа»).
            // Плана нет (пустые концепты/сбой S0.5) — прежний состав.
            if (plan && plan.phase1SearchTerms.length > 0) {
                phase1SearchTerms = [...new Set([...plan.phase1SearchTerms, ...forceTerms])];
                DebugLogger.lib?.info?.('[P0-b] Phase 1: термы от плана S0.5 (rare-first)', {
                    driver: plan.driver ? plan.driver.concept.source : null,
                    hardCount: plan.R_hard.length,
                    softCount: plan.R_soft.length,
                    terms: phase1SearchTerms.slice(0, 15),
                });
            }
            // Нет ни main-, ни discriminative-, ни force-термов → ищем по
            // additionalTerms (все классы) — иначе поиск нечем запускать.
            if (phase1SearchTerms.length === 0 && additionalTerms.length > 0) {
                phase1SearchTerms.push(...additionalTerms.filter(t => t.length >= 3));
                DebugLogger.lib?.info?.('Phase 1: no Class-1 terms, using additionalTerms as fallback', {
                    additionalTerms: phase1SearchTerms.slice(0, 10),
                });
            }
            DebugLogger.lib?.info?.('Phase 1: search terms composition', {
                class1TermsCount: class1Terms.length,
                discriminativeTermsCount: discriminativeTermsUnique.length,
                discriminativeClasses,
                additionalTermsExcluded: additionalTerms.length - discriminativeTermsUnique.length,
                phase1SearchTerms: phase1SearchTerms.slice(0, 20),
                forceTermsCount: forceTerms.length,
            });
            if (phase1SearchTerms.length > 0) {
                if (note && noteSearchTerms.length > 0) {
                    const phase1Terms = [...new Set([...noteSearchTerms, ...phase1SearchTerms])];
                    searchPath = `Phase1 searchLibrary(note, [${phase1Terms.join(', ')}])`;
                    results = await api.searchLibrary(note, phase1Terms);
                } else if (typeof api.searchByTerms === 'function') {
                    searchPath = `Phase1 searchByTerms([${phase1SearchTerms.join(', ')}])`;
                    results = await api.searchByTerms(phase1SearchTerms);
                } else {
                    searchPath = `Phase1 searchLibrary(null, [], [${phase1SearchTerms.join(', ')}])`;
                    results = await api.searchLibrary(null, [], phase1SearchTerms);
                }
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
                && class1Terms.length === 0
                && forceTerms.length === 0
                && otherTokens.length === 0
                && !opts.anchorFile) {
                DebugLogger.lib.warn('no search path available', {
                    tokensCount: tokens.length, conceptsCount: concepts.length,
                });
                return { results: [], searchPath, shouldReturn: true };
            }
        } catch (e) {
            // [KM-10 / P0-d / Спринт 1 §3.1] Сбой ИНФРАСТРУКТУРЫ (плагин-
            // провайдер недоступен / формат результата неожидан / таймаут) —
            // НЕ терминал: shouldReturn=false + searchFailed=true. Раньше
            // любая ошибка возвращала пустой бандл ДО запуска фолбэк-цепочки
            // (topics → explosion → domain → body) — инверсия приоритетов:
            // сбой поиска заголовков отменял поиск по телу книг, хотя
            // концепты уже построены и кеш тела доступен. Потребитель
            // searchFailed — единственный: gatherInner (Retriever).
            DebugLogger.lib.warn('search failed (фолбэк-цепочка продолжается — KM-10)', { searchPath, error: e });
            return { results: [], searchPath, shouldReturn: false, searchFailed: true };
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
    ): Promise<{ results: any[]; searchPath: string; shouldReturn: boolean; searchFailed?: boolean }> {
        // Трейс: переданный параметром (раунд родителей: null в фоне,
        // qs.trace в синхронном пути) либо qs.trace основного конвейера.
        const tr = trace !== undefined ? trace : qs.trace;
        const MIN_RESULTS_FOR_FALLBACK = 10;
        const MIN_RESULTS_FOR_BROADENING = 5;

        // PASS 1: точный поиск
        const pass1 = await this.executeLibrarySearch(api, note, tokens, noteAliases, noteSearchTerms, opts, concepts, qs?.plan ?? null);
        tr?.pass('pass1'); // счётчик срабатываний пассов
        if (pass1.shouldReturn) return pass1;
        // [KM-10 / P0-d] Сбой плагина на PASS 1 — НЕ ретраим PASS 2 тем же
        // больным api (гарантированный повторный бросок): сразу наружу с
        // searchFailed — потребитель (gatherInner) уводит запрос в
        // фолбэк-цепочку (инвариант 6: ошибка плагина → body-фолбэк).
        if (pass1.searchFailed === true) {
            return { results: pass1.results || [], searchPath: pass1.searchPath, shouldReturn: false, searchFailed: true };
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

        // Пороговая логика каскада (переходы — по числу результатов):
        //   - ≥10 результатов после PASS 1 → вернуть их как есть;
        //   - меньше и есть anatomy-сигнал → PASS 2 (anatomy-буст), мердж
        //     с дедупом; ≥5 после мерджа → стоп;
        //   - расширение по parents (nosology без anatomy, напр. «мастоцитома»
        //     с parents ['неоплазия','опухоль']) каскад НЕ делает — им
        //     занимается расширенный пасс (LibraryExtendedPass).
        if (pass1Results.length >= MIN_RESULTS_FOR_FALLBACK) {
            return pass1;
        }

        // PASS 2: localisation boost (anatomy) — только при hasAnatomy.
        let merged = pass1Results;
        let searchPathExtra = '';
        let anatomyTerms: string[] = [];
        if (hasAnatomy) {
            anatomyTerms = [
                ...anatomyConcepts.flatMap(c => c.terms),
                ...forceTerms.filter(t => ANATOMY_INDICATORS.has(t.toLowerCase())),
                ...queryTokens.filter(t => ANATOMY_INDICATORS.has(t.toLowerCase())),
            ];
            const pass2Opts: LibraryGatherOptions = {
                ...opts,
                forceSearchTerms: [...new Set([...forceTerms, ...anatomyTerms])],
            };
            const pass2 = await this.executeLibrarySearch(api, note, tokens, noteAliases, noteSearchTerms, pass2Opts, concepts, qs?.plan ?? null);
            tr?.pass('pass2'); // счётчик срабатываний пассов
            const pass2Results = pass2.results || [];
            merged = this.deduplicateResults([...merged, ...pass2Results]);
            searchPathExtra = ' + PASS2';

            if (merged.length >= MIN_RESULTS_FOR_BROADENING) {
                return { results: merged, searchPath: `${pass1.searchPath}${searchPathExtra}`, shouldReturn: false };
            }
        }

        // PASS 3 (OR-blast по broadenNosologyTerms) удалён: расширение по
        // parents выполняет расширенный пасс (фильтр сочетания 2-of-N по
        // цепочке заголовков + ранжирующая верификация); OR-blast по широким
        // термам («опухоль») давал преимущественно шумовых кандидатов,
        // доживающих в полку со штрафом ×0.3.
        return { results: merged, searchPath: `${pass1.searchPath}${searchPathExtra}`, shouldReturn: false };
    }


    public deduplicateResults(results: any[]): any[] {
        const seen = new Set<string>();
        const deduped: any[] = [];
        for (const r of results) {
            const key = `${r?.filePath ?? ''}::${r?.heading ?? ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            deduped.push(r);
        }
        return deduped;
    }

    // broadenNosologyTerms удалён: PASS 3 OR-blast заменён расширенным пассом
    // (расширение по parents; см. executeMultiPassSearch).
}

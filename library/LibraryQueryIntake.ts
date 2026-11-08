import { awaitSearch } from './SearchExecution';
// ============================================================================
//  LibraryQueryIntake.ts — [Э3.3 / модуль 2 карты §5.1] Разбор запроса
//  (S0): resolveGatherInput (концепты, kind-intent, якоря), токенизация,
//  юниты порядка слов, домены запроса (SYMPTOM_DOMAIN_HINTS переносится
//  сюда как статик класса).
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   in : вход gather (ось 1: TFile | строка); ось 2 (опции forceBook/
//        forceBodySearch/deepMode читаются выше по потоку); настройки
//        вне флагов (алиасы, LLM-провайдер).
//   out: qs-поля (domains, preferKind, anchorInfo, wordSequence,
//        orderUnits, uncoveredTokens) + концепты для S1.
//   рёбра: фасад gatherInner → resolveGatherInput; ExtendedPass ←
//        queryDomains/detectDomainsFromConcepts; InChapterSearch ←
//        tokenize; DomainIndex ↔ домены (ось 5 контента).
// ============================================================================

import { App, TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { wbContainsStem, isVerbWord, tokenize as textUtilsTokenize, MIN_TERM_LEN } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';
import type { BodySearchCache } from './BodySearchCache';
import { buildConcepts, mergeAnchorAliasesIntoConcepts, isTokenCoveredByConcept as isTokenCoveredByConceptFn } from '../concepts/ConceptBuilder';
// [ВОЛНА 18 / RELATIONS] Детект отношений запроса («X при Y» / «разница
// между X и Y») — чистый модуль, ноль circular import.
// [ВОЛНА 18-c] +applyComparisonPromotion — промоушен tier6-демоутнутых
// участников сравнения (структура «main и main» гарантирует их main-статус).
import { detectQueryRelation, applyComparisonPromotion } from '../concepts/QueryRelationDetector';
// [ВОЛНА 19 / ARTICLE-ROUTINE] Строгий детект статья-запроса (БЕЗ «обзор»)
// + маркерное множество — чистые функции IntentResolver, ноль circular import.
import { detectArticleRoutineIntent, isArticleMarkerConcept } from '../concepts/IntentResolver';
// [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Чистый модуль concepts — ноль circular import.
import { createRoleTelemetrySink, finalizeRoleTelemetry } from '../concepts/RoleTelemetry';
import type { LibraryGatherOptions } from './LibraryRetrieverTypes';
import { AliasState, SUBSUBJECT_DOMAIN_MAP } from './LibraryAliasDictionary';
import { QueryOrderUnit } from './LibraryScoring';
import type { QueryState, DeferredPassCtx } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryQueryIntake {
    constructor(public readonly host: LibraryRetriever) {}

    /** [Ф4 / Э3.1] Домены запроса: снапшот S0 из qs или честный резолв. */
    public queryDomains(qs: QueryState, concepts: Concept[]): string[] {
        qs.execution?.check();
        return qs.domains ?? this.detectDomainsFromConcepts(concepts);
    }


    /**
     * [HOTFIX-12] Найти покрывающий концепт для слова запроса (source /
     * terms / synonyms по стему — семантика isTokenCoveredByConcept из
     * ConceptBuilder, но возвращает сам концепт для сбора его алиасов).
     */
    private findCoveringConcept(token: string, concepts: Concept[]): Concept | undefined {
        if (!token) return undefined;
        const tl = token.toLowerCase();
        for (const c of concepts) {
            if (c.source && c.source.toLowerCase() === tl) return c;
            if (c.source && c.source.toLowerCase().split(/\s+/).includes(tl)) return c;
            const aliases = [...(c.terms ?? []), ...(c.synonyms ?? [])];
            for (const alias of aliases) {
                const al = String(alias).toLowerCase();
                if (al === tl) return c;
                if (al.length >= 3 && tl.length >= 3 && wbContainsStem(al, tl)) return c;
            }
        }
        return undefined;
    }


    /**
     * [HOTFIX-12] Построить упорядоченные юниты запроса для буста порядка
     * слов: каждое слово (≥3 символов, в порядке запроса) + термины
     * представления (покрывающий концепт → его алиасы; иначе — само слово).
     * Словарное слово «цистита» может быть в заголовке как «cystitis»;
     * токен «бактериального» матчится по лёгкому стему (stemRuLight).
     */
    private buildQueryOrderUnits(words: string[], concepts: Concept[]): QueryOrderUnit[] {
        const units: QueryOrderUnit[] = [];
        if (!words || words.length === 0) return units;
        for (const w of words) {
            const wl = String(w ?? '').toLowerCase();
            if (wl.length < 3) continue;
            const covering = concepts.length > 0 ? this.findCoveringConcept(wl, concepts) : undefined;
            const terms = covering
                ? [wl, ...[...(covering.terms ?? []), ...(covering.synonyms ?? [])]
                    .map(t => String(t).toLowerCase())
                    .filter(t => t.length >= 3)]
                : [wl];
            units.push({ word: w, terms: [...new Set(terms)] });
        }
        return units;
    }


    /**
     * [STREAMLINE-2.2] Resolve input: note, tokens, concepts, scoreTokens, noteTags, etc.
     */
    public async resolveGatherInput(
        input: TFile | string,
        opts: LibraryGatherOptions,
        qs: QueryState, // [Э3.1] состояние запроса (заполняется: uncovered/orderUnits)
    ): Promise<{
        note: TFile | null;
        tokens: string[];
        concepts: Concept[];
        scoreTokens: string[];
        noteTags: string[];
        noteAliases: string[];
        noteSearchTerms: string[];
        wBook: number;
        maxHits: number;
        resolvePdf: boolean;
    }> {
        qs.execution?.check();
        const maxHits = opts.maxHits ?? this.host.DEFAULT_MAX_HITS;
        const resolvePdf = opts.resolvePdf !== false;
        const wBook = opts.wBook ?? 1.0;

        const note: TFile | null = opts.resolvedInputNote ?? (input instanceof TFile ? input : await awaitSearch(qs.execution, () => this.host.resolveNote(input)));
        const noteTags = note ? this.host.readTags(note) : [];

        // [ANCHOR-ALIASES] Читаем aliases заметки-якоря ДО построения концептов:
        // ниже они (а) вливаются в концепт-представитель subject'а заметки,
        // (б) идут в noteSearchTerms. Раньше чтение было после концепт-блока —
        // aliases не могли участвовать в самом концепте.
        const noteAliases = note ? this.host.readAliases(note) : [];

        const queryStr = input instanceof TFile ? '' : String(input);
        let tokens: string[] = [];
        // [F5 FIX / ВОЛНА 5] Пер-запросные сигналы (uncoveredTokens/wordSequence/
        // orderUnits) — ТОЛЬКО из слов ПОЛЬЗОВАТЕЛЯ. extraTerms (rescue-LLM,
        // тема) — карантин: идут только в tokens → scoreTokens/поиск (RS §3.4).
        // Раньше extraTerms входили в эти поля: rescue-правило
        // collectCoverageFilter:1377 спасало additional-only главы по ЧУЖИМ
        // словам промпта LLM, буст порядка ×1.3/×1.5 срабатывал по ним же,
        // а телеметрия раунда 2 включала их в coverage (yardstick-асимметрия
        // — закрывается и F1-клоном). Topic-путь («тема: X»): extraTerms =
        // текст темы = queryStr → дубликат исчезает из множества — no-op.
        let queryTokens: string[] = [];
        if (queryStr) {
            // [DICT-BYPASS / правило пользователя 2026-09-25] Словарь грузим
            // ДО токенизации: глагольный фильтр в tokenize() обязан видеть
            // словарные слова, чтобы не отбросить их («непроходимость» —
            // item словаря). Раньше loadTranslationsFile звался ниже —
            // токены уже были обрезаны. Вызов идемпотентен (guard внутри).
            await awaitSearch(qs.execution, () => this.host.loadTranslationsFile());
            queryTokens = this.tokenize(queryStr); // [F5 FIX] без extraTerms
            tokens = [...new Set([...queryTokens, ...(opts.extraTerms ?? [])])];
        } else {
            tokens = opts.extraTerms ?? [];
        }

        let concepts: Concept[] = [];
        if (queryStr) {
            // [BUGFIX TLR-2] loadTranslationsFile() — вызов ПЕРЕМЕЩЁН выше,
            // ПЕРЕД tokenize() (см. [DICT-BYPASS] в начале resolveGatherInput;
            // вызов идемпотентен). Здесь — только диагностика состояния кэша.

            // [DIAGNOSTIC] Verify aliasCache state before buildConcepts
            DebugLogger.lib?.info?.('resolveGatherInput: aliasCache diagnostic', {
                aliasCacheLoaded: this.host.aliasState.aliasCacheLoaded,
                cacheSize: this.host.aliasState.aliasCache.size,
                translationsFilePath: this.host.translationsFilePath,
                дозировка_in_cache: !!this.host.aliasState.aliasCache.get('дозировка'),
                циклоспорин_in_cache: !!this.host.aliasState.aliasCache.get('циклоспорин'),
                собаки_in_cache: !!this.host.aliasState.aliasCache.get('собаки'),
            });

            // [HOTFIX P0-3] Call module-level buildConcepts() directly.
            //
            // Previously (pre-hotfix) this used a defensive cast on the legacy
            // ConceptBuilder class method:
            //     const buildFn = this.host.conceptBuilder.buildConcepts as (
            //         query: string,
            //         opts?: { useVaultContext?: boolean; useIntentResolver?: boolean },
            //     ) => Promise<Concept[]>;
            //     const rawConcepts = await buildFn(queryStr, { ... });
            //
            // That was broken: the ConceptBuilder class shim (since REMOVED from
            // ConceptBuilder.ts; the ":637" line reference is historical)
            // constructs a synthetic AliasState internally (only aliasCache,
            // aliasMetadata/synonymForwardMap empty), so:
            //   1. Tier 1 dictionary classification (aliasMetadata lookup) → no matches
            //      for terms not in aliasCache → falls through to Tier 6 generic.
            //   2. The defensive constructor cast in LibraryRetriever passed
            //      this.host.aliasState (full AliasState) where Map<string,string[]>
            //      was expected → aliasCache field in synthetic state was the whole
            //      AliasState object → aliasState.aliasCache.keys() returned undefined
            //      (objects don't have .keys()) → crash in extractMultiWordPhrases.
            //
            // The module-level buildConcepts() takes the real aliasState directly:
            //   buildConcepts(query, aliasState, classifierCache, plugin, opts)
            // No defensive cast needed. Tier 1 dictionary lookup works because
            // aliasMetadata is populated (by loadTranslationsFile above). LLM
            // alias generation works via plugin.libraryRetriever.generateEnglishAliases
            // (see ConceptBuilder.getAliases).
            //
            // [BUGFIX TLR-2] loadTranslationsFile() above is mandatory — without
            // it, aliasState.aliasCache is empty and LLM-generated aliases from
            // medical-translations.json are silently ignored.
            // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Съём телеметрии (K10): sink всегда —
            // продакшн-путь БЕЗ трейса (RS волны 6 / miss-report волны 5 читают
            // qs); вычисление дёшево: структура/эхо/классификации уже посчитаны
            // волнами 2-3 внутри buildConcepts (концепты не меняются — §5.1).
            const roleTelemetrySink = createRoleTelemetrySink();
            const rawConcepts = await awaitSearch(qs.execution, () => buildConcepts(
                queryStr,
                this.host.aliasState,
                this.host.classifierCache,
                this.host.plugin,
                { useVaultContext: true, useIntentResolver: true, roleTelemetry: roleTelemetrySink },
            ));
            // [BODY-3 FIX] Drop concepts with empty terms — они отравляют coverage
            // (знаменатель остаётся, числитель всегда 0 для них) и не contribute
            // к search tokens. Случается при LLM alias generation failure (кириллица
            // в ответе отфильтрована) или multi-word tokenization failure.
            //
            // До фикса: query «желчная пробка у собак» (3 концепта, один пустой
            // из-за LLM failure) обрабатывался как 3-концептный, coverage
            // denominator=3, 50% filter требовал ≥2 матчей — недостижимо.
            // После фикса: обрабатывается как 2-концептный, denominator=2,
            // 50% filter требует ≥1 — корректно.
            const emptyConcepts = rawConcepts.filter(c => c.terms.length === 0);
            if (emptyConcepts.length > 0) {
                DebugLogger.lib?.warn?.('gather: dropped empty-terms concepts', {
                    total: rawConcepts.length,
                    empty: emptyConcepts.length,
                });
            }
            concepts = rawConcepts.filter(c => c.terms.length > 0);

            // [ANCHOR-ALIASES / запрос пользователя 2026-09-11] Aliases заметки-
            // якоря = aliases концепта. Кейс «лимфома маргинальной зоны»:
            // resolveNote нашёл заметку с aliases [mzl, marginal zone lymphoma,
            // marginal zone and malt lymphoma], но они шли ТОЛЬКО в
            // noteSearchTerms (Phase 1 search), а концепт оставался словарным
            // terms=[лимфома, lymphoma] — «Marginal Zone» не давал вклада в
            // evidence/coverage/headingBoost. Теперь aliases дописываются в
            // terms концепта-представителя subject'а заметки — и работают во
            // ВСЕХ каналах как словарные aliases (см. ConceptBuilder.
            // mergeAnchorAliasesIntoConcepts). Запрос, не связанный с заметкой
            // (overlap слов имени = 0), aliases не получает.
            if (note && noteAliases.length > 0 && concepts.length > 0) {
                const anchorMerge = mergeAnchorAliasesIntoConcepts(
                    note.basename, noteAliases, concepts,
                );
                if (anchorMerge) {
                    DebugLogger.lib?.info?.('gather: anchor-note aliases merged into concept', {
                        note: note.basename,
                        conceptSource: anchorMerge.conceptSource,
                        addedAliases: anchorMerge.addedAliases,
                        conceptTerms: anchorMerge.totalTerms,
                        noteNameTokenOverlap: anchorMerge.overlapTokens,
                    });
                }
            }

            // [SHELF-ADDITIONAL-ONLY / user-rule 2026-09-11] Непокрытые токены
            // запроса — ДО слияния conceptTerms в tokens (ниже tokens становится
            // superмножеством, и «чистые» слова запроса уже не выделить).
            // ПОСЛЕ anchor-merge (выше): если aliases заметки покрыли токен
            // («маргинальной» ← alias «маргинальная зона»), концепт его теперь
            // представляет — rescue этому токену уже не нужен.
            // Используются как rescue-сигнал в collectCoverageFilter: additional-
            // only глава с непокрытым редким словом («маргинальной») — релевантна.
            // Вычисляем по ПРЕД-слиянию: [F5 FIX] только queryTokens —
            // extraTerms (rescue-LLM/тема) не попадают в uncovered (чужие
            // слова не спасают additional-only главы и не бустят порядок).
            // [Э3.1] Запись в qs (бывшее instance-поле _uncoveredQueryTokens).
            qs.uncoveredTokens = queryTokens.filter(t => !this.isTokenCoveredByConcept(t, concepts));
            if (qs.uncoveredTokens.length > 0) {
                DebugLogger.lib?.debug?.('resolveGatherInput: uncovered query tokens (not represented by any concept)', {
                    queryTokens: tokens.slice(0, 12),
                    uncovered: qs.uncoveredTokens.slice(0, 12),
                });
            }

            // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Финализация: covered — по тем же
            // концептам, что qs.uncoveredTokens (ПОСЛЕ anchor-merge — семантика
            // rescue-сигнала); три разреза miss-report (Task 19): (а) триагетта
            // по роли, (б) структурный флип, (в) виртуальные кандидаты 1d.
            // Сбой — не рвёт разбор (§5.2): qs.roleTelemetry = null.
            try {
                qs.roleTelemetry = finalizeRoleTelemetry(
                    roleTelemetrySink,
                    (t) => isTokenCoveredByConceptFn(t, concepts),
                );
                const cuts = qs.roleTelemetry.cuts;
                if (cuts.redHeadMisses.length > 0 || cuts.virtualCandidates.length > 0
                    || cuts.structuralFlip !== null) {
                    DebugLogger.lib?.debug?.('resolveGatherInput: role telemetry cuts (miss-report feed)', {
                        parseQuality: qs.roleTelemetry.parseQuality,
                        redHeadMisses: cuts.redHeadMisses.slice(0, 8),
                        greenModifierMisses: cuts.greenModifierMisses.slice(0, 8),
                        structuralFlip: cuts.structuralFlip,
                        virtualCandidates: cuts.virtualCandidates.slice(0, 4),
                    });
                }
            } catch {
                qs.execution?.check();
                qs.roleTelemetry = null;
            }

            // [ВОЛНА 5 / MISS-REPORT] Сбор miss-записей (чистое наблюдение —
            // инвариант I1 спеки волны 5): телеметрия уже финализирована,
            // запись в лог — fire-and-forget (дебаунс-персист внутри
            // коллектора), сбой коллектора не рвёт разбор (I3). Триггер
            // кураторского этапа (ON + actionable) — внутри LR-4; сам этап
            // офлайн — путь запроса не ждёт ничего.
            // [ВОЛНА 6 / RS] INT-6 (K23): внутренний rescue-раунд НЕ пишет
            // miss-промахи — счётчики формулировки не инфлируются раундом 2;
            // исход раунда пишется отдельно (recordRescueOutcome → K21).
            if (qs.roleTelemetry && !opts.rescueRound) {
                try {
                    this.host.recordMissReportEntry(queryStr, qs.roleTelemetry, qs.se);
                } catch { qs.execution?.check(); /* no-op — деградация коллектора */ }
            }

            // [ВОЛНА 18 / RELATIONS] Детект отношений запроса. РАСПОЛОЖЕН
            // между miss-report и [HOTFIX-12] по опыту двух ограничений:
            //   (а) ПОСЛЕ uncoveredTokens/roleTelemetry — маркер сравнения
            //       («разница») остаётся «покрытым» концептом и НЕ попадает
            //       в qs.uncoveredTokens → не становится rescue-токеном;
            //   (б) ДО слияния conceptTerms в tokens (ниже) — термины
            //       дропнутого маркерного концепта не уходят в поиск.
            // Демоут — ТОЧЕЧНЫЙ (только при сработавшем comparison):
            // «разница» как ложный main 3.0 (Tier 6 default) уходит из
            // mains/OR-поиска, глобальных stop-правил нет — все прочие
            // запросы со словом «разница» не меняются.
            // [ВОЛНА 18-c / COMPARISON-STRUCTURE] Порядок внутри comparison:
            // СНАЧАЛА промоушен демоутнутых участников (production-лог
            // v1.9.3: «разница между лимфоцитозом и лейкопенией» — вне-словарная
            // «лимфоцитозом» tier6-демоутнута ДО детекта → effectiveMains=1 →
            // детект гас; термы участника не попадали в Phase-1 class1Terms →
            // глава «Лимфоцитоз» не находилась — консолидации B не из чего
            // брать runner-up), ЗАТЕМ дроп маркеров (термы маркера не сливаются
            // в tokens ниже). Сбой детектора не рвёт разбор (прецедент
            // roleTelemetry §5.2): try/catch → relation=null → конвейер как при OFF.
            qs.queryRelation = null;
            if (qs.se.relationMode === true && queryStr) {
                try {
                    const relation = detectQueryRelation(queryStr, concepts);
                    if (relation) {
                        qs.queryRelation = relation;
                        qs.trace?.pass('relation');
                        if (relation.kind === 'comparison') {
                            // [ВОЛНА 18-c] Промоушен tier6-демоутнутых участников:
                            // isMain=true + вес класса — термы попадают в Phase-1
                            // OR-поиск, обе главы сравнения находятся.
                            const promotedSources = applyComparisonPromotion(concepts, relation);
                            if (promotedSources.length > 0) {
                                DebugLogger.lib?.info?.('[Relation] comparison: promoted demoted participants', {
                                    promoted: promotedSources,
                                    relationKind: relation.kind,
                                });
                            }
                            if (relation.droppedConceptSources.length > 0) {
                                const beforeCount = concepts.length;
                                const dropSet = relation.droppedConceptSources;
                                concepts = concepts.filter(c => !dropSet.includes(c.source));
                                DebugLogger.lib?.info?.('[Relation] comparison: dropped marker concepts', {
                                    dropped: dropSet,
                                    conceptsBefore: beforeCount,
                                    conceptsAfter: concepts.length,
                                });
                            }
                        }
                        DebugLogger.lib?.info?.('[Relation] detected', {
                            kind: relation.kind,
                            aSource: relation.aSource ?? null,
                            bSource: relation.bSource ?? null,
                            mainSource: relation.mainSource ?? null,
                            subSource: relation.subSource ?? null,
                            marker: relation.marker,
                            windowLeft: relation.windowLeft,
                            windowRight: relation.windowRight,
                            conceptsCount: concepts.length,
                        });
                    } else {
                        DebugLogger.lib?.debug?.('[Relation] not detected (status quo)', {
                            tokens: tokens.slice(0, 12),
                            conceptsCount: concepts.length,
                        });
                    }
                } catch (e) {
                    qs.execution?.check();
                    qs.queryRelation = null;
                    DebugLogger.lib?.warn?.('[Relation] detector failed, continuing without relation', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }

            // [ВОЛНА 19 / ARTICLE-ROUTINE] Особое состояние «статья-запрос».
            // Размещение — то же правило, что у сравнения выше: ПОСЛЕ
            // uncoveredTokens/roleTelemetry (маркер «статья» остаётся
            // «покрытым» концептом → не становится rescue-токеном) и ДО
            // слияния conceptTerms в tokens (термины дропнутого маркера не
            // уходят в поиск). Дроп — ТОЧЕЧНЫЙ: только при сработавшем
            // строгом детекте (БЕЗ «обзор») и только source-маркеры;
            // класс маркерного концепта не важен (subsubject из словаря
            // владельца / Tier-6 nosology — слово в любом случае не про
            // содержание, а про вид документа). Сбой детектора не рвёт
            // разбор (прецедент queryRelation §5.2): try/catch →
            // articleIntent=false → конвейер как при OFF.
            qs.articleIntent = false;
            if (qs.se.articleRoutine === true && queryStr) {
                try {
                    if (detectArticleRoutineIntent(queryStr)) {
                        qs.articleIntent = true;
                        qs.trace?.pass('articleIntent');
                        const beforeCount = concepts.length;
                        const droppedSources = concepts
                            .filter(c => isArticleMarkerConcept(c))
                            .map(c => c.source);
                        if (droppedSources.length > 0) {
                            // Защита от пустоты: дегенератный запрос из одних
                            // маркеров («статья») — дроп НЕ выполняется, рутина
                            // гаснет (иначе Phase-1 теряет все термы).
                            const kept = concepts.filter(c => !isArticleMarkerConcept(c));
                            if (kept.length > 0) {
                                concepts = kept;
                                DebugLogger.lib?.info?.('[Article] dropped marker concepts', {
                                    dropped: droppedSources,
                                    conceptsBefore: beforeCount,
                                    conceptsAfter: concepts.length,
                                });
                            } else {
                                qs.articleIntent = false;
                                DebugLogger.lib?.info?.('[Article] marker-only query — routine off (status quo)', {
                                    droppedWouldBe: droppedSources,
                                });
                            }
                        }
                        DebugLogger.lib?.info?.('[Article] intent detected', {
                            articleIntent: qs.articleIntent,
                            markerDropped: droppedSources.length,
                            conceptsCount: concepts.length,
                        });
                    }
                } catch (e) {
                    qs.execution?.check();
                    qs.articleIntent = false;
                    DebugLogger.lib?.warn?.('[Article] intent detector failed, continuing without article routine', {
                        error: e instanceof Error ? e.message : String(e),
                    });
                }
            }

            // [HOTFIX-12 / TOKEN-STEM-ORDER — запрос пользователя 2026-09-11]
            // Слова запроса в ИСХОМ порядке (ещё ДО слияния conceptTerms ниже)
            // + юниты порядка (слово + алиасы покрывающего концепта / само
            // слово-токен). Питают буст порядка слов в заголовке:
            // «бактериального цистита» → глава «острый бактериальный цистит»
            // (порядок сохранён → ×1.3; соседние слова → ×1.5) и стемминг
            // непокрытых токенов в evidence. Флаг searchEngine.tokenOrderBoost.
            // [Э3.1] Запись в qs (бывшие instance-поля).
            // [F5 FIX] wordSequence/orderUnits — из queryTokens (слова
            // пользователя), не из tokens (запрос ∪ extraTerms).
            qs.wordSequence = queryTokens.slice();
            qs.orderUnits = this.buildQueryOrderUnits(queryTokens, concepts);
            if (qs.orderUnits.length > 0) {
                DebugLogger.lib?.debug?.('gather: query order units built', {
                    words: qs.wordSequence.slice(0, 12),
                    units: qs.orderUnits.slice(0, 12).map(u => ({
                        word: u.word,
                        covered: u.terms.length > 1,
                        terms: u.terms.slice(0, 6),
                    })),
                });
            }

            // [PHASE 3-Б3] Единая длина термина: ≥3 (было ≥4 — рвало «пцр»/«ифа»/
            // «алт»/«pss» между слоями; BodySearchCache индексировал их, но сюда
            // они не доходили). Стоп-слова уже отфильтрованы в tokenize.
            const conceptTerms = concepts.flatMap(c => c.terms).filter(t => t.length >= MIN_TERM_LEN);
            tokens = [...new Set([...tokens, ...conceptTerms])];
            DebugLogger.lib.info('gather: concepts built', {
                conceptsCount: concepts.length,
                droppedEmpty: emptyConcepts.length,
                conceptTerms: conceptTerms.slice(0, 10),
                allTokens: tokens.slice(0, 15),
            });
        }

        const scoreTokens = (input instanceof TFile) ? this.tokenize(input.basename) : tokens;
        const noteSearchTerms = note
            ? [...new Set([note.basename.toLowerCase(), ...noteAliases])].filter(t => t.length >= 3)
            : [];

        DebugLogger.lib.debug('input resolved', {
            note: note?.path ?? null, noteTags, noteAliases, noteSearchTerms,
            scoreTokens, wBook, conceptsCount: concepts.length,
        });

        // [ВОЛНА 20 / ZERO-HIT CASCADE] Сташ финальных концептов в qs: обе
        // ветки gatherInner (forceBodySearch-путь :1449 и обычный конвейер
        // :1520) вызывают resolveGatherInput — одной строкой покрываем обе.
        // Терминальный obsidian-слой gather() читает их без повторного
        // резолва (массив — ПОСЛЕ article-дропа: маркер вида не должен
        // матчиться в заметках). Чистая запись: никто в конвейере до
        // терминала это поле не читает — поведение v1.9.8 не меняется.
        qs.resolvedConcepts = concepts;
        qs.rescueAliases = opts.rescueAliases;
        qs.maxDeliveredHits = maxHits;

        return { note, tokens, concepts, scoreTokens, noteTags, noteAliases, noteSearchTerms, wBook, maxHits, resolvePdf };
    }


    /**
     * [SHELF-ADDITIONAL-ONLY / user-rule 2026-09-11] Покрыт ли токен запроса
     * каким-либо концептом. Токен «представлен» концептом, если:
     *   - совпадает с concept.source (слово запроса, породившее концепт), или
     *   - входит в один из алиасов концепта (terms/synonyms) по стему
     *     (wbContainsStem(alias, token) — покрывает и multi-word алиасы:
     *     «маргинальной» покрыто концептом с алиасом «маргинальная зона»).
     * Непокрытые токены («маргинальной» из «маргинальной зоны», слова нет в
     * словаре) — редкий дискриминативный сигнал: rescue additional-only глав.
     *
     * [ANCHOR-ALIASES] Логика вынесена в чистую функцию ConceptBuilder.
     * isTokenCoveredByConcept (переиспользуется в mergeAnchorAliasesIntoConcepts
     * и юнит-тестах) — метод-делегат сохранён для существующих call-sites.
     */
    private isTokenCoveredByConcept(token: string, concepts: Concept[]): boolean {
        return isTokenCoveredByConceptFn(token, concepts);
    }


    public detectDomainsFromConcepts(concepts: Concept[]): string[] {
        // [DOMAIN v3] Handle domain as string | string[] (multi-domain).
        const domains = new Set<string>();
        for (const c of concepts) {
            // 1. Direct domain field (primary source — from JSON V10+).
            if (c.domain) {
                if (Array.isArray(c.domain)) {
                    for (const d of c.domain) domains.add(d);
                } else {
                    domains.add(c.domain);
                }
                continue;
            }
            // [SPRINT-2 / DOMAIN-EXPLODING] Fallback for subsubject concepts
            // that lack a domain field (e.g., intent-detected implicit
            // subsubject from IntentResolver, or term not yet in JSON V10).
            // Without this fallback, "лечение кошек" (subsubject without
            // domain) would skip domain-scoped body search entirely.
            if (c.class === 'subsubject') {
                const canonical = ((c.canonicalSubsubject ?? c.source) || '').toLowerCase();
                if (canonical) {
                    const mapped = SUBSUBJECT_DOMAIN_MAP.get(canonical);
                    if (mapped) {
                        if (Array.isArray(mapped)) {
                            for (const d of mapped) domains.add(d);
                        } else {
                            domains.add(mapped);
                        }
                    }
                }
            }
            // [DOM-Q1 FIX] Tier 3 (parents ∩ parentTerms) REMOVED.
            // Parents are now used ONLY for chapter explosion (Level 2),
            // NOT for domain detection. This prevents confusion between
            // the two systems (Domain = file scoping, Parents = chapter finding).
            //
            // [DS-5 FIX] Tier 4: Symptom-based domain detection for clinical signs.
            // When terms are NOT in medical-translations.json (no domain field,
            // no parents, classified as Tier 6 default nosology), try matching
            // against a symptom→domain hint map. This enables domain exploding
            // for clinical signs queries like "алопеция, папулы, зуд, собака"
            // where none of the symptoms are in the dictionary.
            if (!c.domain) {
                const termLower = (c.source || '').toLowerCase();
                for (const [stem, domainKeys] of LibraryQueryIntake.SYMPTOM_DOMAIN_HINTS) {
                    if (termLower.includes(stem) || stem.includes(termLower)) {
                        for (const dk of domainKeys) domains.add(dk);
                    }
                }
            }
        }
        return Array.from(domains);
    }


    /**
     * [DS-5] Symptom → domain hint mapping for terms not in dictionary.
     * Used as Tier 4 fallback in detectDomainsFromConcepts when:
     *   - Concept has no `domain` field (not in JSON)
     *   - Concept has no `parents` (no parentTerms match)
     *   - Concept is Tier 6 default (classified by shape/suffix heuristics)
     *
     * Keys are RU term stems (lowercase). Matching is bidirectional includes()
     * to handle both "зуд" → stem "зуд" and "зудящий" → stem "зуд".
     *
     * Extensible — add more symptom→domain mappings as needed.
     */
    private static readonly SYMPTOM_DOMAIN_HINTS: Map<string, string[]> = new Map([
        // Dermatology
        ['алопеция', ['dermatology']],
        ['папул', ['dermatology']],
        ['везикул', ['dermatology']],
        ['зуд', ['dermatology']],
        ['кожн', ['dermatology']],
        ['сыпь', ['dermatology']],
        ['дермат', ['dermatology']],
        ['эритем', ['dermatology']],
        // [FIX] Additional dermatology terms
        ['фолликул', ['dermatology']],     // фолликулит
        ['шелуш', ['dermatology']],        // шелушение
        ['короч', ['dermatology']],        // корочки
        ['экскор', ['dermatology']],       // экскориация
        ['чес', ['dermatology']],
        ['шерст', ['dermatology']],
        ['alopecia', ['dermatology']],
        ['pruritus', ['dermatology']],
        ['papule', ['dermatology']],
        ['vesicle', ['dermatology']],
        ['skin', ['dermatology']],
        ['rash', ['dermatology']],
        ['erythema', ['dermatology']],
        // [FIX] Otitis — primarily dermatology (ear skin inflammation)
        ['отит', ['dermatology']],
        ['ушн', ['dermatology']],           // ушной, уши
        ['otitis', ['dermatology']],
        ['ear', ['dermatology']],
        // Gastroenterology
        ['рвот', ['gastroenterology']],
        ['диаре', ['gastroenterology']],
        ['понос', ['gastroenterology']],
        ['тошнот', ['gastroenterology']],
        ['рвота', ['gastroenterology']],
        ['vomit', ['gastroenterology']],
        ['diarrh', ['gastroenterology']],
        ['nausea', ['gastroenterology']],
        // Neurology
        ['судорог', ['neurology']],
        ['паралич', ['neurology']],
        ['парез', ['neurology']],
        ['атакси', ['neurology']],
        ['эпилепс', ['neurology']],
        ['seizure', ['neurology']],
        ['paralysis', ['neurology']],
        ['ataxia', ['neurology']],
        // Cardiology
        ['кашель', ['cardiology', 'respiratory']],
        ['одышк', ['cardiology', 'respiratory']],
        ['тахикард', ['cardiology']],
        ['брадикард', ['cardiology']],
        ['cough', ['cardiology', 'respiratory']],
        ['dyspnea', ['cardiology', 'respiratory']],
        ['tachycard', ['cardiology']],
        // Hematology
        ['анем', ['hematology']],
        ['кровотеч', ['hematology']],
        ['кров', ['hematology']],
        ['anemia', ['hematology']],
        ['bleed', ['hematology']],
        // Nephrology
        ['моч', ['nephrology']],
        ['почеч', ['nephrology']],
        ['урин', ['nephrology']],
        ['urine', ['nephrology']],
        ['urinary', ['nephrology']],
        ['renal', ['nephrology']],
        // Ophthalmology
        ['глаз', ['ophthalmology']],
        ['конъюнктив', ['ophthalmology']],
        ['керат', ['ophthalmology']],
        ['eye', ['ophthalmology']],
        ['conjunctiv', ['ophthalmology']],
        // Respiratory (maps to cardiology+respiratory — shared symptoms)
        ['чих', ['respiratory' as any]],
        ['sneez', ['respiratory' as any]],
        ['дых', ['respiratory' as any]],
        ['respiratory', ['respiratory' as any]],
    ]);

    public tokenize(query: string, extra?: string[]): string[] {
        // [FIX P2-5 / OVERHAUL] MIN_TERM_LEN (3) вместо жёсткой 4: комментарий
        // [PHASE 3-Б3] заявляет «Единая длина термина: ≥3 (было ≥4 — рвало
        // „пцр“/„ифа“/„алт“/„pss“ между слоями)» — индексация (TextUtils
        // MIN_TERM_LEN=3 и BodySearchCache.buildFileIndex:tokenize(combined,3))
        // уже живёт на тройке, запросный слой отставал на четвёрке: «зуд»/
        // «алт» не попадали в wordSequence/orderUnits/uncoveredTokens →
        // порядок-буст ×1.3/×1.5 и rescue-сигнал были слепы к 3-символьным
        // термам (словарные лукапы шли мимо этого пути — поэтому поиск
        // работал, а сигнал порядка — нет).
        const tokens = textUtilsTokenize(query, MIN_TERM_LEN, extra);
        // [DICT-BYPASS / правило пользователя 2026-09-25] Словарное слово НЕ
        // отбрасывается глагольным фильтром — иначе «непроходимость»
        // исчезает из tokens/orderUnits/coverage ДО того, как ConceptBuilder
        // спросит словарь. Требует загруженного словаря — loadTranslationsFile
        // вызывается ДО tokenize в resolveGatherInput. Вне-словарные
        // verb-подобные слова закрывает корневой -ость-фикс в TextUtils.
        const dict = this.host?.aliasState?.aliasCache;
        return tokens.filter(t => !isVerbWord(t) || (dict ? dict.has(t) : false));
    }

    // ── PDF-резолв главы ──────────────────────────────────────────────────────
    //
    // [REFACTOR] Реализации extracted в LibraryPdfResolution.ts.
    // Класс делегирует в импортированные функции, передавая App/Plugin/
    // pdfHelper/pdfResolutionState/constants как параметры.

}

import { awaitSearch } from './SearchExecution';
// ============================================================================
//  LibraryArticleSearch.ts — [ВОЛНА 19 / ARTICLE-ROUTINE] Обособленная рутина
//  статей: «статья про мастоцитому» → отбор ТОЛЬКО article-кандидатов
//  (книги → альтернативы), маркер вида («статья») в концептах не участвует.
//
//  ПРОБЛЕМА (production v1.9.5, запрос владельца): «статья про мастоцитому»
//  находила КНИГУ. Слово «статья» — маркер ВИДА документа, а не содержание —
//  попадало в концепты (subsubject из словаря владельца / Tier-6 nosology) и
//  работало как контент: subsubject-машины ищут «статья» в теле глав, а
//  мягкий [Ф6] kind-intent (β=0.9 книгам + перестановка пулов) не удерживает
//  сильную книжную главу от победы над статьёй.
//
//  РЕШЕНИЕ (зеркало волны 18-d): статья-запрос — ОСОБОЕ СОСТОЯНИЕ
//  (qs.articleIntent, детект + дроп маркеров — LibraryQueryIntake/IntentResolver)
//  + ОБОСОБЛЕННАЯ РУТИНА (этот модуль): на границе S5/S6 (после фильтров,
//  ДО deep/полки) кандидаты делятся по Candidate.kind — полка/deep строятся
//  только из статей, книги уходят в alternatives.
//
//  ОТЛИЧИЕ от 18-d: рутина НЕ делает второй поиск — S2 идёт ОДИН раз теми же
//  (уже очищенными от маркеров) концептами; меняется только ОТБОР. Дешевле,
//  без двойного I/O, компоненты те же.
//
//  ИЗОЛЯЦИЯ («чтобы не сломать остальные»):
//   - guard-ветка в gatherInner — один блок на границе S5/S6; всё, что не
//     статья-запрос / флаг OFF / rescue-раунд / курсор / forceBook — прежний
//     отбор из полного списка кандидатов (прочие запросы не задеты вовсе);
//   - рутина вызывает ТЕ ЖЕ компоненты (deep.gatherDeep /
//     shelfAssembly.groupAndSelectByBook / resolvePdfAndAlternatives) в ТОМ
//     ЖЕ порядке — внутренних правок компонентов ноль;
//   - article-кандидатов нет / статьи не резолвятся → null → статус-кво
//     (книги конкустрируют как прежде — уже без «статья»-концепта);
//   - kill-switch: searchEngine.articleRoutine (дефолт ON), тумблер в
//     Settings → Роллаут-флаги.
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   in : ctx S5 — снято gatherInner ПОСЛЕ filterAndFallbackCandidates
//        (кандидаты уже отфильтрованы и отскорены; концепты уже очищены от
//        маркеров Intake'ом) + api/note/tokens/concepts/scoreTokens/noteTags/
//        wBook/maxHits/resolvePdf + opts + qs;
//   out: LibraryBundle — статьевой ответ (полка/или deep из статей; книги в
//        alternatives); null — статей нет / не резолвились (вызывающий
//        продолжает статус-кво-отбор по полному списку);
//   рёбра: фасад gatherInner → gatherArticleShelf; рутина ↓
//        deep.gatherDeep / shelfAssembly.groupAndSelectByBook /
//        shelfAssembly.resolvePdfAndAlternatives; трейс — funnel-счётчики
//        (articleRoutine/articleCandidates/bookCandidates).
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import type { Concept } from '../concepts/ConceptBuilder';
import type {
    LibraryBundle, LibraryGatherOptions, LibraryPluginLike, AltSource, Candidate,
} from './LibraryRetrieverTypes';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

/**
 * Контекст S5, снятый gatherInner к моменту ветвления: всё, что уже вычислено
 * разбором и фильтрами запроса, — рутина переиспользует БЕЗ повторного
 * resolveGatherInput / executeMultiPassSearch / collectCandidates
 * (концепты уже прошли article-дроп маркеров в Intake).
 */
export interface ArticleRoutineCtx {
    api: LibraryPluginLike;
    note: TFile | null;
    tokens: string[];
    /** Концепты ПОСЛЕ дропа маркерных (Intake, волна 19). */
    concepts: Concept[];
    scoreTokens: string[];
    noteTags: string[];
    wBook: number;
    maxHits: number;
    resolvePdf: boolean;
}

/** Кап книжных кандидатов в alternatives (паритет unselected.slice(0,5) полки). */
const BOOK_ALTERNATIVES_CAP = 5;

export class LibraryArticleSearch {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Главный вход обособленной рутины. Guard-цепочка возвращает null →
     * вызывающий (gatherInner) продолжает статус-кво-отбор (deep/полка по
     * ПОЛНОМУ списку кандидатов — книги конкустрируют как в v1.9.5).
     *
     * Позиция differs от comparison (18-d вызывает ДО поиска): рутина
     * делит УЖЕ собранных кандидатов — второй поиск не делается.
     */
    public async gatherArticleShelf(
        input: TFile | string,
        opts: LibraryGatherOptions,
        qs: QueryState,
        candidates: Candidate[],
        ctx: ArticleRoutineCtx,
    ): Promise<LibraryBundle | null> {
        qs.execution?.check();
        // Guards (дублируют guard gatherInner — защитная глубина, прецедент
        // gatherComparisonRounds: свой guard + guard вызывающего).
        if (qs.articleIntent !== true) return null;            // не статья-запрос
        if (qs.se.articleRoutine !== true) return null;        // kill-switch
        if (opts.rescueRound === true) return null;            // rescue — одиночный
        if (opts.cursor) return null;                           // курсор не трогаем
        if (opts.forceBook) return null;                        // явная книга — не трогаем
        if (!Array.isArray(candidates) || candidates.length === 0) return null;

        // Разделение по kind. kindAwareCollection OFF → kind не заполнен у
        // всех → articles пуст → честный статус-кво (см. ниже) — guard не нужен.
        const articles = candidates.filter(c => c.kind === 'article');
        const books = candidates.filter(c => c.kind !== 'article');

        if (articles.length === 0) {
            DebugLogger.lib?.info?.('[Article] routine: no article candidates — book-first status quo', {
                candidatesTotal: candidates.length,
                withKind: candidates.filter(c => c.kind != null).length,
            });
            qs.trace?.funnel({ articleRoutineSkipped: 1 });
            return null;
        }

        const t0 = Date.now();
        DebugLogger.lib?.info?.('[Article] routine: STARTING', {
            articleCandidates: articles.length,
            bookCandidates: books.length,
            deepMode: opts.deepMode === true,
        });
        qs.trace?.funnel({ articleRoutine: 1, articleCandidates: articles.length, bookCandidates: books.length });

        // [S5/S6] Deep-контур или полка — как в gatherInner, но из статей.
        // Deep-машина владеет своими fallback-каналами (прецедент runRound
        // 18-d: результат deep возвращается как есть).
        if (opts.deepMode) {
            const bundle: LibraryBundle = { note: ctx.note, hits: [], source: 'none', alternatives: [] };
            const deepBundle = await awaitSearch(qs.execution, () => this.host.deep.gatherDeep(
                input, opts, articles, ctx.scoreTokens, ctx.noteTags, bundle, ctx.concepts, qs,
            ));
            // Книги → альтернативы и в deep-пути (видимы, не в контексте).
            this.pushBookAlternatives(deepBundle, books);
            // Рутина сделала свой отбор — фоновой расширенный пасс
            // (deferredCtx) не подмешивает книги в статьевой ответ
            // (прецедент сброса в gatherComparisonRounds 18-d).
            qs.deferredCtx = null;
            // [FIX P2-17 / OVERHAUL] Симметричный статус-кво для deep-ветки:
            // докблок обещает null-фолбэк для ОБЕИХ веток («статьи не
            // резолвились → статус-кво, книги дают ответ»), shelf-ветка его
            // честно выполняет ниже, deep же возвращала пустой бандл даже
            // при живых кандидатах-книгах — пользователь не получал ни
            // статей, ни книг. Теперь null → gatherInner продолжает обычный
            // конвейер (каскад по книгам).
            if (deepBundle.hits.length === 0 && books.length > 0) {
                DebugLogger.lib?.info?.('[Article] routine (deep): статьи не резолвились — статус-кво (null-фолбэк к книгам)', {
                    articleCandidates: articles.length,
                    bookCandidates: books.length,
                });
                qs.trace?.funnel({ articleRoutineUnresolvedDeep: 1 });
                return null;
            }
            DebugLogger.lib?.info?.('[Article] routine: complete (deep)', {
                hits: deepBundle.hits.length,
                bookAlternatives: this.countBookAlternatives(deepBundle),
                durationMs: Date.now() - t0,
            });
            return deepBundle;
        }

        // Shelf-путь: полка ТОЛЬКО из статей (groupAndSelectByBook группирует
        // по filePath — каждая статья = свой файл = своя группа, top-1 на
        // статью; article-pool перестановка [Ф6] внутри не срабатывает —
        // смешанных kind в списке нет).
        const bundle: LibraryBundle = { note: ctx.note, hits: [], source: 'none', alternatives: [] };
        const { selected, unselected } = this.host.shelfAssembly.groupAndSelectByBook(
            articles, opts, ctx.maxHits, qs,
        );
        await awaitSearch(qs.execution, () => this.host.shelfAssembly.resolvePdfAndAlternatives(
            selected, unselected, ctx.resolvePdf, ctx.scoreTokens, bundle, ctx.concepts, qs,
        ));

        if (bundle.hits.length === 0) {
            // Статьи-кандидаты есть, но контент не резолвился (нет ни PDF,
            // ни sectionText, ни callout-фолбэка P0-FIX-23) — честная
            // деградация: статус-кво-отбор по полному списку (книги дают
            // ответ), статьи остаются видны через альтернативы полки.
            DebugLogger.lib?.info?.('[Article] routine: articles unresolved — status quo', {
                articleCandidates: articles.length,
                bookCandidates: books.length,
            });
            qs.trace?.funnel({ articleRoutineUnresolved: 1 });
            return null;
        }

        this.pushBookAlternatives(bundle, books);
        bundle.source = 'library';
        if (!bundle.searchPath) bundle.searchPath = 'library';
        qs.deferredCtx = null; // см. deep-ветку выше

        DebugLogger.lib?.info?.('[Article] routine: articles-first selection', {
            articleCandidates: articles.length,
            bookCandidates: books.length,
            hits: bundle.hits.length,
            hitsTop: bundle.hits.slice(0, 6).map(h => ({
                heading: h.heading.slice(0, 50),
                book: h.noteName.slice(0, 30),
                source: h.source,
            })),
            bookAlternatives: this.countBookAlternatives(bundle),
            durationMs: Date.now() - t0,
        });
        return bundle;
    }

    /**
     * Книжные кандидаты → alternatives (видимы в UI «источники», не в
     * контексте ИИ): честная телеграфия «почему не в ответе» — запрос
     * просил статью. Дедуп по (book, cite), кап BOOK_ALTERNATIVES_CAP,
     * порядок входа (по скору) сохранён.
     */
    private pushBookAlternatives(bundle: LibraryBundle, books: Candidate[]): void {
        if (!books || books.length === 0) return;
        const seen = new Set<string>(
            (bundle.alternatives ?? []).map(a => `${a.book}::${a.cite}`),
        );
        let added = 0;
        for (const b of books) {
            if (added >= BOOK_ALTERNATIVES_CAP) break;
            const cite = b.headingRaw || b.heading;
            const key = `${b.noteName}::${cite}`;
            if (seen.has(key)) continue;
            seen.add(key);
            (bundle.alternatives ??= []).push({
                book: b.noteName,
                cite,
                why: 'запрос статьи: источник — книга',
            });
            added++;
        }
    }

    private countBookAlternatives(bundle: LibraryBundle): number {
        return (bundle.alternatives ?? [])
            .filter(a => a.why === 'запрос статьи: источник — книга').length;
    }
}

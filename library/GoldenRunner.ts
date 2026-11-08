// Default command now runs the 27-query diagnostic batch (GoldenBatchRunner).
// The historical benchmark below remains available via runLegacyBaseline;
// deep / weight / lattice developer commands retain their original suites.
// ============================================================================
//  GoldenRunner.ts
//
//  Прогон golden-набора через gather() в фиксированном окружении (тот же
//  корпус, тот же кэш) с записью JSON-снапшотов. Dev-инструмент.
//
//  Что делает:
//    1. Прогоняет GOLDEN_QUERIES (8 категорий, 33 записи: реальные запросы
//       пользователя + производные/edge + якорные) через
//       libraryRetriever.gather(query, { collectTrace: true, ...флаги }).
//    2. Снапшот на каждый запрос: кандидаты, пути (searchPath), скоры,
//       полки (shelf), трейс-декомпозиция скоров, тайминги стадий.
//    3. Детерминизм: N прогонов (default 3), сравнение снапшотов без
//       латентности; run1-vs-run2 помечается отдельно (прогрев кэшей).
//    4. Трейс-инвариант: дополнительный прогон БЕЗ collectTrace — снапшоты
//       уровня бандла обязаны быть идентичны («трейс не меняет поведение»).
//    5. Метрики: MRR@5 / Recall@10 (против ручной разметки golden-markup.json),
//       p50/p95 латентности (весь запрос + по категориям), воронка кандидатов,
//       счётчики срабатываний пассов, датчик шкалы скоров scaleCheck.
//    6. Пишет файлы в `.library-golden/` (vault root, скрытая папка —
//       не индексируется Obsidian, не попадает в поиск):
//         baseline-<ts>.json  — полные снапшоты всех прогонов
//                              (+ trace-off снапшоты для оффлайн-перепроверки);
//         report-<ts>.json    — метрики + детерминизм + трейс-инвариант;
//         golden-markup.json  — шаблон ручной разметки релевантности (создаётся
//                               при первом запуске, редактируется руками);
//         golden-config.json  — пути якорных заметок / TFile-режима (создаётся
//                               при первом запуске).
//
//  Запуск: dev-команды main.ts — «Librarian: Golden baseline run (dev)»
//  (runLegacyBaseline), weight sweep (runWeightSweep), mode lattice
//  (runModeLattice). Не вызывается из продакшн-потока поиска.
//
//  Критерии закрытия ворота baseline (решение принимает разработчик по
//  отчёту, ворота не автоматические — «качество > скорость»):
//    (а) снапшоты стабильны (все прогоны идентичны в пределах порога);
//    (б) метрики считаются;
//    (в) базовая линия зафиксирована.
//
//  Компараторы снапшотов (stableSnapshotKey / bundleSnapshotKey) — в
//  SearchTrace.ts: модуль без зависимостей, юнит-тестируется без Obsidian.
// ============================================================================

import { runGoldenBatch } from './GoldenBatchRunner';
import { TFile, Notice } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type { LibraryBundle } from './LibraryRetrieverTypes';
import { stableSnapshotKey, bundleSnapshotKey } from './SearchTrace';
import type { QueryTrace } from './SearchTrace';
import { resolveSearchEngineSettings } from '../types/searchEngine';
import { DebugLogger } from '../DebugLogger';
// Границы единой шкалы полки — для инвариант-датчика scaleCheck.
import { SHELF_SCORE_FLOOR, SHELF_SCORE_MAX } from './LibraryShelfFinalizer';
import type { LibraryRetriever } from './LibraryRetriever';

// ── Golden-набор ────────────────────────────────────────────────────────────

export type GoldenCategory =
    | 'heading-direct'      // прямые heading-запросы
    | 'rare-no-heading'     // редкий термин без заголовка (расширенный пасс)
    | 'common-combination'  // сочетание частых терминов
    | 'bilingual'           // билингвальные запросы
    | 'domain-specific'     // домен-специфика
    | 'kind-intent'         // intent «статья» vs обычный
    | 'edge'                // устойчивость: пустой/одиночный/force-режимы
    | 'anchored'            // те же запросы с якорной заметкой (конфиг)
    | 'deep-concentration'; // [TASK 17] Н1–Н7 владельца: deep-движок + концентрация

export interface GoldenQuery {
    id: string;
    query: string;
    category: GoldenCategory;
    /** Флаги LibraryGatherOptions (собирается снапшот их фактического эффекта). */
    opts?: {
        forceBodySearch?: boolean;
        forceLibraryMode?: boolean;
        maxHits?: number;
        /** [TASK 17] Прогон через deep-движок (gatherDeep) — как
         *  runWeightSweep/LexicalSweepRunner; runDeepEngine дополнительно
         *  поднимает deepSearchConcentrationMode на время прогона. */
        deepMode?: boolean;
    };
    /**
     * Ручная конфигурация (golden-config.json) required:
     *   'anchor-relevant' | 'anchor-irrelevant' — нужен путь якорной заметки;
     *   'tfile' — нужен путь заметки для TFile-режима;
     *   'untranslated' — путь outline-заметки непереведённой книги.
     * Пока не настроено — запрос пропускается с причиной в отчёте.
     */
    requires?: 'anchor-relevant' | 'anchor-irrelevant' | 'tfile' | 'untranslated';
}

/**
 * Golden-набор: реальные пробные запросы пользователя по ветеринарному
 * корпусу + производные записи.
 *
 * Ядро — запросы пользователя из категорий hdir/rare/comb/dom + edge-x
 * (эндокринология, гематология, онко, фармакология, дерматология, урология,
 * кардио-респираторные, физиология, инфектология; три вида — собака/кошка/
 * лошадь; архетипы «симптом-first» (comb-4) и справочный «норма …» (comb-5)).
 * Производные записи — механизменные двойники для непустых категорий
 * bilingual / kind-intent / edge-single (метрики читаются per-category;
 * удаление такой строки просто гасит категорию, без ущерба набору).
 * Ручные категории (anchored / tfile / untranslated) требуют путей в
 * golden-config.json. Расширение — правкой этого массива; после каждого
 * расширения снимается НОВЫЙ baseline — прежний остаётся только для
 * сравнения по id.
 */
export const GOLDEN_QUERIES: GoldenQuery[] = [
    // ── Прямые heading (базовый recall каскада) ──
    // «Гипотиреоз» и «Атопический дерматит» — стандартные главы
    // эндокринологии/дерматологии: прямое попадание каскада в заголовок.
    { id: 'hdir-1', query: 'гипотиреоз диагностика у собак', category: 'heading-direct' },
    { id: 'hdir-2', query: 'атопический дерматит диагностика', category: 'heading-direct' },
    // МДС: intent первым (обратный порядок слов) + словоизменение ед/мн
    // против заголовков вида «Миелодиспластические синдромы» — тест
    // нормализации терминов при прямом heading-попадании.
    { id: 'hdir-3', query: 'прогноз миелодиспластический синдром', category: 'heading-direct' },
    // ── Онко/дермато/кардио-респираторные запросы пользователя ──
    // «Опухоли молочной железы» — стандартная глава онкологии мелких
    // животных: ожидаемо прямое heading-попадание. Одновременно тесты:
    // синонимия «образование» ↔ «опухоль» (словарь псевдонимов);
    // словоизменение «кошка» (ед.) против заголовков «...у кошек» (мн.) —
    // семейство hdir-3; редкий intent-квалификатор «градация» (гистологическое
    // градирование — не заголовок, только уточнитель ранжирования).
    { id: 'hdir-4', query: 'образование молочной железы кошка градация', category: 'heading-direct' },
    // «Меланома» — стандартный заголовок онко/дермато-книг: прямое
    // попадание + тест ранжирования между несколькими меланомными главами
    // (кожная против оральной/глазной — прогнозы разные): локализационный
    // квалификатор «кожи» и intent «прогноз» должны отстроить выдачу.
    { id: 'hdir-5', query: 'меланома кожи собак прогноз', category: 'heading-direct' },
    // «Эозинофильная гранулема» — стандартная глава дерматологии кошек:
    // ед/мн-морфология «гранулема» против книжных «гранулемы»/«комплекс
    // эозинофильной гранулемы» (семейство hdir-3); видовая привязка
    // «кошек» — усиливающий сигнал, не исключающий.
    { id: 'hdir-6', query: 'эозинофильная гранулема кошек', category: 'heading-direct' },
    // Книжный заголовок — «Инфекционный ринотрахеит» (герпесвирус кошек):
    // тест прилагательного-синонима «вирусный» против «инфекционный»
    // (словарь псевдонимов при прямом попадании); вид не назван — видовая
    // импликация через нозологию; intent «диагностика».
    { id: 'hdir-7', query: 'вирусный ринотрахеит диагностика', category: 'heading-direct' },
    // ── Редкий без заголовка (расширенный пасс + domain) ──
    // Одиночный редкий морфологический термин — канонический кейс
    // domain-scoped под-пасса (запрос одной лексемой; редкость →
    // родительский домен «морфология крови»).
    { id: 'rare-1', query: 'акантоциты', category: 'rare-no-heading' },
    // Тот же термин + квалификатор: акантоциты почти наверняка НЕ в заголовках,
    // а в теле глав морфологии эритроцитов — расширенный пасс + верификация.
    { id: 'rare-2', query: 'акантоциты морфология', category: 'rare-no-heading' },
    // Редкая костная патология + вид + intent: если заголовка нет — полный
    // маршрут (родитель «дисплазия»/«костные заболевания» → глава → тело).
    { id: 'rare-3', query: 'фиброзная дисплазия кошки диагностика', category: 'rare-no-heading' },
    // Составной редкий синдром: отдельной главы почти наверняка нет — живёт
    // в телах глав «паранеопластические синдромы»/дермато-онко. Канонический
    // кейс расширенного пасса: две редкие лексемы в одном термине + двойной
    // домен-кандидат (онко через «паранеопласт-», дермато через «алопеция»)
    // — тест домен-приоритизации.
    { id: 'rare-4', query: 'паранеопластическая алопеция', category: 'rare-no-heading' },
    // ── Сочетание частых (L2 co-occurrence) ──
    // Частые эндокринные термины: значение даёт сочетание «кушинга +
    // диагностика + собак» на одной странице/в одном окне главы.
    { id: 'comb-1', query: 'синдром кушинга диагностика у собак', category: 'common-combination' },
    // Частый препарат + дозировка + вид: сила — в co-page таблицы доз
    // (формуляр), не в одиночном заголовке.
    { id: 'comb-2', query: 'дозировка преднизолона у кошки', category: 'common-combination' },
    // Частые термины (цистит/кошек/терапия) — значение в co-occurrence.
    // Квалификатор «бактериальный» должен отстроить от идиопатического
    // (FIC), доминирующего у кошек; intent «терапия» → главы терапии,
    // не общие описания нозологии.
    { id: 'comb-3', query: 'бактериальный цистит кошек терапия', category: 'common-combination' },
    // Симптом-first запрос — архетип «начинается с симптома, а не с
    // нозологии». «Одышка» — частый симптом-термин; «причина» —
    // коллоквиальный аналог книжного «дифференциальная диагностика»:
    // ожидание — кардио/респираторные дифференциальные главы, не отдельная
    // нозология.
    { id: 'comb-4', query: 'одышка причина у собак', category: 'common-combination' },
    // Справочный архетип: коллоквиальное «норма» против книжных «нормальные
    // значения»/«референсные значения» — тест словаря псевдонимов/тематических
    // тегов на сверхчастотном «температура»: лидер должен быть справочной
    // таблицей норм, а не любой страницей со словом «температура».
    { id: 'comb-5', query: 'норма температуры кошки', category: 'common-combination' },
    // ── Билингва (evidence per-concept) ──
    // Производная запись: англоязычный двойник rare-2 — направление en→ru +
    // вариантное объединение «акантоциты»/acanthocytes. Направление ru→en против
    // непереведённых книг уже тестируется rare-запросами через индекс
    // переводов. Строку можно удалить, если en-запросы не нужны.
    { id: 'bil-1', query: 'acanthocytes morphology', category: 'bilingual' },
    // ── Domain-специфика (domainBoost без исключения) ──
    // Редкая онко-патология: домен «онкология» должен поднять онкокнигу
    // вперёд (boost + тег, НЕ исключение остальных) + intent прогноза.
    { id: 'dom-1', query: 'плазмоцитома собак прогноз', category: 'domain-specific' },
    // Третий вид в наборе (кроме него — только собаки/кошки): саркоид — самая
    // частая опухоль кожи лошадей, в корпусе мелких домашних животных —
    // редкость. Тест видового роутинга «лошадей» → конные книги (boost +
    // тег, НЕ исключение — параллель dom-1); intent-лексемы нет — чисто
    // видовой сигнал.
    { id: 'dom-2', query: 'саркоид лошадей', category: 'domain-specific' },
    // ── Kind-intent (intent + book-first) ──
    // Производная запись: тема пользователя + явный intent «статья» (детектор
    // kind-intent смотрит на лексему «статья» в запросе). Строку можно удалить.
    { id: 'kind-1', query: 'статья об атопическом дерматите', category: 'kind-intent' },
    // ── Edge (устойчивость) ──
    { id: 'edge-empty', query: '', category: 'edge' },
    // Производная запись: одиночный частый термин: ожидание >20 кандидатов →
    // работа очереди L0 (порог пирамиды верификации). Производная от comb-2.
    { id: 'edge-single', query: 'преднизолон', category: 'edge' },
    // «Алопеция X»: латинская буква X как отдельный токен — устойчивость
    // токенизации/терминизации (X не должен ни убить запрос, ни стать шумом).
    { id: 'edge-x', query: 'алопеция x породы', category: 'edge' },
    // force-семантика (полный обход, superset) на редком запросе пользователя.
    { id: 'edge-forcebody', query: 'акантоциты морфология', category: 'edge', opts: { forceBodySearch: true } },
    { id: 'edge-forcelib', query: 'синдром кушинга диагностика у собак', category: 'edge', opts: { forceLibraryMode: true } },
    { id: 'edge-tfile', query: '', category: 'edge', requires: 'tfile' },
    { id: 'edge-untranslated', query: '', category: 'edge', requires: 'untranslated' },
    // ── Якорные (запросы пользователя + якорная заметка из golden-config) ──
    // Релевантная заметка должна УСИЛИТЬ позиции, нерелевантная — не сместить.
    { id: 'anch-rel-1', query: 'акантоциты морфология', category: 'anchored', requires: 'anchor-relevant' },
    { id: 'anch-rel-2', query: 'синдром кушинга диагностика у собак', category: 'anchored', requires: 'anchor-relevant' },
    { id: 'anch-rel-3', query: 'дозировка преднизолона у кошки', category: 'anchored', requires: 'anchor-relevant' },
    { id: 'anch-irr-1', query: 'акантоциты морфология', category: 'anchored', requires: 'anchor-irrelevant' },
    { id: 'anch-irr-2', query: 'синдром кушинга диагностика у собак', category: 'anchored', requires: 'anchor-irrelevant' },
    { id: 'anch-irr-3', query: 'дозировка преднизолона у кошки', category: 'anchored', requires: 'anchor-irrelevant' },
    // ── [TASK 17] Deep-движок: запросы владельца Н1–Н7 (Task 13-b, эмуляция
    // sim_overhaul_launch.py) ──
    // Собираются командой «Librarian: Golden deep engine run (dev)»
    // (GoldenRunner.runDeepEngine): прогон через gatherDeep с принудительно
    // включённым deepSearchConcentrationMode (поисковик v6 + CD/G-полка) и
    // диагностикой границ глав (TASK 16 F1–F6): спэны записей полки,
    // availablePages курсора против окна [chapterFrom..chapterTo],
    // whole-book-подозрения. Эталонные топы (эмуляция Task 13-b):
    //   Н1 CH35 Dog IMHA (SCHALM) → Н3 HEMATOPATH/VETHEMA Ch45 →
    //   Н5 SKIN Ch5 Spongiotic/Ch16 Pustular → Н6 OCULAR #1 →
    //   Н7 LYMPHOMA→HEMATOPATH; Н2 — ограничение корпуса (ETTINGER без
    //   переводов); Н4 — фиброаденома (Mammary, BSAVA/Pathologic).
    { id: 'deep-1', query: 'АИГА терапия', category: 'deep-concentration', opts: { deepMode: true } },
    { id: 'deep-2', query: 'панлейкопения диагностика ПЦР', category: 'deep-concentration', opts: { deepMode: true } },
    { id: 'deep-3', query: 'медулла лимфатического узла плазматические клетки', category: 'deep-concentration', opts: { deepMode: true } },
    { id: 'deep-4', query: 'фиброаденома морфологическая картина', category: 'deep-concentration', opts: { deepMode: true } },
    { id: 'deep-5', query: 'спонгиоз, фолликулярные пустулы, морда', category: 'deep-concentration', opts: { deepMode: true } },
    { id: 'deep-6', query: 'глаукома морфологическая картина', category: 'deep-concentration', opts: { deepMode: true } },
    { id: 'deep-7', query: 'центробласты', category: 'deep-concentration', opts: { deepMode: true } },
];

// ── Типы снапшотов/отчёта ──────────────────────────────────────────────────

/** Снапшот ОДНОГО запроса ОДНОГО прогона (сериализуется в baseline-*.json). */
export interface GoldenSnapshotEntry {
    id: string;
    query: string;
    category: GoldenCategory;
    opts: Record<string, unknown>;
    /** Латентность всего gather() (мс). НЕ участвует в сравнении детерминизма. */
    ms: number;
    source: string;
    searchPath?: string;
    navStatus?: string;
    error?: string;
    hits: Array<{
        heading: string;
        noteName: string;
        filePath: string;
        source: string;
        pdfPage?: number;
        textChars: number;
        /** Превью текста — детерминизм-сигнал уровня выдачи. */
        textPreview: string;
    }>;
    alternativesCount: number;
    alternatives: Array<{ book: string; why: string }>;
    shelf?: Array<{
        heading: string;
        bookName: string;
        score: number;
        page?: number;
        hasTranslation?: boolean;
        isTopMatch?: boolean;
    }>;
    /** Трейс (не в прогоне trace-off). */
    trace?: QueryTrace;
}

/** Ручная разметка релевантности (golden-markup.json). */
export interface GoldenMarkup {
    /**
     * Шаблон релевантности — подстрока (lowercase) в heading ИЛИ noteName хита.
     * Пример: { "hdir-1": { "relevant": ["Гипотиреоз"] } }.
     * Пустой массив / отсутствие id — метрики по запросу не считаются.
     */
    queries: Record<string, { relevant: string[] }>;
}

/** Ручная конфигурация golden-набора (golden-config.json). */
export interface GoldenConfig {
    /** Путь заметки-якоря, РЕЛЕВАНТНОЙ якорным запросам (anch-rel-*). */
    anchorRelevantPath: string;
    /** Путь заметки-якоря, НЕрелевантной (anch-irr-*). */
    anchorIrrelevantPath: string;
    /** Путь заметки для TFile-режима (edge-tfile). */
    tfileModePath: string;
    /** Запрос, ожидающий хит по непереведённой книге (edge-untranslated). */
    untranslatedBookQuery: string;
}

const DEFAULT_GOLDEN_CONFIG: GoldenConfig = {
    anchorRelevantPath: '',
    anchorIrrelevantPath: '',
    tfileModePath: '',
    untranslatedBookQuery: '',
};

// ── Runner ─────────────────────────────────────────────────────────────────

/**
 * Прогонщик golden-набора. Dev-инструмент; создаётся dev-командами main.ts
 * («Librarian: Golden baseline run (dev)» и соседние) и живёт один запуск.
 */
export class GoldenRunner {
    private readonly goldenDir = '.library-golden';

    constructor(private plugin: NoteAIAssistantPlugin) {}

    /** Run the public diagnostic batch in the explicitly selected search mode. */
    async runBaseline(runs = 1, mode: 'standard' | 'deep' = 'standard'): Promise<string> {
        return runGoldenBatch(this.plugin, runs, mode);
    }

    /** Historical regression suite, retained for explicit developer use. */
    async runLegacyBaseline(runs = 3): Promise<string> {
        if (runs < 2) runs = 2; // детерминизм требует ≥2 прогонов
        const retriever: LibraryRetriever = this.plugin.libraryRetriever;  // измерительный контур — полный тип (harness, не потребитель)
        if (!retriever?.gather) {
            throw new Error('libraryRetriever недоступен (плагин не инициализирован?)');
        }

        const settings = resolveSearchEngineSettings((this.plugin as any).settings);
        const markup = await this.loadMarkup();
        const config = await this.loadConfig();

        // Разрешение запросов: подстановка путей из конфига + пропуск ненастроенных.
        const { queries, skipped } = this.resolveQueries(config);

        const runsSnapshots: GoldenSnapshotEntry[][] = [];
        for (let r = 0; r < runs; r++) {
            const entries: GoldenSnapshotEntry[] = [];
            for (const q of queries) {
                const entry = await this.runOne(retriever, q, config, true);
                entries.push(entry);
                // Мягкая пауза между запросами: меньше интерференции фоновых
                // задач (sweep, chapterMapInBackground) между прогонами.
                await sleep(50);
            }
            runsSnapshots.push(entries);
        }

        // Трейс-инвариант: прогон без collectTrace — уровень бандла обязан
        // совпасть с последним traced-прогоном. Снапшоты сохраняются в baseline
        // для оффлайн-перепроверки без повторного прогона.
        const traceOff = await this.runTraceOffCheck(retriever, queries, config, runsSnapshots[runsSnapshots.length - 1]);
        const traceOffCheck = traceOff.check;

        // Детерминизм: сравнение снапшотов БЕЗ латентности и БЕЗ таймингов стадий.
        const determinism = compareRuns(runsSnapshots);

        // Метрики.
        const metrics = computeMetrics(runsSnapshots, markup);

        const ts = timestampForFile();
        const baselinePath = `${this.goldenDir}/baseline-${ts}.json`;
        const reportPath = `${this.goldenDir}/report-${ts}.json`;

        const baseline = {
            kind: 'golden-baseline',
            createdAt: new Date().toISOString(),
            runs,
            queryCount: queries.length,
            settings,
            runsSnapshots,
            // trace-off снапшоты — оффлайн-перепроверка инварианта без прогона
            traceOffSnapshots: traceOff.snapshots,
        };
        const report = {
            kind: 'golden-report',
            createdAt: new Date().toISOString(),
            runs,
            queryCount: queries.length,
            skipped,
            determinism,
            traceOffCheck,
            metrics,
            settings,
            files: { baseline: baselinePath },
        };

        await this.ensureDir();
        await this.plugin.app.vault.adapter.write(baselinePath, JSON.stringify(baseline, null, 2));
        await this.plugin.app.vault.adapter.write(reportPath, JSON.stringify(report, null, 2));

        const summary = [
            `Golden baseline: ${queries.length} запросов × ${runs} прогона`,
            skipped.length > 0 ? `пропущено: ${skipped.length} (см. отчёт)` : '',
            `детерминизм: ${determinism.stable ? 'СТАБИЛЬНО' : `НЕСТАБИЛЬНО (${determinism.unstableQueries.length} запросов)`}`,
            traceOffCheck.performed
                ? `трейс-инвариант: ${traceOffCheck.identical ? 'OK' : `НАРУШЕН (${traceOffCheck.differing.length})`}`
                : 'трейс-инвариант: пропущен',
            metrics.relevance
                ? `MRR@5=${metrics.relevance.mrrAt5.toFixed(3)} Recall@10=${metrics.relevance.recallAt10.toFixed(3)} (${metrics.relevance.queriesWithMarkup} размечено)`
                : 'MRR@5/Recall@10: разметка пуста (golden-markup.json)',
            // Датчик шкалы: кандидаты — гейт (0 нарушений), полка —
            // информационно (deep-путь бустит скор поверх нормализации).
            metrics.scaleCheck
                ? `шкала [0.01,100]: кандидаты ${metrics.scaleCheck.candidateScores.violations === 0 ? 'OK' : `НАРУШЕНО (${metrics.scaleCheck.candidateScores.violations})`} / полка ${metrics.scaleCheck.shelfScores.violations} наруш. (информ.)`
                : '',
            `p50=${metrics.latency.overall.p50.toFixed(0)}мс p95=${metrics.latency.overall.p95.toFixed(0)}мс`,
        ].filter(Boolean).join(' | ');
        console.log(`[GoldenRunner] ${summary}`);
        new Notice(`📊 ${summary}\nОтчёт: ${reportPath}`, 10000);

        return reportPath;
    }

    // ── Прогон одного запроса ───────────────────────────────────────────────

    /**
     * Калибровка констант по логам golden: перебор λ/μ/ν
     * (inChapterLambda/Mu/Nu) по сетке, каждый прогон — traced-run
     * golden-набора с override настроек. Отчёт: таблица (λ, μ, ν) →
     * { MRR@5, Recall@10, p95 } → выбор лучшей точки.
     * Остальные константы (α/β, CAP-ы, пороги) — тем же паттерном
     * (расширить SWEEP_GRID). Каждая константа — sweep с отчётом,
     * не «подбор на глаз».
     */
    async runWeightSweep(): Promise<string> {
        const retriever: LibraryRetriever = this.plugin.libraryRetriever;  // измерительный контур — полный тип (harness, не потребитель)
        if (!retriever?.gather) {
            throw new Error('libraryRetriever недоступен (плагин не инициализирован?)');
        }
        const markup = await this.loadMarkup();
        const config = await this.loadConfig();
        const { queries } = this.resolveQueries(config);
        if (queries.length === 0) {
            throw new Error('golden-config.json не настроен (пути якорей/TFile) — см. инструкцию в отчёте baseline');
        }

        // Сетка вокруг дефолтов λ=0.6/μ=0.3/ν=0.2 (DEFAULT_SEARCH_ENGINE_SETTINGS).
        const GRID: Array<{ l: number; m: number; n: number }> = [];
        for (const l of [0.3, 0.6, 0.9, 1.2]) {
            for (const m of [0.15, 0.3, 0.5]) {
                for (const n of [0.1, 0.2, 0.4]) {
                    GRID.push({ l, m, n });
                }
            }
        }

        const base = resolveSearchEngineSettings((this.plugin as any).settings);
        const results: Array<{ l: number; m: number; n: number; mrr: number; recall: number; p95: number; runs: number }> = [];
        DebugLogger.lib?.info?.('[Ф8] weight sweep: старт', { points: GRID.length, queries: queries.length });

        for (const point of GRID) {
            // Override через настройки (снапшот на старте запроса читает их
            // честно) — восстанавливаем после точки.
            const snapshot = JSON.parse(JSON.stringify((this.plugin as any).settings?.searchEngine ?? {}));
            try {
                (this.plugin as any).settings.searchEngine = {
                    ...base, inChapterLambda: point.l, inChapterMu: point.m, inChapterNu: point.n,
                };
                // Метрики — тот же паттерн-матчинг, что в computeMetrics
                // (patterns из markup → MRR@5/Recall@10 по порядку полки).
                const aggregates: { mrr: number; recall: number; p95: number }[] = [];
                for (const q of queries) {
                    const relevant = markup.queries[q.id]?.relevant;
                    if (!Array.isArray(relevant) || relevant.length === 0) continue;
                    const t0 = Date.now();
                    // deferredExtendedPass: false — фоновая мутация полки
                    // недетерминирована по таймингам, в sweep-замер не входит.
                    const bundle = await retriever.gather(q.query, { deepMode: true, collectTrace: true, deferredExtendedPass: false, cancellationKey: 'golden-runner' });
                    const ms = Date.now() - t0;
                    const shelf: Array<{ heading: string; bookName: string }> =
                        (bundle?.cursor?.shelf ?? []).map((s: any) => ({
                            heading: String(s.heading ?? ''), bookName: String(s.bookName ?? ''),
                        }));
                    const patterns = relevant.map(p => p.toLowerCase()).filter(p => p.length > 0);
                    const isRelevant = (h: { heading: string; bookName: string }) =>
                        patterns.some(p => h.heading.toLowerCase().includes(p) || h.bookName.toLowerCase().includes(p));
                    const firstIdx = shelf.findIndex(isRelevant);
                    const mrr = firstIdx >= 0 && firstIdx < 5 ? 1 / (firstIdx + 1) : 0;
                    const top10 = shelf.slice(0, 10);
                    const found = patterns.filter(p =>
                        top10.some(h => h.heading.toLowerCase().includes(p) || h.bookName.toLowerCase().includes(p)));
                    aggregates.push({
                        mrr,
                        recall: patterns.length > 0 ? found.length / patterns.length : 0,
                        p95: ms,
                    });
                }
                if (aggregates.length === 0) continue; // нет разметки — точка пропускается
                results.push({
                    l: point.l, m: point.m, n: point.n,
                    mrr: aggregates.reduce((a, x) => a + x.mrr, 0) / Math.max(1, aggregates.length),
                    recall: aggregates.reduce((a, x) => a + x.recall, 0) / Math.max(1, aggregates.length),
                    p95: Math.max(...aggregates.map(x => x.p95), 0),
                    runs: aggregates.length,
                });
            } finally {
                (this.plugin as any).settings.searchEngine = snapshot;
            }
        }

        results.sort((a, b) => (b.mrr + b.recall) - (a.mrr + a.recall));
        const report = {
            kind: 'search-engine-v2-phase8-weight-sweep',
            generatedAt: new Date().toISOString(),
            grid: GRID.length,
            best: results[0] ?? null,
            points: results,
            note: 'Sweep меняет ДЕФОЛТЫ в DEFAULT_SEARCH_ENGINE_SETTINGS (Док. 5, Часть IV), не код. p95 — информативно (качество > скорости до Ф8+).',
        };
        const reportPath = `${this.goldenDir}/sweep-${Date.now()}.json`;
        await this.ensureDir();
        await this.plugin.app.vault.adapter.write(reportPath, JSON.stringify(report, null, 2));
        DebugLogger.lib?.info?.('[Ф8] weight sweep: отчёт записан', { path: reportPath, best: results[0] ?? null });
        return reportPath;
    }

    // ── [TASK 17 — запрос владельца] Deep-движок ────────────────────────────

    /**
     * Прогон deep-запросов golden-набора (категория 'deep-concentration':
     * Н1–Н7 из Task 13-b) через DEEP-движок с принудительно включённым
     * концентрационным режимом (deepSearchConcentrationMode: поисковик v6 +
     * CD/G-полка + L-главы).
     *
     * Семантика:
     *   - настройки переопределяются НА ВРЕМЯ прогона и восстанавливаются
     *     после (паттерн runWeightSweep/runModeLattice — harness, не прод);
     *   - каждый запрос: gather(input, { deepMode: true, collectTrace: true,
     *     deferredExtendedPass: false }) — детерминизм-семантика G0;
     *   - снапшот полки несёт ГРАНИЦЫ ГЛАВ (pageFrom/pageTo/спэн, cdScore,
     *     chapterTitle, pageHits) — прямая живая верификация фиксов TASK 16
     *     (F1: уровни глав; F2: availablePages курсора = окно главы;
     *     F4: без whole-book псевдо-глав);
     *   - whole-book-подозрения: спэн записи > 60 стр. / availablePages
     *     курсора > 60 — маркеры регрессии C-1/C-2/H-2.
     *
     * @returns путь к отчёту .library-golden/deep-<ts>.json.
     */
    async runDeepEngine(o?: { runs?: number }): Promise<string> {
        const retriever: LibraryRetriever = this.plugin.libraryRetriever;  // измерительный контур — полный тип (harness, не потребитель)
        if (!retriever?.gather) {
            throw new Error('libraryRetriever недоступен (плагин не инициализирован?)');
        }
        const runs = Math.max(1, o?.runs ?? 1);

        const config = await this.loadConfig();
        const { queries: all } = this.resolveQueries(config);
        const queries = all.filter(q => q.opts?.deepMode === true);
        if (queries.length === 0) {
            throw new Error('deep-запросы не найдены в GOLDEN_QUERIES (категория deep-concentration)');
        }

        // Статус кеша v6 в отчёт (концентрация без v6-кеша деградирует на
        // линейный движок — без cdScore/G).
        const cacheStatus = (() => {
            try {
                const cache = (this.plugin as any).bodySearchCache;
                const st = cache && typeof cache.getStatus === 'function' ? cache.getStatus() : null;
                return st ? {
                    enabled: (this.plugin as any).settings?.bodySearchCacheEnabled !== false,
                    ready: st.ready === true,
                    filesCount: st.filesCount,
                    sizeBytes: st.sizeBytes,
                } : null;
            } catch { return null; }
        })();

        // Override на время прогона: концентрационный режим ON (снапшот
        // настроек восстанавливается в finally — паттерн runWeightSweep).
        const settingsAny = (this.plugin as any).settings;
        if (!settingsAny || typeof settingsAny !== 'object') {
            throw new Error('settings плагина недоступны — deep-прогон не может включить концентрационный режим');
        }
        const rawSnapshot = JSON.parse(JSON.stringify(settingsAny.searchEngine ?? {}));
        const base = resolveSearchEngineSettings(settingsAny);

        const runsEntries: DeepGoldenEntry[][] = [];
        try {
            settingsAny.searchEngine = { ...base, deepSearchConcentrationMode: true };
            for (let r = 0; r < runs; r++) {
                const entries: DeepGoldenEntry[] = [];
                for (const q of queries) {
                    entries.push(await this.runDeepOne(retriever, q));
                    await sleep(50);
                }
                runsEntries.push(entries);
            }
        } finally {
            settingsAny.searchEngine = rawSnapshot;
        }

        // Сводка: топ-1 каждого запроса последнего прогона + подозрения.
        const last = runsEntries[runsEntries.length - 1];
        const topLine = (e: DeepGoldenEntry): string =>
            `${e.id}: ${e.error ? 'ОШИБКА' : (e.shelf[0] ? `${e.shelf[0].bookName.slice(0, 30)} / ${e.shelf[0].heading.slice(0, 40)}` : 'пусто')}`;
        const suspectsTotal = last.reduce((s, e) => s + e.wholeBookSuspects.length, 0);

        const report = {
            kind: 'golden-deep-engine',
            createdAt: new Date().toISOString(),
            runs,
            queryCount: queries.length,
            forcedSettings: { deepSearchConcentrationMode: true, deepMode: true },
            restoredSettings: resolveSearchEngineSettings(settingsAny),
            bodySearchCache: cacheStatus,
            entries: runsEntries,
            summary: {
                tops: last.map(topLine),
                wholeBookSuspects: suspectsTotal,
                note: 'спэны >60 стр. / availablePages >60 — маркеры регрессии C-1/C-2/H-2 (TASK 16); эталоны Task 13-b — см. докблок deep-запросов в GOLDEN_QUERIES',
            },
        };
        const reportPath = `${this.goldenDir}/deep-${timestampForFile()}.json`;
        await this.ensureDir();
        await this.plugin.app.vault.adapter.write(reportPath, JSON.stringify(report, null, 2));

        const summary = [
            `Deep engine: ${queries.length} запросов × ${runs} прогон(а), концентрация ON`,
            cacheStatus && cacheStatus.enabled === false ? '⚠ кеш body-поиска OFF — концентрация деградирует' : '',
            `whole-book-подозрений: ${suspectsTotal}`,
            `Отчёт: ${reportPath}`,
        ].filter(Boolean).join(' | ');
        console.log(`[GoldenRunner] ${summary}`);
        new Notice(`🔬 ${summary}`, 10000);
        return reportPath;
    }

    /** Один deep-запрос: gather через deep-движок + границы глав в снапшот. */
    private async runDeepOne(retriever: any, q: ResolvedGoldenQuery): Promise<DeepGoldenEntry> {
        const t0 = performance.now();
        let bundle: any = null;
        let error: string | undefined;
        try {
            bundle = await retriever.gather(q.input, {
                ...(q.opts ?? {}),
                deepMode: true,
                collectTrace: true,
                deferredExtendedPass: false,
                cancellationKey: 'golden-runner',
            });
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        }
        const ms = Math.round((performance.now() - t0) * 1000) / 1000;
        const b = bundle ?? {};

        const cursor = b.cursor;
        const shelf = Array.isArray(cursor?.shelf) ? cursor.shelf : [];
        const entry: DeepGoldenEntry = {
            id: q.id,
            query: q.query,
            ms,
            error,
            source: String(b.source ?? 'none'),
            searchPath: b.searchPath,
            hitsCount: Array.isArray(b.hits) ? b.hits.length : 0,
            cursor: cursor ? {
                chapterFrom: cursor.chapterFrom,
                chapterTo: cursor.chapterTo,
                currentPage: cursor.currentPage,
                availablePagesCount: Array.isArray(cursor.availablePages) ? cursor.availablePages.length : 0,
                hasMoreInBook: cursor.hasMoreInBook === true,
            } : undefined,
            shelf: shelf.map((s: any) => ({
                heading: String(s.heading ?? ''),
                bookName: String(s.bookName ?? ''),
                score: typeof s.score === 'number' ? Math.round(s.score * 1000) / 1000 : -1,
                page: typeof s.page === 'number' ? s.page : undefined,
                pageFrom: typeof s.pageFrom === 'number' ? s.pageFrom : undefined,
                pageTo: typeof s.pageTo === 'number' ? s.pageTo : undefined,
                span: (typeof s.pageFrom === 'number' && typeof s.pageTo === 'number')
                    ? s.pageTo - s.pageFrom : undefined,
                cdScore: typeof s.cdScore === 'number' ? Math.round(s.cdScore * 1000) / 1000 : undefined,
                chapterTitle: typeof s.chapterTitle === 'string' ? s.chapterTitle : undefined,
                isReferences: s.isReferences === true ? true : undefined,
                pageHits: typeof s.pageHits === 'number' ? s.pageHits : undefined,
            })),
            wholeBookSuspects: [],
        };

        // [TASK 16] Диагностика границ: спэн записи > 60 стр. (C-1/H-2) и
        // availablePages курсора > 60 при «узкой» главе (C-2).
        for (const s of entry.shelf) {
            if (typeof s.span === 'number' && s.span > 60) {
                entry.wholeBookSuspects.push(
                    `shelf ${s.heading.slice(0, 40)}: спэн ${s.span} стр.`,
                );
            }
        }
        if (entry.cursor && entry.cursor.availablePagesCount > 60
            && (entry.cursor.chapterTo - entry.cursor.chapterFrom) <= 60) {
            entry.wholeBookSuspects.push(
                `cursor: availablePages=${entry.cursor.availablePagesCount} при главе [${entry.cursor.chapterFrom}..${entry.cursor.chapterTo}]`,
            );
        }
        return entry;
    }

    // ── Golden-решётка режимов ─────────────────────────────────────────────

    /**
     * Решётка режимов: 3 входа (gather / continue / in-chapter) × cache on/off ×
     * warm/cold = 12 ячеек + deferred-фантом-чек (фоновый раунд родителей не
     * должен писать счётчики в трейс параллельного запроса).
     *
     * Это КАРТА режимов, а не ворота: отчёт содержит снапшоты всех ячеек
     * (stableKey на запись — для оффлайн-диффа двух прогонов решётки);
     * детерминизм-ворота остаются в runLegacyBaseline (3× прогоны).
     *
     * Определения осей:
     *   - cache on/off — settings.bodySearchCacheEnabled (выбор body-движка:
     *     BM25-кэш против линейного скана);
     *   - warm — прогрев-прогон перед замером; cold — публичные инвалидаторы
     *     ретривера (chapter text / classifier / domain chapters). Кеши без
     *     публичной инвалидации (kind/kindContent/pdfBinaryPage/pdfResolve)
     *     остаются тёплыми: режим-вектор (trace.mode.caches) честно
     *     это показывает — «холодный» прогон холоден лишь частично.
     */
    async runModeLattice(o?: { maxQueries?: number }): Promise<string> {
        const retriever: LibraryRetriever = this.plugin.libraryRetriever;  // измерительный контур — полный тип (harness, не потребитель)
        if (!retriever?.gather) {
            throw new Error('libraryRetriever недоступен (плагин не инициализирован?)');
        }
        const config = await this.loadConfig();
        const { queries } = this.resolveQueries(config);
        // Ядро решётки: непустые запросы (edge-empty/tfile/untranslated не несут
        // режима; anchored требуют якорь — отдельная ось, не решётка входов).
        let core = queries.filter(q => typeof q.input === 'string' && q.query.trim().length > 0 && !q.anchorFile);
        if (o?.maxQueries && o.maxQueries > 0) core = core.slice(0, o.maxQueries);
        if (core.length === 0) {
            throw new Error('golden-набор пуст: настройте GOLDEN_QUERIES / golden-config.json');
        }

        const settingsAny = (this.plugin as any).settings;
        if (!settingsAny || typeof settingsAny !== 'object') {
            throw new Error('settings плагина недоступны — ось cache on/off решётки не может переключаться');
        }
        const bodyCacheBase = settingsAny.bodySearchCacheEnabled;

        const cells: LatticeCell[] = [];
        try {
            for (const entry of ['gather', 'continue', 'in-chapter'] as const) {
                for (const cacheOn of [true, false]) {
                    for (const warm of [true, false]) {
                        settingsAny.bodySearchCacheEnabled = cacheOn;
                        cells.push(await this.runLatticeCell(retriever, core, entry, cacheOn, warm));
                        await sleep(50);
                    }
                }
            }
        } finally {
            settingsAny.bodySearchCacheEnabled = bodyCacheBase;
        }

        const deferredPhantomCheck = await this.runDeferredPhantomCheck(retriever, core);

        const report = {
            kind: 'golden-mode-lattice',
            generatedAt: new Date().toISOString(),
            queryCount: core.length,
            cells,
            deferredPhantomCheck,
            settings: resolveSearchEngineSettings((this.plugin as any).settings),
            notes: [
                'T1-решётка кросс-чека §8.2: 3 входа × cache × warm/cold; карта режимов, не ворота.',
                'cold = публичные инвалидаторы (chapter/classifier/domain); kind/kindContent/pdfBinaryPage/pdfResolve не инвалидируются (R-1/R-2) — см. trace.mode.caches.',
                'stableKey — поведение записи без латентности и режим-вектора: дифф двух прогонов решётки показывает дрейф режимов.',
                'deferredPhantomCheck — проверка U-8-фикса (Э0.4): фоновый раунд родителей не должен менять трейс следующего запроса.',
            ],
        };
        const reportPath = `${this.goldenDir}/lattice-${timestampForFile()}.json`;
        await this.ensureDir();
        await this.plugin.app.vault.adapter.write(reportPath, JSON.stringify(report, null, 2));
        const summary = [
            `Mode lattice: ${cells.length} ячеек × ${core.length} запросов`,
            `пропущено: ${cells.reduce((s, c) => s + c.skipped.length, 0)}`,
            `deferred-фантом-чек: ${deferredPhantomCheck.performed ? (deferredPhantomCheck.phantomFree ? 'ЧИСТО' : 'ФАНТОМЫ (U-8 не закрыт)') : 'пропущен'}`,
        ].join(' | ');
        console.log(`[GoldenRunner] ${summary}`);
        new Notice(`🧭 ${summary}\nОтчёт: ${reportPath}`, 10000);
        return reportPath;
    }

    /** Одна ячейка решётки: прогон ядра запросов в конфигурации (entry × cache × warm). */
    private async runLatticeCell(
        retriever: any,
        queries: ResolvedGoldenQuery[],
        entry: 'gather' | 'continue' | 'in-chapter',
        cacheOn: boolean,
        warm: boolean,
    ): Promise<LatticeCell> {
        const entries: LatticeEntry[] = [];
        const skipped: Array<{ id: string; reason: string }> = [];
        for (const q of queries) {
            try {
                if (warm) {
                    // Прогрев: немеряемый прогон той же конфигурации (полный путь входа).
                    await this.runLatticeSeed(retriever, q, entry, false);
                } else {
                    this.coldInvalidate(retriever);
                }
                const r = await this.runLatticeSeed(retriever, q, entry, true);
                if (r.skipReason) skipped.push({ id: q.id, reason: r.skipReason });
                else if (r.entry) entries.push(r.entry);
                await sleep(50);
            } catch (e) {
                skipped.push({ id: q.id, reason: `ошибка: ${e instanceof Error ? e.message : String(e)}` });
            }
        }
        return { entry, cache: cacheOn ? 'on' : 'off', warm: warm ? 'warm' : 'cold', entries, skipped };
    }

    /**
     * Один прогон ячейки. measured=false — прогрев (без снапшота).
     * continue/in-chapter требуют seed-gather для курсора — он всегда без
     * трейса и в замер ячейки не входит (прогрев проходит полный путь входа).
     */
    private async runLatticeSeed(
        retriever: any,
        q: ResolvedGoldenQuery,
        entry: 'gather' | 'continue' | 'in-chapter',
        measured: boolean,
    ): Promise<{ entry?: LatticeEntry; skipReason?: string }> {
        const t0 = measured ? performance.now() : 0;

        if (entry === 'gather') {
            const bundle = await retriever.gather(q.input, { collectTrace: measured, deferredExtendedPass: false, cancellationKey: 'golden-runner' });
            if (!measured) return {};
            return { entry: this.latticeEntryFromBundle(q, 'gather', bundle, t0) };
        }

        // continue / in-chapter: seed-gather берёт курсор
        const seed = await retriever.gather(q.input, { collectTrace: false, deferredExtendedPass: false, cancellationKey: 'golden-runner' });
        const cursor = seed?.cursor;
        if (!cursor) return { skipReason: 'seed-gather не вернул курсор' };

        if (entry === 'continue') {
            const bundle = await retriever.gather(q.input, {
                collectTrace: measured, deferredExtendedPass: false,
                cancellationKey: 'golden-runner',
                cursor, deep: { direction: 1 },
            });
            if (!measured) return {};
            return { entry: this.latticeEntryFromBundle(q, 'continue', bundle, t0) };
        }

        // in-chapter: доступны страницы → BM25-поиск внутри главы
        if (!cursor.availablePages || cursor.availablePages.length === 0) {
            return { skipReason: 'курсор без availablePages' };
        }
        if (typeof retriever.searchWithinChapter !== 'function') {
            return { skipReason: 'searchWithinChapter недоступен' };
        }
        const res = await retriever.searchWithinChapter(cursor, q.query, { collectTrace: measured });
        if (!measured) return {};
        const e: LatticeEntry = {
            id: q.id, query: q.query, entry,
            ms: Math.round((performance.now() - t0) * 1000) / 1000,
            source: 'in-chapter', searchPath: 'in-chapter',
            hitsCount: 0, shelfCount: 0,
            inChapter: {
                found: res?.found === true,
                page: typeof res?.page === 'number' ? res.page : undefined,
                allMatchingPages: Array.isArray(res?.allMatchingPages) ? res.allMatchingPages.slice(0, 20) : undefined,
            },
            mode: retriever.lastTrace?.mode,
            stableKey: '',
        };
        e.stableKey = latticeEntryKey(e);
        return { entry: e };
    }

    /** Снапшот бандла → компактная запись решётки (легче GoldenSnapshotEntry). */
    private latticeEntryFromBundle(
        q: ResolvedGoldenQuery,
        entry: 'gather' | 'continue',
        bundle: any,
        t0: number,
    ): LatticeEntry {
        const b = bundle ?? {};
        const hits = (b.hits ?? []).map((h: any) => ({
            heading: String(h.heading ?? ''),
            noteName: String(h.noteName ?? ''),
            filePath: String(h.filePath ?? ''),
            pdfPage: typeof h.pdfPage === 'number' ? h.pdfPage : undefined,
            textChars: (h.text ?? '').length,
        }));
        const e: LatticeEntry = {
            id: q.id, query: q.query, entry,
            ms: Math.round((performance.now() - t0) * 1000) / 1000,
            source: String(b.source ?? 'none'),
            searchPath: b.searchPath,
            navStatus: b.navStatus,
            error: typeof b.error === 'string' ? b.error : undefined,
            hitsCount: hits.length,
            hits,
            shelfCount: b.cursor?.shelf?.length ?? 0,
            mode: b.trace?.mode ?? undefined,
            stableKey: '',
        };
        e.stableKey = latticeEntryKey(e);
        return e;
    }

    /** Публичные инвалидаторы ретривера (дешёвые, без дисковых ребилдов). */
    private coldInvalidate(retriever: any): void {
        try { retriever.invalidateChapterCache?.(); } catch { /* no-op */ }
        try { retriever.invalidateClassifierCache?.(); } catch { /* no-op */ }
        try { retriever.invalidateDomainChaptersCache?.(); } catch { /* no-op */ }
    }

    /**
     * Фантом-чек: фоновый раунд родителей (deferredExtendedPass: true) не
     * должен писать счётчики в трейс СЛЕДУЮЩЕГО запроса.
     *
     * Схема: (1) чистый прогон пробы B (до любых deferred-прогонов) → ключ
     * трейса B_clean; (2) ищем триггер-запрос A (deferred: true, раунд реально
     * в полёте: _activeExpansionCursorId ≠ null); (3) НЕ ждём — сразу прогон
     * B (перекрытие с фоновым раундом A); (4) ключ B_after обязан совпасть с
     * B_clean: stableSnapshotKey вырезает тайминги и режим-вектор, остаются
     * funnel/passes — именно они уязвимы к загрязнению фоновым раундом.
     */
    private async runDeferredPhantomCheck(
        retriever: any,
        queries: ResolvedGoldenQuery[],
    ): Promise<DeferredPhantomCheck> {
        const traceKey = async (q: ResolvedGoldenQuery): Promise<string | null> => {
            const bundle = await retriever.gather(q.input, { collectTrace: true, deferredExtendedPass: false, cancellationKey: 'golden-runner' });
            const trace = bundle?.trace ?? retriever.lastTrace ?? null;
            return trace ? stableSnapshotKey({ id: q.id, trace }) : null;
        };

        // (1) Проба — ДО любых deferred-прогонов (чистый воздух).
        const probe = queries[queries.length - 1];
        const cleanKey = await traceKey(probe);

        // (2) Триггер: pending-флаг + реально летящий фоновый раунд.
        let trigger: ResolvedGoldenQuery | null = null;
        for (const q of queries.slice(0, 10)) {
            if (q === probe) continue;
            const bundle = await retriever.gather(q.input, { collectTrace: true, deferredExtendedPass: true, cancellationKey: 'golden-runner' });
            const trace = bundle?.trace ?? retriever.lastTrace ?? null;
            // [FIX M2.5 / OVERHAUL] Ожидание ДО проверки, а не после:
            // _activeExpansionCursorId ставится ТОЛЬКО внутри раундов
            // (после DEFERRED_PASS_START_DELAY_MS = 1200 мс) — прежняя
            // проверка inFlight выполнялась сразу после gather(), когда раунд
            // ещё в стартовой задержке и поле undefined → фантомы физически
            // невозможны в окне проверки; sleep(1200) стоял в конце итерации
            // «для оседания». Теперь ждём стартовую задержку+запас ПЕРЕД
            // проверкой — окно совпадает с реальным полётом раунда.
            await sleep(DEFERRED_START_DELAY_WAIT_MS);
            const inFlight = (retriever as any)._activeExpansionCursorId != null;
            if (trace?.funnel?.deferredExtendedPassPending === 1 && inFlight) {
                trigger = q;
                break;
            }
        }
        if (!trigger) {
            return {
                performed: false, phantomFree: false, triggerId: null, probeId: probe.id,
                reason: 'ни один из первых 10 запросов не запустил реально летящий deferred-раунд (pending + activeExpansion); расширьте набор или проверьте настройки',
            };
        }

        // (3) Проба во время полёта фонового раунда триггера.
        await sleep(25); // раунд точно в полёте
        const afterKey = await traceKey(probe);
        await sleep(1500); // оседание — не мешает следующим инструментам

        const phantomFree = cleanKey !== null && afterKey !== null && cleanKey === afterKey;
        return {
            performed: true, phantomFree, triggerId: trigger.id, probeId: probe.id,
            reason: phantomFree
                ? 'трейс пробы идентичен до/во время фонового раунда — фантомных счётчиков нет (U-8 закрыт)'
                : 'трейс пробы ИЗМЕНИЛСЯ — счётчики фонового раунда попали в чужой трейс (U-8 НЕ закрыт)',
        };
    }

    private async runOne(
        retriever: any,
        q: ResolvedGoldenQuery,
        config: GoldenConfig,
        collectTrace: boolean,
    ): Promise<GoldenSnapshotEntry> {
        const opts: Record<string, unknown> = { ...(q.opts ?? {}), collectTrace };
        if (q.anchorFile) opts.anchorFile = q.anchorFile;
        // Синхронная семантика для детерминизма замеров: фоновая подгрузка
        // полки мутирует курсор ПОСЛЕ возврата gather — снапшоты прогонов
        // зависели бы от таймингов.
        opts.deferredExtendedPass = false;
        opts.cancellationKey = 'golden-runner';

        const t0 = performance.now();
        let bundle: LibraryBundle | null = null;
        let error: string | undefined;
        try {
            bundle = await retriever.gather(q.input, opts) as LibraryBundle;
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        }
        const ms = performance.now() - t0;

        const b = bundle ?? { note: null, hits: [], source: 'none', alternatives: [] } as LibraryBundle;
        return {
            id: q.id,
            query: q.query,
            category: q.category,
            opts: Object.keys(q.opts ?? {}).length > 0 ? (q.opts as Record<string, unknown>) : {},
            ms: Math.round(ms * 1000) / 1000,
            source: b.source ?? 'none',
            searchPath: b.searchPath,
            navStatus: b.navStatus,
            error,
            hits: (b.hits ?? []).map(h => ({
                heading: String(h.heading ?? ''),
                noteName: String(h.noteName ?? ''),
                filePath: String(h.filePath ?? ''),
                source: String(h.source ?? ''),
                pdfPage: typeof h.pdfPage === 'number' ? h.pdfPage : undefined,
                textChars: (h.text ?? '').length,
                textPreview: String(h.text ?? '').slice(0, 120),
            })),
            alternativesCount: b.alternatives?.length ?? 0,
            alternatives: (b.alternatives ?? []).slice(0, 5).map(a => ({
                // AltSource = { book, cite, why } — см. LibraryRetrieverTypes.ts.
                book: String(a.book ?? ''),
                why: String(a.why ?? ''),
            })),
            shelf: b.cursor?.shelf?.map(s => ({
                heading: String(s.heading ?? ''),
                bookName: String(s.bookName ?? ''),
                score: typeof s.score === 'number' ? s.score : -1,
                page: typeof s.page === 'number' ? s.page : undefined,
                hasTranslation: typeof s.hasTranslation === 'boolean' ? s.hasTranslation : undefined,
                isTopMatch: typeof s.isTopMatch === 'boolean' ? s.isTopMatch : undefined,
            })),
            trace: collectTrace ? (b.trace ?? retriever.lastTrace ?? undefined) : undefined,
        };
    }

    /** Трейс-инвариант: без collectTrace снапшот уровня бандла идентичен.
     *
     * Сравнение — bundleSnapshotKey (только поведенческий выход gather:
     * source/searchPath/hits/alternatives), НЕ полные записи: у traced-записи
     * в полном ключе оставался бы весь объект трейса, у trace-off записи его
     * нет — ключи были бы неравны по построению.
     *
     * Возвращает снапшоты trace-off прогона: они сохраняются в baseline-*.json
     * и позволяют перепроверить инвариант оффлайн, без повторного прогона. */
    private async runTraceOffCheck(
        retriever: any,
        queries: ResolvedGoldenQuery[],
        config: GoldenConfig,
        tracedRun: GoldenSnapshotEntry[],
    ): Promise<{ check: TraceOffCheck; snapshots: GoldenSnapshotEntry[] }> {
        // Если пользователь включил debugScoreTrace — прогон «без трейса» всё
        // равно трейсится настройкой; инвариант нельзя проверить честно.
        const settings = resolveSearchEngineSettings((this.plugin as any).settings);
        if (settings.debugScoreTrace) {
            return {
                check: {
                    performed: false,
                    identical: false,
                    differing: [],
                    note: 'пропущено: settings.searchEngine.debugScoreTrace=true (выключите для проверки инварианта)',
                },
                snapshots: [],
            };
        }
        const differing: string[] = [];
        const snapshots: GoldenSnapshotEntry[] = [];
        for (let i = 0; i < queries.length; i++) {
            const offEntry = await this.runOne(retriever, queries[i], config, false);
            snapshots.push(offEntry);
            const a = bundleSnapshotKey(offEntry);
            const b = bundleSnapshotKey(tracedRun[i]);
            if (a !== b) differing.push(queries[i].id);
            await sleep(50);
        }
        return {
            check: {
                performed: true,
                identical: differing.length === 0,
                differing,
                note: 'снапшоты уровня бандла (hits/shelf/пути) без collectTrace сравнены с последним traced-прогоном',
            },
            snapshots,
        };
    }

    // ── Разрешение запросов ─────────────────────────────────────────────────

    private resolveQueries(config: GoldenConfig): { queries: ResolvedGoldenQuery[]; skipped: Array<{ id: string; reason: string }> } {
        const queries: ResolvedGoldenQuery[] = [];
        const skipped: Array<{ id: string; reason: string }> = [];

        for (const q of GOLDEN_QUERIES) {
            const resolved: ResolvedGoldenQuery = {
                id: q.id,
                query: q.query,
                category: q.category,
                opts: q.opts,
                input: q.query,
            };

            if (q.requires === 'anchor-relevant' || q.requires === 'anchor-irrelevant') {
                const path = q.requires === 'anchor-relevant' ? config.anchorRelevantPath : config.anchorIrrelevantPath;
                const f = path ? this.plugin.app.vault.getAbstractFileByPath(path) : null;
                if (f instanceof TFile) {
                    resolved.anchorFile = f;
                } else {
                    skipped.push({ id: q.id, reason: `golden-config.json: не задан/не найден путь якоря (${q.requires})` });
                    continue;
                }
            } else if (q.requires === 'tfile') {
                const f = config.tfileModePath ? this.plugin.app.vault.getAbstractFileByPath(config.tfileModePath) : null;
                if (f instanceof TFile) {
                    resolved.input = f;
                    resolved.query = f.basename;
                } else {
                    skipped.push({ id: q.id, reason: 'golden-config.json: не задан/не найден tfileModePath' });
                    continue;
                }
            } else if (q.requires === 'untranslated') {
                if (config.untranslatedBookQuery) {
                    resolved.query = config.untranslatedBookQuery;
                    resolved.input = config.untranslatedBookQuery;
                } else {
                    skipped.push({ id: q.id, reason: 'golden-config.json: не задан untranslatedBookQuery' });
                    continue;
                }
            }

            queries.push(resolved);
        }

        return { queries, skipped };
    }

    // ── Файлы .library-golden/ ──────────────────────────────────────────────

    private async ensureDir(): Promise<void> {
        const adapter = this.plugin.app.vault.adapter;
        if (!(await adapter.exists(this.goldenDir))) {
            await adapter.mkdir(this.goldenDir);
        }
    }

    private async loadMarkup(): Promise<GoldenMarkup> {
        const path = `${this.goldenDir}/golden-markup.json`;
        await this.ensureDir();
        if (!(await this.plugin.app.vault.adapter.exists(path))) {
            // Шаблон: все id со списком комментариев.
            const template: GoldenMarkup & { _инструкция?: string } = {
                _инструкция: [
                    'Ручная разметка релевантности для MRR@5 / Recall@10.',
                    'relevant — подстроки (lowercase), которые ДОЛЖНЫ найтись в heading или noteName релевантного хита.',
                    'Пустой массив → метрики по запросу не считаются.',
                    'Пример: "hdir-1": { "relevant": ["Гипотиреоз"] }',
                ].join('\n'),
                queries: Object.fromEntries(GOLDEN_QUERIES.map(q => [q.id, { relevant: [] }])),
            };
            await this.plugin.app.vault.adapter.write(path, JSON.stringify(template, null, 2));
            return { queries: {} };
        }
        try {
            const raw = JSON.parse(await this.plugin.app.vault.adapter.read(path));
            return { queries: raw?.queries ?? {} };
        } catch {
            return { queries: {} };
        }
    }

    private async loadConfig(): Promise<GoldenConfig> {
        const path = `${this.goldenDir}/golden-config.json`;
        await this.ensureDir();
        if (!(await this.plugin.app.vault.adapter.exists(path))) {
            await this.plugin.app.vault.adapter.write(path, JSON.stringify(DEFAULT_GOLDEN_CONFIG, null, 2));
            return { ...DEFAULT_GOLDEN_CONFIG };
        }
        try {
            const raw = JSON.parse(await this.plugin.app.vault.adapter.read(path));
            return {
                anchorRelevantPath: typeof raw?.anchorRelevantPath === 'string' ? raw.anchorRelevantPath : '',
                anchorIrrelevantPath: typeof raw?.anchorIrrelevantPath === 'string' ? raw.anchorIrrelevantPath : '',
                tfileModePath: typeof raw?.tfileModePath === 'string' ? raw.tfileModePath : '',
                untranslatedBookQuery: typeof raw?.untranslatedBookQuery === 'string' ? raw.untranslatedBookQuery : '',
            };
        } catch {
            return { ...DEFAULT_GOLDEN_CONFIG };
        }
    }
}

// ── Вспомогательные типы/функции ───────────────────────────────────────────

interface ResolvedGoldenQuery {
    id: string;
    query: string;
    category: GoldenCategory;
    opts?: GoldenQuery['opts'];
    /** TFile | string — вход gather(). */
    input: TFile | string;
    anchorFile?: TFile;
}

/** [TASK 17] Снапшот одного deep-запроса (границы глав — верификация F1–F6). */
interface DeepGoldenEntry {
    id: string;
    query: string;
    ms: number;
    error?: string;
    source: string;
    searchPath?: string;
    hitsCount: number;
    /** Границы курсора: F2-верификация (availablePages ⊆ [chapterFrom..chapterTo]). */
    cursor?: {
        chapterFrom: number;
        chapterTo: number;
        currentPage: number;
        availablePagesCount: number;
        hasMoreInBook: boolean;
    };
    shelf: Array<{
        heading: string;
        bookName: string;
        score: number;
        page?: number;
        pageFrom?: number;
        pageTo?: number;
        /** pageTo − pageFrom (спэн «главы» записи). */
        span?: number;
        cdScore?: number;
        chapterTitle?: string;
        isReferences?: boolean;
        pageHits?: number;
    }>;
    /** Маркеры регрессии C-1/C-2/H-2 (спэны/availablePages > 60 стр.). */
    wholeBookSuspects: string[];
}

// ── Типы golden-решётки режимов ───────────────────────────────────────────

/** Запись одной ячейки решётки (компактный срез поведения + режим-вектор). */
interface LatticeEntry {
    id: string;
    query: string;
    entry: 'gather' | 'continue' | 'in-chapter';
    ms: number;
    source: string;
    searchPath?: string;
    navStatus?: string;
    error?: string;
    hitsCount: number;
    hits?: Array<{ heading: string; noteName: string; filePath: string; pdfPage?: number; textChars: number }>;
    shelfCount: number;
    /** In-chapter вход: результат searchWithinChapter (бандла нет). */
    inChapter?: { found: boolean; page?: number; allMatchingPages?: number[] };
    /** Режим-вектор (окружение; НЕ входит в stableKey). */
    mode?: QueryTrace['mode'];
    /** Ключ поведения записи (без ms/mode) — оффлайн-дифф двух прогонов решётки. */
    stableKey: string;
}

/** Ячейка решётки: конфигурация режима + записи + пропуски. */
interface LatticeCell {
    entry: 'gather' | 'continue' | 'in-chapter';
    cache: 'on' | 'off';
    warm: 'warm' | 'cold';
    entries: LatticeEntry[];
    skipped: Array<{ id: string; reason: string }>;
}

/** Результат deferred-фантом-чека. */
interface DeferredPhantomCheck {
    performed: boolean;
    phantomFree: boolean;
    triggerId: string | null;
    probeId: string;
    reason: string;
}

/** Ключ записи решётки: поведение без латентности и режим-вектора. */
function latticeEntryKey(e: LatticeEntry): string {
    const { ms: _ms, mode: _mode, stableKey: _sk, ...rest } = e;
    return JSON.stringify(rest, (_k, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v));
}

interface TraceOffCheck {
    performed: boolean;
    identical: boolean;
    differing: string[];
    note: string;
}

interface DeterminismResult {
    /** Все прогоны (кроме, возможно, первого — прогрев кэшей) идентичны. */
    stable: boolean;
    /** id запросов с расхождениями между прогонами 2..N. */
    unstableQueries: string[];
    /** id запросов, где run1 отличается от run2 (прогрев кэшей — ожидаемо). */
    warmupDiffs: string[];
    note: string;
}

// [FIX M2.5 / OVERHAUL] Окно ожидания для phantom-чека: стартовая задержка
// deferred-раунда (ExtendedPass DEFERRED_PASS_START_DELAY_MS = 1200 мс,
// — значение синхронизировано вручную: константа не экспортируется) + запас
// 200 мс. Проверка inFlight выполняется ПОСЛЕ этого ожидания.
const DEFERRED_START_DELAY_WAIT_MS = 1200 + 200;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function timestampForFile(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Компараторы stableSnapshotKey/stripTraceTimings — в SearchTrace.ts
// (юнит-тестируемость без Obsidian); startedAt вырезается из ключа.

/** Сравнение прогонов: детерминизм результатов (ворота baseline).
 *  Ключи — stableSnapshotKey из SearchTrace.ts (startedAt вырезан). */
function compareRuns(runsSnapshots: GoldenSnapshotEntry[][]): DeterminismResult {
    const unstableQueries: string[] = [];
    const warmupDiffs: string[] = [];

    // Прогоны 2..N — основной критерий стабильности.
    for (let r = 2; r < runsSnapshots.length; r++) {
        const prev = runsSnapshots[r - 1];
        const curr = runsSnapshots[r];
        for (let i = 0; i < Math.min(prev.length, curr.length); i++) {
            if (stableSnapshotKey(prev[i]) !== stableSnapshotKey(curr[i])) {
                if (!unstableQueries.includes(curr[i].id)) unstableQueries.push(curr[i].id);
            }
        }
    }

    // Run1 vs Run2 — прогрев кэшей (тело индексов, chapter-кэш, pdf-резолв):
    // расхождения НЕ валят ворота, но фиксируются для разбора.
    if (runsSnapshots.length >= 2) {
        const first = runsSnapshots[0];
        const second = runsSnapshots[1];
        for (let i = 0; i < Math.min(first.length, second.length); i++) {
            if (stableSnapshotKey(first[i]) !== stableSnapshotKey(second[i])) {
                warmupDiffs.push(first[i].id);
            }
        }
    }

    return {
        stable: unstableQueries.length === 0,
        unstableQueries,
        warmupDiffs,
        note: 'сравнение прогонов 2..N (без латентности/таймингов); run1-vs-run2 расхождения = прогрев кэшей, разбираются вручную',
    };
}

// ── Метрики ────────────────────────────────────────────────────────────────

interface LatencyStats { p50: number; p95: number; min: number; max: number; count: number }

interface GoldenMetrics {
    latency: {
        overall: LatencyStats;
        perCategory: Record<string, LatencyStats>;
        perRunTotal: number[];
    };
    /** Средние значения воронки по всем запросам (последний прогон). */
    funnel: Record<string, number>;
    /** Счётчики срабатываний пассов, суммарно по последнему прогону. */
    passes: Record<string, number>;
    relevance?: {
        mrrAt5: number;
        recallAt10: number;
        queriesWithMarkup: number;
        perQuery: Array<{ id: string; mrr: number; recall: number }>;
    };
    /** Инвариант шкалы — постоянный регрессионный датчик. */
    scaleCheck?: {
        candidateScores: { checked: number; violations: number; maxObserved: number };
        shelfScores: { checked: number; violations: number; maxObserved: number };
        violatingQueries: string[];
        floor: number;
        max: number;
        note: string;
    };
}

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

function latencyStats(values: number[]): LatencyStats {
    const sorted = [...values].sort((a, b) => a - b);
    return {
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        min: sorted[0] ?? 0,
        max: sorted[sorted.length - 1] ?? 0,
        count: sorted.length,
    };
}

function computeMetrics(runsSnapshots: GoldenSnapshotEntry[][], markup: GoldenMarkup): GoldenMetrics {
    // Латентность — по ВСЕМ прогонам (последний прогон отражает тёплый кэш;
    // p95 по всем — консервативная оценка).
    const allMs: number[] = [];
    const perRunTotal: number[] = [];
    for (const run of runsSnapshots) {
        let runTotal = 0;
        for (const e of run) {
            allMs.push(e.ms);
            runTotal += e.ms;
        }
        perRunTotal.push(Math.round(runTotal));
    }

    const perCategory: Record<string, LatencyStats> = {};
    const lastRun = runsSnapshots[runsSnapshots.length - 1];
    const byCategory = new Map<string, number[]>();
    for (const e of lastRun) {
        const arr = byCategory.get(e.category) ?? [];
        arr.push(e.ms);
        byCategory.set(e.category, arr);
    }
    for (const [cat, values] of byCategory) {
        perCategory[cat] = latencyStats(values);
    }

    // Воронка и пассы — по последнему прогону (тёплый кэш).
    const funnel: Record<string, number> = {};
    const funnelKeys = [
        'pluginResults', 'candidates', 'afterFilters', 'selected', 'unselected', 'shelf', 'hits', 'explosionCandidates',
        // per-stage посылки/отбраковки + раунд родителей
        'pass1Results', 'candidatesBuilt', 'coverageKept', 'coverageDropped',
        'pyramidQueue', 'pyramidUnverified', 'l1Checked', 'l2Scored', 'bodyCheckUpgraded',
        'parentsRoundScanned', 'parentsRoundKept', 'parentsRoundCandidates',
        'newChannelCandidates', 'dedupedCandidates', 'candidatesWithKind', 'domainBoostedMatches',
    ];
    for (const key of funnelKeys) {
        const values = lastRun
            .map(e => (e.trace?.funnel as Record<string, number | undefined> | undefined)?.[key])
            .filter((v): v is number => typeof v === 'number');
        if (values.length > 0) {
            funnel[key] = Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 100) / 100;
        }
    }

    const passes: Record<string, number> = {};
    for (const e of lastRun) {
        for (const [name, count] of Object.entries(e.trace?.passes ?? {})) {
            passes[name] = (passes[name] ?? 0) + count;
        }
    }

    // Инвариант шкалы: все скоры кандидатов (трейс-декомпозиция, все
    // прогоны) и полок (снапшотные shelf-записи, если курсор построен)
    // ∈ [0.01, 100]. Нормализатор — LibraryShelfFinalizer, покрывает все
    // каналы (каскад/parents/explosion/body/obsidian). Нарушение = сырой
    // канал протёк мимо нормализатора — это регрессия шкалы, а не «шум».
    // Полка deep-пути может содержать буст-значения (score × concept-boost
    // поверх нормализации) — полочный счётчик информационный,
    // кандидатный — гейт.
    const scaleViolatingQueries = new Set<string>();
    const countScale = (values: number[]): { checked: number; violations: number; maxObserved: number } => {
        let checked = 0, violations = 0, maxObserved = 0;
        for (const v of values) {
            if (!Number.isFinite(v)) continue;
            checked++;
            if (v > maxObserved) maxObserved = v;
            if (v < SHELF_SCORE_FLOOR || v > SHELF_SCORE_MAX) violations++;
        }
        return { checked, violations, maxObserved: Math.round(maxObserved * 100) / 100 };
    };
    const candidateScoreValues: number[] = [];
    for (const run of runsSnapshots) {
        for (const e of run) {
            let qViol = false;
            for (const c of e.trace?.candidates ?? []) {
                const s = c.rawScore ?? c.score;
                if (typeof s === 'number' && Number.isFinite(s)) {
                    candidateScoreValues.push(s);
                    if (s < SHELF_SCORE_FLOOR || s > SHELF_SCORE_MAX) qViol = true;
                }
            }
            if (qViol) scaleViolatingQueries.add(e.id);
        }
    }
    const shelfScoreValues: number[] = [];
    for (const run of runsSnapshots) {
        for (const e of run) {
            for (const s of e.shelf ?? []) {
                if (typeof s.score === 'number' && Number.isFinite(s.score)) shelfScoreValues.push(s.score);
            }
        }
    }
    const scaleCheck = {
        candidateScores: countScale(candidateScoreValues),
        shelfScores: countScale(shelfScoreValues),
        violatingQueries: [...scaleViolatingQueries].sort(),
        floor: SHELF_SCORE_FLOOR,
        max: SHELF_SCORE_MAX,
        note: 'нарушения кандидатов = сырой канал мимо ShelfScoreNormalizer (Э2); полка deep-пути — см. D-Э2-1',
    };

    // Релевантность — по последнему прогону против разметки.
    const perQuery: Array<{ id: string; mrr: number; recall: number }> = [];
    let mrrSum = 0;
    let recallSum = 0;
    let marked = 0;
    for (const e of lastRun) {
        const relevant = markup.queries[e.id]?.relevant;
        if (!Array.isArray(relevant) || relevant.length === 0) continue;
        marked++;
        const patterns = relevant.map(p => p.toLowerCase()).filter(p => p.length > 0);

        // Ранжирование = порядок hits в бандле (первый — primary context).
        const isRelevantHit = (h: GoldenSnapshotEntry['hits'][number]): boolean =>
            patterns.some(p =>
                h.heading.toLowerCase().includes(p) ||
                h.noteName.toLowerCase().includes(p));

        const firstRelevantIdx = e.hits.findIndex(isRelevantHit);
        const mrr = firstRelevantIdx >= 0 && firstRelevantIdx < 5 ? 1 / (firstRelevantIdx + 1) : 0;
        mrrSum += mrr;

        const top10 = e.hits.slice(0, 10);
        const found = patterns.filter(p =>
            top10.some(h =>
                h.heading.toLowerCase().includes(p) ||
                h.noteName.toLowerCase().includes(p)));
        const recall = patterns.length > 0 ? found.length / patterns.length : 0;
        recallSum += recall;

        perQuery.push({ id: e.id, mrr, recall });
    }

    const relevance = marked > 0 ? {
        mrrAt5: mrrSum / marked,
        recallAt10: recallSum / marked,
        queriesWithMarkup: marked,
        perQuery,
    } : undefined;

    return {
        latency: {
            overall: latencyStats(allMs),
            perCategory,
            perRunTotal,
        },
        funnel,
        passes,
        relevance,
        // Постоянный регрессионный датчик шкалы полки.
        scaleCheck,
    };
}

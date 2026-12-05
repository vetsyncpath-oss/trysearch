// ============================================================================
//  DevLogBridge.ts
//
//  [ITER-3 / DEV-LOG-BRIDGE v2 — АВТОСОКРАЩЕНИЕ]
//  Мост __naiSearchLog для dev-консоли (F12): лог произошедшего поиска
//  в буфер обмена ПОСТ-ФАКТУМ, без заранее включённого debugMode.
//
//  v2 — автосокращение повторов (запрос пользователя: «слишком длинный лог,
//  сделай автосокращение одинаковых items/циклов с указанием количества
//  повторов»). Сырой буфер — тысячи пер-кандидатных событий
//  (candidate: scoring / [Ф7] anchor boost / findTranslationFile memo hit…),
//  из-за чего JSON нечитаем и не влезает ни в буфер, ни в LLM-запрос.
//  Сжатие сохраняет ПОЛНОЕ событие первого и последнего повтора серии
//  (аргументы могут дрейфовать — например, score растёт по мере сканирования)
//  плюс агрегаты по всем args серии.
//
//  Структура сжатого лога:
//    events: [
//      { …первое событие серии… },                    // одиночное — как есть
//      { repeatOf: <id первого>, count: 37,           // серия из 37:
//        first: {…}, last: {…},                       //   границы серии целиком
//        distinctArgs: { score: [12, 14, 17] },       //   уникальные значения
//        argSamples: { pdfPath: [3 значения] } },     //   по ключам, cap = 3
//      …
//    ]
//    cycles: [ { events: ['A', 'B', 'C'], count: 14 } ]  // A B C A B C… ×14
//    stats: { total, output, repeats, cycleEvents, byNamespace, byMessage }
//    truncated: { eventsDropped, seriesDropped }     // дамп-лимит (200 entries)
// ============================================================================

import { DebugLogger, DiagnosticLogEvent, boundedSnapshot } from './DebugLogger';

export interface RepeatSummary {
    /** Совпадает с id первого события серии — точка вставки при развёртке. */
    repeatOf: number;
    /** Число повторов, ВКЛЮЧАЯ первое событие (серия из 37 = first + 36 дублей). */
    count: number;
    /** Первое событие серии целиком (оно же не дублируется в events). */
    first: DiagnosticLogEvent;
    /** Последнее событие серии целиком. */
    last: DiagnosticLogEvent;
    /** Ключ → отсортированный список уникальных значений (числа и короткие строки), cap 8. */
    distinctArgs: Record<string, unknown[]>;
    /** Ключ → первые уникальные значения любой природы (длинные строки, объекты), cap 3. */
    argSamples: Record<string, unknown[]>;
    /** Продолжительность серии (at последнего − at первого), мс. */
    durationMs: number;
}

export interface CycleSummary {
    /** id сжатого представления первого события цикла (rep0). */
    anchor: number;
    /** id rep-строк цикла по порядку. */
    events: number[];
    /** Число повторов ЦИКЛА (включая первый). */
    count: number;
    /** Строковое описание паттерна: 'findTranslationFile: memo hit (positive) → findTranslationFile: shelf source hit'. */
    pattern: string;
}

export interface CompressionStats {
    total: number;
    output: number;
    repeats: number;
    cycleEvents: number;
    byNamespace: Record<string, number>;
    byMessage: Record<string, number>;
}

export interface CompressedLog {
    what: string;
    capturedAt: string;
    debugMode: boolean;
    eventsCount: number;
    compression: {
        kind: 'full' | 'compressed';
        note: string;
        cycles?: CycleSummary[];
    };
    stats?: CompressionStats;
    truncated?: { eventsDropped: number; seriesDropped: number };
    events: unknown[];
}

// ── Константы сжатия ────────────────────────────────────────────────────────
/** Серия ≥ 3 подряд одинаковых событий сжимается (2 повтора читаются как шум). */
const REPEAT_MIN = 3;
/** После схлопывания серий ищем циклы: «последовательность X повторилась N раз». */
const CYCLE_MIN_REPEATS = 3;
/** Максимум rep-строк в events-массиве дампа. */
const MAX_OUTPUT_ENTRIES = 200;
/** distinctArgs: максимум значений на ключ. */
const DISTINCT_CAP = 8;
/** argSamples: максимум значений на ключ. */
const SAMPLE_CAP = 3;
/** Строка длиннее — не попадает в distinctArgs (только в argSamples). */
const DISTINCT_STR_MAX = 60;
/** Небольшой объект ≤ 120 симв. JSON — тоже допустим в distinctArgs. */
const DISTINCT_OBJ_MAX = 120;

// ── Утилиты ─────────────────────────────────────────────────────────────────

/** Ключ формы события: namespace + level + message. args НЕ входят —
 *  их вариативность по серии уходит в distinctArgs/argSamples. Иначе
 *  главный реальный паттерн (candidate: scoring с дрейфующим score)
 *  вообще не сжимался бы. */
function messageKey(e: DiagnosticLogEvent): string {
    return `${e.namespace}\u0000${e.level}\u0000${e.message}`;
}

/**
 * Лимиты снимка для дампа. Буфер уже сохраняет args усечёнными
 * (boundedSnapshot в DebugLogger: array 8, strMax 2000), поэтому здесь
 * array/strMax заведомо шире буферных — дамп НЕ режет повторно то, что
 * уже усечено, и маркеры буфера ([+N more], …[+N chars]) сохраняются.
 */
const SNAP_LIMITS = { depth: 5, array: 10, keys: 12, strMax: 2200 };

/** Снимок одного события для дампа (args → ограниченные структурные снимки). */
function snapshotEvent(e: DiagnosticLogEvent, id: number): { id: number } & DiagnosticLogEvent {
    return { id, at: e.at, namespace: e.namespace, level: e.level, message: e.message,
        args: e.args.map(a => boundedSnapshot(a, SNAP_LIMITS)) };
}

/** Отличимо ли значение для «человеческого» distinctArgs (числа/короткие строки). */
function distinctable(v: unknown): boolean {
    if (typeof v === 'number' || typeof v === 'boolean') return true;
    if (typeof v === 'string') return v.length <= DISTINCT_STR_MAX;
    try {
        const json = JSON.stringify(boundedSnapshot(v, SNAP_LIMITS));
        return json != null && json.length <= DISTINCT_OBJ_MAX;
    } catch { return false; }
}

/**
 * Агрегаты args серии: по каждому ключу объектов args первого события —
 * уникальные значения по всей серии. Числа сортируются по возрастанию
 * (drift виден сразу: score: [12, 14, 17]).
 */
function collectArgAggregates(series: DiagnosticLogEvent[]): {
    distinctArgs: Record<string, unknown[]>;
    argSamples: Record<string, unknown[]>;
} {
    const distinct: Record<string, unknown[]> = {};
    const samples: Record<string, unknown[]> = {};
    const seenDistinct = new Map<string, Set<string>>();
    const seenSample = new Map<string, Set<string>>();
    // Ключи берём из ПЕРВОГО события серии: у повторов структура args та же
    // (иначе они не были бы повторами), вариативные значения — в списках.
    const firstArgs = series[0]?.args ?? [];
    firstArgs.forEach((arg, argIdx) => {
        if (!arg || typeof arg !== 'object' || Array.isArray(arg)) return;
        for (const key of Object.keys(arg as Record<string, unknown>)) {
            for (const ev of series) {
                const value = (ev.args[argIdx] as Record<string, unknown> | undefined)?.[key];
                if (value === undefined) continue;
                if (distinctable(value)) {
                    if (!seenDistinct.has(key)) seenDistinct.set(key, new Set());
                    const set = seenDistinct.get(key)!;
                    const valueKey = typeof value === 'object' ? JSON.stringify(value) : String(value);
                    if (!set.has(valueKey) && set.size < DISTINCT_CAP) {
                        set.add(valueKey);
                        (distinct[key] ??= []).push(value);
                    }
                } else {
                    if (!seenSample.has(key)) seenSample.set(key, new Set());
                    const set = seenSample.get(key)!;
                    let valueKey: string;
                    try { valueKey = JSON.stringify(value) ?? String(value); }
                    catch { valueKey = String(value); }
                    if (!set.has(valueKey) && set.size < SAMPLE_CAP) {
                        set.add(valueKey);
                        (samples[key] ??= []).push(value);
                    }
                }
            }
            const values = distinct[key];
            if (values && values.length > 1 && values.every(v => typeof v === 'number')) {
                (values as number[]).sort((a, b) => a - b);
            }
        }
    });
    return { distinctArgs: distinct, argSamples: samples };
}

/** at последнего − at первого, мс; даты ISO — парсим, при NaN — 0. */
function seriesDurationMs(first: DiagnosticLogEvent, last: DiagnosticLogEvent): number {
    const ms = Date.parse(last.at) - Date.parse(first.at);
    return Number.isFinite(ms) ? ms : 0;
}

// ── Шаг 1: серии одинаковых событий ─────────────────────────────────────────

interface Rep {
    kind: 'single';
    event: DiagnosticLogEvent;
    id: number;
}

interface SeriesRep {
    kind: 'series';
    events: DiagnosticLogEvent[];
    id: number;         // id = id первого события
    summary: RepeatSummary;
}

type AnyRep = Rep | SeriesRep;

/** Схлопнуть подряд идущие события одной формы (namespace+level+message)
 *  в rep-строки. Args могут дрейфовать внутри серии — их вариативность
 *  собирается в distinctArgs/argSamples (см. collectArgAggregates). */
export function collapseRepeats(events: DiagnosticLogEvent[]): AnyRep[] {
    const reps: AnyRep[] = [];
    let i = 0;
    while (i < events.length) {
        let run = 1;
        while (i + run < events.length && messageKey(events[i + run]) === messageKey(events[i])) run++;
        if (run >= REPEAT_MIN) {
            const seriesEvents = events.slice(i, i + run);
            const { distinctArgs, argSamples } = collectArgAggregates(seriesEvents);
            reps.push({
                kind: 'series',
                events: seriesEvents,
                id: reps.length,
                summary: {
                    repeatOf: reps.length,
                    count: run,
                    first: seriesEvents[0],
                    last: seriesEvents[run - 1],
                    distinctArgs,
                    argSamples,
                    durationMs: seriesDurationMs(seriesEvents[0], seriesEvents[run - 1]),
                },
            });
        } else {
            for (let k = 0; k < run; k++) {
                reps.push({ kind: 'single', event: events[i + k], id: reps.length });
            }
        }
        i += run;
    }
    return reps;
}

// ── Шаг 2: циклы (повторяющиеся ПОСЛЕДОВАТЕЛЬНОСТИ rep-строк) ───────────────

/**
 * Найти циклы в rep-последовательности. Алгоритм: для каждой позиции
 * пробуем окна от длинных к коротким (len 2..6) и проверяем, повторяется
 * ли окно (rep-строки сравниваются по messageKey — args могут дрейфовать)
 * сразу за собой ≥ CYCLE_MIN_REPEATS раз. Найденное схлопываем: в выводе
 * окно остаётся один раз, в cycles — { pattern, count }.
 */
export function findCycles(reps: AnyRep[]): { reps: AnyRep[]; cycles: CycleSummary[] } {
    const result: AnyRep[] = [];
    const cycles: CycleSummary[] = [];
    const repKey = (r: AnyRep) =>
        r.kind === 'single' ? messageKey(r.event) : messageKey(r.summary.first);
    const repKeys = reps.map(repKey);
    const repLabel = (r: AnyRep) =>
        r.kind === 'single' ? r.event.message : `${r.summary.first.message} ×${r.summary.count}`;

    let i = 0;
    while (i < reps.length) {
        let matched = false;
        const lenMax = Math.min(6, Math.floor((reps.length - i) / CYCLE_MIN_REPEATS));
        for (let len = lenMax; len >= 2 && !matched; len--) {
            const windowKeys: string[] = [];
            let valid = true;
            for (let k = 0; k < len; k++) {
                const cur = repKeys[i + k];
                if (cur === undefined) { valid = false; break; }
                windowKeys.push(cur);
            }
            if (!valid) continue;
            // Окно из одинаковых ключей — это серия, она уже схлопнута шагом 1.
            if (new Set(windowKeys).size === 1) continue;
            let repeats = 1;
            while (i + (repeats + 1) * len <= reps.length) {
                let ok = true;
                for (let k = 0; k < len; k++) {
                    if (repKeys[i + repeats * len + k] !== windowKeys[k]) { ok = false; break; }
                }
                if (!ok) break;
                repeats++;
            }
            if (repeats >= CYCLE_MIN_REPEATS) {
                const window = reps.slice(i, i + len);
                result.push(...window);
                cycles.push({
                    anchor: window[0].id,
                    events: window.map(r => r.id),
                    count: repeats,
                    pattern: window.map(repLabel).join(' → '),
                });
                i += repeats * len;
                matched = true;
            }
        }
        if (!matched) {
            result.push(reps[i]);
            i++;
        }
    }
    return { reps: result, cycles };
}

// ── Дамп: rep-строки → записи events ────────────────────────────────────────

interface SeriesEntry extends RepeatSummary { }

function seriesEntry(rep: SeriesRep, keepRaw: boolean): SeriesEntry {
    const s = rep.summary;
    const entry: Record<string, unknown> = {
        repeatOf: s.repeatOf,
        count: s.count,
        durationMs: s.durationMs,
        distinctArgs: s.distinctArgs,
        argSamples: s.argSamples,
        first: snapshotEvent(s.first, rep.id),
        last: snapshotEvent(s.last, rep.id),
    };
    if (keepRaw) entry.raw = rep.events.map(e => snapshotEvent(e, rep.id));
    return entry as unknown as SeriesEntry;
}

// ── Публичное API ───────────────────────────────────────────────────────────

export interface BridgeOptions {
    /** Фильтр по неймспейсам (например ['Lib','Cache','Pdf'] для режима 'lib'). */
    namespaces?: string[];
    /** true → без сжатия (режим 'full'), как в v1. */
    full?: boolean;
    /** Добавить в серии полные raw-массивы всех событий. */
    raw?: boolean;
    /** Что писать в 'what'. */
    what?: string;
}

/** Сжать лог: серии повторов + циклы + stats. Экспортировано для тестов. */
export function compressLogEvents(events: DiagnosticLogEvent[], opts: BridgeOptions = {}): CompressedLog {
    const total = events.length;
    const byNamespace: Record<string, number> = {};
    const byMessage: Record<string, number> = {};
    for (const e of events) {
        byNamespace[e.namespace] = (byNamespace[e.namespace] ?? 0) + 1;
        byMessage[e.message] = (byMessage[e.message] ?? 0) + 1;
    }

    if (opts.full) {
        return {
            what: opts.what ?? 'Note AI Assistant — search log (full)',
            capturedAt: new Date().toISOString(),
            debugMode: DebugLogger.isEnabled(),
            eventsCount: total,
            compression: { kind: 'full', note: 'Без сжатия (режим full)' },
            events: events.map((e, i) => snapshotEvent(e, i)),
        };
    }

    let reps = collapseRepeats(events);
    let cycles: CycleSummary[] = [];
    try {
        ({ reps, cycles } = findCycles(reps));
    } catch { /* Сжатие не должно ронять дамп — без циклов. */ }

    const outEvents: unknown[] = [];
    let eventsDropped = 0;
    let seriesDropped = 0;
    let repeats = 0;      // событий, скрытых сериями (count − 1 каждая)
    let cycleEvents = 0;  // событий, скрытых циклами
    for (const c of cycles) cycleEvents += c.events.length * (c.count - 1);
    for (const rep of reps) {
        if (rep.kind === 'series') {
            repeats += rep.summary.count - 1;
            if (outEvents.length < MAX_OUTPUT_ENTRIES) {
                outEvents.push(seriesEntry(rep, !!opts.raw));
            } else {
                seriesDropped++;
            }
        } else {
            if (outEvents.length < MAX_OUTPUT_ENTRIES) {
                outEvents.push(snapshotEvent(rep.event, rep.id));
            } else {
                eventsDropped++;
            }
        }
    }

    return {
        what: opts.what ?? 'Note AI Assistant — search log',
        capturedAt: new Date().toISOString(),
        debugMode: DebugLogger.isEnabled(),
        eventsCount: total,
        compression: cycles.length
            ? { kind: 'compressed', note: COMPRESSED_NOTE, cycles }
            : { kind: 'compressed', note: COMPRESSED_NOTE },
        stats: {
            total,
            output: outEvents.length,
            repeats,
            cycleEvents,
            byNamespace,
            byMessage,
        },
        truncated: (eventsDropped || seriesDropped)
            ? { eventsDropped, seriesDropped }
            : undefined,
        events: outEvents,
    };
}

const COMPRESSED_NOTE = 'Автосжатие: одинаковые подряд → серия (first/last + distinctArgs); '
    + 'повторяющиеся последовательности → cycles. Серии ≥3, циклы ≥3 повторов. '
    + 'Полный лог — __naiSearchLog("full").';

/**
 * Установить мост __naiSearchLog на globalThis. Возвращает cleanup —
 * main.ts регистрирует его через plugin.register().
 *
 *   __naiSearchLog()            → сжатый JSON в буфер обмена (Promise)
 *   __naiSearchLog('lib')       → только [Lib]/[Cache]/[Pdf]
 *   __naiSearchLog('print')     → в консоль (строка), не clipboard
 *   __naiSearchLog('raw')       → серии с полными raw-массивами событий
 *   __naiSearchLog('full')      → БЕЗ сжатия (как v1)
 *   __naiSearchLog('clear')     → очистить буфер
 *   Флаги комбинируются пробелом: 'lib print', 'lib raw'.
 */
export function installDevLogBridge(
    getSettings: () => { debugMode?: boolean } | undefined
): () => void {
    const bridge = (mode?: string): unknown => {
        const flags = new Set(String(mode ?? '').split(/\s+/).filter(Boolean));
        const events = DebugLogger.recentEvents();
        if (flags.has('clear')) {
            DebugLogger.clearRecentEvents();
            return `cleared ${events.length} events`;
        }
        const namespaces = flags.has('lib') ? ['Lib', 'Cache', 'Pdf'] : undefined;
        const filtered = namespaces
            ? events.filter(e => namespaces.includes(e.namespace))
            : events;
        const debugMode = !!getSettings()?.debugMode;
        const log = compressLogEvents(filtered, {
            namespaces,
            full: flags.has('full'),
            raw: flags.has('raw'),
            what: flags.has('full')
                ? 'Note AI Assistant — search log (full)'
                : undefined,
        });
        // debugMode из настроек точнее DebugLogger.isEnabled() (ChatView
        // вызывает setEnabled при каждом открытии чата — берём настройки).
        (log as CompressedLog).debugMode = debugMode;
        const payload = JSON.stringify(log, null, 2);
        if (flags.has('print')) return payload;
        const copied = (async () => {
            await navigator.clipboard.writeText(payload);
            const stats = log.stats;
            const sizeNote = stats
                ? `, ${stats.total}→${stats.output} entries` +
                  (stats.repeats ? `, −${stats.repeats} repeats` : '') +
                  (stats.cycleEvents ? `, −${stats.cycleEvents} in cycles` : '')
                : '';
            return `✅ ${log.eventsCount} events${sizeNote} (${payload.length} chars) → clipboard`;
        })();
        copied.then(
            msg => console.log(msg),
            err => console.warn('__naiSearchLog: clipboard failed — используйте __naiSearchLog("print")', err)
        );
        return copied;
    };
    (globalThis as any).__naiSearchLog = bridge;
    return () => { delete (globalThis as any).__naiSearchLog; };
}

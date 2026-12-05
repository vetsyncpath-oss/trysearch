// [ITER-3 / DEV-LOG-BRIDGE v2 — АВТОСОКРАЩЕНИЕ] Тесты compressLogEvents:
// 1) серия одинаковых событий → одна запись { count, first, last, distinctArgs };
// 2) дрейф числового поля (score) виден в distinctArgs отсортированным;
// 3) цикл «A B A B …» → cycles[] с pattern и count;
// 4) цикл из rep-строк (серия + single) тоже обнаруживается;
// 5) дамп-лимит 200 entries + truncated;
// 6) режим full — без сжатия; raw — серии с raw-массивом;
// 7) мост целиком (installDevLogBridge) на реальном DebugLogger;
// 8) структурный снимок: большие массивы усекаются с маркером.
// Запуск: node --test dev-log-bridge.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');

let _DebugLoggerModule;
function loadDebugLoggerModule() {
  if (_DebugLoggerModule) return _DebugLoggerModule;
  const js = ts.transpileModule(
    fs.readFileSync(path.join(root, 'DebugLogger.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const module = { exports: {} };
  new Function('module', 'exports', js)(module, module.exports);
  _DebugLoggerModule = module.exports;
  return _DebugLoggerModule;
}

const DebugLogger = loadDebugLoggerModule().DebugLogger;

/** DevLogBridge.ts (импортирует только ./DebugLogger — подменяем реальным). */
function loadBridge() {
  const js = ts.transpileModule(
    fs.readFileSync(path.join(root, 'DevLogBridge.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  // IIFE-обёртка: tsc генерирует require("./DebugLogger") — параметр
  // новой Function НЕЛЬЗЯ называть require (tsc его переименует).
  const fn = new Function('require', `return function (module, exports, require) { ${js} };`);
  const module = { exports: {} };
  const resolver = id => {
    // tsc обращается к импортам как DebugLogger_1.xxx — отдаём весь
    // namespace-модуль (DebugLogger-класс + boundedSnapshot).
    if (id === './DebugLogger') return loadDebugLoggerModule();
    throw new Error('Unexpected require: ' + id);
  };
  fn(resolver)(module, module.exports, resolver);
  return module.exports;
}

const { compressLogEvents, installDevLogBridge } = loadBridge();

/** Фабрика событий с монотонными таймстампами (10 мс шаг). */
function ev(namespace, message, args, i) {
  return {
    at: new Date(1700000000000 + i * 10).toISOString(),
    namespace, level: 'debug', message,
    args: args === undefined ? [] : [args],
  };
}

test('серия одинаковых событий сжимается в { count, first, last, distinctArgs }', () => {
  const events = [];
  events.push(ev('Lib', 'search terms built', { query: 'пододерматит' }, 0));
  for (let i = 1; i <= 37; i++) {
    events.push(ev('Lib', 'candidate: scoring', { heading: 'Терапия', score: 12 }, i));
  }
  events.push(ev('Lib', 'gather() complete', { hits: 3 }, 38));
  const log = compressLogEvents(events);
  // 3 записи: single, series ×37, single
  assert.equal(log.events.length, 3, 'серия схлопнута в одну запись');
  const series = log.events[1];
  assert.equal(series.count, 37);
  assert.equal(series.repeatOf, 1);
  assert.equal(series.first.message, 'candidate: scoring');
  assert.equal(series.first.args[0].score, 12, 'first — снапшот args первого события');
  assert.equal(series.last.at, events[37].at, 'last — последнее событие серии');
  assert.deepEqual(series.distinctArgs.score, [12], 'единственное значение score');
  assert.deepEqual(series.distinctArgs.heading, ['Терапия']);
  assert.equal(log.stats.total, 39);
  assert.equal(log.stats.output, 3);
  assert.equal(log.stats.repeats, 36, '36 дублей скрыто');
  assert.equal(log.stats.byMessage['candidate: scoring'], 37);
});

test('дрейф числового поля по серии — distinctArgs отсортирован по возрастанию', () => {
  const events = [];
  for (let i = 0; i < 20; i++) {
    events.push(ev('Pdf', 'extractSemanticBlock: ratio', { page: 4, ratio: 0.92 - i * 0.02 }, i));
  }
  const log = compressLogEvents(events);
  assert.equal(log.events.length, 1);
  const ratios = log.events[0].distinctArgs.ratio;
  assert.equal(ratios.length, 8, 'cap DISTINCT_CAP = 8');
  assert.deepEqual([...ratios].sort((a, b) => a - b), ratios, 'отсортировано');
  assert.equal(log.events[0].count, 20);
});

test('цикл A B A B… обнаруживается, count = числу повторов цикла', () => {
  // Паттерн реального кода: findTranslationFile вызывается по кругу для
  // нескольких PDF: memo hit → shelf source hit → memo hit → …
  const events = [];
  let i = 0;
  for (let round = 0; round < 5; round++) {
    events.push(ev('Pdf', 'findTranslationFile: memo hit (positive)', { pdfPath: 'a.pdf' }, i++));
    events.push(ev('Pdf', 'findTranslationFile: shelf source hit', { pdfPath: 'a.pdf', mdPath: 'a.md' }, i++));
  }
  events.push(ev('Pdf', 'extract done', {}, i++));
  const log = compressLogEvents(events);
  // reps: [memo hit, shelf hit, extract done] — 3 entries, цикл ×5
  assert.equal(log.events.length, 3, 'окно цикла оставлено один раз');
  assert.equal((log.compression.cycles ?? []).length, 1);
  const cycle = log.compression.cycles[0];
  assert.equal(cycle.count, 5, 'цикл повторился 5 раз');
  assert.match(cycle.pattern, /memo hit \(positive\) → findTranslationFile: shelf source hit/);
  assert.equal(cycle.events.length, 2);
  assert.equal(log.stats.cycleEvents, 8, '2 rep × (5−1) скрытых повторов цикла');
});

test('цикл из серии и single: «A ×3 → B» повторяется — работает и с rep-строками', () => {
  const events = [];
  let i = 0;
  for (let round = 0; round < 4; round++) {
    for (let k = 0; k < 3; k++) events.push(ev('Cache', 'lru hit', { key: 'k' }, i++));
    events.push(ev('Cache', 'lru store', { size: 100 }, i++));
  }
  const log = compressLogEvents(events);
  // reps: [series ×3 lru hit, single lru store] — окно длиной 2, повторено 4 раза
  assert.equal((log.compression.cycles ?? []).length, 1, 'цикл [серия, single] найден');
  assert.equal(log.compression.cycles[0].count, 4);
  assert.match(log.compression.cycles[0].pattern, /lru hit ×3 → lru store/);
  // entries: серия + single = 2
  assert.equal(log.events.length, 2);
});

test('дамп-лимит: > 200 entries → truncated.eventsDropped, счётчики честные', () => {
  const events = [];
  for (let i = 0; i < 300; i++) {
    events.push(ev('Lib', `уникальное событие #${i}`, { i }, i));
  }
  const log = compressLogEvents(events);
  assert.equal(log.events.length, 200, 'MAX_OUTPUT_ENTRIES = 200');
  assert.equal(log.truncated.eventsDropped, 100);
  assert.equal(log.stats.total, 300);
  assert.equal(log.stats.output, 200);
});

test('full — без сжатия; raw — серии с raw-массивом', () => {
  const events = [];
  for (let i = 0; i < 10; i++) events.push(ev('Lib', 'repeat me', { a: 1 }, i));
  const full = compressLogEvents(events, { full: true });
  assert.equal(full.compression.kind, 'full');
  assert.equal(full.events.length, 10, 'full не сжимает');
  const raw = compressLogEvents(events, { raw: true });
  assert.equal(raw.events.length, 1);
  assert.equal(raw.events[0].count, 10);
  assert.equal(raw.events[0].raw.length, 10, 'raw-массив содержит все 10 событий');
});

test('мост __naiSearchLog v2: сжатие, clipboard, print, lib, full, clear, unload', async () => {
  // Мок navigator.clipboard ДО установки моста.
  const clipboardCalls = [];
  const realNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async t => clipboardCalls.push(t) } },
    configurable: true,
  });
  try {
    DebugLogger.clearRecentEvents();
    // Сценарий поиска: термы → 25 пер-кандидатных scoring → цикл pdf ×6 → итог.
    DebugLogger.lib.info('search terms built', { query: 'мандибулэктомия' });
    for (let i = 0; i < 25; i++) {
      DebugLogger.lib.debug('candidate: scoring', { heading: 'Хирургия', score: 10 + i });
    }
    for (let round = 0; round < 6; round++) {
      DebugLogger.pdf.debug('findTranslationFile: memo hit (positive)', { pdfPath: 'x.pdf' });
      DebugLogger.pdf.debug('findTranslationFile: shelf source hit', { pdfPath: 'x.pdf', mdPath: 'x.md' });
    }
    DebugLogger.chat.info('sendMessage path=standard');
    DebugLogger.lib.info('gather() complete', { hits: 3 });

    const cleanup = installDevLogBridge(() => ({ debugMode: true }));
    const bridge = globalThis.__naiSearchLog;
    assert.equal(typeof bridge, 'function', 'мост установлен');

    // (1) обычный вызов — сжатый JSON в clipboard
    const ok = await bridge();
    assert.match(ok, /40 events/, 'все события в eventsCount');
    assert.match(ok, /−24 repeats/, '24 дубля серии скрыты (count−1)');
    assert.match(ok, /−8 in cycles/, '2 × (6−1) событий цикла скрыты');
    const payload = JSON.parse(clipboardCalls[0]);
    assert.equal(payload.debugMode, true, 'debugMode из настроек');
    assert.ok(payload.stats.output < payload.stats.total, 'сжато');
    assert.ok(payload.compression.cycles.length >= 1, 'цикл в payload');
    const seriesEntry = payload.events.find(e => e.count);
    assert.equal(seriesEntry.count, 25);
    assert.equal(seriesEntry.distinctArgs.score.length, 8, 'distinct cap 8');
    assert.equal(seriesEntry.last.args[0].score, 34, 'последний score серии');

    // (2) 'print' — строка в консоль, clipboard не трогает
    const printed = bridge('print');
    assert.equal(typeof printed, 'string');
    assert.equal(clipboardCalls.length, 1);

    // (3) 'lib' — фильтр неймспейсов поиска
    const libJson = JSON.parse(bridge('lib print'));
    assert.equal(libJson.eventsCount, 39, 'без Chat: 1 термы + 25 + 12 pdf + 1 итог');

    // (4) 'full' — сырой вид
    const fullJson = JSON.parse(bridge('full print'));
    assert.equal(fullJson.compression.kind, 'full');
    assert.equal(fullJson.events.length, 40, 'ничего не сжато (все 40)');

    // (5) 'clear'
    assert.match(bridge('clear'), /cleared 40 events/);
    assert.equal(DebugLogger.recentEvents().length, 0);

    // (6) unload убирает мост
    cleanup();
    assert.equal(globalThis.__naiSearchLog, undefined);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { value: realNavigator, configurable: true });
  }
});

test('структурный снимок: большие массивы усекаются с маркером', () => {
  DebugLogger.clearRecentEvents();
  const big = { pages: Array.from({ length: 40 }, (_, i) => ({ n: i, text: 'x'.repeat(50) })) };
  DebugLogger.lib.debug('gather result', big);
  DebugLogger.lib.debug('gather result', big);
  DebugLogger.lib.debug('gather result', big);
  const log = compressLogEvents(DebugLogger.recentEvents());
  const entry = log.events[0];
  assert.equal(entry.count, 3);
  const firstArg = entry.first.args[0];
  assert.equal(firstArg.pages.length, 9, 'буфер: 8 элементов + маркер');
  assert.match(String(firstArg.pages[8]), /\[\+32 more\]/, 'маркер усечения массива');
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, load, DebugLogger, TFile } = require('./runtime.cjs');
const { SearchExecutionRegistry } = load('library/SearchExecution');
const { LibraryExtendedPass } = load('library/LibraryExtendedPass');
const { LibraryRescueStage } = load('library/LibraryRescueStage');
const { freshSearchBundle } = load('library/LibraryRetrieverTypes');

test('a partial first answer returns before body waves and rescue, which update only its shelf', async () => {
 const Retriever = methodClass('library/LibraryRetriever.ts', 'LibraryRetriever', ['gather', 'finalizeQueryQuality'],
  { DebugLogger, TFile, isLowConfidenceMainAnchor: () => false, freshSearchBundle });
 const concept = { source: 'острая задержка мочи', terms: ['острая задержка мочи', 'задержка мочи'],
  class: 'nosology', isMain: true, weight: 3, synonyms: [] };
 const hit = (path, text) => ({ filePath: path, noteName: path, heading: 'Задержка мочи', text,
  source: 'pdf', pdfName: path + '.pdf', pdfPage: 1 });
 const row = path => ({ outlinePath: path, bookName: path, heading: 'Задержка мочи', page: 1, score: 1 });
 const cursor = { cursorId: 'cursor', shelf: [row('first')], currentIndex: 0, originalQuery: 'острая задержка мочи',
  availablePages: [1], currentPage: 1, chapterFrom: 1, chapterTo: 1, heading: 'Задержка мочи', bookName: 'first', kind: 'book' };
 const first = { source: 'library', note: null, alternatives: [], hits: [hit('first', 'Задержка мочи у собак.')], cursor };
 const better = { source: 'library', note: null, alternatives: [], hits: [hit('better', 'Острая задержка мочи у собак.')],
  cursor: { ...cursor, cursorId: 'recovery', shelf: [row('better')] } };
 const host = { shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: [] };
 const extended = new LibraryExtendedPass(host);
 let scheduled, rounds = 0, rescueCalls = 0, waveCalls = 0;
 extended.maybeLaunchDeferredBodySearch = (qs, bundle) => { scheduled = { qs, bundle, task: qs.deferredBodySearch }; };
 extended.maybeLaunchDeferredExtendedPass = () => {};
 const retriever = new Retriever();
 Object.assign(retriever, { searchExecutions: new SearchExecutionRegistry(), _activeGathers: 0,
  beginTrace: () => null, endTrace: () => {},
  getSearchEngineSnapshot: () => ({ rescueEnabled: true, obsidianTerminalFallbackEnabled: false }),
  cursorNav: { gatherSwitchToShelfIndex: async () => { throw Error('unexpected early refill'); } }, extendedPass: extended,
  gatherInner: async (_query, opts, qs) => {
   rounds++; qs.resolvedConcepts = [concept];
   qs.roleTelemetry = { tokens: [{ token: 'острая', role: 'modifier-adj', covered: true },
    { token: 'задержка', role: 'head', covered: true }, { token: 'мочи', role: 'head', covered: true }], anchor: {} };
   if (opts.rescueRound) return better;
   qs.deferredBodySearch = async function* () { waveCalls++; yield [row('wave')]; };
   return first;
  },
  rescue: new LibraryRescueStage({ plugin: {}, aliasState: null, recordRescueOutcome() {} }, { llmCall: async () => {
   rescueCalls++; return JSON.stringify({ queries: ['acute urinary retention'], aliases: [] });
  } }),
 });
 const delivered = await retriever.gather('острая задержка мочи', { deepMode: true });
 assert.equal(delivered.hits[0].filePath, 'first'); assert.equal(delivered.hits[0].retrievalQuality.status, 'partial');
 const Summary = methodClass('library/LibraryChapterSummary.ts', 'LibraryChapterSummary', ['asGroundingText']);
 const summary = new Summary(); summary.host = { DEFAULT_MAX_CHARS: 10000, noteName: p => p, makeCiteWithAlias: (p, n) => `${p}#${n}` };
 assert.match(summary.asGroundingText(delivered), /Частично соответствующий источник\. Не подтверждены условия: острый/);
 assert.equal(waveCalls, 0); assert.equal(rescueCalls, 0); assert.equal(rounds, 1); assert.ok(scheduled);
 await extended.runDeferredBodySearch(scheduled.qs, delivered, delivered.cursor, scheduled.task);
 assert.equal(waveCalls, 1); assert.equal(rescueCalls, 1); assert.equal(rounds, 2);
 assert.equal(delivered.hits[0].filePath, 'first');
 assert.ok(delivered.cursor.shelf.some(entry => entry.outlinePath === 'wave'));
 assert.ok(delivered.cursor.shelf.some(entry => entry.outlinePath === 'better'));
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./runtime.cjs');
const { LibraryRescueStage, parseRescuePlan } = load('library/LibraryRescueStage');
const { completeSearchBundle } = load('library/RetrievalQuality');
const concept = { source: 'зонд', terms: ['tube', 'зонд'], class: 'procedure', isMain: true, weight: 3, synonyms: [] };

function setup(threshold, maxTerms, marginThreshold = 0.6) {
 const qs = { se: { rescueEnabled: true, rescueCoverageThreshold: threshold, rescueMarginThreshold: marginThreshold, rescueMaxTerms: maxTerms },
  resolvedConcepts: [concept], roleTelemetry: { tokens: [
   { token: 'носоглоточный', role: 'modifier-adj', covered: false }, { token: 'зонд', role: 'head', covered: true }], anchor: {} } };
 let calls = 0, seen = [];
 const stage = new LibraryRescueStage({ plugin: {}, recordRescueOutcome() {} }, { llmCall: async () => {
  calls++; return JSON.stringify({ queries: ['nasopharyngeal tube', 'nasal tube', 'feeding tube', 'nasal feeding tube'], aliases: [] }); } });
 const bundle = completeSearchBundle({ note: null, hits: [{ filePath: 'a', noteName: 'a', heading: 'tube', text: 'tube', source: 'section' }],
  source: 'library', alternatives: [] }, [concept], qs);
 return { qs, bundle, get calls() { return calls; }, get seen() { return seen; }, async run(options = {}) {
  return stage.maybeRescue('носоглоточный зонд', options, qs, bundle, async opts => {
   seen = opts.forceSearchTerms; return { note: null, hits: [], source: 'none', alternatives: [] };
  });
 } };
}

test('coverage setting changes the real rescue decision without weakening direct hits', async () => {
 const low = setup(0.1, 3), high = setup(0.9, 3);
 await low.run(); await high.run();
 assert.equal(low.calls, 0); assert.equal(high.calls, 1); assert.equal(high.seen.length, 3);
});

test('an identical rescue plan is skipped only after a complete first pass', async () => {
 const terms=['nasopharyngeal tube','nasal tube','feeding tube','nasal feeding tube'];
 const done=setup(0.9,4),incomplete=setup(0.9,4);
 incomplete.qs.searchIncomplete={reason:'linear-files',total:2,remaining:1};
 await done.run({extraTerms:terms,forceSearchTerms:terms});
 await incomplete.run({extraTerms:terms,forceSearchTerms:terms});
 assert.equal(done.calls,1);assert.deepEqual(done.seen,[]);
 assert.equal(incomplete.calls,1);assert.deepEqual(incomplete.seen,terms);
});

test('configured term limit is enforced in the actual JSON rescue plan', async () => {
 const f = setup(0.9, 4); await f.run(); assert.equal(f.calls, 1); assert.equal(f.seen.length, 4);
 const raw = JSON.stringify({ queries: Array.from({ length: 30 }, (_, i) => `query number ${i}`), aliases: [] });
 assert.equal(parseRescuePlan(raw, [], 6).queries.length, 6);
 assert.equal(parseRescuePlan(raw, [], 100).queries.length, 20);
});

test('shelf margin affects rescue only when the answer remains partial', async () => {
 const low = setup(0.1, 3, 0.6), high = setup(0.1, 3, 0.95);
 for (const f of [low, high]) f.bundle.cursor.shelf = [{ score: 100 }, { score: 80 }];
 await low.run(); await high.run();
 assert.equal(low.calls, 1); assert.equal(high.calls, 0);
});

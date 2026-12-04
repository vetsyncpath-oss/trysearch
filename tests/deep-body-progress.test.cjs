const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, planner, load, DebugLogger, u } = require('./runtime.cjs');
const { SearchExecution } = load('library/SearchExecution');
const { LibraryExtendedPass } = load('library/LibraryExtendedPass');
const concept = { source: 'needle', terms: ['needle'], class: 'nosology', isMain: true, weight: 1, synonyms: [] };
const match = (path, page) => ({ transFilePath: path, pdfPath: path + '.pdf', page, score: 1, snippet: 'needle', perConcept: [true] });

function contour(extractedText = 'needle') {
 const C = methodClass('library/LibraryBodyContour.ts', 'LibraryBodyContour', ['tryBodyFallback', 'acquireBodyMatches'],
  { ...u, ...planner, DebugLogger, isMainConcept: c => c.isMain === true, LINEAR_L1_MAX_FILES_DEFAULT: 60 });
 const p = new C(), first = match('a.md', 1), later = match('b.md', 2), counts = { linear: 0, gather: 0 };
 p.host = { DEFAULT_MAX_HITS: 5, plugin: { settings: {}, bodySearchCache: { getDfCorpus: () => null,
  searchBatch: async () => ({ matches: [{ ...first }], conceptHitMask: [true] }) } },
  translationIndex: { getAllTransPathsSync: () => ['a.md', 'b.md'], findRareTerms: async () => { counts.linear++; return [later]; } } };
 p.gatherDeepFromBodyMatches = async (matches, opts, bundle) => {
  counts.gather++; bundle.hits = [{ filePath: 'a', heading: 'Needle', text: extractedText, pdfPage: 1 }];
  bundle.cursor = { cursorId: 'c', shelf: [], currentIndex: 0 }; return bundle;
 };
 p.bodyBuildShelf = async matches => ({ shelf: matches.map(m => ({ outlinePath: m.transFilePath, bookName: m.transFilePath, heading: 'needle', score: m.score })) });
 return { p, counts };
}

test('a verified first body hit releases supplemental linear search to the shelf task', async () => {
 const { p, counts } = contour(), qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 const result = await p.tryBodyFallback([concept], { deepMode: true }, { hits: [], source: 'none' }, [], qs);
 assert.equal(result.hits.length, 1); assert.equal(counts.linear, 0); assert.equal(typeof qs.deferredBodySearch, 'function');
 const batches = []; for await (const shelf of qs.deferredBodySearch()) batches.push(...shelf);
 assert.equal(counts.linear, 1); assert.deepEqual(batches.map(s => s.outlinePath), ['a.md', 'b.md']);
});

test('background search covers the scope in separate waves rather than stopping after the first 20 files', async () => {
 const { p } = contour(), paths = Array.from({ length: 45 }, (_, i) => `f${i}.translations.md`), batches = [];
 p.host.translationIndex.getAllTransPathsSync = () => paths;
 p.host.plugin.bodySearchCache.searchBatch = async files => ({ matches: [match(files[0], 1)], conceptHitMask: [true] });
 p.host.translationIndex.findRareTerms = async (_concepts, opts) => { batches.push(opts.scopeFiles); assert.equal(opts.fullScan, true); return []; };
 const qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 await p.tryBodyFallback([concept], { deepMode: true }, { hits: [], source: 'none' }, [], qs);
 let waves = 0; for await (const _shelf of qs.deferredBodySearch()) waves++;
 assert.equal(waves, 3); assert.deepEqual(batches.map(b => b.length), [20, 20, 5]);
 assert.deepEqual(new Set(batches.flat()), new Set(paths));
});

test('unconfirmed extracted text keeps the supplemental search synchronous', async () => {
 const { p, counts } = contour('unrelated text'), qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 // Remove the matching heading too: it must not prove the query by itself.
 p.gatherDeepFromBodyMatches = async (matches, opts, bundle) => {
  counts.gather++; bundle.hits = [{ filePath: 'a', heading: 'Other', text: 'unrelated' }];
  bundle.cursor = { cursorId: 'c', shelf: [], currentIndex: 0 }; return bundle;
 };
 await p.tryBodyFallback([concept], { deepMode: true }, { hits: [], source: 'none' }, [], qs);
 assert.equal(counts.linear, 1); assert.equal(counts.gather, 2); assert.equal(qs.deferredBodySearch, undefined);
});

test('background shelf additions preserve selected source and never modify delivered hits', async () => {
 const events = [], host = { shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: [(c,n) => events.push(n)] };
 const ext = new LibraryExtendedPass(host), current = { outlinePath: 'a', heading: 'A', score: 1 };
 const cursor = { cursorId: 'c', shelf: [current], currentIndex: 0 }, hit = { text: 'original' };
 const bundle = { cursor, hits: [hit] }, qs = { execution: new SearchExecution() };
 await ext.runDeferredBodySearch(qs, bundle, cursor, async function* () { yield [current, { outlinePath: 'b', heading: 'B', score: 10 }]; });
 assert.equal(cursor.shelf.length, 2); assert.equal(cursor.shelf[cursor.currentIndex], current);
 assert.deepEqual(bundle.hits, [hit]); assert.deepEqual(events, [1]);
});

test('background results are discarded when the cursor was replaced', async () => {
 const events = [], ext = new LibraryExtendedPass({ shelfAssembly: {}, expansionReadyCallbacks: [() => events.push(1)] });
 const cursor = { cursorId: 'c', shelf: [], currentIndex: -1 }, bundle = { cursor }, qs = { execution: new SearchExecution() };
 await ext.runDeferredBodySearch(qs, bundle, cursor, async function* () { bundle.cursor = { ...cursor }; yield [{ outlinePath: 'b', heading: 'B', score: 1 }]; });
 assert.deepEqual(cursor.shelf, []); assert.deepEqual(events, []);
});

test('background waves normalize body scores together and retain the current source', async () => {
 const ext = new LibraryExtendedPass({ shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: [] });
 const current = { outlinePath: 'a', heading: 'A', score: 100, rawScore: 10, scoreOrigin: 'body' };
 const cursor = { cursorId: 'c', shelf: [current], currentIndex: 0 }, bundle = { cursor }, qs = { execution: new SearchExecution() };
 await ext.runDeferredBodySearch(qs, bundle, cursor, async function* () {
  yield [{ outlinePath: 'b', heading: 'B', score: 100, rawScore: 20, scoreOrigin: 'body' }];
 });
 assert.equal(cursor.shelf[0].outlinePath, 'b'); assert.equal(current.score, 50);
 assert.equal(cursor.shelf[cursor.currentIndex], current);
});

test('equal linear evidence has equal rank across batches with different indexed maxima', async () => {
 const ext = new LibraryExtendedPass({ shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: [] });
 const cursor = { cursorId: 'c', shelf: [], currentIndex: -1 }, bundle = { cursor }, qs = { execution: new SearchExecution() };
 const entry=(path,raw,linear,scaled)=>({outlinePath:path,heading:path,score:100,scoreOrigin:'body',isLinear:linear,bodyRawScore:raw,rawScore:scaled});
 await ext.runDeferredBodySearch(qs,bundle,cursor,async function*(){
  yield [entry('i1',10,false,10),entry('l1',50,true,9.9)];
  yield [entry('i2',100,false,100),entry('l2',50,true,99)];
 });
 const a=cursor.shelf.find(e=>e.outlinePath==='l1'),b=cursor.shelf.find(e=>e.outlinePath==='l2');
 assert.equal(a.score,b.score);assert.equal(a.rawScore,b.rawScore);
});

test('a later wave improves evidence for an existing chapter without duplicating it', async () => {
 const events = [], ext = new LibraryExtendedPass({ shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: [(_c, n) => events.push(n)] });
 const current = { outlinePath: 'a', heading: 'A', score: 10, visited: true, currentPage: 3, retrievalQuality: { status: 'partial' } };
 const cursor = { cursorId: 'c', shelf: [current], currentIndex: 0 }, bundle = { cursor }, qs = { execution: new SearchExecution() };
 await ext.runDeferredBodySearch(qs, bundle, cursor, async function* () {
  yield [{ outlinePath: 'a', heading: 'A', score: 20, retrievalQuality: { status: 'direct' }, matchExcerpt: 'proof' }];
 });
 assert.equal(cursor.shelf.length, 1); assert.equal(cursor.shelf[0], current);
 assert.equal(current.retrievalQuality.status, 'direct'); assert.equal(current.currentPage, 3); assert.equal(current.visited, true);
 assert.deepEqual(events, [0]);
});

test('a domain wave upgrades a weak shelf entry using only allowed translations', async () => {
 const quality=load('library/RetrievalQuality');
 const requirements=quality.searchRequirements([concept]);
 const direct=quality.assessRetrieval('', 'Needle is present.', requirements);
 const current={outlinePath:'book.md',heading:'Needle',score:1,needsSourceCheck:true,
  selected:true,visited:true,currentPage:4,retrievalQuality:quality.assessRetrieval('Needle','',requirements)};
 const cursor={cursorId:'c',shelf:[current],currentIndex:0};
 const searched=[];
 const ext=new LibraryExtendedPass({
  intake:{detectDomainsFromConcepts:()=>['domain']},
  bodyContour:{searchDomainShelfEntries:async(_cs,_opts,_tokens,_qs,paths)=>{
   searched.push(paths);
   return [{outlinePath:'book.md',heading:'Needle',score:20,retrievalQuality:direct}];
  }},
  shelfAssembly:{preResolveShelfTranslations:async()=>{}},expansionReadyCallbacks:[],
 });
 ext.deferredRoundBoundaryYield=async()=>{};
 ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['allowed.translations.md','outside.translations.md'])});
 const ctx={concepts:[concept],opts:{},scoreTokens:[],qs:{se:{},translationPaths:()=>new Set(['allowed.translations.md'])}};
 assert.equal(await ext.runDeferredDomainRound(ctx,{cursor}),1);
 assert.deepEqual(searched,[['allowed.translations.md']]);
 assert.equal(cursor.shelf.length,1);
 assert.equal(cursor.shelf[cursor.currentIndex],current);
 assert.equal(current.retrievalQuality.status,'direct');
 assert.equal(current.needsSourceCheck,undefined);
 assert.equal(current.selected,true);
 assert.equal(current.currentPage,4);
});

test('cancelling a background search prevents subsequent waves from updating the shelf', async () => {
 const ext = new LibraryExtendedPass({ shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: [] });
 const cursor = { cursorId: 'c', shelf: [], currentIndex: -1 }, bundle = { cursor }, execution = new SearchExecution();
 await assert.rejects(ext.runDeferredBodySearch({ execution }, bundle, cursor, async function* () {
  yield [{ outlinePath: 'a', heading: 'A', score: 1 }];
  execution.cancel(); yield [{ outlinePath: 'b', heading: 'B', score: 2 }];
 }), { name: 'AbortError' });
 assert.deepEqual(cursor.shelf.map(e => e.outlinePath), ['a']);
});

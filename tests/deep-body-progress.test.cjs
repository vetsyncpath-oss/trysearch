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
 p.emergencyIdfRerank = async () => {};
 return { p, counts };
}

test('a verified first body hit releases supplemental linear search to the shelf task', async () => {
 const { p, counts } = contour(), qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 const result = await p.tryBodyFallback([concept], { deepMode: true }, { hits: [], source: 'none' }, [], qs);
 assert.equal(result.hits.length, 1); assert.equal(counts.linear, 0); assert.equal(typeof qs.deferredBodySearch, 'function');
 const batches = []; for await (const shelf of qs.deferredBodySearch()) batches.push(...shelf);
 // The indexed result was already delivered; only the independent linear hit
 // needs to be added again in the continuation.
 assert.equal(counts.linear, 1); assert.deepEqual(batches.map(s => s.outlinePath), ['b.md']);
});

test('the complete continuation retains all files in five-file waves', async () => {
 const { p } = contour(), paths = Array.from({ length: 45 }, (_, i) => `f${i}.translations.md`), batches = [];
 p.host.translationIndex.getAllTransPathsSync = () => paths;
 p.host.plugin.bodySearchCache.searchBatch = async files => ({ matches: [match(files[0], 1)], conceptHitMask: [true] });
 p.host.translationIndex.findRareTerms = async (_concepts, opts) => { batches.push(opts.scopeFiles); assert.equal(opts.fullScan, true); return []; };
 const qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 await p.tryBodyFallback([concept], { deepMode: true }, { hits: [], source: 'none' }, [], qs);
 let waves = 0; for await (const _shelf of qs.deferredBodySearch()) waves++;
 assert.equal(waves, 16); assert.deepEqual(batches.map(b => b.length), Array(9).fill(5));
 assert.deepEqual(new Set(batches.flat()), new Set(paths));
});

test('force deep delivers an indexed first result and checks the rest in bounded waves', async () => {
 const { p, counts } = contour(), paths = Array.from({ length: 45 }, (_, i) => `f${i}.translations.md`), scopes = [];
 p.host.translationIndex.getAllTransPathsSync = () => paths;
 p.host.plugin.bodySearchCache.searchBatch = async files => ({ matches: [match(files[0], 1)], conceptHitMask: [true] });
 p.host.translationIndex.findRareTerms = async (_concepts, opts) => { scopes.push(opts.scopeFiles); return []; };
 const qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 const result = await p.tryBodyFallback([concept], { deepMode: true, forceBodySearch: true }, { hits: [], source: 'none' }, [], qs);
 assert.equal(result.hits.length,1);assert.equal(counts.linear,0);assert.equal(typeof qs.deferredBodySearch,'function');
 for await (const _ of qs.deferredBodySearch()) {}
 assert.deepEqual(scopes.map(s=>s.length),Array(9).fill(5));
});

test('a completed smaller linear continuation retains an earlier wider budget warning', async () => {
 const {p}=contour(), qs={se:{bodyLinearFallbackEnabled:true},execution:new SearchExecution()};
 const initial={reason:'linear-files',total:10,remaining:8};qs.searchIncomplete=initial;
 const result=await p.tryBodyFallback([concept],{deepMode:true},{hits:[],source:'none',searchIncomplete:initial},[],qs);
 assert.deepEqual(result.searchIncomplete,initial);
 for await (const _ of qs.deferredBodySearch()) {}
 assert.deepEqual(qs.searchIncomplete,initial);assert.deepEqual(result.searchIncomplete,initial);
});

test('a disabled linear supplement cannot claim the remaining files were verified', async () => {
 const {p}=contour(), initial={reason:'linear-files',total:10,remaining:8};
 const qs={se:{bodyLinearFallbackEnabled:false},execution:new SearchExecution(),searchIncomplete:initial};
 const result=await p.tryBodyFallback([concept],{deepMode:true},{hits:[],source:'none',searchIncomplete:initial},[],qs);
 for await (const _ of qs.deferredBodySearch()) {}
 assert.equal(result.searchIncomplete,initial);assert.equal(qs.searchIncomplete,initial);
});

test('the first body result resolves at most 10 indexed files and the rest reach the shelf', async () => {
 const { p } = contour(), paths = Array.from({ length: 45 }, (_, i) => `f${i}.translations.md`);
 const matches = paths.map(path => match(path, 1)); let firstWave,linearCalls=0;const cacheScopes=[];
 p.host.translationIndex.getAllTransPathsSync = () => paths;
 p.host.plugin.bodySearchCache.searchBatch = async files => {cacheScopes.push([...files]);return { matches: matches.filter(m => files.includes(m.transFilePath)), conceptHitMask: [true] };};
 p.host.translationIndex.findRareTerms = async () => {linearCalls++;return [];};
 p.gatherDeepFromBodyMatches = async (found, _opts, bundle) => {
  firstWave = found.map(m => m.transFilePath); bundle.hits = [{ filePath: 'f0', heading: 'needle', text: 'needle', pdfPage: 1 }];
  bundle.cursor = { cursorId: 'c', shelf: [], currentIndex: 0 }; return bundle;
 };
 const qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 await p.tryBodyFallback([concept], { deepMode: true }, { hits: [], source: 'none' }, [], qs);
 assert.deepEqual(firstWave, paths.slice(0, 10));
 assert.deepEqual(cacheScopes,[paths.slice(0,10)]);
 const iterator=qs.deferredBodySearch()[Symbol.asyncIterator](),first=await iterator.next();
 assert.deepEqual(first.value.map(e=>e.outlinePath),paths.slice(10,15));assert.equal(linearCalls,0);
 const emitted = [...first.value.map(e=>e.outlinePath)];for await (const shelf of {[Symbol.asyncIterator]:()=>iterator}) emitted.push(...shelf.map(e => e.outlinePath));
 assert.ok(paths.slice(10).every(path => emitted.includes(path)));
 assert.equal(new Set(cacheScopes.flat()).size,45);assert.equal(cacheScopes.flat().length,45);
});

test('an unusable initial indexed hit does not hide sources in later files', async () => {
 const {p}=contour(),paths=Array.from({length:15},(_,i)=>`f${i}.translations.md`),scopes=[];
 p.host.translationIndex.getAllTransPathsSync=()=>paths;
 p.host.plugin.bodySearchCache.searchBatch=async files=>{
  scopes.push([...files]);
  return {matches:files.map((path,i)=>({...match(path,1),snippet:path===paths[12]?'needle':'unrelated'})),conceptHitMask:[true]};
 };
 const qs={se:{bodyLinearFallbackEnabled:true},execution:new SearchExecution()};
 const found=await p.acquireBodyMatches([concept],{deepMode:true},qs,undefined,true);
 assert.deepEqual(scopes.map(s=>s.length),[10,15]);
 assert.ok(found.some(m=>m.transFilePath===paths[12]));
 assert.equal(qs.deferredBodyIndexedPaths,undefined);
});

test('a hyphenated unindexed breed remains the linear chapter driver', async () => {
 const {p}=contour(),breed={source:'кавалер-кинг-чарльз-спаниель',terms:['cavalier king charles spaniel'],class:'species',isMain:false},
  lab={source:'тромбоциты',terms:['platelets'],class:'laboratory',isMain:true};
 let options;p.host.plugin.settings.bodySearchCacheEnabled=false;
 p.host.translationIndex.findRareTerms=async(_cs,opts)=>{options=opts;return [];};
 await p.acquireBodyMatches([breed,lab],{}, {se:{}});
 assert.equal(options.matchScope,'chapter');assert.equal(options.driverConceptIdx,0);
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

test('a source-backed partial result releases linear work while preserving the missing qualifier', async () => {
 const { p, counts } = contour();
 const acute = { source: 'острая задержка мочи', terms: ['острая задержка мочи', 'задержка мочи'],
  class: 'nosology', isMain: true, weight: 3, synonyms: [] };
 p.host.plugin.bodySearchCache.searchBatch = async () => ({ matches: [{ ...match('a.md', 1), snippet: 'задержка мочи' }], conceptHitMask: [true] });
 p.gatherDeepFromBodyMatches = async (_matches, _opts, bundle) => {
  counts.gather++; bundle.hits = [{ filePath: 'a', heading: 'Задержка мочи', text: 'Задержка мочи у собаки.', pdfPage: 1 }];
  bundle.cursor = { cursorId: 'c', shelf: [], currentIndex: 0 }; return bundle;
 };
 const qs = { se: { bodyLinearFallbackEnabled: true }, execution: new SearchExecution() };
 const result = await p.tryBodyFallback([acute], { deepMode: true }, { hits: [], source: 'none' }, [], qs);
 assert.equal(result.hits.length, 1); assert.equal(counts.linear, 0); assert.equal(typeof qs.deferredBodySearch, 'function');
 const q = load('library/RetrievalQuality');
 const quality = q.assessRetrieval('', result.hits[0].text, q.searchRequirements([acute]));
 assert.equal(quality.status, 'partial'); assert.ok(quality.missing.includes('острый'));
 for await (const _ of qs.deferredBodySearch()) {}
 assert.equal(counts.linear, 1);
});

test('an explicit synchronous override keeps the body supplement before the result', async () => {
 const { p, counts } = contour(), qs = { se: { bodyLinearFallbackEnabled: true, deferredExtendedPass: true }, execution: new SearchExecution() };
 await p.tryBodyFallback([concept], { deepMode: true, deferredExtendedPass: false }, { hits: [], source: 'none' }, [], qs);
 assert.equal(counts.linear, 1); assert.equal(qs.deferredBodySearch, undefined);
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

test('a stronger body result improves a duplicate inserted while metadata was loading', async () => {
 const current = { outlinePath: 'a', heading: 'A', score: 1, visited: true };
 const cursor = { cursorId: 'c', shelf: [current], currentIndex: 0 }, bundle = { cursor }, qs = { execution: new SearchExecution() };
 const ext = new LibraryExtendedPass({ shelfAssembly: { preResolveShelfTranslations: async () => {
  cursor.shelf.push({ outlinePath: 'b', heading: 'B', score: 2, retrievalQuality: { status: 'partial' } });
 } }, expansionReadyCallbacks: [] });
 await ext.runDeferredBodySearch(qs, bundle, cursor, async function* () {
  yield [{ outlinePath: 'b', heading: 'B', score: 20, retrievalQuality: { status: 'direct' }, matchExcerpt: 'proof' }];
 });
 const matches = cursor.shelf.filter(row => row.outlinePath === 'b');
 assert.equal(matches.length, 1); assert.equal(matches[0].retrievalQuality.status, 'direct');
 assert.equal(matches[0].matchExcerpt, 'proof'); assert.equal(cursor.shelf[cursor.currentIndex], current);
});

test('body evidence replacing an old parent row does not retain stale parent-only proof', async () => {
 const current = { outlinePath: 'a', heading: 'A', score: 1, visited: true, parentCandidate: true,
  needsSourceCheck: true, isWeakAlternative: true, retrievalQuality: { status: 'partial' },
  originalBodyEvidence: { status: 'confirmed', current: () => true, pages: [{ page: 1, snippet: 'old' }] } };
 const cursor = { cursorId: 'c', shelf: [current], currentIndex: 0 }, bundle = { cursor };
 const ext = new LibraryExtendedPass({ shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: [] });
 await ext.runDeferredBodySearch({ execution: new SearchExecution() }, bundle, cursor, async function* () {
  yield [{ outlinePath: 'a', heading: 'A', score: 20, retrievalQuality: { status: 'direct' }, matchExcerpt: 'new proof' }];
 });
 assert.equal(cursor.shelf[cursor.currentIndex], current); assert.equal(current.visited, true);
 assert.notEqual(current.parentCandidate, true); assert.equal(current.originalBodyEvidence, undefined);
 assert.notEqual(current.needsSourceCheck, true); assert.notEqual(current.isWeakAlternative, true);
 assert.equal(current.matchExcerpt, 'new proof');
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

test('a completed continuation clears its own warning but preserves provider timeout', async () => {
 const {p}=contour(), timeout={reason:'provider-timeout',total:1,remaining:1};
 const qs={se:{bodyLinearFallbackEnabled:true},execution:new SearchExecution(),searchIncomplete:timeout};
 const result=await p.tryBodyFallback([concept],{deepMode:true},{hits:[],source:'none',searchIncomplete:timeout},[],qs);
 assert.equal(result.searchIncomplete.reason,'provider-timeout');
 assert.equal(result.searchIncomplete.additional[0].reason,'linear-files');
 for await (const _ of qs.deferredBodySearch()) {}
 assert.deepEqual(qs.searchIncomplete,timeout);assert.deepEqual(result.searchIncomplete,timeout);
});

test('matching file counts do not let a later scan clear an earlier warning of unknown scope', async () => {
 const {p}=contour(), initial={reason:'linear-files',total:2,remaining:1};
 const qs={se:{bodyLinearFallbackEnabled:true},execution:new SearchExecution(),searchIncomplete:initial};
 const result=await p.tryBodyFallback([concept],{deepMode:true},{hits:[],source:'none',searchIncomplete:initial},[],qs);
 for await (const _ of qs.deferredBodySearch()) {}
 assert.deepEqual(qs.searchIncomplete,initial);assert.deepEqual(result.searchIncomplete,initial);
});

test('Force Deep ranks all indexed files before returning the first answer',async()=>{
 const {p}=contour(),paths=Array.from({length:25},(_,i)=>`book-${i}.translations.md`),scopes=[];let resolvedCount=0;
 const concepts=[{source:'ретикулоциты',terms:['ретикулоциты'],class:'laboratory',isMain:true,weight:2,synonyms:[]},
  {source:'кролики',terms:['кролики'],class:'species',isMain:false,weight:1,synonyms:[]}];
 p.host.translationIndex.getAllTransPathsSync=()=>paths;
 p.host.plugin.bodySearchCache.searchBatch=async files=>{
  scopes.push([...files]);
  const matches=files.map((path,i)=>({transFilePath:path,pdfPath:path+'.pdf',page:1,
   snippet:'Ретикулоциты у кроликов',perConcept:[true,true],score:path===paths[22]?100:1})).sort((a,b)=>b.score-a.score);
  return {matches,conceptHitMask:[true,true]};
 };
 p.gatherDeepFromBodyMatches=async(found,_opts,bundle)=>{
  resolvedCount=found.length;
  const top=found[0];bundle.hits=[{filePath:top.transFilePath,heading:'Гематология',text:top.snippet,pdfPage:1}];
  bundle.cursor={cursorId:'c',shelf:[],currentIndex:0};return bundle;
 };
 const qs={se:{bodyLinearFallbackEnabled:true},execution:new SearchExecution()};
 const result=await p.tryBodyFallback(concepts,{deepMode:true,forceBodySearch:true},{hits:[],source:'none'},[],qs);
 assert.deepEqual(scopes,[paths]);assert.equal(result.hits[0].filePath,paths[22]);
 assert.equal(resolvedCount,paths.length);
 assert.equal(qs.deferredBodyIndexedPaths,undefined);
});

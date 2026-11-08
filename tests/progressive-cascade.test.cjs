const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, load, DebugLogger, TFile } = require('./runtime.cjs');
const { SearchExecutionRegistry } = load('library/SearchExecution');
const { LibraryExtendedPass } = load('library/LibraryExtendedPass');
const { LibraryRescueStage } = load('library/LibraryRescueStage');
const { freshSearchBundle } = load('library/RetrievalQuality');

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
 let scheduled, rounds = 0, rescueCalls = 0, waveCalls = 0, parentResumes = 0;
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
   if (opts.rescueRound) {
    assert.equal(opts.backgroundParentPass,false);assert.equal(opts.allowRescueContinuation,true);
    qs.parentBodyContinuation={concepts:[concept],scoreTokens:[],opts,
     hasPending:()=>parentResumes<2,resume:async mode=>{assert.deepEqual(mode,{maxTurns:1});parentResumes++;
      return [{filePath:'parent'+parentResumes,heading:'Задержка мочи',score:1}];}};
    return better;
   }
   qs.deferredBodySearch = async function* () { for (let i=0;i<4;i++) { waveCalls++; yield [row(i?'later'+i:'wave')]; } };
   return first;
  },
  rescue: new LibraryRescueStage({ plugin: {}, aliasState: null, recordRescueOutcome() {} }, { llmCall: async () => {
   assert.equal(waveCalls,1,'recovery must not wait for the entire body queue');
   rescueCalls++; return JSON.stringify({ queries: ['acute urinary retention'], aliases: [] });
  } }),
  deep:{gatherDeep:async()=>{const path='parent'+parentResumes;return {...better,hits:[hit(path,'Острая задержка мочи у собак.')],
   cursor:{...better.cursor,outlinePath:path,bookName:path,shelf:[row(path)]}};}},
 });
 const delivered = await retriever.gather('острая задержка мочи', { deepMode: true });
 assert.equal(delivered.hits[0].filePath, 'first'); assert.equal(delivered.hits[0].retrievalQuality.status, 'partial');
 const Summary = methodClass('library/LibraryChapterSummary.ts', 'LibraryChapterSummary', ['asGroundingText']);
 const summary = new Summary(); summary.host = { DEFAULT_MAX_CHARS: 10000, noteName: p => p, makeCiteWithAlias: (p, n) => `${p}#${n}` };
 assert.match(summary.asGroundingText(delivered), /Частично соответствующий источник\. Не подтверждены условия: острый/);
 assert.equal(waveCalls, 0); assert.equal(rescueCalls, 0); assert.equal(rounds, 1); assert.ok(scheduled);
 await extended.runDeferredBodySearch(scheduled.qs, delivered, delivered.cursor, scheduled.task);
 assert.equal(waveCalls, 4); assert.equal(rescueCalls, 1); assert.equal(rounds, 2);assert.equal(parentResumes,2);
 assert.equal(delivered.hits[0].filePath, 'first');
 assert.ok(delivered.cursor.shelf.some(entry => entry.outlinePath === 'wave'));
 assert.ok(delivered.cursor.shelf.some(entry => entry.outlinePath === 'better'));
 assert.ok(delivered.cursor.shelf.some(entry => entry.outlinePath === 'parent2'));
});

test('an empty body result resumes unfinished parents synchronously rather than losing the only answer', async () => {
 const Retriever = methodClass('library/LibraryRetriever.ts', 'LibraryRetriever', ['gather', 'finalizeQueryQuality'],
  { DebugLogger, TFile, isLowConfidenceMainAnchor: () => false, freshSearchBundle });
 const concept = { source: 'задержка мочи', terms: ['задержка мочи'], class: 'nosology', isMain: true, weight: 3, synonyms: [] };
 const candidate = { filePath: 'parent.md', heading: 'Уретра', noteName: 'parent', score: 1 };
 let resumes = 0, deepCalls = 0, mode;
 const retriever = new Retriever();
 Object.assign(retriever, { searchExecutions: new SearchExecutionRegistry(), _activeGathers: 0,
  beginTrace: () => null, endTrace: () => {},
  getSearchEngineSnapshot: () => ({ rescueEnabled: false, obsidianTerminalFallbackEnabled: false }),
  cursorNav: {}, getChapterRange: async () => null, extendedPass: { maybeLaunchDeferredExtendedPass: () => {} },
  gatherInner: async (_input, _opts, qs) => {
   qs.resolvedConcepts = [concept]; qs.searchIncomplete = { reason: 'parent-incomplete', total: 13, remaining: 1 };
   qs.parentBodyContinuation = { concepts: [concept], scoreTokens: ['задержка'], opts: {},
    resume: async received => { resumes++; mode = received; return [candidate]; }, getIncomplete: () => undefined };
   return { source: 'none', note: null, hits: [], alternatives: [] };
  },
  deep: { gatherDeep: async (_input, _opts, candidates) => {
   deepCalls++; assert.deepEqual(candidates, [candidate]);
   return { source: 'library', note: null, alternatives: [], hits: [{ filePath: 'parent.md', noteName: 'parent',
    heading: 'Задержка мочи', text: 'Задержка мочи у собаки.', source: 'pdf', pdfName: 'parent.pdf', pdfPage: 1 }] };
  } },
 });
 const result = await retriever.gather('задержка мочи', { deepMode: true });
 assert.equal(resumes, 1); assert.deepEqual(mode, { synchronous: true }); assert.equal(deepCalls, 1);
 assert.equal(result.hits[0].filePath, 'parent.md'); assert.equal(result.searchIncomplete, undefined);
});

test('an answer with a shelf schedules unfinished parents instead of awaiting them', async () => {
 const Retriever = methodClass('library/LibraryRetriever.ts', 'LibraryRetriever', ['gather'],
  { DebugLogger, TFile, isLowConfidenceMainAnchor: () => false, freshSearchBundle });
 let resumes = 0, launches = 0;
 const retriever = new Retriever(), cursor = { cursorId: 'c', shelf: [], currentIndex: -1 };
 Object.assign(retriever, { searchExecutions: new SearchExecutionRegistry(), _activeGathers: 0,
  beginTrace: () => null, endTrace: () => {}, getSearchEngineSnapshot: () => ({ rescueEnabled: false }),
  finalizeQueryQuality: async bundle => bundle,
  gatherInner: async (_input, _opts, qs) => {
   qs.parentBodyContinuation = { concepts: [], scoreTokens: [], opts: {}, resume: async () => { resumes++; return []; } };
   return { source: 'library', note: null, cursor, hits: [{ text: 'supported', retrievalQuality: { status: 'direct' } }] };
  },
  extendedPass: { maybeLaunchDeferredExtendedPass: qs => { assert.ok(qs.parentBodyContinuation); launches++; } },
 });
 await retriever.gather('term', { deepMode: true });
 assert.equal(resumes, 0); assert.equal(launches, 1);
});

test('a provisional title that fails deep extraction still runs recovery', async () => {
 const Retriever=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gather','finalizeQueryQuality'],{DebugLogger,TFile,isLowConfidenceMainAnchor:()=>false,freshSearchBundle});
 const concept={source:'needle',terms:['needle'],class:'nosology',isMain:true,synonyms:[]};let attempts=0;
 const recovered={source:'library',note:null,alternatives:[],hits:[{filePath:'b',noteName:'b',heading:'needle',text:'needle in body',source:'pdf',pdfName:'b.pdf',pdfPage:2}]};
 const retriever=new Retriever();Object.assign(retriever,{
  searchExecutions:new SearchExecutionRegistry(),_activeGathers:0,beginTrace:()=>null,endTrace:()=>{},
  getChapterRange:async()=>null,
  getSearchEngineSnapshot:()=>({rescueEnabled:false,obsidianTerminalFallbackEnabled:false}),
  gatherInner:async(_input,_opts,qs)=>{qs.resolvedConcepts=[concept];qs.provisionalCandidateFirst={scoreTokens:['needle']};return {source:'none',note:null,hits:[],alternatives:[]};},
  extendedPass:{runQueryFallbackChain:async(_cs,_opts,_bundle,tokens)=>{attempts++;assert.deepEqual(tokens,['needle']);return {extendedCandidates:[],bodyBundle:recovered};},maybeLaunchDeferredExtendedPass:()=>{}},
 });
 const result=await retriever.gather('needle',{deepMode:true});assert.equal(attempts,1);assert.equal(result.hits[0].filePath,'b');
 assert.equal(result.hits[0].retrievalQuality.status,'direct');
});

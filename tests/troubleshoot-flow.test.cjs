const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,TFile,DebugLogger,load}=require('./runtime.cjs');

test('cold kind-cache insert and bounded eviction use class constants without throwing',async()=>{
 const owner={KIND_CACHE_MAX:2,PDF_BINARY_PAGE_CACHE_MAX:2};let calls=0;
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['resolveFileKindCached'],{
  LibraryRetriever:owner, TFile, DebugLogger,
  detectLibraryFileKindV2:async()=>{calls++;return {kind:'book',confidence:'outline'};},
 });
 const p=new C();p.kindCache=new Map();p.pdfBinaryPageCache=new Map([['a',1],['b',2],['c',3]]);p.kindContentCache=new Map();
 p.app={vault:{getAbstractFileByPath:(path)=>new TFile(path)}};
 for(const path of ['one.md','two.md','three.md'])assert.equal((await p.resolveFileKindCached(path,null,0)).kind,'book');
 assert.equal(p.kindCache.size,2);assert.equal(p.pdfBinaryPageCache.size,2);
 assert.equal((await p.resolveFileKindCached('three.md',null,0)).kind,'book');assert.equal(calls,3);
});

test('missing outline provider permits body recovery except an explicit outline-only request',()=>{
 const {LIBRARY_CURSOR_VERSION}=load('library/LibraryRetrieverTypes');
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['validateGatherPreconditions'],{DebugLogger,LIBRARY_CURSOR_VERSION});
 const p=new C();p.libraryApi=()=>null;
 assert.equal(p.validateGatherPreconditions({}).shouldReturn,false);
 assert.equal(p.validateGatherPreconditions({forceLibraryMode:true}).shouldReturn,true);
 assert.equal(p.validateGatherPreconditions({forceLibraryMode:true,forceBodySearch:true}).shouldReturn,false);
});

test('pseudo-chapter decision uses page count rather than number of dictionary entries',async()=>{
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['resolvePseudoChapterFiles'],{PSEUDO_CHAPTER_MAX_PAGES:60});
 const p=new C();p.host={kindCache:new Map(),plugin:{bodySearchCache:{get:async(path)=>path==='book'?{pagesCount:500,termPages:new Map([['word',[1]]])}:{pagesCount:10,termPages:new Map(Array.from({length:80},(_,i)=>[String(i),[1]]))}}}};
 const pairs=['book','article'].map(transFilePath=>({m:{transFilePath},outline:null}));
 const result=await p.resolvePseudoChapterFiles(pairs);assert.equal(result.get('book'),false);assert.equal(result.get('article'),true);
});

test('diagnostic runner forwards the explicitly selected deep mode',async()=>{
 let received;
 const C=methodClass('library/GoldenRunner.ts','GoldenRunner',['runBaseline'],{
  runGoldenBatch:async(plugin,runs,mode)=>{received={plugin,runs,mode};return 'report';},
 });
 const runner=new C();runner.plugin={name:'fixture'};
 assert.equal(await runner.runBaseline(2,'deep'),'report');
 assert.deepEqual(received,{plugin:runner.plugin,runs:2,mode:'deep'});
});

function gatherHarness(gatherInner){
 const {SearchExecutionRegistry}=load('library/SearchExecution');
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gather'],{
  DebugLogger,TFile,isLowConfidenceMainAnchor:()=>false,
 });
 const p=new C();Object.assign(p,{
  searchExecutions:new SearchExecutionRegistry(),_activeGathers:0,
  beginTrace:()=>null,endTrace:()=>{},getSearchEngineSnapshot:()=>({rescueEnabled:false,obsidianTerminalFallbackEnabled:true}),
  gatherInner,finalizeQueryQuality:async b=>b,
  extendedPass:{maybeLaunchDeferredExtendedPass:()=>{}},
 });
 return p;
}

test('a limited body search reports incompleteness on the delivered bundle',async()=>{
 const p=gatherHarness(async(_input,_opts,qs)=>{
  qs.searchIncomplete={reason:'linear-files',total:49,remaining:1};
  return {note:null,source:'library',hits:[{filePath:'a',heading:'A',text:'A',retrievalQuality:{status:'direct'}}]};
 });
 const result=await p.gather('A');
 assert.deepEqual(result.searchIncomplete,{reason:'linear-files',total:49,remaining:1});
});

test('a partial result is retained while an independent terminal search tries for a direct result',async()=>{
 const p=gatherHarness(async(_input,_opts,qs)=>{
  qs.resolvedConcepts=[{source:'тема',terms:['тема'],class:'nosology',isMain:true}];
  return {note:null,source:'library',hits:[{filePath:'partial',heading:'Тема',text:'частично',retrievalQuality:{status:'partial'}}]};
 });
 let seen;
 p.obsidianFallback={tryObsidianSearchFallback:async(_concepts,_opts,bundle)=>{
  seen=bundle;assert.equal(bundle.hits.length,0);
  return {note:null,source:'library',hits:[{filePath:'direct',heading:'Тема',text:'полный текст',retrievalQuality:{status:'direct'}}]};
 }};
 const result=await p.gather('тема');assert.ok(seen);assert.equal(result.hits[0].filePath,'direct');
});

test('continuing a selected chapter does not re-run a fresh search gate',async()=>{
 const cursor={searchRequirements:[{source:'исходный запрос'}],originalQuery:'исходный запрос'};
 const continuation={note:null,source:'library',hits:[{heading:'продолжение',text:'страница без повторения запроса'}],cursor};
 const p=gatherHarness(async()=>continuation);
 p.finalizeQueryQuality=()=>assert.fail('continuation must not be treated as a fresh search');
 const result=await p.gather('исходный запрос',{cursor});assert.equal(result,continuation);
 assert.equal(result.cursor.originalQuery,'исходный запрос');
});

test('formatted context discloses missing requested aspects and incomplete searches',()=>{
 const C=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['asGroundingText']);
 const p=new C();p.host={DEFAULT_MAX_CHARS:10000,noteName:path=>path,makeCiteWithAlias:(path,page)=>`${path}#${page}`};
 const bundle={source:'library',hits:[{filePath:'note.md',heading:'Хроническая болезнь почек',text:'Общие сведения.',source:'section',retrievalQuality:{status:'direct',aspectMissing:['антибиотики']}}],searchIncomplete:{reason:'linear-files',total:49,remaining:1}};
 const text=p.asGroundingText(bundle);
 assert.match(text,/не все доступные файлы/);assert.match(text,/аспекты не подтверждены[^\n]*антибиотики/);
 assert.match(text,/Общие сведения/);
});

test('an incomplete search cannot record an authoritative not-in-corpus miss',async()=>{
 const p=gatherHarness(async(_input,_opts,qs)=>{
  qs.resolvedConcepts=[{source:'тема',terms:['тема'],class:'nosology',isMain:true}];
  qs.searchIncomplete={reason:'linear-files',total:49,remaining:1};
  qs.bodyCacheAliasDiag={total:3,indexed:3};
  return {note:null,source:'none',hits:[]};
 });
 let recorded;p.recordZeroHitOutcome=record=>{recorded=record;};
 p.obsidianFallback={tryObsidianSearchFallback:async(_concepts,_opts,bundle)=>bundle};
 const result=await p.gather('тема');
 assert.equal(result.hits.length,0);assert.equal(result.searchIncomplete.remaining,1);
 assert.equal(recorded.reason,'unmeasured');
});

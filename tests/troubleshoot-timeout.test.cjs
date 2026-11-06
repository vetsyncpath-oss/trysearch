const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,planner,load,DebugLogger,TFile}=require('./runtime.cjs');
const {SearchExecution,SearchCancelledError}=load('library/SearchExecution');
const concept={source:'трихобластома',class:'nosology',isMain:true,terms:['трихобластома'],weight:3,parents:[],synonyms:[]};
const C=methodClass('library/LibraryCascadeSearch.ts','LibraryCascadeSearch',
 ['executeLibrarySearch','executeMultiPassSearch','deduplicateResults'],
 {...planner,DebugLogger,isMainConcept:c=>c.isMain===true,ANATOMY_INDICATORS:new Set(['уретра'])});
function probe(){const p=new C();p.host={DEFAULT_MAX_HITS:6,plugin:{}};return p;}

test('a hung provider times out distinctly and a late failure is observed',async()=>{
 let rejectProvider,started=false;
 const api={searchByTerms:()=>{started=true;return new Promise((_,reject)=>{rejectProvider=reject;});}};
 const execution=new SearchExecution();
 const result=await probe().executeMultiPassSearch(api,null,[],[],[],{execution,providerTimeoutMs:10},[concept],'трихобластома',{execution});
 assert.equal(started,true);assert.equal(result.searchFailed,true);assert.equal(result.searchTimedOut,true);
 assert.equal(execution.signal.aborted,false);assert.deepEqual(result.results,[]);
 rejectProvider(new Error('late provider failure'));await new Promise(resolve=>setTimeout(resolve,5));
});

test('cancellation during a provider wait remains cancellation, not a timeout',async()=>{
 const execution=new SearchExecution();let entered;
 const started=new Promise(resolve=>{entered=resolve;});
 const pending=probe().executeLibrarySearch({searchByTerms:()=>{entered();return new Promise(()=>{});}},null,[],[],[],{execution,providerTimeoutMs:1000},[concept]);
 await started;execution.cancel();await assert.rejects(pending,SearchCancelledError);
});

test('a timeout during optional anatomy broadening retains first-pass results',async()=>{
 let calls=0;const api={searchByTerms:async()=>{if(++calls===1)return [{filePath:'first.md',heading:'one'}];return new Promise(()=>{});}};
 const result=await probe().executeMultiPassSearch(api,null,['уретра'],[],[],{providerTimeoutMs:10},[concept],'уретра',{});
 assert.equal(result.searchTimedOut,true);assert.equal(result.searchFailed,undefined);
 assert.equal(result.results[0].filePath,'first.md');assert.equal(calls,2);
});

test('retriever routes a timed-out provider to local body search and marks incomplete',async()=>{
 const Retriever=methodClass('library/LibraryRetriever.ts','LibraryRetriever',
  ['gatherInner','prepareSearchPlan','validateGatherPreconditions'],
  {DebugLogger,TFile,buildSearchPlan:planner.buildSearchPlan,detectKindIntent:()=>null,LIBRARY_CURSOR_VERSION:1});
 const r=new Retriever(),qs={se:{}};let bodyCalls=0;
 r.libraryApi=()=>({});r.plugin={bodySearchCache:{getDfCorpus:()=>null}};
 r.intake={resolveGatherInput:async()=>({note:null,tokens:[],concepts:[concept],scoreTokens:[],noteTags:[],noteAliases:[],noteSearchTerms:[],wBook:1,maxHits:6,resolvePdf:true}),detectDomainsFromConcepts:()=>[]};
 r.cascade={executeMultiPassSearch:async()=>({results:[],shouldReturn:false,searchFailed:true,searchTimedOut:true})};
 r.extendedPass={runBodyFallback:async()=>{bodyCalls++;return {note:null,source:'library',hits:[{heading:'локальный',text:'текст'}]};}};
 const result=await r.gatherInner('трихобластома',{},qs);
 assert.equal(bodyCalls,1);assert.equal(result.hits[0].heading,'локальный');assert.equal(qs.searchIncomplete.reason,'provider-timeout');
});

test('a timed-out comparison participant uses its own body fallback and marks the overall request',async()=>{
 const {LibraryComparisonSearch}=load('library/LibraryComparisonSearch');
 const a={source:'лимфоцитоз',terms:['лимфоцитоз'],class:'nosology',isMain:true};
 const b={source:'лейкопения',terms:['лейкопения'],class:'nosology',isMain:true};
 const makeHit=(name)=>({filePath:name+'.md',noteName:name,heading:name,text:name,source:'section'});
 let bodyCalls=0;
 const host={prepareSearchPlan:()=>{},
  cascade:{executeMultiPassSearch:async(_api,_note,_tokens,_aliases,_searchTerms,_opts,cs)=>cs.includes(a)
   ? {results:[{}],shouldReturn:false} : {results:[],shouldReturn:false,searchFailed:true,searchTimedOut:true}},
  extendedPass:{runBodyFallback:async(cs)=>{bodyCalls++;assert.deepEqual(cs.map(x=>x.source),[b.source]);return{note:null,source:'library',hits:[makeHit(b.source)]};}},
  collector:{collectCandidates:async()=>[{}],filterAndFallbackCandidates:async(candidates)=>({candidates,fallbackBundle:null})},
  shelfAssembly:{groupAndSelectByBook:candidates=>({selected:candidates,unselected:[]}),resolvePdfAndAlternatives:async(_s,_u,_r,_t,bundle)=>bundle.hits.push(makeHit(a.source))},
 };
 const qs={se:{relationComparisonRounds:true},queryRelation:{kind:'comparison',aSource:a.source,bSource:b.source}};
 const result=await new LibraryComparisonSearch(host).gatherComparisonRounds('сравнить',{},qs,{api:{},note:null,tokens:[],concepts:[a,b],scoreTokens:[],noteTags:[],noteAliases:[],noteSearchTerms:[],wBook:1,maxHits:2,resolvePdf:true});
 assert.equal(bodyCalls,1);assert.equal(qs.searchIncomplete.reason,'provider-timeout');
 assert.deepEqual(result.hits.map(h=>h.heading),[a.source,b.source]);
});

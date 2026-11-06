const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,planner,DebugLogger,TFile}=require('./runtime.cjs');

const main={source:'needle',terms:['needle'],synonyms:[],class:'nosology',isMain:true,weight:2};
const anatomy={source:'liver',terms:['liver'],synonyms:[],class:'anatomy',isMain:false,weight:1};
const Cascade=methodClass('library/LibraryCascadeSearch.ts','LibraryCascadeSearch',
 ['executeLibrarySearch','executeMultiPassSearch','deduplicateResults'],
 {...planner,DebugLogger,isMainConcept:c=>c.isMain===true,ANATOMY_INDICATORS:new Set(['liver'])});
function cascade(){const p=new Cascade();p.host={DEFAULT_MAX_HITS:5,plugin:{}};return p;}

test('provider merge preserves distinct matches from the same outline without mutating inputs',async()=>{
 let calls=0;
 const first={filePath:'book.md',matches:[{kind:'heading',label:'Needle'}]};
 const second={filePath:'book.md',matches:[{kind:'heading',label:'Liver'}]};
 const api={searchByTerms:async()=>[++calls===1?first:second]};
 const result=await cascade().executeMultiPassSearch(api,null,[],[],[],{},[main,anatomy],'needle liver',{});
 assert.equal(calls,2);
 assert.deepEqual(result.results.flatMap(r=>r.matches.map(m=>m.label)),['Needle','Liver']);
 assert.deepEqual(first.matches.map(m=>m.label),['Needle']);
});

test('raw first-pass count cannot suppress a new anatomy search',async()=>{
 let calls=0;
 const api={searchByTerms:async()=>++calls===1
  ? Array.from({length:12},(_,i)=>({filePath:`book-${i}`,matches:[]}))
  : [{filePath:'anatomy',matches:[{kind:'heading',label:'Needle liver'}]}]};
 const result=await cascade().executeMultiPassSearch(api,null,[],[],[],{},[main,anatomy],'needle liver',{});
 assert.equal(calls,2);assert.ok(result.results.some(r=>r.filePath==='anatomy'));
});

test('invalid provider shape becomes a recoverable provider failure',async()=>{
 const result=await cascade().executeMultiPassSearch({searchByTerms:async()=>({malformed:true})},null,[],[],[],{},[main,anatomy],'needle liver',{});
 assert.equal(result.searchFailed,true);assert.deepEqual(result.results,[]);
});

test('a failed second pass keeps the first result and reports partial provider coverage',async()=>{
 let calls=0;
 const api={searchByTerms:async()=>{if(++calls===1)return [{filePath:'first.md',matches:[]}];throw Error('provider unavailable');}};
 const result=await cascade().executeMultiPassSearch(api,null,[],[],[],{},[main,anatomy],'needle liver',{});
 assert.equal(result.searchPartialFailure,true);assert.equal(result.results[0].filePath,'first.md');
 assert.notEqual(result.searchFailed,true);
});

test('ordinary gathering surfaces an incomplete second provider pass',async()=>{
 const Retriever=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gatherInner','prepareSearchPlan','validateGatherPreconditions'],
  {DebugLogger,TFile,buildSearchPlan:planner.buildSearchPlan,detectKindIntent:()=>null,LIBRARY_CURSOR_VERSION:1});
 const p=new Retriever(),qs={se:{}};
 p.libraryApi=()=>({});p.plugin={bodySearchCache:{getDfCorpus:()=>null}};
 p.intake={resolveGatherInput:async()=>({note:null,tokens:[],concepts:[main],scoreTokens:[],noteTags:[],noteAliases:[],noteSearchTerms:[],wBook:1,maxHits:5,resolvePdf:true}),detectDomainsFromConcepts:()=>[]};
 p.cascade={executeMultiPassSearch:async()=>({results:[],shouldReturn:false,searchPartialFailure:true})};
 p.extendedPass={runQueryFallbackChain:async()=>({extendedCandidates:[],bodyBundle:null})};
 await p.gatherInner('needle',{},qs);
 assert.equal(qs.searchIncomplete.reason,'provider-error');
});

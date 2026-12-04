const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,planner,load,DebugLogger,TFile}=require('./runtime.cjs');
const q=load('library/RetrievalQuality'), scoring=load('library/LibraryScoring'), evidence=load('library/SearchEvidence');
const concept={source:'needle',terms:['needle'],class:'nosology',isMain:true,weight:1,synonyms:[]};
const candidate={filePath:'book.md',noteName:'book',heading:'needle',headingRaw:'needle',score:100,matchKind:'heading',queryEvidence:'topic'};

function fixture(noteText){
 let fallbackCalls=0;
 const bodyHit={filePath:'recovered.md',noteName:'recovered',heading:'needle',text:'needle in a usable page',source:'pdf',pdfPage:2};
 const bodyBundle={note:null,hits:[bodyHit],source:'library',alternatives:[]};
 const extended={runQueryFallbackChain:async()=>{fallbackCalls++;return {extendedCandidates:[],bodyBundle};},runBodyFallback:async()=>bodyBundle};
 const Collector=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...scoring,...evidence});
 const collector=new Collector();collector.host={extendedPass:extended};collector.collectCandidates=async()=>[{...candidate,sectionText:noteText ?? ''}];
 const Assembly=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['resolvePdfAndAlternatives'],{DebugLogger,...q,extractSpeciesMentioned:()=>new Set()});
 const assembly=new Assembly();assembly.host={plugin:{settings:{}},bodyContour:{appendOutlineNoteFallback:async()=>{}},
  obsidianFallback:{extractNoteContent:async()=>noteText},clip:s=>s,SECTION_MAX_CHARS:1000,noteName:x=>x};
 assembly.groupAndSelectByBook=cs=>({selected:cs,unselected:[]});
 const Gather=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gatherInner'],{DebugLogger,TFile,detectKindIntent:()=>null,isLowConfidenceMainAnchor:()=>false});
 const p=new Gather();p.validateGatherPreconditions=()=>({shouldReturn:false,api:{}});
 p.intake={resolveGatherInput:async()=>({note:null,tokens:['needle'],concepts:[concept],scoreTokens:['needle'],noteTags:[],noteAliases:[],noteSearchTerms:[],wBook:1,maxHits:5,resolvePdf:false}),detectDomainsFromConcepts:()=>[]};
 p.prepareSearchPlan=(cs,qs)=>{qs.plan=planner.buildSearchPlan(cs,null);};
 p.cascade={executeMultiPassSearch:async()=>({results:[{}],shouldReturn:false})};p.collector=collector;p.shelfAssembly=assembly;p.extendedPass=extended;
 return {p,qs:{se:{unifiedExtendedPass:true,deferredExtendedPass:false,extendedPassMinCandidates:5},trace:null},getCalls:()=>fallbackCalls};
}

test('ordinary search continues recovery when the selected title has no usable source text',async()=>{
 const f=fixture(null);const result=await f.p.gatherInner('needle',{},f.qs);
 assert.equal(f.getCalls(),1);assert.equal(result.hits[0].filePath,'recovered.md');
});

test('ordinary search does not run an extra fallback when extraction produced a direct source',async()=>{
 const f=fixture('needle in a usable note');const result=await f.p.gatherInner('needle',{},f.qs);
 assert.equal(f.getCalls(),0);assert.equal(result.hits[0].filePath,'book.md');
});

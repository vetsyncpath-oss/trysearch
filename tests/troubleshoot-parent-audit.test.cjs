const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger,TFile,u}=require('./runtime.cjs');
const c=(source,cls='nosology',isMain=true,terms=[source])=>({source,class:cls,isMain,terms,weight:1,synonyms:[]});

test('deep accepts a current proven later page when the chapter start has no translation',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepFindPdfLink'],{DebugLogger,TFile});
 const p=new C(),reads=[];
 const candidate={filePath:'book.md',noteName:'book',heading:'Tumor',headingRaw:'Tumor',parentCandidate:true,
  originalBodyEvidence:{status:'confirmed',from:1,to:12,pages:[{page:10,snippet:'needle'}],current:()=>true}};
 p.host={extractPdfLink:async()=>({linktext:'book.pdf',page:1}),ensurePdfHelper:()=>true,
  resolvePdfFileCached:()=>new TFile('book.pdf'),pdfHelper:{findTranslationFile:async()=>new TFile('trans.md'),
   getTranslationForPage:async(_f,page)=>{reads.push(page);return page===10?'needle':'';}},
  extendedPass:{runBodyFallback:async()=>assert.fail('known proof should not be discarded')},
  bodyContour:{appendOutlineNoteFallback:async()=>{}},DEFAULT_MAX_HITS:5,DEEP_PAGE_DEFAULT_MAX_CHARS:1000};
 const state={opts:{},bundle:{hits:[]},concepts:[c('needle')],scored:[{c:candidate,s:100}],link:null,best:null,contentCache:new Map(),scoreTokens:[]};
 assert.equal(await p.deepFindPdfLink(state,{se:{}}),null);
 assert.deepEqual(reads,[1,10]);assert.equal(state.best,candidate);assert.equal(state.pageToReturn,10);
 assert.equal(state.link.page,1);assert.deepEqual(state.actualPagesReturned,[10]);
});

test('deep never falls back to a page from stale parent evidence',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepFindPdfLink'],{DebugLogger,TFile});
 const p=new C(),reads=[];
 const candidate={filePath:'book.md',heading:'Tumor',parentCandidate:true,originalBodyEvidence:{status:'confirmed',from:1,to:10,pages:[{page:10,snippet:'needle'}],current:()=>false}};
 p.host={extractPdfLink:async()=>({linktext:'book.pdf',page:1}),ensurePdfHelper:()=>true,
  resolvePdfFileCached:()=>new TFile('book.pdf'),pdfHelper:{findTranslationFile:async()=>new TFile('trans.md'),getTranslationForPage:async(_f,page)=>{reads.push(page);return ''; }},
  extendedPass:{runBodyFallback:async()=>null},bodyContour:{appendOutlineNoteFallback:async()=>{}},DEFAULT_MAX_HITS:5,DEEP_PAGE_DEFAULT_MAX_CHARS:1000};
 const state={opts:{},bundle:{hits:[]},concepts:[c('needle')],scored:[{c:candidate,s:100}],link:null,best:null,contentCache:new Map(),scoreTokens:[]};
 await p.deepFindPdfLink(state,{se:{}});assert.deepEqual(reads,[1]);assert.equal(state.best,null);
});

test('legacy explosion keeps a candidate after an inconclusive two-page precheck',async()=>{
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['verifyAndBuildExplosionCandidate'],{...u,DebugLogger});
 const p=new C();p.host={shelfAssembly:{chapterPageRange:async()=>({from:1,toInclusive:20})},resolvePdfFileCached:()=>new TFile('book.pdf'),
  pdfHelper:{findTranslationFile:async()=>new TFile('trans.md'),getTranslationForPages:async(_f,pages)=>new Map(pages.map(page=>[page,'unrelated']))},
  app:{vault:{cachedRead:async()=>''}},chapterMap:{extractSectionFromOutline:()=>''}};
 const result=await p.verifyAndBuildExplosionCandidate(new TFile('book.md'),{heading:'Tumor',page:1,level:1,linktext:'book.pdf'},['needle'],'explosion-combined',new Set(),1,{se:{unifiedExtendedPass:false}});
 assert.ok(result);assert.equal(result.heading,'Tumor');
});

test('legacy explosion passes parent concepts to its final verifier',async()=>{
 const parents=[c('tumor'),c('inflammation')],main={...c('needle'),parents:['tumor','inflammation']};
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeChapterExplosion'],{
  DebugLogger,TFile,isMainConcept:x=>x.isMain===true,librarySourceFiles:()=>[new TFile('book.md')],
  buildParentRoundConcepts:()=>({parentConcepts:parents}),yieldToEventLoop:async()=>{}});
 const p=new C(),route={filePath:'book.md',heading:'tumor',score:1};
 p.host={aliasState:{aliasMetadata:new Map(),aliasCache:new Map()},classifierCache:{}};
 p.scanOutlineForChapterExplosion=async()=>[route];
 p.verifyParentBodies=async(_c,_concepts,_qs,_opts,_tokens,scope)=>{assert.deepEqual(scope,parents);return null;};
 assert.equal(await p.executeChapterExplosion([main],{}, {hits:[]},[],{se:{},domains:[]}),null);
});

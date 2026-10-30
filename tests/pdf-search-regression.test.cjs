const {test}=require('node:test'),assert=require('node:assert/strict');
const {load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const m=load('pdf/PdfDocumentModel'),op=load('pdf/PdfOverlayProcessing'),sem=load('pdf/PdfSemanticBlock');
DebugLogger.pdf=DebugLogger.lib;
const block=(text,t=.3)=>({text,ot:text,l:.1,t,w:.6,h:.05,fs:10,headingFs:14});
function helper(overlays,window=null){
 const C=methodClass('pdf/PdfTranslationHelper.ts','PdfTranslationHelper',['getTranslationForPages','extractTextFromOverlays','buildNormalizedItems'],{
 ...op,...sem,...m,DebugLogger,getTranslationDocumentStore:()=>({view:(doc,owner,key,build)=>build()})});
 const h=new C();Object.assign(h,{app:{},extractionSettings:load('types/grounding').DEFAULT_PDF_EXTRACTION_SETTINGS,
 layoutOptions:load('pdf/PdfTranslationHelperTypes').DEFAULT_LAYOUT_OPTIONS,
 loadOverlayDocument:async()=>({doc:{},parsed:{pageOverlays:{1:overlays}},pdfKey:'book'}),
 buildChromeIndexCached:()=>new Set(),resolveSectionWindow:()=>window,logDebug:()=>{}});return h;
}
const raw=text=>({ot:text,translatedText:text,r:{l:.1,t:.3,w:.6,h:.1},fs:10});
test('structural prefixes normalize without discarding numeric antigen identities',()=>{
 for(const prefix of ['Ch 9 ','Step 7 ','20.4.3 ']) assert.ok(m.findSectionAnchor([block('Atopic Dermatitis')],prefix+'Atopic Dermatitis'));
 assert.equal(m.findSectionAnchor([block('CD79a')],'CD90'),null);
});
test('split or unmatched title preserves actual text with uncertainty; refs stay excluded',async()=>{
 const h=helper([raw('Atopic'),raw('Dermatitis'),raw('Diagnostic approach and clinical examination.'),raw('References')]);
 const pages=await h.getTranslationForPages(new TFile('t'),[1],new TFile('book.pdf'),'Atopic Dermatitis');
 assert.ok(pages.get(1).startsWith(m.UNCERTAIN_SECTION_NOTICE));assert.match(pages.get(1),/clinical examination/);assert.doesNotMatch(pages.get(1),/References/);
});
test('known boundary survives recovery and ambiguous evidence stays unverified',()=>{
 const items=[block('Previous',.1),block('Target',.3),block('Body',.5),block('Next',.7)];
 const w={from:1,heading:'Target',end:{page:1,heading:'Missing'}};
 assert.doesNotMatch(m.recoverSectionText(items,1,w),/Previous/);
 assert.doesNotMatch(m.recoverSectionText(items,1,{from:1,heading:'Missing',end:{page:1,heading:'Next'}}),/Next/);
 const content='## Page 1\n%% '+JSON.stringify(raw('Body'))+' %%\nBody';
 assert.equal(m.sectionEvidencePages(content,w,1,1).verified,false);
});
test('availability check bypasses unresolved window; empty/reference-only pages stay empty',async()=>{
 const w={from:1,heading:'Missing'};
 for(const raws of [[],[raw('References')]]){
  assert.equal((await helper(raws,w).getTranslationForPages(new TFile('t'),[1],new TFile('b'),undefined,true)).size,0);
 }
 const result=await helper([raw('Readable source text')],w).getTranslationForPages(new TFile('t'),[1],new TFile('b'),undefined,true);
 assert.match(result.get(1),/Readable source text/);assert.doesNotMatch(result.get(1),/Границы раздела/);
});
test('unavailable body page does not manufacture a source hit',async()=>{
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['bodyFetchPage'],{DebugLogger,TFile});
 const h=new C();h.host={pdfHelper:{isAvailable:()=>true,findTranslationFile:async()=>new TFile('t'),getTranslationForPage:async()=>null},resolvePdfFile:()=>new TFile('b'),shelfAssembly:{pushBodyFallbackHit:()=>assert.fail('availability message became source')}};
 const bundle={hits:[]};const result=await h.bodyFetchPage({page:1,pdfPath:'b',transFilePath:'t'},null,'Heading','Heading','Book','outline',{},bundle,{});
 assert.equal(result.pageText,null);assert.deepEqual(bundle.hits,[]);
});
test('body recovery tries next candidate and stops at a bounded number of attempts',async()=>{
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['gatherDeepFromBodyMatches'],{DebugLogger});
 for(const allMissing of [false,true]){
  const h=new C(),seen=[];h.host={DEFAULT_MAX_HITS:6};
  h.bodyBuildShelf=async matches=>({shelf:[],top:matches[0]});
  h.bodyFetchPage=async top=>{seen.push(top.page);return {pageText:!allMissing&&top.page===2?'actual text':null};};
  h.appendChapterSupport=()=>{};h.bodyBuildCursor=(top,o,heading,book,path,shelf,result,opts,bundle)=>({...bundle,selected:top.page});
  const result=await h.gatherDeepFromBodyMatches([1,2,3,4].map(page=>({page,transFilePath:'t'})),{}, {hits:[]},[],[],{se:{}});
  assert.deepEqual(seen,allMissing?[1,2,3]:[1,2]);assert.equal(result.selected,allMissing?3:2);
 }
});
test('deep candidate gate accepts readable page and retains full heading for source extraction',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepFindPdfLink'],{DebugLogger,TFile});
 const h=new C(),calls=[],heading='Atopic Dermatitis [[A very long book filename '+ 'x'.repeat(100)+'.pdf#page=1]]';
 const candidate={heading,filePath:'outline',noteName:'Book'};
 h.host={extractPdfLink:async()=>({linktext:'book',page:1}),ensurePdfHelper:()=>true,resolvePdfFileCached:()=>new TFile('book'),
 pdfHelper:{findTranslationFile:async()=>new TFile('trans'),getTranslationForPage:async(...args)=>{calls.push(args);return args[3]?'SCOPED SOURCE':'PAGE AVAILABILITY';}},
 extendedPass:{runBodyFallback:()=>assert.fail('readable candidate rejected')}};
 const state={opts:{},bundle:{hits:[]},concepts:[{}],scored:[{c:candidate}],contentCache:new Map()};
 await h.deepFindPdfLink(state,{});
 assert.equal(state.best,candidate);assert.equal(calls[0][3],undefined);assert.equal(calls[0][4],true);
 assert.equal(calls[1][3],heading);assert.equal(state.pageText,'SCOPED SOURCE');
});

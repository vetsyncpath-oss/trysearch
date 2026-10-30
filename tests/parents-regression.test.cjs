const {test}=require('node:test'),assert=require('node:assert/strict');
const {load,methodClass,DebugLogger,TFile,u}=require('./runtime.cjs');
const chapter=load('library/ChapterQuerySearch'),scoring=load('library/LibraryScoring');
const main={source:'острая задержка мочи',terms:['острая задержка мочи','urinary retention','задержка мочи'],class:'nosology',isMain:true,weight:3};
const diagnosis={source:'диагностика',terms:['диагностика','diagnosis'],class:'subsubject',isMain:false,weight:1};
const cat={source:'кошка',terms:['кошка','cat'],class:'species',isMain:false,weight:1};
const notice=load('pdf/PdfDocumentModel').UNCERTAIN_SECTION_NOTICE;
const candidate=(heading,score=100)=>({filePath:'outline',noteName:'Book',heading,headingRaw:heading,sectionText:'',score});
function confirmer(){
 const C=methodClass('library/BodySearch.ts','BodyConfirmer',['confirmOneHit','findBestPage','buildPagesWindow'],{
  ...u,...scoring,...load('library/BodySearchScoring'),DebugLogger,isMainConcept:c=>c.isMain===true});
 const c=new C();c.resolvePdfFile=()=>new TFile('book.pdf');return c;
}
test('diagnosis alone in an unrelated chapter cannot confirm the original query',()=>{
 const c=confirmer();
 assert.equal(c.findBestPage(new Map([[10,'Эрлихиоз. Диагностика инфекции.']]),[main,diagnosis],false),null);
 const best=c.findBestPage(new Map([[10,'Эрлихиоз. Диагностика инфекции.'],[11,'Острая задержка мочи требует катетеризации.']]),[main,diagnosis],false);
 assert.equal(best.page,11);
});
test('body confirmation passes full heading and excludes uncertain and reference text',async()=>{
 const c=confirmer(),heading='Эрлихиоз [[book.pdf#page=10]]';let received;
 c.pdfHelper={findTranslationFile:async()=>new TFile('t'),getTranslationForPages:async(...args)=>{
  received=args[3];return new Map([[10,notice+' Острая задержка мочи. Диагностика.']]);}};
 const hit=await c.confirmOneHit({heading,pdfName:'book.pdf',pdfPage:10},[main,diagnosis],5,800);
 assert.equal(received,heading);assert.equal(hit.bodyBoost,1);
 assert.equal(c.findBestPage(new Map([[1,'References\nSmith J. Urinary retention diagnosis. J Vet Med. 2020;12:123-130.\nJones A. Urinary retention. Vet Clin. 2021;15:11-20.']]),[main,diagnosis],false),null);
});
test('a topic plus diagnosis is a single-page query; a clinical conjunction may join adjacent pages',()=>{
 const texts=new Map([[1,'Острая задержка мочи.'],[2,'Диагностика.']]);
 assert.deepEqual(chapter.selectChapterPages(texts,[1,2],[main,diagnosis],'Раздел',{from:1,to:2}).allMatchingPages,[1]);
 const complex=new Map([[1,'Кошка.'],[2,'Острая задержка мочи. Диагностика.']]);
 assert.deepEqual(chapter.selectChapterPages(complex,[1,2],[cat,main,diagnosis],'Раздел',{from:1,to:2}).allMatchingPages,[1,2]);
 // A known chapter cannot use even a single page outside its bounds.
 assert.equal(chapter.selectChapterPages(texts,[2],[diagnosis],'Раздел',{from:1,to:1}).found,false);
});
function parents(textFor,range={from:1,to:1,verified:true}){
 const trans=new TFile('book.translations.md'),reads=[];
 const host={extractPdfLink:async()=>({linktext:'book.pdf',page:1}),resolvePdfFileCached:p=>new TFile(p),getChapterRange:async()=>range,
  pdfHelper:{findTranslationFile:async()=>trans,getAvailablePages:async()=>Array.from({length:range.to},(_,i)=>i+1),
   getTranslationForPages:async(_,pages,pdf,heading)=>{reads.push(heading);return new Map(pages.map(p=>[p,textFor(heading,p)]));}}};
 return {reads,run:(cs,concepts=[main])=>load('library/ParentBodySearch').verifyParentBodyCandidates(host,cs,concepts,{se:{}},async()=>{})};
}
test('parents cannot share section-specific text for two headings on the same page',async()=>{
 const f=parents(h=>h==='Уретра'?'Острая задержка мочи.':'Эрлихиоз. Диагностика.');
 const good=candidate('Уретра'),bad=candidate('Эрлихиоз',90);
 assert.deepEqual(await f.run([good,bad]),[good]);assert.equal(f.reads.length,2);
});
test('uncertain section recovery is readable context, never parent proof',async()=>{
 const f=parents(()=>notice+'Острая задержка мочи.');const c=candidate('Эрлихиоз');
 assert.equal(await f.run([c]),null);assert.equal(c.originalBodyEvidence.status,'unavailable');
});
test('parents cannot assemble a clinical conjunction from distant pages of one chapter',async()=>{
 const f=parents((_,p)=>p===1?'Кошка.':p===5?'Острая задержка мочи.':'Нормальная анатомия.',{from:1,to:5,verified:true});
 assert.equal(await f.run([candidate('Урология')],[cat,main]),null);
 const adjacent=parents((_,p)=>p===1?'Кошка.':'Острая задержка мочи.',{from:1,to:2,verified:true});
 assert.equal((await adjacent.run([candidate('Урология')],[cat,main])).length,1);
});
test('verified original-query evidence survives three higher-scoring topics candidates',()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepScoreCandidates'],{...u,DebugLogger,...load('library/SearchEvidence')});
 const p=new C();p.host={};const good=candidate('Уретра',10);
 good.parentCandidate=true;good.originalBodyEvidence={status:'confirmed',perConcept:[true,true],pages:[{page:10,snippet:'Острая задержка мочи. Диагностика.'}]};
 const state={candidates:[candidate('Эрлихиоз'),candidate('Диагностика эрлихиоза'),candidate('Диагностика инфекции'),good],concepts:[main,diagnosis],bundle:{},opts:{}};
 p.deepScoreCandidates(state,{se:{}});assert.equal(state.scored[0].c,good);
});
for(const concentration of [false,true])for(const withDiagnosis of [false,true])test(`parents/topics deep pipeline preserves original subject: diagnosis=${withDiagnosis}, concentration=${concentration}`,async()=>{
 const concepts=withDiagnosis?[main,diagnosis]:[main];
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['gatherDeep','deepScoreCandidates','deepBodyConfirmation'],{...u,DebugLogger});
 const p=new C(),good=candidate('Уретра',10),bad=candidate('Эрлихиоз');
 good.parentCandidate=true;good.originalBodyEvidence={status:'confirmed',perConcept:concepts.map(()=>true),pages:[{page:12,snippet:'Острая задержка мочи. Диагностика.'}]};
 const c=confirmer();c.pdfHelper={findTranslationFile:async()=>new TFile('t'),getTranslationForPages:async(_,pages,pdf,heading)=>
  new Map([[12,heading===good.heading?'Острая задержка мочи. Диагностика.':'Эрлихиоз. Диагностика.']])};
 p.host={extractPdfLink:async()=>({linktext:'book.pdf',page:10}),makeCiteWithAlias:(_,page)=>String(page),
  bodyConfirmer:{confirmHits:async hits=>Promise.all(hits.map(h=>c.confirmOneHit(h,concepts,5,800)))}};
 p.deepFindPdfLink=async state=>{state.best=state.scored[0].c;state.link={linktext:'book.pdf',page:10};return null;};
 p.deepResolveChapterAndShelf=async state=>{assert.equal(state.best,good);return null;};
 p.deepExtractPage=async state=>({...state.bundle,chosen:state.best.heading});
 const bundle=await p.gatherDeep('query',{},[bad,candidate('Диагностика эрлихиоза'),candidate('Диагностика инфекции'),good],[],[],{hits:[]},concepts,{se:{deepSearchConcentrationMode:concentration}});
 assert.equal(bundle.chosen,'Уретра');assert.ok(bundle.hits.some(h=>h.pdfPage===12));
});
test('an unconfirmed topics winner continues to body search instead of becoming an answer source',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['gatherDeep'],{DebugLogger}),p=new C();let recovered=0;
 const bad=candidate('Эрлихиоз');p.deepScoreCandidates=state=>{state.scored=[{c:bad,s:100}];};
 p.deepFindPdfLink=async state=>{state.best=bad;return null;};p.deepBodyConfirmation=async()=>{};
 p.deepResolveChapterAndShelf=async()=>assert.fail('unrelated winner reached extraction');
 p.host={extendedPass:{runBodyFallback:async(concepts)=>{recovered++;assert.equal(concepts[0],main);return {hits:[],recovered:true};}}};
 const result=await p.gatherDeep('query',{},[bad],[],[],{hits:[]},[main,diagnosis],{se:{}});
 assert.equal(recovered,1);assert.equal(result.recovered,true);
});
test('main topic coverage ignores filename aliases and preserves known-heading navigation',()=>{
 const e=load('library/SearchEvidence');
 assert.equal(e.hasOriginalMainHeading('Эрлихиоз [[задержка мочи.pdf#page=10]]',[main]),false);
 assert.equal(e.hasOriginalMainHeading('При острой задержке мочи',[main]),true);
 assert.equal(confirmer().findBestPage(new Map([[1,'Диагностика.']]),[main,diagnosis],true).page,1);
});
test('indexed complex matches late in a book load the adjacent bridge before a sequential backfill',async()=>{
 const reads=[],trans=new TFile('t');
 const host={plugin:{bodySearchCache:{peek:()=>({termPages:new Map([['кошка',[250]],['urinary',[252]],['retention',[252]]])})}},
  extractPdfLink:async()=>({linktext:'book.pdf',page:1}),resolvePdfFileCached:p=>new TFile(p),getChapterRange:async()=>({from:1,to:300,verified:true}),
  pdfHelper:{findTranslationFile:async()=>trans,getAvailablePages:async()=>{assert.fail('local indexed window should precede full backfill');},
   getTranslationForPages:async(_,pages)=>{reads.push(...pages);return new Map(pages.map(p=>[p,p===250?'Кошка.':p===252?'Urinary retention.':'Продолжение клинического описания.']));}}};
 const result=await load('library/ParentBodySearch').verifyParentBodyCandidates(host,[candidate('Урология')],[cat,main],{se:{}},async()=>{});
 assert.equal(result.length,1);assert.ok(reads.includes(251));assert.ok(reads.length<=10);
});
test('actual section extraction prevents page 169 from confirming a chapter that starts at 171',async()=>{
 const model=load('pdf/PdfDocumentModel');
 const Helper=methodClass('pdf/PdfTranslationHelper.ts','PdfTranslationHelper',['getTranslationForPages'],{
  ...model,getTranslationDocumentStore:()=>({view:(doc,owner,key,build)=>build()})});
 const helper=new Helper(),block=(text)=>({text,ot:text,l:.1,t:.3,w:.7,h:.1,fs:10,headingFs:14});
 Object.assign(helper,{app:{},buildChromeIndexCached:()=>new Set(),logDebug:()=>{},
  loadOverlayDocument:async()=>({doc:{},pdfKey:'book',parsed:{pageOverlays:{169:[block('Острая задержка мочи. Диагностика.')],171:[block('Ehrlichiosis'),block('Клинические признаки инфекции.')],172:[block('Диагностика инфекции.')]}}}),
  buildNormalizedItems:overlays=>({items:overlays}),resolveSectionWindow:()=>({from:171,heading:'Ehrlichiosis',end:{page:179,heading:'Anaplasmosis'}}),findTranslationFile:async()=>new TFile('t')});
 const c=confirmer();c.pdfHelper=helper;
 const result=await c.confirmOneHit({heading:'Ehrlichiosis',pdfName:'book.pdf',pdfPage:171},[main,diagnosis],5,800);
 assert.equal(result.bodyBoost,1);assert.equal(result.bodySnippet,undefined);
});
test('topics-pass cannot promote scattered phrase words to a main-phrase match',()=>{
 const keys=u.buildTopicsPassKeys([main],[]);
 assert.equal(u.matchTopicLineForPass('задержка лечения; исследование мочи',keys),-1);
 assert.equal(u.matchTopicLineForPass('при острой задержке мочи',keys),0);
 assert.equal(u.matchTopicLineForPass('urinary retention: diagnosis',keys),0);
});

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,TFile,methodClass,DebugLogger,u}=require('./runtime.cjs');
const {verifyParentBodyCandidates}=load('library/ParentBodySearch');
const {OriginalBodyVerifier}=load('library/OriginalBodyEvidence');
const {ParentCombinationTracker}=load('library/ParentCombination');
const c=(source,terms,cls='nosology',main=true)=>({source,terms,class:cls,isMain:main,weight:3,synonyms:[]});
const parents=[c('опухоль',['опухоль']),c('карцинома',['карцинома']),c('надпочечник',['надпочечник'],'anatomy',false)];
const candidate=(name,heading,score=100)=>({filePath:name,noteName:name,heading,headingRaw:heading,score,sectionText:''});
function fixture(books,settings={}){
 const reads=[];
 const host={plugin:{bodySearchCache:{getDfCorpus:()=>null,peek:path=>books[path.replace('.pdf.md','')]?.postings?{termPages:books[path.replace('.pdf.md','')].postings}:null}},
  extractPdfLink:async path=>({linktext:path+'.pdf',page:1}),resolvePdfFileCached:path=>new TFile(path),
  getChapterRange:async path=>({from:1,to:books[path].length,verified:true}),
  pdfHelper:{findTranslationFile:async pdf=>new TFile(pdf.path+'.md'),
   getAvailablePages:async f=>Array.from({length:books[f.path.replace('.pdf.md','')].length},(_,i)=>i+1),
   getTranslationForPages:async(f,nums)=>{reads.push([...nums]);const b=books[f.path.replace('.pdf.md','')];return new Map(nums.map(n=>[n,b.texts[n]??'Обычные сведения.']));}}};
 return {host,reads,qs:{se:settings,execution:undefined}};
}
test('parent eligibility can be found in chapter body after original query was confirmed',async()=>{
 const original=c('карцинома надпочечника',['adrenal carcinoma']);
 const f=fixture({book:{length:2,texts:{1:'Confirmed adrenal carcinoma.',2:'Карцинома подробно описана.'},
  postings:new Map([['adrenal',[1]],['carcinoma',[1]]])}});
 const result=await verifyParentBodyCandidates(f.host,[candidate('book','Опухоль')],[original],f.qs,async()=>{},{},[],parents);
 assert.equal(result.length,1);assert.equal(result[0]._parentRoundRule,'combination');
 assert.deepEqual(f.reads,[[1],[2]]);assert.equal(result[0].originalBodyEvidence.status,'confirmed');
});
test('query evidence without the required parent combination is never admitted',async()=>{
 const original=c('карцинома надпочечника',['adrenal carcinoma']);
 const f=fixture({book:{length:1,texts:{1:'Confirmed adrenal carcinoma.'}}});
 assert.equal(await verifyParentBodyCandidates(f.host,[candidate('book','Опухоль')],[original],f.qs,async()=>{},{},[],parents),null);
});
test('retained original evidence improves when a later page contains a tighter combination',()=>{
 const main=c('анемия',['анемия']),cat=c('кошка',['кошка'],'species',false);
 const verifier=new OriginalBodyVerifier([main,cat],[0,1],1,3);
 verifier.addPage(1,'Анемия обнаружена у пациента.');verifier.addPage(2,'Кошка находилась на лечении.');
 assert.equal(verifier.evidence(false).proximity.tier,'chapter');
 verifier.addPage(3,'Анемия кошка — клинический случай.');
 const proof=verifier.evidence(false);assert.equal(proof.status,'confirmed');assert.equal(proof.proximity.tier,'phrase');
 assert.ok(proof.pages.some(p=>p.page===3&&p.snippet.includes('Анемия кошка')));
});
test('deferred continuation improves existing proof without blocking the first result',async()=>{
 const main=c('анемия',['анемия']),cat=c('кошка',['кошка'],'species',false);
 const f=fixture({book:{length:60,texts:{1:'Анемия обнаружена у пациента.',2:'Кошка находилась на лечении.',50:'Анемия кошка — клинический случай.'},
  postings:new Map([['анемия',[1]],['кошка',[2]]])}},{deferredExtendedPass:true});
 const input=candidate('book','Надпочечник');
 const first=await verifyParentBodyCandidates(f.host,[input],[main,cat],f.qs,async()=>{},{},[],parents);
 assert.deepEqual(first,[input]);assert.equal(input.originalBodyEvidence.proximity.tier,'chapter');
 const originalProof=input.originalBodyEvidence;assert.ok(f.qs.parentBodyContinuation);
 const improved=await f.qs.parentBodyContinuation.resume();assert.deepEqual(improved,[input]);
 assert.equal(input.originalBodyEvidence,originalProof);assert.equal(originalProof.proximity.tier,'phrase');
 assert.ok(originalProof.pages.some(p=>p.page===50));
});
test('tight original evidence outranks a higher-scoring chapter-wide match',async()=>{
 const main=c('анемия',['анемия']),cat=c('кошка',['кошка'],'species',false);
 const f=fixture({weak:{length:2,texts:{1:'Анемия обнаружена у пациента.',2:'Кошка находилась на лечении.'}},
  strong:{length:1,texts:{1:'Анемия кошка — клинический случай.'}}});
 const weak=candidate('weak','Надпочечник',100),strong=candidate('strong','Надпочечник',10);
 const result=await verifyParentBodyCandidates(f.host,[weak,strong],[main,cat],f.qs,async()=>{},{},[],parents);
 assert.deepEqual(result.map(x=>x.filePath),['strong','weak']);
 assert.equal(result[0].originalBodyEvidence.proximity.tier,'phrase');
 assert.equal(result[1].originalBodyEvidence.proximity.tier,'chapter');
});
test('parent combination ranks phrase, paragraph, page and chapter with real boundaries',()=>{
 const p=[c('опухоль',['опухоль']),c('надпочечник',['надпочечник'],'anatomy',false)];
 const examples=[
  {pages:['опухоль надпочечника'],tier:'phrase'},
  {pages:['опухоль с длительной историей болезни поражает надпочечник'],tier:'paragraph'},
  {pages:['опухоль наблюдается у пациента.\n\nНадпочечник поражен.'],tier:'page'},
  {pages:['опухоль обнаружена.','Надпочечник поражен.'],tier:'chapter'},
 ];
 for(const ex of examples){const tracker=new ParentCombinationTracker(p);ex.pages.forEach((t,i)=>tracker.addText(t,i+1));const result=tracker.evaluate();
  assert.equal(result.eligible,true);assert.equal(result.reason,'combination');assert.equal(result.proximity.tier,ex.tier);}
});
test('deep scoring and shelf keep direct sources ahead and rank parents by actual combination strength',()=>{
 const q=load('library/RetrievalQuality');
 const quality={status:'direct',matched:['анемия'],missing:[],weak:[],topicAligned:false,reason:'local-source-evidence',evidence:'анемия'};
 const entry=(name,isParent,level,score)=>({filePath:name,noteName:name,heading:name,headingRaw:name,score,
  retrievalQuality:quality,parentCandidate:isParent,originalBodyEvidence:isParent?{status:'confirmed',parentProximity:{level},current:()=>true}:undefined});
 const direct=entry('direct',false,0,1),near=entry('near',true,4,1),far=entry('far',true,1,100);
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepScoreCandidates'],{...u,DebugLogger});
 const p=new C();p.host={readAliases:()=>[]};const state={candidates:[far,near,direct],bundle:{note:null},concepts:[],opts:{}};
 p.deepScoreCandidates(state,{se:{}});assert.deepEqual(state.scored.map(x=>x.c.filePath),['direct','near','far']);
 const shelf=[far,near,direct].map(x=>({...x,outlinePath:x.filePath,bookName:x.noteName}));
 assert.deepEqual(q.selectShelfEntries(shelf,[]).map(x=>x.outlinePath),['direct','near','far']);
});
test('one multiword parent can improve in background even after original proof is strongest',async()=>{
 const main=c('анемия',['анемия']);
 const parent=[c('опухоль надпочечника',['опухоль надпочечника','опухоль'])];
 const f=fixture({book:{length:60,texts:{1:'Анемия у пациента.',50:'Опухоль надпочечника — рассмотрение.'},
  postings:new Map([['анемия',[1]]])}},{deferredExtendedPass:true});
 const input=candidate('book','Опухоль');
 assert.deepEqual(await verifyParentBodyCandidates(f.host,[input],[main],f.qs,async()=>{},{},[],parent),[input]);
 assert.equal(input.originalBodyEvidence.parentProximity.tier,'paragraph');
 const proof=input.originalBodyEvidence;assert.ok(f.qs.parentBodyContinuation);
 await f.qs.parentBodyContinuation.resume();
 assert.equal(input.originalBodyEvidence,proof);assert.equal(proof.parentProximity.tier,'phrase');
 assert.deepEqual(proof.parentProximity.pages,[50]);
});

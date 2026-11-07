const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,planner,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const original=load('library/OriginalBodyEvidence'),bounds=load('library/ChapterSearch'),support=load('library/SearchEvidence');
const query={source:'острая задержка мочи',terms:['острая задержка мочи','urinary retention','задержка мочи'],isMain:true,class:'nosology',weight:3};
const anatomy={source:'уретра',terms:['уретра'],isMain:false,class:'anatomy',weight:2};
function verifier(texts,range={from:1,to:2,verified:true}){
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['verifyParentBodies'],{...load('library/ParentBodySearch'),DebugLogger});
 const p=new C();let reads=0;p.deferredRoundBoundaryYield=async()=>{};
 p.host={extractPdfLink:async(path)=>({linktext:path+'.pdf',page:1}),resolvePdfFileCached:path=>new TFile(path),getChapterRange:async()=>range,pdfHelper:{findTranslationFile:async f=>new TFile(f.path+'.md'),getAvailablePages:async()=>[1,2],getTranslationForPages:async(file,pages)=>{reads++;return new Map(pages.filter(n=>texts[file.path]?.[n]).map(n=>[n,texts[file.path][n]]));}}};
 return {p,reads:()=>reads};
}
const candidate=(filePath,score=100)=>({filePath,noteName:filePath,heading:filePath,headingRaw:filePath,score,sectionText:''});
test('parents lead to original-body verification beyond the first three anatomical headings',async()=>{
 const {p}=verifier({'h1.pdf.md':{1:'мочевой пузырь и уретра',2:'нормальная гистология'},'h2.pdf.md':{1:'уретра',2:'анатомия'},'h3.pdf.md':{1:'обструкция кишечника',2:'кишечник'},'clinical.pdf.md':{1:'Катетеризация',2:'Выраженная задержка мочи'}});
 const input=['h1','h2','h3','clinical'].map((name,i)=>candidate(name,100-i*20));
 const kept=await p.verifyParentBodies(input,[query],{se:{}});
 assert.deepEqual(kept.map(c=>c.filePath),['clinical']);assert.equal(kept[0].queryEvidence,'mention');assert.deepEqual(kept[0].originalBodyEvidence.pages.map(p=>p.page),[2]);
 assert.equal(input[0].originalBodyEvidence.status,'not-found');assert.equal(support.supportedResultCount(input),1);
});
test('unavailable text and incomplete chapter are not negative proof or eligible parent results',async()=>{
 const {p}=verifier({'partial.pdf.md':{1:'мочевой пузырь'}});
 const input=[candidate('missing'),candidate('partial')];assert.equal(await p.verifyParentBodies(input,[query],{se:{}}),null);
 assert.equal(input[0].originalBodyEvidence.status,'unavailable');assert.equal(input[1].originalBodyEvidence.status,'partial');
 assert.equal(support.supportedResultCount(input),0);
});
test('anatomy alone cannot confirm an original main concept even if it is frequent',async()=>{
 const {p}=verifier({'book.pdf.md':{1:'уретра',2:'мочевой пузырь'}});
 p.host.plugin={bodySearchCache:{getDfCorpus:()=>({df:new Map([['острая задержка мочи',100],['уретра',1]]),corpusPages:100})}};
 assert.equal(await p.verifyParentBodies([candidate('book')],[query,anatomy],{se:{}}),null);
});
test('parent body evidence cannot borrow an original phrase from the next chapter',async()=>{
 const {p}=verifier({'book.pdf.md':{1:'Обструкция уретры',2:'задержка мочи'}},{from:1,to:2,evidenceTo:1,verified:true});
 assert.equal(await p.verifyParentBodies([candidate('book')],[query],{se:{}}),null);
});
test('parent verification reuses page reads within a query but not across queries',async()=>{
 const {p,reads}=verifier({'book.pdf.md':{1:'задержка мочи',2:'катетеризация'}});
 const input=[candidate('book'),{...candidate('book'),heading:'Другая секция'}];
 assert.equal((await p.verifyParentBodies(input,[query],{se:{}})).length,2);assert.equal(reads(),1);
 await p.verifyParentBodies([candidate('book')],[query],{se:{}});assert.equal(reads(),2);
});
test('shared body verifier requires phrase adjacency and keeps page-specific evidence',()=>{
 assert.equal(original.verifyOriginalBody(new Map([[1,'задержка лечения и анализ мочи']]),[1],[query],[0],1,1,true).status,'not-found');
 const result=original.verifyOriginalBody(new Map([[1,'задержка мочи'],[2,'уретра']]),[1,2],[query,anatomy],[0,1],1,2,true);
 assert.equal(result.status,'confirmed');assert.deepEqual(result.perConcept,[true,true]);assert.deepEqual(result.pages.map(p=>p.page),[1,2]);
});
for(const concentration of [false,true])test(`deep body confirmation can replace an unsupported winner with concentration=${concentration}`,async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepBodyConfirmation'],{DebugLogger});const p=new C();
 const a=candidate('histology',100),b=candidate('clinical',10);const state={concepts:[query],scored:[{c:a,s:100},{c:b,s:10}],candidates:[a,b],best:a,link:{linktext:'histology.pdf',page:1},contentCache:new Map(),confirmedSnippets:new Map(),confirmedReferences:new Set(),pageText:'OLD HISTOLOGY',pdfFile:{},transFile:{}};
 p.host={extractPdfLink:async path=>({linktext:path+'.pdf',page:1}),bodyConfirmer:{confirmHits:async hits=>hits.map((h,i)=>({...h,bodyBoost:i?2:1,bodyPage:i?2:undefined,bodySnippet:i?'задержка мочи':undefined}))}};
 await p.deepBodyConfirmation(state,{se:{deepSearchConcentrationMode:concentration}});
 assert.equal(state.best,b);assert.equal(state.link.linktext,'clinical.pdf');assert.equal(state.pageText,null);assert.equal(state.bodyPageBoost,2);
});
test('verified parent evidence outside the short confirmation window remains usable',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepBodyConfirmation'],{DebugLogger}),p=new C();
 const c=candidate('clinical');c.originalBodyEvidence={status:'confirmed',pages:[{page:12,snippet:'задержка мочи'}]};
 const state={concepts:[query],scored:[{c,s:100}],candidates:[c],best:c,link:{linktext:'clinical.pdf',page:1},contentCache:new Map(),confirmedSnippets:new Map(),confirmedReferences:new Set()};
 p.host={bodyConfirmer:{confirmHits:async hits=>hits.map(h=>({...h,bodyBoost:1}))}};
 await p.deepBodyConfirmation(state,{se:{deepSearchConcentrationMode:true}});assert.equal(state.bodyPageBoost,12);assert.equal(state.bodySnippet,'задержка мочи');
});
test('a relevant later parent route survives a long anatomical candidate list',async()=>{
 const texts={};const input=Array.from({length:30},(_,i)=>candidate('book'+i,100-i));
 for(let i=0;i<30;i++)texts['book'+i+'.pdf.md']={1:'мочевой пузырь и уретра',2:i===29?'задержка мочи':'нормальная анатомия'};
 const {p}=verifier(texts);const kept=await p.verifyParentBodies(input,[query],{se:{}});
 assert.deepEqual(kept.map(c=>c.filePath),['book29']);
});
test('an unbounded chapter cannot merge main and additional evidence across pages',async()=>{
 const {p}=verifier({'book.pdf.md':{1:'задержка мочи',2:'уретра'}},{from:1,to:2,verified:false});
 const input=[candidate('book')];assert.equal(await p.verifyParentBodies(input,[query,anatomy],{se:{}}),null);
 assert.equal(input[0].originalBodyEvidence.status,'partial');
});
for(const concentration of [false,true])test(`deep reranking preserves direct evidence over partial body boost (concentration=${concentration})`,async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepBodyConfirmation'],{DebugLogger}),p=new C();
 const a=candidate('direct',10),b=candidate('partial',100);
 a.retrievalQuality={status:'direct',topicAligned:false};b.retrievalQuality={status:'partial'};
 const state={concepts:[query],scored:[{c:a,s:10},{c:b,s:100}],candidates:[a,b],best:a,link:{linktext:'direct.pdf',page:1},contentCache:new Map(),confirmedSnippets:new Map(),confirmedReferences:new Set()};
 p.host={extractPdfLink:async path=>({linktext:path+'.pdf',page:1}),bodyConfirmer:{confirmHits:async hits=>hits.map((h,i)=>({...h,bodyBoost:i?10:1,bodyPage:i?2:1}))}};
 await p.deepBodyConfirmation(state,{se:{deepSearchConcentrationMode:concentration}});assert.equal(state.best,a);
});
test('reordered confirmation hits retain their own original score',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepBodyConfirmation'],{DebugLogger}),p=new C();
 const a=candidate('high',100),b=candidate('low',10);
 const state={concepts:[query],scored:[{c:a,s:100},{c:b,s:10}],candidates:[a,b],best:a,link:{linktext:'high.pdf',page:1},contentCache:new Map(),confirmedSnippets:new Map(),confirmedReferences:new Set()};
 p.host={extractPdfLink:async path=>({linktext:path+'.pdf',page:1}),bodyConfirmer:{confirmHits:async hits=>hits.map(h=>({...h,bodyBoost:2,bodyPage:2})).reverse()}};
 await p.deepBodyConfirmation(state,{se:{deepSearchConcentrationMode:false}});assert.equal(state.best,a);
});

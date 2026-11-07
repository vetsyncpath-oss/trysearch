const {test}=require('node:test'),assert=require('node:assert/strict');
const {load,planner,methodClass,DebugLogger}=require('./runtime.cjs');
const q=load('library/RetrievalQuality');
const c=(source,cls='nosology',main=true,terms=[source])=>({source,class:cls,isMain:main,terms,synonyms:[],weight:1});
const topic=c('мандибулэктомия','procedure',false,['mandibulectomy']);
const modifier=c('край','generic',false,['margin']);
const concepts=[topic,modifier];
const req=q.searchRequirements(concepts);
const entry=(heading,text='')=>({outlinePath:heading+'.md',bookName:'book',heading,score:10,retrievalQuality:q.assessRetrieval(heading,text,req)});
test('indexed modifier cannot displace a procedure from title retrieval; index driver remains rare-first',()=>{
 const p=planner.buildSearchPlan(concepts,{corpusPages:100,df:new Map([['mandibulectomy',80],['margin',2]])});
 assert.equal(p.driver.concept.source,'край');assert.ok(p.phase1SearchTerms.includes('mandibulectomy'));assert.ok(!p.phase1SearchTerms.includes('margin'));
});
test('full modifier coverage ranks first while the shelf retains topic chapters and rejects modifier-only noise',()=>{
 const entries=[entry('Mandibulectomy','Resection margin'),...Array.from({length:9},(_,i)=>entry(`Mandibulectomy technique ${i}`)),entry('Margin assessment')];
 const shelf=q.selectShelfEntries(entries,req);
 assert.equal(shelf.length,10);assert.equal(shelf[0].retrievalQuality.status,'direct');
 assert.ok(shelf.slice(1).every(e=>e.retrievalQuality.status==='partial'));
});
test('long uncovered modifier tail does not delete a verified main-subject alternative',()=>{
 const r=q.searchRequirements([c('инфузия')],{roleTelemetry:{tokens:[{token:'основные',role:'modifier-adj'},{token:'принципы',role:'head'},{token:'коррекция',role:'head'}]}});
 const quality=q.assessRetrieval('Инфузия','Общие сведения',r);
 assert.equal(quality.status,'partial');assert.ok(q.isShelfAlternative(quality,r));
});
test('both indexed and unindexed therapy aspects retain pododermatitis chapters',()=>{
 const cs=[c('пододерматит','nosology',true,['pododermatitis']),c('терапия','subsubject',false,['therapy','treatment'])];
 for(const stats of [null,{corpusPages:100,df:new Map([['pododermatitis',80],['therapy',2]])}]){
  const plan=planner.buildSearchPlan(cs,stats);const r=q.searchRequirements(cs,{plan});
  const e=Array.from({length:9},(_,i)=>({outlinePath:`${i}.md`,heading:`Pododermatitis type ${i}`,score:10,retrievalQuality:q.assessRetrieval(`Pododermatitis type ${i}`,'Clinical findings',r)}));
  assert.equal(q.selectShelfEntries(e,r).length,9);
  assert.ok(q.qualityRank(q.assessRetrieval('Pododermatitis','Treatment',r))>q.qualityRank(e[0].retrievalQuality));
 }
});
test('hard concept synonyms participate in evidence and title retrieval',()=>{
 const cs=[{...topic,synonyms:['jaw resection']},modifier];const r=q.searchRequirements(cs);
 assert.equal(q.assessRetrieval('Jaw resection','Margin',r).status,'direct');
 assert.ok(planner.buildSearchPlan(cs,null).phase1SearchTerms.includes('jaw resection'));
});
test('no full match returns real partial text with missing concepts and a navigable shelf',()=>{
 const h={filePath:'book.md',noteName:'book',heading:'Mandibulectomy',text:'Operative technique',pdfName:'book.pdf',pdfPage:12};
 const b=q.completeSearchBundle({hits:[h],source:'library'},concepts,{});
 assert.equal(b.hits.length,1);assert.equal(b.hits[0].retrievalQuality.status,'partial');assert.deepEqual(b.hits[0].retrievalQuality.missing,['край']);assert.equal(b.cursor.currentPage,12);
 q.completeSearchBundle(b,concepts,{});assert.equal(b.cursor.shelf.length,1);assert.equal(b.hits[0].retrievalQuality.status,'partial');
});
test('zero full hits preserve an existing partial shelf without inventing answer text',()=>{
 const e=entry('Mandibulectomy');const b=q.completeSearchBundle({hits:[],source:'none',cursor:{shelf:[e],currentIndex:0}},concepts,{});
 assert.equal(b.hits.length,0);assert.equal(b.cursor.shelf.length,1);
});
test('partial fallback never admits explicit species or direction conflicts',()=>{
 const cs=[c('пододерматит'),c('кошка','species',false,['cat'])];
 const b=q.completeSearchBundle({hits:[{heading:'Пододерматит собак',text:'Dogs',filePath:'dogs.md'}],source:'library'},cs,{});
 assert.equal(b.hits.length,0);
});
test('deferred shelf accepts subject-backed partial chapters but not modifier-only candidates',()=>{
 const {TFile,u}=require('./runtime.cjs');const scoring=load('library/LibraryScoring');
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['buildDeferredShelfEntries'],{...u,...scoring,TFile});
 const x=new C();x.host={app:{vault:{getAbstractFileByPath:()=>null}},computeMatchedTerms:()=>[]};
 const candidates=['Mandibulectomy','Margin assessment'].map(heading=>({filePath:heading,heading,score:10,sectionText:'Technique'}));
 const result=x.buildDeferredShelfEntries(candidates,[],[],true,req,'');
 assert.equal(result.length,1);assert.equal(result[0].heading,'Mandibulectomy');assert.equal(result[0].retrievalQuality.status,'partial');
});
test('ordinary extraction keeps partial text only when its bounded refill finds no full match',async()=>{
 const {extractSpeciesMentioned}=load('library/LibraryScoring');
 const C=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['resolvePdfAndAlternatives'],{DebugLogger,extractSpeciesMentioned});
 const x=new C();x.host={clip:t=>t,SECTION_MAX_CHARS:5000};
 const partial={filePath:'a.md',heading:'Mandibulectomy',sectionText:'Operative technique'};
 const full={filePath:'b.md',heading:'Mandibulectomy',sectionText:'Resection margin'};
 for(const more of [[],[full]]){
  const b={hits:[],alternatives:[]};await x.resolvePdfAndAlternatives([partial],more,false,[],b,concepts,{});
  assert.equal(b.hits.length,1);assert.equal(b.hits[0].retrievalQuality.status,more.length?'direct':'partial');
 }
});
test('short й nouns match complete inflected forms in text and existing postings, never prefixes or explicit acronyms',()=>{
 const {u}=require('./runtime.cjs');
 for(const [term,form] of [['край','края'],['край','краев'],['слой','слоя'],['гной','гноем']]) {
  assert.equal(u.searchAliasCount(form,term,[],1),1);
  assert.deepEqual(u.termPagesGet(new Map([[form,[12]]]),term),[12]);
 }
 assert.equal(u.searchAliasCount('краевой крайность','край',[],5),0);
 assert.equal(u.searchAliasCount('края','КРАЙ',['край'],1),0);
 const r=q.searchRequirements([c('мандибулэктомия','procedure',false),c('край','generic',false)]);
 assert.equal(q.assessRetrieval('Мандибулэктомия','Контроль края резекции',r).status,'direct');
});

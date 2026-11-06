const {test}=require('node:test'),assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const q=load('library/RetrievalQuality');
const concept=(source,terms,more={})=>({source,terms,class:'nosology',isMain:true,...more});
const makeHit=(heading,text,path,participants,more={})=>({heading,text,filePath:path,noteName:path,source:'pdf',pdfName:'book.pdf',pdfPage:1,comparisonParticipants:participants,...more});
const pair=['лимфоцитоз','лейкопения'];
const cs=pair.map(s=>concept(s,[s]));
const bundle=(hits)=>({source:'library',comparisonParticipants:pair,hits});
test('comparison retains both individually verified participants and detects a missing participant',()=>{
 const a=makeHit(pair[0],'Лимфоцитоз у кошек','a',[pair[0]]),b=makeHit(pair[1],'Лейкопения у кошек','b',[pair[1]]);
 const out=q.completeSearchBundle(bundle([a,b]),cs,{});
 assert.deepEqual(out.hits.map(h=>h.heading),pair);assert.equal(out.additionalNotFound,false);
 assert.deepEqual(out.hits.map(h=>h.retrievalQuality.status),['direct','direct']);
 const solo=q.completeSearchBundle(bundle([makeHit(pair[0],'Лимфоцитоз у кошек','a',[pair[0]])]),cs,{});
 assert.equal(solo.hits.length,1);assert.equal(solo.additionalNotFound,true);
});
test('comparison shared constraints are required for each participant',()=>{
 const topics=[...cs,concept('собака',['собака','dog'],{class:'species',isMain:false})];
 const a=makeHit(pair[0],'Лимфоцитоз у собак','a',[pair[0]]),b=makeHit(pair[1],'Лейкопения у кошек','b',[pair[1]]);
 const out=q.completeSearchBundle(bundle([a,b]),topics,{});
 assert.equal(out.hits.length,1);assert.equal(out.hits[0].heading,pair[0]);assert.equal(out.additionalNotFound,true);
});
test('comparison qualifiers belong to their own participant',()=>{
 const a=concept('острая задержка мочи',['острая задержка мочи','urinary retention']);
 const b=concept('хроническая болезнь почек',['хроническая болезнь почек','chronic kidney disease']);
 const names=[a.source,b.source];
 const hitA=makeHit('Острая задержка мочи','Острая задержка мочи у кошек','a',[a.source]);
 const hitB=makeHit('Хроническая болезнь почек','Хроническая болезнь почек у кошек','b',[b.source]);
 const result=q.completeSearchBundle({source:'library',comparisonParticipants:names,hits:[hitA,hitB]},[a,b],{});
 assert.equal(result.hits.length,2);assert.equal(result.additionalNotFound,false);
 assert.ok(result.hits.every(h=>h.retrievalQuality.status==='direct'));
});
test('a modifier alone cannot prove a composite disease',()=>{
 for(const [name,aliases,other] of [
  ['острая задержка мочи',['острая задержка мочи','acute urinary retention','acute','острый'],'Acute dermatitis in cats'],
  ['хроническая болезнь почек',['chronic kidney disease','хроническая болезнь почек','chronic','хронический'],'хронический дерматит'],
 ]){
  const r=q.searchRequirements([concept(name,aliases)]);
  assert.notEqual(q.assessRetrieval('Случай',other,r).status,'direct');
 }
 assert.equal(q.assessRetrieval('Случай','Acute urinary retention',q.searchRequirements([concept('острая задержка мочи',['acute urinary retention'])])).status,'direct');
 const composite=q.searchRequirements([concept('острая задержка мочи',['задержка мочи','urinary retention','acute urinary retention'])]);
 assert.equal(q.assessRetrieval('Случай','Urinary retention in cats',composite).status,'partial');
 assert.equal(q.assessRetrieval('Случай','Acute urinary retention in cats',composite).status,'direct');
 assert.equal(q.assessRetrieval('Случай','Хроническая задержка мочи',composite).status,'partial');
 assert.equal(q.assessRetrieval('Случай','Acute',q.searchRequirements([concept('острый',['acute'])])).status,'direct');
});
test('a single shared occurrence cannot prove two independent requirements',()=>{
 const r=q.searchRequirements([concept('основные',['fundamental']),concept('принципы',['fundamentals'])]);
 assert.notEqual(q.assessRetrieval('Раздел','Fundamentals',r).status,'direct');
 assert.equal(q.assessRetrieval('Раздел','Fundamental principles',q.searchRequirements([concept('основные',['fundamental']),concept('принципы',['principles'])])).status,'direct');
});
test('single newline between page markers cannot erase boundaries',()=>{
 const r=q.searchRequirements([concept('эритропоэтин',['erythropoietin']),concept('анемия',['anemia'])]);
 const text='[стр. 363]\nerythropoietin\n[стр. 364]\nanemia';
 assert.notEqual(q.assessRetrieval('Treatment',text,r).status,'direct');
 assert.notEqual(q.assessRetrieval('Treatment',text,r,'',{pages:[{page:363,text}]}).status,'direct');
 const ctx={pages:[{page:363,text:'erythropoietin'},{page:364,text:'anemia'}],chapter:{from:363,to:364,verified:true}};
 assert.equal(q.assessRetrieval('Treatment',text,r,'',ctx).status,'direct');
});
test('broad book ancestor and table of contents do not confirm unrelated text',()=>{
 const req=[concept('инфузия',['fluid therapy']),concept('принципы',['fundamentals'])];
 const hit=makeHit('Subcutaneous Fluid Therapy','Я не очень хорошо себя чувствую','book',undefined,{headingChain:['I. Fundamentals of Feline']});
 assert.notEqual(q.completeSearchBundle({source:'library',hits:[hit]},req,{}).hits[0]?.retrievalQuality?.status,'direct');
 const outline={heading:'Пододерматит',text:'- [[Hair Follicles]]\n- [[Skin Glands]]\n- [[Claws]]',source:'section',filePath:'book',noteName:'book'};
 assert.equal(q.completeSearchBundle({source:'library',hits:[outline]},[concept('пододерматит',['пододерматит'])],{}).hits.length,0);
});
test('species-only queries and species punctuation retain their constraints',()=>{
 const cat=concept('кошка',['кошка','cats','cat'],{class:'species'}), skin=concept('дерматит',['dermatitis','дерматит']);
 assert.equal(q.assessRetrieval('Cats','Cats are mammals',q.searchRequirements([cat])).status,'direct');
 assert.notEqual(q.assessRetrieval('Dog-specific dermatitis','Dog-specific dermatitis',q.searchRequirements([cat,skin])).status,'direct');
 const mouse=concept('мышонка',['мышонка'],{class:'species'});
 assert.notEqual(q.assessRetrieval('Дерматит кошек','Дерматит кошек',q.searchRequirements([mouse,skin])).status,'direct');
});
test('same heading on different PDF pages remains distinct, while offsets do not affect identity',()=>{
 const a='Лечение [[book.pdf#page=10&offset=1,2|p.10]]',b='Лечение [[book.pdf#page=30|p.30]]',c='Лечение [[book.pdf#page=10&offset=9,8|10]]';
 assert.notEqual(q.resultKey('book.md',a),q.resultKey('book.md',b));assert.equal(q.resultKey('book.md',a),q.resultKey('book.md',c));
});
test('continuation preserves prior query requirements and query text',()=>{
 const requirements=q.searchRequirements([concept('уремия',['уремия'])]);
 const hit=makeHit('Уремия','Уремия','book',undefined),entry={outlinePath:'book',heading:'Уремия',bookName:'book',score:10};
 const c={shelf:[entry],currentIndex:0,searchRequirements:requirements,originalQuery:'уремия'};
 q.completeSearchBundle({source:'library',hits:[hit],cursor:c},[],{});
 assert.deepEqual(c.searchRequirements,requirements);assert.equal(c.originalQuery,'уремия');
});

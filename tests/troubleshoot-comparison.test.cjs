const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const {LibraryComparisonSearch}=load('library/LibraryComparisonSearch');

const a={source:'лимфоцитоз',terms:['лимфоцитоз'],class:'nosology',isMain:true};
const b={source:'лейкопения',terms:['лейкопения'],class:'nosology',isMain:true};
const shared={source:'кошки',terms:['кошки'],class:'species',isMain:false};
const relation={kind:'comparison',aSource:a.source,bSource:b.source};
const makeHit=(name,text=name)=>({noteName:name,filePath:name+'.md',heading:name,text,source:'section'});
const bundle=hit=>({note:null,source:hit?'library':'none',hits:hit?[hit]:[],alternatives:[]});

test('separate, shared and single comparison results carry participants without synthetic source text',()=>{
 const search=new LibraryComparisonSearch({});
 const first=makeHit(a.source,'Первый текст'); const second=makeHit(b.source,'Второй текст');
 const merged=search.mergeRoundBundles(relation,{},bundle(first),bundle(second));
 assert.deepEqual(merged.comparisonParticipants,[a.source,b.source]);
 assert.deepEqual(merged.hits.map(h=>h.comparisonParticipants),[[a.source],[b.source]]);
 assert.deepEqual(merged.hits.map(h=>h.text),['Первый текст','Второй текст']);
 assert.equal(merged.additionalNotFound,undefined);
 const common=search.mergeRoundBundles(relation,{},bundle(first),bundle({...first}));
 assert.deepEqual(common.hits[0].comparisonParticipants,[a.source,b.source]);
 assert.equal(common.hits.length,1);
 const solo=search.mergeRoundBundles(relation,{},bundle(null),bundle(second));
 assert.deepEqual(solo.comparisonParticipants,[a.source,b.source]);
 assert.deepEqual(solo.hits[0].comparisonParticipants,[b.source]);
 assert.equal(solo.additionalNotFound,true);
});

test('merged real comparison results survive the shared final gate as separate sources',()=>{
 const {completeSearchBundle}=load('library/RetrievalQuality');
 const search=new LibraryComparisonSearch({});
 const first=makeHit(a.source,'Лимфоцитоз у кошек');
 const second=makeHit(b.source,'Лейкопения у кошек');
 const merged=search.mergeRoundBundles(relation,{},bundle(first),bundle(second));
 const final=completeSearchBundle(merged,[a,b],{});
 assert.deepEqual(final.hits.map(h=>h.heading),[a.source,b.source]);
 assert.deepEqual(final.hits.map(h=>h.retrievalQuality.status),['direct','direct']);
 assert.equal(final.additionalNotFound,false);
 assert.ok(final.hits.every(h=>!h.text.includes('Запрос сравнивает')));
});

test('each comparison participant gets its own fallback when the provider returns no headings',async()=>{
 const observed=[];
 const host={
  prepareSearchPlan:(concepts,qs)=>{qs.scope=concepts.map(c=>c.source)},
  cascade:{executeMultiPassSearch:async(_api,_note,_tokens,_aliases,_searchTerms,_opts,concepts)=>
   concepts.includes(a)?{results:[{filePath:'a.md'}],shouldReturn:false}:{results:[],shouldReturn:false}},
  extendedPass:{runQueryFallbackChain:async(concepts,_opts,_bundle,_tokens,_reason,qs)=>{
   observed.push({scope:concepts.map(c=>c.source),qs});
   return {extendedCandidates:[],bodyBundle:bundle(makeHit(b.source,'Тело B'))};
  }},
  collector:{
   collectCandidates:async()=>[{heading:a.source}],
   filterAndFallbackCandidates:async(candidates)=>({candidates,fallbackBundle:null}),
  },
  shelfAssembly:{
   groupAndSelectByBook:candidates=>({selected:candidates,unselected:[]}),
   resolvePdfAndAlternatives:async(_s,_u,_r,_tokens,out)=>{out.hits.push(makeHit(a.source,'Тело A'))},
  },
 };
 const qs={se:{relationComparisonRounds:true},queryRelation:relation};
 const result=await new LibraryComparisonSearch(host).gatherComparisonRounds('сравнить',{},qs,{
  api:{},note:null,tokens:[],concepts:[a,b,shared],scoreTokens:[],noteTags:[],noteAliases:[],noteSearchTerms:[],wBook:1,maxHits:2,resolvePdf:true,
 });
 assert.deepEqual(observed.map(x=>x.scope),[[b.source,shared.source]]);
 assert.deepEqual(result.hits.map(h=>h.text),['Тело A','Тело B']);
 assert.deepEqual(result.hits.map(h=>h.comparisonParticipants),[[a.source],[b.source]]);
});

test('legacy deep comparison marks source participants without adding an instruction to evidence',()=>{
 const {methodClass,DebugLogger,u}=require('./runtime.cjs');
 const Probe=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepComparisonConsolidation'],{
  DebugLogger,wbContainsStem:u.wbContainsStem,clip:(s,n)=>s.slice(0,n),
 });
 const first={filePath:'a.md',noteName:'A',heading:'Лимфоцитоз',sectionText:'Содержание A'};
 const second={filePath:'b.md',noteName:'B',heading:'Лейкопения',sectionText:'Содержание B'};
 const state={best:first,scored:[{c:first,s:10},{c:second,s:9}],concepts:[a,b]};
 const out=bundle(makeHit(a.source,'Содержание A'));
 new Probe().deepComparisonConsolidation(state,{se:{relationMode:true},queryRelation:relation},out,10000);
 assert.deepEqual(out.comparisonParticipants,[a.source,b.source]);
 assert.deepEqual(out.hits.map(h=>h.comparisonParticipants),[[a.source],[b.source]]);
 assert.deepEqual(out.hits.map(h=>h.text),['Содержание A','Содержание B']);
});

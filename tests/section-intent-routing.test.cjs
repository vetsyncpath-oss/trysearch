const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger}=require('./runtime.cjs');
const builder=load('concepts/ConceptBuilder');
const {createEmptyAliasState,getSubsubjectAliases}=load('library/LibraryAliasDictionary');
const {createRoleTelemetrySink,finalizeRoleTelemetry}=load('concepts/RoleTelemetry');
const {buildSearchPlan}=load('library/LibrarySearchPlanner');
const quality=load('library/RetrievalQuality');
async function parse(query,subject='трихобластома',alias='trichoblastoma'){
 const state=createEmptyAliasState(),calls=[];
 state.aliasCache.set(subject,[alias]);state.aliasMetadata.set(subject,{class:'nosology',aliases:[alias]});
 const sink=createRoleTelemetrySink();
 const concepts=await builder.buildConcepts(query,state,undefined,{libraryRetriever:{generateEnglishAliases:async term=>{calls.push(term);return ['picture','painting'];}}},{useVaultContext:false,roleTelemetry:sink});
 const roleTelemetry=finalizeRoleTelemetry(sink,t=>builder.isTokenCoveredByConcept(t,concepts));
 const plan=buildSearchPlan(concepts,null);
 return{concepts,calls,roleTelemetry,plan};
}
test('reported query keeps the disease hard and consumes the section request before alias generation',async()=>{
 const p=await parse('трихобластома морфологическая картина');
 assert.deepEqual(p.calls,[]);assert.deepEqual(p.plan.R_hard.map(x=>x.concept.source),['трихобластома']);
 assert.deepEqual(p.plan.R_soft.map(x=>x.concept.source),['морфология']);
 assert.equal(p.concepts.some(c=>c.source==='картина'),false);
 assert.ok(p.concepts.find(c=>c.source==='морфология').terms.includes('morphology'));
 assert.ok(p.roleTelemetry.tokens.filter(t=>t.token!=='трихобластома').every(t=>t.consumedByPhrase&&t.covered));
 assert.deepEqual(quality.searchRequirements(p.concepts,p).map(r=>r.source),['трихобластома']);
});
for(const phrase of ['гистологическая картина','цитологические признаки','клиническая картина','morphological features','histopathological appearance','cytological picture','clinical presentation']){
 test('section request is independent of disease: '+phrase,async()=>{
  const p=await parse('лимфома '+phrase,'лимфома','lymphoma');
  assert.deepEqual(p.calls,[]);assert.deepEqual(p.plan.R_hard.map(x=>x.concept.source),['лимфома']);
  assert.equal(p.plan.R_soft.length,1);
  assert.deepEqual(quality.searchRequirements(p.concepts,p).map(r=>r.source),['лимфома']);
 });
}
test('real parser and requirement gate retain seven chapter hits without full-body fallback or rescue',async()=>{
 const p=await parse('трихобластома морфологическая картина');
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...load('library/LibraryScoring'),...load('library/SearchEvidence')});
 const collector=new C();let fallbacks=0,llm=0;
 collector.host={extendedPass:{runQueryFallbackChain:async()=>{fallbacks++;throw Error('unnecessary corpus scan');}}};
 const qs={...p,se:{unifiedExtendedPass:true,extendedPassMinCandidates:5,rescueEnabled:true},resolvedConcepts:p.concepts};
 const candidates=Array.from({length:7},(_,i)=>({filePath:'book'+i,heading:'Trichoblastoma',sectionText:'Trichoblastoma: basaloid cells.',score:100-i,queryEvidence:'topic',matchKind:'heading'}));
 const result=await collector.filterAndFallbackCandidates(candidates,p.concepts,{deepMode:true},{note:null,hits:[],source:'none'},[],qs);
 assert.equal(result.candidates.length,7);assert.equal(fallbacks,0);
 assert.ok(result.candidates.every(c=>c.retrievalQuality.status==='direct'));
 const b=quality.completeSearchBundle({note:null,hits:[{filePath:'book0',noteName:'book0',heading:'Trichoblastoma',text:'Trichoblastoma: basaloid cells arranged in branching cords.',source:'pdf',pdfPage:1,pdfName:'book.pdf'}],source:'library'},p.concepts,qs);
 const {LibraryRescueStage}=load('library/LibraryRescueStage');
 const rescue=new LibraryRescueStage({plugin:{},recordRescueOutcome(){}},{llmCall:async()=>{llm++;throw Error('unnecessary rescue');}});
 await rescue.maybeRescue('трихобластома морфологическая картина',{},qs,b,async()=>{throw Error('second retrieval round');});
 assert.equal(llm,0);assert.equal(b.hits.length,1);assert.equal(b.cursor.shelf.length,7);
});
test('descriptive phrase recognition does not soften anatomy, chronicity or a bare picture token',()=>{
 const {detectIntentConcepts}=load('concepts/IntentResolver');
 assert.equal(detectIntentConcepts('разрыв мочевого пузыря').length,0);
 assert.equal(detectIntentConcepts('хроническая рвота').length,0);
 assert.equal(detectIntentConcepts('картина').length,0);
 assert.equal(detectIntentConcepts('морфологически изменённые эритроциты').length,0);
 const concepts=[{source:'рвота',terms:['рвота','vomiting'],class:'nosology',isMain:true}];
 assert.deepEqual(quality.searchRequirements(concepts,{roleTelemetry:{tokens:[{token:'хроническая',role:'modifier-adj',covered:false}]}}).map(r=>r.source),['рвота','хроническая']);
});
test('intent aliases include explicit dictionary aliases and built-in English section terms',()=>{
 const state=createEmptyAliasState();state.aliasCache.set('морфология',['microscopic morphology']);state.aliasMetadata.set('морфология',{synonyms:['структура'],class:'subsubject'});
 assert.ok(getSubsubjectAliases('морфология',state).includes('microscopic morphology'));
 assert.ok(getSubsubjectAliases('морфология',state).includes('morphology'));
 assert.ok(getSubsubjectAliases('морфология',state).includes('структура'));
});
test('a consumed cytological phrase does not suppress a separate clinical-symptoms request',()=>{
 const {detectIntentConcepts}=load('concepts/IntentResolver');
 assert.deepEqual(detectIntentConcepts('лимфома цитологические признаки и симптомы').map(c=>c.source),['цитология','клинические признаки']);
});

test('bare section aspect is soft even with a cold corpus and uses built-in aliases',async()=>{
 const p=await parse('трихобластома морфология');
 assert.deepEqual(p.calls,[]);assert.deepEqual(p.plan.R_hard.map(x=>x.concept.source),['трихобластома']);
 assert.deepEqual(p.plan.R_soft.map(x=>x.concept.source),['морфология']);
 assert.ok(p.concepts.find(c=>c.source==='морфология').terms.includes('morphology'));
});

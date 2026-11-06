const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const {LibraryExtendedPass}=load('library/LibraryExtendedPass');
const {SearchExecution}=load('library/SearchExecution');
const main={source:'задержка мочи',terms:['задержка мочи'],isMain:true,class:'nosology',weight:3};
const organ={source:'уретра',terms:['уретра'],isMain:false,class:'anatomy',weight:2};
const prox=(level,tier,span)=>({level,tier,span,matched:2,total:2,pages:[1]});

function setup(onResume){
 const old=prox(1,'chapter',1);
 const proof={status:'confirmed',from:1,to:2,perConcept:[true,true],pages:[{page:1,snippet:'задержка мочи'},{page:2,snippet:'уретра'}],proximity:old,current:()=>true};
 const entry={outlinePath:'book.md',bookName:'book',heading:'Тема',visited:true,currentPage:1,parentCandidate:true,originalBodyEvidence:proof,
  retrievalQuality:{status:'direct',matched:['задержка мочи','уретра'],missing:[],weak:[],topicAligned:false,reason:'local-source-evidence',evidence:'old',proximity:old}};
 const candidate={filePath:'book.md',noteName:'book',heading:'Тема',score:10,parentCandidate:true,queryEvidence:'mention',originalBodyEvidence:proof};
 const cursor={cursorId:'same',shelf:[entry],currentIndex:0,currentPage:1};
 const bundle={source:'library',cursor};let events=[];
 const host={expansionReadyCallbacks:new Set([(c,n)=>events.push({c,n})]),shelfAssembly:{preResolveShelfTranslations:async()=>{}}};
 const ext=new LibraryExtendedPass(host);ext.buildDeferredShelfEntries=()=>[];
 const qs={se:{},execution:new SearchExecution(),parentBodyContinuation:{resume:async()=>{
  Object.assign(proof,{pages:[{page:2,snippet:'Задержка мочи сопровождается поражением уретры.'}],proximity:prox(3,'paragraph',3)});
  if(onResume)onResume(bundle);return [candidate];
 }}};
 const ctx={concepts:[main,organ],opts:{},scoreTokens:[],minHits:5,qs};qs.deferredCtx=ctx;
 return {proof,entry,candidate,cursor,bundle,ext,host,ctx,events};
}

test('continuation refreshes shared proof on existing shelf and notifies without adding a row',async()=>{
 const f=setup();assert.equal(await f.ext.runDeferredExtendedPass(f.ctx,f.bundle),0);
 assert.equal(f.bundle.cursor,f.cursor);assert.equal(f.cursor.shelf.length,1);assert.equal(f.cursor.currentIndex,0);assert.equal(f.cursor.currentPage,1);
 assert.equal(f.entry.originalBodyEvidence,f.proof);assert.ok(f.entry.retrievalQuality.proximity.level>=3);
 assert.match(f.entry.matchExcerpt,/задержка мочи/i);assert.deepEqual(f.entry.mapRescuePages,[2]);
 assert.equal(f.events.length,1);assert.equal(f.events[0].n,0);
});
test('replaced cursor does not receive continuation updates or notifications',async()=>{
 const f=setup(bundle=>{bundle.cursor={cursorId:'replacement',shelf:[]};});
 assert.equal(await f.ext.runDeferredExtendedPass(f.ctx,f.bundle),0);
 assert.equal(f.entry.retrievalQuality.proximity.level,1);assert.equal(f.events.length,0);
});
test('stale proof does not update an existing entry or notify',async()=>{
 const f=setup(()=>{f.proof.current=()=>false;});
 assert.equal(await f.ext.runDeferredExtendedPass(f.ctx,f.bundle),0);
 assert.equal(f.entry.retrievalQuality.proximity.level,1);assert.equal(f.events.length,0);
});
test('parent-only tier improvement reorders parent rows and preserves selected chapter',async()=>{
 const f=setup();f.proof.parentProximity=prox(1,'chapter',1);
 const other={outlinePath:'other.md',bookName:'other',heading:'Другая',visited:false,parentCandidate:true,
  originalBodyEvidence:{status:'confirmed',parentProximity:prox(2,'page',1),current:()=>true},
  retrievalQuality:{...f.entry.retrievalQuality}};
 f.cursor.shelf=[other,f.entry];f.cursor.currentIndex=1;
 f.ctx.qs.parentBodyContinuation.resume=async()=>{f.proof.parentProximity=prox(4,'phrase',1);return [f.candidate];};
 assert.equal(await f.ext.runDeferredExtendedPass(f.ctx,f.bundle),0);
 assert.deepEqual(f.cursor.shelf,[f.entry,other]);assert.equal(f.cursor.currentIndex,0);
 assert.equal(f.cursor.currentPage,1);assert.equal(f.entry.visited,true);assert.equal(other.visited,false);
 assert.equal(f.events.length,1);assert.equal(f.events[0].n,0);
});

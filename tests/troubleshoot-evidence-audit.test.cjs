const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const quality=load('library/RetrievalQuality');
const {supportedResultCount}=load('library/SearchEvidence');
const {shelfPreview}=load('library/ShelfPreview');
const concept=(source,cls='nosology',isMain=true,terms=[source])=>({source,class:cls,isMain,terms,synonyms:[],weight:1});

test('equivalent cloned concepts retain the warm plan soft/hard decisions',()=>{
 const c=concept('лечение','subsubject',true,['treatment']);
 const plan=load('library/LibrarySearchPlanner').buildSearchPlan([c],{df:new Map([['treatment',80]]),corpusPages:100});
 assert.equal(plan.R_soft.length,1);
 assert.deepEqual(quality.searchRequirements([{...c,terms:[...c.terms]}],{plan}),[]);
 assert.equal(quality.searchRequirements([{...c,terms:['other']}],{plan}).length,1);
});

test('the original hard species must be supported before a result is direct',()=>{
 const concepts=[concept('reticulocytes'),concept('rabbit','species',false,['rabbit','rabbits'])];
 const req=quality.searchRequirements(concepts);
 const missing=quality.assessRetrieval('Reticulocytes','Reticulocyte count and interpretation.',req);
 assert.equal(missing.status,'partial');assert.deepEqual(missing.missing,['rabbit']);
 assert.equal(quality.assessRetrieval('Reticulocytes','Reticulocyte count in rabbits.',req).status,'direct');
 const wrong=quality.assessRetrieval('Reticulocytes','Reticulocyte count in dogs.',req);
 assert.equal(wrong.reason,'species-conflict');
});

function parentEntry(current){
 const requirements=quality.searchRequirements([concept('needle')]);
 const old=quality.assessRetrieval('Tumor','needle appears in old translation',requirements);
 return {outlinePath:'book.md',bookName:'book',heading:'Tumor',score:100,parentCandidate:true,queryEvidence:'mention',
  originalBodyEvidence:{status:'confirmed',from:1,to:1,pages:[{page:1,snippet:'needle appears in old translation'}],...(current?{current}:{})},
  retrievalQuality:old,matchExcerpt:'needle appears in old translation'};
}

test('a stale or deserialized parent proof is never counted merely because old quality was direct',()=>{
 assert.equal(supportedResultCount([parentEntry(()=>false)]),0);
 assert.equal(supportedResultCount([parentEntry()]),0);
 assert.equal(supportedResultCount([parentEntry(()=>true)]),1);
});

test('revalidation and preview cannot revive stale parent text from old quality fields',()=>{
 for(const current of [()=>false,undefined]){
  const entry=parentEntry(current),bundle={note:null,source:'none',hits:[],cursor:{shelf:[entry],currentIndex:-1}};
  quality.validateSearchBundle(bundle,[concept('needle')],{});
  assert.equal(entry.needsSourceCheck,true);assert.equal(entry.isWeakAlternative,true);
  assert.equal(supportedResultCount([entry]),0);
  const preview=shelfPreview(entry,quality.searchRequirements([concept('needle')]));
  assert.equal(preview.label,'Заголовок');assert.equal(preview.text,'Tumor');
 }
});

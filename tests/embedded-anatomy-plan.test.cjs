const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const {buildSearchPlan}=load('library/LibrarySearchPlanner');
const {searchRequirements}=load('library/RetrievalQuality');
const {verifyOriginalBody}=load('library/OriginalBodyEvidence');
const concept=(source,terms,cls,isMain,extra={})=>({source,terms,class:cls,isMain,weight:1,synonyms:[],...extra});

test('dictionary-declared anatomy embedded in a diagnosis is not a duplicate hard requirement',()=>{
 const diagnosis=concept('perianal adenoma',['perianal adenoma','perianal gland adenoma'],'nosology',true,{parents:['hepatoid gland']});
 const anatomy=concept('hepatoid gland',['hepatoid gland','perianal gland'],'anatomy',false);
 const species=concept('dog',['dog','canine'],'species',false);
 const concepts=[diagnosis,anatomy,species];
 const plan=buildSearchPlan(concepts,null);
 assert.deepEqual(plan.R_hard.map(p=>p.concept.source),['perianal adenoma','dog']);
 assert.deepEqual(plan.R_soft.map(p=>p.concept.source),['hepatoid gland']);
 assert.deepEqual(searchRequirements(concepts,{plan}).map(r=>r.source),['perianal adenoma','dog']);
 const proof=verifyOriginalBody(new Map([[1,'Perianal adenoma in a dog']]),[1],concepts,plan.R_hard.map(p=>p.idx),1,1,true);
 assert.equal(proof.status,'confirmed');
});

test('independent anatomy remains hard beside a diagnosis',()=>{
 const diagnosis=concept('perianal adenoma',['perianal adenoma','perianal gland adenoma'],'nosology',true);
 const anatomy=concept('mammary gland',['mammary gland','mammary tissue'],'anatomy',false);
 const plan=buildSearchPlan([diagnosis,anatomy],null);
 assert.deepEqual(plan.R_hard.map(p=>p.concept.source),['perianal adenoma','mammary gland']);
 const proof=verifyOriginalBody(new Map([[1,'Perianal adenoma in a dog']]),[1],[diagnosis,anatomy],plan.R_hard.map(p=>p.idx),1,1,true);
 assert.notEqual(proof.status,'confirmed');
});

test('anatomy phrase found in diagnosis dictionary terms is also recognized as embedded',()=>{
 const diagnosis=concept('hepatoid adenoma',['hepatoid adenoma','adenoma of the hepatoid gland'],'nosology',true);
 const anatomy=concept('hepatoid gland',['hepatoid gland','perianal gland'],'anatomy',false);
 const plan=buildSearchPlan([diagnosis,anatomy],null);
 assert.deepEqual(plan.R_hard.map(p=>p.concept.source),['hepatoid adenoma']);
});

const {test}=require('node:test'),assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
async function parsed(){
 const state=load('library/LibraryAliasDictionary').createEmptyAliasState();
 state.aliasCache.set('трихобластома',['trichoblastoma']);state.aliasMetadata.set('трихобластома',{class:'nosology',synonyms:['hair germ tumor']});
 state.aliasCache.set('морфология',['microscopic architecture']);state.aliasMetadata.set('морфология',{class:'subsubject',synonyms:['histologic appearance']});
 const concepts=await load('concepts/ConceptBuilder').buildConcepts('трихобластома морфология',state,undefined,undefined,{useVaultContext:false});
 return concepts;
}
test('cached aspect aliases do not suppress built-in translations or synonyms',async()=>{
 const concepts=await parsed(),aspect=concepts.find(c=>c.source==='морфология');
 for(const term of ['морфология','morphology','morphological','microscopic architecture','histologic appearance'])assert.ok(aspect.terms.includes(term),term);
 const subject=concepts.find(c=>c.source==='трихобластома');for(const term of ['трихобластома','trichoblastoma','hair germ tumor'])assert.ok(subject.terms.includes(term),term);
});
test('warm indexed composite query matches aliases and synonyms of both concepts',async()=>{
 const concepts=await parsed();const plan=load('library/LibrarySearchPlanner').buildSearchPlan(concepts,{corpusPages:100,df:new Map([['trichoblastoma',10],['morphology',10]])});
 assert.equal(plan.coldStart,false);assert.equal(plan.R_soft.length,1);
 const {verifyConceptPageEvidence}=load('library/ChapterSearch');
 const postings=new Map([['hair',[363]],['germ',[363]],['tumor',[363]],['morphology',[363]]]);
 const evidence=verifyConceptPageEvidence(postings,concepts,new Map([[363,{ru:'',en:'Hair germ tumor morphology.'}]]),363,365);
 assert.deepEqual(evidence.perConceptPages,concepts.map(()=>[363]));
});

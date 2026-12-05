const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const quality=load('library/RetrievalQuality');
const scoring=load('library/LibraryScoring');

const direct={status:'direct',matched:['subject'],missing:[],weak:[],topicAligned:true,reason:'direct',evidence:'heading'};
const partial={status:'partial',matched:['subject'],missing:['modifier'],weak:[],topicAligned:true,reason:'missing-required-concepts',evidence:'heading'};

test('confirmed parent evidence is not penalized for its route; canonical quality decides cross-route order',()=>{
 const original={retrievalQuality:direct};
 const parent={retrievalQuality:direct,parentCandidate:true,originalBodyEvidence:{status:'confirmed',current:()=>true,parentProximity:{level:4}}};
 assert.equal(quality.compareEvidencePriority(parent,original),0);
 const provenSpecificParent={...parent,retrievalQuality:{...direct,proximity:{level:3,span:1}}};
 assert.ok(quality.compareEvidencePriority(provenSpecificParent,original)<0);
 const otherProvenParent={retrievalQuality:provenSpecificParent.retrievalQuality,parentCandidate:true,originalBodyEvidence:{status:'confirmed',current:()=>true,parentProximity:{level:1}}};
 assert.equal(quality.compareEvidencePriority(provenSpecificParent,otherProvenParent),0);
});

test('unverified parent evidence stays behind direct original evidence',()=>{
 const original={retrievalQuality:direct};
 const parent={retrievalQuality:direct,parentCandidate:true,originalBodyEvidence:{status:'confirmed',current:()=>false,parentProximity:{level:5}}};
 assert.ok(quality.compareEvidencePriority(original,parent)<0);
});

test('shelf-key dedup keeps the stronger evidence despite a larger generic score',()=>{
 const weak={filePath:'book.md',heading:'Глава',score:99,retrievalQuality:partial};
 const proven={filePath:'book.md',heading:'Глава',score:12,retrievalQuality:direct,
   originalBodyEvidence:{status:'confirmed',current:()=>true},mapRescuePages:[2,3]};
 const [winner]=scoring.dedupCandidatesByShelfKey([weak,proven]);
 assert.equal(winner,proven);
 assert.deepEqual(winner.mapRescuePages,[2,3]);
});

test('generic score only decides dedup ties after evidence quality matches',()=>{
 const lower={filePath:'book.md',heading:'Глава',score:10,retrievalQuality:direct};
 const higher={filePath:'book.md',heading:'Глава',score:80,retrievalQuality:direct};
 assert.equal(scoring.dedupCandidatesByShelfKey([lower,higher])[0],higher);
});

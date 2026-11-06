const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger}=require('./runtime.cjs');
const evidence=load('library/SearchEvidence');
const scoring=load('library/LibraryScoring');
const q=load('library/RetrievalQuality');
const concept={source:'карцинома надпочечника',terms:['adrenocortical carcinoma'],isMain:true,class:'nosology',weight:3};
function entries(paths){return paths.map((path,i)=>({filePath:path,heading:`Adrenocortical carcinoma ${i}`,score:100-i,queryEvidence:'topic',matchKind:'heading'}));}
async function collect(paths,opts={}){
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...scoring,...evidence});
 const p=new C();let blocking=0;p.host={extendedPass:{runQueryFallbackChain:async()=>{blocking++;throw Error('unexpected synchronous expansion');}}};
 const qs={se:{unifiedExtendedPass:true,deferredExtendedPass:true,extendedPassMinCandidates:5},deferredCtx:null};
 const result=await p.filterAndFallbackCandidates(entries(paths),[concept],{deepMode:true,...opts},{note:null,hits:[],source:'none'},[],qs);
 return {qs,result,blocking};
}
test('seven matched headings from two sources schedule enrichment without blocking the answer',async()=>{
 const {qs,result,blocking}=await collect(['article','article','article','article','article','article','atlas']);
 assert.equal(result.candidates.length,7);assert.equal(blocking,0);assert.equal(qs.deferredCtx.minSources,3);
 assert.equal(evidence.supportedSourceCount(result.candidates),2);
});
test('three distinct supported sources or an explicit book avoid diversity-only expansion',async()=>{
 assert.equal((await collect(['a','a','b','b','c'])).qs.deferredCtx,null);
 assert.equal((await collect(['a','a','a','a','a','b'],{forceBook:'a'})).qs.deferredCtx,null);
});
test('a large shelf of two sources does not cancel diversity enrichment',()=>{
 let scheduled=0;
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['maybeLaunchDeferredExtendedPass'],{DebugLogger,...evidence,DEFERRED_PASS_START_DELAY_MS:1,scheduleSearchTask:()=>scheduled++});
 const shelf=entries(['a','a','a','a','a','a','b']).map(x=>({...x,outlinePath:x.filePath}));
 const qs={deferredCtx:{minHits:5,minSources:3},extendedPassTried:false};
 new C().maybeLaunchDeferredExtendedPass(qs,{source:'library',cursor:{shelf}});
 assert.equal(scheduled,1);
});
test('proximity tier outranks a soft aspect when both sources are direct',()=>{
 const p=tier=>({status:'direct',topicAligned:false,aspectMatched:[],aspectMissing:['прогноз'],proximity:{level:tier}});
 const chapter={...p(1),aspectMatched:['прогноз'],aspectMissing:[]};
 assert.ok(q.qualityRank(p(3))>q.qualityRank(chapter));
});

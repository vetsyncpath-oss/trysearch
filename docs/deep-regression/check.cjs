const {load,methodClass,DebugLogger}=require(require('path').resolve(process.argv[2],'tests/runtime.cjs'));
const {assessRetrieval,searchRequirements}=load('library/RetrievalQuality');
const {SearchExecution}=load('library/SearchExecution');
const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['tryBodyFallback','acquireBodyMatches'],{...require(require('path').resolve(process.argv[2],'tests/runtime.cjs')).u,...load('library/LibrarySearchPlanner'),isMainConcept:c=>c.isMain,LINEAR_L1_MAX_FILES_DEFAULT:60,DebugLogger,assessRetrieval,searchRequirements});
const concepts=['кролики','ретикулоциты'].map((source,i)=>({source,terms:[source],class:i?'entity':'species',isMain:!!i,weight:1,synonyms:[]}));
async function probe(name,text,verified){
 const pages=[{page:7,text:'Кролики. Кролики. Кролики.'},{page:8,text}];
 const ctx={pages,chapter:{from:7,to:8,verified,pages:pages.map(p=>({...p,snippet:p.text}))}};
 const qs={se:{},execution:new SearchExecution()},c=new C();let scans=0;
 let linear=0;
 c.host={DEFAULT_MAX_HITS:5,plugin:{settings:{},bodySearchCache:{getDfCorpus:()=>null,searchBatch:async()=>{
   scans++;
   return {conceptHitMask:[true,true],matches:[{transFilePath:'A.md',pdfPath:'A.pdf',page:8,snippet:name==='splitOnly'?text:'Кролики. Ретикулоциты.',perConcept:[name!=='splitOnly',true],score:1}]};
 }}},translationIndex:{getAllTransPathsSync:()=>['A.md'],findRareTerms:async()=>{linear++;return []}}};
 c.gatherDeepFromBodyMatches=async(m,o,b)=>({...b,cursor:{shelf:[]},hits:pages.map(p=>({filePath:'A.md',heading:'H',source:p.page===8?'pdf':'section',pdfName:'A.pdf',text:p.text,pdfPage:p.page,proximityContext:ctx}))});
 const result=await c.tryBodyFallback(concepts,{deepMode:true},{hits:[]},[],qs);
 const req=searchRequirements(concepts,qs);
 const {validateSearchBundle}=load('library/RetrievalQuality');
 const delivered=validateSearchBundle({source:'library',hits:result.hits},concepts,qs);
 console.log(name,req.length,scans,linear,!!qs.deferredBodySearch,delivered.hits.map(h=>h.retrievalQuality?.status));
}
(async()=>{await probe('same','Кролики. Ретикулоциты.',true);await probe('split','Ретикулоциты.',true);await probe('splitOnly','Ретикулоциты.',true);await probe('unverified','Ретикулоциты.',false)})()

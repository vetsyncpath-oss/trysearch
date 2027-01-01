const {load,methodClass,DebugLogger,u}=require(require('path').resolve(process.argv[2],'tests/runtime.cjs'));
const {assessRetrieval,searchRequirements,validateSearchBundle,qualityRank,chapterTitlePriority,chapterTitleBonus}=load('library/RetrievalQuality');
const {SearchExecution}=load('library/SearchExecution');
const {collectChapterMatches}=load('library/ChapterSearch');
const {concentrationPageScore}=load('library/LibraryBodySearchScoring');
const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['tryBodyFallback','acquireBodyMatches','appendChapterSupport','emergencyIdfRerank','bodyBuildShelf'],{...load('library/LibraryBodySearchScoring'),...load('library/LibraryShelfFinalizer'),...u,...load('library/LibrarySearchPlanner'),isMainConcept:c=>c.isMain,LINEAR_L1_MAX_FILES_DEFAULT:60,DebugLogger,assessRetrieval,searchRequirements});
const concepts=['кролики','ретикулоциты'].map((source,i)=>({source,terms:[source],class:i?'entity':'species',isMain:!!i,weight:1,synonyms:[]}));
const both='Кролики. Ретикулоциты.';
function row(id,page,snippet,score){
 return {pdfPath:id+'.pdf',transFilePath:id+'.md',page,snippet,perConcept:concepts.map(c=>snippet.toLowerCase().includes(c.source)),score};
}
async function run(name,deepMode,forceBodySearch){
 const c=new C(),qs={se:{bodyLinearFallbackEnabled:true},execution:new SearchExecution(),exhaustiveCoverage:deepMode||forceBodySearch};
 const pages=[row('A',7,'Кролики. Кролики. Кролики.',4),row('A',8,name==='same'?both:'Ретикулоциты.',5)];
 if(name==='mixed')pages.push(row('B',9,both,1));
 const matches=await collectChapterMatches(pages,[0,1],1,async(file,page)=>name==='boundary'?null:{from:file==='A.pdf'?7:9,to:file==='A.pdf'?8:9,verified:true});
 let scans=0,linear=[],pick='';
 c.host={DEFAULT_MAX_HITS:5,makeCiteWithAlias:()=>'',plugin:{settings:{},bodySearchCache:{getDfCorpus:()=>null,searchBatch:async()=>{
   scans++;return {conceptHitMask:[true,true],matches:structuredClone(matches)};
 }}},translationIndex:{getAllTransPathsSync:()=>['A.md','B.md'],findRareTerms:async(_,opts)=>{linear.push(opts.fullScan?'full':'limited');return []}}};
 c.gatherDeepFromBodyMatches=async(m,o,b)=>{
   const a=m[0];pick=a.pdfPath;
   const r={...b,cursor:{shelf:[]},hits:[{filePath:a.transFilePath,heading:'H',source:'pdf',pdfName:a.pdfPath,text:a.snippet,pdfPage:a.page}]};
   c.appendChapterSupport(r,a.chapterEvidence,{bookName:'A',outlinePath:a.transFilePath,heading:'H',pdfLinktext:a.pdfPath});return r;
 };
 const result=await c.tryBodyFallback(concepts,{deepMode,forceBodySearch},{hits:[]},[],qs);
 const delivered=validateSearchBundle({source:'library',hits:result?.hits??[]},concepts,qs);
 console.log([name,+deepMode,+forceBodySearch,matches.length,pick||'-',scans,linear.join('+')||'-',+!!qs.deferredBodySearch,delivered.hits.filter(h=>h.retrievalQuality?.status==='direct').length].join('\t'));
}
async function shelf(bookSearch,alternative,proof){
 const p=new C();
 p.host={plugin:{},kindCache:new Map(),DEFAULT_MAX_HITS:6,chapterMap:{
  resolveConcentrationChapterForPdfPage:async(pdf,page)=>{const heading=page===7?'Кролики':alternative;
   return {outlinePath:'book.md',bookName:'Book',heading,chapterTitle:heading,headingRaw:heading,chapterFrom:page,chapterTo:page}},
  bodyMatchHeading:(_,outline)=>outline.heading},makeCiteWithAlias:()=>'',computeMatchedTerms:()=>[],noteName:()=> 'Book'};
 p.resolvePseudoChapterFiles=async()=>new Map();
 const matches=[12,1].map((n,i)=>{
  const text=('Кролики. '.repeat(n)+'Ретикулоциты. ').padEnd(500,' ');
  return {...row('book',7+i,text,1),cdScore:concentrationPageScore(text.toLowerCase(),concepts).cd};
 });
 const grouped=proof?await collectChapterMatches(matches,[0,1],1,async(pdf,page)=>({from:page,to:page,verified:true}),undefined,bookSearch):matches;
 const result=await p.bodyBuildShelf(grouped,concepts.map(c=>c.source),concepts,{bookSearch,forceBook:bookSearch?'book.md':undefined,concentrationMode:true,maxHits:6,requirements:searchRequirements(concepts)});
 console.log('shelf',proof,bookSearch,alternative,'top',result.top.page,'visited',result.shelf.filter(e=>e.visited).map(e=>e.page),'scores',JSON.stringify(result.shelf.map(e=>[e.page,e.chapterScore,e.retrievalQuality?.status,e.retrievalQuality?.missing])));
}

(async()=>{
console.log('case\tdeep\tforce\tchapters\tpick\tindex\tlinear\tdefer\tdirect');
for(const name of ['same','split','mixed','boundary'])for(const flags of [[true,false],[true,true],[false,true]])await run(name,...flags);
const req=searchRequirements(concepts);
for(const [title,n] of [['Кролики',12],['Ретикулоциты',1],['Кролики',1]]){
 const text=('Кролики. '.repeat(n)+'Ретикулоциты. ').padEnd(500,' ');
 const q=assessRetrieval(title,text,req,'кролики ретикулоциты');
 console.log(title,n,q.status,q.headingMatches,q.proximity?.level,qualityRank(q),concentrationPageScore(text.toLowerCase(),concepts).cd);
}
for(const b of [false,true])for(const alt of ['Ретикулоциты','Гематология'])for(const proof of [true,false])await shelf(b,alt,proof);
if(chapterTitlePriority){
const pair=searchRequirements(['карцинома','молочная железа'].map((source,i)=>({source,terms:[source],class:i?'anatomy':'nosology',isMain:!i,weight:1,synonyms:[]})));
const grade=chapterTitlePriority(pair);
for(const [heading,status] of [['Карцинома молочная железа','partial'],['Остеосаркома','direct']])console.log(heading,status,grade?.({heading,retrievalQuality:{status}}));
console.log('species+entity, titlePriority, bonus',!!chapterTitlePriority(req),!!chapterTitleBonus(req,'кролики ретикулоциты'));
}
})().catch(e=>{console.error(e);process.exitCode=1});

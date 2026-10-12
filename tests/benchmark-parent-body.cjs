// Controlled page-request comparison, not an Obsidian/mobile latency benchmark.
// Requires the repository history and the stage-7 commit.
const path=require('node:path'),{execFileSync}=require('node:child_process');
const ts=require('typescript'),{load,TFile,planner,DebugLogger}=require('./runtime.cjs');
const root=path.resolve(__dirname,'..'),baseline='03d5e6b64f6b85f157a576824eb46a0ee01ab64a';
const source=execFileSync('git',['show',baseline+':library/LibraryExtendedPass.ts'],{cwd:root,encoding:'utf8'});
const ast=ts.createSourceFile('stage7.ts',source,ts.ScriptTarget.Latest,true);
const cls=ast.statements.find(x=>ts.isClassDeclaration(x)&&x.name?.text==='LibraryExtendedPass');
const method=cls.members.find(m=>m.name?.getText(ast)==='verifyParentBodies');
const bindings={...load('library/SearchExecution'),...load('library/OriginalBodyEvidence'),...load('library/ChapterSearch'),...planner,DebugLogger};
const js=ts.transpileModule('class Probe {'+method.getText(ast)+'}; return Probe;',
 {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const Before=new Function(...Object.keys(bindings),js)(...Object.values(bindings));
const After=load('library/LibraryExtendedPass').LibraryExtendedPass;
const query={source:'острая задержка мочи',terms:['urinary retention','задержка мочи'],isMain:true,class:'nosology',weight:3,synonyms:[]};
async function measure(Engine,count,relevantBook,relevantPage){
 const reads=[];let firstEvidenceRead;
 const files=Array.from({length:count},(_,i)=>new TFile('book'+i+'.pdf.md'));
 const host={plugin:{bodySearchCache:{getDfCorpus:()=>null,peek:path=>{
  const i=files.findIndex(f=>f.path===path);return i===relevantBook
   ?{mtime:1,termPages:new Map([['urinary',[relevantPage]],['retention',[relevantPage]]])}:null;}}},
  extractPdfLink:async name=>({linktext:name+'.pdf',page:1}),resolvePdfFileCached:link=>new TFile(link),
  getChapterRange:async()=>({from:1,to:300,verified:true}),
  pdfHelper:{findTranslationFile:async pdf=>files.find(f=>f.path===pdf.path+'.md'),
   getAvailablePages:async()=>Array.from({length:300},(_,i)=>i+1),
   getTranslationForPages:async(file,pages)=>{
    if(file===files[relevantBook]&&pages.includes(relevantPage)&&firstEvidenceRead===undefined)
     firstEvidenceRead=reads.reduce((n,r)=>n+r.length,0);
    reads.push([...pages]);return new Map(pages.map(p=>[p,file===files[relevantBook]&&p===relevantPage?'urinary retention':'нормальная анатомия']));}}};
 const engine=new Engine(host);engine.host=host;engine.deferredRoundBoundaryYield=async()=>{};
 const input=files.map((_,i)=>({filePath:'book'+i,noteName:'book'+i,heading:'Chapter '+i,score:100-i,sectionText:''}));
 const qs={se:{deferredExtendedPass:true},deferredCtx:null};
 const result=await engine.verifyParentBodies(input,[query],qs);
 return {confirmed:result?.length??0,requestedPages:reads.reduce((n,r)=>n+r.length,0),batches:reads.length,
  pagesRequestedBeforeEvidence:firstEvidenceRead??null,continuation:!!qs.parentBodyContinuation};
}
(async()=>{
 const scenarios=[['indexed-page-90',1,0,90],['indexed-page-250',1,0,250],['one-good-and-20-anatomical',21,0,1],['30th-route',30,29,1]];
 const results=[];for(const [name,count,book,page] of scenarios)
  results.push({name,before:await measure(Before,count,book,page),after:await measure(After,count,book,page)});
 console.log(JSON.stringify({baselineCommit:baseline,metric:'foreground requested text pages; stubbed I/O, no latency claims',results},null,2));
})().catch(error=>{console.error(error);process.exitCode=1;});

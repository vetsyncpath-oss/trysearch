const {test}=require('node:test');
const assert=require('node:assert/strict');
const {planner,load,methodClass,DebugLogger,u,score}=require('./runtime.cjs');
const chapter=load('library/ChapterSearch'),q=load('library/RetrievalQuality');
const ct={source:'КТ',terms:['кт','ct'],abbreviations:['КТ','CT'],synonyms:[],class:'procedure',isMain:true,weight:2};

test('explicit two-character acronyms remain in the plan, provider seed and final requirements',()=>{
 const plan=planner.buildSearchPlan([ct],null);
 assert.equal(plan.R_hard.length,1);assert.deepEqual(new Set(plan.phase1SearchTerms),new Set(['кт','ct']));
 const req=q.searchRequirements([ct],{plan});assert.equal(req.length,1);
 assert.equal(q.assessRetrieval('CT','Diagnostic imaging',req).status,'partial');
 assert.equal(q.assessRetrieval('CT','CT diagnostic imaging',req).status,'direct');
 assert.notEqual(q.assessRetrieval('CAT','Unrelated text',req).status,'direct');
 const ordinary={...ct,source:'aa',terms:['aa'],abbreviations:[]};
 assert.equal(planner.buildSearchPlan([ordinary],null).R.length,0);
});

test('body vocabulary treats a short explicit acronym as an unindexed candidate, then checks exact text',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L0',LINEAR_L1_MAX_FILES_DEFAULT:60});
 const p=new C(),paths=['ct.md','cat.md'];
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,
  fileTermsCache:new Map(paths.map(path=>[path,new Set(['imaging'])])),getBodySearchCache:()=>({getStats:()=>({filesCount:2}),filesWithTerm:()=>[],hasIndexedFile:()=>true}),
  getAllTransPaths:()=>paths,buildFileTermsForCandidates:async()=>{},
  parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'',en:path==='ct.md'?'CT imaging':'CAT imaging'}]])})});
 const found=await p.findRareTerms([ct],{minConcepts:1,hardConceptIdx:[0]});
 assert.deepEqual(found.map(x=>x.transFilePath),['ct.md']);
});

test('terminal markdown search recognizes a short acronym only at token boundaries',async()=>{
 const files=[{path:'ct.md',basename:'ct',stat:{size:10}},{path:'cat.md',basename:'cat',stat:{size:10}}];
 const C=methodClass('library/LibraryObsidianFallback.ts','LibraryObsidianFallback',['obsidianScanMarkdownFiles'],
  {...u,DebugLogger,librarySourceFiles:()=>files});
 const p=new C();p.host={app:{vault:{cachedRead:async f=>f.path==='ct.md'?'# CT\n\nCT imaging':'# CAT\n\nCAT imaging'}}};
 const found=await p.obsidianScanMarkdownFiles([ct],{se:{}});
 assert.deepEqual(found.map(x=>x.file.path),['ct.md']);
});

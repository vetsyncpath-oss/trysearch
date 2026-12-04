const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, planner, load, DebugLogger, u, score } = require('./runtime.cjs');
const chapter = load('library/ChapterSearch');
const concept = { source: 'needle', terms: ['needle'], class: 'nosology', isMain: true, weight: 1, synonyms: [] };

function index() {
 const C = methodClass('library/BodySearch.ts', 'TranslationIndex', ['findRareTerms', 'scoreMatch', 'scoreFilesFromTermsCache', 'hashConcepts'],
  { ...u, ...score, ...chapter, ...planner, DebugLogger, pickLinearSource: () => 'L1', LINEAR_L1_MAX_FILES_DEFAULT: 60 });
 const obj = new C(), paths = ['a.md', 'b.md'], reads = [];
 Object.assign(obj, { plugin: { settings: {} }, queryCache: new Map(), fileTermsGen: 0, MAX_QUERY_CACHE: 50,
  fileTermsCache: new Map(paths.map(path => [path, new Set(['needle'])])), getBodySearchCache: () => null,
  getAllTransPaths: () => paths, buildFileTermsForCandidates: async () => {},
  parseFile: async path => { reads.push(path); return { pdfPath: path + '.pdf', pages: new Map([[1, { ru: 'needle', en: '' }]]) }; } });
 return { obj, reads };
}

test('incomplete linear waves reuse completed files and still search newly admitted files', async () => {
 const { obj, reads } = index(), memo = new Map(), reports = [];
 const opts = { minConcepts: 1, forceLinear: true, linearScanMemo: memo, onIncomplete: r => reports.push(r) };
 const first = await obj.findRareTerms([concept], { ...opts, maxFilesToScan: 1 });
 first[0].score = 999; first[0].perConcept[0] = false;
 const second = await obj.findRareTerms([concept], { ...opts, maxFilesToScan: 2 });
 assert.deepEqual(reads, ['a.md', 'b.md']);
 assert.deepEqual(second.map(m => m.transFilePath), ['a.md', 'b.md']);
 assert.notEqual(second[0].score, 999); assert.deepEqual(second[0].perConcept, [true]);
 assert.ok(reports.some(r => r.remaining === 1));
});

test('memo does not reuse evidence across source generation or changed matching policy', async () => {
 const { obj, reads } = index(), memo = new Map();
 const opts = { minConcepts: 1, forceLinear: true, linearScanMemo: memo, maxFilesToScan: 1 };
 await obj.findRareTerms([concept], opts);
 await obj.findRareTerms([concept], { ...opts, referencesPolicy: 'badge' });
 obj.fileTermsGen++;
 await obj.findRareTerms([concept], opts);
 assert.deepEqual(reads, ['a.md', 'a.md', 'a.md']);
});

test('a full background wave reuses files checked by the bounded foreground pass', async () => {
 const { obj, reads } = index(), memo = new Map();
 const opts = { minConcepts: 1, forceLinear: true, linearScanMemo: memo };
 await obj.findRareTerms([concept], { ...opts, maxFilesToScan: 1 });
 const result = await obj.findRareTerms([concept], { ...opts, fullScan: true, scopeFiles: ['a.md', 'b.md'] });
 assert.deepEqual(reads, ['a.md', 'b.md']);
 assert.deepEqual(result.map(m => m.transFilePath), ['a.md', 'b.md']);
});

test('chapter scans reuse driver pages but re-resolve outlines and invalidate on file changes',async()=>{
 let driverChecks=0;
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapter,...planner,DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:60,
   checkConceptsCoverage:(text,cs)=>{if(cs.length===1 && cs[0].source==='rare' && text.endsWith('\n\n'))driverChecks++;return u.checkConceptsCoverage(text,cs);}});
 const p=new C(),pages=new Map([[1,{ru:'rare',en:''}],[2,{ru:'platelets',en:''}]]);
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:1,MAX_QUERY_CACHE:50,
  fileTermsCache:new Map([['book',new Set(['rare','platelets'])]]),getBodySearchCache:()=>null,
  getAllTransPaths:()=>['book'],buildFileTermsForCandidates:async()=>{},parseFile:async()=>({pdfPath:'book.pdf',pages})});
 const rare={source:'rare',terms:['rare'],class:'species',isMain:false},lab={source:'platelets',terms:['platelets'],class:'laboratory',isMain:true};
 const memo=new Map(),opts={minConcepts:2,forceLinear:true,driverPagesMemo:memo,matchScope:'chapter',hardConceptIdx:[0,1],driverConceptIdx:0};
 assert.equal((await p.findRareTerms([rare,lab],{...opts,resolveChapter:async()=>({from:1,to:2,verified:true})})).length,1);
 const firstChecks=driverChecks;assert.equal(firstChecks,2);
 assert.equal((await p.findRareTerms([rare,lab],{...opts,resolveChapter:async()=>({from:1,to:1,verified:true})})).length,0);
 assert.equal(driverChecks,firstChecks);
 p.fileTermsGen++;pages.set(1,{ru:'unrelated',en:''});
 assert.equal((await p.findRareTerms([rare,lab],{...opts,resolveChapter:async()=>({from:1,to:2,verified:true})})).length,0);
 assert.equal(driverChecks,firstChecks+2);
});

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,score,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const chapter=load('library/ChapterSearch'),cd=load('library/LibraryBodySearchScoring');
const concept=(source)=>({source,terms:[source],isMain:true,class:'nosology',weight:1});
const makeIndex=()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['parseFile','parseFileInner','invalidateFile','invalidateFileTermsCache','hashConcepts'],{...u,DebugLogger,TFile});
 const p=new C(),file=new TFile('book.translations.md'),reads=[];
 Object.assign(p,{app:{vault:{getAbstractFileByPath:()=>file,cachedRead:()=>new Promise(resolve=>reads.push(resolve))}},
  fileTermsGen:0,fileTermsCache:new Map(),fileHashes:new Map(),parsedPagesCache:new Map(),cacheOrder:[],MAX_PARSED_CACHE:10,
  inflightParses:new Map(),queryCache:new Map(),parsePages:content=>new Map([[1,{ru:content,en:''}]]),extractPdfPath:()=> 'book.pdf'});
 return {p,reads};
};
test('invalidated old read cannot overwrite or delete its replacement',async()=>{
 const {p,reads}=makeIndex();
 const a=p.parseFile('book.translations.md');await Promise.resolve();assert.equal(reads.length,1);
 p.invalidateFile('book.translations.md');
 const b=p.parseFile('book.translations.md');await Promise.resolve();assert.equal(reads.length,2);
 reads[0]('старый текст');await Promise.resolve();
 assert.ok(p.inflightParses.has('book.translations.md'));
 reads[1]('новый текст');assert.equal((await a).pages.get(1).ru,'новый текст');
 assert.equal((await b).pages.get(1).ru,'новый текст');
 assert.equal((await p.parseFile('book.translations.md')).pages.get(1).ru,'новый текст');
 assert.equal(reads.length,2);assert.equal(p.cacheOrder.length,1);
});
test('query hash ignores request lifecycle but distinguishes semantic options',()=>{
 const {p}=makeIndex(),cs=[concept('кролики')];
 assert.equal(p.hashConcepts(cs,{execution:{requestId:1}}),p.hashConcepts(cs,{execution:{requestId:2}}));
 assert.notEqual(p.hashConcepts(cs,{maxResults:1}),p.hashConcepts(cs,{maxResults:2}));
 assert.notEqual(p.hashConcepts(cs,{referencesPolicy:'badge'}),p.hashConcepts(cs,{referencesPolicy:'exclude'}));
});
test('creating a translation invalidates existing query results',()=>{
 const {p}=makeIndex();p.queryCache.set('query',[{}]);p.invalidateFileTermsCache();assert.equal(p.queryCache.size,0);
});
const two=[concept('эритропоэтин'),concept('анемия')];
const long='Эритропоэтин регулирует образование эритроцитов.\n'+'Фоновый материал. '.repeat(120)+'\nАнемии встречаются у пациентов.';
test('original chapter verification retains separately re-checkable distant and inflected evidence',()=>{
 const v=load('library/OriginalBodyEvidence').verifyOriginalBody(new Map([[1,long]]),[1],two,[0,1],1,1,true);
 assert.equal(v.status,'confirmed');assert.equal(v.pages.length,1);
 assert.deepEqual(u.checkConceptsCoverage(v.pages[0].snippet,two).perConcept,[true,true]);
 assert.ok(v.pages[0].snippet.length<long.length);
});
function linear(pages){
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],{...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C();Object.assign(p,{queryCache:new Map(),fileTermsGen:1,MAX_QUERY_CACHE:32,fileTermsCache:new Map([['book',new Set(['эритропоэтин','анемия','гиперкалиемия'])]]),getBodySearchCache:()=>null,buildFileTermsForCandidates:async()=>{},parseFile:async()=>({pdfPath:'book.pdf',pages})});return p;
}
function cache(pages){
 const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['searchBatch'],{...u,...score,...chapter,DebugLogger,referencesPagesOf:()=>new Set(),concentrationPageScore:cd.concentrationPageScore,REFERENCE_FP_CAP:20});
 const terms=new Map([['эритропоэтин',[1]],['анемия',[1]],['гиперкалиемия',[1]]]);
 const p=new C();Object.assign(p,{cache:{},cacheGen:0,refExcludedTotal:0,refFalsePositives:[],getDfCorpus:()=>null,get:async()=>({pdfPath:'book.pdf',pagesCount:1,termPages:terms}),getPagesMapCached:async()=>pages});return p;
}
for(const engine of ['linear','cache']){
 test(`${engine}: short translated-only page retains its matching text`,async()=>{
  const pages=new Map([[1,{ru:'Гиперкалиемия',en:'Unrelated text'}]]),p=engine==='linear'?linear(pages):cache(pages),cs=[concept('гиперкалиемия')];
  const result=engine==='linear'?await p.findRareTerms(cs,{minConcepts:1}):(await p.searchBatch(['book'],cs,{minConcepts:1})).matches;
  assert.equal(result.length,1);assert.match(result[0].snippet,/гиперкалиемия/i);
 });
 test(`${engine}: chapter search retains distant matching windows on one page`,async()=>{
  const pages=new Map([[1,{ru:long,en:''}]]),p=engine==='linear'?linear(pages):cache(pages);
  const opts={matchScope:'chapter',hardConceptIdx:[0,1],driverConceptIdx:0,minConcepts:2,resolveChapter:async()=>({from:1,to:1,verified:true})};
  const result=engine==='linear'?await p.findRareTerms(two,opts):(await p.searchBatch(['book'],two,opts)).matches;
  assert.equal(result.length,1);assert.deepEqual(u.checkConceptsCoverage(result[0].chapterEvidence.pages[0].snippet,two).perConcept,[true,true]);
 });
}

test('persistent cache reports invalidated and unindexed paths as unknown',()=>{
 const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['hasIndexedFile'],{TFile});const p=new C(),file=new TFile('a.translations.md');
 p.cache={files:new Map([[file.path,{mtime:file.stat.mtime}]])};p.app={vault:{getAbstractFileByPath:path=>path===file.path?file:null}};
 assert.equal(p.hasIndexedFile(file.path),true);assert.equal(p.hasIndexedFile('b.translations.md'),false);
 file.stat.mtime++;assert.equal(p.hasIndexedFile(file.path),false);
 p.cache.files.delete(file.path);assert.equal(p.hasIndexedFile(file.path),false);
});
test('lazy vocabulary build does not restore stale data after invalidation',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['buildFileTermsForCandidates'],{...u,...load('library/LibrarySearchScope'),DebugLogger,TFile,LINEAR_L1_MAX_FILES_DEFAULT:48,internToken:(_map,t)=>t,yieldToEventLoop:async()=>{}});
 const p=new C(),file=new TFile('book.translations.md');let finish;
 Object.assign(p,{app:{vault:{getAbstractFileByPath:()=>file,cachedRead:()=>new Promise(resolve=>{finish=resolve;})}},
  fileTermsGen:1,fileTermsCache:new Map(),fileHashes:new Map(),tokenVocabulary:new Map(),
  getAllTransPaths:()=>[file.path],parsePages:text=>new Map([[1,{ru:text,en:''}]])});
 const pending=p.buildFileTermsForCandidates([concept('уретра')],1);
 p.fileTermsGen++;finish('устаревшая уретра');await pending;
 assert.equal(p.fileTermsCache.size,0);assert.equal(p.fileHashes.size,0);
});
test('concurrent unavailable reads do not trigger an implicit retry',async()=>{
 const {p}=makeIndex();let calls=0,fail;
 p.app.vault.cachedRead=()=>{calls++;return new Promise((_,reject)=>{fail=reject;});};
 const a=p.parseFile('book.translations.md');await Promise.resolve();
 const b=p.parseFile('book.translations.md');fail(Error('read unavailable'));
 assert.deepEqual(await Promise.all([a,b]),[null,null]);assert.equal(calls,1);
});
test('L0 searches unindexed files even when the term has an indexed posting elsewhere',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],{...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L0',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C(), indexed='indexed.translations.md',unknown='new.translations.md',calls=[];
 const persistent={getStats:()=>({filesCount:1}),hasIndexedFile:p=>p===indexed,filesWithTerm:()=>[indexed]};
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,fileTermsCache:new Map(),
  getBodySearchCache:()=>persistent,getAllTransPaths:()=>[indexed,unknown],
  buildFileTermsForCandidates:async(_c,cap,scope)=>{calls.push({cap,scope});p.fileTermsCache.set(unknown,new Set(['гиперкалиемия']));},
  parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'Гиперкалиемия',en:''}]])})});
 const found=await p.findRareTerms([concept('гиперкалиемия')],{minConcepts:1});
 assert.deepEqual(new Set(found.map(x=>x.transFilePath)),new Set([indexed,unknown]));
 assert.equal(calls.length,1);assert.deepEqual(calls[0].scope,[unknown]);assert.equal(calls[0].cap,48);
});
test('L0 records incomplete unindexed work and never caches a limited scan',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],{...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L0',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C(), indexed='indexed.translations.md',unknown=Array.from({length:49},(_,i)=>`new${i}.translations.md`),reports=[];
 const persistent={getStats:()=>({filesCount:1}),hasIndexedFile:p=>p===indexed,filesWithTerm:()=>[indexed]};
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,fileTermsCache:new Map(),
  getBodySearchCache:()=>persistent,getAllTransPaths:()=>[indexed,...unknown],
  buildFileTermsForCandidates:async(_c,cap,scope)=>{for(const path of scope.slice(0,cap))p.fileTermsCache.set(path,new Set(['гиперкалиемия']));},
  parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'Гиперкалиемия',en:''}]])})});
 await p.findRareTerms([concept('гиперкалиемия')],{minConcepts:1,onIncomplete:d=>reports.push(d)});
 assert.deepEqual(reports,[{reason:'unindexed-files',total:49,remaining:1}]);assert.equal(p.queryCache.size,0);
});
test('L1 reports unchecked scoped files and does not cache the incomplete result',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],{...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C(),a='a.translations.md',b='b.translations.md',outside='outside.translations.md',reports=[];
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,fileTermsCache:new Map(),
  getBodySearchCache:()=>null,getAllTransPaths:()=>[a,b,outside],
  buildFileTermsForCandidates:async(_c,_cap,scope)=>{assert.deepEqual(scope,[a,b]);p.fileTermsCache.set(a,new Set(['гиперкалиемия']));},
  parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'Гиперкалиемия',en:''}]])})});
 const results=await p.findRareTerms([concept('гиперкалиемия')],{minConcepts:1,maxFilesToScan:1,scopeFiles:[a,b],onIncomplete:d=>reports.push(d)});
 assert.equal(results.length,1);assert.equal(results[0].transFilePath,a);
 assert.deepEqual(reports,[{reason:'linear-files',total:2,remaining:1}]);assert.equal(p.queryCache.size,0);
});

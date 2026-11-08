const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,planner,load,DebugLogger,u,score}=require('./runtime.cjs');
const chapter=load('library/ChapterSearch');
const concept={source:'needle',terms:['needle'],class:'nosology',isMain:true,weight:1,synonyms:[]};

test('forced deep body search uses the warm index and does not scan the corpus after a cache hit',async()=>{
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['acquireBodyMatches'],
  {...u,...planner,DebugLogger,isMainConcept:c=>c.isMain===true,LINEAR_L1_MAX_FILES_DEFAULT:60});
 const hit={transFilePath:'book.translations.md',pdfPath:'book.pdf',page:1,score:1,snippet:'needle',perConcept:[true]};
 const p=new C();let indexed=0,linear=0;
 p.host={DEFAULT_MAX_HITS:5,plugin:{settings:{bodySearchCacheEnabled:true},bodySearchCache:{getDfCorpus:()=>null,
  searchBatch:async()=>{indexed++;return {matches:[hit],conceptHitMask:[true]};}}},
  translationIndex:{getAllTransPathsSync:()=>['book.translations.md'],findRareTerms:async()=>{linear++;return [];}}};
 const result=await p.acquireBodyMatches([concept],{forceBodySearch:true},{se:{bodyLinearFallbackEnabled:true}});
 assert.equal(indexed,1);assert.equal(linear,0);assert.deepEqual(result,[hit]);
});

test('a cache hit in one book does not hide a linear match in another book',async()=>{
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['acquireBodyMatches'],
  {...u,...planner,DebugLogger,isMainConcept:c=>c.isMain===true,LINEAR_L1_MAX_FILES_DEFAULT:60});
 const first={transFilePath:'first.md',pdfPath:'first.pdf',page:1,score:1,snippet:'needle',perConcept:[true]};
 const second={transFilePath:'second.md',pdfPath:'second.pdf',page:2,score:10,snippet:'needle',perConcept:[true],isLinear:true};
 let calls=0;const p=new C();
 p.host={DEFAULT_MAX_HITS:5,plugin:{settings:{bodySearchCacheEnabled:true},bodySearchCache:{getDfCorpus:()=>null,
  searchBatch:async()=>({matches:[first],conceptHitMask:[true]})}},
  translationIndex:{getAllTransPathsSync:()=>['first.md','second.md'],findRareTerms:async(cs,opts)=>{
   calls++;assert.deepEqual(cs,[concept]);assert.equal(opts.forceLinear,true);return [second];}}};
 const found=await p.acquireBodyMatches([concept],{},{se:{bodyLinearFallbackEnabled:true}});
 assert.equal(calls,1);assert.deepEqual(new Set(found.map(m=>m.transFilePath)),new Set(['first.md','second.md']));
});

test('a missing concept mask also uses vocabulary rather than incomplete postings',async()=>{
 const extra={source:'kidney',terms:['kidney'],class:'anatomy',isMain:false,weight:1,synonyms:[]};
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['acquireBodyMatches'],
  {...u,...planner,DebugLogger,isMainConcept:c=>c.isMain===true,LINEAR_L1_MAX_FILES_DEFAULT:60});
 const first={transFilePath:'first.md',pdfPath:'first.pdf',page:1,score:1,snippet:'needle',perConcept:[true,false]};
 const second={transFilePath:'second.md',pdfPath:'second.pdf',page:2,score:2,snippet:'needle kidney',perConcept:[true,true]};
 const p=new C();let calls=0;
 p.host={DEFAULT_MAX_HITS:5,plugin:{settings:{},bodySearchCache:{getDfCorpus:()=>null,
  searchBatch:async()=>({matches:[first],conceptHitMask:[true,false]})}},
  translationIndex:{getAllTransPathsSync:()=>['first.md','second.md'],findRareTerms:async(cs,opts)=>{
   calls++;assert.deepEqual(cs,[extra]);assert.equal(opts.forceLinear,true);return [second];}}};
 const found=await p.acquireBodyMatches([concept,extra],{},{se:{bodyLinearFallbackEnabled:true}});
 assert.equal(calls,1);assert.ok(found.some(m=>m.transFilePath==='second.md'));
});

test('bounded linear scan searches current vocabulary even when L0 has postings in only one indexed file',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L0',LINEAR_L1_MAX_FILES_DEFAULT:60});
 const p=new C(),paths=['first.translations.md','second.translations.md'];
 const persistent={getStats:()=>({filesCount:2}),hasIndexedFile:()=>true,filesWithTerm:()=>[paths[0]]};
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,
  fileTermsCache:new Map(paths.map(path=>[path,new Set(['needle'])])),getBodySearchCache:()=>persistent,getAllTransPaths:()=>paths,
  buildFileTermsForCandidates:async()=>{},parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'needle',en:''}]])})});
 const found=await p.findRareTerms([concept],{minConcepts:1,forceLinear:true,maxFilesToScan:60});
 assert.deepEqual(new Set(found.map(x=>x.transFilePath)),new Set(paths));
});

test('a linear file cap is reported even if every file already has vocabulary',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:60});
 const p=new C(),paths=['a.md','b.md'],reports=[];
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,
  fileTermsCache:new Map(paths.map(path=>[path,new Set(['needle'])])),getBodySearchCache:()=>null,getAllTransPaths:()=>paths,
  buildFileTermsForCandidates:async()=>{},parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'needle',en:''}]])})});
 await p.findRareTerms([concept],{minConcepts:1,maxFilesToScan:1,onIncomplete:r=>reports.push(r)});
 assert.ok(reports.some(r=>r.remaining===1));assert.equal(p.queryCache.size,0);
});

test('forced body search bounds a warm common-term corpus and reports unchecked files',async()=>{
 const Index=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L1'});
 const paths=Array.from({length:90},(_,i)=>`book-${i}.md`),index=new Index(),seen=[];
 Object.assign(index,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:1,MAX_QUERY_CACHE:32,
  fileTermsCache:new Map(paths.map(p=>[p,new Set(['needle'])])),getBodySearchCache:()=>null,
  getAllTransPaths:()=>paths,buildFileTermsForCandidates:async()=>{},
  parseFile:async path=>{seen.push(path);return {pdfPath:path+'.pdf',pages:new Map([[1,{ru:'needle',en:''}]])};}});
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['acquireBodyMatches'],
  {...u,...planner,DebugLogger,isMainConcept:c=>c.isMain===true});
 const contour=new C(),qs={se:{bodyLinearFallbackEnabled:true}};
 contour.host={DEFAULT_MAX_HITS:100,plugin:{settings:{bodySearchCacheEnabled:false}},translationIndex:index};
 const hits=await contour.acquireBodyMatches([concept],{forceBodySearch:true},qs);
 assert.equal(seen.length,60);assert.equal(hits.length,60);
 assert.deepEqual(qs.searchIncomplete,{reason:'linear-files',total:90,remaining:30});
});

test('an unindexed multiword breed anchors the linear chapter, while the indexed lane retains its known driver',async()=>{
 const common={source:'тромбоциты',terms:['тромбоциты'],class:'laboratory',isMain:true,weight:3};
 const breed={source:'кавалер кинг чарльз спаниель',terms:['кавалер кинг чарльз спаниель'],class:'species',isMain:false,weight:1};
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['acquireBodyMatches'],
  {...u,...planner,DebugLogger,isMainConcept:c=>c.isMain===true});
 const p=new C();let indexDriver,linearDriver;
 p.emergencyIdfRerank=async()=>{};
 p.host={DEFAULT_MAX_HITS:5,plugin:{settings:{},bodySearchCache:{getDfCorpus:()=>({df:new Map([['тромбоциты',500]]),corpusPages:1000}),
  searchBatch:async(_paths,_concepts,opts)=>{indexDriver=opts.driverConceptIdx;return {matches:[],conceptHitMask:[false,false]};}}},
  chapterMap:{resolveConcentrationChapterForPdfPage:async()=>null},
  translationIndex:{getAllTransPathsSync:()=>['book'],findRareTerms:async(_c,opts)=>{linearDriver=opts.driverConceptIdx;return [];}}};
 await p.acquireBodyMatches([common,breed],{}, {se:{bodyLinearFallbackEnabled:true}});
 assert.equal(indexDriver,0);assert.equal(linearDriver,1);
 const pages=await chapter.chapterCandidatePages('book',[2],Array.from({length:100},(_,i)=>i+1),
  async(_pdf,page)=>page<=3?{from:1,to:3}:{from:4,to:100});
 assert.deepEqual([...pages],[1,2,3]);
});

const {test}=require('node:test'),assert=require('node:assert/strict');
const {load,methodClass,DebugLogger,TFile,u}=require('./runtime.cjs');
const model=load('library/ChapterQuerySearch'),roles=load('library/ChapterRoleMapper'),builder=load('concepts/ConceptBuilder'),dict=load('library/LibraryAliasDictionary');
const build=q=>builder.buildConcepts(q,dict.createEmptyAliasState(),undefined,undefined,{useVaultContext:false,useIntentResolver:false});
const query='кошка, исхудание, полиурия, диагностика';
const texts=new Map([[1,'Кошка. Исхудание.'],[2,'Полиурия.'],[3,'Диагностика.']]);
test('adjacent pages cover the query only with confirmed shared chapter membership',async()=>{
 const c=await build(query);
 const result=model.selectChapterPages(texts,[1,2,3],c,'Клинический раздел',{from:1,to:3});
 assert.equal(result.found,true);assert.equal(result.coverage.status,'complete');assert.deepEqual(result.allMatchingPages,[1,2,3]);
 for(const scope of [undefined,{from:1,to:2}]){
  const partial=model.selectChapterPages(texts,[1,2,3],c,'Клинический раздел',scope);
  assert.equal(partial.coverage.status,'partial');assert.notDeepEqual(partial.allMatchingPages,[1,2,3]);
 }
});
test('page gaps, uncertain layout and a fourth page cannot complete a three-page window',async()=>{
 const c=await build(query),notice=load('pdf/PdfDocumentModel').UNCERTAIN_SECTION_NOTICE;
 for(const entries of [ [[1,'Кошка. Исхудание.'],[3,'Полиурия. Диагностика.']],[[1,'Кошка. Исхудание.'],[2,notice+' Полиурия. Диагностика.']],[[1,'Кошка.'],[2,'Исхудание.'],[3,'Полиурия.'],[4,'Диагностика.']] ]){
  const p=new Map(entries);assert.notEqual(model.selectChapterPages(p,[...p.keys()],c,'Раздел',{from:1,to:4}).coverage.status,'complete');
 }
});
test('scope is obtained from chapter resolution, not inferred from cursor pages',async()=>{
 const cursor={outlinePath:'o',heading:'h',chapterFrom:1,pdfLinktext:'p'};
 assert.equal(await model.verifiedChapterScope({},cursor),undefined);
 assert.equal(await model.verifiedChapterScope({getChapterRange:async()=>({from:1,to:5,verified:false,evidenceTo:4})},cursor),undefined);
 assert.deepEqual(await model.verifiedChapterScope({getChapterRange:async()=>({from:1,to:5,verified:true,evidenceTo:4})},cursor),{from:1,to:4});
});
test('unknown adjective phrases preserve meaning and inflection',async()=>{
 for(const [q,wrong,right] of [['атопический дерматит','Бактериальный дерматит','Атопического дерматита диагностика'],['хроническая почечная недостаточность','Острая сердечная недостаточность','Хроническая почечная недостаточность']]){
  const c=await build(q);assert.ok(c.some(x=>x.terms.includes(q)));
  const found=model.selectChapterPages(new Map([[1,wrong],[2,right]]),[1,2],c,'Раздел');assert.equal(found.page,2);
  assert.equal(model.selectChapterPages(new Map([[1,wrong]]),[1],c,'Раздел').found,false);
 }
});
test('species in filenames or another patient is not evidence for the requested species',async()=>{
 const c=await build(query);
 assert.equal(roles.mapChapterRoles(c,'Раздел [[кошка.pdf#page=1]]')[0].anchor,false);
 const result=model.selectChapterPages(new Map([[1,'Кошка здорова. У собаки исхудание и полиурия. Диагностика у собак.']]),[1],c,'Раздел');
 assert.equal(result.found,false);assert.equal(result.coverage.status,'partial');
});
test('missing diagnosis is exposed and aliases do not outvote distinct concepts',async()=>{
 const c=await build(query);c[0].terms.push('cat','feline');c[3].terms.push('diagnosis','diagnostic','диагноз');
 const p=new Map([[1,'Кошка cat feline diagnosis diagnostic диагноз'],[2,'Кошка исхудание полиурия диагностика']]);
 assert.equal(model.selectChapterPages(p,[1,2],c,'Раздел').page,2);
 const partial=model.selectChapterPages(new Map([[1,'Кошка исхудание полиурия']]),[1],c,'Раздел');
 assert.equal(partial.coverage.status,'partial');assert.deepEqual(partial.coverage.missing,['диагностика']);
});
test('both cursor search routes return the adjacent evidence and ignore the main/additional split',async()=>{
 const scoring=load('library/BodySearchScoring');
 const C=methodClass('library/LibraryInChapterSearch.ts','LibraryInChapterSearch',['searchWithinChapterInner','gatherWithinCursorMultiPage','chapterCacheKey','populateChapterCache'],{...u,DebugLogger,TFile,buildConcepts:build,...roles,scorePageBm25:scoring.scorePage,FLAT_DEGRADE:scoring.FLAT_DEGRADE});
 const h=new C();h.host={chapterCacheGeneration:0,_cachedChapterText:new Map(),CHAPTER_CACHE_MAX:10,DEEP_PAGE_DEFAULT_MAX_CHARS:9000,
 ensurePdfHelper:()=>true,resolvePdfFileCached:()=>new TFile('b'),headingForExtraction:h=>h,expandBilingualTokens:t=>t,plugin:{settings:{}},
 getChapterRange:async()=>({from:1,to:4,evidenceTo:3,verified:true}),
 pdfHelper:{findTranslationFile:async()=>new TFile('t'),getAvailablePages:async()=>[1,2,3],getTranslationForPages:async(_,p)=>new Map(p.map(n=>[n,texts.get(n)]))}};
 const cursor={heading:'Раздел',availablePages:[1,2,3],currentPage:1,chapterFrom:1,chapterTo:3,pdfLinktext:'b',pdfPath:'b',outlinePath:'o'};
 const result=await h.searchWithinChapterInner(cursor,query,{se:{perConceptEvidence:true}});assert.equal(result.coverage.status,'complete');assert.deepEqual(result.allMatchingPages,[1,2,3]);
 const bundle=await h.gatherWithinCursorMultiPage(cursor,query);assert.equal(bundle.queryCoverage.status,'complete');assert.match(bundle.hits[0].text,/Полиурия/);
});
test('explicit other-species pages cannot bridge an otherwise adjacent chapter window',async()=>{
 const c=await build(query),p=new Map([[1,'Кошка. Исхудание.'],[2,'У собаки лихорадка.'],[3,'Полиурия. Диагностика.']]);
 assert.equal(model.selectChapterPages(p,[1,2,3],c,'Раздел',{from:1,to:3}).found,false);
});
test('deep page selection uses concept groups and includes the primary symptom',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['findBestPagesForTerms'],{...u,DebugLogger});
 const h=new C();h.host={pdfHelper:{getTranslationForPages:async()=>texts}};
 const c=await build(query);const pages=await h.findBestPagesForTerms(new TFile('t'),[1,2,3],c.flatMap(x=>x.terms),new TFile('b'),'Раздел',undefined,c,{from:1,to:3});
 assert.deepEqual(pages,[1,2,3]);
});

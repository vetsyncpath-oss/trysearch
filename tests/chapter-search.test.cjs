const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,score,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const chapter=load('library/ChapterSearch'),cd=load('library/LibraryBodySearchScoring');
const concept=(source,isMain=true)=>({source,terms:[source],isMain,class:isMain?'laboratory':'species',weight:1});
const concepts=[concept('ретикулоциты'),concept('кролики',false)];
const page=(n,text)=>[n,{ru:text,en:''}];
const evidenceOpts={matchScope:'chapter',hardConceptIdx:[0,1],driverConceptIdx:1,minConcepts:2,maxResults:40};
const resolve=async(_,p)=>p<=3?{from:1,to:3}:{from:4,to:6};
function cacheProbe(pages,postings,flags){
 const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['searchBatch'],{...u,...score,...chapter,DebugLogger,referencesPagesOf:e=>new Set(e.pageFlags?.references??[]),concentrationPageScore:cd.concentrationPageScore,REFERENCE_FP_CAP:20});
 const p=new C();Object.assign(p,{cache:{},cacheGen:0,refExcludedTotal:0,refFalsePositives:[],getDfCorpus:()=>null,get:async()=>({pdfPath:'book.pdf',pagesCount:pages.size,termPages:postings,pageFlags:flags}),getPagesMapCached:async()=>pages});return p;
}
function linearProbe(pages){
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],{...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C();Object.assign(p,{queryCache:new Map(),fileTermsGen:1,MAX_QUERY_CACHE:32,fileTermsCache:new Map([['book',new Set(['ретикулоциты','кролики'])]]),getBodySearchCache:()=>null,buildFileTermsForCandidates:async()=>{},parseFile:async()=>({pdfPath:'book.pdf',pages})});return p;
}
test('phrase verification preserves adjacency, inflections and sentence boundaries',()=>{
 const query='острая задержка мочи';
 for(const [text,expected] of [['острая задержка мочи',true],['при острой задержке мочи',true],['острая\nзадержка мочи',true],['острая боль и задержка мочи',false],['мочи задержка острая',false],['острая. Задержка мочи',false],['острая\n\nзадержка мочи',false]]){
  assert.equal(u.wbContainsStemPhrase(text,query),expected,text);
  assert.equal(u.wbCountStem(text,query)>0,expected,text);
 }
});
test('postings co-occurrence cannot verify phrases or embedded abbreviations',()=>{
 const cs=[concept('острая задержка мочи'),{...concept('AUR'),terms:['aur'],abbreviations:['aur']}];
 const postings=new Map([['острая',[1,2]],['задержка',[1,2]],['мочи',[1,2]],['aur',[1,2]]]);
 const result=chapter.verifyConceptPageEvidence(postings,cs,new Map([page(1,'острая боль; задержка мочи при инфекции aureus'),page(2,'острая задержка мочи (AUR)')]),1,2);
 assert.equal(result.verified,true);assert.deepEqual(result.perConceptPages,[[2],[2]]);
});
test('language fragments and out-of-range neighbours cannot prove a phrase',()=>{
 const cs=[concept('acute urinary retention')],postings=new Map([['acute',[1,2]],['urinary',[1,2]],['retention',[1,2]]]);
 const result=chapter.verifyConceptPageEvidence(postings,cs,new Map([[1,{ru:'acute urinary',en:'retention'}],page(2,'acute urinary retention')]),1,1);
 assert.deepEqual(result,{verified:true,perConceptPages:[[]]});
 assert.equal(chapter.verifyConceptPageEvidence(postings,cs,new Map(),1,2).verified,false);
});
test('chapter AND keeps page evidence separate and selects the rare anchor',async()=>{
 const input=[{pdfPath:'book.pdf',transFilePath:'book',page:1,perConcept:[true,false],snippet:'ретикулоциты',score:90},{pdfPath:'book.pdf',transFilePath:'book',page:2,perConcept:[false,true],snippet:'кролики',score:10}];
 const found=await chapter.collectChapterMatches(input,[0,1],1,resolve);
 assert.equal(found.length,1);assert.equal(found[0].page,2);assert.deepEqual(found[0].perConcept,[false,true]);
 assert.deepEqual(found[0].chapterEvidence.perConcept,[true,true]);assert.deepEqual(found[0].chapterEvidence.pages.map(p=>p.page),[1,2]);assert.deepEqual(input[1].perConcept,[false,true]);
});
test('chapter AND never combines different chapters, files or unknown boundaries',async()=>{
 const a={pdfPath:'book.pdf',transFilePath:'book',page:1,perConcept:[true,false],snippet:'a',score:1},b={...a,page:4,perConcept:[false,true]};
 assert.deepEqual(await chapter.collectChapterMatches([a,b],[0,1],1,resolve),[]);
 assert.deepEqual(await chapter.collectChapterMatches([a,{...b,page:2,transFilePath:'other'}],[0,1],1,resolve),[]);
 for(const resolver of [async()=>null,async()=>{throw Error('missing outline');},async()=>({from:1,to:99,verified:false}),async()=>({from:9,to:2})]) assert.deepEqual(await chapter.collectChapterMatches([a,{...b,page:2}],[0,1],1,resolver),[]);
});
test('rare-first candidate expansion excludes common-term pages in other chapters',async()=>{
 let calls=0;const result=await chapter.chapterCandidatePages('book.pdf',[2,3],[1,2,3,4,5,6],async(...args)=>{calls++;return resolve(...args);});
 assert.deepEqual([...result],[1,2,3]);assert.equal(calls,1);
});
for(const engine of ['cache','linear']){
 test(`${engine}: chapter AND recovers split-page query, page AND remains strict`,async()=>{
  const pages=new Map([page(1,'Ретикулоциты в крови'),page(2,'Кролики и их особенности'),page(5,'Ретикулоциты другого вида')]);
  const p=engine==='cache'?cacheProbe(pages,new Map([['ретикулоцит',[1,5]],['кролик',[2]]])):linearProbe(pages);
  const run=async opts=>engine==='cache'?(await p.searchBatch(['book'],concepts,opts)).matches:p.findRareTerms(concepts,opts);
  assert.deepEqual(await run({...evidenceOpts,matchScope:'page'}),[]);
  const result=await run({...evidenceOpts,resolveChapter:resolve});
  assert.equal(result.length,1);assert.equal(result[0].page,2);assert.deepEqual(result[0].chapterEvidence.pages.map(p=>p.page),[1,2]);
  assert.match(result[0].snippet,/кролики/i);
  assert.deepEqual(await run({...evidenceOpts,resolveChapter:async(_,p)=>({from:p,to:p})}),[],'changed outlines must not reuse chapter results');
 });
 test(`${engine}: partial pages are aggregated before result caps`,async()=>{
  const pages=new Map(Array.from({length:40},(_,i)=>page(i+1,'Ретикулоциты в крови')));pages.set(41,{ru:'Кролики',en:''});
  const p=engine==='cache'?cacheProbe(pages,new Map([['ретикулоцит',Array.from({length:40},(_,i)=>i+1)],['кролик',[41]]])):linearProbe(pages);
  const opts={...evidenceOpts,maxResults:1,concentrationMode:true,resolveChapter:async()=>({from:1,to:41})};
  const result=engine==='cache'?(await p.searchBatch(['book'],concepts,opts)).matches:await p.findRareTerms(concepts,opts);
  assert.equal(result.length,1);assert.equal(result[0].page,41);assert.equal(result[0].chapterEvidence.pages.length,2);
 });
}
test('references excluded from cache results cannot contribute chapter evidence',async()=>{
 const p=cacheProbe(new Map([page(1,'Кролики'),page(2,'Ретикулоциты')]),new Map([['кролик',[1]],['ретикулоцит',[2]]]),{references:[2]});
 const result=await p.searchBatch(['book'],concepts,{...evidenceOpts,resolveChapter:resolve});assert.deepEqual(result.matches,[]);
 const badge=await p.searchBatch(['book'],concepts,{...evidenceOpts,resolveChapter:resolve,referencesPolicy:'badge'});assert.equal(badge.matches.length,1);
});
test('collector does not upgrade a candidate based only on phrase postings or a neighbouring chapter',async()=>{
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['bodyCheckPassV2'],{...u,...chapter,...load('library/LibraryScoring'),DebugLogger,isMainConcept:c=>c.isMain===true,yieldToEventLoop:async()=>{}});
 for(const [range,text,expected] of [[{from:1,to:1},'острая боль и задержка мочи',false],[{from:1,to:1},'острая задержка мочи',true],[{from:1,to:2,verified:false},'нет совпадения',false]]){
  const p=new C();p.host={getChapterRange:async()=>range};const c={filePath:'book.translations.md',heading:'Общая глава',score:10};const cs=[concept('острая задержка мочи')],postings=new Map([['острая',[1,2]],['задержка',[1,2]],['мочи',[1,2]]]);
  const cache={get:async()=>({pagesCount:3,termPages:postings}),getConceptPageEvidence:async(_,concepts,from,to)=>chapter.verifyConceptPageEvidence(postings,concepts,new Map([page(1,text),page(2,'острая задержка мочи')]),from,to)};
  await p.bodyCheckPassV2([c],cs,new Set([c]),cache,{se:{inChapterLambda:0.6,inChapterMu:0.3,inChapterNu:0.2,pyramidTopM:3,pyramidTopN:5}});
  assert.equal(c.l1Presence[0].present,expected);assert.equal(!!c.bodyMatchedConceptsList?.length,expected);
 }
});
test('evidence verification rejects a file invalidated during the text read',async()=>{
 const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['getConceptPageEvidence'],{...u,...chapter,TFile});const p=new C(),file=new TFile('book');let epoch=0;
 Object.assign(p,{cacheGen:0,app:{vault:{getAbstractFileByPath:()=>file}},getFileEpoch:()=>epoch,get:async()=>({mtime:1,termPages:new Map([['кролик',[1]]])}),getPagesMapCached:async()=>{epoch++;return new Map([page(1,'кролики')]);}});
 assert.equal((await p.getConceptPageEvidence('book',[concept('кролики')],1,1)).verified,false);
});
test('support context retains distinct page citations without duplicating an existing hit',()=>{
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['appendChapterSupport'],{}),p=new C();p.host={makeCiteWithAlias:(pdf,page)=>`${pdf}#page=${page}`};
 const bundle={hits:[{pdfName:'book.pdf',pdfPage:2,text:'Кролики'}]},e={from:1,to:3,perConcept:[true,true],pages:[{page:1,snippet:'Ретикулоциты',perConcept:[true,false]},{page:2,snippet:'Кролики',perConcept:[false,true]}]};
 p.appendChapterSupport(bundle,e,{bookName:'Book',outlinePath:'outline.md',heading:'Глава',pdfLinktext:'book.pdf'});
 assert.equal(bundle.hits.length,2);assert.equal(bundle.hits[1].rawCite,'book.pdf#page=1');assert.equal(bundle.hits[1].text,'Ретикулоциты');
});
test('outline ranges distinguish a real chapter end from an estimated last section',()=>{
 const headings=[{heading:'Глава 1',level:2,page:1},{heading:'Подраздел',level:3,page:2},{heading:'Глава 2',level:2,page:10},{heading:'Подраздел 2',level:3,page:12}];
 const first=cd.resolveConcentrationChapter(headings,2,2),last=cd.resolveConcentrationChapter(headings,12,2);
 assert.equal(first.evidenceTo,9);assert.equal(last.evidenceTo,undefined);
 assert.deepEqual(chapter.chapterBounds({from:1,to:10,evidenceTo:9},10),{from:10,to:10});
});
test('chapter scoring retains best page strength and does not count split evidence as co-page matches',async()=>{
 const p=cacheProbe(new Map([page(1,'Ретикулоциты'),page(2,'Кролики')]),new Map([['ретикулоцит',[1]],['кролик',[2]]]));
 const [hit]=(await p.searchBatch(['book'],concepts,{...evidenceOpts,concentrationMode:true,resolveChapter:resolve})).matches;
 assert.equal(hit.page,2);assert.equal(hit.cdScore,0);assert.ok(hit.chapterEvidence.bestCdScore>0);
 assert.equal(hit.chapterEvidence.coPageCount,0);assert.equal(hit.chapterEvidence.matchedPageCount,2);
 assert.ok(hit.score>0);
});
test('shared body orchestration enables chapter matching and uses the rare driver',async()=>{
 const {planner}=require('./runtime.cjs');
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['acquireBodyMatches'],{...u,...planner,DebugLogger,isMainConcept:c=>c.isMain===true});
 const p=new C(),engine=linearProbe(new Map([page(1,'Ретикулоциты'),page(2,'Кролики')]));let called=false;
 p.host={DEFAULT_MAX_HITS:10,plugin:{settings:{bodySearchCacheEnabled:false},bodySearchCache:{getDfCorpus:()=>({df:new Map([['ретикулоциты',80],['кролики',2]]),corpusPages:100})}},chapterMap:{resolveConcentrationChapterForPdfPage:async()=>({chapterFrom:1,chapterTo:4,evidenceTo:3,chapterTitle:'Лагоморфы'})},translationIndex:{findRareTerms:async(items,opts)=>{called=true;assert.equal(opts.matchScope,'chapter');assert.equal(opts.driverConceptIdx,1);return engine.findRareTerms(items,opts);}}};
 const found=await p.acquireBodyMatches(concepts,{}, {se:{}});assert.equal(called,true);assert.equal(found.length,1);assert.equal(found[0].chapterEvidence.title,'Лагоморфы');
});
for(const method of ['bodyCheckPass','a1TermPagesCitizenship']){
 test(`${method}: confirms phrases through actual page text`,async()=>{
  const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',[method],{...u,...chapter,DebugLogger,isMainConcept:c=>c.isMain===true,yieldToEventLoop:async()=>{}});
  const main=concept('задержка мочи'),extra=concept('уретра',false);extra.class='anatomy';
  const postings=new Map([['задержка',[1]],['мочи',[1]]]);let body='задержка лечения; анализ мочи';
  const bsc={get:async()=>({termPages:postings}),getConceptPageEvidence:async(_,cs,from,to)=>chapter.verifyConceptPageEvidence(postings,cs,new Map([page(1,body)]),from,to)};
  const p=new C();p.host={plugin:{settings:{},bodySearchCache:bsc},getChapterRange:async()=>({from:1,to:1})};p.resolveCandidateTransPath=async()=>({transPath:'book.translations.md',headingPage:1});
  for(const expected of [false,true]){
   if(expected)body='Выраженная задержка мочи';
   const c={filePath:'book.translations.md',heading:'Уретра',score:10,matchedConceptsList:[extra]};
   await p[method]([c],[main,extra],{se:{}},undefined);
   assert.equal(!!c.bodyMatchedConceptsList?.includes(main),expected);
  }
 });
}
for (const engine of ['cache','linear']) test(`${engine}: rare species in chapter body finds Lagomorphs without a title alias`,async()=>{
 const pages=new Map([page(250,'Ретикулоциты оценивают в мазке крови.'),page(251,'Кролики кролики кролики. Особенности крови.'),page(252,'У кроликов имеются видовые особенности.'),page(299,'Ретикулоциты ретикулоциты ретикулоциты у другого вида.')]);
 const index=engine==='cache'?cacheProbe(pages,new Map([['ретикулоцит',[250,299]],['кролик',[251,252]]])):linearProbe(pages);
 const opts={...evidenceOpts,resolveChapter:async(_,p)=>p<260?{from:250,to:254,title:'Гематология лагоморфов',verified:true}:{from:299,to:301,title:'Другие виды',verified:true}};
 const found=engine==='cache'?(await index.searchBatch(['book'],concepts,opts)).matches:await index.findRareTerms(concepts,opts);
 assert.equal(found.length,1);assert.equal(found[0].chapterEvidence.title,'Гематология лагоморфов');
 assert.deepEqual(found[0].chapterEvidence.perConcept,[true,true]);
 assert.ok(found[0].chapterEvidence.pages.some(p=>p.page===250));assert.ok(found[0].page===251||found[0].page===252);
 assert.ok(!concepts[1].terms.some(t=>/лагоморф/i.test(t)));
});
test('ordinary deep entry finds a rare species in body before a title provider can suppress recovery',async()=>{
 const {planner}=require('./runtime.cjs');
 const pages=new Map([page(250,'Ретикулоциты оценивают в мазке крови.'),page(251,'Кролики кролики кролики. Особенности крови.')]);
 const cache=cacheProbe(pages,new Map([['ретикулоцит',[250]],['кролик',[251]]]));
 const stats={df:new Map([['ретикулоциты',80],['кролики',2]]),corpusPages:100};cache.getDfCorpus=()=>stats;cache.filesWithTerm=()=>['book'];
 const Body=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['tryIndexedRareBodySearch','tryBodyFallback','acquireBodyMatches'],{...u,...planner,DebugLogger,isMainConcept:c=>c.isMain===true});
 const Retriever=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gatherInner','prepareSearchPlan','validateGatherPreconditions'],{DebugLogger,TFile,buildSearchPlan:planner.buildSearchPlan,detectKindIntent:()=>null,isLowConfidenceMainAnchor:()=>false,LIBRARY_CURSOR_VERSION:1});
 const host=new Retriever();let providerCalls=0,linearCalls=0;
 host.plugin={settings:{bodySearchCacheEnabled:true},bodySearchCache:cache};host.DEFAULT_MAX_HITS=6;
 host.libraryApi=()=>({searchByTerms:()=>{providerCalls++;throw Error('title provider must not be needed');}});
 host.intake={resolveGatherInput:async()=>({concepts,scoreTokens:['ретикулоциты','кролики'],note:null}),detectDomainsFromConcepts:()=>[]};
 host.chapterMap={resolveConcentrationChapterForPdfPage:async()=>({chapterFrom:250,chapterTo:255,evidenceTo:254,chapterTitle:'Гематология лагоморфов'})};
 host.translationIndex={getAllTransPathsSync:()=>['book'],findRareTerms:()=>{linearCalls++;throw Error('unexpected full scan');}};
 const body=new Body();body.host=host;host.bodyContour=body;
 body.gatherDeepFromBodyMatches=async matches=>{assert.equal(matches.length,1);assert.deepEqual(matches[0].chapterEvidence.perConcept,[true,true]);return{source:'library',hits:[{heading:matches[0].chapterEvidence.title,text:matches[0].chapterEvidence.pages.map(p=>p.snippet).join('\n\n')}]};};
 const qs={se:{deepSearchConcentrationMode:true}};
 const result=await host.gatherInner('ретикулоциты кролики',{deepMode:true},qs);
 assert.equal(result.hits[0].heading,'Гематология лагоморфов');assert.match(result.hits[0].text,/ретикулоциты/i);assert.match(result.hits[0].text,/кролики/i);
 assert.equal(providerCalls,0);assert.equal(linearCalls,0);assert.equal(qs.plan.driver.concept.source,'кролики');
 // An indexed miss stays cheap and leaves the normal cascade available.
 const acquire=cache.searchBatch.bind(cache);cache.searchBatch=async()=>({matches:[]});
 assert.equal(await body.tryIndexedRareBodySearch(concepts,{deepMode:true},{hits:[],source:'none'},[],qs),null);assert.equal(linearCalls,0);
 cache.searchBatch=async()=>{throw Error('index temporarily unavailable');};
 assert.equal(await body.tryIndexedRareBodySearch(concepts,{deepMode:true},{hits:[],source:'none'},[],qs),null);assert.equal(linearCalls,0);
 assert.equal(await body.tryIndexedRareBodySearch(concepts,{deepMode:false},{hits:[],source:'none'},[],qs),null);
 cache.searchBatch=acquire;
});

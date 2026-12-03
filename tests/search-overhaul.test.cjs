const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,score,planner,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const {snapshotConceptDf}=load('library/SearchStatistics');
const cd=load('library/LibraryBodySearchScoring');
const concept=(source,cls='laboratory',isMain=true)=>({source,terms:[source],class:cls,isMain,weight:1,parents:[],synonyms:[]});
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};}
test('index lookup, coverage and TF agree on supported inflections',async()=>{
 const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['buildFileIndex'],{...u,...score,...load('library/ChapterMapExtraction'),DebugLogger,TFile});
 for(const [query,text] of [['кролики','кроликов'],['почки','почках'],['бактериальный','бактериального'],['reticulocyte','reticulocytes'],['rabbit','rabbits'],['нефрит','нефритом'],['disease','diseases']]){
  const p=new C(),f=new TFile('fixture.translations.md');
  Object.assign(p,{app:{vault:{getAbstractFileByPath:()=>f}},ensureDictionarySet:async()=>{},dictionarySet:new Set([query,text]),stemDictSet:new Set([query,text].map(u.searchTermKey)),extractPdfPath:()=> 'fixture.pdf',parsePagesSorted:()=>new Map([[1,{ru:text,en:''}]])});
  const entry=await p.buildFileIndex(f.path,'fixture');
  assert.deepEqual(u.termPagesGet(entry.termPages,query),[1],query);
  assert.equal(u.wbContainsStem(text,query),true,query);
  assert.equal(u.wbCountStem(text,query),1,query);
 }
 assert.equal(u.wbContainsStem('опухолевый','опухоль'),false);
 assert.equal(u.wbContainsStem('газета','газ'),false);
 assert.equal(u.wbCountStem('кролики кроликов кролика','кролики'),3);
});
test('concept DF unions aliases and folded postings without double counting',()=>{
 const conceptDf=snapshotConceptDf([{termPages:new Map([['кролики',[1]],['кролик',[1,2]],['rabbit',[2,3]],['ретикулоцит',[1,2,3,4]]]),pageFlags:{references:[4]}}]);
 assert.equal(conceptDf(['кролики','rabbits']),3);
 assert.equal(conceptDf(['ретикулоциты']),3);
 const stats={df:new Map(),corpusPages:10,conceptDf};
 const plan=planner.buildSearchPlan([concept('ретикулоциты'),concept('кролики','species',false)],stats);
 assert.equal(plan.driver.concept.source,'кролики');
 assert.equal(plan.driver.r,0.2);
 assert.equal(planner.planMatchesConcepts(plan,JSON.parse(JSON.stringify(plan.R.map(p=>p.concept)))),true);
 assert.equal(planner.planMatchesConcepts(plan,[concept('кролики','species',false)]),false);
});
test('planner and concentration scoring agree on common alias noise',()=>{
 const c={...concept('терапия','subsubject',false),terms:['терапия','лечение']};
 const stats={df:new Map([['терапия',10],['лечение',900],['ретикулоциты',100]]),corpusPages:1000};
 const plan=planner.buildSearchPlan([c,concept('ретикулоциты')],stats);
 assert.equal(plan.driver.concept.source,'ретикулоциты');
 assert.equal(plan.R[0].soft,true);
 assert.equal(cd.concentrationPageScore('терапия ретикулоциты',[c,concept('ретикулоциты')],stats).addNoiseExcluded,1);
});
test('BM25 chapter window does not divide loaded length by book page count',()=>{
 const text='ретикулоциты '+ 'контекст '.repeat(10),c=concept('ретикулоциты');
 const pages=Array.from({length:1000},(_,i)=>({page:i+1,ru:i===0?text:'x'.repeat(text.length),en:''}));
 const termPages=new Map([['ретикулоцит',[1]]]),coverage=u.checkConceptsCoverage(text,[c]);
 const rank=pages=>score.scorePage({text,page:1,concepts:[c],coverage,entry:{pages,termPages,docCount:1000}});
 assert.ok(rank(pages)>0);assert.equal(rank(pages),rank(pages.slice(0,10)));
});
test('parallel body searches return their own diagnostic masks',async()=>{
 const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['searchBatch','searchInFiles'],{...u,...score,DebugLogger,referencesPagesOf:e=>new Set(e.pageFlags?.references??[]),concentrationPageScore:cd.concentrationPageScore});
 const p=new C(),entered=deferred(),release=deferred();p.cache={};p.cacheGen=0;
 const entries={a:{pdfPath:'a.pdf',pagesCount:1,termPages:new Map([['ретикулоциты',[1]]])},b:{pdfPath:'b.pdf',pagesCount:1,termPages:new Map([['анемия',[1]],['собаки',[1]]])}};
 p.get=async k=>entries[k];p.getPagesMapCached=async k=>{if(k==='a'){entered.resolve();await release.promise;}return new Map([[1,{ru:k==='a'?'ретикулоциты':'анемия собаки',en:''}]]);};
 const first=p.searchBatch(['a'],[concept('ретикулоциты'),concept('кролики','species',false)],{minConcepts:1});
 await entered.promise;
 const second=await p.searchBatch(['b'],[concept('анемия'),concept('собаки','species',false)],{minConcepts:1});
 release.resolve();const original=await first;
 assert.deepEqual(original.conceptHitMask,[true,false]);assert.deepEqual(second.conceptHitMask,[true,true]);assert.equal(original.matches.length,1);
});
test('in-flight chapter read cannot repopulate invalidated cache',async()=>{
 const C=methodClass('library/LibraryInChapterSearch.ts','LibraryInChapterSearch',['chapterCacheKey','populateChapterCache','loadSinglePage'],{DebugLogger,TFile});
 const p=new C(),entered=deferred(),release=deferred(),pdf=new TFile('book.pdf'),trans=new TFile('book.translations.md');let reads=0;
 p.host={chapterCacheGeneration:0,_cachedChapterText:new Map(),CHAPTER_CACHE_MAX:10,ensurePdfHelper:()=>true,resolvePdfFileCached:()=>pdf,headingForExtraction:x=>x,pdfHelper:{findTranslationFile:async()=>trans,getTranslationForPages:async()=>{reads++;entered.resolve();await release.promise;return new Map([[1,'OLD']]);}}};
 const cursor={pdfPath:'book.pdf',pdfLinktext:'book.pdf',outlinePath:'outline.md',availablePages:[1],heading:'Глава'};
 const first=p.loadSinglePage(cursor,1);await entered.promise;p.host.chapterCacheGeneration++;p.host._cachedChapterText.clear();release.resolve();await first;
 p.host.pdfHelper.getTranslationForPages=async()=>{reads++;return new Map([[1,'NEW']]);};
 assert.equal(await p.loadSinglePage(cursor,1),'NEW');assert.equal(reads,2);
});
test('partial chapter cache loads the selected missing page',async()=>{
 const C=methodClass('library/LibraryInChapterSearch.ts','LibraryInChapterSearch',['chapterCacheKey','populateChapterCache','gatherWithinCursorMultiPage'],{DebugLogger,TFile,buildConcepts:async()=>[concept('кролики','species',false)]});
 const p=new C(),pdf=new TFile('book.pdf');let requested=[];
 p.host={chapterCacheGeneration:0,_cachedChapterText:new Map(),CHAPTER_CACHE_MAX:10,DEEP_PAGE_DEFAULT_MAX_CHARS:10000,ensurePdfHelper:()=>true,resolvePdfFileCached:()=>pdf,headingForExtraction:x=>x,deep:{findBestPagesForTerms:async()=>[2]},pdfHelper:{findTranslationFile:async()=>new TFile('book.translations.md'),getTranslationForPages:async(_,pages)=>{requested=pages;return new Map([[2,'Кролики: лагоморфы']]);}}};
 const cursor={pdfPath:'book.pdf',pdfLinktext:'book.pdf',outlinePath:'outline.md',availablePages:[1,2],currentPage:1,heading:'Глава'};
 p.host._cachedChapterText.set(p.chapterCacheKey(cursor),new Map([[1,'Введение']]));
 const bundle=await p.gatherWithinCursorMultiPage(cursor,'кролики');
 assert.match(bundle.hits[0].text,/лагоморфы/);assert.deepEqual(requested,[2]);
});
test('linear cache key preserves concept positions and search policy',()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['hashConcepts'],{...u});
 const p=new C();p.fileTermsGen=1;const a=concept('кролики'),b=concept('ретикулоциты');
 assert.notEqual(p.hashConcepts([a,b]),p.hashConcepts([b,a]));
 assert.notEqual(p.hashConcepts([a,b],{hardConceptIdx:[0]}),p.hashConcepts([a,b],{hardConceptIdx:[1]}));
 assert.notEqual(p.hashConcepts([a,b],{referencesPolicy:'exclude'}),p.hashConcepts([a,b],{referencesPolicy:'badge'}));
});
test('Force Deep uses the shared rare-first plan and all concepts without outline API',async()=>{
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gatherInner','prepareSearchPlan','validateGatherPreconditions'],{DebugLogger,TFile,buildSearchPlan:planner.buildSearchPlan,detectKindIntent:()=>null,isLowConfidenceMainAnchor:()=>false,LIBRARY_CURSOR_VERSION:1});
 const p=new C(),concepts=[concept('ретикулоциты'),concept('кролики','species',false)];let calls=0;
 p.libraryApi=()=>null;p.plugin={bodySearchCache:{getDfCorpus:()=>({df:new Map([['ретикулоциты',80],['кролики',2]]),corpusPages:100})}};
 p.intake={resolveGatherInput:async()=>({concepts,scoreTokens:['ретикулоциты','кролики'],note:null}),detectDomainsFromConcepts:()=>[]};
 p.extendedPass={runBodyFallback:async(items,opts,bundle,tokens,reason,qs)=>{calls++;assert.equal(items,concepts);assert.equal(opts.forceLibraryMode,false);assert.equal(qs.plan.driver.concept.source,'кролики');return bundle;}};
 await p.gatherInner('кролики ретикулоциты',{forceBodySearch:true,forceLibraryMode:true},{se:{}});assert.equal(calls,1);
});
test('comparison rounds rebuild the plan for their own concepts',async()=>{
 const C=methodClass('library/LibraryComparisonSearch.ts','LibraryComparisonSearch',['runRound'],{DebugLogger});const p=new C();
 const a=concept('кролики','species'),b=concept('собаки','species'),qs={plan:planner.buildSearchPlan([a,b],null)};
 p.scopeRoundTokens=x=>x;p.host={prepareSearchPlan:(items,state)=>state.plan=planner.buildSearchPlan(items,null),cascade:{executeMultiPassSearch:async(...args)=>{assert.equal(args.at(-1).plan.R.length,1);assert.equal(args.at(-1).plan.driver.concept.source,'кролики');return{results:[],shouldReturn:true};}}};
 await p.runRound('сравнить',{},qs,{note:null,scoreTokens:[]},{concepts:[a],other:b});
});
test('collector sees inflected indexed concept in chapter',async()=>{
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['bodyCheckPassV2'],{...u,...load('library/LibraryScoring'),...load('library/ChapterSearch'),DebugLogger,isMainConcept:c=>c.isMain===true,yieldToEventLoop:async()=>{}});
 const p=new C();p.host={getChapterRange:async()=>({from:1,to:2})};const candidate={filePath:'book.translations.md',heading:'Общая гематология',score:10};
 await p.bodyCheckPassV2([candidate],[concept('ретикулоциты')],new Set([candidate]),{get:async()=>({pagesCount:10,termPages:new Map([['ретикулоцит',[1]]])}),getConceptPageEvidence:async(path,concepts,from,to)=>load('library/ChapterSearch').verifyConceptPageEvidence(new Map([['ретикулоцит',[1]]]),concepts,new Map([[1,{ru:'Число ретикулоцитов повышено',en:''}]]),from,to)},{se:{inChapterLambda:0.6,inChapterMu:0.3,inChapterNu:0.2,pyramidTopM:3,pyramidTopN:5}});
 assert.equal(candidate.l1Presence[0].present,true);
});
test('corpus snapshots are reused until index mutation and stay isolated',()=>{
 const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['getDfCorpus','applyDfDelta'],{snapshotConceptDf,dfReferencesSet:()=>null,dfEffectiveCount:list=>list.length});
 const p=new C(),old={pagesCount:2,termPages:new Map([['кролик',[1]]])};p.cache={files:new Map([['book',old]])};p.dfCorpus=new Map([['кролик',1]]);p.corpusPages=2;
 const a=p.getDfCorpus();assert.equal(a,p.getDfCorpus());assert.equal(a.conceptDf(['кролики']),1);
 p.applyDfDelta(old,-1);const fresh={pagesCount:2,termPages:new Map([['кролик',[1,2]]])};p.cache.files.set('book',fresh);p.applyDfDelta(fresh,1);
 const b=p.getDfCorpus();assert.notEqual(a,b);assert.equal(a.conceptDf(['кролики']),1);assert.equal(b.conceptDf(['кролики']),2);
});
test('BM25 reuses file length statistics for subsequent candidate pages',()=>{
 let reads=0;const text='ретикулоциты',c=concept(text),coverage=u.checkConceptsCoverage(text,[c]);
 const entry={pages:Array.from({length:50},(_,i)=>({page:i+1,get ru(){reads++;return text;},en:''})),termPages:new Map([['ретикулоцит',[1,2]]])};
 score.scorePage({text,page:1,concepts:[c],coverage,entry});const first=reads;
 score.scorePage({text,page:2,concepts:[c],coverage,entry});assert.equal(first,50);assert.equal(reads,first);
});
test('soft-only plans do not select an exclusive retrieval driver',()=>{
 const plan=planner.buildSearchPlan([concept('терапия','subsubject',false),concept('лечение','intent',false)],{df:new Map([['терапия',90],['лечение',80]]),corpusPages:100});
 assert.equal(plan.R_hard.length,0);assert.equal(plan.driver,null);
});
test('chapter rarity cannot promote soft or anchored concepts to required',()=>{
 const roles=load('library/ChapterRoleMapper').mapChapterRoles([concept('терапия','subsubject',false),concept('ретикулоциты')],'ретикулоциты',{df:new Map([['терапия',1],['ретикулоциты',10]]),corpusPages:100});
 assert.equal(roles[0].required,false);assert.equal(roles[1].required,false);
});

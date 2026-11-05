const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,TFile,DebugLogger,u,score}=require('./runtime.cjs');
const quality=load('library/RetrievalQuality');
const {SearchExecutionRegistry}=load('library/SearchExecution');
const concept=(source)=>({source,terms:[source],class:'nosology',isMain:true,weight:1});
const empty=()=>({note:null,source:'none',hits:[],alternatives:[]});

function noteFixture(content){
 const file=new TFile('Library/outline.md');
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',
  ['useOutlineNoteAsFallback','appendOutlineNoteFallback'],
  {DebugLogger,TFile,LIBRARY_CURSOR_VERSION:3,newCursorId:()=> 'note-cursor'});
 const p=new C();p.host={DEEP_PAGE_DEFAULT_MAX_CHARS:50000,
  app:{vault:{getAbstractFileByPath:path=>path===file.path?file:null,cachedRead:async()=>content}},
  clip:(text,max)=>text.slice(0,max),chapterMap:{extractSectionFromOutline:()=>assert.fail('must read the note, not only the selected outline heading')}};
 return p;
}
function noteEntry(){return {outlinePath:'Library/outline.md',bookName:'Книга',heading:'Гиперкалиемия',headingRaw:'# Гиперкалиемия [[Book.pdf#page=12]]',score:10};}

test('outline fallback supplies the note text and cites the note rather than the unavailable PDF',async()=>{
 const text='---\ntags: [тест]\n---\n# Гиперкалиемия [[Book.pdf#page=12]]\n\nГиперкалиемия вызывает мышечную слабость.\n\n# Диагностика\n\nПроверить калий повторно.';
 const p=noteFixture(text),entry=noteEntry(),cursor={shelf:[entry],currentIndex:0,searchRequirements:quality.searchRequirements([concept('гиперкалиемия')]),originalQuery:'гиперкалиемия'};
 const result=await p.useOutlineNoteAsFallback(entry,{linktext:'Book.pdf',page:12,raw:'[[Book.pdf#page=12]]'},{deep:{pageMaxChars:5000}},empty(),[entry],cursor,0);
 assert.equal(result.hits[0].text,text);assert.equal(result.hits[0].rawCite,'[[Library/outline.md]]');
 assert.equal(result.hits[0].pdfPage,undefined);assert.equal(result.cursor.rawCite,'[[Library/outline.md]]');
 quality.validateSearchBundle(result,[],{});assert.equal(result.hits.length,1);
 const S=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['asGroundingText']);
 const s=new S();s.host={DEFAULT_MAX_CHARS:10000,makeCiteWithAlias:(p,n)=>`${p}#${n}`};
 const output=s.asGroundingText(result);assert.match(output,/\[\[Library\/outline\.md\]\]/);
 assert.match(output,/Гиперкалиемия вызывает мышечную слабость/);assert.match(output,/Проверить калий повторно/);
 assert.match(output,/используется содержимое outline-заметки/);assert.doesNotMatch(output,/первая страница главы/);
 const session=load('library/LibraryCore').updateSessionFromBundle({sources:[]},result);
 assert.equal(session.sources[0].raw,'[[Library/outline.md]]');assert.equal(session.sources[0].page,undefined);
});

test('whole-note relevance uses actual sections and never joins unrelated siblings',async()=>{
 const text='# Диабет\n\nДиабет вызывает жажду.\n\n# Нефрит\n\nПротеинурия наблюдается при нефрите.';
 const p=noteFixture(text),entry={...noteEntry(),heading:'Диабет'};
 const cursor={shelf:[entry],currentIndex:0,searchRequirements:quality.searchRequirements([concept('диабет'),concept('протеинурия')])};
 const result=await p.useOutlineNoteAsFallback(entry,null,{pageMaxChars:5000},empty(),[entry],cursor,0);
 quality.validateSearchBundle(result,[],{});assert.equal(result.hits.length,0);
});

test('note fallback uses configured limit and applies to multi-source comparison without a PDF helper',async()=>{
 const p=noteFixture('# Гиперкалиемия\n\nГиперкалиемия — высокая концентрация калия.');
 const entry=noteEntry(),cursor={shelf:[entry],currentIndex:0};
 const one=await p.useOutlineNoteAsFallback(entry,null,{deep:{pageMaxChars:25}},empty(),[entry],cursor,0);
 assert.equal(one.hits[0].text.length,25);
 const C=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['gatherMultipleShelfChapters'],{DebugLogger,TFile});
 const c=new C();c.host={ensurePdfHelper:()=>false,bodyContour:p};
 const multi=await c.gatherMultipleShelfChapters({...cursor,shelf:[entry,{...entry,heading:'Вторая'}]},[0,1],{pageMaxChars:100,maxTotalChars:100});
 assert.equal(multi.hits.length,2);assert.ok(multi.hits.reduce((sum,h)=>sum+h.text.length,0)<=100);
 assert.ok(multi.hits.every(h=>h.rawCite==='[[Library/outline.md]]'&&h.outlineNoteFallback));
});

function gatherFixture(result){
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gather'],{DebugLogger,TFile,isLowConfidenceMainAnchor:()=>false});
 const p=new C();Object.assign(p,{searchExecutions:new SearchExecutionRegistry(),_activeGathers:0,
  beginTrace:()=>null,endTrace:()=>{},getSearchEngineSnapshot:()=>({rescueEnabled:false,obsidianTerminalFallbackEnabled:false}),
  gatherInner:async(_query,_opts,qs)=>{qs.resolvedConcepts=[concept('уремия')];qs.scoreTokens=['уремия'];return result;},
  finalizeQueryQuality:async b=>b,extendedPass:{maybeLaunchDeferredExtendedPass:()=>{}}});
 return p;
}
const chapter=(path)=>({note:null,source:'library',hits:[{filePath:path,heading:'Уремия',text:'Уремия',retrievalQuality:{status:'direct'}}],cursor:{shelf:[{heading:'Уремия'}],currentIndex:0}});
test('no shelf launches one full body pass for the original query and returns its chapter shelf',async()=>{
 const original=empty(),p=gatherFixture(original);let calls=0;
 p.extendedPass.runBodyFallback=async(cs,opts,b,tokens,reason,qs)=>{
  calls++;assert.equal(opts.forceBodySearch,true);assert.equal(opts.forceLibraryMode,false);
  assert.deepEqual(cs.map(x=>x.source),['уремия']);assert.deepEqual(tokens,['уремия']);
  assert.equal(reason,'automatic-empty-shelf');assert.equal(b.hits.length,0);assert.ok(qs.execution);
  return chapter('complete');
 };
 const result=await p.gather('уремия');assert.equal(calls,1);assert.equal(result.hits[0].filePath,'complete');
});

test('existing chapter shelf, continuation, explicit force and library-only mode do not repeat full search',async()=>{
 for(const [result,opts] of [[chapter('existing'),{}],[empty(),{cursor:{}}],[empty(),{forceBodySearch:true}],[empty(),{forceLibraryMode:true}]]){
  const p=gatherFixture(result);p.extendedPass.runBodyFallback=()=>assert.fail('unexpected retry');
  await p.gather('уремия',opts);
 }
});

test('a failed automatic pass preserves the original direct note answer',async()=>{
 const original={note:null,source:'library',hits:[{filePath:'note.md',heading:'Уремия',text:'Уремия',retrievalQuality:{status:'direct'}}]};
 const p=gatherFixture(original);p.extendedPass.runBodyFallback=async()=>{throw Error('unavailable')};
 const result=await p.gather('уремия');assert.equal(result.hits[0].filePath,'note.md');
});

test('full linear search ignores indexed shortcuts and examines matches after the normal 48-file budget',async()=>{
 const chapterFns=load('library/ChapterSearch');let scanned=0,cap;
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapterFns,DebugLogger,pickLinearSource:()=> 'L0',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C(),paths=Array.from({length:52},(_,i)=>`book-${i}.translations.md`);
 Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,fileTermsCache:new Map(),
  getBodySearchCache:()=>({getStats:()=>({filesCount:52}),filesWithTerm:()=>[paths[0]],hasIndexedFile:()=>true}),
  getAllTransPaths:()=>paths,
  buildFileTermsForCandidates:async(_c,budget)=>{cap=budget;for(const path of paths.slice(0,budget)){scanned++;p.fileTermsCache.set(path,new Set(path===paths[51]?['гиперкалиемия']:['другое']));}},
  parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'Гиперкалиемия подтверждена',en:''}]])})});
 const found=await p.findRareTerms([concept('гиперкалиемия')],{minConcepts:1,fullScan:true});
 assert.equal(scanned,52);assert.ok(cap>52);assert.equal(found[0].transFilePath,paths[51]);
});

test('full scan continues after its result buffer fills and reports unreadable candidates',async()=>{
 const chapterFns=load('library/ChapterSearch'),paths=Array.from({length:8},(_,i)=>`book-${i}.translations.md`),seen=[],reports=[];
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapterFns,DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C();Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,fileTermsCache:new Map(),
  getBodySearchCache:()=>null,getAllTransPaths:()=>paths,
  buildFileTermsForCandidates:async()=>{for(const path of paths)p.fileTermsCache.set(path,new Set(['гиперкалиемия']));},
  parseFile:async path=>{seen.push(path);return path===paths[7]?null:{pdfPath:path+'.pdf',pages:new Map([[1,{ru:'Гиперкалиемия подтверждена',en:''}]])};}});
 await p.findRareTerms([concept('гиперкалиемия')],{minConcepts:1,maxResults:1,fullScan:true,onIncomplete:r=>reports.push(r)});
 assert.equal(seen.length,8);assert.deepEqual(reports,[{reason:'linear-files',total:8,remaining:1}]);assert.equal(p.queryCache.size,0);
});

test('forced body search does not stop at a domain-only result',async()=>{
 const {LibraryExtendedPass}=load('library/LibraryExtendedPass');let domains=0,full=0;
 const ext=new LibraryExtendedPass({intake:{queryDomains:()=>['medicine']},bodyContour:{tryBodyFallback:async(_c,opts,b,_t,_q,scope)=>{
  assert.equal(opts.forceBodySearch,true);assert.equal(scope,undefined);full++;return {...b,source:'library',hits:[{filePath:'full',heading:'Уремия',text:'Уремия',source:'section'}]};
 }}});
 ext.executeDomainScopedBodySearch=async()=>{domains++;return chapter('domain');};
 const result=await ext.runBodyFallback([concept('уремия')],{forceBodySearch:true},empty(),[], 'forced',{se:{domainPriorityMode:false}});
 assert.equal(domains,0);assert.equal(full,1);assert.equal(result.hits[0].filePath,'full');
});

test('forced body pass selects complete linear mode even when the persistent cache is enabled',async()=>{
 const planner=load('library/LibrarySearchPlanner');let options;
 const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['acquireBodyMatches'],
  {...u,...score,DebugLogger,buildSearchPlan:planner.buildSearchPlan,planMatchesConcepts:planner.planMatchesConcepts,isMainConcept:c=>c.isMain===true});
 const p=new C();p.host={DEFAULT_MAX_HITS:5,plugin:{settings:{bodySearchCacheEnabled:true},bodySearchCache:{getDfCorpus:()=>null,searchBatch:()=>assert.fail('partial index must not gate full pass')}},
  translationIndex:{findRareTerms:async(_c,opts)=>{options=opts;return [];}}};
 await p.acquireBodyMatches([concept('уремия')],{forceBodySearch:true},{se:{},trace:null});
 assert.equal(options.fullScan,true);assert.ok(options.maxFilesToScan>48);assert.equal(options.scopeFiles,undefined);
});

test('deep candidate fallback reads the full note when no PDF link resolves',async()=>{
 const text='# Гиперкалиемия\n\nГиперкалиемия влияет на сердце.\n\n# Лечение\n\nКонтролировать калий.';
 const body=noteFixture(text),C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['deepFindPdfLink'],{DebugLogger,TFile});
 const p=new C();p.host={DEFAULT_MAX_HITS:5,DEEP_PAGE_DEFAULT_MAX_CHARS:5000,extractPdfLink:async()=>null,bodyContour:body};
 const c={filePath:'Library/outline.md',noteName:'Книга',heading:'Гиперкалиемия',headingRaw:'# Гиперкалиемия',sectionText:'# Гиперкалиемия',score:2};
 const state={opts:{},bundle:empty(),concepts:[],scored:[{c}],contentCache:new Map(),link:null,best:null};
 const result=await p.deepFindPdfLink(state,{se:{}});assert.equal(result.hits[0].text,text);
 assert.equal(result.hits[0].rawCite,'[[Library/outline.md]]');assert.equal(result.hits[0].outlineNoteFallback,true);
});

test('standard candidate resolution prefers actual note content over a heading-only snippet',async()=>{
 const text='# Гиперкалиемия\n\nГиперкалиемия влияет на сердце.\n\n## Лечение\n\nКонтролировать калий.';
 const body=noteFixture(text),C=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['resolvePdfAndAlternatives'],
  {DebugLogger,extractSpeciesMentioned:load('library/LibraryScoring').extractSpeciesMentioned});
 const p=new C();p.host={bodyContour:body,DEEP_PAGE_DEFAULT_MAX_CHARS:5000,clip:s=>s,noteName:s=>s};
 const c={filePath:'Library/outline.md',noteName:'Книга',heading:'Гиперкалиемия',headingRaw:'# Гиперкалиемия',sectionText:'# Гиперкалиемия',score:1};
 const result=empty();await p.resolvePdfAndAlternatives([c],[],false,[],result,[concept('гиперкалиемия')],{se:{}});
 assert.equal(result.hits.length,1);assert.equal(result.hits[0].text,text);assert.equal(result.hits[0].rawCite,'[[Library/outline.md]]');
});

test('whole-chapter summary falls back to the selected note when PDF resources are missing',async()=>{
 const text='# Гиперкалиемия\n\nГиперкалиемия влияет на сердце.',body=noteFixture(text),entry=noteEntry();
 const C=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['gatherChapterSummary'],{DebugLogger});const p=new C();
 p.host={bodyContour:body,chapterCacheGeneration:0};p.recomputeChapterRange=async()=>null;p.summaryResolveResources=async()=>null;
 const cursor={shelf:[entry],currentIndex:0,outlinePath:entry.outlinePath,heading:entry.heading,bookName:entry.bookName,rawCite:'[[Book.pdf#page=12]]'};
 const result=await p.gatherChapterSummary(cursor);assert.equal(result.hits[0].text,text);assert.equal(result.cursor.rawCite,'[[Library/outline.md]]');
});

test('cancelling the automatic pass cancels the request instead of returning an empty answer',async()=>{
 const p=gatherFixture(empty()),controller=new AbortController();let started;
 const entered=new Promise(resolve=>{started=resolve;});
 p.extendedPass.runBodyFallback=async()=>{started();return new Promise(()=>{});};
 const pending=p.gather('уремия',{signal:controller.signal});await entered;controller.abort();
 await assert.rejects(pending,error=>error?.code==='SEARCH_CANCELLED');
});

test('link-heavy outline retains a real explanatory paragraph without accepting link-only notes',async()=>{
 const entry=noteEntry(),cursor=()=>({shelf:[entry],currentIndex:0,searchRequirements:quality.searchRequirements([concept('гиперкалиемия')])});
 const toc='# Гиперкалиемия\n- [[Book.pdf#page=1]]\n- [[Book.pdf#page=2]]\n- [[Book.pdf#page=3]]';
 for(const [text,expected] of [[toc+'\n\nГиперкалиемия вызывает слабость.',1],[toc,0]]){
  const result=await noteFixture(text).useOutlineNoteAsFallback(entry,null,{pageMaxChars:5000},empty(),[entry],cursor(),0);
  quality.validateSearchBundle(result,[],{});assert.equal(result.hits.length,expected);
 }
});

test('explicit shelf navigation keeps a note with partial evidence and marks what is missing',async()=>{
 const entry={...noteEntry(),retrievalQuality:{status:'direct'}},requirements=quality.searchRequirements([concept('гиперкалиемия'),concept('аритмия')]);
 const cursor={shelf:[entry],currentIndex:0,searchRequirements:requirements,originalQuery:'гиперкалиемия аритмия'};
 const text='# Гиперкалиемия\n\nГиперкалиемия вызывает мышечную слабость.';
 const body=noteFixture(text),result=await body.useOutlineNoteAsFallback(entry,null,{pageMaxChars:5000},empty(),[entry],cursor,0);
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gatherSwitchToShelfIndex'],{DebugLogger});
 const p=new C();p.isBodyChapterSwitchTarget=()=>false;p.cursorNav={gatherSwitchToShelfIndex:async()=>result};
 const got=await p.gatherSwitchToShelfIndex(cursor,0);
 assert.equal(got.hits.length,1);assert.equal(got.hits[0].retrievalQuality.status,'partial');
 assert.ok(got.hits[0].retrievalQuality.missing.includes('аритмия'));
});

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,TFile,DebugLogger}=require('./runtime.cjs');
const {SearchExecution,SearchExecutionRegistry,SearchCancelledError,waitForSearch,scheduleSearchTask}=load('library/SearchExecution');
const {TranslationDocumentStore}=load('pdf/TranslationDocumentStore');
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};};
const concept=(source,cl='nosology')=>({source,class:cl,isMain:cl==='nosology',terms:[source],parents:[],weight:1});
const bundle=heading=>({note:null,hits:[{heading,text:'proof'}],source:'library',alternatives:[]});
function gatherHarness(){
 const Retriever=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gather','cancelSearch','finalizeQueryQuality'],{TFile,DebugLogger});
 const h=new Retriever(),end=[],launched=[];Object.assign(h,{searchExecutions:new SearchExecutionRegistry(),_activeGathers:0,
  beginTrace:()=>null,getSearchEngineSnapshot:()=>({}),buildQueryModeVector:()=>({}),
  endTrace:(_trace,b,error)=>end.push({b,error}),extendedPass:{maybeLaunchDeferredExtendedPass:(_qs,b)=>launched.push(b)},
  recordZeroHitOutcome:()=>assert.fail('cancelled query recorded as miss')});
 return {h,end,launched};
}
test('new gather cancels the previous same-channel query before its provider returns',async()=>{
 const {h,end,launched}=gatherHarness(),entered=deferred(),old=deferred();let oldQs;
 h.gatherInner=async(input,_opts,qs)=>{if(input==='old'){oldQs=qs;entered.resolve();await old.promise;}return bundle(input);};
 const first=h.gather('old');await entered.promise;const rejected=assert.rejects(first,SearchCancelledError);
 const second=await h.gather('new');await rejected;assert.equal(oldQs.execution.signal.aborted,true);
 assert.equal(second.hits[0].heading,'new');assert.deepEqual(launched,[second]);assert.equal(h._activeGathers,0);
 old.resolve();await Promise.resolve();await Promise.resolve();assert.deepEqual(launched,[second]);
 assert.equal(end.filter(x=>x.b).length,1);assert.equal(end.filter(x=>x.error).length,1);
});
test('independent gather channels complete concurrently and explicit cancel targets one',async()=>{
 const {h}=gatherHarness(),gate=deferred();h.gatherInner=async(input)=>{if(input==='chat')await gate.promise;return bundle(input);};
 const first=h.gather('chat',{cancellationKey:'chat'});
 const other=await h.gather('companion',{cancellationKey:'companion'});assert.equal(other.hits[0].heading,'companion');
 const rejected=assert.rejects(first,SearchCancelledError);h.cancelSearch('chat');await rejected;gate.resolve();
});
test('external AbortSignal and already aborted requests never become empty successful gathers',async()=>{
 const {h,launched}=gatherHarness(),gate=deferred(),entered=deferred(),c=new AbortController();let calls=0;
 h.gatherInner=async()=>{calls++;entered.resolve();await gate.promise;return bundle('old');};
 const first=h.gather('old',{signal:c.signal});const rejected=assert.rejects(first,SearchCancelledError);await entered.promise;c.abort();await rejected;gate.resolve();
 await assert.rejects(h.gather('never start',{signal:c.signal}),SearchCancelledError);
 assert.equal(calls,1);assert.equal(launched.length,0);
});
test('cancelled provider cannot trigger the normal search-error fallback',async()=>{
 const Cascade=load('library/LibraryCascadeSearch').LibraryCascadeSearch,gate=deferred();let fallbacks=0;
 const cascade=new Cascade({plugin:{},isMainConcept:c=>c.isMain});
 const execution=new SearchExecution();const api={searchByTerms:()=>gate.promise,searchLibrary:()=>{fallbacks++;throw Error('fallback');}};
 const pending=cascade.executeLibrarySearch(api,null,[],[],[],{execution},[concept('трихобластома')]);
 const rejected=assert.rejects(pending,SearchCancelledError);execution.cancel();await rejected;
 gate.resolve([]);await Promise.resolve();assert.equal(fallbacks,0);
});
test('consumer cancellation detaches a shared read while another query succeeds with one I/O',async()=>{
 const file=new TFile('book.translations.md'),gate=deferred();let reads=0;
 const app={vault:{getAbstractFileByPath:()=>file,on:()=>{},cachedRead:()=>{reads++;return gate.promise;}}};
 const store=new TranslationDocumentStore(app),c=new AbortController();
 const old=store.get(file,c.signal),current=store.get(file);const rejected=assert.rejects(old,SearchCancelledError);c.abort();await rejected;
 assert.equal(store.stats().pending,1);gate.resolve('latest');assert.equal((await current).content,'latest');
 assert.equal((await store.get(file)).content,'latest');assert.equal(reads,1);
});
test('late failure of detached shared operation is observed without retrying or unhandled rejection',async()=>{
 const gate=deferred(),c=new AbortController(),seen=[];const onUnhandled=e=>seen.push(e);
 process.on('unhandledRejection',onUnhandled);
 try{const pending=waitForSearch(gate.promise,c.signal),rejected=assert.rejects(pending,SearchCancelledError);c.abort();await rejected;
  gate.reject(Error('late I/O error'));await new Promise(r=>setTimeout(r,0));assert.deepEqual(seen,[]);
 }finally{process.off('unhandledRejection',onUnhandled);}
});
test('deferred launch timer is removed on cancellation',async()=>{
 const execution=new SearchExecution();let calls=0;scheduleSearchTask(execution,()=>calls++,10);execution.cancel();
 await new Promise(r=>setTimeout(r,20));assert.equal(calls,0);
});
test('budget survives warm microtask waits and yields to a heartbeat before completion',async()=>{
 const execution=new SearchExecution(),ticks=[];setTimeout(()=>ticks.push('UI'),0);
 for(let i=0;i<160;i++)await execution.run(()=>{const until=performance.now()+0.15;while(performance.now()<until){}return Promise.resolve(i);});
 ticks.push('done');assert.equal(ticks[0],'UI');assert.ok(execution.stats().yields>=1);
});
test('real chapter candidate loop yields and cancels before scanning all warm candidates',async()=>{
 const {chapterCandidatePages}=load('library/ChapterSearch'),execution=new SearchExecution(undefined,0);let resolved=0;
 setTimeout(()=>execution.cancel(),0);
 await assert.rejects(chapterCandidatePages('book.pdf',Array.from({length:100},(_,i)=>i+1),[1,2,3],async(_p,page)=>{resolved++;return{from:page,to:page};},execution),SearchCancelledError);
 assert.ok(resolved<100);
});
test('real parent verifier cannot promote a candidate after a cancelled page load',async()=>{
 const Extended=load('library/LibraryExtendedPass').LibraryExtendedPass,gate=deferred(),entered=deferred();let reads=0;
 const file=new TFile('book.md'),pdf=new TFile('book.pdf');
 const host={plugin:{},extractPdfLink:async()=>({linktext:'book.pdf',page:1}),resolvePdfFileCached:()=>pdf,
  getChapterRange:async()=>({verified:true,from:1,to:1}),pdfHelper:{findTranslationFile:async()=>file,getAvailablePages:async()=>[1],
  getTranslationForPages:()=>{reads++;entered.resolve();return gate.promise;}}};
 const ext=new Extended(host);ext.deferredRoundBoundaryYield=async()=>{};
 const qs={se:{},execution:new SearchExecution()},candidate={heading:'мочевой пузырь',filePath:file.path,score:1};
 const pending=ext.verifyParentBodies([candidate],[concept('острая задержка мочи')],qs);await entered.promise;
 const rejected=assert.rejects(pending,SearchCancelledError);qs.execution.cancel();await rejected;
 gate.resolve(new Map([[1,'острая задержка мочи']]));await Promise.resolve();await Promise.resolve();
 assert.notEqual(candidate.originalBodyEvidence.status,'confirmed');assert.equal(candidate.queryEvidence,'related');assert.equal(reads,1);
});
test('cancelled deferred expansion cannot append a late returned candidate to the shelf',async()=>{
 const Extended=load('library/LibraryExtendedPass').LibraryExtendedPass,gate=deferred(),entered=deferred();let notified=0;
 const cursor={cursorId:'old',shelf:[]},b={cursor,source:'library',hits:[]},execution=new SearchExecution();
 const host={_activeExpansionCursorId:undefined,expansionReadyCallbacks:new Set([()=>notified++]),
  shelfAssembly:{preResolveShelfTranslations:async()=>{}},plugin:{},getSearchEngineSnapshot:()=>({})};
 const ext=new Extended(host);ext.runExtendedPassCore=async()=>{entered.resolve();return gate.promise;};
 ext.buildDeferredShelfEntries=()=>[{heading:'late',outlinePath:'old.md'}];
 const ctx={qs:{se:{},execution},concepts:[concept('трихобластома')],scoreTokens:[],opts:{},minHits:4};
 const pending=ext.runDeferredExtendedPass(ctx,b);await entered.promise;
 const rejected=assert.rejects(pending,SearchCancelledError);execution.cancel();await rejected;
 gate.resolve([{heading:'late',filePath:'old.md',score:1}]);await Promise.resolve();await Promise.resolve();
 assert.deepEqual(cursor.shelf,[]);assert.equal(notified,0);
});

test('clear also invalidates a snapshot evicted before its consumer resumes',async()=>{
 const file=new TFile('large.md'),app={vault:{getAbstractFileByPath:()=>file,on:()=>{},cachedRead:async()=> 'large'}};
 const store=new TranslationDocumentStore(app,1),doc=await store.get(file);
 assert.equal(store.stats().documents,0);store.clear();assert.equal(store.isCurrent(doc),false);
});
test('bounded I/O preserves input order and never exceeds three concurrent jobs',async()=>{
 const {mapSearchLimited}=load('library/SearchExecution');let active=0,peak=0;
 const result=await mapSearchLimited([1,2,3,4,5,6],3,async n=>{peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,n%2));active--;return n*2;});
 assert.deepEqual(result,[2,4,6,8,10,12]);assert.equal(peak,3);
});
test('real BodyConfirmer stops queued hit checks and never returns neutral hits on cancellation',async()=>{
 const C=methodClass('library/BodySearch.ts','BodyConfirmer',['confirmHits'],{DebugLogger});
 const confirmer=new C(),gate=deferred(),entered=deferred();let started=0;
 confirmer.confirmOneHit=async hit=>{if(++started===3)entered.resolve();await gate.promise;return {...hit,bodyBoost:1};};
 const execution=new SearchExecution();const pending=confirmer.confirmHits(Array.from({length:20},(_,i)=>({heading:'hit '+i})),[concept('трихобластома')],{execution});
 await entered.promise;const rejected=assert.rejects(pending,SearchCancelledError);execution.cancel();await rejected;
 gate.resolve();await Promise.resolve();await Promise.resolve();assert.equal(started,3);
});
test('cancelled PDF loader does not parse the late document; the next query reuses its read',async()=>{
 const {getTranslationDocumentStore,StaleTranslationDocumentError}=load('pdf/TranslationDocumentStore');const file=new TFile('book.md'),pdf=new TFile('book.pdf'),gate=deferred();let reads=0,parses=0;
 const app={vault:{getAbstractFileByPath:()=>file,on:()=>{},cachedRead:()=>{reads++;return gate.promise;}}};
 const Helper=methodClass('pdf/PdfTranslationHelper.ts','PdfTranslationHelper',['loadOverlayDocument'],{getTranslationDocumentStore,StaleTranslationDocumentError,overlayParserKey:()=>1});
 const helper=new Helper(),plugin={storage:{parseMarkdownOverlay:()=>{parses++;return {pageOverlays:{1:[]}};}}};helper.app=app;helper.getPlugin=()=>plugin;
 const execution=new SearchExecution(),pending=helper.loadOverlayDocument(file,pdf,execution);await Promise.resolve();
 const rejected=assert.rejects(pending,SearchCancelledError);execution.cancel();await rejected;gate.resolve('text');await Promise.resolve();await Promise.resolve();
 assert.equal(parses,0);assert.ok(await helper.loadOverlayDocument(file,pdf,new SearchExecution()));assert.equal(reads,1);assert.equal(parses,1);
});

test('Force Deep preserves rare-first plan and aborts its body-only pass without outline fallback',async()=>{
 const planner=load('library/LibrarySearchPlanner'),entered=deferred(),gate=deferred();
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gatherInner','prepareSearchPlan','validateGatherPreconditions'],{DebugLogger,TFile,buildSearchPlan:planner.buildSearchPlan,detectKindIntent:()=>null,isLowConfidenceMainAnchor:()=>false,LIBRARY_CURSOR_VERSION:1});
 const h=new C(),concepts=[concept('ретикулоциты'),concept('кролики','species')],execution=new SearchExecution();
 h.libraryApi=()=>null;h.cascade={executeMultiPassSearch:()=>assert.fail('Force Deep requested outline search')};h.plugin={bodySearchCache:{getDfCorpus:()=>({df:new Map([['ретикулоциты',80],['кролики',2]]),corpusPages:100})}};
 h.intake={resolveGatherInput:async()=>({concepts,scoreTokens:['ретикулоциты','кролики'],note:null}),detectDomainsFromConcepts:()=>[]};
 h.extendedPass={runBodyFallback:async(_items,_opts,_bundle,_tokens,_reason,qs)=>{assert.equal(qs.execution,execution);assert.equal(qs.plan.driver.concept.source,'кролики');entered.resolve();await gate.promise;return bundle('late');}};
 const pending=h.gatherInner('кролики ретикулоциты',{forceBodySearch:true,execution},{se:{},execution});await entered.promise;
 const rejected=assert.rejects(pending,SearchCancelledError);execution.cancel();await rejected;gate.resolve();
});

test('foreground progress is deduplicated and background work cannot update it', () => {
 const {formatSearchProgress} = load('library/SearchCopy');
 const seen = [];
 const execution = new SearchExecution(undefined, 8, undefined, value => seen.push(formatSearchProgress(value)));
 execution.reportProgress('outlines');
 execution.reportProgress('outlines');
 execution.reportProgress('related');
 execution.reportProgress('translations', 2, 10);
 execution.reportProgress('translations', 3, 10);
 execution.forkBackground().reportProgress('notes');
 execution.finishProgress();
 execution.reportProgress('proof');
 assert.deepEqual(seen, ['Ищу по оглавлениям…', 'Ищу связанные главы…', 'Обрабатываю переводы PDF · 2/10']);
});

test('search yields to PDF reading and interaction in Obsidian popout windows', async t => {
 const {trackSearchWorkspaceInteraction} = load('library/SearchWorkspaceInteraction');
 const {mapSearchLimited} = load('library/SearchExecution');
 const workspaceEvents = new Map();
 const main = new EventTarget(), existing = new EventTarget(), opened = new EventTarget();
 const makeLeaf = (win, type) => ({ view: { getViewType: () => type, containerEl: { ownerDocument: { defaultView: win } } } });
 const workspace = {
  activeLeaf: makeLeaf(main, 'chat'),
  iterateAllLeaves: cb => cb(makeLeaf(existing, 'markdown')),
  on(name, cb) { workspaceEvents.set(name, cb); return name; },
  offref(name) { workspaceEvents.delete(name); },
 };
 t.mock.method(Date, 'now', () => time);
 let time = 0;
 const stop = trackSearchWorkspaceInteraction(workspace, main);
 try {
  const execution = new SearchExecution();
  time = 1000;
  assert.equal(execution.isInteractionBusy(), false);
  existing.dispatchEvent(new Event('wheel'));
  assert.equal(execution.isInteractionBusy(), true);
  time = 2000;
  workspaceEvents.get('window-open')(null, opened);
  opened.dispatchEvent(new Event('keydown'));
  assert.equal(execution.isInteractionBusy(), true);
  let active = 0, peak = 0;
  const items = await mapSearchLimited([1, 2, 3, 4], 4, async item => {
   peak = Math.max(peak, ++active);
   await new Promise(resolve => setTimeout(resolve, 0));
   --active;
   return item;
  }, execution);
  assert.equal(peak, 2);
  assert.deepEqual(items, [1, 2, 3, 4]);
  assert.ok(execution.stats().yields > 0);
  time = 3000;
  workspaceEvents.get('window-close')(null, opened);
  opened.dispatchEvent(new Event('wheel'));
  assert.equal(execution.isInteractionBusy(), false);
  workspace.activeLeaf = makeLeaf(existing, 'pdf');
  workspaceEvents.get('active-leaf-change')();
  time = 4000;
  assert.equal(execution.isInteractionBusy(), true);
 } finally {
  stop();
 }
 assert.equal(workspaceEvents.size, 0);
 assert.equal(new SearchExecution().isInteractionBusy(), false);
});

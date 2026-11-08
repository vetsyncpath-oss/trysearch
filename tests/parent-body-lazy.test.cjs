const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger,TFile,planner,u}=require('./runtime.cjs');
const {PARENT_BODY_LIMITS,parentBodyCandidates}=load('library/ParentBodySearch');
const {SearchExecution,SearchCancelledError}=load('library/SearchExecution');
const {OriginalBodyVerifier}=load('library/OriginalBodyEvidence');
const {supportedResultCount}=load('library/SearchEvidence');
const main={source:'острая задержка мочи',terms:['острая задержка мочи','urinary retention','задержка мочи'],isMain:true,class:'nosology',weight:3,synonyms:[]};
const concept=(source,cls,isMain=false)=>({source,terms:[source],class:cls,isMain,weight:2,synonyms:[]});
const candidate=(filePath,score=100,heading=filePath)=>({filePath,noteName:filePath,heading,headingRaw:heading,score,sectionText:''});
const pages=(n)=>Array.from({length:n},(_,i)=>i+1);
function fixture(books,settings={}){
 const reads=[],availableReads=[],files=new Map();
 for(const name of Object.keys(books))files.set(name+'.pdf.md',new TFile(name+'.pdf.md'));
 const bookFor=path=>books[path.replace(/\.pdf\.md$/,'')];
 const host={plugin:{bodySearchCache:{getDfCorpus:()=>settings.stats??null,
  peek:path=>bookFor(path)?.postings?{mtime:1,termPages:bookFor(path).postings}:null,
  get:()=>{throw Error('a cold parent route must not rebuild an index');}}},
  extractPdfLink:async path=>({linktext:path+'.pdf',page:1}),resolvePdfFileCached:path=>new TFile(path),
  getChapterRange:async path=>books[path].range??{from:1,to:books[path].length??300,verified:true},
  pdfHelper:{findTranslationFile:async pdf=>files.get(pdf.path+'.md'),
   getAvailablePages:async file=>{availableReads.push(file.path);const b=bookFor(file.path);return b.available??pages(b.length??300);},
   getTranslationForPages:async(file,requested)=>{reads.push({path:file.path,pages:[...requested]});
    if(settings.beforeRead)await settings.beforeRead(file,requested);
    const b=bookFor(file.path),result=new Map();
    for(const page of requested){const text=b.text?.(page)??b.texts?.[page]??'Нормальная анатомия мочевого пузыря и уретры.';if(text!=='')result.set(page,text);}
    return result;}}};
 const Extended=load('library/LibraryExtendedPass').LibraryExtendedPass,ext=new Extended(host);
 ext.deferredRoundBoundaryYield=async()=>{};
 const qs={se:settings.se??{},deferredCtx:null,execution:new SearchExecution()};
 return {ext,host,qs,reads,availableReads,files};
}
const retentionPostings=page=>new Map([['urinary',[page]],['retention',[page]]]);
test('warm postings jump directly to original body beyond the old first-120-pages window',async()=>{
 const f=fixture({book:{postings:retentionPostings(250),texts:{250:'Acute urinary retention requires catheterization.'}}});
 const c=candidate('book');assert.deepEqual(await f.ext.verifyParentBodies([c],[main],f.qs),[c]);
 assert.deepEqual(f.reads.map(r=>r.pages),[[250]]);assert.equal(f.availableReads.length,0);
 assert.deepEqual(c.originalBodyEvidence.pages.map(p=>p.page),[250]);
});
test('parent and rescue rounds share version-guarded page reads only within the same query',async()=>{
 const f=fixture({book:{length:1,texts:{1:'задержка мочи'}}});
 const first=candidate('book');assert.deepEqual(await f.ext.verifyParentBodies([first],[main],f.qs),[first]);
 const rescueQs={...f.qs,searchIncomplete:undefined,parentBodyContinuation:undefined};
 const second=candidate('book');assert.deepEqual(await f.ext.verifyParentBodies([second],[main],rescueQs),[second]);
 assert.equal(f.reads.length,1);
 const newQuery={...f.qs,parentPageTextMemo:undefined,execution:new SearchExecution()};
 await f.ext.verifyParentBodies([candidate('book')],[main],newQuery);
 assert.equal(f.reads.length,2);
});
test('a same-stat edit invalidates page text shared with a rescue round',async()=>{
 const f=fixture({book:{length:1,texts:{1:'задержка мочи'}}}),handlers=new Map();
 f.host.app={vault:{on:(event,cb)=>handlers.set(event,cb),getAbstractFileByPath:path=>f.files.get(path),cachedRead:async()=>''}};
 await f.ext.verifyParentBodies([candidate('book')],[main],f.qs);
 f.host.pdfHelper.getTranslationForPages=async(_file,requested)=>{
  f.reads.push({path:'book.pdf.md',pages:requested});return new Map([[1,'нормальная анатомия']]);};
 handlers.get('modify')(f.files.get('book.pdf.md'));
 const fresh=candidate('book');assert.equal(await f.ext.verifyParentBodies([fresh],[main],{...f.qs}),null);
 assert.equal(fresh.originalBodyEvidence.status,'not-found');assert.equal(f.reads.length,2);
});
test('the rarer species drives parent body reads while the main concept remains mandatory',async()=>{
 const items=[concept('ретикулоциты','laboratory',true),concept('кролики','species')];
 const f=fixture({book:{length:700,postings:new Map([['кролики',[250]],['ретикулоциты',[600]]]),texts:{250:'Кролики',600:'Ретикулоциты'}}},
  {stats:{df:new Map([['ретикулоциты',80],['кролики',2]]),corpusPages:100}});
 const c=candidate('book');assert.deepEqual(await f.ext.verifyParentBodies([c],items,f.qs),[c]);
 assert.deepEqual(f.reads.map(r=>r.pages),[[250],[600]]);assert.deepEqual(c.originalBodyEvidence.perConcept,[true,true]);
 assert.equal(f.availableReads.length,0);
});
test('phrase co-occurrence and acronym substrings in postings cannot become body proof',async()=>{
 const query={...main,terms:['acute urinary retention','AUR'],abbreviations:['aur']};
 const f=fixture({book:{length:4,postings:new Map([['aur',[4]],['acute',[4]],['urinary',[4]],['retention',[4]]]),
  texts:{4:'Staphylococcus aureus causes acute infection; urinary signs occur later; retention of data.'}}});
 const c=candidate('book');assert.equal(await f.ext.verifyParentBodies([c],[query],f.qs),null);
 assert.equal(c.originalBodyEvidence.status,'not-found');assert.equal(supportedResultCount([c]),0);
});
test('empty postings trigger bounded backfill and partial coverage is not negative proof',async()=>{
 let c;const f=fixture({book:{length:30,texts:{12:'задержка мочи'}}},{beforeRead:async(_file,requested)=>{
  if(requested.includes(12))assert.equal(c.originalBodyEvidence.status,'partial');}});
 c=candidate('book');assert.deepEqual(await f.ext.verifyParentBodies([c],[main],f.qs),[c]);
 assert.deepEqual(f.reads.map(r=>r.pages),[pages(8),pages(8).map(p=>p+8)]);
});
test('an indexed main cannot bypass an unindexed additional body requirement',async()=>{
 const morphology=concept('уретра','anatomy');
 const f=fixture({book:{length:300,postings:retentionPostings(250),texts:{250:'urinary retention',12:'Уретра поражена'}}});
 const c=candidate('book');assert.deepEqual(await f.ext.verifyParentBodies([c],[main,morphology],f.qs),[c]);
 assert.deepEqual(f.reads[0].pages,[250]);assert.deepEqual(c.originalBodyEvidence.perConcept,[true,true]);
});
test('page budget exhaustion is partial; only a fully checked translated chapter proves absence',async()=>{
 const f=fixture({long:{length:250},short:{length:10}}),a=candidate('long'),b=candidate('short');
 assert.equal(await f.ext.verifyParentBodies([a,b],[main],f.qs),null);
 assert.equal(a.originalBodyEvidence.status,'partial');assert.equal(b.originalBodyEvidence.status,'not-found');
 assert.deepEqual(f.qs.searchIncomplete,{reason:'parent-incomplete',total:2,remaining:1});
 assert.equal(f.reads.filter(r=>r.path==='long.pdf.md').flatMap(r=>r.pages).length,PARENT_BODY_LIMITS.pages);
 assert.ok(f.reads.every(r=>r.pages.length<=PARENT_BODY_LIMITS.batch));
});
test('a thirtieth route is reached before consuming 120 pages of earlier anatomical chapters',async()=>{
 const books={};for(let i=0;i<30;i++)books['book'+i]={length:300,texts:i===29?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 const result=await f.ext.verifyParentBodies(input,[main],f.qs);
 assert.deepEqual(result.map(c=>c.filePath),['book29']);
 const position=f.reads.findIndex(r=>r.path==='book29.pdf.md');assert.equal(position,29);
 assert.ok(f.reads.slice(0,position).every(r=>r.pages.length===8));
 assert.ok(f.qs.parentBodyContinuation);
});
test('deep foreground gives body search a turn after 12 parent routes and retains the full queue',async()=>{
 const books={};for(let i=0;i<49;i++)books['book'+i]={length:1,texts:i===30?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs,{deepMode:true}),null);
 assert.equal(f.reads.length,12);assert.ok(f.qs.parentBodyContinuation);
 assert.equal(f.qs.searchIncomplete.reason,'parent-incomplete');
 f.ext.deferredRoundBoundaryYield=async()=>{throw Error('foreground continuation must not wait for idle');};
 assert.deepEqual((await f.qs.parentBodyContinuation.resume({synchronous:true})).map(c=>c.filePath),['book30']);
 assert.equal(f.reads.length,49);assert.equal(f.qs.searchIncomplete,undefined);
});
test('a shelf-owned rescue round bounds parents and can resume their remaining routes',async()=>{
 const books={};for(let i=0;i<32;i++)books['book'+i]={length:1,texts:i===30?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs,{deepMode:true,rescueRound:true,allowRescueContinuation:true}),null);
 assert.equal(f.reads.length,12);const continuation=f.qs.parentBodyContinuation;assert.ok(continuation);
 let found=null,turns=0;
 while(continuation.hasPending() && turns++<40){const next=await continuation.resume({maxTurns:1});if(next?.some(c=>c.filePath==='book30'))found=next;}
 assert.ok(found);assert.equal(continuation.hasPending(),false);
});
test('the real parent queue recovers a later source when the body path returns empty',async()=>{
 const {SearchExecutionRegistry}=load('library/SearchExecution');
 const Retriever=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gather','finalizeQueryQuality'],
  {DebugLogger,TFile,isLowConfidenceMainAnchor:()=>false});
 const books={};for(let i=0;i<26;i++)books['book'+i]={length:1,texts:i===20?{1:'задержка мочи'}:{}};
 const f=fixture(books),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 const p=new Retriever();let initialReads=0;
 Object.assign(p,{searchExecutions:new SearchExecutionRegistry(),_activeGathers:0,beginTrace:()=>null,endTrace:()=>{},
  getSearchEngineSnapshot:()=>({deferredExtendedPass:true,rescueEnabled:false,obsidianTerminalFallbackEnabled:false}),
  getChapterRange:async()=>null,cursorNav:{},extendedPass:{maybeLaunchDeferredExtendedPass:()=>{}},
  gatherInner:async(_query,opts,qs)=>{qs.resolvedConcepts=[main];
   assert.equal(await f.ext.verifyParentBodies(input,[main],qs,opts),null);initialReads=f.reads.length;
   return {source:'none',note:null,hits:[],alternatives:[]};},
  deep:{gatherDeep:async(_query,_opts,candidates)=>({source:'library',note:null,alternatives:[],hits:candidates.map(c=>({
   filePath:c.filePath,noteName:c.noteName,heading:c.heading,text:'задержка мочи',source:'pdf',pdfName:c.filePath+'.pdf',pdfPage:1}))})}});
 const result=await p.gather('острая задержка мочи',{deepMode:true});
 assert.equal(initialReads,12);assert.equal(f.reads.length,26);assert.equal(result.hits[0].filePath,'book20');
 assert.equal(result.hits[0].retrievalQuality.status,'partial');
});
test('isolated rescue rounds keep their existing bounded synchronous search',async()=>{
 const books={};for(let i=0;i<25;i++)books['book'+i]={length:1,texts:i===20?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.deepEqual((await f.ext.verifyParentBodies(input,[main],f.qs,{deepMode:true,rescueRound:true})).map(c=>c.filePath),['book20']);
 assert.ok(f.reads.length>12);
});
test('disabling deferred expansion retains synchronous parent verification in deep mode',async()=>{
 const books={};for(let i=0;i<25;i++)books['book'+i]={length:1,texts:i===20?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 const found=await f.ext.verifyParentBodies(input,[main],f.qs,{deepMode:true,deferredExtendedPass:false});
 assert.deepEqual(found.map(c=>c.filePath),['book20']);assert.equal(f.reads.length,25);
 assert.equal(f.qs.parentBodyContinuation,undefined);
});
test('a later verified parent is added to an existing body shelf without replacing the selected source',async()=>{
 const books={};for(let i=0;i<16;i++)books['book'+i]={length:1,texts:i===15?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs,{deepMode:true}),null);
 const continuation=f.qs.parentBodyContinuation,ctx={...continuation,qs:f.qs,minHits:5};
 const current={outlinePath:'body.md',bookName:'body',heading:'Body',score:1};
 const cursor={cursorId:'cursor',shelf:[current],currentIndex:0,isBodyShelf:true},bundle={source:'library',cursor};
 f.host.computeMatchedTerms=()=>[];f.host.shelfAssembly={preResolveShelfTranslations:async()=>{}};
 let events=0;f.host.expansionReadyCallbacks=new Set([()=>events++]);
 assert.equal(await f.ext.runDeferredExtendedPass(ctx,bundle),1);
 assert.equal(cursor.shelf[cursor.currentIndex],current);
 assert.ok(cursor.shelf.some(row=>row.outlinePath==='book15' && row.originalBodyEvidence.status==='confirmed'));
 assert.equal(events,1);assert.equal(f.reads.length,16);
});
test('parent continuation publishes successive waves without dropping later routes',async()=>{
 const books={};for(let i=0;i<36;i++)books['book'+i]={length:1,texts:(i===13||i===27)?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs,{deepMode:true}),null);
 const continuation=f.qs.parentBodyContinuation,ctx={...continuation,qs:f.qs,minHits:5};
 const current={outlinePath:'body.md',bookName:'body',heading:'Body',score:1};
 const cursor={cursorId:'cursor',shelf:[current],currentIndex:0,isBodyShelf:true};
 const bundle={source:'library',cursor,searchIncomplete:f.qs.searchIncomplete};
 f.host.computeMatchedTerms=()=>[];f.host.shelfAssembly={preResolveShelfTranslations:async()=>{}};
 const events=[];f.host.expansionReadyCallbacks=new Set([(_cursor,added)=>events.push({added,reads:f.reads.length})]);
 await f.ext.runDeferredPassWithRounds(ctx,bundle);
 assert.deepEqual(events.filter(e=>e.added).map(e=>e.reads),[24,36]);
 assert.ok(cursor.shelf.some(row=>row.outlinePath==='book13'));
 assert.ok(cursor.shelf.some(row=>row.outlinePath==='book27'));
 assert.equal(cursor.shelf[cursor.currentIndex],current);assert.equal(f.reads.length,36);
 assert.equal(f.qs.parentBodyContinuation,undefined);assert.equal(bundle.searchIncomplete,undefined);
});
test('cancelling after a parent wave stops later reads and leaves the delivered source intact',async()=>{
 const books={};for(let i=0;i<36;i++)books['book'+i]={length:1,texts:(i===13||i===27)?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 await f.ext.verifyParentBodies(input,[main],f.qs,{deepMode:true});
 const ctx={...f.qs.parentBodyContinuation,qs:f.qs,minHits:5},current={outlinePath:'body.md',bookName:'body',heading:'Body',score:1};
 const cursor={cursorId:'cursor',shelf:[current],currentIndex:0},bundle={source:'library',cursor};
 f.host.computeMatchedTerms=()=>[];f.host.shelfAssembly={preResolveShelfTranslations:async()=>{}};
 f.host.expansionReadyCallbacks=new Set([()=>f.qs.execution.cancel()]);
 await assert.rejects(f.ext.runDeferredPassWithRounds(ctx,bundle),SearchCancelledError);
 assert.equal(f.reads.length,24);assert.equal(cursor.shelf[cursor.currentIndex],current);
 assert.ok(cursor.shelf.some(row=>row.outlinePath==='book13'));
 assert.ok(!cursor.shelf.some(row=>row.outlinePath==='book27'));
});
test('one positive route does not wait for all remaining chapters to be exhausted',async()=>{
 const books={good:{length:300,texts:{1:'задержка мочи'}}};for(let i=0;i<20;i++)books['other'+i]={length:300};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.deepEqual((await f.ext.verifyParentBodies(input,[main],f.qs)).map(c=>c.filePath),['good']);
 assert.equal(f.reads.length,1+PARENT_BODY_LIMITS.foregroundLookahead);
 assert.ok(f.qs.parentBodyContinuation);assert.equal(input[1].originalBodyEvidence.status,'partial');
});
test('candidate budget preserves later books and de-duplicates the same route',()=>{
 const sameBook=Array.from({length:80},(_,i)=>candidate('anatomy',200-i,'Anatomy '+i)),clinical=candidate('clinical',1);
 const result=parentBodyCandidates([...sameBook,sameBook[0],clinical]);
 assert.equal(result.length,48);assert.equal(result[1],clinical);assert.equal(new Set(result).size,48);
});
test('a route beyond the parent candidate budget marks the search as incomplete',async()=>{
 const books={};for(let i=0;i<49;i++)books['book'+i]={length:1};
 const f=fixture(books),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs),null);
 assert.deepEqual(f.qs.searchIncomplete,{reason:'parent-incomplete',total:49,remaining:1});
});
test('a route beyond the initial 48 is actually searched by the continuation',async()=>{
 const books={};for(let i=0;i<49;i++)books['book'+i]={length:1,texts:i===48?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs),null);
 assert.ok(f.qs.parentBodyContinuation);assert.equal(f.qs.searchIncomplete.reason,'parent-incomplete');
 const found=await f.qs.parentBodyContinuation.resume();
 assert.deepEqual(found.map(c=>c.filePath),['book48']);assert.equal(input[48].originalBodyEvidence.status,'confirmed');
 assert.equal(f.qs.searchIncomplete,undefined);
});
test('completion of an empty parent continuation clears its own incomplete status and refreshes the shelf',async()=>{
 const books={};for(let i=0;i<49;i++)books['book'+i]={length:1};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs),null);
 const continuation=f.qs.parentBodyContinuation,ctx={...continuation,qs:f.qs,minHits:5};
 const cursor={cursorId:'cursor',shelf:[],currentIndex:-1},bundle={source:'library',cursor,searchIncomplete:f.qs.searchIncomplete};
 let events=0;f.host.expansionReadyCallbacks=new Set([(_c,n)=>{assert.equal(n,0);events++;}]);
 assert.equal(await f.ext.runDeferredExtendedPass(ctx,bundle),0);
 assert.equal(bundle.searchIncomplete,undefined);assert.equal(events,1);
});
test('a long parent chapter resumes beyond the initial page budget',async()=>{
 const f=fixture({book:{length:220,texts:{200:'задержка мочи'}}},{se:{deferredExtendedPass:true}}),c=candidate('book');
 assert.equal(await f.ext.verifyParentBodies([c],[main],f.qs),null);
 assert.equal(f.reads.flatMap(r=>r.pages).length,120);assert.ok(f.qs.parentBodyContinuation);
 assert.equal(f.qs.parentBodyContinuation.hasPending(),true);
 assert.deepEqual(await f.qs.parentBodyContinuation.resume(),[c]);
 assert.ok(f.reads.some(r=>r.pages.includes(200)));assert.equal(f.qs.searchIncomplete,undefined);
});
test('a planned deferred context does not turn foreground parent search into an exhaustive pass',async()=>{
 const books={};for(let i=0;i<49;i++)books['book'+i]={length:1,texts:i===48?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 f.qs.deferredCtx={concepts:[main],opts:{},scoreTokens:[],minHits:5,qs:f.qs};
 let idleChecks=0;f.ext.deferredRoundBoundaryYield=async()=>{idleChecks++;};
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs),null);
 assert.ok(f.qs.parentBodyContinuation);assert.equal(f.reads.length,48);assert.equal(idleChecks,0);
 assert.deepEqual((await f.qs.parentBodyContinuation.resume()).map(c=>c.filePath),['book48']);
 assert.ok(idleChecks>0);
});
test('an actual background parent pass searches all routes without a foreground cap',async()=>{
 const books={};for(let i=0;i<49;i++)books['book'+i]={length:1,texts:i===48?{1:'задержка мочи'}:{}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 const found=await f.ext.verifyParentBodies(input,[main],f.qs,{backgroundParentPass:true});
 assert.deepEqual(found.map(c=>c.filePath),['book48']);assert.equal(f.reads.length,49);
});
test('foreground continuation resumes remaining routes without repeating confirmed page loads',async()=>{
 const books={};for(let i=0;i<6;i++)books['book'+i]={length:300,postings:retentionPostings(250),texts:{250:'urinary retention'}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.equal((await f.ext.verifyParentBodies(input,[main],f.qs)).length,3);assert.equal(f.reads.length,3);
 const continuation=f.qs.parentBodyContinuation;assert.ok(continuation);
 const ctx={...continuation,qs:f.qs,minHits:5};f.qs.deferredCtx=ctx;
 const bundle={source:'library',cursor:{cursorId:'cursor',shelf:input.slice(0,3)}};let events=0;
 f.ext.runExtendedPassCore=()=>{throw Error('must resume, not repeat the parent search');};
 f.ext.buildDeferredShelfEntries=candidates=>candidates.map(c=>({...c,bookName:c.filePath}));
 f.host.shelfAssembly={preResolveShelfTranslations:async()=>{}};f.host.expansionReadyCallbacks=new Set([()=>events++]);
 assert.equal(await f.ext.runDeferredExtendedPass(ctx,bundle),3);
 assert.equal(bundle.cursor.shelf.length,6);assert.equal(f.reads.length,6);assert.equal(events,1);
 assert.equal(f.qs.parentBodyContinuation,undefined);assert.equal(supportedResultCount(bundle.cursor.shelf),6);
});
test('cancelled continuation performs no remaining body reads or promotion',async()=>{
 const books={};for(let i=0;i<6;i++)books['book'+i]={length:1,texts:{1:'задержка мочи'}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 await f.ext.verifyParentBodies(input,[main],f.qs);const before=f.reads.length;f.qs.execution.cancel();
 await assert.rejects(f.qs.parentBodyContinuation.resume(),SearchCancelledError);
 assert.equal(f.reads.length,before);assert.notEqual(input[3].originalBodyEvidence.status,'confirmed');
});
test('a translation changed during page loading cannot confirm a parent route',async()=>{
 const f=fixture({book:{length:1,texts:{1:'задержка мочи'}}},{beforeRead:async file=>{file.stat.mtime++;}});
 const c=candidate('book');assert.equal(await f.ext.verifyParentBodies([c],[main],f.qs),null);
 assert.equal(c.originalBodyEvidence.status,'unavailable');assert.equal(supportedResultCount([c]),0);
});
test('late file changes invalidate retained proof and block deferred shelf commits',async()=>{
 const books={};for(let i=0;i<6;i++)books['book'+i]={length:1,texts:{1:'задержка мочи'}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 await f.ext.verifyParentBodies(input,[main],f.qs);
 f.files.get('book0.pdf.md').stat.mtime++;assert.equal(supportedResultCount(input.slice(0,3)),2);
 const ctx={...f.qs.parentBodyContinuation,qs:f.qs,minHits:5};f.qs.deferredCtx=ctx;
 const bundle={source:'library',cursor:{cursorId:'cursor',shelf:input.slice(0,3)}};let events=0;
 f.ext.buildDeferredShelfEntries=cs=>cs.map(c=>({...c,bookName:c.filePath}));
 f.host.shelfAssembly={preResolveShelfTranslations:async()=>{for(let i=3;i<6;i++)f.files.get('book'+i+'.pdf.md').stat.mtime++;}};
 f.host.expansionReadyCallbacks=new Set([()=>events++]);
 assert.equal(await f.ext.runDeferredExtendedPass(ctx,bundle),0);assert.equal(bundle.cursor.shelf.length,3);assert.equal(events,0);
});
test('warm-only peek neither reads nor rebuilds missing and stale entries',()=>{
 const Cache=methodClass('library/BodySearchCache.ts','BodySearchCache',['peek'],{TFile});
 const p=new Cache(),file=new TFile('book.md'),entry={mtime:1,termPages:new Map()};
 p.cache={files:new Map([[file.path,entry]])};p.app={vault:{getAbstractFileByPath:path=>path===file.path?file:null}};
 assert.equal(p.peek('missing'),null);assert.equal(p.peek(file.path),entry);file.stat.mtime++;
 assert.equal(p.peek(file.path),null);p.cache=null;assert.equal(p.peek(file.path),null);
});
test('parent collection skips expanded body passes while ordinary collection retains them',async()=>{
 const Collector=load('library/LibraryCandidateCollector').LibraryCandidateCollector,p=new Collector({plugin:{}});
 const c=candidate('book');let body=0,a1=0,map=0;
 p.collectBuildCandidates=async()=>[c];p.collectCoverageFilter=cs=>cs;p.collectLogResults=()=>{};
 p.bodyCheckPass=async()=>body++;p.a1TermPagesCitizenship=async()=>a1++;p.b1MapRescuePass=async()=>map++;
 const qs={se:{pyramidVerification:true,pyramidTopN:5,pyramidMaxQueue:5},trace:null,parentRoundConcepts:[concept('уретра','anatomy')]};
 await p.collectCandidates([],[],[],[main],1,false,qs);assert.deepEqual([body,a1,map],[0,0,0]);
 await p.collectCandidates([],[],[],[main],1,false,{...qs,parentRoundConcepts:undefined});assert.deepEqual([body,a1,map],[1,1,1]);
});
test('incremental original proof does not double-check a page or mutate published masks',()=>{
 const proof=new OriginalBodyVerifier([main,concept('уретра','anatomy')],[0,1],1,2);
 proof.addPage(1,'задержка мочи');const partial=proof.evidence(false);
 proof.addPage(1,'уретра');assert.equal(proof.checkedPages,1);assert.equal(proof.covers(1),false);
 proof.addPage(2,'уретра');assert.equal(proof.evidence(true).status,'confirmed');assert.deepEqual(partial.perConcept,[true,false]);
});
test('deferred parent continuation is scheduled only once even after a synchronous pass',()=>{
 let scheduled=0;const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['maybeLaunchDeferredExtendedPass'],
  {DebugLogger,supportedResultCount,DEFERRED_PASS_START_DELAY_MS:1,scheduleSearchTask:()=>scheduled++});
 const p=new C(),qs={se:{},extendedPassTried:true,parentBodyContinuation:{concepts:[main],opts:{},scoreTokens:[],resume:async()=>null}};
 const bundle={source:'library',cursor:{cursorId:'cursor',shelf:[]}};
 p.maybeLaunchDeferredExtendedPass(qs,bundle);p.maybeLaunchDeferredExtendedPass(qs,bundle);
 assert.equal(scheduled,1);assert.ok(qs.deferredCtx);
});
test('document version guard rejects same-stat modification and file replacement without an extra read',()=>{
 const Store=load('pdf/TranslationDocumentStore').TranslationDocumentStore,handlers=new Map(),file=new TFile('book.md');let current=file;
 const store=new Store({vault:{on:(event,cb)=>handlers.set(event,cb),getAbstractFileByPath:()=>current,cachedRead:()=>{throw Error('guard must not read');}}});
 const guard=store.captureVersion(file);assert.equal(guard(),true);handlers.get('modify')(file);assert.equal(guard(),false);
 const replacementGuard=store.captureVersion(file);current=new TFile(file.path);assert.equal(replacementGuard(),false);
});
test('same-stat edits cannot leak old query-local page text into another parent route',async()=>{
 const f=fixture({book:{length:1,texts:{1:'задержка мочи'}}}),handlers=new Map();
 f.host.app={vault:{on:(event,cb)=>handlers.set(event,cb),getAbstractFileByPath:path=>f.files.get(path),cachedRead:async()=>''}};
 let ranges=0;f.host.getChapterRange=async()=>{
  if(++ranges===2){f.host.plugin.bodySearchCache.peek=()=>null;f.files.get('book.pdf.md').stat.mtime=1;
   handlers.get('modify')(f.files.get('book.pdf.md'));f.host.pdfHelper.getTranslationForPages=async(_file,requested)=>{
    f.reads.push({path:'book.pdf.md',pages:requested});return new Map([[1,'нормальная анатомия']]);};}
  return {from:1,to:1,verified:true};};
 const input=['first','second','third'].map((heading,i)=>candidate('book',100-i,heading));
 assert.equal(await f.ext.verifyParentBodies(input,[main],f.qs),null);
 assert.equal(input[2].originalBodyEvidence.status,'not-found');assert.equal(f.reads.length,2);
 assert.equal(supportedResultCount(input),0);
});
test('late invalidation of early positives does not hide an unchecked later valid route',async()=>{
 let f;const books={};for(let i=0;i<8;i++)books['book'+i]={length:10,texts:(i<2||i===7)?{1:'задержка мочи'}:{}};
 f=fixture(books,{beforeRead:async file=>{if(file.path==='book2.pdf.md')for(let i=0;i<2;i++)f.files.get('book'+i+'.pdf.md').stat.mtime++;}});
 const input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 assert.deepEqual((await f.ext.verifyParentBodies(input,[main],f.qs)).map(c=>c.filePath),['book7']);
});
test('cursor replacement during badge pre-resolution prevents a resumed shelf commit',async()=>{
 const f=fixture({book:{length:1,texts:{1:'задержка мочи'}}}),c=candidate('book');
 await f.ext.verifyParentBodies([c],[main],f.qs);
 f.qs.parentBodyContinuation={resume:async()=>[c],concepts:[main],opts:{},scoreTokens:[]};
 const ctx={...f.qs.parentBodyContinuation,qs:f.qs,minHits:5},old={cursorId:'cursor',shelf:[]},bundle={source:'library',cursor:old};
 f.ext.buildDeferredShelfEntries=cs=>cs.map(x=>({...x,bookName:x.filePath}));
 f.host.shelfAssembly={preResolveShelfTranslations:async()=>{bundle.cursor={cursorId:'cursor',shelf:[]};}};
 f.host.expansionReadyCallbacks=new Set();assert.equal(await f.ext.runDeferredExtendedPass(ctx,bundle),0);
 assert.equal(old.shelf.length,0);assert.equal(bundle.cursor.shelf.length,0);
});
test('a body result arriving during parent pre-resolution is not added twice',async()=>{
 const f=fixture({book:{length:1,texts:{1:'задержка мочи'}}}),c=candidate('book');
 await f.ext.verifyParentBodies([c],[main],f.qs);
 f.qs.parentBodyContinuation={resume:async()=>[c],concepts:[main],opts:{},scoreTokens:[]};
 const ctx={...f.qs.parentBodyContinuation,qs:f.qs,minHits:5};
 const existing={outlinePath:'body',bookName:'body',heading:'Current',score:1};
 const cursor={cursorId:'cursor',shelf:[existing],currentIndex:0},bundle={source:'library',cursor};
 f.host.computeMatchedTerms=()=>[];f.host.expansionReadyCallbacks=new Set();
 f.host.shelfAssembly={preResolveShelfTranslations:async()=>{
  cursor.shelf.push({outlinePath:'book',bookName:'book',heading:'book',headingRaw:'book',score:10});
 }};
 await f.ext.runDeferredExtendedPass(ctx,bundle);
 assert.equal(cursor.shelf.filter(row=>row.outlinePath==='book'&&row.heading==='book').length,1);
 assert.equal(cursor.shelf[cursor.currentIndex],existing);
});
test('parent round keeps its original query continuation when isolating the retrieval plan',async()=>{
 const parents=[concept('уретра','anatomy')],scoring=load('library/LibraryScoring');
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeParentsConceptRound','verifyParentBodies'],
  {...load('library/ParentBodySearch'),DebugLogger,...u,...scoring,...planner,isMainConcept:c=>c.isMain===true,
   buildParentRoundConcepts:()=>({parentConcepts:parents,parentNames:['уретра'],sourceConcepts:[main.source]})});
 const books={};for(let i=0;i<6;i++)books['book'+i]={length:1,texts:{1:'задержка мочи'}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),p=new C();p.host=f.host;p.deferredRoundBoundaryYield=async()=>{};
 const input=Object.keys(books).map((name,i)=>candidate(name,100-i,'Уретра '+i));
 p.host.aliasState={};p.host.libraryApi=()=>({});p.host.cascade={executeMultiPassSearch:async()=>({results:[{}]})};
 p.host.collector={collectCandidates:async()=>input};f.qs.plan=planner.buildSearchPlan([main],null);
 assert.equal((await p.executeParentsConceptRound([main],{},[],null,f.qs)).length,3);
 assert.ok(f.qs.parentBodyContinuation);assert.equal(f.qs.parentRoundConcepts,undefined);assert.equal(f.qs.plan.R.length,1);
});
test('detached guards survive document eviction, ignore unrelated edits, and clear explicitly',async()=>{
 const Store=load('pdf/TranslationDocumentStore').TranslationDocumentStore,handlers=new Map();
 const a=new TFile('a.md'),b=new TFile('b.md'),files=new Map([[a.path,a],[b.path,b]]);
 const store=new Store({vault:{on:(event,cb)=>handlers.set(event,cb),getAbstractFileByPath:path=>files.get(path),cachedRead:async()=> 'text'}},1024,1);
 await store.get(a);const guard=store.captureVersion(a);await store.get(b);
 assert.equal(store.stats().documents,1);assert.equal(guard(),true);handlers.get('modify')(b);assert.equal(guard(),true);
 store.clear();assert.equal(guard(),false);
});
test('copied rescue continuation marks its captured query as deferred and keeps evidence serializable',async()=>{
 const books={};for(let i=0;i<6;i++)books['book'+i]={length:1,texts:{1:'задержка мочи'}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 await f.ext.verifyParentBodies(input,[main],f.qs);assert.doesNotThrow(()=>structuredClone(input[0].originalBodyEvidence));
 const winnerQs={...f.qs},ctx={concepts:[main],opts:{},scoreTokens:[],minHits:5,qs:winnerQs};winnerQs.deferredCtx=ctx;
 f.ext.deferredRoundBoundaryYield=async()=>assert.ok(f.qs.deferredCtx);
 assert.equal((await winnerQs.parentBodyContinuation.resume()).length,3);
});
test('comparison rounds finish their bounded pass because their merged shelf has no continuation',async()=>{
 const books={};for(let i=0;i<6;i++)books['book'+i]={length:1,texts:{1:'задержка мочи'}};
 const f=fixture(books,{se:{deferredExtendedPass:true}}),input=Object.keys(books).map((name,i)=>candidate(name,100-i));
 f.qs.parentBodyFullPass=true;
 assert.equal((await f.ext.verifyParentBodies(input,[main],f.qs)).length,6);assert.equal(f.qs.parentBodyContinuation,undefined);
});
test('real comparison orchestrator isolates parent continuation state for both participants',async()=>{
 const C=methodClass('library/LibraryComparisonSearch.ts','LibraryComparisonSearch',['gatherComparisonRounds'],{DebugLogger}),p=new C();
 const a=concept('трихобластома','nosology',true),b=concept('трихобазалиома','nosology',true),seen=[];
 const qs={se:{relationComparisonRounds:true},queryRelation:{kind:'comparison',aSource:a.source,bSource:b.source},parentBodyContinuation:{resume:()=>{throw Error('must not inherit another query route');}},deferredPassScheduled:true};
 p.runRound=async(_input,_opts,roundQs)=>{seen.push(roundQs);return {hits:[]};};p.mergeRoundBundles=()=>({source:'library',hits:[]});
 assert.ok(await p.gatherComparisonRounds('query',{},qs,{concepts:[a,b]}));
 assert.equal(seen.length,2);assert.ok(seen.every(s=>s.parentBodyFullPass&&s.parentBodyContinuation===undefined&&!s.deferredPassScheduled));
 assert.equal(qs.parentBodyContinuation,undefined);
});

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,TFile}=require('./runtime.cjs');
const {LibraryExtendedPass}=load('library/LibraryExtendedPass');
const {verifyParentBodyCandidates}=load('library/ParentBodySearch');
const {LibraryRescueStage}=load('library/LibraryRescueStage');
const {completeSearchBundle}=load('library/RetrievalQuality');
const c=(source,terms,cls='nosology')=>({source,terms,class:cls,isMain:true,weight:3,synonyms:[]});
const bundle=(hits=[])=>({note:null,hits,source:hits.length?'library':'none',alternatives:[]});
const hit=(heading,text,path='book.md')=>({filePath:path,noteName:path,heading,text,source:'section'});

test('domain background merge rechecks the live shelf after metadata resolution',async()=>{
 const entry={outlinePath:'book.md',bookName:'book',heading:'Topic',score:10};
 const current={outlinePath:'current.md',bookName:'current',heading:'Current',score:1};
 const cursor={cursorId:'cursor',shelf:[current],currentIndex:0},result={source:'library',cursor};
 const host={intake:{detectDomainsFromConcepts:()=>['medicine']},
  bodyContour:{searchDomainShelfEntries:async()=>[entry]},
  shelfAssembly:{preResolveShelfTranslations:async()=>{cursor.shelf.push({...entry});}},expansionReadyCallbacks:new Set()};
 const ext=new LibraryExtendedPass(host);ext.deferredRoundBoundaryYield=async()=>{};
 ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['book.translations.md'])});
 const count=await ext.runDeferredDomainRound({qs:{se:{}},opts:{},concepts:[c('topic',['topic'])],scoreTokens:[],minHits:5},result);
 assert.equal(count,0);assert.equal(cursor.shelf.filter(row=>row.outlinePath==='book.md').length,1);
 assert.equal(cursor.shelf[cursor.currentIndex],current);
});

test('domain evidence improves an existing source without duplicating or changing selection',async()=>{
 const old={outlinePath:'book.md',bookName:'book',heading:'Topic',score:1,visited:true,retrievalQuality:{status:'partial'}};
 const better={outlinePath:'book.md',bookName:'book',heading:'Topic',score:10,retrievalQuality:{status:'direct'},matchExcerpt:'proof'};
 const cursor={cursorId:'cursor',shelf:[old],currentIndex:0},result={source:'library',cursor};
 const events=[];const host={intake:{detectDomainsFromConcepts:()=>['medicine']},
  bodyContour:{searchDomainShelfEntries:async()=>[better]},shelfAssembly:{preResolveShelfTranslations:async()=>{}},
  expansionReadyCallbacks:new Set([(_cursor,n)=>events.push(n)])};
 const ext=new LibraryExtendedPass(host);ext.deferredRoundBoundaryYield=async()=>{};
 ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['book.translations.md'])});
 const count=await ext.runDeferredDomainRound({qs:{se:{}},opts:{},concepts:[c('topic',['topic'])],scoreTokens:[],minHits:5},result);
 assert.equal(count,0);assert.equal(cursor.shelf.length,1);assert.equal(cursor.shelf[cursor.currentIndex],old);
 assert.equal(old.retrievalQuality.status,'direct');assert.equal(old.matchExcerpt,'proof');assert.equal(old.visited,true);
 assert.deepEqual(events,[0]);
});

test('domain scope resolves identical relative links from each outline before deduplication',async()=>{
 const outlines=new Map(['A','B'].map(p=>[`${p}/outline.md`,new TFile(`${p}/outline.md`)]));
 const resolved=[]; const translated=[];
 const host={domainIndex:{discoverDomainHeadings:async()=>[...outlines.keys()].map(filePath=>({filePath})),getDomainChapters:async()=>[]},
  app:{vault:{getAbstractFileByPath:p=>outlines.get(p),cachedRead:async()=> '[[Book.pdf#page=1]]\n[[Book.pdf#page=9]]'}},
  resolvePdfFileCached:(link,source)=>{resolved.push([link,source]);return new TFile(source.split('/')[0]+'/'+link)},
  pdfHelper:{findTranslationFile:async f=>{translated.push(f.path);return new TFile(f.path+'.translations.md')}}};
 const scope=await new LibraryExtendedPass(host).resolveDomainScope(['test']);
 assert.deepEqual(resolved,[['Book.pdf','A/outline.md'],['Book.pdf','B/outline.md']]);
 assert.deepEqual([...scope.scopeTransPaths].sort(),['A/Book.pdf.translations.md','B/Book.pdf.translations.md']);
 assert.deepEqual(translated,['A/Book.pdf','B/Book.pdf']);
});

test('a rejected scoped hit does not short-circuit the full body search or contaminate it',async()=>{
 const calls=[]; const cs=[c('ГГТ',['GGT','ГГТ'])];
 const host={intake:{queryDomains:()=>['hepatic'],detectDomainsFromConcepts:()=>['hepatic']},
  bodyContour:{tryBodyFallback:async(_cs,_opts,out,_tokens,_qs,scope)=>{
   calls.push(scope); if(scope?.scopeFiles){out.hits.push(hit('Decreased GGT','Decreased GGT.'));out.source='library';return out;}
   assert.equal(out.hits.length,0);out.hits.push(hit('Increased GGT','Increased GGT in serum.','other.md'));out.source='library';return out;
  }}};
 const ext=new LibraryExtendedPass(host);ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['a']),domainOutlineNotes:1});
 const qs={se:{domainPriorityMode:true,domainFastPath:true},roleTelemetry:{tokens:[{token:'повышение'},{token:'ГГТ'}]}};
 const original=bundle();const result=await ext.tryDomainThenBodyFallback(cs,{},original,[],qs);
 assert.equal(calls.length,2);assert.equal(result.hits[0].heading,'Increased GGT');assert.equal(original.hits.length,1);
});

test('disabling domain priority with fast path off searches the full body scope',async()=>{
 const calls=[], concepts=[c('hypovolemia',['hypovolemia'])];
 const ext=new LibraryExtendedPass({intake:{queryDomains:()=>['medicine']},bodyContour:{tryBodyFallback:async(_cs,_opts,out,_tokens,_qs,scope)=>{
  calls.push(scope);out.hits.push(hit('Hypovolemia','Hypovolemia appears here.'));out.source='library';return out;
 }}});
 ext.executeDomainScopedBodySearch=async()=>{throw Error('domain scope must require the fast path');};
 const result=await ext.tryDomainThenBodyFallback(concepts,{},bundle(),[],{se:{domainPriorityMode:false,domainFastPath:false}});
 assert.equal(result.hits.length,1);assert.deepEqual(calls,[undefined]);
});

test('parent body verification honors the effective deferred override and completes when disabled',async()=>{
 const files=new Map(), candidates=[];
 for(let i=0;i<6;i++){const p=`book${i}`;files.set(p+'.pdf.md',new TFile(p+'.pdf.md'));candidates.push({filePath:p,noteName:p,heading:p,headingRaw:p,score:100-i,sectionText:''});}
 let reads=0;const host={plugin:{bodySearchCache:{getDfCorpus:()=>null,peek:()=>null}},
  extractPdfLink:async path=>({linktext:path+'.pdf',page:1}),resolvePdfFileCached:p=>new TFile(p),
  getChapterRange:async()=>({from:1,to:1,verified:true}),pdfHelper:{findTranslationFile:async f=>files.get(f.path+'.md'),
  getAvailablePages:async()=>[1],getTranslationForPages:async(_f,pages)=>{reads++;return new Map(pages.map(p=>[p,'уринарная задержка мочи']))}}};
 const qs={se:{deferredExtendedPass:true},deferredCtx:null};
 const found=await verifyParentBodyCandidates(host,candidates,[c('задержка мочи',['задержка мочи'])],qs,async()=>{}, {deferredExtendedPass:false});
 assert.equal(found.length,6);assert.equal(reads,6);assert.equal(qs.parentBodyContinuation,undefined);
});

test('rescue is reconsidered on repeated queries and preserves accepted aliases on the original query state',async()=>{
 const concepts=[c('зонд',['tube','зонд'],'procedure')];
 const createQs=()=>({se:{rescueEnabled:true,extendedPassMinCandidates:5},resolvedConcepts:concepts,
  roleTelemetry:{tokens:[{token:'носоглоточный',role:'modifier-adj',covered:false},{token:'зонд',role:'head',covered:true}],anchor:{}}});
 let calls=0;const rescue=new LibraryRescueStage({plugin:{},recordRescueOutcome(){}},{llmCall:async()=>{calls++;return JSON.stringify({queries:['nasopharyngeal tube'],aliases:[{source:'носоглоточный',terms:['nasopharyngeal']}]})}});
 const query='носоглоточный зонд'; const firstQs=createQs();
 const initial=completeSearchBundle(bundle([hit('носоглоточный зонд','носоглоточный зонд')]),concepts,firstQs);
 await rescue.maybeRescue(query,{},firstQs,initial,async()=>{throw Error('a direct result must not trigger rescue')});
 assert.equal(calls,0);
 const secondQs=createQs(); const second=await rescue.maybeRescue(query,{},secondQs,bundle(),async opts=>
  completeSearchBundle(bundle([hit('Nasopharyngeal tube','Nasopharyngeal tube')]),concepts,{...secondQs,rescueAliases:opts.rescueAliases}));
 assert.equal(calls,1);assert.equal(second.hits.length,1);assert.deepEqual(secondQs.rescueAliases,{носоглоточный:['nasopharyngeal']});
});

test('an accepted rescue merged into the original bundle retains aliases for subsequent validation',async()=>{
 const concepts=[c('зонд',['tube','зонд'],'procedure')];const qs={se:{rescueEnabled:true,extendedPassMinCandidates:5},resolvedConcepts:concepts,
  roleTelemetry:{tokens:[{token:'носоглоточный',role:'modifier-adj',covered:false},{token:'зонд',role:'head',covered:true}],anchor:{}}};
 const stage=new LibraryRescueStage({plugin:{},recordRescueOutcome(){}},{llmCall:async()=>JSON.stringify({queries:['nasopharyngeal tube'],aliases:[{source:'носоглоточный',terms:['nasopharyngeal']}]})});
 const original=completeSearchBundle(bundle([hit('tube','tube')]),concepts,qs);
 const result=await stage.maybeRescue('носоглоточный зонд',{},qs,original,async opts=>
  completeSearchBundle(bundle([hit('Nasopharyngeal tube','Nasopharyngeal tube','found.md')]),concepts,{...qs,rescueAliases:opts.rescueAliases}));
 assert.deepEqual(qs.rescueAliases,{носоглоточный:['nasopharyngeal']});
 const final=completeSearchBundle(result,concepts,qs);
 assert.ok(final.hits.some(h=>h.filePath==='found.md'&&h.retrievalQuality.status==='direct'));
});

test('a weak scoped result is preserved when full body search has no matches',async()=>{
 const cs=[c('ГГТ',['GGT','ГГТ'])];let calls=0;
 const host={intake:{queryDomains:()=>['hepatic'],detectDomainsFromConcepts:()=>['hepatic']},
  bodyContour:{tryBodyFallback:async(_cs,_opts,out,_tokens,_qs,scope)=>{
   calls++;if(!scope?.scopeFiles)return null;
   out.hits.push(hit('Decreased GGT','Decreased GGT.'));out.source='library';return out;
  }}};
 const ext=new LibraryExtendedPass(host);ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['a']),domainOutlineNotes:1});
 const qs={se:{domainPriorityMode:true,domainFastPath:true},roleTelemetry:{tokens:[{token:'повышение'},{token:'ГГТ'}]}};
 const result=await ext.tryDomainThenBodyFallback(cs,{},bundle(),[],qs);
 assert.equal(calls,2);assert.equal(result.hits[0].heading,'Decreased GGT');
});

test('failed rescue round cannot modify the original alias state',async()=>{
 const concepts=[c('зонд',['tube','зонд'],'procedure')];const qs={se:{rescueEnabled:true,extendedPassMinCandidates:5},resolvedConcepts:concepts,
  roleTelemetry:{tokens:[{token:'носоглоточный',role:'modifier-adj',covered:false},{token:'зонд',role:'head',covered:true}],anchor:{}}};
 const stage=new LibraryRescueStage({plugin:{},recordRescueOutcome(){}},{llmCall:async()=>JSON.stringify({queries:['nasopharyngeal tube'],aliases:[{source:'носоглоточный',terms:['nasopharyngeal']}]})});
 const baseline=completeSearchBundle(bundle([hit('tube','tube')]),concepts,qs);
 const result=await stage.maybeRescue('носоглоточный зонд',{},qs,baseline,async()=>bundle());
 assert.equal(result,baseline);assert.equal(qs.rescueAliases,undefined);
});

test('a broad ancestor title cannot short-circuit domain fallback without local evidence',async()=>{
 const concepts=[c('hypovolemia',['hypovolemia']),c('fluid therapy',['fluid therapy'],'procedure')];let calls=0;
 const host={intake:{queryDomains:()=>['medicine'],detectDomainsFromConcepts:()=>['medicine']},
  bodyContour:{tryBodyFallback:async(_cs,_opts,out,_tokens,_qs,scope)=>{
   calls++;
   if(scope?.scopeFiles){out.hits.push({...hit('Fluid therapy','The catheter was placed.'),headingChain:['Hypovolemia']});out.source='library';return out;}
   out.hits.push(hit('Fluid therapy','Fluid therapy is used for hypovolemia.','other.md'));out.source='library';return out;
  }}};
 const ext=new LibraryExtendedPass(host);ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['a']),domainOutlineNotes:1});
 const result=await ext.tryDomainThenBodyFallback(concepts,{},bundle(),[],{se:{domainPriorityMode:true,domainFastPath:true}});
 assert.equal(calls,2);assert.equal(result.hits[0].filePath,'other.md');
});

test('a structurally verified Markdown section uses the final gate for a scoped direct result',async()=>{
 const concepts=[c('hypovolemia',['hypovolemia']),c('fluid therapy',['fluid therapy'],'procedure')];let calls=0;
 const host={intake:{queryDomains:()=>['medicine'],detectDomainsFromConcepts:()=>['medicine']},
  bodyContour:{tryBodyFallback:async(_cs,_opts,out,_tokens,_qs,scope)=>{
   calls++;
   if(scope?.scopeFiles){out.hits.push({...hit('Fluid therapy','The catheter was placed.'),headingChain:['Hypovolemia'],markdownSectionVerified:true});out.source='library';return out;}
   throw Error('a verified local section should not require a full search');
  }}};
 const ext=new LibraryExtendedPass(host);ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['a']),domainOutlineNotes:1});
 const result=await ext.tryDomainThenBodyFallback(concepts,{},bundle(),[],{se:{domainPriorityMode:true,domainFastPath:true}});
 assert.equal(calls,1);assert.equal(result.hits[0].heading,'Fluid therapy');
 assert.equal(result.hits[0].retrievalQuality,undefined,'quality probing must not mutate the returned hit');
});

test('an outline-only scoped hit cannot hide a valid full body result',async()=>{
 const concepts=[c('hypovolemia',['hypovolemia'])];let calls=0;
 const host={intake:{queryDomains:()=>['medicine'],detectDomainsFromConcepts:()=>['medicine']},
  bodyContour:{tryBodyFallback:async(_cs,_opts,out,_tokens,_qs,scope)=>{
   calls++;
   if(scope?.scopeFiles){out.hits.push(hit('Hypovolemia','- [[A]]\n- [[B]]\n- [[C]]'));out.source='library';return out;}
   out.hits.push(hit('Hypovolemia','Hypovolemia requires prompt treatment.','body.md'));out.source='library';return out;
  }}};
 const ext=new LibraryExtendedPass(host);ext.resolveDomainScope=async()=>({scopeTransPaths:new Set(['a']),domainOutlineNotes:1});
 const result=await ext.tryDomainThenBodyFallback(concepts,{},bundle(),[],{se:{domainPriorityMode:true,domainFastPath:true}});
 assert.equal(calls,2);assert.equal(result.hits[0].filePath,'body.md');
});

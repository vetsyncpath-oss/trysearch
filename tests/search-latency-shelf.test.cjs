const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger,TFile,u,score}=require('./runtime.cjs');
const q=load('library/RetrievalQuality');
const c=(source,terms,cls='nosology',isMain=true)=>({source,terms,class:cls,isMain,weight:1,synonyms:[]});
const concepts=[c('рвота',['vomiting','рвота']),c('хроническая',['chronic','хроническая'],'generic',false)];
const req=q.searchRequirements(concepts);
const entry=(heading,path=heading)=>({outlinePath:path,bookName:path,heading,score:10,
 retrievalQuality:q.assessRetrieval(heading,'',req)});
const hit={filePath:'primary',noteName:'book',heading:'Chronic vomiting',text:'Investigation',pdfName:'book.pdf',pdfPage:1,source:'pdf'};
test('source scope reads metadata only, includes library/linked/tagged sources, and orders domains first',()=>{
 const {librarySourceFiles}=load('library/LibrarySearchScope');
 const paths=['Notes/random.md','Library/general.md','Elsewhere/tagged.md','Elsewhere/linked.md','Library/Templates/no.md','Library/a.translations.md'];
 const files=paths.map(p=>new TFile(p));let reads=0;
 const host={app:{vault:{getMarkdownFiles:()=>files,cachedRead:()=>{reads++;throw Error('unexpected IO');}},metadataCache:{getFileCache:f=>({links:f.path.includes('linked')?[{link:'book.pdf#page=9'}]:[]})}},
  readTagsByPath:p=>p.includes('tagged')?['данные_книги','гастроэнтерология']:[],aliasState:{domainRegistry:new Map([['gastro',{tags:['гастроэнтерология']}]])}};
 assert.deepEqual(librarySourceFiles(host,['gastro']).map(f=>f.path),['Elsewhere/tagged.md','Library/general.md','Elsewhere/linked.md']);assert.equal(reads,0);
});
test('shelf retains more than five ranked partial sources without weakening the primary answer',()=>{
 const b={note:null,hits:[{...hit}],source:'library',alternatives:[]};
 const candidates=Array.from({length:7},(_,i)=>({filePath:'alt'+i,noteName:'book'+i,heading:'Vomiting '+i,score:100-i,queryEvidence:'related',retrievalQuality:q.assessRetrieval('Vomiting '+i,'',req)}));
 q.completeSearchBundle(b,concepts,{shelfCandidates:candidates});
 assert.equal(b.hits.length,1);assert.equal(b.cursor.shelf.length,8);
 assert.equal(b.cursor.shelf[0].heading,hit.heading);
 assert.deepEqual(b.cursor.shelf.slice(1).map(e=>e.outlinePath),['alt0','alt1','alt2','alt3','alt4','alt5','alt6']);
 assert.ok(b.cursor.shelf.slice(1).every(e=>e.retrievalQuality.status==='partial'&&!e.isTopMatch));
 q.completeSearchBundle(b,concepts,{shelfCandidates:candidates});assert.equal(b.cursor.shelf.length,8);
});
test('explicit shelf navigation can open a partial source; automatic answer validation cannot',()=>{
 const make=()=>({note:null,hits:[{...hit,heading:'Vomiting'}],source:'library',cursor:{searchRequirements:req,shelf:[entry('Vomiting','primary')],currentIndex:0}});
 assert.equal(q.validateSearchBundle(make(),[],{}).hits.length,0);
 const opened=q.validateSearchBundle(make(),[],{},{allowPartialHit:true});
 assert.equal(opened.hits.length,1);assert.equal(opened.hits[0].retrievalQuality.status,'partial');
});
test('weak alternatives fill a short shelf without duplicating sources or being labelled as verified',()=>{
 const conflict={...entry('Vomiting'),retrievalQuality:{...entry('Vomiting').retrievalQuality,reason:'species-conflict'}};
 const result=q.selectShelfEntries([entry('Chronic vomiting'),entry('Vomiting'),entry('Vomiting'),entry('Surgery'),conflict],req);
 assert.equal(result.length,3);assert.equal(result[2].heading,'Surgery');assert.equal(result[2].isWeakAlternative,true);
});
test('partial current cursor cannot remain attached to a different direct answer',()=>{
 const b={note:null,hits:[{...hit}],source:'library',cursor:{searchRequirements:req,shelf:[entry('Vomiting','other'),entry(hit.heading,'primary')],currentIndex:0}};
 q.completeSearchBundle(b,concepts,{});
 assert.equal(b.cursor.outlinePath,'primary');assert.equal(b.cursor.shelf[b.cursor.currentIndex].heading,hit.heading);
});
test('one direct answer never triggers LLM rescue merely because the shelf is short',async()=>{
 const {LibraryRescueStage}=load('library/LibraryRescueStage');let calls=0;
 const stage=new LibraryRescueStage({plugin:{},recordRescueOutcome(){}},{llmCall:async()=>{calls++;throw Error('unwanted rescue');}});
 const b={note:null,hits:[{...hit}],source:'library',alternatives:[]};
 const qs={se:{rescueEnabled:true,extendedPassMinCandidates:5},resolvedConcepts:concepts,roleTelemetry:{tokens:[],anchor:{}}};
 q.completeSearchBundle(b,concepts,qs);
 assert.equal(await stage.maybeRescue('хроническая рвота',{},qs,b,async()=>{throw Error('unwanted retrieval');}),b);assert.equal(calls,0);
});
test('ordinary supported candidates avoid a blocking full-body refill',async()=>{
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...load('library/LibraryScoring'),...load('library/SearchEvidence')});
 const p=new C();let calls=0;p.host={extendedPass:{runQueryFallbackChain:async()=>{calls++;throw Error('blocking refill');}}};
 const candidate={filePath:'primary',heading:'Chronic vomiting',score:10,matchKind:'heading',queryEvidence:'topic'};
 const qs={se:{unifiedExtendedPass:true,extendedPassMinCandidates:5,deferredExtendedPass:false}};
 const result=await p.filterAndFallbackCandidates([candidate],concepts,{}, {note:null,hits:[],source:'none'},[],qs);
 assert.equal(result.candidates.length,1);assert.equal(calls,0);assert.equal(qs.shelfCandidates.length,1);
});
test('linear domain scope is applied before file cap and excludes similarly named translations',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],{
  ...u,...score,...load('library/ChapterSearch'),DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:48});
 const p=new C(),seen=[];Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:1,MAX_QUERY_CACHE:32,
  fileTermsCache:new Map(['outside.translations.md','book-long.translations.md','book.translations.md'].map(f=>[f,new Set(['vomiting'])])),
  getBodySearchCache:()=>null,buildFileTermsForCandidates:async()=>{},parseFile:async path=>{seen.push(path);return{pdfPath:path,pages:new Map([[1,{ru:'',en:'Vomiting'}]])};}});
 const result=await p.findRareTerms([concepts[0]],{minConcepts:1,hardConceptIdx:[0],maxFilesToScan:1,scopeFiles:['book.translations.md']});
 assert.equal(result.length,1);assert.deepEqual(seen,['book.translations.md']);
});
test('a conflicting species in text is not bypassed by an empty synthetic passage',()=>{
 const requirements=q.searchRequirements([c('vomiting',['vomiting']),c('кошка',['cat'],'species',false)]);
 assert.equal(q.assessRetrieval('Vomiting','Treatment in horses',requirements).reason,'species-conflict');
});
test('cold L1 builds vocabulary only inside the requested domain before spending its budget',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['buildFileTermsForCandidates'],{
  ...u,DebugLogger,TFile,LINEAR_L1_MAX_FILES_DEFAULT:48,internToken:(_v,t)=>t});
 const p=new C(),reads=[];Object.assign(p,{fileTermsGen:1,fileTermsCache:new Map(),fileHashes:new Map(),tokenVocabulary:new Map(),
  getAllTransPaths:()=>['outside.translations.md','book.translations.md'],
  app:{vault:{getAbstractFileByPath:path=>new TFile(path),cachedRead:async file=>{reads.push(file.path);return 'vomiting';}}},
  parsePages:()=>new Map([[1,{ru:'',en:'vomiting'}]])});
 await p.buildFileTermsForCandidates([concepts[0]],1,['book.translations.md']);
 assert.deepEqual(reads,['book.translations.md']);assert.ok(p.fileTermsCache.has('book.translations.md'));
});
test('cooperative vocabulary parsing is reused by the page scan',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',
  ['buildFileTermsForCandidates','parsePagesCooperatively','hashContentCooperatively','parsePageSection','parseFile','parseFileInner'],
  {...u,DebugLogger,TFile,LINEAR_L1_MAX_FILES_DEFAULT:48,internToken:(_v,t)=>t});
 const p=new C(),file=new TFile('book.translations.md');let reads=0,yields=0;
 const content=Array.from({length:12},(_,i)=>`## Page ${i+1}\nСтраница ${i+1}: vomiting`).join('\n');
 Object.assign(p,{fileTermsGen:1,fileTermsCache:new Map(),fileHashes:new Map(),tokenVocabulary:new Map(),
  parsedPagesCache:new Map(),cacheOrder:[],MAX_PARSED_CACHE:10,inflightParses:new Map(),
  getAllTransPaths:()=>[file.path],extractPdfPath:()=> 'book.pdf',
  app:{vault:{getAbstractFileByPath:()=>file,cachedRead:async()=>{reads++;return content;}}}});
 const execution={check(){},needsYield:()=>true,yield:async()=>{yields++;}};
 await p.buildFileTermsForCandidates([concepts[0]],1,[file.path],execution);
 const parsed=await p.parseFile(file.path);
 assert.equal(reads,1);assert.equal(parsed.pages.size,12);assert.ok(yields>=12);
});
test('cooperative hashing preserves cyrb53 across Unicode boundaries and can stop on invalidation',async()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['hashContentCooperatively'],u),p=new C();
 const text='a'.repeat(65535)+'😀'+'Ж'.repeat(150000);
 let yields=0;
 const execution={check(){},needsYield:()=>true,yield:async()=>{yields++;}};
 assert.equal(await p.hashContentCooperatively(text,execution),u.cyrb53(text));assert.ok(yields>=2);
 let current=true;
 const stale={check(){},needsYield:()=>true,yield:async()=>{current=false;}};
 assert.equal(await p.hashContentCooperatively(text,stale,()=>current),null);
});
test('terminal fallback reads only library sources and stops at its candidate budget',async()=>{
 const C=methodClass('library/LibraryObsidianFallback.ts','LibraryObsidianFallback',['obsidianScanMarkdownFiles'],{...u,DebugLogger});
 const p=new C(),reads=[],files=[new TFile('Private/diary.md'),...Array.from({length:25},(_,i)=>new TFile('Library/'+i+'.md'))];
 p.host={app:{vault:{getMarkdownFiles:()=>files,cachedRead:async f=>{reads.push(f.path);return '# Chronic vomiting\n\nDiagnostic investigation.';}}},readTagsByPath:()=>[]};
 const result=await p.obsidianScanMarkdownFiles(concepts);
 assert.equal(result.length,20);assert.equal(reads.length,20);assert.ok(reads.every(p=>p.startsWith('Library/')));
});

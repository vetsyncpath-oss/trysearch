const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,load,DebugLogger,TFile,u}=require('./runtime.cjs');
const q=load('library/RetrievalQuality'),scoring=load('library/LibraryScoring'),evidence=load('library/SearchEvidence');
const concept={source:'needle',terms:['needle'],class:'nosology',isMain:true,weight:1,synonyms:[]};
const candidate=path=>({filePath:path,noteName:path,heading:'needle',headingRaw:'needle',score:10,matchKind:'heading',queryEvidence:'topic'});

test('candidates outside a forced book cannot suppress recovery for the requested book',async()=>{
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...scoring,...evidence});
 const p=new C(),qs={se:{unifiedExtendedPass:true,extendedPassMinCandidates:5},shelfCandidates:[candidate('other.md')]};let calls=0;
 p.host={extendedPass:{runQueryFallbackChain:async()=>{calls++;return{extendedCandidates:[],bodyBundle:null};}}};
 const result=await p.filterAndFallbackCandidates([candidate('other.md')],[concept],{forceBook:'wanted.md'},{note:null,hits:[],source:'none'},[],qs);
 assert.equal(calls,1);assert.deepEqual(result.candidates,[]);assert.deepEqual(qs.shelfCandidates,[]);
});

test('deep selection only receives candidates from the forced book',async()=>{
 const C=methodClass('library/LibraryDeepSearch.ts','LibraryDeepSearch',['gatherDeep'],{DebugLogger,TFile});
 const p=new C(),bundle={note:null,hits:[],source:'none'};let paths=[];
 p.deepScoreCandidates=state=>{paths=state.candidates.map(x=>x.filePath);};
 p.deepFindPdfLink=async()=>bundle;
 await p.gatherDeep('needle',{forceBook:'wanted.md'},[candidate('other.md'),candidate('wanted.md')],[],[],bundle,[concept],{se:{}});
 assert.deepEqual(paths,['wanted.md']);
});

test('shelf finalization cannot restore an outside candidate or supplementary hit',()=>{
 const hit=path=>({filePath:path,noteName:path,heading:'needle',text:'needle',source:'section'});
 const bundle={note:null,source:'library',hits:[hit('wanted.md')],alternatives:[]};
 const qs={forceBook:'wanted.md',shelfCandidates:[candidate('other.md')],supplementalBundle:{note:null,source:'library',hits:[hit('other.md')],alternatives:[]}};
 const result=q.completeSearchBundle(bundle,[concept],qs);
 assert.deepEqual(result.hits.map(h=>h.filePath),['wanted.md']);
 assert.deepEqual(result.cursor.shelf.map(e=>e.outlinePath),['wanted.md']);
});

test('a forced book cannot restore an outside partial hit or keep an empty library status',()=>{
 const constraints=[concept,{source:'kidney',terms:['kidney'],class:'anatomy',isMain:false,weight:1,synonyms:[]}];
 const partial={filePath:'other.md',noteName:'other',heading:'needle',text:'needle',source:'section',
  retrievalQuality:{status:'partial',matched:['needle'],missing:['kidney'],weak:[],topicAligned:true,reason:'missing-required-concepts',evidence:'needle'}};
 const result=q.completeSearchBundle({source:'library',hits:[partial]},constraints,{forceBook:'wanted.md'});
 assert.equal(result.hits.length,0);assert.equal(result.source,'none');
 const empty=q.validateSearchBundle({source:'library',hits:[partial]},[],{forceBook:'wanted.md'});
 assert.equal(empty.hits.length,0);assert.equal(empty.source,'none');
});

test('body fallback resolves and searches only translations linked by the forced outline',async()=>{
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',
  ['tryDomainThenBodyFallback','resolveForcedBookTranslations'],{DebugLogger,TFile,isLowConfidenceMainAnchor:()=>false});
 const p=new C(),outline=new TFile('wanted.md'),pdf=new TFile('dir/book.pdf');let scope;
 p.host={app:{vault:{getAbstractFileByPath:path=>path===outline.path?outline:null,cachedRead:async()=> '[[dir/book.pdf#page=1]]'}},
  resolvePdfFileCached:()=>pdf,pdfHelper:{findTranslationFile:async()=>new TFile('dir/book.translations.md')},
  bodyContour:{tryBodyFallback:async(_cs,_opts,_bundle,_tokens,_qs,s)=>{scope=s;return null;}},intake:{queryDomains:()=>['heart']}};
 await p.tryDomainThenBodyFallback([concept],{forceBook:'wanted.md'},{note:null,hits:[],source:'none'},[],{se:{domainPriorityMode:true}});
 assert.deepEqual(scope.scopeFiles,['dir/book.translations.md']);
});

test('terminal markdown fallback honors the forced outline',async()=>{
 const files=[new TFile('Library/other.md'),new TFile('Library/wanted.md')],reads=[];
 const C=methodClass('library/LibraryObsidianFallback.ts','LibraryObsidianFallback',['obsidianScanMarkdownFiles'],
  {...u,DebugLogger,librarySourceFiles:()=>files});
 const p=new C();p.host={app:{vault:{cachedRead:async f=>{reads.push(f.path);return '# needle\n\nneedle in source';}}}};
 const found=await p.obsidianScanMarkdownFiles([concept],{se:{}},'Library/wanted.md');
 assert.deepEqual(reads,['Library/wanted.md']);assert.equal(found[0].file.path,'Library/wanted.md');
});

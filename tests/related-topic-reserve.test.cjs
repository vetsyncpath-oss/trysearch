const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const {isRelatedNeoplasmHeading}=load('library/RelatedTopic');
const {selectShelfEntries,completeSearchBundle}=load('library/RetrievalQuality');
const concepts=[
 {source:'аденома гепатоидной железы',isMain:true,class:'nosology',terms:['аденома гепатоидной железы','hepatoid gland adenoma','perianal adenoma'],parents:['опухоль','гепатоидная железа']},
 {source:'гепатоидная железа',class:'anatomy',terms:['гепатоидная железа','perianal gland','hepatoid gland','перианальная железа'],isImplicit:true}
];
const heading='Perianal Gland Tumors';
test('related heading needs specific anatomy and a neoplasm topic in the real heading context',()=>{
 assert.equal(isRelatedNeoplasmHeading(heading,[],concepts),true);
 assert.equal(isRelatedNeoplasmHeading('Образования перианальных желез',[],concepts),true);
 assert.equal(isRelatedNeoplasmHeading('Perianal gland anatomy',[],concepts),false);
 assert.equal(isRelatedNeoplasmHeading('Tumors of the skin',[],concepts),false);
 assert.equal(isRelatedNeoplasmHeading('Tumors',['Perianal gland'],concepts),true);
 assert.equal(isRelatedNeoplasmHeading('Pituitary tumors',[],concepts),false);
 assert.equal(isRelatedNeoplasmHeading('Инфекционные болезни',[],concepts),false);
});
test('related topic remains on shelf beyond five supported results and never becomes a primary hit',()=>{
 const direct=Array.from({length:5},(_,i)=>({outlinePath:'b'+i,heading:'Confirmed '+i,score:50,retrievalQuality:{status:'direct',matched:['a'],missing:[],weak:[],reason:'local-source-evidence',topicAligned:true,evidence:'a'}}));
 const related={outlinePath:'related',heading,score:1,relatedTopic:true,needsSourceCheck:true,retrievalQuality:{status:'unverified',matched:[],missing:['a'],weak:[],reason:'related-heading',topicAligned:false,evidence:''}};
 const shelf=selectShelfEntries([...direct,related],[]);
 assert.equal(shelf.length,6);
 assert.equal(shelf.at(-1),related);
 assert.equal(related.isWeakAlternative,true);
 assert.equal(related.isTopMatch,false);
});
test('related reservation survives assembling a real cursor with five entries',()=>{
 const q={status:'direct',matched:['аденома гепатоидной железы'],missing:[],weak:[],reason:'local-source-evidence',topicAligned:true,evidence:'аденома гепатоидной железы'};
 const cursor={cursorId:'c',shelfOnly:false,currentIndex:0,shelf:[{outlinePath:'book',bookName:'book',heading:'аденома гепатоидной железы',score:100,retrievalQuality:q}]};
 const bundle={source:'library',note:null,alternatives:[],hits:[{filePath:'book',heading:'аденома гепатоидной железы',noteName:'book',text:'аденома гепатоидной железы',source:'pdf',retrievalQuality:q}],cursor};
 const related={filePath:'other',noteName:'other',heading,headingRaw:heading,score:20,relatedTopic:true,sectionText:'',queryEvidence:'related',retrievalQuality:{status:'unverified',matched:[],missing:['аденома гепатоидной железы'],weak:[],reason:'related-heading',topicAligned:false,evidence:''}};
 const result=completeSearchBundle(bundle,concepts,{shelfCandidates:[related]});
 const entry=result.cursor.shelf.find(e=>e.outlinePath==='other');
 assert.ok(entry);
 assert.equal(entry.relatedTopic,true);
 assert.equal(entry.isWeakAlternative,true);
 assert.equal(entry.needsSourceCheck,true);
 assert.equal(result.hits.length,1);
});
test('parent round reserves a relevant heading without replacing current proof of the same chapter',async()=>{
 const {methodClass,DebugLogger,u,planner}=require('./runtime.cjs');
 const {SearchExecution}=load('library/SearchExecution');
 const scoring=load('library/LibraryScoring');
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeParentsConceptRound'],{
  DebugLogger,...u,...scoring,...planner, isMainConcept:c=>c.isMain===true,
  buildParentRoundConcepts:()=>({parentConcepts:[concepts[1]],parentNames:['гепатоидная железа'],sourceConcepts:[concepts[0].source]})
 });
 const p=new C();
 const chapter=(path)=>({filePath:path,noteName:path,heading,headingRaw:heading,sectionText:'',score:30,bookPrior:0,chapterEvidence:0,matchKind:'heading'});
 const currentProof={...chapter('proven'),retrievalQuality:{status:'direct',matched:['аденома'],missing:[],weak:[],reason:'local-source-evidence',topicAligned:true,evidence:'аденома'}};
 const qs={se:{},shelfCandidates:[currentProof],execution:new SearchExecution(),resolvedConcepts:concepts};
 p.host={plugin:{},libraryApi:()=>({}),cascade:{executeMultiPassSearch:async()=>({results:[{}]})},collector:{collectCandidates:async()=>[chapter('proven'),chapter('new')]}};
 p.verifyParentBodies=async()=>null;
 await p.executeParentsConceptRound(concepts,{},[],null,qs);
 assert.equal(qs.shelfCandidates.find(c=>c.filePath==='proven'),currentProof);
 assert.equal(qs.shelfCandidates.find(c=>c.filePath==='new').relatedTopic,true);
 assert.equal(qs.shelfCandidates.find(c=>c.filePath==='new').retrievalQuality.reason,'related-heading');
});


test('related neoplasm routes are verified before other anatomy routes in the same tier', () => {
 const {parentBodyCandidates}=load('library/ParentBodySearch');
 const anatomy={filePath:'book.md',heading:'Perianal gland anatomy',parentRoutePriority:1,score:300};
 const related={filePath:'book.md',heading:'Perianal Gland Tumors',parentRoutePriority:1,relatedTopic:true,score:100};
 const exact={filePath:'book.md',heading:'Perianal Adenoma',parentRoutePriority:2,score:1};
 assert.deepEqual(parentBodyCandidates([anatomy,related,exact]),[exact,related,anatomy]);
});
test('background continuation publishes related heading even without confirmed parents',async()=>{
 const {SearchExecution}=load('library/SearchExecution');
 const {LibraryExtendedPass}=load('library/LibraryExtendedPass');
 const related={filePath:'other',noteName:'other',heading,headingRaw:heading,score:20,relatedTopic:true,sectionText:'',queryEvidence:'related',retrievalQuality:{status:'unverified',matched:[],missing:['аденома'],weak:[],reason:'related-heading',topicAligned:false,evidence:''}};
 const qs={se:{topicsPass:false},shelfCandidates:[related],execution:new SearchExecution(),parentBodyContinuation:{resume:async()=>null,hasPending:()=>true}};
 const cursor={cursorId:'c',shelf:[],currentIndex:-1};
 const bundle={source:'library',cursor};
 const callbacks=[];
 const pass=new LibraryExtendedPass({shelfAssembly:{preResolveShelfTranslations:async()=>{}},expansionReadyCallbacks:new Set([(_cursor,n)=>callbacks.push(n)])});
 const added=await pass.runDeferredExtendedPass({concepts,opts:{},scoreTokens:[],qs,minHits:5},bundle);
 assert.equal(added,1);
 assert.equal(cursor.shelf[0].relatedTopic,true);
 assert.equal(cursor.shelf[0].needsSourceCheck,true);
 assert.deepEqual(callbacks,[1]);
});
test('early specific retrieval returns proof and continues to full parent union',async()=>{
 const {SearchExecution}=load('library/SearchExecution');
 const {LibraryExtendedPass}=load('library/LibraryExtendedPass');
 const calls=[];
 const scoped={filePath:'first',noteName:'first',heading,headingRaw:heading,sectionText:'',score:40,bookPrior:0,chapterEvidence:0,matchKind:'heading'};
 const qs={se:{deferredExtendedPass:true},execution:new SearchExecution(),exhaustiveCoverage:true};
 const pass=new LibraryExtendedPass({plugin:{},collector:{collectCandidates:async(rows)=>{calls.push(['collect',rows]);return [scoped];}}});
 const api={searchByTerms:async terms=>{calls.push(['specific',terms]);return [
  {filePath:'first',matches:[{kind:'heading',label:heading}]},
  {filePath:'noise',matches:[{kind:'heading',label:'Tumors of the skin'}]}
 ];}};
 let remaining=true;
 pass.verifyParentBodies=async(_c,_concepts,original)=>{
  original.parentBodyContinuation={resume:async()=>{remaining=false;calls.push(['resume-specific']);return null;},hasPending:()=>remaining};
  return [scoped];
 };
 pass.executeParentsConceptRound=async(_concepts,opts,_terms,_trace,state)=>{
  assert.equal(opts.backgroundParentPass,true);
  calls.push(['broad']);
  state.parentBodyContinuation={resume:async()=>null,hasPending:()=>false};
  return [{...scoped,filePath:'broad'}];
 };
 const parents=[concepts[1]];
 const early=await pass.executeSpecificParentFirst(api,parents,['гепатоидная железа'],concepts,{},[],null,qs);
 assert.equal(early[0],scoped);
 assert.equal(calls[1][1].length,1);
 assert.equal(qs.parentBodyContinuation.hasPending(),true);
 assert.equal(await qs.parentBodyContinuation.resume({execution:qs.execution}),null);
 const broad=await qs.parentBodyContinuation.resume({execution:qs.execution});
 assert.equal(broad[0].filePath,'broad');
 assert.equal(qs.parentBodyContinuation.hasPending(),false);
 assert.deepEqual(calls.map(c=>c[0]),['specific','collect','resume-specific','broad']);
});
test('an unconfirmed early wave preserves the original continuation and falls through',async()=>{
 const {SearchExecution}=load('library/SearchExecution');
 const {LibraryExtendedPass}=load('library/LibraryExtendedPass');
 const scoped={filePath:'first',noteName:'first',heading,headingRaw:heading,sectionText:'',score:40,bookPrior:0,chapterEvidence:0,matchKind:'heading'};
 const existing={resume:async()=>null,hasPending:()=>true};
 const qs={se:{},execution:new SearchExecution(),parentBodyContinuation:existing};
 const pass=new LibraryExtendedPass({plugin:{},collector:{collectCandidates:async()=>[scoped]}});
 const api={searchByTerms:async()=>[{filePath:'first',matches:[{kind:'heading',label:heading}]}]};
 pass.verifyParentBodies=async(_c,_concepts,state)=>{state.parentBodyContinuation={hasPending:()=>true};state.searchIncomplete={reason:'parent-incomplete',total:2,remaining:2};return null;};
 const found=await pass.executeSpecificParentFirst(api,[concepts[1]],['гепатоидная железа'],concepts,{},[],null,qs);
 assert.equal(found,null);
 assert.equal(qs.parentBodyContinuation,existing);
 assert.equal(qs.searchIncomplete,undefined);
 assert.equal(qs.shelfCandidates[0].relatedTopic,true);
 assert.equal(qs.shelfCandidates[0].retrievalQuality.reason,'related-heading');
});
test('cancelling a pending specific provider stops the early wave',async()=>{
 const {SearchExecution,SearchCancelledError}=load('library/SearchExecution');
 const {LibraryExtendedPass}=load('library/LibraryExtendedPass');
 let release;
 const blocked=new Promise(resolve=>{release=resolve;});
 const qs={se:{},execution:new SearchExecution()};
 const pass=new LibraryExtendedPass({plugin:{}});
 const api={searchByTerms:()=>blocked};
 const pending=pass.executeSpecificParentFirst(api,[concepts[1]],['гепатоидная железа'],concepts,{},[],null,qs);
 const rejected=assert.rejects(pending,SearchCancelledError);
 qs.execution.cancel();
 await rejected;
 release([]);
});
test('comparison and explicit synchronous modes always use the normal parent round',async()=>{
 const {methodClass,DebugLogger,u,planner}=require('./runtime.cjs');
 const scoring=load('library/LibraryScoring');
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeParentsConceptRound'],{
  DebugLogger,...u,...scoring,...planner,isMainConcept:c=>c.isMain===true,
  buildParentRoundConcepts:()=>({parentConcepts:[concepts[1]],parentNames:['гепатоидная железа'],sourceConcepts:[concepts[0].source]})
 });
 for(const [opts,parentBodyFullPass] of [[{},true],[{deferredExtendedPass:false},false]]){
  const p=new C();let early=0, broad=0;
  p.executeSpecificParentFirst=async()=>{early++;return [];};
  p.host={plugin:{},libraryApi:()=>({searchByTerms:async()=>[]}),cascade:{executeMultiPassSearch:async()=>{broad++;return {results:[]};}}};
  await p.executeParentsConceptRound(concepts,opts,[],null,{se:{},exhaustiveCoverage:true,parentBodyFullPass});
  assert.equal(early,0);
  assert.equal(broad,1);
 }
});

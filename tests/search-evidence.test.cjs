const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,planner,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const evidence=load('library/SearchEvidence');
const main={source:'острая задержка мочи',terms:['острая задержка мочи','acute urinary retention','aur','задержка мочи','ишурия'],abbreviations:['aur'],class:'nosology',isMain:true,weight:3,synonyms:['задержка мочи','ишурия'],parents:['мочевой пузырь','уретра','мочеиспускание','обструкция']};
const parents=main.parents.map(source=>({source,terms:[source],class:'anatomy',isMain:false,weight:2,synonyms:[]}));
test('abbreviations and short aliases require entire alphanumeric tokens',()=>{
 for(const t of ['aureus','auricular','aural','AUR2','2AUR','x_AUR','AUR_2'])assert.equal(u.searchAliasCount(t,'aur',['aur']),0,t);
 for(const t of ['AUR','(AUR)','AUR,','aur','AUR-associated'])assert.equal(u.searchAliasCount(t,'aur',['aur']),1,t);
 assert.equal(u.searchAliasCount('RETICULOCYTES','RETICULOCYTE',['reticulocyte']),0);
 assert.equal(u.searchAliasCount('reticulocytes','reticulocyte'),1);
 assert.deepEqual(u.abbreviationAliases(['AUR','acute urinary retention','ПЦР','T4','aur']),['aur','пцр','t4']);
});
test('dictionary loading and concept construction preserve abbreviation identity',async()=>{
 const dict=load('library/LibraryAliasDictionary'),state=dict.createEmptyAliasState(),file=new TFile('dictionary.json');
 const data={diseases:{[main.source]:{aliases:['acute urinary retention','AUR'],synonyms:main.synonyms,class:'nosology',domain:'nephrology',parents:main.parents}},legacy:{'пробный термин':['XYZ']},explicit:{'контрольный термин':{aliases:['CATS'],abbreviations:[]},'другой термин':{aliases:['IgG'],abbreviations:['IgG']}}};
 await dict.loadTranslationsFile({vault:{getAbstractFileByPath:()=>file,read:async()=>JSON.stringify(data)}},file.path,state);
 assert.deepEqual(state.aliasMetadata.get(main.source).abbreviations,['aur']);
 assert.deepEqual(state.aliasMetadata.get('пробный термин').abbreviations,['xyz']);
 assert.deepEqual(state.aliasMetadata.get('контрольный термин').abbreviations,[]);
 assert.deepEqual(state.aliasMetadata.get('другой термин').abbreviations,['igg']);
 const concepts=await load('concepts/ConceptBuilder').buildConcepts(main.source,state,undefined,undefined,{useVaultContext:false,useIntentResolver:false});
 const c=concepts.find(c=>c.source===main.source);assert.ok(c);assert.ok(c.abbreviations.includes('aur'));assert.deepEqual(c.parents,main.parents);
});
test('actual collector rejects AUR substring noise before scoring',()=>{
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['collectBuildOneCandidate'],{DebugLogger,TFile,...evidence,...u});
 const p=new C();p.host={};
 for(const heading of ['Auricular tumors','Aural surgery','Staphylococcus aureus']){
  const result=p.collectBuildOneCandidate({filePath:'ear.md',noteName:heading},{kind:'heading',label:heading},[],[],[main],1,false,[],new Map(),()=>[],[],[],{se:{}});
  assert.equal(result,null);
 }
});
test('provider evidence distinguishes a topic, incidental mention and acronym',()=>{
 assert.equal(evidence.inspectSearchEvidence([{field:'heading',text:'AUR',topic:true}],[main]).queryEvidence,'abbreviation');
 assert.equal(evidence.inspectSearchEvidence([{field:'heading',text:'Задержка мочи',topic:true}],[main]).queryEvidence,'topic');
 assert.equal(evidence.inspectSearchEvidence([{field:'body',text:'Побочные эффекты: задержка мочи'}],[main]).queryEvidence,'mention');
 assert.equal(evidence.inspectSearchEvidence([{field:'heading',text:'Кожа [[acute urinary retention.pdf#page=1]]',topic:true}],[main]).queryEvidence,'unverified');
});
test('parent retrieval repairs a stale plan even when noisy provider returns 18 entries',async()=>{
 const C=methodClass('library/LibraryCascadeSearch.ts','LibraryCascadeSearch',['executeLibrarySearch','executeMultiPassSearch'],{DebugLogger,isMainConcept:c=>c.isMain===true,ANATOMY_INDICATORS:new Set(),...planner});
 const p=new C();p.host={DEFAULT_MAX_HITS:10};const original=planner.buildSearchPlan([main],null);let sent=[];
 await p.executeMultiPassSearch({searchByTerms:async terms=>{sent=terms;return Array.from({length:18},()=>({}));}},null,[],[],[],{},[...parents,main],main.parents.join(' '),{plan:original,parentRoundConcepts:parents});
 for(const name of main.parents)assert.ok(sent.includes(name),name);
 assert.equal(original.R.length,1);
});
test('zero supported topics trigger synchronous recovery despite 14 weak entries',()=>{
 const weak=Array.from({length:14},()=>({score:100,queryEvidence:'mention'}));
 const trigger=load('library/LibraryScoring').resolveExtendedPassTrigger({deferredEnabled:true,candidatesCount:evidence.supportedResultCount(weak),minCandidates:5,conceptsCount:1,forceLibraryMode:false,extendedPassTried:false});
 assert.equal(trigger,'sync-chain');assert.equal(evidence.supportedResultCount([...weak,{parentCandidate:true}]),0);
});
test('deferred expansion is not cancelled by a large incidental body shelf',()=>{
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['maybeLaunchDeferredExtendedPass'],{DebugLogger,supportedResultCount:evidence.supportedResultCount,DEFERRED_PASS_START_DELAY_MS:1,scheduleSearchTask:()=>scheduled++});
 const p=new C();let scheduled=0;p.scheduleDeferredPassStart=()=>scheduled++;
 const qs={deferredCtx:{minHits:5},extendedPassTried:false};
 p.maybeLaunchDeferredExtendedPass(qs,{source:'library',cursor:{shelf:Array.from({length:14},()=>({queryEvidence:'mention'}))}});
 assert.equal(scheduled,1);
});
test('domain bonus survives concentration aggregation and preserves CD payload',()=>{
 const cd=load('library/LibraryBodySearchScoring');const raw=cd.chapterAggregateG(1.026,2);
 assert.equal(evidence.domainAdjustedConcentration(raw,true),raw*1.25);
 assert.equal(evidence.domainAdjustedConcentration(raw,false),raw);
 assert.ok(evidence.domainAdjustedConcentration(raw,true)>raw*1.1);
});
function collectorFixture(){
 const {LibraryCandidateCollector}=load('library/LibraryCandidateCollector');
 const host={computeBookPrior:()=>0,plugin:{settings:{}},chapterMap:{buildHeadingChain:()=>[]}};
 const p=new LibraryCandidateCollector(host);
 const qs={se:{perConceptEvidence:true},orderUnits:[],uncoveredTokens:[],wordSequence:[],parentRoundConcepts:parents};
 const items=[...parents,main],tokens=items.flatMap(c=>c.terms);
 const build=(heading,state=qs)=>p.collectBuildOneCandidate({filePath:'nephrology.md',noteName:'Nephrology'},{kind:'heading',label:heading},tokens,[],items,1,false,[],new Map(),()=>[],[],[],state);
 return{p,qs,items,build};
}
test('parent combination is retained only as a related retrieval candidate',()=>{
 const {p,qs,items,build}=collectorFixture();
 const c=build('Обструкция уретры');assert.ok(c);
 const kept=p.collectCoverageFilter([c],items,false,qs);
 assert.equal(kept.length,1);assert.equal(kept[0].parentCandidate,true);assert.equal(kept[0].queryEvidence,'related');
 const original={...qs,parentRoundConcepts:undefined};
 assert.equal(p.collectCoverageFilter([build('Обструкция уретры',original)],items,false,original).length,0);
 assert.equal(p.collectCoverageFilter([build('Уретра')],items,false,qs).length,1);
});
test('parent round isolates its plan and retrieves parents without repeating noisy acronym',async()=>{
 const scoring=load('library/LibraryScoring');
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeParentsConceptRound','verifyParentBodies'],{...load('library/ParentBodySearch'),DebugLogger,...u,...scoring,...planner,isMainConcept:c=>c.isMain===true,buildParentRoundConcepts:()=>({parentConcepts:parents,parentNames:main.parents,sourceConcepts:[main.source]})});
 const p=new C(),original={se:{},plan:planner.buildSearchPlan([main],null),deferredCtx:null};
 const {p:collector,build}=collectorFixture();let round;
 p.deferredRoundBoundaryYield=async()=>{};
 p.host={libraryApi:()=>({}),cascade:{executeMultiPassSearch:async(api,note,tokens,aliases,terms,opts,items,input,qs)=>{round=qs;assert.notEqual(qs,original);assert.equal(items.length,4);assert.ok(!qs.plan.phase1SearchTerms.includes('aur'));return{results:[{}]};}},collector:{collectCandidates:async(results,tokens,tags,items,wBook,force,qs)=>collector.collectCoverageFilter([build('Уретра')],items,false,{...qs,orderUnits:[],uncoveredTokens:[]})}};
 Object.assign(p.host,{extractPdfLink:async()=>({linktext:'book.pdf',page:1}),resolvePdfFileCached:()=>new TFile('book.pdf'),getChapterRange:async()=>({from:1,to:1,verified:true}),pdfHelper:{findTranslationFile:async()=>new TFile('book.translations.md'),getAvailablePages:async()=>[1],getTranslationForPages:async()=>new Map([[1,'острая задержка мочи']])}});
 const kept=await p.executeParentsConceptRound([main],{},main.terms,null,original);
 assert.equal(kept.length,1);assert.equal(kept[0].parentCandidate,true);assert.equal(original.plan.R.length,1);assert.equal(original.parentRoundConcepts,undefined);assert.equal(round.plan.R.length,4);
});
test('a failed parent provider round reports incomplete original query coverage',async()=>{
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeParentsConceptRound'],{
  DebugLogger,...u,...planner,isMainConcept:c=>c.isMain===true,
  buildParentRoundConcepts:()=>({parentConcepts:parents,parentNames:main.parents,sourceConcepts:[main.source]})});
 const p=new C(),original={se:{},deferredCtx:null};
 p.host={plugin:{},libraryApi:()=>({}),cascade:{executeMultiPassSearch:async()=>({results:[],searchFailed:true})}};
 assert.equal(await p.executeParentsConceptRound([main],{},[],null,original),null);
 assert.deepEqual(original.searchIncomplete,{reason:'provider-error',total:1,remaining:1});
});
test('frontmatter aliases need actual source evidence; genuine metadata matches survive',()=>{
 const {p,qs}=collectorFixture(),file=new TFile('note.md');
 p.host.app={vault:{getAbstractFileByPath:()=>file},metadataCache:{getFileCache:()=>({frontmatter:{aliases:['acute urinary retention']}})}};
 const build=()=>p.collectBuildOneCandidate({filePath:file.path,noteName:'Emergency urology'},{kind:'frontmatter',label:'metadata'},main.terms,[],[main],1,false,[],new Map(),()=>[],[],[],qs);
 const real=build();assert.ok(real);assert.equal(real.queryEvidence,'mention');assert.ok(real.aliasEvidence.some(m=>m.field==='frontmatter'));
 p.host.app.metadataCache.getFileCache=()=>({frontmatter:{aliases:['aureus']}});
 assert.equal(build(),null);
});
test('confirmed parent recovery replaces an unsupported primary pool despite normalized scores',async()=>{
 const {p,qs}=collectorFixture();
 const weak={filePath:'drug.md',heading:'Drug adverse effects',score:100,queryEvidence:'mention',matchKind:'body'};
 const recovered={filePath:'kidney.md',heading:'Обструкция уретры',score:12,parentCandidate:true,originalBodyEvidence:{status:'confirmed',current:()=>true},queryEvidence:'mention',matchKind:'heading'};
 let calls=0;p.host.extendedPass={runQueryFallbackChain:async()=>{calls++;return{extendedCandidates:[recovered],bodyBundle:null};}};
 qs.se={unifiedExtendedPass:true,extendedPassMinCandidates:5,deferredExtendedPass:true};
 const result=await p.filterAndFallbackCandidates([weak],[main],{deepMode:true},{},main.terms,qs);
 assert.equal(calls,1);assert.deepEqual(result.candidates,[recovered]);assert.equal(qs.deferredCtx,undefined);
});
test('sufficient topic shelf still cancels unnecessary deferred work',()=>{
 let scheduled=0;
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['maybeLaunchDeferredExtendedPass'],{DebugLogger,supportedResultCount:evidence.supportedResultCount,DEFERRED_PASS_START_DELAY_MS:1,scheduleSearchTask:()=>scheduled++});
 new C().maybeLaunchDeferredExtendedPass({deferredCtx:{minHits:5}},{source:'library',cursor:{shelf:Array.from({length:5},()=>({queryEvidence:'topic'}))}});
 assert.equal(scheduled,0);
});
test('failed statistics provider does not break a new round plan',()=>{
 const plan=planner.buildSearchPlanFromProvider(parents,()=>{throw new Error('index unavailable');});
 assert.equal(plan.coldStart,true);assert.equal(plan.R.length,4);
});

test('coverage and concentration use exact acronym rules and preserve TF caps',()=>{
 const c={...main,terms:['RETICULOCYTE'],abbreviations:['reticulocyte']};
 assert.equal(u.checkConceptsCoverage('reticulocytes',[c]).matchedConcepts,0);
 assert.equal(load('library/LibraryBodySearchScoring').concentrationPageScore('reticulocytes',[c]).cd,0);
 assert.equal(u.searchAliasCount('AUR '.repeat(60),'aur',['aur']),25);
 assert.equal(u.searchAliasCount('AUR '.repeat(60),'aur',['aur'],10),10);
});

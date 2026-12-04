const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,planner,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const c=(source,cls,isMain,terms=[source])=>({source,class:cls,isMain,terms,weight:isMain?3:1,parents:[],synonyms:[]});
const C=methodClass('library/LibraryCascadeSearch.ts','LibraryCascadeSearch',['executeLibrarySearch','executeMultiPassSearch','deduplicateResults'],{...planner,DebugLogger,isMainConcept:c=>c.isMain===true,ANATOMY_INDICATORS:new Set(['уретра'])});
function probe(){const p=new C();p.host={DEFAULT_MAX_HITS:6};return p;}
for(const cls of ['species','subsubject','intent','generic','anatomy','procedure'])test(`normal OR retrieval excludes independent ${cls} branches, preserving verification concepts`,async()=>{
 const main=c('трихобластома','nosology',true,['трихобластома','trichoblastoma']);
 const extra=c(cls==='species'?'кошки':'морфология',cls,false,cls==='species'?['кошки','cat','cats','feline']:['морфология','morphology']);
 const concepts=[main,extra],stats={df:new Map([[main.terms[0],2],[extra.terms[0],20]]),corpusPages:100};
 const plan=planner.buildSearchPlan(concepts,stats);assert.equal(plan.driver.concept.source,main.source);assert.equal(plan.R_hard.length,cls==='subsubject'?1:2);
 let sent;const p=probe();const result=await p.executeLibrarySearch({searchByTerms:async terms=>{sent=terms;return[{filePath:'main.md'}];}},null,[],[],[],{},concepts,plan);
 assert.deepEqual(sent,main.terms);assert.equal(result.results.length,1);assert.equal((cls==='subsubject'?plan.R_soft[0]:plan.R_hard[1]).concept,extra);
});
test('soft morphology remains in the full plan but is not an OR retrieval branch',async()=>{
 const concepts=[c('трихобластома','nosology',true),c('морфология','subsubject',false)];
 const plan=planner.buildSearchPlan(concepts,{df:new Map([['трихобластома',2],['морфология',90]]),corpusPages:100});
 assert.equal(plan.R_soft.length,1);assert.deepEqual(plan.phase1SearchTerms,['трихобластома']);assert.equal(plan.R.length,2);
});
test('phrase fragments remain ranking signals without becoming independent query requirements',()=>{
 const phrase=c('карцинома молочной железы','nosology',true);
 const fragment={...c('желез','laboratory',false),isPhraseFragment:true};
 const anatomy=c('молочная железа','anatomy',false);
 const concepts=[phrase,fragment,anatomy];
 const plan=planner.buildSearchPlan(concepts,null);
 assert.deepEqual(plan.R_hard.map(p=>p.idx),[0,2]);
 assert.deepEqual(plan.R_soft.map(p=>p.idx),[1]);
 assert.deepEqual(plan.phase1SearchTerms,[phrase.source]);
 assert.equal(planner.planMatchesConcepts(plan,[phrase,{...fragment,isPhraseFragment:false},anatomy]),false);
 const quality=load('library/RetrievalQuality');
 const roleTelemetry={tokens:[{token:'солидная',role:'modifier-adj',covered:false,consumedByPhrase:false}]};
 const requirements=quality.searchRequirements(concepts,{plan,roleTelemetry});
 assert.deepEqual(requirements.map(r=>r.source),[phrase.source,anatomy.source,'солидная']);
 assert.equal(quality.assessRetrieval('','Солидная карцинома молочной железы',requirements).status,'direct');
 assert.equal(quality.assessRetrieval('','Карцинома молочной железы',requirements).status,'partial');
});
test('the Consensus 2023 title does not substitute for the requested diagnosis and subtype',()=>{
 const title='Consensus on the diagnosis, prognosis, and treatment of canine and feline mammary tumors solid arrangement – 2023';
 const diagnosis=c('аденокарцинома молочных желез','nosology',true,[
  'аденокарцинома молочных желез','mammary adenocarcinoma','mammary gland carcinoma','карцинома молочной железы',
 ]);
 const concepts=[diagnosis,c('молочная железа','anatomy',false,['молочная железа','mammary gland'])];
 const quality=load('library/RetrievalQuality');
 const roleTelemetry={tokens:[{token:'солидная',role:'modifier-adj',covered:false,consumedByPhrase:false}]};
 const requirements=quality.searchRequirements(concepts,{roleTelemetry});
 const generic=quality.assessRetrieval(title,'Solid arrangement of mammary tumors was discussed.',requirements);
 assert.notEqual(generic.status,'direct');
 const verified=quality.assessRetrieval(title,'Солидная карцинома молочной железы.',requirements);
 assert.equal(verified.status,'direct');
});
test('rare species drives body verification while title retrieval retains the main topic',async()=>{
 const concepts=[c('ретикулоциты','laboratory',true),c('кролики','species',false,['кролики','rabbits'])];
 const plan=planner.buildSearchPlan(concepts,{df:new Map([['ретикулоциты',80],['кролики',2]]),corpusPages:100});
 let sent;await probe().executeLibrarySearch({searchByTerms:async terms=>{sent=terms;return[];}},null,[],[],[],{},concepts,plan);
 assert.deepEqual(sent,['ретикулоциты']);assert.equal(plan.driver.concept.source,'кролики');assert.equal(plan.R_hard.length,2);
});
test('cold-start and missing plans do not restore broad additional-term OR queries',async()=>{
 const concepts=[c('тромбоэмболия','nosology',true),c('кошки','species',false)];let sent;
 await probe().executeLibrarySearch({searchByTerms:async terms=>{sent=terms;return[];}},null,[],[],[],{},concepts);
 assert.deepEqual(sent,['тромбоэмболия']);
});
test('anchor note terms cannot silently widen a concept query; fallback API uses termsOverride',async()=>{
 const concepts=[c('трихобластома','nosology',true),c('морфология','subsubject',false)];let args;
 await probe().executeLibrarySearch({searchLibrary:async(...a)=>{args=a;return[];}},new TFile('кошки.md'),[],[],['кошки','морфология'],{},concepts);
 assert.deepEqual(args,[null,[],['трихобластома']]);
});
test('explicit parent-union preserves all alternative routes and an empty seed does not imply no search path',async()=>{
 const parents=[c('уретра','anatomy',false),c('обструкция','nosology',true),c('мочевой пузырь','anatomy',false)];let sent;
 const result=await probe().executeMultiPassSearch({searchByTerms:async terms=>{sent=terms;return Array.from({length:20},()=>({}));}},null,[],[],[],{},parents,'', {plan:planner.buildSearchPlan(parents,null),parentRoundConcepts:parents});
 assert.deepEqual(new Set(sent),new Set(parents.flatMap(c=>c.terms)));assert.equal(result.results.length,20);
 const empty=await probe().executeLibrarySearch({searchByTerms:async()=>[]},null,[],[],[],{},[c('морфология','subsubject',false)]);
 assert.equal(empty.shouldReturn,false);
});
test('explicit force terms remain observable retrieval extensions',async()=>{
 let sent;await probe().executeLibrarySearch({searchByTerms:async terms=>{sent=terms;return[];}},null,[],[],[],{forceSearchTerms:['дерматология']},[c('трихобластома','nosology',true)]);
 assert.deepEqual(sent,['трихобластома','дерматология']);
});
test('flat OR provider no longer floods the collector input with morphology-only matches',async()=>{
 const concepts=[c('трихобластома','nosology',true),c('морфология','subsubject',false)];
 const documents=[{heading:'Трихобластома'},...Array.from({length:1000},(_,i)=>({heading:'Морфология '+i}))];
 const api={searchByTerms:async terms=>documents.filter(d=>terms.some(t=>d.heading.toLowerCase().includes(t)))};
 const result=await probe().executeMultiPassSearch(api,null,[],[],[],{},concepts,'трихобластома морфология',{plan:planner.buildSearchPlan(concepts,null)});
 assert.deepEqual(result.results,[documents[0]]);
});
test('no indexed body candidates means no page read, not a false negative proof',async()=>{
 const Cache=methodClass('library/BodySearchCache.ts','BodySearchCache',['getConceptPageEvidence'],{...u,...load('library/ChapterSearch'),TFile});
 const p=new Cache();let reads=0;p.cacheGen=0;p.getFileEpoch=()=>0;p.get=async()=>({termPages:new Map([['кошки',[2]]])});p.getPagesMapCached=async()=>{reads++;throw Error('unnecessary read');};
 const evidence=await p.getConceptPageEvidence('book',[{terms:['тромбоэмболия']}],1,10);
 assert.equal(reads,0);assert.deepEqual(evidence,{verified:false,perConceptPages:[[]]});
});

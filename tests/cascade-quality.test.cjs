const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger}=require('./runtime.cjs');
const q=load('library/RetrievalQuality');
const c=(source,terms,cls='nosology',isMain=true)=>({source,terms,class:cls,isMain,weight:1,synonyms:[]});
const bladder=[c('разрыв',['разрыв','rupture']),c('мочевой пузырь',['мочевой пузырь','urinary bladder'],'anatomy',false)];
const req=q.searchRequirements(bladder);
const hit=(heading,text,path='book.md')=>({heading,text,filePath:path,noteName:path,pdfName:'book.pdf',pdfPage:1,source:'pdf'});
const bundle=hits=>({note:null,hits,source:'library',alternatives:[]});
test('anatomy remains mandatory even when a heading matches the main disease',()=>{
 assert.equal(q.assessRetrieval('Aortic rupture','Arterial injury',req).status,'partial');
 assert.equal(q.assessRetrieval('Urinary bladder rupture','Traumatic rupture of the urinary bladder',req).status,'direct');
});
test('distant passages cannot jointly establish an anatomical relationship',()=>{
 assert.notEqual(q.assessRetrieval('Trauma','rupture\n\n'+'other text '.repeat(500)+'\n\nurinary bladder',req).status,'direct');
});
test('generic modifiers survive concept parsing and a full phrase outranks an incidental heading',()=>{
 const concepts=[c('рвота',['рвота','vomiting'])];
 const r=q.searchRequirements(concepts,{roleTelemetry:{tokens:[{token:'хроническая',role:'modifier-adj',covered:false}]}});
 assert.deepEqual(r.map(x=>x.source),['рвота','хроническая']);
 assert.equal(q.assessRetrieval('Vomiting','Acute vomiting',r).status,'partial');
 assert.equal(q.assessRetrieval('Chronic vomiting','Diagnosis',r).status,'partial');
 assert.equal(q.assessRetrieval('Chronic vomiting','Diagnosis of chronic vomiting',r).status,'direct');
 assert.ok(q.qualityRank(q.assessRetrieval('Circovirus. Canine vomiting','chronic vomiting',r))>q.qualityRank(q.assessRetrieval('Chronic vomiting','',r)));
});
test('unnamed acronym alias cannot turn liver failure into renal failure',()=>{
 const renal=c('острая почечная недостаточность',['acute renal failure','опн']);
 const e=load('library/SearchEvidence').inspectSearchEvidence([{field:'heading',topic:true,text:'Печёночная недостаточность (АИ-ОПН)'}],[renal]);
 assert.equal(e.queryEvidence,'abbreviation');
 assert.notEqual(q.assessRetrieval('Печёночная недостаточность (АИ-ОПН)','',q.searchRequirements([renal])).status,'direct');
 assert.equal(q.assessRetrieval('Повышение ГГТ','',q.searchRequirements([c('ГГТ',['ггт','gamma-glutamyl transferase'])])).status,'partial');
 assert.equal(q.assessRetrieval('Повышение ГГТ','ГГТ повышена',q.searchRequirements([c('ГГТ',['ггт','gamma-glutamyl transferase'])])).status,'direct');
});
test('urinary retention in a drug contraindication does not prove a clinical topic',()=>{
 const r=q.searchRequirements([c('острая задержка мочи',['urinary retention','острая задержка мочи'])]);
 assert.equal(q.assessRetrieval('Trazodone','Contraindications: glaucoma, history of urinary retention.',r).status,'incidental');
 assert.equal(q.assessRetrieval('Urinary retention','Clinical signs and investigation',r).status,'partial');
 assert.equal(q.assessRetrieval('Acute urinary retention','Clinical signs and investigation',r).status,'partial');
 assert.equal(q.assessRetrieval('Acute urinary retention','Acute urinary retention and clinical signs',r).status,'direct');
});
test('opposite direction and explicit wrong species fail the same output gate',()=>{
 const r=q.searchRequirements([c('ГГТ',['ggt']),c('кошка',['cat','кошка'],'species',false)]);
 assert.equal(q.assessRetrieval('Decreased GGT','cat',r,'повышение ГГТ').reason,'opposite-direction');
 assert.notEqual(q.assessRetrieval('GGT in horses','',r).status,'direct');
});
test('fallback cannot mutate primary output and cannot displace a precise first result',async()=>{
 const scoring=load('library/LibraryScoring'); const {supportedResultCount}=load('library/SearchEvidence');
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...scoring,supportedResultCount});
 const p=new C(), primary=bundle([]), qs={se:{unifiedExtendedPass:true,extendedPassMinCandidates:5}};
 p.host={extendedPass:{runQueryFallbackChain:async(cs,opts,branch)=>{branch.hits.push(hit('Endoscopy','laparotomy'));branch.cursor={shelf:[]};return{extendedCandidates:[],bodyBundle:branch};}}};
 // An unsupported provider candidate triggers blocking recovery. A supported
 // result now returns immediately instead of running recovery to fill the shelf.
 const candidate={queryEvidence:'related',matchKind:'heading',heading:'Exploratory laparotomy',filePath:'surgery',score:100};
 await p.filterAndFallbackCandidates([candidate],[c('laparotomy',['laparotomy'])],{},primary,[],qs);
 assert.equal(primary.hits.length,0);assert.equal(primary.cursor,undefined);assert.equal(qs.supplementalBundle.hits.length,1);
 primary.hits.push(hit('Exploratory laparotomy','Diagnostic laparotomy surgery','surgery'));
 q.completeSearchBundle(primary,[c('laparotomy',['laparotomy'])],qs);
 assert.equal(primary.hits[0].heading,'Exploratory laparotomy');
 assert.ok(primary.cursor.shelf.some(e=>e.heading==='Exploratory laparotomy'));
});
test('normalization cannot manufacture five supported alternatives; duplicates count once',()=>{
 const {supportedResultCount}=load('library/SearchEvidence');
 const bad={queryEvidence:'topic',score:100,retrievalQuality:q.assessRetrieval('Aortic rupture','',req)};
 assert.equal(supportedResultCount(Array.from({length:10},()=>({...bad}))),0);
 const good={...bad,heading:'Urinary bladder rupture',filePath:'book',retrievalQuality:q.assessRetrieval('Urinary bladder rupture','Urinary bladder rupture',req)};
 assert.equal(supportedResultCount([good,{...good}]),1);
});
test('consumed phrase tokens and union across hits cannot suppress rescue',()=>{
 const {computeCoverageScore,evaluateRescueRules}=load('library/LibraryRescueStage');
 const telemetry={tokens:[{token:'разрыв',role:'head',consumedByPhrase:true},{token:'пузыря',role:'modifier-gen',consumedByPhrase:true}],anchor:{lowConfidenceMain:false}};
 const b=bundle([hit('разрыв аорты',''),hit('исследование пузыря','')]);
 assert.ok(computeCoverageScore(b,telemetry)<1);
 assert.equal(evaluateRescueRules(bundle([]),telemetry,{}).verdict,true);
});
test('LLM proposals cannot replace dictionary concepts or accept arbitrary source keys',()=>{
 const {parseRescuePlan}=load('library/LibraryRescueStage');
 const r=[...req,{source:'носоглоточный',terms:['носоглоточный'],provenance:'uncovered-token'}];
 const p=parseRescuePlan(JSON.stringify({queries:['nasopharyngeal tube'],aliases:[{source:'мочевой пузырь',terms:['urethra']},{source:'__proto__',terms:['polluted']},{source:'носоглоточный',terms:['nasopharyngeal']}]}),r);
 assert.deepEqual(p.queries,['nasopharyngeal tube']);assert.deepEqual(Object.keys(p.aliases),['носоглоточный']);
 assert.throws(()=>parseRescuePlan('Ответ: catheter',r));
});
test('rescue runs on an empty verified result and sends accepted phrases to retrieval',async()=>{
 const {LibraryRescueStage}=load('library/LibraryRescueStage');
 const concepts=[c('зонд',['tube','зонд'],'procedure')];
 const qs={se:{rescueEnabled:true,extendedPassMinCandidates:5},resolvedConcepts:concepts,roleTelemetry:{tokens:[{token:'носоглоточный',role:'modifier-adj',covered:false},{token:'зонд',role:'head',covered:true}],anchor:{}}};
 const rescue=new LibraryRescueStage({plugin:{},recordRescueOutcome(){}},{llmCall:async()=>JSON.stringify({queries:['nasopharyngeal tube'],aliases:[{source:'носоглоточный',terms:['nasopharyngeal']}]})});
 let options;
 const result=await rescue.maybeRescue('носоглоточный зонд',{},qs,bundle([]),async opts=>{options=opts;return q.completeSearchBundle(bundle([hit('Nasopharyngeal tube','Nasopharyngeal tube placement')]),concepts,{...qs,rescueAliases:opts.rescueAliases});});
 assert.deepEqual(options.forceSearchTerms,['nasopharyngeal tube']);assert.equal(options.rescueRound,true);assert.equal(result.hits.length,1);
 assert.equal(concepts.length,1);assert.deepEqual(concepts[0].terms,['tube','зонд']);
});
test('switch validation keeps the original requirement contract',()=>{
 const b=bundle([hit('Aortic rupture','Arterial injury')]);b.cursor={searchRequirements:req,shelf:[],currentIndex:0};
 q.validateSearchBundle(b,[],{});assert.equal(b.hits.length,0);assert.equal(b.source,'none');
});
test('rejected deep winner is refilled from a verified shelf chapter',async()=>{
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['finalizeQueryQuality'],{DebugLogger});
 const p=new C();let opened=0;
 p.cursorNav={gatherSwitchToShelfIndex:async(cursor,index)=>{opened++;assert.equal(cursor.shelf[index].heading,'Urinary bladder rupture');return bundle([hit('Urinary bladder rupture','Diagnosis of urinary bladder rupture')]);}};
 const b=bundle([hit('Aortic rupture','Arterial injury')]);
 b.cursor={shelf:[{outlinePath:'bad',heading:'Aortic rupture'},{outlinePath:'good',heading:'Urinary bladder rupture'}],currentIndex:0};
 const result=await p.finalizeQueryQuality(b,{resolvedConcepts:bladder});
 assert.equal(opened,1);assert.equal(result.hits[0].heading,'Urinary bladder rupture');
});
test('supplementation respects requested hit count while keeping switchable alternatives',()=>{
 const concepts=[c('laparotomy',['laparotomy'])];
 const main=bundle([hit('Laparotomy','Diagnostic surgery','a')]);
 const extra=bundle([hit('Laparotomy','Diagnostic surgery','b')]);
 q.completeSearchBundle(extra,concepts,{});
 q.completeSearchBundle(main,concepts,{supplementalBundle:extra,maxDeliveredHits:1});
 assert.equal(main.hits.length,1);assert.equal(main.hits[0].filePath,'a');
 assert.equal(main.cursor.shelf.length,2);
});

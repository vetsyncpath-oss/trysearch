const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,u,planner}=require('./runtime.cjs');
const {inspectSearchEvidence,supportedResultCount}=load('library/SearchEvidence');
const {confirmedTopicPages}=load('library/TopicEvidence');
const concept=(source,cls,isMain,terms=[source])=>({source,class:cls,isMain,terms,weight:1,synonyms:[]});
test('q04: source verification retains tube plurals and Russian instrument inflections',()=>{
 for(const [text,alias] of [['Nasoesophageal Tubes','tube'],['Зонды и трубки','зонд'],['введение зондом','зонд']]){
  assert.equal(inspectSearchEvidence([{field:'heading',text,topic:true}],[concept(alias,'procedure',true)]).queryEvidence,'topic');
  assert.equal(u.searchTermKey(text==='Nasoesophageal Tubes'?'tubes':'зонды'),u.searchTermKey(alias));
 }
 for(const text of ['tuberculosis','tuberculin','nanotubes'])assert.equal(u.searchAliasCount(text,'tube'),0,text);
 assert.equal(u.searchAliasCount('TUBES','tube',['tube']),0);
 assert.equal(u.searchAliasCount('AUR2','aur',['aur']),0);
});
test('q06: rare intent cannot displace AKI or add a duplicate hard constraint',()=>{
 const concepts=[concept('AKI','nosology',true,['acute kidney injury']),concept('симптоматика','nosology',false),concept('клинические признаки','subsubject',false)];
 for(const stats of [null,{corpusPages:1000,df:new Map([['acute kidney injury',100],['симптоматика',1],['клинические признаки',2]])}]){
  const plan=planner.buildSearchPlan(concepts,stats);
  assert.equal(plan.driver.concept.source,'AKI');assert.equal(plan.minConcepts,1);
  assert.deepEqual(plan.R_soft.map(c=>c.concept.source),['симптоматика','клинические признаки']);
 }
});
test('q03/q06: topics map claims need co-page original-query proof; references excluded',()=>{
 const evidence={verified:true,perConceptPages:[[7,8],[8,9]]};
 assert.deepEqual(confirmedTopicPages('Renal failure',[7,8,9],[0,1],evidence),[8]);
 assert.deepEqual(confirmedTopicPages('References (Список литературы)',[8],[0],evidence),[]);
 assert.deepEqual(confirmedTopicPages('Renal failure',[8],[0],{...evidence,verified:false}),[]);
 assert.deepEqual(confirmedTopicPages('Renal failure',[7],[0,1],evidence),[]);
 assert.deepEqual(confirmedTopicPages('Renal failure',[8],[],evidence),[]);
 assert.equal(supportedResultCount([{queryEvidence:'topic'}]),1);
});
test('chapter topics recognize Markdown headings and headings ending in a colon',()=>{
 assert.deepEqual(u.extractPseudoHeadingTopics(
  '## Солидная карцинома\nЖелезистые опухоли:\nХарактер роста\nОписание окончено.\nЧетвёртая тема'),
  ['Солидная карцинома','Железистые опухоли','Характер роста']);
});
test('q06: collector does not return unrelated articles when recovery is empty',async()=>{
 const {methodClass,DebugLogger}=require('./runtime.cjs');
 const scoring=load('library/LibraryScoring');
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...scoring,supportedResultCount});
 const p=new C();let recovery=0;
 p.host={extendedPass:{runQueryFallbackChain:async()=>{recovery++;return{extendedCandidates:[],bodyBundle:null};}}};
 const weak=['unverified','related','abbreviation'].map(queryEvidence=>({score:100,queryEvidence,matchKind:'frontmatter'}));
 const out=await p.filterAndFallbackCandidates(weak,[concept('AKI','nosology',true)],{}, {hits:[]},[],{se:{unifiedExtendedPass:true,extendedPassMinCandidates:5}});
 assert.equal(recovery,1);assert.deepEqual(out.candidates,[]);
});
test('topics pass exports only verified original-query pages and evidence contract',async()=>{
 const {methodClass,DebugLogger}=require('./runtime.cjs');
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeTopicsPass'],{DebugLogger,...u,confirmedTopicPages,isMainConcept:c=>c.isMain===true,TOPICS_PASS_MAX_HITS:48,TOPICS_PASS_MAX_CANDIDATES:12});
 const c=concept('reticulocytes','nosology',true),p=new C();
 let verified=true;
 const cache={cache:{files:new Map([['a.md',{pdfPath:'a.pdf',topicPages:new Map([['7',['reticulocytes']]])}]])},get:async()=>{},getDfCorpus:()=>null,getConceptPageEvidence:async()=>({verified,perConceptPages:[[7]]})};
 p.host={plugin:{bodySearchCache:cache},chapterMap:{resolveOutlineChapterForPdfPage:async()=>({outlinePath:'outline.md',bookName:'Hematology',heading:'Erythrocytes'})}};
 const funnel=[];
 const qs={se:{},plan:planner.buildSearchPlan([c],null),execution:{
  check(){},needsYield:()=>false,run:work=>Promise.resolve().then(work),
  diagnostics:{record(stage,data){if(stage==='topics.funnel')funnel.push(data);}},
 }};
 const result=await p.executeTopicsPass([c],qs);
 assert.equal(result.length,1);assert.equal(result[0].queryEvidence,'topic');assert.deepEqual(result[0].mapRescuePages,[7]);assert.equal(supportedResultCount(result),1);
 verified=false;assert.equal(await p.executeTopicsPass([c],qs),null);
 assert.equal(funnel[0].matchedLines,1);assert.equal(funnel[0].fullProof,1);
 assert.equal(funnel[1].proofMissing,1);assert.equal(funnel[1].examples[0].heading,'Erythrocytes');
});
test('a short morphology topic becomes a page hint only under matching anatomy',async()=>{
 const {methodClass,DebugLogger}=require('./runtime.cjs');
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['executeTopicsPass'],{
  DebugLogger,...u,confirmedTopicPages,isMainConcept:c=>c.isMain===true,TOPICS_PASS_MAX_HITS:48,TOPICS_PASS_MAX_CANDIDATES:12,
 });
 const concepts=[concept('молочная железа','anatomy',false),
  concept('карцинома молочной железы','nosology',true)];
 const p=new C();
 let heading='Образования молочной железы собак';
 const cache={cache:{files:new Map([['a.translations.md',{pdfPath:'a.pdf',topicPages:new Map([['7',['Солидная карцинома']]])}]])},
  get:async()=>{},getConceptPageEvidence:async(_path,verificationConcepts)=>{
   assert.ok(verificationConcepts[2].terms.includes('карцинома'));
   return {verified:true,perConceptPages:[[],[],[7]]};
  }};
 p.host={plugin:{bodySearchCache:cache},chapterMap:{resolveOutlineChapterForPdfPage:async()=>({
  outlinePath:'outline.md',bookName:'Oncology',heading,chapterFrom:6,chapterTo:9,chapterEndKnown:true,
 })}};
 const qs={se:{},uncoveredTokens:['солидная'],plan:planner.buildSearchPlan(concepts,null)};
 const result=await p.executeTopicsPass(concepts,qs);
 assert.deepEqual(result?.[0].mapRescuePages,[7]);
 assert.equal(supportedResultCount(result),0);
 assert.equal(await p.executeTopicsPass(concepts,{...qs,translationPaths:()=>new Set()}),null);
 heading='Образования простаты собак';
 assert.equal(await p.executeTopicsPass(concepts,qs),null);
});
test('q07: increased GGT rejects decreased heading, not mixed or neutral headings',()=>{
 const {directionConflict}=load('library/QueryConstraints');
 assert.equal(directionConflict('повышение билирубина ГГТ','Causes of Decreased GGT'),true);
 assert.equal(directionConflict('снижение ГГТ','Causes of Increased GGT'),true);
 for(const title of ['Causes of Increased GGT','GGT','Increased and Decreased GGT'])assert.equal(directionConflict('повышение ГГТ',title),false);
 assert.equal(directionConflict('повышение и снижение ГГТ','Decreased GGT'),false);
});
test('q08: wrong-species extracted content rejected, next candidate refills result',async()=>{
 const {methodClass,DebugLogger}=require('./runtime.cjs');
 const {extractSpeciesMentioned}=load('library/LibraryScoring');
 const C=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['resolvePdfAndAlternatives'],{DebugLogger,extractSpeciesMentioned});
 const p=new C();p.host={clip:s=>s,SECTION_MAX_CHARS:1200,obsidianFallback:{extractNoteContent:async()=>null},noteName:s=>s};
 const c=(filePath,text)=>({filePath,noteName:filePath,heading:filePath,sectionText:text,chapterEvidence:1});
 const bundle={hits:[],alternatives:[]};
 await p.resolvePdfAndAlternatives([c('Papich','Регуляции препаратов для спортивных лошадей')],[c('The Cat','Антикоагулянты у кошек')],false,[],bundle,[concept('кошка','species',false,['кошка','cat'])]);
 assert.equal(bundle.hits.length,1);assert.equal(bundle.hits[0].filePath,'The Cat');assert.equal(bundle.alternatives.length,0);
});
test('same-book alternatives survive grouping and missing extraction can refill',async()=>{
 const {methodClass,DebugLogger}=require('./runtime.cjs');
 const {candidateOrderComparator,extractSpeciesMentioned}=load('library/LibraryScoring');
 const C=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['groupAndSelectByBook','resolvePdfAndAlternatives'],{DebugLogger,candidateOrderComparator,extractSpeciesMentioned});
 const p=new C();p.host={clip:s=>s,obsidianFallback:{extractNoteContent:async()=>null},noteName:s=>s};
 const best={filePath:'book',noteName:'book',heading:'no text',score:100,sectionText:''};
 const other={...best,heading:'has text',score:90,sectionText:'Useful text'};
 const {selected,unselected}=p.groupAndSelectByBook([best,other],{},1,{se:{}});
 assert.deepEqual(unselected,[other]);const bundle={hits:[],alternatives:[]};
 await p.resolvePdfAndAlternatives(selected,unselected,false,[],bundle);
 assert.equal(bundle.hits[0].heading,'has text');
});

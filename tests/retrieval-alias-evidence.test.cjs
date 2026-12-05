const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,u,planner,TFile}=require('./runtime.cjs');
const dictionary=load('library/LibraryAliasDictionary');
const {buildConcepts,isTokenCoveredByConcept}=load('concepts/ConceptBuilder');
const {createRoleTelemetrySink,finalizeRoleTelemetry}=load('concepts/RoleTelemetry');
const {assessRetrieval,completeSearchBundle,searchRequirements}=load('library/RetrievalQuality');
const {supportedResultCount}=load('library/SearchEvidence');
const {LibraryCandidateCollector}=load('library/LibraryCandidateCollector');
const {LibraryCascadeSearch}=load('library/LibraryCascadeSearch');
const {verifyCandidatePages}=load('library/CandidatePageProof');

const carcinoma='карцинома гепатоидной железы';
const adenoma='аденома гепатоидной железы';
const mammary='аденокарцинома молочных желез';
const broadCarcinoma='опухоль гепатоидной железы';
const broadMammary='mammary tumors';
const exactAdenoma='perianal gland adenoma';
const consensus='Consensus on the diagnosis, prognosis, and treatment of canine and feline mammary tumors solid arrangement – 2023';
const glossary={Нозологии:{
 [carcinoma]:{aliases:['hepatoid gland carcinoma','perianal gland carcinoma'],class:'nosology',
  synonyms:[broadCarcinoma,'гепатоидная карцинома','perianal gland growth'],retrievalAliases:['Perianal Gland Growth'],
  parents:['опухоль','гепатоидная железа']},
 [adenoma]:{aliases:['hepatoid gland adenoma','perianal adenoma'],class:'nosology',
  synonyms:['перианальная аденома гепатоидной железы'],parents:['опухоль','гепатоидная железа']},
 [mammary]:{aliases:['mammary adenocarcinoma','mammary gland carcinoma'],class:'nosology',
  synonyms:['карцинома молочной железы','злокачественное образование молочной железы'],
  parents:['опухоль','молочная железа']},
}};

async function fixture({useGlossary=true,text='',paths=[]}={}){
 const aliasState=dictionary.createEmptyAliasState();
 const glossaryFile=new TFile('medical-translations.json');
 const cacheFile=new TFile('books/sample.translations.md');
 const files=new Map([[cacheFile.path,cacheFile],...paths.map(path=>[path,new TFile(path)])]);
 if(useGlossary)files.set(glossaryFile.path,glossaryFile);
 const app={vault:{getAbstractFileByPath:path=>files.get(path)??null,on(){},
  read:async()=>JSON.stringify(glossary),cachedRead:async()=>text,adapter:{exists:async()=>false}},
  metadataCache:{getFileCache:()=>null}};
 await dictionary.loadTranslationsFile(app,glossaryFile.path,aliasState);
 const plugin={manifest:{dir:'fixture'},libraryRetriever:{getAliasState:()=>aliasState},settings:{}};
 return{aliasState,app,cacheFile,plugin,files};
}

async function parse(query,f,stats=null){
 const sink=createRoleTelemetrySink();
 const concepts=await buildConcepts(query,f.aliasState,undefined,f.plugin,{useVaultContext:false,roleTelemetry:sink});
 const roleTelemetry=finalizeRoleTelemetry(sink,token=>isTokenCoveredByConcept(token,concepts));
 const plan=planner.buildSearchPlan(concepts,stats);
 return{concepts,roleTelemetry,plan,se:{},orderUnits:[],uncoveredTokens:[]};
}

for(const useGlossary of [false,true])test('equivalent and discovery aliases are distinct with '+(useGlossary?'legacy glossary':'fallback'),async()=>{
 const f=await fixture({useGlossary});
 const c=await parse(carcinoma,f);
 assert.ok(c.plan.phase1SearchTerms.includes(broadCarcinoma));
 const main=c.concepts.find(c=>c.isMain);
 assert.ok(main.retrievalAliases.includes(broadCarcinoma));
 assert.ok(!main.terms.includes(broadCarcinoma));
 assert.ok(!main.synonyms.includes(broadCarcinoma));
 assert.notEqual(f.aliasState.synonymForwardMap.get(broadCarcinoma),carcinoma);
 const requirements=searchRequirements(c.concepts,c);
 assert.notEqual(assessRetrieval('',`Обнаружена ${broadCarcinoma}.`,requirements).status,'direct');
 assert.equal(assessRetrieval('','Perianal gland carcinoma was confirmed.',requirements).status,'direct');
 if(useGlossary){
  const hint='perianal gland growth';
  assert.ok(c.plan.phase1SearchTerms.includes(hint));
  assert.notEqual(f.aliasState.synonymForwardMap.get(hint),carcinoma);
  assert.notEqual(assessRetrieval('','Perianal gland growth was confirmed.',requirements).status,'direct');
 }
 const a=await parse(adenoma,f);
 assert.ok(a.plan.phase1SearchTerms.includes(exactAdenoma));
 assert.equal(assessRetrieval('','Perianal gland adenoma was confirmed.',searchRequirements(a.concepts,a)).status,'direct');
 const generic=await parse(broadCarcinoma,f);
 assert.ok(!generic.concepts.some(c=>c.source===carcinoma || c.terms.includes('perianal gland carcinoma')));
});

test('Consensus title survives real provider and collector as a browse result',async()=>{
 const query='солидная карцинома молочной железы у собак';
 const article='articles/Consensus 2023.md';
 const f=await fixture({paths:[article]});
 const qs=await parse(query,f);
 const provider=new LibraryCascadeSearch({DEFAULT_MAX_HITS:6,plugin:f.plugin});
 const result=await provider.executeLibrarySearch({searchByTerms:async terms=>
  terms.some(term=>u.searchAliasCount(consensus,term,[],1)) ? [{filePath:article,noteName:consensus,matches:[{kind:'filename',label:consensus}]}] : [],
 },null,[],[],[],{},qs.concepts,qs.plan);
 assert.equal(result.results.length,1);
 assert.ok(qs.plan.phase1SearchTerms.includes(broadMammary));
 const row=result.results[0];
 const collector=new LibraryCandidateCollector({app:f.app,plugin:f.plugin,computeBookPrior:()=>0,
  extendedPass:{runQueryFallbackChain:async()=>({extendedCandidates:[],bodyBundle:null})}});
 const candidate=collector.collectBuildOneCandidate(row,row.matches[0],[],[],qs.concepts,1,false,[],new Map(),()=>[],[],[],qs);
 assert.equal(candidate?.relatedTopic,true);
 assert.ok(candidate.score>0);
 assert.equal(candidate?.aliasEvidence.some(e=>e.alias===broadMammary),false);
 await collector.filterAndFallbackCandidates([candidate],qs.concepts,{}, {source:'none',note:null,hits:[]},[],qs);
 assert.equal(candidate.retrievalQuality.reason,'related-heading');
 assert.equal(supportedResultCount([candidate]),0);
 const bundle=completeSearchBundle({source:'none',note:null,hits:[]},qs.concepts,qs);
 assert.equal(bundle.hits.length,0);
 assert.equal(bundle.cursor.shelf[0].outlinePath,article);
 assert.equal(bundle.cursor.shelf[0].isWeakAlternative,true);
});

test('body index and heading page verification still require diagnostic proof',async()=>{
 const f=await fixture({text:'---\npdf-source: [[books/sample.pdf]]\n---\n## Page 1\nОпухоль гепатоидной железы.\n## Page 2\nОбнаружена карцинома гепатоидной железы.',paths:['books/sample.pdf']});
 const {BodySearchCache}=load('library/BodySearchCache');
 const cache=new BodySearchCache(f.app,f.plugin);
 const entry=await cache.buildFileIndex(f.cacheFile.path,await f.app.vault.cachedRead(f.cacheFile));
 cache.cache={files:new Map([[f.cacheFile.path,entry]])};
 const qs=await parse(carcinoma,f,cache.getDfCorpus());
 const batch=await cache.searchBatch([f.cacheFile.path],qs.concepts,{
  hardConceptIdx:qs.plan.R_hard.map(p=>p.idx),driverConceptIdx:qs.plan.driver.idx,
 });
 assert.deepEqual(batch.matches.map(hit=>hit.page),[2]);
 const candidate={heading:broadCarcinoma,headingRaw:`${broadCarcinoma} [[books/sample.pdf#page=1]]`,filePath:'outline.md',relatedTopic:true,queryEvidence:'related'};
 let pageText='У собаки обнаружена опухоль гепатоидной железы.';
 const host={app:f.app,resolvePdfFileCached:()=>f.files.get('books/sample.pdf'),
  headingForExtraction:h=>h,pdfHelper:{findTranslationFile:async()=>f.cacheFile,
   getTranslationForPages:async()=>new Map([[1,pageText]])}};
 await verifyCandidatePages(host,[candidate],qs.concepts,qs);
 assert.equal(candidate.resolvedPageProof,undefined);
 pageText='На этой странице описана карцинома гепатоидной железы.';
 await verifyCandidatePages(host,[candidate],qs.concepts,qs);
 assert.equal(candidate.retrievalQuality.status,'direct');
 assert.equal(candidate.resolvedPageProof.page,1);
});

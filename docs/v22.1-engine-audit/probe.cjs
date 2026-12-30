// Run from the extracted v22.1 source root, passing Dictionary-04 medical-translations.json.
const fs=require('node:fs'),{load,TFile,planner}=require(process.cwd()+'/tests/runtime.cjs');
const q=load('library/RetrievalQuality'),d=load('library/LibraryAliasDictionary'),b=load('concepts/ConceptBuilder'),rt=load('concepts/RoleTelemetry');
const Cascade=load('library/LibraryCascadeSearch').LibraryCascadeSearch;
const Collector=load('library/LibraryCandidateCollector').LibraryCandidateCollector;
const log=(kind,data)=>console.log(JSON.stringify({kind,...data}));
const bundle=hits=>({source:'library',hits,alternatives:[],note:null});
(async()=>{
const s=d.createEmptyAliasState(),file=new TFile('medical-translations.json');
await d.loadTranslationsFile({vault:{getAbstractFileByPath:()=>file,read:async()=>fs.readFileSync(process.argv[2],'utf8')}},file.path,s);
async function parse(query){
 const sink=rt.createRoleTelemetrySink();
 const c=(await b.buildConcepts(query,s,undefined,undefined,{roleTelemetry:sink,useVaultContext:false,useIntentResolver:true})).filter(x=>x.terms.length);
 const plan=planner.buildSearchPlan(c,null),roleTelemetry=rt.finalizeRoleTelemetry(sink,t=>b.isTokenCoveredByConcept(t,c));
 const qs={plan,roleTelemetry,se:{unifiedExtendedPass:true,extendedPassMinCandidates:8}};
 const req=q.searchRequirements(c,qs),sent=[];
 const api={searchByTerms:async terms=>{sent.push(terms);return Array.from({length:12},(_,i)=>({filePath:i+'.md',matches:[{heading:'Example'}]}))}};
 const result=await new Cascade({}).executeMultiPassSearch(api,null,query.split(' '),[],[],{},c,query,qs);
 log('query',{query,driver:plan.driver?.concept.source,required:req.map(x=>x.source),aspects:req.flatMap(x=>x.aspects?.map(a=>a.source)??[]),sent,matches:result.results[0]?.matches?.length});
 return {c,qs,req}
}
const mamm='образования молочной железы';
const fixtures=[
 ['карцинома молочной железы','Neoplastic lesions of the mammary gland','Carcinoma occurs in dogs.'],
 ['карцинома молочной железы','Neoplastic lesions of the mammary gland','In dogs carcinoma occurs.'],
 ['карцинома молочной железы','Normal mammary gland','Carcinoma of the lung is unrelated.'],
 ['карцинома молочной железы','Mammary carcinoma','Carcinoma of the mammary gland in dogs.'],
 ['карцинома молочной железы','Mammary carcinoma','Mammary carcinoma in dogs.'],
 ['карцинома молочной железы','Osteosarcoma','A differential diagnosis is mammary carcinoma.'],
 ['карцинома молочной железы','Mammary gland tumors','The most common histologic type is carcinoma.'],
 [mamm,'Образования кожи','В дифференциальный диагноз включают образования молочной железы.'],
 [mamm,'Саркомы мягких тканей','У собаки образования молочной железы не обнаружены.'],
 [mamm,'Образования молочной железы','Описана классификация образований молочной железы у собак.'],
 [mamm,'Mammary gland tumors','Mammary gland tumors are classified by histology.'],
 [mamm,'Mammary gland','A large mass was removed from the liver.'],
 [mamm,'Mammary gland','Only mammary tissue was examined.'],
 [mamm,'Болезни','Исследовали молочные железы.\n\n'+'Норма. '.repeat(300)+'\n\nОбразования кожи удалены.'],
 ['трихобластома морфология','Skin diseases','Trichoblastoma was listed in the index.'],
 ['трихобластома морфология','Trichoblastoma','Histology and morphology of trichoblastoma.'],
 ['преднизолон дозировка кошка','Prednisolone in cats','Prednisolone is available for cats.'],
 ['преднизолон дозировка кошка','Prednisolone in cats','In dogs the dosage of prednisolone is discussed.'],
 ['преднизолон дозировка кошка','Dogs','Prednisolone dosage in dogs.'],
 ['лимфома маргинальной зоны','Mantle cell lymphoma','Mantle cell lymphoma differs from marginal zone lymphoma.'],
 ['лимфома маргинальной зоны','Mantle cell lymphoma','Mantle cell lymphoma.'],
 ['pruritus','Кожа','У кошки отмечен зуд.'],
 ['зуд','Skin disease','Pruritus affects cats.'],
 ['ОАК','Tests','Complete blood count was performed.'],
 ['CBC','Диагностика','Проведён общий анализ крови.'],
 ['IMPA','Neurology','Polyneuropathy was diagnosed.'],
 ['повышение ГГТ','ГГТ','Снижение ГГТ при нормальной активности фермента.']
];
const plans=new Map();
for(const query of new Set([...fixtures.map(x=>x[0]),'образование молочной железы','новообразование молочной железы','образования моочной железы','метастазы в печени','карцинома печени','лимфома кожи','опухоли кожи','трихобластома','ретикулоциты кролики']))plans.set(query,await parse(query));
for(const [query,heading,text] of fixtures){
 const {c,qs,req}=plans.get(query);
 const take=pdf=>{const hit={filePath:'book.md',noteName:'Book',heading,text,source:pdf?'pdf':'section',...(pdf?{pdfName:'book.pdf',pdfPage:7}:{})};
 const out=q.completeSearchBundle(bundle([hit]),c,{...qs});
 return [out.hits.length,hit.retrievalQuality?.status,hit.retrievalQuality?.reason,hit.retrievalQuality?.proximity?.level,hit.retrievalQuality?.aspectMissing]};
 log('gate',{query,heading,text:text.slice(0,110),section:take(false),pdf:take(true)});
}
const {c,qs}=plans.get(mamm);
const spec=plans.get('карцинома молочной железы');
log('concepts',{c:spec.c.map(x=>[x.source,x.class,x.isMain,x.isPhraseFragment,x.parents]),requirements:spec.req});
for (const [heading,text,headingChain=[]] of [
 ['Osteosarcoma','A differential diagnosis is mammary carcinoma.'],
 ['Mammary gland tumors','The most common histologic type is carcinoma.'],
 ['Mammary tumors','Mammary carcinoma is the most frequent malignant tumor.'],
 ['Carcinoma','Carcinoma is a malignant epithelial tumor.',['Mammary tumors']],
 ['Carcinoma','Carcinoma is a malignant epithelial tumor.',['Lung tumors','Mammary tumors']],
 ['Образования молочной железы','Часто встречается карцинома.'],
 ['Опухоли молочной железы','В этом разделе описаны аденомы.'],
 ['Tumors','Carcinoma was diagnosed.'],
 ['Mammary gland tumors','The dog also had pulmonary carcinoma.'],
 ['Mammary gland tumors','Carcinoma was excluded.'],
 ['Neoplastic lesions of the mammary gland','Carcinoma occurs in dogs.'],
 ['Mammary carcinoma','Carcinoma of the mammary gland in dogs.']
]){
 const V=load('library/OriginalBodyEvidence').OriginalBodyVerifier;
 const check=new V(spec.c,spec.qs.plan.R_hard.map(x=>x.idx),1,1);
 check.addPage(1,text);
 const related=load('library/RelatedTopic').isRelatedNeoplasmHeading(heading,headingChain,spec.c);
 const cand={heading,headingChain,sectionText:text,score:1,filePath:'b.md',matchKind:'heading',queryEvidence:related?'related':'topic',relatedTopic:related};
 const state={...spec.qs};
 await new Collector({}).filterAndFallbackCandidates([cand],spec.c,{forceLibraryMode:true},bundle([]),[],state);
 const z=q.completeSearchBundle(bundle([]),spec.c,state);
 log('parent',{proof:check.evidence(true).status,heading,text,headingChain,related,gate:cand.retrievalQuality.status,reason:cand.retrievalQuality.reason,exists:!!z.cursor?.shelf.length,ui:!!q.chapterTitlePriority(spec.req)});
}

const make=(heading,text,score)=>({filePath:'one.md',heading,sectionText:text,score,queryEvidence:'topic',matchKind:'heading'});
for (const query of ['карцинома молочной железы',mamm]){
 const {c,qs,req}=plans.get(query);
 const target={...make('Mammary gland tumors','The most common histologic type is carcinoma.',99),relatedTopic:true,queryEvidence:'related'};
 const side=make('Osteosarcoma',query===mamm?'A differential diagnosis is a mammary mass.':'A differential diagnosis is mammary carcinoma.',1);
 const state={...qs};
 await new Collector({}).filterAndFallbackCandidates([target,side],c,{forceLibraryMode:true},bundle([]),[],state);
 const result=q.completeSearchBundle(bundle([]),c,state),grade=q.chapterTitlePriority(req);
 log('paired',{query,rows:result.cursor?.shelf.map(e=>[e.heading,e.retrievalQuality.status,e.needsSourceCheck,grade?.(e)??null])});
}
for(const count of [7,8]){
 const pdf=new TFile('one.pdf'),md=new TFile('one.translations.md'),outline=new TFile('one.md'),reads=[];
 const host={app:{vault:{getAbstractFileByPath:path=>[pdf,md,outline].find(x=>x.path===path),on(){}}},resolvePdfFileCached:()=>pdf,headingForExtraction:h=>h,pdfHelper:{findTranslationFile:async()=>md,getTranslationForPages:async(file,pages)=>{reads.push(pages);return new Map([[42,'Mammary carcinoma is a malignant epithelial tumor.']])}}};
 const target={...make('Mammary gland tumors','',1),headingRaw:'Mammary gland tumors [[one.pdf#page=42]]',relatedTopic:true,queryEvidence:'related'};
 const others=Array.from({length:count},(_,i)=>make('Osteosarcoma '+i,'A differential diagnosis is mammary carcinoma.',100-i));
 const state={...spec.qs};
 await new Collector(host).filterAndFallbackCandidates([...others,target],spec.c,{deepMode:false},bundle([]),[],state);
 log('verification',{count,reads,target:target.retrievalQuality.status,proof:!!target.resolvedPageProof});
}
// A controlled navigation experiment, not a change to the engine.
const controls=[
 ['карцинома молочной железы','Mammary gland tumors','The most common histologic type is carcinoma.',true],
 ['карцинома молочной железы','Образования молочной железы','Часто встречается карцинома.',true],
 ['карцинома молочной железы','Carcinoma','This section discusses the histology.',true,'Mammary tumors'],
 ['карцинома молочной железы','Carcinoma','This section discusses the histology.',false,'Lung tumors','Mammary tumors'],
 ['карцинома молочной железы','Mammary gland tumors','Only adenomas are discussed.',false],
 ['карцинома молочной железы','Mammary gland tumors','Carcinoma was excluded.',false],
 ['карцинома молочной железы','Mammary gland tumors','Pulmonary carcinoma was also found.',false],
 ['карцинома молочной железы','Mammary gland tumors','The cat also had carcinoma of the lung.',false],
 ['карцинома молочной железы','Tumors','Carcinoma occurs.',false],
 ['карцинома молочной железы','Osteosarcoma','A differential diagnosis is mammary carcinoma.',false],
 ['аденокарцинома молочных желез','Mammary tumors','Carcinoma occurs.',false],
 ['аденокарцинома молочных желез','Mammary tumors','Adenocarcinoma occurs.',true],
 ['остеосаркома','Mammary tumors','Carcinoma occurs.',false],
 ['лимфома маргинальной зоны','Lymphoma','Mantle cell lymphoma occurs.',false],
 ['преднизолон дозировка кошка','Glucocorticoids','Prednisolone dosage in dogs.',false],
 ['трихобластома морфология','Skin tumors','Basal cell tumors.',false],
 ['карцинома молочной железы','Mammary tumors','Carcinoma was not observed.',false]
];
for(const [query,heading,body,expected,parent='',grandparent=''] of controls){
 if(!plans.has(query))plans.set(query,await parse(query));
 const {c,req}=plans.get(query),main=c.find(x=>x.isMain);
 const parents=main?.parents??[];
 const labels=parents.flatMap(p=>[p,...(s.aliasCache.get(p.toLowerCase())??[])]);
 const broad=labels.some(t=>t.length>3&&load('TextUtils').searchAliasCount([heading,parent,grandparent].join(' '),t,[],1)>0);
 const site=/mammary|молочн\S* желез/iu,group=/tumou?r|neoplas|образован|опухол/iu;
 const profile=h=>site.test(h)&&group.test(h);
 const subtype=query==='карцинома молочной железы'?/\bcarcinoma\b|(?:^|\s)карцином/iu:query==='аденокарцинома молочных желез'?/\badenocarcinoma\b|аденокарцином/iu:null;
 const cautious=!!subtype&&parents.some(p=>site.test(p))&&((profile(heading)&&subtype.test(body))||(profile(parent)&&subtype.test(heading)))&&!/excluded|pulmonary|of the lung/i.test(body);
 log('control',{query,heading,body,parent,grandparent,parents,expected,broad,cautious,current:q.assessRetrieval(heading,body,req,query).status});
}

for(const n of [95,96]){
 const target={filePath:'book.md',heading:'Mammary gland tumors',headingRaw:'Mammary gland tumors [[book.pdf#page=700]]',score:1,sectionText:'',relatedTopic:true,queryEvidence:'related',matchKind:'heading'};
 const rows=Array.from({length:n},(_,i)=>({filePath:'book.md',heading:'Образования кожи '+i,score:100-i,sectionText:'Дифференциальный диагноз включает образования молочной железы.',queryEvidence:'topic',matchKind:'heading'}));
 const state={...qs};const out=await new Collector({}).filterAndFallbackCandidates([...rows,target],c,{deepMode:true},bundle([]),[],state);
 const ready=q.completeSearchBundle(bundle([]),c,state);
 log('boundary',{position:n+1,quality:target.retrievalQuality.reason,pool:out.candidates.includes(target),reserve:state.shelfCandidates.includes(target),shelf:ready.cursor?.shelf.some(x=>x.heading===target.heading)});
}
})().catch(e=>{console.error(e);process.exitCode=1});

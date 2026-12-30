const fs=require('node:fs'),{load,TFile,planner}=require(process.cwd()+'/tests/runtime.cjs');
const q=load('library/RetrievalQuality'),d=load('library/LibraryAliasDictionary'),b=load('concepts/ConceptBuilder'),rt=load('concepts/RoleTelemetry');
(async()=>{
const s=d.createEmptyAliasState(),file=new TFile('medical-translations.json');
await d.loadTranslationsFile({vault:{getAbstractFileByPath:()=>file,read:async()=>fs.readFileSync(process.argv[2],'utf8')}},file.path,s);
async function parse(query){
 const sink=rt.createRoleTelemetrySink();
 const c=(await b.buildConcepts(query,s,undefined,undefined,{roleTelemetry:sink,useVaultContext:false,useIntentResolver:true})).filter(x=>x.terms.length);
 const plan=planner.buildSearchPlan(c,null),roleTelemetry=rt.finalizeRoleTelemetry(sink,t=>b.isTokenCoveredByConcept(t,c));
 const qs={plan,roleTelemetry,se:{unifiedExtendedPass:true,extendedPassMinCandidates:8}};
 return {req:q.searchRequirements(c,qs),input:roleTelemetry.tokens.map(t=>t.token).join(' ')};
}
const cases=[
 ['панкреатит','Pancreatitis','Gastroenteritis'],
 ['сахарный диабет','Diabetes mellitus','Hyperadrenocorticism'],
 ['гипертиреоз кошек','Hyperthyroidism','Chronic kidney disease'],
 ['хроническая болезнь почек','Chronic kidney disease','Pyelonephritis'],
 ['атопический дерматит','Atopic dermatitis','Scabies'],
 ['эпилепсия','Epilepsy','Syncope'],
 ['пиометра','Pyometra','Pregnancy'],
 ['гипоадренокортицизм','Hypoadrenocorticism','Acute kidney injury'],
 ['астма кошек','Asthma','Bronchitis'],
 ['гипотиреоз','Hypothyroidism','Alopecia'],
 ['цистит','Cystitis','Urolithiasis'],
 ['пневмония','Pneumonia','Pulmonary edema']
];
console.log('| Запрос | Обязательные понятия | Правило включено | Конкурент | Сдвиг | При подмене на Osteosarcoma |');
console.log('|---|---|---|---|---|---|');
for(const [query,heading,side] of cases){
 const {req,input}=await parse(query), rank=q.chapterDemotion(req,input);
 const trial=(title,text='A differential diagnosis is '+heading+'.')=>{
   const rows=[0,1];
   rank?.(rows,[{heading:title,matchExcerpt:text},{heading,matchExcerpt:heading+' is discussed.'}]);
   return rows[0]?'да':'нет';
 };
 console.log('|',query,'|',req.map(x=>x.source).join(', '),'|',rank?'да':'нет','|',side,'|',trial(side),'|',trial('Osteosarcoma'),'|');
 if(trial('Osteosarcoma','A differential diagnosis is '+heading+'. Management of '+heading+' is discussed in detail.')==='да')throw Error(query);
}
console.log('\n| Запрос | Обязательные понятия | Правило включено |\n|---|---|---|');
for(const query of ['панкреатит лечение','лечение сахарного диабета у собак','гипертиреоз кошек терапия','преднизолон дозировка кошка','противопоказания мелоксикама','фуросемид побочные эффекты','инсулин при сахарном диабете','инфузионная терапия','рвота у собак','одышка у кошек','панкреатит дифференциальная диагностика','сравнение панкреатита и гастроэнтерита']){
 const {req,input}=await parse(query);
 console.log('|',query,'|',req.map(x=>x.source).join(', '),'|',q.chapterDemotion(req,input)?'да':'нет','|');
}
console.log('\n| Запрос | Фрагмент в Mastitis | Сдвиг за Pancreatitis |\n|---|---|---|');
for(const query of ['панкреатит','панкреатит лечение','панкреатит дифференциальная диагностика']){
 const {req,input}=await parse(query);
 for(const matchExcerpt of ['A differential diagnosis is pancreatitis.', 'A differential diagnosis is pancreatitis. Treatment and contraindications are discussed below.', 'A differential diagnosis is pancreatitis. Treatment of pancreatitis and contraindications are discussed below.']){
  const rows=[0,1];
  q.chapterDemotion(req,input)?.(rows,[{heading:'Mastitis',matchExcerpt},{heading:'Pancreatitis'}]);
  console.log('|',query,'|',matchExcerpt,'|',rows[0]?'да':'нет','|');
 }
}
})();

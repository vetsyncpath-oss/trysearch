// Run with NODE_PATH pointing to TypeScript, optionally passing a previous
// RetrievalQuality.ts snapshot. This measures CPU work, not real vault latency.
const fs=require('node:fs'),ts=require('typescript');
const {load}=require('./runtime.cjs');
const current=load('library/RetrievalQuality');
let previous;
if(process.argv[2]){
 const module={exports:{}};
 const js=ts.transpileModule(fs.readFileSync(process.argv[2],'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 new Function('module','exports','require',js)(module,module.exports,s=>load(s.startsWith('../')?s.slice(3):'library/'+s.slice(2)));
 previous=module.exports;
}
const requirements=current.searchRequirements([
 {source:'разрыв',terms:['разрыв','rupture','tear'],class:'nosology',isMain:true},
 {source:'мочевой пузырь',terms:['мочевой пузырь','urinary bladder'],class:'anatomy',isMain:false},
]);
const text='При разрыве мочевого пузыря показано обследование.\n\n'+'Общие положения и принципы диагностики пациентов. '.repeat(8000);
const result={chars:text.length,samples:10};
for(const [name,impl] of [['before',previous],['after',current]]){
 if(!impl)continue;
 impl.assessRetrieval('Урология',text,requirements);
 const samples=[];
 for(let i=0;i<10;i++){
  const start=performance.now();const proof=impl.assessRetrieval('Урология',text,requirements);
  samples.push(performance.now()-start);if(proof.status!=='direct')throw Error('evidence lost');
 }
 samples.sort((a,b)=>a-b);result[name]={medianMs:samples[5],minMs:samples[0],maxMs:samples[9]};
}
console.log(JSON.stringify(result,null,2));

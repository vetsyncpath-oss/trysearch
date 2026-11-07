const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const {load,TFile}=require('./runtime.cjs');
const {DebugLogger}=load('DebugLogger');
const source=fs.readFileSync(path.join(__dirname,'../library/GoldenBatchRunner.ts'),'utf8');
const mod={exports:{}};
new Function('module','exports','require',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(mod,mod.exports,s=>{
 if(s==='obsidian')return{TFile,Notice:class{}};
 if(s.endsWith('DebugLogger'))return{DebugLogger};
 if(s.endsWith('searchEngine'))return load('types/searchEngine');
 throw Error(s);
});
const {DIAGNOSTIC_QUERIES,runGoldenBatch,diagnosticSnapshot}=mod.exports;
function fixture(gather){
 const files=new Map(),dirs=new Set();
 const adapter={exists:async p=>dirs.has(p)||files.has(p),mkdir:async p=>dirs.add(p),write:async(p,s)=>files.set(p,JSON.parse(s))};
 const plugin={settings:{},manifest:{version:'test'},app:{vault:{adapter,getFiles:()=>[new TFile('book.md')]}},libraryRetriever:{gather}};
 return{plugin,files,adapter};
}
test('exact queries, incremental logs, full output and continued errors',async()=>{
 let calls=0;
 const f=fixture(async(query,opts)=>{
  assert.equal(query,DIAGNOSTIC_QUERIES[calls]);
  assert.equal(opts.deferredExtendedPass,false);assert.equal(opts.cancellationKey,'golden-diagnostic');
  assert.ok([...f.files.values()].some(v=>v.id===`q${String(calls+1).padStart(2,'0')}`&&v.status==='running'));
  if(calls>0)assert.ok([...f.files.values()].some(v=>v.id===`q${String(calls).padStart(2,'0')}`&&v.finishedAt));
  calls++;DebugLogger.lib.debug('query diagnostics',{query});
  if(calls===2)throw Error('fixture failure');
  return{hits:[],cursor:{shelf:[{heading:query,score:42,pages:[2,3]}]},trace:{query},source:'library'};
 });
 const report=await runGoldenBatch(f.plugin),summary=f.files.get(report);
 assert.equal(calls,37);assert.equal(summary.completed.length,37);assert.equal(summary.status,'completed-with-errors');assert.equal(summary.corpusChanged,false);
 const q1=f.files.get(summary.completed[0].file),q2=f.files.get(summary.completed[1].file);
 assert.equal(q1.logs[0].message,'query diagnostics');assert.deepEqual(q1.bundle.cursor.shelf[0].pages,[2,3]);
 assert.equal(q2.error.message,'fixture failure');assert.equal(q2.status,'error');assert.equal(q2.bundle,undefined);
 assert.equal(DebugLogger.isEnabled(),false);assert.equal(DIAGNOSTIC_QUERIES[6],'повышение билирубина, ГГТ');
});
test('batch lock rejects overlap and releases after failure',async()=>{
 let release;const gate=new Promise(r=>release=r);
 const f=fixture(async()=>{await gate;return{hits:[],trace:{}}});
 const first=runGoldenBatch(f.plugin);await assert.rejects(runGoldenBatch(f.plugin),/уже выполняется/);
 release();await first;
 f.adapter.write=async()=>{throw Error('disk full')};await assert.rejects(runGoldenBatch(f.plugin),/disk full/);
 f.adapter.write=async()=>{};await runGoldenBatch(f.plugin);
});
test('invalid run counts rejected',async()=>{
 const f=fixture(async()=>{throw Error('must not execute')});
 for(const n of [0,-1,1.5,NaN,Infinity,11])await assert.rejects(runGoldenBatch(f.plugin,n),/runs/);
 assert.equal(f.files.size,0);
});
test('snapshot preserves repeated references, cycles and nonfinite scores',()=>{
 const shared={score:Infinity};const v={a:shared,b:shared};v.self=v;
 assert.deepEqual(diagnosticSnapshot(v),{a:{score:'Infinity'},b:{score:'Infinity'},self:'[Circular]'});
});
test('logger captures with console disabled, failing sink does not break search',()=>{
 let n=0;const a=DebugLogger.subscribe(()=>{throw Error('sink')});const b=DebugLogger.subscribe(()=>n++);
 DebugLogger.lib.debug('captured');a();b();DebugLogger.lib.debug('ignored');assert.equal(n,1);
});
test('trace invariant detects shelf, navigation and error changes',()=>{
 const {bundleSnapshotKey}=load('library/SearchTrace');
 const a={id:'x',hits:[],shelf:[{score:1}],navStatus:'ok'};
 assert.notEqual(bundleSnapshotKey(a),bundleSnapshotKey({...a,shelf:[{score:2}]}));
 assert.notEqual(bundleSnapshotKey(a),bundleSnapshotKey({...a,error:'failure'}));
 assert.notEqual(bundleSnapshotKey(a),bundleSnapshotKey({...a,navStatus:'miss'}));
 assert.equal(bundleSnapshotKey(a),bundleSnapshotKey({...a,trace:{},ms:3}));
});

test("additional queries preserve exact spelling and order",()=>{
 assert.deepEqual(DIAGNOSTIC_QUERIES.slice(10),["атопический дерматит диагностика", "АИГА", "разрыв мочевого пузыря", "повышение ГГТ", "понижение ГГТ", "аускультация брюшной полости", "токсоплазмоз ПЦР", "диагностическая лапаротомия", "хроническая рвота собака", "острая задержка мочи кошка", "мегаколон", "уремия", "побочные эффекты антикоагулянты", "атаксия дифференциальная диагностика", "нейтропения причины", "коллоидные растворы введение", "респираторный дистресс-синдром", "трихобластома морфология", "трихобластома морфологическая картина", "эритропоэтин при анемии", "мандибулэктомия", "мандибулэктомия край", "пододерматит", "пододерматит терапия", "инфузионная терапия основные принципы", "хроническая болезнь почек антибиотики", "гиповолемия коррекция"]);
});

test('golden distinguishes execution success from verified alternatives and missing shelf entries',()=>{
 const {goldenQualityChecks}=mod.exports;
 const check=goldenQualityChecks({hits:[{filePath:'surgery',heading:'Laparotomy'}],cursor:{shelf:Array.from({length:5},()=>({outlinePath:'drug',heading:'Trazodone',retrievalQuality:{status:'incidental'}}))}});
 assert.equal(check.relevance,'unjudged');assert.equal(check.belowTarget,true);assert.equal(check.verifiedSwitchable,0);
 assert.equal(check.deliveredMissingFromShelf[0].heading,'Laparotomy');assert.equal(check.judgments.top1Relevant,null);
});
test('golden independently opens shelf targets and persists navigation failures',async()=>{
 const f=fixture(async()=>({hits:[{filePath:'book',heading:'Direct',text:'text'}],cursor:{shelf:[{outlinePath:'book',heading:'Direct'}]},trace:{}}));
 let opened=0;
 f.plugin.libraryRetriever.gatherSwitchToShelfIndex=async(cursor,index)=>{opened++;cursor.shelf[index].visited=true;return{hits:[{filePath:'other',heading:'wrong',text:'text'}]};};
 const file=await runGoldenBatch(f.plugin,1,'deep');const summary=f.files.get(file);
 assert.equal(summary.mode,'deep');assert.equal(opened,37);
 assert.equal(summary.completed[0].navigation[0].status,'empty-or-different-target');
 assert.ok(summary.completed[0].warnings.includes('navigation-not-confirmed'));
 assert.ok(summary.completed[0].warnings.includes('no-verified-opened-candidates'));
 assert.ok(f.files.get(summary.completed[0].navigation[0].file).bundle);
});
test('golden separates shelf population from direct-match coverage',()=>{
 const {goldenQualityChecks}=mod.exports;
 const check=goldenQualityChecks({hits:[],cursor:{shelf:Array.from({length:5},(_,i)=>({outlinePath:'book'+i,heading:'Topic',retrievalQuality:{status:i?'partial':'direct'}}))}});
 assert.equal(check.belowTarget,false);assert.equal(check.verifiedBelowTarget,true);
 assert.equal(check.verifiedSwitchable,1);assert.equal(check.partialSwitchable,4);assert.equal(check.candidateShortfall,0);
});
test('weak candidates count toward shelf size but never count as verified evidence',()=>{
 const shelf=Array.from({length:5},(_,i)=>({outlinePath:'book'+i,heading:'Topic',isWeakAlternative:true,needsSourceCheck:true,retrievalQuality:{status:'direct'}}));
 const check=mod.exports.goldenQualityChecks({hits:[],cursor:{shelf}});
 assert.equal(check.belowTarget,false);assert.equal(check.candidateShortfall,0);
 assert.equal(check.weakSwitchable,5);assert.equal(check.verifiedSwitchable,0);assert.equal(check.verifiedBelowTarget,true);
 assert.equal(load('library/SearchEvidence').supportedResultCount(shelf),0);
});
test('candidate-only output is recorded without claiming a verified answer',async()=>{
 const shelf=Array.from({length:5},(_,i)=>({outlinePath:'book'+i,heading:'Topic',isWeakAlternative:true}));
 const f=fixture(async()=>({source:'none',hits:[],cursor:{shelf,shelfOnly:true},trace:{}}));
 const report=await runGoldenBatch(f.plugin),summary=f.files.get(report),first=f.files.get(summary.completed[0].file);
 assert.equal(first.status,'ok');assert.ok(first.warnings.includes('no-verified-answer'));
});
test('incomplete search and failed navigation are warned even when the query is technically ok',async()=>{
 const shelf=Array.from({length:5},(_,i)=>({outlinePath:'book'+i,heading:'Topic '+i,retrievalQuality:{status:'partial'}}));
 const f=fixture(async()=>({source:'library',hits:[{filePath:'book0',heading:'Topic 0',text:'partial'}],cursor:{shelf},trace:{},searchIncomplete:{reason:'linear-files',total:49,remaining:1}}));
 f.plugin.libraryRetriever.gatherSwitchToShelfIndex=async()=>{throw Error('navigation failed');};
 const report=await runGoldenBatch(f.plugin),summary=f.files.get(report),first=f.files.get(summary.completed[0].file);
 assert.equal(first.status,'ok');assert.equal(first.quality.belowTarget,false);assert.equal(first.quality.verifiedBelowTarget,true);
 for(const warning of ['search-incomplete','fewer-than-five-verified-shelf-candidates','navigation-not-confirmed','navigation-error','no-verified-opened-candidates'])
  assert.ok(first.warnings.includes(warning),warning);
});

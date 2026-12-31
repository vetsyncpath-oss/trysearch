// Run from workspace with NODE_PATH pointing to TypeScript. Pass source roots.
const path=require('node:path');
const assert=require('node:assert/strict');
async function check(root){
 const {load,methodClass,planner,DebugLogger,TFile}=require(path.resolve(root,'tests/runtime.cjs'));
 const LibraryCascadeSearch=methodClass('library/LibraryCascadeSearch.ts','LibraryCascadeSearch',['executeLibrarySearch','executeMultiPassSearch','deduplicateResults'],{...planner,DebugLogger,TFile,isMainConcept:c=>c.isMain===true,ANATOMY_INDICATORS:new Set()});
 const {SearchExecution}=load('library/SearchExecution');
 const concept={source:'панкреатит',class:'nosology',isMain:true,terms:['панкреатит'],weight:3,parents:[],synonyms:[]};
 const pass=new LibraryCascadeSearch();pass.host={DEFAULT_MAX_HITS:6,plugin:{}};
 for (const deepMode of [false,true]){
  const original=global.setTimeout;
  const timers=[];
  global.setTimeout=(fn,delay)=>{if(!delay)return original(fn,0);const id={fn,delay};timers.push(id);return id};
  const clear=global.clearTimeout;global.clearTimeout=id=>{id.cleared=true};
  try{
   let release,finished=false;
   const execution=new SearchExecution();
   const api={searchByTerms:()=>new Promise(resolve=>release=resolve)};
   const work=pass.executeMultiPassSearch(api,null,[],[],[],{execution,deepMode},[concept],'панкреатит',{execution}).then(x=>{finished=true;return x});
   for(let k=0;k<20 && !release;k++)await new Promise(resolve=>original(resolve,2));
   if (!release) throw Error(JSON.stringify({root,timers,finished}));
   const checkpoint=deepMode?20000:5000;
   const active=timers.filter(t=>!t.cleared);
   assert.equal(active.length,1);
   const timeout=active[0].delay;
   assert.ok(timeout>checkpoint);
   assert.equal(finished,false);
   active[0].fn();
   const result=await work;release([]);
   assert.equal(result.searchTimedOut,true);
   console.log(JSON.stringify({root,deepMode,checkpoint,timeout,searchTimedOut:result.searchTimedOut}));
  }finally{global.setTimeout=original;global.clearTimeout=clear}
 }
}
(async()=>{for(const root of process.argv.slice(2))await check(root)})();

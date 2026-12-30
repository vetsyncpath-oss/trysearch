const {load,TFile,DebugLogger}=require(process.cwd()+'/tests/runtime.cjs');
const {BodySearchCache,BODY_SEARCH_CACHE_VERSION}=load('library/BodySearchCache');
const assert=require('node:assert/strict');
global.window=global;
const logs=[];
DebugLogger.cache={info:(s,data)=>logs.push([s,data]),warn:(s,data)=>logs.push([s,data]),error:console.error};
const dir='plugin',path=dir+'/.body-search-cache.json',dict=dir+'/medical-translations.json';
const disk=new Map([[dict,'{}']]);
const adapter={exists:async p=>disk.has(p),read:async p=>disk.get(p),write:async(p,v)=>disk.set(p,v),
 remove:async p=>disk.delete(p),rename:async(p,q)=>{disk.set(q,disk.get(p));disk.delete(p)},list:async()=>({files:[],folders:[]})};
const good=new TFile('good.translations.md'),bad=new TFile('empty.translations.md');
const files=new Map([[good.path,good]]);
const app={vault:{adapter,getAbstractFileByPath:p=>files.get(p)},plugins:{plugins:{pdf:{pdfToMdMap:new Map(),storage:{parseMarkdownOverlay(){}}}}}};
const create=()=>new BodySearchCache(app,{manifest:{dir}});
(async()=>{
const entry={transPath:good.path,pdfPath:'a.pdf',mtime:1,termPages:{},topicPages:{}};
disk.set(path,JSON.stringify({version:BODY_SEARCH_CACHE_VERSION,lastBuilt:123,dictionaryVersion:await create().getDictionaryVersion(),files:{[good.path]:entry}}));
async function boot(){
 logs.length=0;
 app.plugins.plugins.pdf.pdfToMdMap=new Map([...files.keys()].map(k=>[k,k]));
 const b=create(),attempts=[];
 await b.load();assert.equal(b.getStatus().filesCount,1);
 b.ensureDictionarySet=async()=>{};
 b.rebuildFile=async p=>{attempts.push(p);return b.buildFileIndex(p,'',new Map())};
 await b.preloadIfStale();
 for(let i=0;i<100 && !logs.some(([s])=>/cache fresh|background rebuild complete/.test(s));i++)await new Promise(r=>setTimeout(r,5));
 assert.ok(logs.some(([s])=>/cache fresh|background rebuild complete/.test(s)));
 const saved=JSON.parse(disk.get(path));
 console.log(JSON.stringify({attempts,lastBuiltChanged:saved.lastBuilt!==previous,files:Object.keys(saved.files),events:logs.filter(([s])=>/preloadIfStale|no pages/.test(s))}));
 previous=saved.lastBuilt;
 return attempts;
}
let previous=123;
assert.deepEqual(await boot(),[]);assert.deepEqual(await boot(),[]);
files.set(bad.path,bad);
assert.deepEqual(await boot(),[bad.path]);assert.deepEqual(await boot(),[bad.path]);
files.delete(bad.path);good.stat.mtime=2;assert.deepEqual(await boot(),[good.path]);
})();

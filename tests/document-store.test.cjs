const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const {load,methodClass,TFile,DebugLogger}=require('./runtime.cjs');
const {TranslationDocumentStore,getTranslationDocumentStore,StaleTranslationDocumentError}=load('pdf/TranslationDocumentStore');
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};};
function fixture(content='## Page 1\nтрихобластома\n## Page 2\nморфология'){
 const file=new TFile('book.translations.md'),pdf=new TFile('book.pdf');
 const files=new Map([[file.path,file],[pdf.path,pdf]]),events=new Map();let reads=0;
 const vault={getAbstractFileByPath:p=>files.get(p),cachedRead:async()=>{reads++;return content;},on:(e,fn)=>{const list=events.get(e)||[];list.push(fn);events.set(e,list);}};
 return {file,pdf,files,app:{vault},reads:()=>reads,setContent:s=>{content=s;},emit:(e,...args)=>{for(const fn of events.get(e)||[])fn(...args);}};
}
test('concurrent readers share one read and one parse; warm views retain identity',async()=>{
 const f=fixture(),store=new TranslationDocumentStore(f.app),gate=deferred();let reads=0,parses=0;
 f.app.vault.cachedRead=()=>{reads++;return gate.promise;};
 const a=store.get(f.file),b=store.get(f.file);gate.resolve('text');
 const [first,second]=await Promise.all([a,b]);assert.equal(first,second);assert.equal(reads,1);
 const owner={};const build=()=>{parses++;return new Map([[1,'text']]);};
 assert.equal(store.view(first,owner,'pages',build,()=>8),store.view(second,owner,'pages',build,()=>8));
 assert.equal(await store.get(f.file),first);assert.equal(parses,1);assert.equal(store.stats().joins,1);
});
test('modify during read rejects stale data and old finally cannot drop replacement',async()=>{
 const f=fixture(),store=new TranslationDocumentStore(f.app),old=deferred(),fresh=deferred();let calls=0;
 f.app.vault.cachedRead=()=>++calls===1?old.promise:fresh.promise;
 const a=store.get(f.file);await Promise.resolve();
 f.emit('modify',f.file);const b=store.get(f.file);await Promise.resolve();
 const rejected=assert.rejects(a,StaleTranslationDocumentError);old.resolve('old');await rejected;
 assert.equal(store.stats().pending,1);fresh.resolve('new');assert.equal((await b).content,'new');
 assert.equal((await store.get(f.file)).content,'new');assert.equal(calls,2);
});
test('same-mtime modify, size changes, delete/recreate and rename invalidate views',async()=>{
 const f=fixture(),store=new TranslationDocumentStore(f.app);
 let old=await store.get(f.file);f.emit('modify',f.file);assert.equal(store.isCurrent(old),false);
 let current=await store.get(f.file);f.file.stat.size++;assert.equal(store.isCurrent(current),false);
 old=await store.get(f.file);f.files.delete(f.file.path);f.emit('delete',f.file);
 assert.equal(store.isCurrent(old),false);await assert.rejects(store.get(f.file),StaleTranslationDocumentError);
 const replacement=new TFile(f.file.path);f.files.set(replacement.path,replacement);f.emit('create',replacement);
 current=await store.get(replacement);const prev=replacement.path;f.files.delete(prev);replacement.path='renamed.md';f.files.set(replacement.path,replacement);f.emit('rename',replacement,prev);
 assert.equal(store.isCurrent(current),false);assert.equal((await store.get(replacement)).path,'renamed.md');
});
test('read/parse failures are retriable; legitimate null views are memoized',async()=>{
 const f=fixture(),store=new TranslationDocumentStore(f.app);let calls=0;
 f.app.vault.cachedRead=async()=>{if(++calls===1)throw Error('read error');return 'ok';};
 await assert.rejects(store.get(f.file),/read error/);const doc=await store.get(f.file),owner={};
 assert.throws(()=>store.view(doc,owner,'x',()=>{throw Error('parse error');},()=>0));
 assert.equal(store.view(doc,owner,'x',()=>null,()=>0),null);
 assert.equal(store.view(doc,owner,'x',()=>{throw Error('must hit negative');},()=>0),null);
 assert.equal(calls,2);
});
test('byte budget evicts LRU documents and oversized documents are usable but not retained',async()=>{
 const f=fixture('a'),store=new TranslationDocumentStore(f.app,600,10),owner={};
 await store.get(f.file);await store.get(f.pdf);await store.get(f.file);
 const third=new TFile('third.md');f.files.set(third.path,third);await store.get(third);
 assert.equal(store.stats().documents,2);assert.ok(store.stats().retainedBytes<=600);
 await store.get(f.pdf);assert.equal(f.reads(),4);
 const doc=await store.get(f.file);assert.equal(store.view(doc,owner,'big',()=> 'x'.repeat(1000),x=>x.length*2).length,1000);
 assert.ok(store.stats().retainedBytes<=600);assert.equal(store.stats().documents,0);
 assert.equal(store.view(doc,owner,'big',()=>{throw Error('duplicate');},()=>0).length,1000);
});
test('clear during pending read cannot repopulate; stores are isolated by vault',async()=>{
 const f=fixture(),other=fixture(),store=getTranslationDocumentStore(f.app),gate=deferred();
 assert.equal(store,getTranslationDocumentStore(f.app));assert.notEqual(store,getTranslationDocumentStore(other.app));
 f.app.vault.cachedRead=()=>gate.promise;const task=store.get(f.file);await Promise.resolve();store.clear();
 const rejected=assert.rejects(task,StaleTranslationDocumentError);gate.resolve('stale');await rejected;
 assert.equal(store.stats().documents,0);
});
// Load the real helper class; missing full-plugin settings/discovery modules are stubbed.
DebugLogger.pdf=DebugLogger.lib;
const helperFile=path.join(__dirname,'../pdf/PdfTranslationHelper.ts');
const compiled=ts.transpileModule(fs.readFileSync(helperFile,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const mod={exports:{}};
new Function('module','exports','require',compiled)(mod,mod.exports,s=>{
 if(s==='obsidian')return {TFile};if(s==='../types')return {DEFAULT_PDF_EXTRACTION_SETTINGS:{}};
 if(s==='../PluginDiscovery')return {};
 if(s==='../DebugLogger')return {DebugLogger};return load(path.relative(path.join(__dirname,'..'),path.resolve(path.dirname(helperFile),s)));
});
const {PdfTranslationHelper}=mod.exports;
function helper(f){
 const h=new PdfTranslationHelper(f.app);let parses=0,renders=0;
 const plugin={storage:{parseMarkdownOverlay:()=>{parses++;return {pageOverlays:{1:[{text:'трихобластома'}],2:[{text:'морфология'}]}};}},pdfToMdMap:new Map()};
 h.translationPlugin=plugin;
 h.extractTextFromOverlays=(ov,heading,_chrome,skip)=>{renders++;return ov.map(x=>x.text).join(' ')+'|'+(heading||'')+'|'+skip+'|'+(h.layoutOptions.marker||'');};
 return {h,plugin,parses:()=>parses,renders:()=>renders};
}
test('real PDF single/bulk paths share raw parse across windows, headings and settings',async()=>{
 const f=fixture(),{h,parses,renders}=helper(f);
 const [a,b]=await Promise.all([h.getTranslationForPage(f.file,1,f.pdf,'A'),h.getTranslationForPages(f.file,[2,2,99],f.pdf,'B',true)]);
 assert.equal(a,'трихобластома|A|false|');assert.equal(b.get(2),'морфология|B|true|');assert.equal(b.has(99),false);
 assert.equal(f.reads(),1);assert.equal(parses(),1);assert.equal(renders(),2);
 await h.getTranslationForPages(f.file,[1],f.pdf,'A');await h.getTranslationForPages(f.file,[99],f.pdf,'B',true);
 assert.equal(renders(),2);h.setLayoutOptions({marker:'changed'});
 assert.equal(await h.getTranslationForPage(f.file,1,f.pdf,'A'),'трихобластома|A|false|changed');
 assert.equal(parses(),1);assert.equal(f.reads(),1);
 h.clearStructuredTextCache();await h.getTranslationForPage(f.file,1,f.pdf,'A');assert.equal(renders(),4);assert.equal(parses(),1);
});
test('body page view and PDF extraction share read but retain distinct extraction semantics',async()=>{
 const f=fixture(),{h,parses}=helper(f);
 const token={prototype:{parsePagesSorted(){}}};
 const Body=methodClass('library/BodySearchCache.ts','BodySearchCache',['getPagesMapCached','getDocumentPages','parseDocumentPages','parsePageSectionSorted'],{TFile,DebugLogger,getTranslationDocumentStore,StaleTranslationDocumentError,BodySearchCache:token});
 const body=new Body();body.app=f.app;
 const [pages]=await Promise.all([body.getPagesMapCached(f.file.path),h.getTranslationForPages(f.file,[1,2],f.pdf)]);
 assert.deepEqual(pages.get(1),{ru:'трихобластома',en:''});assert.equal(f.reads(),1);assert.equal(parses(),1);
 assert.equal(await body.getPagesMapCached(f.file.path),pages);
 f.emit('modify',f.file);const fresh=await body.getPagesMapCached(f.file.path);assert.notEqual(fresh,pages);
 await h.getTranslationForPage(f.file,1,f.pdf);assert.equal(f.reads(),2);assert.equal(parses(),2);
});
test('parser replacement and PDF identity cannot reuse old rendered text',async()=>{
 const f=fixture(),{h,plugin,parses}=helper(f);
 await h.getTranslationForPage(f.file,1,f.pdf);
 plugin.storage.parseMarkdownOverlay=(_content,pdf)=>({pageOverlays:{1:[{text:pdf.path}]}});
 assert.match(await h.getTranslationForPage(f.file,1,f.pdf),/^book.pdf/);
 const other=new TFile('other.pdf');assert.match(await h.getTranslationForPage(f.file,1,other),/^other.pdf/);
 assert.equal(f.reads(),1);assert.equal(parses(),1);
});
test('PDF parse error is unavailable, not a permanently negative page',async()=>{
 const f=fixture(),{h,plugin}=helper(f);let calls=0;
 plugin.storage.parseMarkdownOverlay=()=>{if(++calls===1)throw Error('temporary');return {pageOverlays:{1:[{text:'recovered'}]}};};
 assert.equal(await h.getTranslationForPage(f.file,1,f.pdf),null);
 assert.match(await h.getTranslationForPage(f.file,1,f.pdf),/^recovered/);assert.equal(calls,2);assert.equal(f.reads(),1);
});

test('heading position reuses overlays already parsed by page extraction',async()=>{
 const f=fixture(),{h,parses}=helper(f);
 await h.getTranslationForPage(f.file,1,f.pdf);
 h.buildNormalizedItems=ov=>({items:ov.map(x=>({text:x.text,ot:'',t:0.2})),bodyFs:12});
 assert.deepEqual(await h.getHeadingPosition(f.file,1,f.pdf,'трихобластома'),{t:0.2});
 assert.equal(f.reads(),1);assert.equal(parses(),1);
});
test('malformed parser response is retriable and not a cached absence',async()=>{
 const f=fixture(),{h,plugin}=helper(f);let calls=0;
 plugin.storage.parseMarkdownOverlay=()=>++calls===1?null:{pageOverlays:{1:[{text:'recovered'}]}};
 assert.equal(await h.getTranslationForPage(f.file,1,f.pdf),null);
 assert.match(await h.getTranslationForPage(f.file,1,f.pdf),/^recovered/);assert.equal(calls,2);
});
test('invalidation of an evicted snapshot cannot yield stale evidence',async()=>{
 const f=fixture(),store=new TranslationDocumentStore(f.app,1),doc=await store.get(f.file);
 assert.equal(store.isCurrent(doc),true);f.emit('modify',f.file);
 assert.equal(store.isCurrent(doc),false);
 assert.throws(()=>store.view(doc,{},'x',()=>true,()=>1),StaleTranslationDocumentError);
});
test('body index rebuild cannot commit a snapshot modified during asynchronous indexing',async()=>{
 const f=fixture(),entered=deferred(),release=deferred();
 const Body=methodClass('library/BodySearchCache.ts','BodySearchCache',['rebuildFileInner'],{TFile,DebugLogger,getTranslationDocumentStore});
 const body=new Body();Object.assign(body,{app:f.app,cacheGen:0,getFileEpoch:()=>0,
  cache:{files:new Map()},getDocumentPages:()=>new Map([[1,{ru:'text',en:''}]]),
  buildFileIndex:async()=>{entered.resolve();await release.promise;return {termPages:new Map(),pagesCount:1};},
  markDirty:()=>assert.fail('stale index committed')});
 const task=body.rebuildFileInner(f.file.path);await entered.promise;f.emit('modify',f.file);release.resolve();
 assert.equal(await task,null);assert.equal(body.cache.files.size,0);
});

function emptyBodyCache(f) {
 const {BodySearchCache}=load('library/BodySearchCache');
 const body=new BodySearchCache(f.app,{});
 body.cache={files:new Map()};
 body.ensureDictionarySet=async()=>{};
 body.dictionarySet=new Set(['трихобластома']);
 body.extractPdfPath=()=>f.pdf.path;
 body.markDirty=()=>{};
 return body;
}

test('cold body index stops parsing when its last search is cancelled and reuses the raw read on retry',async()=>{
 const {SearchExecution,SearchCancelledError}=load('library/SearchExecution');
 const f=fixture(),body=emptyBodyCache(f),execution=new SearchExecution();
 const parse=body.parsePageSectionSorted.bind(body);
 let parsed=0;
 body.parsePageSectionSorted=section=>{
  if(++parsed===1){
   setTimeout(()=>execution.cancel(),0);
   const deadline=performance.now()+10;
   while(performance.now()<deadline){}
  }
  return parse(section);
 };
 await assert.rejects(body.get(f.file.path,execution),SearchCancelledError);
 assert.equal(parsed,1);
 assert.equal(body.cache.files.size,0);
 const entry=await body.get(f.file.path);
 assert.equal(f.reads(),1);
 assert.deepEqual(entry.termPages.get('трихобластома'),[1]);
 assert.equal(entry.pagesCount,2);
});

test('one cancelled search keeps the shared cold body index alive for another consumer',async()=>{
 const {SearchExecution,SearchCancelledError}=load('library/SearchExecution');
 const f=fixture(),body=emptyBodyCache(f),execution=new SearchExecution(),read=deferred();
 let reads=0,parses=0;
 f.app.vault.cachedRead=()=>{reads++;return read.promise;};
 const parse=body.parsePageSectionSorted.bind(body);
 body.parsePageSectionSorted=section=>{parses++;return parse(section);};
 const old=body.get(f.file.path,execution),current=body.get(f.file.path);
 const cancelled=assert.rejects(old,SearchCancelledError);execution.cancel();await cancelled;
 read.resolve('## Page 2\nморфология\n## Page 1\nтрихобластома\n## Page 3\n');
 const entry=await current;
 assert.equal(entry,await body.get(f.file.path));
 assert.equal(reads,1);
 assert.equal(parses,3);
 assert.deepEqual(entry.termPages.get('трихобластома'),[1]);
 assert.deepEqual([...await body.getPagesMapCached(f.file.path)].map(([page])=>page),[2,1]);
});

test('cold batch limits concurrent reads and searches the last scoped file',async()=>{
 const f=fixture(),body=emptyBodyCache(f);
 const files=Array.from({length:8},(_,index)=>new TFile(`book-${index}.translations.md`));
 for(const file of files)f.files.set(file.path,file);
 let active=0,peak=0;
 const started=[];
 f.app.vault.cachedRead=async file=>{
  peak=Math.max(peak,++active);started.push(file.path);
  await new Promise(resolve=>setTimeout(resolve,2));active--;
  return file===files.at(-1)?'## Page 1\nтрихобластома':'## Page 1\nморфология';
 };
 const concept={terms:['трихобластома'],source:'трихобластома',class:'nosology',isMain:true,weight:1};
 const result=await body.searchBatch(files.map(file=>file.path),[concept]);
 assert.equal(peak,3);
 assert.deepEqual(started,files.map(file=>file.path));
 assert.deepEqual(result.matches.map(match=>match.transFilePath),[files.at(-1).path]);
});

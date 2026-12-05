const {test}=require('node:test'), assert=require('node:assert/strict');
const {load,TFile}=require('./runtime.cjs');
const outline=load('library/LibraryOutlineIndex');
const scoring=load('library/LibraryBodySearchScoring');
function state(){return {pdfToOutlineFileIndex:null,pdfToOutlineIndexBuilt:false,pdfToOutlineListenersRegistered:false,outlineParseCache:new Map()};}
function fixture(files, resolved={}){
 const store=new Map(), callbacks={};
 for(const [path,content] of Object.entries(files)) store.set(path,{file:new TFile(path),content});
 function metadata(file){
  const entry=store.get(file.path); if(!entry)return null;
  const content=entry.content, headings=[]; let offset=0;
  for(const line of content.split('\n')){const m=/^(#+)\s+(.+)$/.exec(line);if(m)headings.push({level:m[1].length,heading:m[2],position:{start:{offset},end:{offset:offset+line.length}}});offset+=line.length+1;}
  return {headings,links:[...content.matchAll(/\[\[([^\]]+\.pdf#[^\]]+)\]\]/g)].map(m=>({link:m[1]}))};
 }
 const app={vault:{getAbstractFileByPath:p=>store.get(p)?.file??null,cachedRead:async f=>store.get(f.path).content,
  getMarkdownFiles:()=>[...store.values()].map(e=>e.file).filter(f=>f.path.endsWith('.md')),
  on:(event,cb)=>{callbacks[event]=cb;return {};}}
  ,metadataCache:{getFileCache:metadata,getFirstLinkpathDest:(link,source)=>{const p=resolved[source+'|'+link];return p?{path:p}:null;}}};
 return {app,store,callbacks,plugin:{registerEvent(){},isMobile:true}};
}
test('matching chapter and next boundary belong to the resolved PDF, not a different book or same basename',async()=>{
 const f=fixture({'Notes/outline.md':'# A start [[Book.pdf#page=1]]\n# B start [[Other.pdf#page=10]]\n# B next [[Other.pdf#page=20]]\n# A next [[Book.pdf#page=30]]'},
  {'Notes/outline.md|Book.pdf':'A/Book.pdf','Notes/outline.md|Other.pdf':'B/Other.pdf'});
 const a=await outline.resolveOutlineFromPaths(f.app,state(),['Notes/outline.md'],'A/Book.pdf',15);
 assert.equal(a.heading,'A start [[Book.pdf#page=1]]');assert.equal(a.chapterTo,30);
 assert.equal(await outline.resolveOutlineFromPaths(f.app,state(),['Notes/outline.md'],'B/Book.pdf',15),null);
});
test('unknown last chapter end includes the requested anchor but is not claimed as a known end',async()=>{
 const f=fixture({'book.md':'# First [[Book.pdf#page=1]]\n# Last [[Book.pdf#page=50]]'});
 const result=await outline.resolveOutlineFromPaths(f.app,state(),['book.md'],'Book.pdf',51);
 assert.equal(result.heading,'Last [[Book.pdf#page=50]]');assert.equal(result.chapterTo,51);assert.equal(result.chapterEndKnown,false);
});
test('body outline resolution carries the correct immediate parent in both modes, including repeated titles',async()=>{
 const f=fixture({'book.md':'# Book\n## Part A\n### Chapter one\n[[Book.pdf#page=1]]\n#### Repeated topic\n[[Book.pdf#page=2]]\n### Chapter two\n[[Book.pdf#page=11]]\n#### Repeated topic\n[[Book.pdf#page=12]]\n### Chapter three\n[[Book.pdf#page=21]]\n#### Repeated topic\n[[Book.pdf#page=22]]\n### Chapter four\n[[Book.pdf#page=31]]'});
 const s=state();
 const ordinary=await outline.resolveOutlineFromPaths(f.app,s,['book.md'],'Book.pdf',22);
 assert.equal(ordinary.heading,'Chapter three');
 assert.equal(ordinary.displayParentHeading,'Part A');
 const api={searchLibrary:async()=>[{filePath:'book.md'}]};
 const concentrated=await outline.resolveConcentrationChapterForPdfPage(f.app,f.plugin,s,api,'Book.pdf',22);
 assert.equal(concentrated.heading,'Repeated topic');
 assert.equal(concentrated.displayParentHeading,'Chapter three');
});
test('preamble of new part never refers back to the chapter of the old part',()=>{
 const h=[{level:2,heading:'Part one',page:1},{level:3,heading:'Chapter one',page:5},{level:2,heading:'Part two',page:50},{level:3,heading:'Chapter two',page:60}];
 const r=scoring.resolveConcentrationChapter(h,55,3);
 assert.equal(r.chapterTitle,'Part two');assert.equal(r.resolvedTopic,'Part two');assert.equal(r.from,50);assert.equal(r.to,60);assert.equal(r.evidenceTo,59);
 const last=scoring.resolveConcentrationChapter(h,70,3);
 assert.equal(last.chapterTitle,'Chapter two');assert.equal(last.to,70);assert.equal(last.evidenceTo,undefined);
});
test('temporary provider failure and null results are retried rather than cached',async()=>{
 const f=fixture({'book.md':'# First [[Book.pdf#page=1]]\n# Next [[Book.pdf#page=20]]'});let calls=0;
 const api={searchLibrary:async()=>{calls++;if(calls===1)throw Error('temporarily unavailable');return [{filePath:'book.md'}];}};
 const s=state();assert.equal(await outline.resolveOutlinePathForPdf(f.app,api,s,'Book.pdf'),null);
 assert.equal(await outline.resolveOutlinePathForPdf(f.app,api,s,'Book.pdf'),'book.md');assert.equal(calls,2);
});
test('changed outline invalidates cached chapter and old in-flight candidate cannot overwrite the new result',async()=>{
 global.window=global.window??globalThis;
 const f=fixture({'old.md':'# Old [[Book.pdf#page=1]]\n# Next [[Book.pdf#page=20]]','new.md':'# New [[Book.pdf#page=1]]\n# Next [[Book.pdf#page=20]]'}),s=state();
 await outline.ensurePdfToOutlineIndexBuilt(f.app,f.plugin,s);
 let resolveOld,calls=0;
 const api={searchLibrary:async()=>{calls++;if(calls===1)return new Promise(r=>resolveOld=r);return [{filePath:'new.md'}];}};
 const old=outline.resolveOutlinePathForPdf(f.app,api,s,'Book.pdf');
 f.callbacks.modify(f.store.get('old.md').file);
 const fresh=await outline.resolveOutlinePathForPdf(f.app,api,s,'Book.pdf');
 resolveOld([{filePath:'old.md'}]);
 assert.equal(await old,'new.md');assert.equal(fresh,'new.md');
 assert.equal(await outline.resolveOutlinePathForPdf(f.app,api,s,'Book.pdf'),'new.md');assert.equal(calls,2);
});
test('per-page outline cache is invalidated after editing its source',async()=>{
 global.window=global.window??globalThis;
 const f=fixture({'book.md':'# Old [[Book.pdf#page=1]]\n# Next [[Book.pdf#page=20]]'}),s=state();
 await outline.ensurePdfToOutlineIndexBuilt(f.app,f.plugin,s);
 const api={searchLibrary:async()=>[{filePath:'book.md'}]};
 let found=await outline.findOutlineViaLibrarySearch(f.app,api,s,'Book.pdf',2);assert.match(found.heading,/Old/);
 f.store.get('book.md').content='# New [[Book.pdf#page=1]]\n# Next [[Book.pdf#page=20]]';f.store.get('book.md').file.stat.mtime++;
 f.callbacks.modify(f.store.get('book.md').file);
 found=await outline.findOutlineViaLibrarySearch(f.app,api,s,'Book.pdf',2);assert.match(found.heading,/New/);
});
test('outline memo key normalizes [[…]], quotes, alias and #page so one book searches once [TROUBLESHOOT-2026-12-01]',async()=>{
 const f=fixture({'book.md':'# First [[Book.pdf#page=1]]\n# Next [[Book.pdf#page=20]]'});
 let calls=0;
 const api={searchLibrary:async(q)=>{calls++;return [{filePath:'book.md'}];}};
 const s=state();
 // «Голый» путь из body-поиска и «заголовочное» написание с alias/#page — одна книга.
 assert.equal(await outline.resolveOutlinePathForPdf(f.app,api,s,'Book.pdf'),'book.md');
 assert.equal(await outline.resolveOutlinePathForPdf(f.app,api,s,'[[Book.pdf#page=117|p.99]]'),'book.md');
 assert.equal(await outline.resolveOutlinePathForPdf(f.app,api,s,'"Book.pdf"'),'book.md');
 assert.equal(calls,1,'разные написания одного PDF не должны повторять searchLibrary');
 // Page-level мемо тоже схлопывает написания: второй вызов с alias-написанием не лезет в поиск.
 const pageA=await outline.findOutlineViaLibrarySearch(f.app,api,s,'Book.pdf',2);
 const pageB=await outline.findOutlineViaLibrarySearch(f.app,api,s,'[[Book.pdf#page=117|p.99]]',2);
 assert.match(pageA.heading,/First/);assert.equal(pageB.heading,pageA.heading);
 assert.equal(calls,1);
});

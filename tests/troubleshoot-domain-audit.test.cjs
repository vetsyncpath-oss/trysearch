const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,TFile,u,DebugLogger}=require('./runtime.cjs');

function fixture(files,metadata){
 const C=methodClass('library/LibraryDomainIndex.ts','LibraryDomainIndex',
  ['invalidateDomainChaptersCache','isDomainCacheRelevant','getDomainChapters','ensureDomainBuildPromise','buildDomainChaptersCache'],
  {...u,librarySourceFiles:host=>host.files,getEffectiveDomainTags:(key,registry)=>registry.get(key).tags});
 const p=new C();p.domainFilesReverse=new Set();p.domainCacheRebuildCount=0;p.domainCacheGeneration=0;
 p.host={files,plugin:{settings:{}},aliasState:{domainRegistry:new Map([
  ['liver',{tags:['liver'],chapterPatterns:['liver']}],['heart',{tags:['heart'],chapterPatterns:['heart']}],
 ])},domainChaptersCache:new Map(),domainChaptersCacheBuilt:false,_domainBuildPromise:null,
 readTagsByPath:path=>metadata[path]?.tags??[],
 app:{vault:{getAbstractFileByPath:path=>p.host.files.find(f=>f.path===path)},metadataCache:{getFileCache:f=>({headings:metadata[f.path]?.headings??[]})}}};
 return p;
}

test('concurrent readers wait for the same completed domain snapshot',async()=>{
 const files=Array.from({length:101},(_,i)=>new TFile(`Library/book-${i}.md`));
 const meta=Object.fromEntries(files.map(f=>[f.path,{tags:['heart']}])),p=fixture(files,meta);
 const first=p.getDomainChapters('heart').then(v=>v.length);
 const second=p.getDomainChapters('heart').then(v=>v.length);
 assert.deepEqual(await Promise.all([first,second]),[101,101]);
 assert.equal(p.domainCacheRebuildCount,1);assert.equal(p.host.domainChaptersCacheBuilt,true);
});

test('invalidated domain build cannot publish stale paths over the newer snapshot',async()=>{
 const old=Array.from({length:101},(_,i)=>new TFile(`Library/old-${i}.md`)),fresh=new TFile('Library/new.md');
 const meta=Object.fromEntries([...old,fresh].map(f=>[f.path,{tags:['heart']}])),p=fixture(old,meta);
 const first=p.getDomainChapters('heart');p.invalidateDomainChaptersCache();p.host.files=[fresh];
 const second=p.getDomainChapters('heart');
 assert.deepEqual(await first,['Library/new.md']);assert.deepEqual(await second,['Library/new.md']);
 assert.deepEqual(p.host.domainChaptersCache.get('heart'),['Library/new.md']);
});

test('domain membership includes matches from tags and all headings',async()=>{
 const a=new TFile('Library/a.md'),b=new TFile('Library/b.md');
 const p=fixture([a,b],{
  [a.path]:{headings:[{heading:'liver',level:1},{heading:'heart',level:1}]},
  [b.path]:{tags:['liver'],headings:[{heading:'heart',level:1}]},
 });
 assert.deepEqual(await p.getDomainChapters('liver'),[a.path,b.path]);
 assert.deepEqual(await p.getDomainChapters('heart'),[a.path,b.path]);
});

test('a file newly matching a domain is relevant for cache invalidation',async()=>{
 const a=new TFile('Library/a.md'),meta={[a.path]:{headings:[]}},p=fixture([a],meta);
 await p.getDomainChapters('heart');assert.equal(p.isDomainCacheRelevant(a.path),false);
 meta[a.path].headings=[{heading:'heart',level:1}];
 assert.equal(p.isDomainCacheRelevant(a.path),true);
});

test('vault creation, rename and a later metadata match invalidate the domain snapshot',()=>{
 const C=methodClass('main.ts','NoteAIAssistantPlugin',['registerVaultListeners'],{
  TFile,setTimeout:()=>1,clearTimeout:()=>{}});
 const p=new C(),handlers=new Map(),metadataHandlers=new Map();let invalidations=0;
 const on=(map,event,cb)=>{const all=map.get(event)??[];all.push(cb);map.set(event,all);return {};};
 p.app={vault:{on:(e,cb)=>on(handlers,e,cb)},metadataCache:{on:(e,cb)=>on(metadataHandlers,e,cb)}};
 p.registerEvent=()=>{};p.libraryRetriever={invalidateDomainChaptersCache:()=>invalidations++,invalidateKindContentCache:()=>{},isDomainCacheRelevant:path=>path==='Library/domain.md'};
 p.registerVaultListeners();
 handlers.get('create').at(-1)(new TFile('Library/new.md'));
 handlers.get('rename').at(-1)(new TFile('Library/renamed.md'),'Library/old.md');
 metadataHandlers.get('changed')[0](new TFile('Library/domain.md'));
 assert.equal(invalidations,3);
});

test('domain priority preserves global chapter explosion candidates',async()=>{
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',['runExtendedPassCore'],{
  DebugLogger,isMainConcept:c=>c.isMain,isLowConfidenceMainAnchor:()=>false,finalizeShelfScores:()=>{},
  resolveThematicBoostConfig:()=>({enabled:false})});
 const p=new C(),calls=[];
 p.host={intake:{queryDomains:()=>['heart']},domainIndex:{getDomainChapters:async()=>['Library/heart.md']},plugin:{settings:{}}};
 p.executeChapterExplosion=async(...args)=>{calls.push(args);return [
  {filePath:'Library/heart.md',heading:'Heart',score:10},
  {filePath:'Library/other.md',heading:'Other source',score:8},
 ];};
 const result=await p.runExtendedPassCore([{source:'finding',isMain:true,parents:['heart'],class:'finding'}],{},
  {hits:[]},[],'test',null,{se:{parentsAsConcepts:false,domainPriorityMode:true}});
 assert.equal(calls.length,1);assert.equal(calls[0][5].restrictToFiles,undefined);
 assert.deepEqual([...calls[0][5].priorityFiles],['Library/heart.md']);
 assert.deepEqual(result.map(c=>c.filePath),['Library/heart.md','Library/other.md']);
 assert.equal(result[0].domainPriority,true);assert.equal(result[1].domainPriority,undefined);
});

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,score,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');
const mapPage=load('library/ChapterMapExtraction').extractChapterMapPage;

const extractBindings={extractChapterMapPage:mapPage,DebugLogger,TFile,...u,...score};

test('eager and cursor page extraction share topics and structural keywords',async()=>{
 const raw='Солидная карцинома\nДиагностика\nгрузинский';
 const Index=methodClass('library/LibraryChapterMapIndex.ts','LibraryChapterMapIndex',['extractPageKeywords'],{extractChapterMapPage:mapPage});
 const index=new Index();index.host={aliasState:{aliasCache:new Map()}};
 const expected=index.extractPageKeywords(raw);
 assert.deepEqual(mapPage(raw),expected);
 assert.deepEqual(expected.topics,['Солидная карцинома','Диагностика']);
 assert.ok(expected.keywords.includes('Диагностика'));
 assert.ok(!expected.keywords.includes('УЗИ'),'short keyword must not substring-match грузинский');
});

test('v11 eager projection and cursor map preserve page and topic order',async()=>{
 const Cache=methodClass('library/BodySearchCache.ts','BodySearchCache',['buildFileIndex'],extractBindings);
 const cache=new Cache(), file=new TFile('book.translations.md');
 const page1='Солидная карцинома\nДиагностика';
 const page2='Лечение';
 Object.assign(cache,{
  app:{vault:{getAbstractFileByPath:()=>file}},plugin:{libraryRetriever:{getAliasState:()=>({aliasCache:new Map()})}},
  ensureDictionarySet:async()=>{},dictionarySet:new Set(),stemDictSet:new Set(),extractPdfPath:()=> 'books/Book.pdf',
  parsePagesSorted:()=>new Map([[1,{ru:page1,en:''}],[2,{ru:page2,en:''}]])
 });
 const entry=await cache.buildFileIndex(file.path,'fixture');
 assert.deepEqual(entry.topicPages.get('1'),['Солидная карцинома','Диагностика']);
 assert.deepEqual(entry.topicKeywords.get('1'),mapPage(page1).keywords);
 const Index=methodClass('library/LibraryChapterMapIndex.ts','LibraryChapterMapIndex',['fillChapterMapFromEagerCache'],{DebugLogger});
 const index=new Index();
 const cursor={outlinePath:'outline.md',pdfPath:'books/Book.pdf',pdfLinktext:'Book.pdf',availablePages:[2,1]};
 index.host={chapterCacheGeneration:4,plugin:{bodySearchCache:{
  findTransPathByExactPdfPath:async path=>{assert.equal(path,'books/Book.pdf');return 'book.translations.md'},
  getChapterMapEntry:async path=>{assert.equal(path,'book.translations.md');return entry}
 }}};
 assert.equal(await index.fillChapterMapFromEagerCache(cursor,4),true);
 assert.deepEqual(cursor.chapterMap.map(x=>x.page),[2,1]);
 assert.deepEqual(cursor.chapterMap.find(x=>x.page===1),{page:1,topics:entry.topicPages.get('1'),keywords:entry.topicKeywords.get('1')});
});

test('chapter map ignores an eager result from a stale chapter generation',async()=>{
 const Index=methodClass('library/LibraryChapterMapIndex.ts','LibraryChapterMapIndex',['fillChapterMapFromEagerCache'],{DebugLogger});
 const index=new Index();
 const cursor={outlinePath:'outline.md',pdfPath:'Book.pdf',pdfLinktext:'Book.pdf',availablePages:[1]};
 let generation=7;
 index.host={get chapterCacheGeneration(){return generation},plugin:{bodySearchCache:{
  findTransPathByExactPdfPath:async()=> 'book.translations.md',
  getChapterMapEntry:async()=>{generation++;return{topicPages:new Map([['1',['Солидная карцинома']]]),topicKeywords:new Map()}}
 }}};
 assert.equal(await index.fillChapterMapFromEagerCache(cursor,7),false);
 assert.equal(cursor.chapterMap,undefined);
});

test('qualified PDF path never falls back to a colliding bare filename',async()=>{
 const Index=methodClass('library/LibraryChapterMapIndex.ts','LibraryChapterMapIndex',['fillChapterMapFromEagerCache'],{DebugLogger});
 const index=new Index(), cursor={outlinePath:'outline.md',pdfPath:'A/book.pdf',pdfLinktext:'book.pdf',availablePages:[1]};
 let basenameLookups=0;
 index.host={chapterCacheGeneration:1,plugin:{bodySearchCache:{
  findTransPathByExactPdfPath:async()=>null,
  getTransPathForPdf:async()=>null,
  findTransPathByPdfName:async()=>{basenameLookups++;return 'B/book.translations.md'},
  getChapterMapEntry:async()=>({topicPages:new Map(),topicKeywords:new Map()})
 }}};
 assert.equal(await index.fillChapterMapFromEagerCache(cursor,1),false);
 assert.equal(basenameLookups,0);
 assert.equal(cursor.chapterMap,undefined);
});

test('legacy generic get stays cheap; chapter-map lookup upgrades one legacy entry',async()=>{
 const Cache=methodClass('library/BodySearchCache.ts','BodySearchCache',['get','getChapterMapEntry'],{DebugLogger,TFile});
 const cache=new Cache(), file=new TFile('book.translations.md');let rebuilt=0;
 const legacy={transPath:file.path,pdfPath:'Book.pdf',mtime:file.stat.mtime,lastUsed:0,termPages:new Map(),topicPages:new Map([['1',['Солидная карцинома']]])};
 Object.assign(cache,{cache:{files:new Map([[file.path,legacy]])},app:{vault:{getAbstractFileByPath:()=>file}}});
 cache.rebuildFile=async()=>{rebuilt++;return {...legacy,topicKeywords:new Map()}};
 assert.equal(await cache.get(file.path),legacy);
 assert.equal(rebuilt,0,'body search should not rebuild an entire corpus for a legacy projection');
 const upgraded=await cache.getChapterMapEntry(file.path);
 assert.equal(rebuilt,1);assert.ok(upgraded.topicKeywords instanceof Map);
});

test('legacy rendered fallback fills missing pages from a partial chapter-text cache',async()=>{
 const Index=methodClass('library/LibraryChapterMapIndex.ts','LibraryChapterMapIndex',
  ['extractPageKeywords','fillChapterMapFromEagerCache','buildChapterMapInBackground'],
  {DebugLogger,TFile,extractChapterMapPage:mapPage,yieldToEventLoop:async()=>{}});
 const index=new Index(),pdf=new TFile('Book.pdf'),trans=new TFile('Book.translations.md');
 const cursor={outlinePath:'Book.translations.md',pdfPath:'Book.pdf',pdfLinktext:'Book.pdf',heading:'Tumors',availablePages:[1,2]};
 const key='Book.pdf#1,2#Tumors',partial=new Map([[1,'Солидная карцинома']]);
 let requested=[];
 index.host={chapterCacheGeneration:3,aliasState:{aliasCache:new Map()},plugin:{bodySearchCache:{get:async()=>({topicPages:new Map([['1',['Солидная карцинома']]])})}},
  chapterMapReadyCallbacks:new Set(),ensurePdfHelper:()=>true,resolvePdfFileCached:()=>pdf,
  pdfHelper:{findTranslationFile:async()=>trans,getTranslationForPages:async(_f,pages)=>{requested=pages;return new Map([[2,'Диагностика\nЛечение']])}},
  headingForExtraction:x=>x,_cachedChapterText:new Map([[key,partial]]),MAX_CHAPTER_SPAN:30,
  inChapter:{chapterCacheKey:()=>key,populateChapterCache:()=>{}}
 };
 await index.buildChapterMapInBackground(cursor);
 assert.deepEqual(requested,[2]);
 assert.deepEqual(cursor.chapterMap.map(x=>x.page),[1,2]);
 assert.ok(cursor.chapterMap.find(x=>x.page===1).topics.includes('Солидная карцинома'));
 assert.ok(cursor.chapterMap.find(x=>x.page===2).keywords.includes('Диагностика'));
});

test('legacy rendered fallback cannot commit after chapter source generation changes',async()=>{
 const Index=methodClass('library/LibraryChapterMapIndex.ts','LibraryChapterMapIndex',
  ['extractPageKeywords','fillChapterMapFromEagerCache','buildChapterMapInBackground'],
  {DebugLogger,TFile,extractChapterMapPage:mapPage,yieldToEventLoop:async()=>{}});
 const index=new Index(),pdf=new TFile('Book.pdf'),trans=new TFile('Book.translations.md');
 const cursor={outlinePath:'Book.translations.md',pdfPath:'Book.pdf',pdfLinktext:'Book.pdf',heading:'Tumors',availablePages:[1]};
 let generation=5;
 index.host={get chapterCacheGeneration(){return generation},aliasState:{aliasCache:new Map()},plugin:{bodySearchCache:{get:async()=>({})}},
  chapterMapReadyCallbacks:new Set(),ensurePdfHelper:()=>true,resolvePdfFileCached:()=>pdf,
  pdfHelper:{findTranslationFile:async()=>trans,getTranslationForPages:async()=>{generation++;return new Map([[1,'Диагностика']])}},
  headingForExtraction:x=>x,_cachedChapterText:new Map(),MAX_CHAPTER_SPAN:30,
  inChapter:{chapterCacheKey:()=> 'key',populateChapterCache:()=>{}}
 };
 await index.buildChapterMapInBackground(cursor);
 assert.equal(cursor.chapterMap,undefined);
});

test('PDF path resolution uses exact unique filenames and refuses ambiguous basenames',async()=>{
 const Cache=methodClass('library/BodySearchCache.ts','BodySearchCache',['findTransPathByExactPdfPath','findTransPathByPdfName'],{DebugLogger,...u});
 const cache=new Cache();
 cache.cache={files:new Map([
  ['a.translations.md',{pdfPath:'library/book.pdf'}],
  ['b.translations.md',{pdfPath:'archive/book.pdf'}],
  ['oldbook.translations.md',{pdfPath:'library/oldbook.pdf'}],
 ])};
 assert.equal(await cache.findTransPathByExactPdfPath('library/book.pdf'),'a.translations.md');
 assert.equal(await cache.findTransPathByPdfName('library/book.pdf'),'a.translations.md');
 assert.equal(await cache.findTransPathByPdfName('book.pdf'),null,'same basename is ambiguous');
 assert.equal(await cache.findTransPathByPdfName('oldbook.pdf'),'oldbook.translations.md');
});

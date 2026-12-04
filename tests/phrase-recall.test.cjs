const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,u,score,DebugLogger,TFile}=require('./runtime.cjs');
const concept=(source,terms,cls='nosology',isMain=true)=>({source,terms,class:cls,isMain,weight:1,synonyms:[]});
const concepts=[concept('мочевой пузырь',['мочевой пузырь','urinary bladder'],'anatomy',false),concept('разрыв',['разрыв','rupture','tear'])];
const sentence='При разрыве мочевого пузыря необходима диагностика.';
function postings(text,page=7){const m=new Map();for(const token of u.tokenize(text,3)){m.set(token,[page]);m.set(u.searchTermKey(token),[page]);}return m;}
function indexedCache(files){const C=methodClass('library/BodySearchCache.ts','BodySearchCache',['filesWithTerm'],{...u});const p=new C();p.cache={files:new Map(files.map(([name,termPages])=>[name,{termPages}]))};return p;}
test('file pre-AND retains an inflected phrase stored as word postings, without phrase keys',()=>{
 const terms=postings(sentence),p=indexedCache([['book',terms]]);
 assert.equal(terms.has('мочевой пузырь'),false);
 assert.deepEqual(p.filesWithTerm('мочевой пузырь'),['book']);
 assert.deepEqual(p.filesWithTerm('разрыв'),['book']);
 const required=concepts.map(c=>new Set(c.terms.flatMap(t=>p.filesWithTerm(t))));
 assert.deepEqual([...required[0]].filter(f=>required[1].has(f)),['book']);
});
test('phrase candidates require all words on one page; aliases and English plurals work',()=>{
 const p=indexedCache([['split',new Map([['urinary',[1]],['bladder',[2]]])],['good',postings('urinary bladders')],['noise',postings('urinary tract')]]);
 assert.deepEqual(p.filesWithTerm('urinary bladder'),['good']);
});
function linear(source,pages,cache){
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],{
  ...u,...score,...load('library/ChapterSearch'),DebugLogger,pickLinearSource:()=>source,LINEAR_L1_MAX_FILES_DEFAULT:48,
 });
 const p=new C();Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:1,MAX_QUERY_CACHE:32,
  fileTermsCache:new Map([['book',new Set([...pages.values()].flatMap(p=>u.tokenize(p.ru+' '+p.en,3)))]]),
  getBodySearchCache:()=>cache,buildFileTermsForCandidates:async()=>{},parseFile:async()=>({pdfPath:'book.pdf',pages})});
 return p;
}
for(const mode of ['L0','L1'])test(`${mode}: real linear retrieval finds the inflected compound query`,async()=>{
 const pages=new Map([[7,{ru:sentence,en:''}]]),cache=indexedCache([['book',postings(sentence)]]);
 cache.getStats=()=>({filesCount:1});
 const matches=await linear(mode,pages,cache).findRareTerms(concepts,{minConcepts:2,hardConceptIdx:[0,1]});
 assert.equal(matches.length,1);assert.equal(matches[0].page,7);
});
test('numeric clinical tables remain searchable while index-like lists are excluded',async()=>{
 const table=Array.from({length:22},(_,i)=>`| ${i+1} | ${sentence} |`).join('\n');
 const index=Array.from({length:22},(_,i)=>`${sentence} ${i+1}`).join('\n');
 assert.equal(score.isLikelyIndexPage(table),false);
 assert.equal(score.isLikelyIndexPage(index),true);
 const pages=new Map([[7,{ru:table,en:''}],[8,{ru:index,en:''}]]);
 const matches=await linear('L1',pages,null).findRareTerms(concepts,{minConcepts:2,hardConceptIdx:[0,1]});
 assert.deepEqual(matches.map(match=>match.page),[7]);
});
test('file-level phrase co-occurrence is only a candidate, not source proof',async()=>{
 const pages=new Map([[7,{ru:'Разрыв сосудов. Мочевой канал. Пузырь наполнен.',en:''}]]);
 // The production planner marks anatomy and nosology as hard. The legacy
 // minConcepts-only contract requires mains only, so pass the real plan gate.
 const result=await linear('L1',pages,null).findRareTerms(concepts,{minConcepts:2,hardConceptIdx:[0,1]});
 assert.equal(result.length,0);
});
function fallback(contents){
 const {finalizeShelfScores}=load('library/LibraryShelfFinalizer');
 const C=methodClass('library/LibraryObsidianFallback.ts','LibraryObsidianFallback',['obsidianScanMarkdownFiles','obsidianBuildResult'],{
  ...u,...load('library/LibrarySearchScope'),DebugLogger,TFile,finalizeShelfScores,newCursorId:()=> 'test-cursor',LIBRARY_CURSOR_VERSION:3,
 });
 const p=new C(),files=Object.keys(contents).map(name=>new TFile(name));
 p.host={app:{vault:{getMarkdownFiles:()=>files,cachedRead:async f=>contents[f.path]}},kindCache:new Map(),readTagsByPath:()=>['данные_книги']};
 return p;
}
test('terminal fallback keeps a distant inflected match and rejects concepts in unrelated paragraphs',async()=>{
 const text='# Урология\n\n'+'Введение и общие положения. '.repeat(100)+'\n\n'+sentence;
 const p=fallback({'good.md':text,'noise.md':'# Разные темы\n\nРазрыв сосудов.\n\n'+'Прочие сведения. '.repeat(100)+'\n\nМочевой пузырь.'});
 const candidates=await p.obsidianScanMarkdownFiles(concepts);
 assert.equal(candidates.length,1);assert.equal(candidates[0].file.path,'good.md');
 assert.match(candidates[0].excerpt,/разрыве мочевого пузыря/);
 const b=p.obsidianBuildResult(candidates,concepts,{note:null,hits:[],source:'none'},Date.now());
 load('library/RetrievalQuality').validateSearchBundle(b,concepts,{});
 assert.equal(b.hits.length,1);assert.equal(b.cursor.shelf.length,1);
});
test('fallback preserves separate source attribution instead of concatenating files under top1',async()=>{
 const p=fallback({'a.md':'# Урология\n\n'+sentence,'b.md':'# Хирургия\n\nRupture of the urinary bladder.'});
 const candidates=await p.obsidianScanMarkdownFiles(concepts);
 const b=p.obsidianBuildResult(candidates,concepts,{note:null,hits:[],source:'none'},Date.now());
 assert.equal(b.hits.length,2);assert.notEqual(b.hits[0].filePath,b.hits[1].filePath);
 assert.ok(!b.hits[0].text.includes('Rupture of the urinary bladder'));
});
test('fallback respects maxHits without losing confirmed shelf alternatives',async()=>{
 const p=fallback({'a.md':sentence,'b.md':sentence});
 const candidates=await p.obsidianScanMarkdownFiles(concepts);
 const b=p.obsidianBuildResult(candidates,concepts,{note:null,hits:[],source:'none'},Date.now(),1);
 assert.equal(b.hits.length,1);assert.equal(b.cursor.shelf.length,2);assert.equal(b.alternatives.length,1);
});
test('terminal fallback preserves identical titles under distinct parent sections',async()=>{
 const p=fallback({'book.md':`# Хирургия\n## Разрыв мочевого пузыря\n\n${sentence}\n\n# Диагностика\n## Разрыв мочевого пузыря\n\n${sentence}`});
 const candidates=await p.obsidianScanMarkdownFiles(concepts);
 const b=p.obsidianBuildResult(candidates,concepts,{note:null,hits:[],source:'none'},Date.now());
 load('library/RetrievalQuality').validateSearchBundle(b,concepts,{});
 assert.equal(b.cursor.shelf.length,2);
 assert.notEqual(b.cursor.shelf[0].headingRaw,b.cursor.shelf[1].headingRaw);
});

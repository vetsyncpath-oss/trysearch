const {test}=require('node:test');
const assert=require('node:assert/strict');
const {u,load,methodClass,DebugLogger,TFile}=require('./runtime.cjs');

const concepts=[
 {source:'диабет',terms:['диабет'],class:'nosology',isMain:true},
 {source:'протеинурия',terms:['протеинурия'],class:'nosology',isMain:true},
];
function fixture(content){
 const {finalizeShelfScores}=load('library/LibraryShelfFinalizer');
 const C=methodClass('library/LibraryObsidianFallback.ts','LibraryObsidianFallback',
  ['obsidianScanMarkdownFiles','obsidianBuildResult'],{...u,...load('library/LibrarySearchScope'),DebugLogger,TFile,finalizeShelfScores,newCursorId:()=> 'test',LIBRARY_CURSOR_VERSION:3});
 const instance=new C(),file=new TFile('Library/note.md');
 instance.host={app:{vault:{getMarkdownFiles:()=>[file],cachedRead:async()=>content}},kindCache:new Map(),readTagsByPath:()=>['данные_книги']};
 return instance;
}

test('a heading never supplies a different sibling section',async()=>{
 const instance=fixture('# Диабет\n\nОбщая информация.\n\n# Нефрит\n\nПротеинурия наблюдается при нефрите.');
 assert.deepEqual(await instance.obsidianScanMarkdownFiles(concepts),[]);
});

test('nested sections use only real ancestors and preserve their own identity in the final bundle',async()=>{
 const instance=fixture('# Диабет\n\nВведение.\n\n## Диагностика\n\nПротеинурия обнаружена в анализе мочи.\n\n## Терапия\n\nПрепарат не относится к диагностике.');
 const candidates=await instance.obsidianScanMarkdownFiles(concepts);
 assert.equal(candidates.length,1);
 assert.equal(candidates[0].heading,'Диагностика');
 assert.deepEqual(candidates[0].headingChain,['Диабет']);
 assert.match(candidates[0].excerpt,/Протеинурия/);
 assert.doesNotMatch(candidates[0].excerpt,/Препарат/);
 const bundle=instance.obsidianBuildResult(candidates,concepts,{note:null,hits:[],source:'none'},Date.now());
 assert.equal(bundle.hits[0].heading,'Диагностика');
 assert.deepEqual(bundle.hits[0].headingChain,['Диабет']);
 assert.equal(bundle.hits[0].markdownSectionVerified,true);
 assert.deepEqual(bundle.cursor.shelf[0].headingChain,['Диабет']);
 assert.equal(bundle.cursor.shelf[0].markdownSectionVerified,true);
 load('library/RetrievalQuality').validateSearchBundle(bundle,concepts,{});
 assert.equal(bundle.hits.length,1);
});

test('a verified local section retains a relevant grandparent through the final quality gate',async()=>{
 const instance=fixture('# Диабет\n\n## Признаки\n\n### Диагностика\n\nПротеинурия обнаружена в анализе мочи.');
 const candidates=await instance.obsidianScanMarkdownFiles(concepts);
 assert.equal(candidates.length,1);
 assert.deepEqual(candidates[0].headingChain,['Диабет','Признаки']);
 const bundle=instance.obsidianBuildResult(candidates,concepts,{note:null,hits:[],source:'none'},Date.now());
 load('library/RetrievalQuality').validateSearchBundle(bundle,concepts,{});
 assert.equal(bundle.hits.length,1);
});

test('new parent closes the old hierarchy and preamble, frontmatter and fenced headings stay separate',async()=>{
 const content='---\ntags: [диабет]\n---\nВводный текст.\n\n# Диабет\n\nОбщая информация.\n\n# Нефрит\n\n```markdown\n## Диабет\n```\nПротеинурия при нефрите.';
 assert.deepEqual(await fixture(content).obsidianScanMarkdownFiles(concepts),[]);
});

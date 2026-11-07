const { test } = require('node:test');
const assert = require('node:assert/strict');
const { u, load, methodClass, DebugLogger } = require('./runtime.cjs');

test('both body shelf modes carry the resolved outline parent without changing the search heading', async () => {
  const C = methodClass('library/LibraryBodyContour.ts', 'LibraryBodyContour', ['bodyBuildShelf'], {
    ...u, ...load('library/LibraryBodySearchScoring'), ...load('library/LibraryShelfFinalizer'), DebugLogger,
  });
  const match = { pdfPath: 'book.pdf', transFilePath: 'book.translations.md', page: 12, score: 50, snippet: 'Useful source text.' };
  for (const concentrationMode of [false, true]) {
    const outline = { outlinePath: 'book.md', bookName: 'Book', heading: 'Treatment', headingRaw: 'Treatment [[Book.pdf#page=12]]',
      chapterFrom: 10, chapterTo: 20, headingPage: 12, chapterTitle: 'Chapter 2', displayParentHeading: 'Chapter 2' };
    const body = new C();
    body.host = {
      plugin: {}, kindCache: new Map(), DEFAULT_MAX_HITS: 10,
      chapterMap: { resolveOutlineChapterForPdfPage: async () => outline,
        resolveConcentrationChapterForPdfPage: async () => outline, bodyMatchHeading: (_page, result) => result.heading },
      makeCiteWithAlias: (pdf, page) => `${pdf}#page=${page}`, computeMatchedTerms: () => [], noteName: () => 'Book',
    };
    body.resolvePseudoChapterFiles = async () => new Map();
    const result = await body.bodyBuildShelf([match], [], [], { concentrationMode });
    assert.equal(result.shelf[0].displayParentHeading, 'Chapter 2');
    assert.equal(result.shelf[0].heading, 'Treatment');
    assert.equal(result.shelf[0].headingRaw, 'Treatment [[Book.pdf#page=12]]');
  }
});

test('forced-book body matches retain their scope when reverse lookup fails or reaches its cap', async () => {
  const C = methodClass('library/LibraryBodyContour.ts', 'LibraryBodyContour', ['bodyBuildShelf'], {
    ...u, ...load('library/LibraryBodySearchScoring'), ...load('library/LibraryShelfFinalizer'), DebugLogger,
  });
  const body = new C();
  body.host = { plugin: {}, kindCache: new Map(), DEFAULT_MAX_HITS: 20,
    chapterMap: { resolveOutlineChapterForPdfPage: async () => { throw Error('lookup unavailable'); },
      bodyMatchHeading: (page, result) => result?.heading ?? `Body match ${page}` },
    makeCiteWithAlias: (pdf, page) => `${pdf}#page=${page}`, computeMatchedTerms: () => [], noteName: () => 'Selected',
  };
  const matches = Array.from({length: 51}, (_, i) => ({pdfPath:'book.pdf',transFilePath:'book.translations.md',
    page:i+1,score:100-i,snippet:'Useful source text.'}));
  const result = await body.bodyBuildShelf(matches, [], [], { forceBook:'selected.md', maxHits:20 });
  assert.equal(result.shelf.length,51);
  assert.ok(result.shelf.every(entry => entry.outlinePath === 'selected.md'));
  assert.ok(result.shelf.some(entry => entry.page === 51));
});

for (const concentrationMode of [false,true]) test(`body results apply class boost after source matching (concentration=${concentrationMode})`,async()=>{
  const thematic=load('library/LibraryThematicTags');
  const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['bodyBuildShelf'],{
    ...u,...thematic,...load('library/LibraryBodySearchScoring'),...load('library/LibraryShelfFinalizer'),...load('library/LibraryScoring'),DebugLogger,
    isMainConcept:c=>c.isMain===true,
  });
  const body=new C();body.host={plugin:{settings:{thematicClassBoostMultiplier:3}},kindCache:new Map(),DEFAULT_MAX_HITS:6,
    readTagsByPath:path=>path==='book.md'?['фармакология']:[],
    chapterMap:{resolveOutlineChapterForPdfPage:async pdf=>({outlinePath:pdf.replace('.pdf','.md'),bookName:pdf,heading:'Prednisolone',chapterFrom:1,chapterTo:1}),
      resolveConcentrationChapterForPdfPage:async pdf=>({outlinePath:pdf.replace('.pdf','.md'),bookName:pdf,heading:'Prednisolone',chapterFrom:1,chapterTo:1}),
      bodyMatchHeading:(_page,outline)=>outline.heading},
    makeCiteWithAlias:(pdf,page)=>`${pdf}#${page}`,computeMatchedTerms:()=>[],noteName:x=>x,
  };body.resolvePseudoChapterFiles=async()=>new Map();
  const cs=[{source:'prednisolone',terms:['prednisolone'],class:'drug',isMain:true,weight:1,synonyms:[]}];
  const matches=[{pdfPath:'article.pdf',transFilePath:'article.translations.md',page:1,score:10,cdScore:1,snippet:'prednisolone'},
    {pdfPath:'book.pdf',transFilePath:'book.translations.md',page:1,score:5,cdScore:.5,snippet:'prednisolone'}];
  const qs={se:{domainPriorityMode:false,domainBoostCap:10}};
  const req=load('library/RetrievalQuality').searchRequirements(cs,qs);
  const result=await body.bodyBuildShelf(matches,[],cs,{concentrationMode,queryState:qs,requirements:req});
  assert.equal(result.shelf[0].outlinePath,'book.md');assert.equal(result.shelf[0].thematicBoost,3);
  assert.equal(result.shelf[0].retrievalQuality.status,'direct');
});

test('class boost never promotes a partially supported body result over direct evidence',async()=>{
  const thematic=load('library/LibraryThematicTags');
  const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['bodyBuildShelf'],{
    ...u,...thematic,...load('library/LibraryBodySearchScoring'),...load('library/LibraryShelfFinalizer'),...load('library/LibraryScoring'),DebugLogger,isMainConcept:c=>c.isMain===true,
  });
  const body=new C();body.host={plugin:{settings:{thematicClassBoostMultiplier:8}},kindCache:new Map(),DEFAULT_MAX_HITS:6,
    readTagsByPath:path=>path==='book.md'?['фармакология']:[],
    chapterMap:{resolveOutlineChapterForPdfPage:async pdf=>({outlinePath:pdf.replace('.pdf','.md'),bookName:pdf,heading:'Prednisolone',chapterFrom:1,chapterTo:1}),
      bodyMatchHeading:(_page,outline)=>outline.heading},
    makeCiteWithAlias:(pdf,page)=>`${pdf}#${page}`,computeMatchedTerms:()=>[],noteName:x=>x,
  };
  const cs=[{source:'prednisolone',terms:['prednisolone'],class:'drug',isMain:true,weight:1,synonyms:[]},
    {source:'dog',terms:['dog'],class:'species',isMain:false,weight:1,synonyms:[]}];
  const matches=[{pdfPath:'article.pdf',transFilePath:'article.translations.md',page:1,score:5,snippet:'prednisolone dog'},
    {pdfPath:'book.pdf',transFilePath:'book.translations.md',page:1,score:10,snippet:'prednisolone'}];
  const qs={se:{domainPriorityMode:false,domainBoostCap:10}};
  const result=await body.bodyBuildShelf(matches,['prednisolone','dog'],cs,{queryState:qs,requirements:load('library/RetrievalQuality').searchRequirements(cs,qs)});
  assert.equal(result.shelf[0].outlinePath,'article.md');assert.equal(result.shelf[0].retrievalQuality.status,'direct');
});

test('body priority tags work independently of the thematic boost setting',async()=>{
  const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['bodyBuildShelf'],{
    ...u,...load('library/LibraryThematicTags'),...load('library/LibraryBodySearchScoring'),
    ...load('library/LibraryShelfFinalizer'),...load('library/LibraryScoring'),DebugLogger,isMainConcept:c=>c.isMain===true,
  });
  const body=new C();body.host={plugin:{settings:{thematicBookBoostEnabled:false,priorityTagBoost:3}},kindCache:new Map(),DEFAULT_MAX_HITS:6,
    readTagsByPath:path=>path==='book.md'?['приоритет']:[],
    chapterMap:{resolveOutlineChapterForPdfPage:async pdf=>({outlinePath:pdf.replace('.pdf','.md'),bookName:pdf,heading:'Prednisolone',chapterFrom:1,chapterTo:1}),
      bodyMatchHeading:(_page,outline)=>outline.heading},makeCiteWithAlias:(pdf,page)=>`${pdf}#${page}`,computeMatchedTerms:()=>[],noteName:x=>x};
  const cs=[{source:'prednisolone',terms:['prednisolone'],class:'drug',isMain:true,weight:1,synonyms:[]}];
  const matches=[{pdfPath:'article.pdf',transFilePath:'article.translations.md',page:1,score:10,snippet:'prednisolone'},
    {pdfPath:'book.pdf',transFilePath:'book.translations.md',page:1,score:5,snippet:'prednisolone'}];
  const qs={se:{domainPriorityMode:false,domainBoostCap:10,priorityTags:true,priorityTagCap:3}};
  const result=await body.bodyBuildShelf(matches,[],cs,{queryState:qs,requirements:load('library/RetrievalQuality').searchRequirements(cs,qs)});
  assert.equal(result.shelf[0].outlinePath,'book.md');assert.equal(result.shelf[0].priorityTagBoost,3);assert.equal(result.shelf[0].thematicBoost,1);
});

test('unreadable tag metadata does not break body retrieval',async()=>{
  const C=methodClass('library/LibraryBodyContour.ts','LibraryBodyContour',['bodyBuildShelf'],{
    ...u,...load('library/LibraryThematicTags'),...load('library/LibraryBodySearchScoring'),
    ...load('library/LibraryShelfFinalizer'),...load('library/LibraryScoring'),DebugLogger,isMainConcept:c=>c.isMain===true,
  });
  const body=new C();body.host={plugin:{settings:{}},kindCache:new Map(),DEFAULT_MAX_HITS:6,
    readTagsByPath:()=>{throw Error('metadata temporarily unavailable');},
    chapterMap:{resolveOutlineChapterForPdfPage:async()=>({outlinePath:'book.md',bookName:'book',heading:'Prednisolone',chapterFrom:1,chapterTo:1}),
      bodyMatchHeading:(_page,outline)=>outline.heading},makeCiteWithAlias:(pdf,page)=>`${pdf}#${page}`,computeMatchedTerms:()=>[],noteName:x=>x};
  const cs=[{source:'prednisolone',terms:['prednisolone'],class:'drug',isMain:true,weight:1,synonyms:[]}];
  const match={pdfPath:'book.pdf',transFilePath:'book.translations.md',page:1,score:5,snippet:'prednisolone'};
  const result=await body.bodyBuildShelf([match],[],cs,{queryState:{se:{domainPriorityMode:false,domainBoostCap:10}}});
  assert.equal(result.shelf[0].outlinePath,'book.md');assert.equal(result.shelf[0].thematicBoost,1);
});

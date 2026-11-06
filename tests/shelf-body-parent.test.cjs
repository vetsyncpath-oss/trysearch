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

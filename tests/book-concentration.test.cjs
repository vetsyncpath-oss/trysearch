const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, methodClass, DebugLogger, TFile, u, score, planner } = require('./runtime.cjs');
const chapter = load('library/ChapterSearch');
const concentration = load('library/LibraryBodySearchScoring');
const quality = load('library/RetrievalQuality');
const species = { source: 'кролики', terms: ['rabbit', 'rabbits'], synonyms: [], class: 'species', isMain: false, weight: 1 };

test('a species-only book query gets a meaningful concentration score', () => {
  const sparse = concentration.concentrationPageScore('Rabbit. ' + 'other '.repeat(100), [species], null, { bookSearch: true });
  const dense = concentration.concentrationPageScore('Rabbit rabbit rabbit. ' + 'other '.repeat(100), [species], null, { bookSearch: true });
  assert.ok(sparse.cd > 0); assert.ok(dense.cd > sparse.cd);
  assert.equal(concentration.concentrationPageScore('Rabbit rabbit rabbit.', [species]).cd, 0);
});

test('the cache returns all matching pages in a selected book, not only the first 30', async () => {
  const C = methodClass('library/BodySearchCache.ts', 'BodySearchCache', ['searchBatch'], {
    ...u, ...score, ...chapter, DebugLogger, concentrationPageScore: concentration.concentrationPageScore,
    referencesPagesOf: () => new Set(), REFERENCE_FP_CAP: 20,
  });
  const p = new C();
  const pages = new Map(Array.from({ length: 60 }, (_, i) => [i + 1, { ru: '', en: 'rabbits ' + 'other '.repeat(50) }]));
  Object.assign(p, { cache: {}, cacheGen: 0, refExcludedTotal: 0, refFalsePositives: [], getDfCorpus: () => null,
    get: async () => ({ pdfPath: 'book.pdf', pagesCount: pages.size, termPages: new Map([['rabbit', [...pages.keys()]]]) }),
    getPagesMapCached: async () => pages });
  const found = await p.searchBatch(['book.translations.md'], [species], {
    bookSearch: true, concentrationMode: true, minConcepts: 1, hardConceptIdx: [0], driverConceptIdx: 0,
  });
  assert.equal(found.matches.length, 60); assert.ok(found.matches.every(m => m.cdScore > 0));
  const general = await p.searchBatch(['book.translations.md'], [species], {
    concentrationMode: true, minConcepts: 1, hardConceptIdx: [0], driverConceptIdx: 0,
  });
  assert.equal(general.matches.length, 30);
});

test('linear selected-book search retains all pages and scores concentration if the cache is unavailable', async () => {
  const C = methodClass('library/BodySearch.ts', 'TranslationIndex',
    ['findRareTerms', 'scoreMatch', 'scoreFilesFromTermsCache', 'hashConcepts'],
    { ...u, ...score, ...chapter, ...planner, ...concentration, DebugLogger, pickLinearSource: () => 'L1' });
  const p = new C();
  const pages = new Map(Array.from({ length: 60 }, (_, i) => [i + 1, { ru: '', en: 'rabbits '.repeat(i === 59 ? 8 : 1) + 'other '.repeat(50) }]));
  Object.assign(p, { plugin: { settings: {} }, queryCache: new Map(), fileTermsGen: 1, MAX_QUERY_CACHE: 10,
    fileTermsCache: new Map([['book.md', new Set(['rabbit'])]]), getBodySearchCache: () => null,
    getAllTransPaths: () => ['book.md'], buildFileTermsForCandidates: async () => {},
    parseFile: async () => ({ pdfPath: 'book.pdf', pages }) });
  const found = await p.findRareTerms([species], { bookSearch: true, concentrationMode: true,
    exactScopeFiles: ['book.md'], fullScan: true, maxResults: 2, hardConceptIdx: [0] });
  assert.equal(found.length, 60);
  assert.ok(found.find(m => m.page === 60).cdScore > found.find(m => m.page === 1).cdScore);
});

test('selected-book retrieval enables full concentration ranking even if the global mode is disabled', async () => {
  const C = methodClass('library/LibraryBodyContour.ts', 'LibraryBodyContour', ['acquireBodyMatches'],
    { ...u, ...planner, DebugLogger, isMainConcept: c => c.isMain === true });
  const p = new C(); let cacheOptions, linearOptions;
  const match = { transFilePath: 'book.translations.md', pdfPath: 'book.pdf', page: 1, score: 1,
    snippet: 'rabbits', perConcept: [true] };
  p.host = { DEFAULT_MAX_HITS: 6, plugin: { settings: {}, bodySearchCache: {
    getDfCorpus: () => null, searchBatch: async (_paths, _concepts, opts) => {
      cacheOptions = opts; return { matches: [match], conceptHitMask: [true] };
    },
  } }, translationIndex: { findRareTerms: async (_concepts, opts) => { linearOptions = opts; return []; } } };
  await p.acquireBodyMatches([species], { bookSearch: true, forceBook: 'book.md', forceBodySearch: true,
    bookTranslationPaths: ['book.translations.md'], bookPdfPath: 'book.pdf' },
    { se: { deepSearchConcentrationMode: false } }, { scopeFiles: ['book.translations.md'] }, true);
  for (const opts of [cacheOptions, linearOptions]) {
    assert.equal(opts.bookSearch, true); assert.equal(opts.concentrationMode, true); assert.equal(opts.fullScan, true);
  }
});

function shelfFixture() {
  const C = methodClass('library/LibraryBodyContour.ts', 'LibraryBodyContour', ['bodyBuildShelf'], {
    ...u, ...concentration, ...load('library/LibraryShelfFinalizer'), DebugLogger,
  });
  const p = new C(), outlineCalls = [];
  p.host = { plugin: {}, kindCache: new Map(), DEFAULT_MAX_HITS: 6,
    chapterMap: { resolveConcentrationChapterForPdfPage: async (_pdf, page, preferred) => {
      outlineCalls.push(preferred);
      return { outlinePath: 'book.md', bookName: 'Book', heading: `Chapter ${page}`, chapterTitle: `Chapter ${page}`,
        headingRaw: `Chapter ${page} [[book.pdf#page=${page}]]`, chapterFrom: page, chapterTo: page };
    }, bodyMatchHeading: (_page, outline) => outline.heading },
    makeCiteWithAlias: (pdf, page) => `${pdf}#${page}`, computeMatchedTerms: () => [], noteName: () => 'Book' };
  p.resolvePseudoChapterFiles = async () => new Map();
  return { p, outlineCalls };
}

test('selected-book chapters are ranked by concentration before limits and all remain on the shelf', async () => {
  const { p, outlineCalls } = shelfFixture();
  const matches = Array.from({ length: 45 }, (_, i) => ({ pdfPath: 'book.pdf', transFilePath: 'book.translations.md',
    page: i + 1, score: 100 - i, cdScore: i + 1, snippet: 'Rabbits in veterinary hematology.' }));
  const req = quality.searchRequirements([species]);
  const result = await p.bodyBuildShelf(matches, ['rabbits'], [species], { bookSearch: true, forceBook: 'book.md',
    concentrationMode: true, maxHits: 6, requirements: req, queryState: { se: {}, bookSearch: true } });
  assert.equal(result.top.page, 45); assert.equal(result.shelf[0].page, 45); assert.equal(result.shelf.length, 45);
  assert.ok(outlineCalls.every(path => path === 'book.md'));
});

test('cache pages flow through chapter aggregation and final validation without losing large-result chapters', async () => {
  const Cache = methodClass('library/BodySearchCache.ts', 'BodySearchCache', ['searchBatch'], {
    ...u, ...score, ...chapter, DebugLogger, concentrationPageScore: concentration.concentrationPageScore,
    referencesPagesOf: () => new Set(), REFERENCE_FP_CAP: 20,
  });
  const cache = new Cache();
  const pages = new Map(Array.from({ length: 90 }, (_, i) => [i + 1,
    { ru: '', en: 'rabbits '.repeat(i === 89 ? 10 : 1) + 'other '.repeat(60) }]));
  Object.assign(cache, { cache: {}, cacheGen: 0, refExcludedTotal: 0, refFalsePositives: [], getDfCorpus: () => null,
    get: async () => ({ pdfPath: 'book.pdf', pagesCount: pages.size, termPages: new Map([['rabbit', [...pages.keys()]]]) }),
    getPagesMapCached: async () => pages });
  const matches = (await cache.searchBatch(['book.translations.md'], [species], {
    bookSearch: true, concentrationMode: true, minConcepts: 1, hardConceptIdx: [0], driverConceptIdx: 0,
  })).matches;
  const { p } = shelfFixture();
  p.host.chapterMap.resolveConcentrationChapterForPdfPage = async (_pdf, page) => {
    const start = Math.floor((page - 1) / 2) * 2 + 1;
    return { outlinePath: 'book.md', bookName: 'Book', heading: `Chapter ${start}`, chapterTitle: `Chapter ${start}`,
      headingRaw: `Chapter ${start} [[book.pdf#page=${start}]]`, chapterFrom: start, chapterTo: start + 1 };
  };
  const req = quality.searchRequirements([species]);
  const shelf = await p.bodyBuildShelf(matches, ['rabbit'], [species], {
    bookSearch: true, forceBook: 'book.md', concentrationMode: true, requirements: req,
  });
  assert.equal(shelf.top.page, 90); assert.equal(shelf.shelf.length, 45); assert.equal(shelf.shelf[0].pageHits, 2);
  const hit = { filePath: 'book.md', noteName: 'Book', heading: shelf.topHeading, headingRaw: shelf.topOutline.headingRaw,
    source: 'pdf', pdfName: 'book.pdf', pdfPage: 90, text: 'Rabbits in veterinary hematology.' };
  const bundle = quality.completeSearchBundle({ source: 'library', hits: [hit], cursor: {
    bookSearch: true, shelf: shelf.shelf, currentIndex: 0,
  } }, [species], { forceBook: 'book.md', bookSearch: true });
  assert.equal(bundle.cursor.shelf.length, 45); assert.equal(bundle.cursor.shelf[0].page, 90);
});

test('the strongest page and complete chapter coverage survive duplicate-page collapse', async () => {
  const { p } = shelfFixture();
  p.host.chapterMap.resolveConcentrationChapterForPdfPage = async (_pdf, page) => ({ outlinePath: 'book.md', bookName: 'Book',
    heading: page < 10 ? 'Chapter A' : 'Chapter B', chapterTitle: page < 10 ? 'Chapter A' : 'Chapter B',
    chapterFrom: page < 10 ? 1 : 10, chapterTo: page < 10 ? 9 : 19 });
  const match = (page, score, cdScore, linear = false) => ({ pdfPath: 'book.pdf', transFilePath: 'book.translations.md',
    page, score, cdScore, isLinear: linear, snippet: 'Rabbits in veterinary hematology.' });
  const found = await p.bodyBuildShelf([match(1, 99, 1), match(2, 2, 3, true), match(3, 1, 2), match(10, 100, 2)],
    ['rabbit'], [species], { bookSearch: true, forceBook: 'book.md', concentrationMode: true,
      requirements: quality.searchRequirements([species]) });
  assert.equal(found.top.page, 2); assert.equal(found.shelf[0].pageHits, 3);
  assert.ok(found.shelf[0].chapterScore > found.shelf[1].chapterScore);
});

test('cache and linear chapter evidence merge page identities without double counting or inventing proof', async () => {
  const { p } = shelfFixture();
  p.host.chapterMap.resolveConcentrationChapterForPdfPage = async () => ({ outlinePath: 'book.md', bookName: 'Book',
    heading: 'Chapter', chapterTitle: 'Chapter', chapterFrom: 1, chapterTo: 9 });
  const proof = (matched, co, page) => ({ from: 1, to: 9, verified: true, perConcept: [true],
    matchedPageCount: matched.length, coPageCount: co.length, matchedPageNumbers: matched, coPageNumbers: co,
    bestPageScore: 1, bestCdScore: 3, pages: [{ page, perConcept: [true], snippet: 'Rabbits.' }] });
  const matches = [
    { pdfPath: 'book.pdf', transFilePath: 'book.translations.md', page: 1, score: 1, cdScore: 3, snippet: 'Rabbits.',
      chapterEvidence: proof([1, 2], [1, 2], 1) },
    { pdfPath: 'book.pdf', transFilePath: 'book.translations.md', page: 1, score: 1, cdScore: 3, snippet: 'Rabbits.',
      chapterEvidence: proof([2, 3], [2, 3], 1), isLinear: true },
  ];
  const result = await p.bodyBuildShelf(matches, ['rabbit'], [species], { bookSearch: true, forceBook: 'book.md',
    concentrationMode: true, requirements: quality.searchRequirements([species]) });
  const entry = result.shelf[0];
  assert.equal(result.shelf.length, 1); assert.equal(entry.pageHits, 3);
  assert.deepEqual(entry.chapterEvidence.matchedPageNumbers, [1, 2, 3]);
  assert.deepEqual(entry.chapterEvidence.coPageNumbers, [1, 2, 3]);
  assert.deepEqual(entry.chapterEvidence.pages.map(p => p.page), [1]);
  assert.equal(entry.chapterScore, concentration.chapterAggregateG(3, 3));
});

test('cache and linear matches on the same anchor both reach chapter aggregation for book search', async () => {
  const C = methodClass('library/LibraryBodyContour.ts', 'LibraryBodyContour', ['acquireBodyMatches'],
    { ...u, ...planner, DebugLogger, isMainConcept: c => c.isMain === true });
  const p = new C();
  const make = page => ({ transFilePath: 'book.translations.md', pdfPath: 'book.pdf', page, score: 1,
    snippet: 'rabbits anemia', perConcept: [true, true], chapterEvidence: { from: 1, to: 9, verified: true,
      perConcept: [true, true], matchedPageCount: 2, coPageCount: 2, bestPageScore: 1, pages: [] } });
  const fromCache = make(1), fromLinear = { ...make(1), isLinear: true };
  p.host = { DEFAULT_MAX_HITS: 6, plugin: { settings: {}, bodySearchCache: {
    getDfCorpus: () => null, searchBatch: async () => ({ matches: [fromCache], conceptHitMask: [true, true] }),
  } }, chapterMap: { resolveConcentrationChapterForPdfPage: async () => null },
    translationIndex: { findRareTerms: async () => [fromLinear] } };
  const cs = [species, { source: 'anemia', terms: ['anemia'], synonyms: [], class: 'laboratory', isMain: true }];
  const found = await p.acquireBodyMatches(cs, { bookSearch: true, forceBook: 'book.md', forceBodySearch: true,
    bookTranslationPaths: ['book.translations.md'], bookPdfPath: 'book.pdf' }, { se: {} },
    { scopeFiles: ['book.translations.md'] }, true);
  assert.equal(found.length, 2);
});

test('a higher concentration cannot promote conflicting evidence over a supported result', async () => {
  const { p } = shelfFixture();
  const matches = [
    { pdfPath: 'book.pdf', transFilePath: 'book.translations.md', page: 1, score: 2, cdScore: 1, snippet: 'Rabbits have anemia.' },
    { pdfPath: 'book.pdf', transFilePath: 'book.translations.md', page: 2, score: 99, cdScore: 100, snippet: 'Dogs have anemia.' },
  ];
  const found = await p.bodyBuildShelf(matches, ['rabbit'], [species], { bookSearch: true, forceBook: 'book.md',
    concentrationMode: true, requirements: quality.searchRequirements([species]) });
  assert.equal(found.top.page, 1); assert.equal(found.shelf.length, 2);
});

test('selected-book outline resolution is bounded even for a large result set', async () => {
  const { p } = shelfFixture(); let active = 0, max = 0;
  p.host.chapterMap.resolveConcentrationChapterForPdfPage = async (_pdf, page) => {
    max = Math.max(max, ++active); await new Promise(resolve => setTimeout(resolve, 1)); active--;
    return { outlinePath: 'book.md', bookName: 'Book', heading: `Chapter ${page}`,
      chapterTitle: `Chapter ${page}`, chapterFrom: page, chapterTo: page };
  };
  const matches = Array.from({ length: 70 }, (_, i) => ({ pdfPath: 'book.pdf', transFilePath: 'book.translations.md',
    page: i + 1, score: 1, cdScore: 1, snippet: 'Rabbits.' }));
  const found = await p.bodyBuildShelf(matches, ['rabbit'], [species], { bookSearch: true, forceBook: 'book.md',
    concentrationMode: true, requirements: quality.searchRequirements([species]) });
  assert.ok(max <= 4); assert.equal(found.shelf.length, 70);
});

test('the quality gate preserves all scoped chapters and their concentration order', () => {
  const req = quality.searchRequirements([species]);
  const entries = Array.from({ length: 45 }, (_, i) => ({ outlinePath: 'book.md', bookName: 'Book',
    heading: `Chapter ${i + 1}`, headingRaw: `Chapter ${i + 1} [[book.pdf#page=${i + 1}]]`, page: i + 1,
    score: 1, chapterScore: i + 1, matchExcerpt: 'Rabbits in veterinary hematology.',
    retrievalQuality: quality.assessRetrieval('', 'Rabbits in veterinary hematology.', req) }));
  const hit = { filePath: 'book.md', noteName: 'Book', heading: entries.at(-1).heading, headingRaw: entries.at(-1).headingRaw,
    text: 'Rabbits in veterinary hematology.', source: 'pdf', pdfName: 'book.pdf', pdfPage: 45 };
  const bundle = { source: 'library', hits: [hit], cursor: { bookSearch: true, shelf: entries, currentIndex: 44 } };
  const result = quality.completeSearchBundle(bundle, [species], { forceBook: 'book.md', bookSearch: true });
  assert.equal(result.cursor.shelf.length, 45); assert.equal(result.cursor.shelf[0].page, 45);
});

test('partially supported book results retain the explicit partial label', () => {
  const anemia = { source: 'анемия', terms: ['anemia'], synonyms: [], class: 'laboratory', isMain: true };
  const req = quality.searchRequirements([anemia, species]);
  const entry = { outlinePath: 'book.md', bookName: 'Book', heading: 'Anemia', score: 1,
    retrievalQuality: quality.assessRetrieval('Anemia', 'Anemia is common.', req) };
  const [result] = quality.selectShelfEntries([entry], req, Infinity, true);
  assert.equal(result.retrievalQuality.status, 'partial'); assert.equal(result.isWeakAlternative, false);
});

test('concentration resolution uses the selected outline without a global provider or index', async () => {
  const { resolveConcentrationChapterForPdfPage } = load('library/LibraryOutlineIndex');
  const file = new TFile('Library/selected.md'), pdf = new TFile('book.pdf');
  const headings = [1, 11, 21, 31].map((page, i) => ({ level: 3, page, heading: `Chapter ${i + 1}`, linktext: pdf.path }));
  const app = { vault: { getAbstractFileByPath: path => path === file.path ? file : path === pdf.path ? pdf : null },
    metadataCache: { getFirstLinkpathDest: link => link === pdf.path ? pdf : null } };
  const state = { outlineParseCache: new Map([[file.path, { mtime: file.stat.mtime, headings }]]) };
  const api = { searchLibrary: () => { throw Error('must not search all outlines'); } };
  const result = await resolveConcentrationChapterForPdfPage(app, {}, state, api, pdf.path, 15, file.path);
  assert.equal(result.outlinePath, file.path); assert.equal(result.chapterFrom, 11);
});

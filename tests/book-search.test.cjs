const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, methodClass, DebugLogger, TFile, u } = require('./runtime.cjs');
const books = load('library/BookSearch');
const planner = load('library/LibrarySearchPlanner');
const { SearchExecutionRegistry } = load('library/SearchExecution');
const concept = (source, terms = [source], cls = 'species') =>
  ({ source, terms, class: cls, isMain: true, weight: 1, synonyms: [] });

function fixture() {
  const outline = new TFile('Библиотека/Schalms Veterinary Hematology 7th Edition.md');
  const pdf = new TFile('PDF/Schalms.pdf');
  const other = new TFile('PDF/Other.pdf');
  const translation = new TFile('translations/Schalms.translations.md');
  const otherTranslation = new TFile('translations/Other.translations.md');
  const files = new Map([outline, pdf, other, translation, otherTranslation].map(f => [f.path, f]));
  const text = new Map([
    [outline.path, '# Rabbits [[PDF/Schalms.pdf#page=12|p.12]]\nSee also [[PDF/Other.pdf#page=99]].'],
    [translation.path, '---\npdf-source: "[[PDF/Schalms.pdf]]"\n---\n## Page 12\nRabbits'],
    [otherTranslation.path, '---\npdf-source: "[[PDF/Other.pdf]]"\n---'],
  ]);
  const app = { vault: {
    getMarkdownFiles: () => [...files.values()].filter(f => f.path.endsWith('.md')),
    getAbstractFileByPath: path => files.get(path),
    cachedRead: async file => { if (!text.has(file.path)) throw Error('missing'); return text.get(file.path); },
  }, metadataCache: { getFileCache: () => ({}), getFirstLinkpathDest: link => files.get(link) } };
  const resolved = [];
  const host = { app, pdfHelper: { findTranslationFile: async file => {
    resolved.push(file.path); return file.path === pdf.path ? translation : otherTranslation;
  } } };
  return { outline, pdf, other, translation, files, text, app, host, resolved };
}

test('full book name is removed before parsing and edition numbers remain meaningful', () => {
  const f = fixture();
  const q = books.resolveBookQueryFromApp(f.app, 'кролики в schalms veterinary hematology 7 th edition');
  assert.equal(q.kind, 'matched'); assert.equal(q.query, 'кролики'); assert.equal(q.book.path, f.outline.path);
  assert.equal(books.resolveBookQueryFromApp(f.app, 'кролики в schalms veterinary hematology 8th edition').kind, 'none');
  assert.equal(books.resolveBookQueryFromApp(f.app, 'кролики в крови').kind, 'none');
  assert.equal(books.parseBookQuery('ретикулоциты in [[x.md]]', []).kind, 'missing');
});

test('duplicate names are ambiguous; exact paths and shelf paths identify one note', () => {
  const f = fixture(), dupe = new TFile('Library/Schalms Veterinary Hematology 7th Edition.md');
  f.files.set(dupe.path, dupe);
  assert.equal(books.resolveBookQueryFromApp(f.app, 'кролики в Schalms Veterinary Hematology 7th Edition').kind, 'ambiguous');
  const selected = books.resolveBookQueryFromApp(f.app, `кролики в [[${f.outline.path}]]`);
  assert.equal(selected.kind, 'matched'); assert.equal(selected.book.path, f.outline.path);
  assert.equal(books.resolveBookQueryFromApp(f.app, ` в [[${f.outline.path}]]`).query, '');
  assert.equal(books.resolveBookQueryFromApp(f.app, `кролики в [[${f.translation.path}]]`).book.path, f.translation.path);
});

test('scope ignores unrelated prose references and checks the translation identity', async () => {
  const f = fixture();
  assert.deepEqual(await books.resolveBookTranslationScope(f.host, f.outline.path),
    { status: 'ready', paths: [f.translation.path], pdfPath: f.pdf.path });
  assert.deepEqual(f.resolved, [f.pdf.path]);
  f.text.set(f.translation.path, '---\npdf-source: "[[PDF/Other.pdf]]"\n---');
  assert.equal((await books.resolveBookTranslationScope(f.host, f.outline.path)).status, 'unavailable');
});

test('ambiguous PDFs, missing PDF and unavailable translation do not widen the scope', async () => {
  const f = fixture();
  f.text.set(f.outline.path, '# A [[PDF/Schalms.pdf#page=1]]\n# B [[PDF/Other.pdf#page=2]]');
  assert.equal((await books.resolveBookTranslationScope(f.host, f.outline.path)).status, 'ambiguous-pdf');
  assert.deepEqual(f.resolved, []);
  f.text.set(f.outline.path, '# A [[missing.pdf#page=1]]');
  assert.equal((await books.resolveBookTranslationScope(f.host, f.outline.path)).status, 'missing-pdf');
  f.text.set(f.outline.path, '# A [[PDF/Schalms.pdf#page=1]]');
  f.host.pdfHelper.findTranslationFile = async () => null;
  const result = await books.resolveBookTranslationScope(f.host, f.outline.path);
  assert.equal(result.status, 'no-translation'); assert.equal(result.pdfPath, f.pdf.path);
  assert.equal((await books.resolveBookTranslationScope(f.host, 'deleted.md')).status, 'missing-outline');
});

test('outline headings are unverified candidates and cannot link to another PDF', async () => {
  const f = fixture();
  f.text.set(f.outline.path, '# Rabbits [[PDF/Schalms.pdf#page=12]]\n# Rabbits elsewhere [[PDF/Other.pdf#page=2]]\n# Horses [[PDF/Schalms.pdf#page=13]]');
  const result = await books.collectBookHeadings(f.host, f.outline.path, [concept('rabbit', ['rabbit', 'rabbits'])], { se: {} }, f.pdf.path);
  assert.deepEqual(result.map(x => x.heading), ['Rabbits']);
  assert.equal(result[0].filePath, f.outline.path);
});

test('explicit source search skips ambient, mentions and RAG even when those are requested', async () => {
  const logger = { group: () => () => {}, debug() {}, info() {}, warn() {} };
  const C = methodClass('chat/ContextAssembler.ts', 'ContextAssembler', ['assemble'], { DebugLogger: { ctx: logger } });
  const p = new C(); p.plugin = {}; p.runPreStages = p.runMentionsStage = p.runRagStage = () => { throw Error('unexpected external context'); };
  let seen; p.runLibraryStage = async state => { seen = state.bookScope; return { cursor: undefined, firstHit: undefined }; };
  p.joinAndClip = () => '';
  const scope = { outlinePath: 'book.md', bookName: 'Book' };
  const result = await p.assemble({ rawQuestion: 'rabbits', bookScope: scope, selectedContext: 'content', selectedScope: 'library', forceGlobalRag: true });
  assert.equal(seen, scope); assert.equal(result.coverage, 'empty'); assert.deepEqual(result.sources, []);
});

test('explicit book reaches local retriever without an external outline provider and preserves candidate shelf', async () => {
  const logger = { group: () => () => {}, debug() {}, info() {}, warn() {} };
  const C = methodClass('chat/ContextAssembler.ts', 'ContextAssembler', ['runLibraryStage'], { DebugLogger: { ctx: logger } });
  const p = new C(), cursor = { shelfOnly: true, shelf: [{ heading: 'Rabbits' }] }; let options;
  p.plugin = { settings: {}, libraryRetriever: { available: () => false, gather: async (_q, opts) => {
    options = opts; return { source: 'none', cursor };
  } } };
  const state = { bookScope: { outlinePath: 'book.md', bookName: 'Book' }, activeFile: { path: 'unrelated' } };
  const result = await p.runLibraryStage(state, {}, 'rabbits', new Set(), [], [], [], [], []);
  assert.equal(options.forceBook, 'book.md'); assert.equal(options.bookSearch, true); assert.equal(options.anchorFile, null);
  assert.equal(result.cursor, cursor);
});

test('the outer gather never invokes global fallback, rescue or deferred work for a selected book', async () => {
  const C = methodClass('library/LibraryRetriever.ts', 'LibraryRetriever', ['gather'], { DebugLogger, TFile });
  const p = new C(); p.searchExecutions = new SearchExecutionRegistry(); p._activeGathers = 0;
  p.beginTrace = () => null; p.endTrace = () => {}; p.buildQueryModeVector = () => ({});
  p.getSearchEngineSnapshot = () => ({ rescueEnabled: true, obsidianTerminalFallbackEnabled: true });
  p.gatherInner = async (_input, _opts, qs) => {
    qs.resolvedConcepts = [concept('rabbit')]; qs.searchIncomplete = { reason: 'book-no-translation', total: 1, remaining: 1 };
    qs.deferredBodySearch = () => { throw Error('unexpected deferred task'); };
    return { note: null, hits: [], source: 'none' };
  };
  p.finalizeQueryQuality = async b => b;
  p.rescue = { maybeRescue: () => { throw Error('unexpected rescue'); } };
  p.obsidianFallback = { tryObsidianSearchFallback: () => { throw Error('unexpected global search'); } };
  p.extendedPass = { maybeLaunchDeferredBodySearch: () => { throw Error('unexpected deferred launch'); },
    maybeLaunchDeferredExtendedPass: () => { throw Error('unexpected expansion'); } };
  const result = await p.gather('rabbit', { bookSearch: true, forceBook: 'book.md', deepMode: true });
  assert.equal(result.source, 'none'); assert.equal(result.searchIncomplete.reason, 'book-no-translation'); assert.equal(p._activeGathers, 0);
});

test('body contour filters foreign cache matches and uses the verified PDF identity', async () => {
  const C = methodClass('library/LibraryBodyContour.ts', 'LibraryBodyContour', ['tryBodyFallback'], { DebugLogger });
  const p = new C(); p.acquireBodyMatches = async () => [
    { transFilePath: 'chosen.translations.md', pdfPath: 'wrong-cache.pdf', page: 1 },
    { transFilePath: 'other.translations.md', pdfPath: 'other.pdf', page: 2 },
  ];
  let accepted; p.gatherDeepFromBodyMatches = async matches => { accepted = matches; return { note: null, hits: [], source: 'none' }; };
  const qs = { se: {} };
  await p.tryBodyFallback([concept('rabbit')], { bookSearch: true, forceBodySearch: true,
    bookTranslationPaths: ['chosen.translations.md'], bookPdfPath: 'chosen.pdf' }, { note: null, hits: [], source: 'none' }, [], qs);
  assert.deepEqual(accepted.map(x => [x.transFilePath, x.pdfPath]), [['chosen.translations.md', 'chosen.pdf']]);
  assert.equal(qs.searchIncomplete.reason, 'book-unavailable');
});

test('selected-book gather passes only the resolved translation into the body contour', async () => {
  const C = methodClass('library/LibraryRetriever.ts', 'LibraryRetriever',
    ['gatherInner', 'prepareSearchPlan', 'validateGatherPreconditions'], {
      ...books, DebugLogger, TFile, buildSearchPlan: planner.buildSearchPlan,
      detectKindIntent: () => null, LIBRARY_CURSOR_VERSION: 1,
    });
  const f = fixture(), p = new C(); Object.assign(p, f.host);
  const concepts = [concept('rabbit', ['rabbit', 'rabbits'])];
  p.libraryApi = () => null; p.plugin = {};
  p.intake = { resolveGatherInput: async () => ({ note: null, concepts, scoreTokens: ['rabbit'] }),
    detectDomainsFromConcepts: () => [] };
  let received;
  p.extendedPass = { runBodyFallback: async (_concepts, options, bundle) => { received = options; return bundle; } };
  const state = { se: {} };
  await p.gatherInner('rabbit', { bookSearch: true, forceBook: f.outline.path }, state);
  assert.deepEqual(received.bookTranslationPaths, [f.translation.path]);
  assert.equal(received.bookPdfPath, f.pdf.path); assert.equal(received.forceBodySearch, true);
  assert.equal(state.shelfCandidates[0].heading, 'Rabbits');
});

test('chat routes the cleaned topic before cursor intent and excludes earlier source text', async () => {
  const logger = { debug() {}, info() {}, warn() {} };
  const C = methodClass('chat/ChatView.ts', 'ChatView', ['buildSystemMessageForSend'], {
    ...books, DebugLogger: { chat: logger }, resolveIntent: () => ({ kind: 'none' }), resetSession: () => ({}),
  });
  const f = fixture(), p = new C(); p.app = f.app; p.isAgentMode = false; p.libraryCursor = { bookName: 'old book' };
  p.makeIntentCtx = () => ({}); p.lastRoutedSources = [{ path: 'old.md' }];
  let selected; p.buildSystemMessage = async (query, _signal, scope) => {
    selected = { query, scope }; return { role: 'system', content: 'scoped' };
  };
  const messages = [{ role: 'system', content: 'old' }, { role: 'assistant', content: 'other book' }, { role: 'user', content: 'new' }];
  await p.buildSystemMessageForSend('кролики в Schalms Veterinary Hematology 7th Edition', undefined, messages);
  assert.equal(selected.query, 'кролики'); assert.equal(selected.scope.outlinePath, f.outline.path);
  assert.deepEqual(messages.map(m => m.content), ['scoped', 'new']); assert.equal(p.libraryCursor, null);
});

test('a captured book identity survives a metadata change before routing', async () => {
  const logger = { debug() {}, info() {}, warn() {} };
  const C = methodClass('chat/ChatView.ts', 'ChatView', ['buildSystemMessageForSend'], {
    ...books, DebugLogger: { chat: logger }, resolveIntent: () => ({ kind: 'none' }), resetSession: () => ({}),
  });
  const f = fixture(), raw = `кролики в [[${f.outline.path}]]`, selected = books.resolveBookQueryFromApp(f.app, raw);
  f.files.delete(f.outline.path);
  const p = new C(); p.app = f.app; p.makeIntentCtx = () => ({}); p.lastRoutedSources = [];
  let scope; p.buildSystemMessage = async (_q, _signal, value) => { scope = value; return { role: 'system', content: 'scoped' }; };
  await p.buildSystemMessageForSend(raw, undefined, [{ role: 'user', content: raw }], undefined, selected);
  assert.equal(scope.outlinePath, f.outline.path);
});

test('book button keeps the draft topic, shows the book as a chip and replaces a previous source', () => {
  const C = methodClass('chat/ChatView.ts', 'ChatView', ['prepareBookSearch', 'applyBookScope'], { ...books, Notice: class {} });
  const f = fixture(), p = new C(); p.app = f.app; p.guardBusy = () => false;
  let caret, chips = 0; p.renderBookScopeChip = () => { chips++; };
  p.inputTextArea = { value: 'кролики', dispatchEvent() {}, focus() {}, setSelectionRange: a => { caret = a; } };
  p.prepareBookSearch(f.outline.path, 'Book');
  // The draft stays clean; the book lives in the chip state.
  assert.equal(p.inputTextArea.value, 'кролики'); assert.equal(caret, 'кролики'.length);
  assert.deepEqual(p.bookScope, { path: f.outline.path, name: 'Book' }); assert.equal(chips, 1);
  // A source typed into the draft is dropped when another book is chosen.
  p.inputTextArea.value = `кролики в [[${f.outline.path}]]`;
  p.prepareBookSearch(f.translation.path, 'Other');
  assert.equal(p.inputTextArea.value, 'кролики'); assert.equal(p.bookScope.path, f.translation.path);
  // Empty draft: caret at 0.
  p.inputTextArea.value = ''; p.prepareBookSearch(f.outline.path, 'Book');
  assert.equal(caret, 0);
  // Send-time: the chip's book is appended exactly once and resolves back to the topic.
  const sent = p.applyBookScope('кролики', false);
  assert.equal(sent, `кролики в [[${f.outline.path}]]`);
  assert.equal(books.resolveBookQueryFromApp(f.app, sent).query, 'кролики');
  // An explicit source in the text, a retry or a synthetic navigation message wins over the chip.
  p.bookScope = { path: f.outline.path, name: 'Book' };
  const explicit = `кролики в [[${f.translation.path}]]`;
  assert.equal(p.applyBookScope(explicit, false), explicit);
  assert.equal(p.applyBookScope('кролики', true), 'кролики');
  p.bookScope = null; assert.equal(p.applyBookScope('кролики', false), 'кролики');
});

test('linear vocabulary build can read the exact selected translation even outside the index map', async () => {
  const C = methodClass('library/BodySearch.ts', 'TranslationIndex', ['buildFileTermsForCandidates'],
    { ...u, DebugLogger, TFile, internToken: (_m, t) => t });
  const p = new C(), selected = new TFile('outside/selected.md'); const reads = [];
  Object.assign(p, { fileTermsGen: 1, fileTermsCache: new Map(), fileHashes: new Map(), tokenVocabulary: new Map(),
    getAllTransPaths: () => ['other.translations.md'], app: { vault: {
      getAbstractFileByPath: path => path === selected.path ? selected : undefined,
      cachedRead: async file => { reads.push(file.path); return 'rabbits'; },
    } }, parsePages: () => new Map([[1, { ru: 'rabbits', en: '' }]]) });
  await p.buildFileTermsForCandidates([concept('rabbit')], 100, ['selected'], undefined, [selected.path]);
  assert.deepEqual(reads, [selected.path]); assert.ok(p.fileTermsCache.has(selected.path));
});

test('linear search checks only the selected file even when it is absent from the map', async () => {
  const score = load('library/BodySearchScoring'), chapter = load('library/ChapterSearch');
  const C = methodClass('library/BodySearch.ts', 'TranslationIndex',
    ['findRareTerms', 'scoreMatch', 'scoreFilesFromTermsCache', 'hashConcepts'],
    { ...u, ...score, ...chapter, DebugLogger, pickLinearSource: () => 'L1' });
  const p = new C(), seen = [];
  Object.assign(p, { queryCache: new Map(), fileTermsGen: 1, MAX_QUERY_CACHE: 32,
    fileTermsCache: new Map([['other.translations.md', new Set(['rabbits'])]]),
    getAllTransPaths: () => ['other.translations.md'], getBodySearchCache: () => null,
    buildFileTermsForCandidates: async (_concepts, _budget, _scope, _execution, exact) => {
      assert.deepEqual(exact, ['chosen.md']); p.fileTermsCache.set('chosen.md', new Set(['rabbits']));
    },
    parseFile: async path => { seen.push(path); return { pdfPath: 'book.pdf', pages: new Map([[1, { ru: '', en: 'rabbits' }]]) }; },
  });
  const result = await p.findRareTerms([concept('rabbits')], { exactScopeFiles: ['chosen.md'], fullScan: true, minConcepts: 1 });
  assert.deepEqual(seen, ['chosen.md']); assert.equal(result[0].transFilePath, 'chosen.md');
  assert.notEqual(p.hashConcepts([concept('rabbits')], { exactScopeFiles: ['chosen.md'] }),
    p.hashConcepts([concept('rabbits')], { exactScopeFiles: ['other.translations.md'] }));
});

test('book-name metadata is reused until a vault change invalidates it',()=>{
 const {bookCandidates,invalidateBookNames}=require('./runtime.cjs').load('library/BookSearch');
 let reads=0,alias='Atlas';
 const app={vault:{getMarkdownFiles:()=>[{path:'Library/Book.md',basename:'Book'}]},metadataCache:{getFileCache:()=>{reads++;return {frontmatter:{alias}};}}};
 invalidateBookNames(app);
 assert.deepEqual(bookCandidates(app)[0].aliases,['Atlas']);
 assert.deepEqual(bookCandidates(app)[0].aliases,['Atlas']);assert.equal(reads,1);
 alias='New';invalidateBookNames(app);
 assert.deepEqual(bookCandidates(app)[0].aliases,['New']);assert.equal(reads,2);
});

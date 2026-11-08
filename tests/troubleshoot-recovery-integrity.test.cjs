const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, methodClass, DebugLogger, TFile } = require('./runtime.cjs');
const { verifyCandidatePages } = load('library/CandidatePageProof');
const { buildSearchPlan, planMatchesConcepts } = load('library/LibrarySearchPlanner');
const { getSubsubjectAliases } = load('library/LibraryAliasDictionary');
const { searchAliasCount } = load('TextUtils');

const concepts = [
  { source: 'erythropoietin', terms: ['erythropoietin'], synonyms: [], class: 'drug', isMain: true },
  { source: 'anemia', terms: ['anemia'], synonyms: [], class: 'nosology', isMain: true },
];
function candidate(path = 'outline.md') {
  return { filePath: path, heading: 'Erythropoietin', headingRaw: 'Erythropoietin [[Book.pdf#page=10]]',
    queryEvidence: 'topic', retrievalQuality: { status: 'partial' } };
}
function hostFor(read) {
  const pdf = new TFile('Book.pdf'), file = new TFile('Book.translations.md');
  const host = { app: { vault: { getAbstractFileByPath: p => p === file.path ? file : p === pdf.path ? pdf : null, on() {} } },
    resolvePdfFileCached: () => pdf, headingForExtraction: h => h,
    pdfHelper: { findTranslationFile: async () => file, getTranslationForPages: read } };
  return { host, file };
}

test('bounded candidate verification keeps the outline anchor even with three index hints', async () => {
  const reads = [], { host, file } = hostFor(async (_f, pages) => {
    reads.push(pages); return new Map(pages.map(p => [p, p === 10 ? 'Erythropoietin anemia.' : 'Unrelated text.']));
  });
  const c = candidate(); c.indexPageHints = { translationPath: file.path, from: 10, to: 20, pages: [11, 12, 13] };
  await verifyCandidatePages(host, [c], concepts, {});
  assert.deepEqual(reads, [[11, 12, 10]]);
  assert.equal(c.resolvedPageProof.page, 10);
});

test('bibliography and index pages cannot become original-query page proof', async () => {
  for (const text of [
    'References\nErythropoietin anemia 2010 2011 2012 2013 2014 2015 2016 2017',
    ['Erythropoietin anemia 12', ...Array.from({ length: 21 }, (_, i) => `Index entry ${i + 10}`)].join('\n'),
  ]) {
    const { host } = hostFor(async (_f, pages) => new Map(pages.map(p => [p, text])));
    const c = candidate(); await verifyCandidatePages(host, [c], concepts, {});
    assert.equal(c.resolvedPageProof, undefined);
    assert.notEqual(c.retrievalQuality.status, 'direct');
  }
});

test('unresolvable candidates do not consume the three actual page-read budget', async () => {
  const { host } = hostFor(async (_f, pages) => new Map(pages.map(p => [p, 'Erythropoietin anemia.'])));
  const resolve = host.resolvePdfFileCached;
  host.resolvePdfFileCached = (link, path) => path === 'usable.md' ? resolve(link, path) : null;
  const rows = ['missing1.md', 'missing2.md', 'missing3.md', 'usable.md'].map(candidate);
  await verifyCandidatePages(host, rows, concepts, {});
  assert.equal(rows[3].resolvedPageProof.page, 10);
});

test('a plan is not reused when synonym or implicitness changes', () => {
  const original = [{ ...concepts[0], synonyms: ['epoetin'] }];
  const plan = buildSearchPlan(original, null);
  assert.equal(planMatchesConcepts(plan, [{ ...original[0], synonyms: ['other'] }]), false);
  assert.equal(planMatchesConcepts(plan, [{ ...original[0], isImplicit: true }]), false);
});

test('American and British morphological forms are searchable as the requested aspect', () => {
  const aliases = getSubsubjectAliases('морфология');
  for (const text of ['Morphologic Grading', 'Morphological Features'])
    assert.ok(aliases.some(alias => searchAliasCount(text, alias, [], 1) > 0), text);
});

test('resolved chapter citation points to the page actually selected', async () => {
  const { extractSpeciesMentioned } = load('library/LibraryScoring');
  const C = methodClass('library/LibraryShelfAssembly.ts', 'LibraryShelfAssembly', ['resolvePdfAndAlternatives'],
    { DebugLogger, extractSpeciesMentioned });
  const s = new C(); s.host = { extractPdfLink: async () => ({ linktext: 'Book.pdf', page: 10, raw: '[[Book.pdf#page=10]]' }),
    makeCiteWithAlias: (p, page) => `[[${p}#page=${page}]]` };
  s.resolveChapterRelevantPages = async () => ({ pickedPages: [12, 15], text: '[стр. 12]\nAnemia\n\n[стр. 15]\nMore text' });
  const bundle = { hits: [], alternatives: [], source: 'none' };
  await s.resolvePdfAndAlternatives([{ filePath: 'book.md', noteName: 'Book', heading: 'Anemia', headingRaw: 'Anemia', score: 1 }],
    [], true, [], bundle);
  assert.equal(bundle.hits[0].pdfPage, 12);
  assert.equal(bundle.hits[0].rawCite, '[[Book.pdf#page=12]]');
});

test('multi-page PDF context cites every excerpt at its own page', () => {
  const C = methodClass('library/LibraryChapterSummary.ts', 'LibraryChapterSummary', ['asGroundingText']);
  const s = new C(); s.host = { DEFAULT_MAX_CHARS: 10000, makeCiteWithAlias: (p, page) => `[[${p}#page=${page}]]` };
  const text = s.asGroundingText({ source: 'library', hits: [{ heading: 'Chapter', filePath: 'book.md', source: 'pdf',
    pdfName: 'Book.pdf', pdfPage: 12, text: '[стр. 12]\nFirst page\n\n[стр. 15]\nSecond page' }] });
  assert.match(text, /\[\[Book\.pdf#page=12\]\]:\nFirst page/);
  assert.match(text, /\[\[Book\.pdf#page=15\]\]:\nSecond page/);
});

test('diagnostic sizing does not discard a result whose note has circular references', async () => {
  const C = methodClass('main.ts', 'NoteAIAssistantPlugin', ['resolveLibraryVariable'], {
    TFile, Notice: class {}, getSafeLibraryContextChars: (_p, n) => n, getContextWindow: () => 100000,
  });
  const p = new C(); p.settings = { apiProvider: 'test', libraryContextMaxChars: 10000 };
  const note = { basename: 'note' }; note.self = note;
  p.libraryRetriever = { gather: async () => ({ note, source: 'library', hits: [{ text: 'answer' }] }),
    asGroundingText: () => 'answer' };
  const result = await p.resolveLibraryVariable('query', null);
  assert.equal(result.text, 'answer');
});

test('a heading with no related source passage cannot become a verified answer', () => {
  const q = load('library/RetrievalQuality'), req = q.searchRequirements(concepts);
  for (const text of ['', 'Completely unrelated surgery.']) {
    const result = q.assessRetrieval('Erythropoietin anemia', text, req);
    assert.notEqual(result.status, 'direct');
    assert.equal(result.reason, 'heading-only');
  }
});

test('a different undelivered page cannot certify an unrelated hit', () => {
  const q = load('library/RetrievalQuality');
  const hit = { filePath: 'book.md', noteName: 'Book', heading: 'Other', text: 'Completely unrelated surgery.',
    source: 'pdf', pdfName: 'Book.pdf', pdfPage: 44,
    proximityContext: { pages: [{ page: 1, text: 'Erythropoietin anemia' }], chapter: { from: 1, to: 44, verified: true } } };
  const bundle = q.validateSearchBundle({ hits: [hit], source: 'library' }, concepts, {});
  assert.equal(bundle.hits.length, 0);
  assert.notEqual(hit.retrievalQuality.status, 'direct');
});

test('chapter-wide proof remains usable when its separately cited pages are actually delivered', () => {
  const q = load('library/RetrievalQuality');
  const context = { pages: [{ page: 1, text: 'Erythropoietin' }, { page: 2, text: 'Anemia' }],
    chapter: { from: 1, to: 2, verified: true } };
  const hits = context.pages.map(p => ({ filePath: 'book.md', noteName: 'Book', heading: 'Treatment',
    text: p.text, source: 'pdf', pdfName: 'Book.pdf', pdfPage: p.page, proximityContext: context }));
  const bundle = q.validateSearchBundle({ hits, source: 'library' }, concepts, {});
  assert.equal(bundle.hits.length, 2);
  assert.ok(bundle.hits.every(h => h.retrievalQuality.status === 'direct'));
});

test('an anatomical site mentioned only as a comparison is not proof of the primary topic', () => {
  const q = load('library/RetrievalQuality');
  const cs = [
    { source: 'меланома', terms: ['меланома', 'melanoma'], synonyms: [], class: 'nosology', isMain: true },
    { source: 'кожи', terms: ['кожи', 'кожных', 'skin', 'cutaneous'], synonyms: [], class: 'anatomy', isMain: false },
  ];
  const req = q.searchRequirements(cs);
  const text = 'Оральная меланома агрессивна. Прогноз менее благоприятен, чем при кожных новообразованиях.';
  const result = q.assessRetrieval('Oral melanoma', text, req, 'меланома кожи прогноз');
  assert.equal(result.status, 'partial');
  assert.ok(result.missing.includes('кожи'));
  assert.equal(q.assessRetrieval('Cutaneous melanoma', 'Cutaneous melanoma differs from oral melanoma.', req).status, 'direct');
  assert.equal(q.assessRetrieval('Oral melanoma', text, req, 'сравнить оральную меланому и меланому кожи').status, 'direct');
});

test('a page rejected by the output gate cannot continue proving another page', () => {
  const q = load('library/RetrievalQuality');
  const context = { pages: [{ page: 1, text: 'Erythropoietin' }, { page: 2, text: 'Anemia' }],
    chapter: { from: 1, to: 2, verified: true } };
  const hits = context.pages.map(p => ({ filePath: 'book.md', noteName: 'Book', heading: 'Treatment',
    text: p.text, source: 'pdf', pdfName: 'Book.pdf', pdfPage: p.page }));
  hits[0].proximityContext = context;
  const result = q.validateSearchBundle({ hits, source: 'library' }, concepts, {});
  assert.equal(result.hits.length, 0);
});

test('cancelled source resolution neither opens more candidates nor changes the result', async () => {
  const { SearchExecution, isSearchCancelled } = load('library/SearchExecution');
  const C = methodClass('library/LibraryShelfAssembly.ts', 'LibraryShelfAssembly', ['resolvePdfAndAlternatives'],
    { DebugLogger, extractSpeciesMentioned: () => new Set() });
  let release, entered, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const s = new C(); s.host = { extractPdfLink: async () => { calls++; entered(); await gate; return null; } };
  const qs = { execution: new SearchExecution() }, result = { hits: [], alternatives: [], source: 'none' };
  const rows = [candidate('a.md'), candidate('b.md')];
  const task = s.resolvePdfAndAlternatives(rows, [], true, [], result, [], qs);
  await started; qs.execution.cancel(); await assert.rejects(task, isSearchCancelled); release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); assert.deepEqual(result.hits, []); assert.deepEqual(result.alternatives, []);
});

test('a file-only library request forwards the exact file, even with duplicate basenames', async () => {
  const C = methodClass('main.ts', 'NoteAIAssistantPlugin', ['resolveLibraryVariable'], {
    TFile, Notice: class {}, getSafeLibraryContextChars: (_p, n) => n, getContextWindow: () => 100000,
  });
  const p = new C(), note = new TFile('folder-two/same.md');
  p.settings = { apiProvider:'test', libraryContextMaxChars:10000 };
  p.libraryRetriever = { gather: async (input) => { assert.equal(input,note); return {note,source:'none',hits:[]}; },
    asGroundingText: () => '' };
  await p.resolveLibraryVariable('', note);
});

test('query intake uses the passed file rather than resolving another matching basename', async () => {
  const C = methodClass('library/LibraryQueryIntake.ts', 'LibraryQueryIntake', ['resolveGatherInput'], { TFile, DebugLogger });
  const p = new C(), note = new TFile('folder-two/same.md'); let read;
  p.host = { DEFAULT_MAX_HITS:5, resolveNote: () => assert.fail('basename lookup must not run'),
    readTags: file => {read = file; return [];}, readAliases: () => [],
    loadTranslationsFile: () => {throw Error('stop after input resolution');} };
  await assert.rejects(p.resolveGatherInput('same', {resolvedInputNote:note}, {}), /stop after input resolution/);
  assert.equal(read,note);
});

test('independent incomplete-search causes survive merging and resolve separately', () => {
  const {mergeSearchIncomplete, removeIncompleteReasons, searchIncompleteDetails} = load('library/SearchIncomplete');
  const timeout = {reason:'provider-timeout',total:1,remaining:1};
  const linear = {reason:'linear-files',total:200,remaining:180};
  const both = mergeSearchIncomplete(timeout, linear);
  assert.deepEqual(searchIncompleteDetails(both), [timeout,linear]);
  assert.deepEqual(removeIncompleteReasons(both,['linear-files']),timeout);
  assert.deepEqual(removeIncompleteReasons(both,['provider-timeout']),linear);
  const Summary = methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['asGroundingText']);
  const summary=new Summary(); summary.host={DEFAULT_MAX_CHARS:10000,makeCiteWithAlias:(p,n)=>`${p}#${n}`};
  const text=summary.asGroundingText({hits:[{heading:'A',text:'Evidence',source:'pdf',pdfName:'a.pdf',pdfPage:1}],source:'library',searchIncomplete:both});
  assert.match(text,/оглавлениям не ответил вовремя/); assert.match(text,/проверены не все доступные файлы/);
});

test('a multiword alias and its contained word cannot reuse one occurrence for separate concepts', () => {
  const q=load('library/RetrievalQuality');
  const req=q.searchRequirements([
    {source:'condition',terms:['urinary retention'],class:'nosology',isMain:true,synonyms:[]},
    {source:'independent retention',terms:['retention'],class:'generic',isMain:false,synonyms:[]},
  ]);
  assert.notEqual(q.assessRetrieval('Clinical topic','urinary retention',req).status,'direct');
  assert.notEqual(q.assessRetrieval('Clinical topic','urinary-retention',req).status,'direct');
  assert.equal(q.assessRetrieval('Clinical topic','urinary retention and retention',req).status,'direct');
  const derived=q.searchRequirements([{source:'острая задержка мочи',terms:['acute urinary retention'],class:'nosology',isMain:true,synonyms:[]}]);
  assert.equal(q.assessRetrieval('Clinical topic','acute urinary retention',derived).status,'direct');
});

test('an unrelated body cannot be confirmed by a title even when no concept is marked main', () => {
 const q=load('library/RetrievalQuality');
 const req=q.searchRequirements([{source:'topic',terms:['topic'],class:'generic',isMain:false,synonyms:[]}]);
 assert.notEqual(q.assessRetrieval('Topic','Unrelated material.',req).status,'direct');
});

test('failed PDF verification records unavailable evidence alongside a provider timeout',async()=>{
 const {host}=hostFor(async()=>{throw Error('overlay unavailable');}), c=candidate();
 const qs={searchIncomplete:{reason:'provider-timeout',total:1,remaining:1}};
 await verifyCandidatePages(host,[c],concepts,qs);
 assert.equal(c.resolvedPageProof,undefined);
 assert.deepEqual(load('library/SearchIncomplete').searchIncompleteDetails(qs.searchIncomplete).map(x=>x.reason),['provider-timeout','translation-error']);
});

test('collision spans use the same boundaries and inflections as alias matching', () => {
 const {searchAliasCount,searchAliasSpans}=load('TextUtils');
 for (const [text,alias,abbr] of [
  ['urinary retention and retention','retention',[]],
  ['Увеличены лимфатические узлы','лимфатический узел',[]],
  ['CT and CAT','CT',['CT']],
  ['urinary. retention','urinary retention',[]],
 ]) {
  const spans=searchAliasSpans(text,alias,abbr);
  assert.equal(spans.length,searchAliasCount(text,alias,abbr,64),`${text} / ${alias}`);
  for (const [start,end] of spans) assert.ok(searchAliasCount(text.slice(start,end),alias,abbr,1));
 }
});

test('companion uses its own cancellation channel and the exact active file', async () => {
 const C=methodClass('chat/CompanionService.ts','CompanionService',['gatherLibraryFact'],{TFile});
 const p=new C(),file=new TFile('folder/same.md');
 p.plugin={libraryRetriever:{available:()=>true,gather:async(input,opts)=>{
  assert.equal(input,file);assert.equal(opts.cancellationKey,'companion');return {hits:[]};
 }}};
 assert.equal(await p.gatherLibraryFact(file),null);
});

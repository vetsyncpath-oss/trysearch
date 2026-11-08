const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, planner, load, DebugLogger, u, score } = require('./runtime.cjs');
const chapter = load('library/ChapterSearch');
const concept = { source: 'needle', terms: ['needle'], class: 'nosology', isMain: true, weight: 1, synonyms: [] };

function index() {
 const C = methodClass('library/BodySearch.ts', 'TranslationIndex', ['findRareTerms', 'scoreMatch', 'scoreFilesFromTermsCache', 'hashConcepts'],
  { ...u, ...score, ...chapter, ...planner, DebugLogger, pickLinearSource: () => 'L1', LINEAR_L1_MAX_FILES_DEFAULT: 60 });
 const obj = new C(), paths = ['a.md', 'b.md'], reads = [];
 Object.assign(obj, { plugin: { settings: {} }, queryCache: new Map(), fileTermsGen: 0, MAX_QUERY_CACHE: 50,
  fileTermsCache: new Map(paths.map(path => [path, new Set(['needle'])])), getBodySearchCache: () => null,
  getAllTransPaths: () => paths, buildFileTermsForCandidates: async () => {},
  parseFile: async path => { reads.push(path); return { pdfPath: path + '.pdf', pages: new Map([[1, { ru: 'needle', en: '' }]]) }; } });
 return { obj, reads };
}

test('incomplete linear waves reuse completed files and still search newly admitted files', async () => {
 const { obj, reads } = index(), memo = new Map(), reports = [];
 const opts = { minConcepts: 1, forceLinear: true, linearScanMemo: memo, onIncomplete: r => reports.push(r) };
 const first = await obj.findRareTerms([concept], { ...opts, maxFilesToScan: 1 });
 first[0].score = 999; first[0].perConcept[0] = false;
 const second = await obj.findRareTerms([concept], { ...opts, maxFilesToScan: 2 });
 assert.deepEqual(reads, ['a.md', 'b.md']);
 assert.deepEqual(second.map(m => m.transFilePath), ['a.md', 'b.md']);
 assert.notEqual(second[0].score, 999); assert.deepEqual(second[0].perConcept, [true]);
 assert.ok(reports.some(r => r.remaining === 1));
});

test('memo does not reuse evidence across source generation or changed matching policy', async () => {
 const { obj, reads } = index(), memo = new Map();
 const opts = { minConcepts: 1, forceLinear: true, linearScanMemo: memo, maxFilesToScan: 1 };
 await obj.findRareTerms([concept], opts);
 await obj.findRareTerms([concept], { ...opts, referencesPolicy: 'badge' });
 obj.fileTermsGen++;
 await obj.findRareTerms([concept], opts);
 assert.deepEqual(reads, ['a.md', 'a.md', 'a.md']);
});

test('a full background wave reuses files checked by the bounded foreground pass', async () => {
 const { obj, reads } = index(), memo = new Map();
 const opts = { minConcepts: 1, forceLinear: true, linearScanMemo: memo };
 await obj.findRareTerms([concept], { ...opts, maxFilesToScan: 1 });
 const result = await obj.findRareTerms([concept], { ...opts, fullScan: true, scopeFiles: ['a.md', 'b.md'] });
 assert.deepEqual(reads, ['a.md', 'b.md']);
 assert.deepEqual(result.map(m => m.transFilePath), ['a.md', 'b.md']);
});

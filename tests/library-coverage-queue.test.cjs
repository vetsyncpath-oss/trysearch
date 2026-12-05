const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./runtime.cjs');

const { SearchExecution } = load('library/SearchExecution');
const { LibraryExtendedPass } = load('library/LibraryExtendedPass');
const concept = { source: 'острая задержка мочи', terms: ['острая задержка мочи', 'задержка мочи'], class: 'nosology', isMain: true };
const paths = Array.from({ length: 45 }, (_, i) => `book-${i}.translations.md`);

function fixture() {
    const calls = [], progressEvents = [];
    const cursor = { shelf: [], cursorId: 'cursor', searchCoverage: { status: 'running', filesFinished: 0, filesTotal: 0, bodyUnavailable: 0 } };
    const bundle = { source: 'library', cursor };
    const qs = { se: { deferredDomainRound2: true }, execution: new SearchExecution(), resolvedConcepts: [concept] };
    let remaining = 4;
    const host = {
        translationIndex: { getAllTransPathsSync: () => paths },
        intake: { detectDomainsFromConcepts: () => ['nephrology'] },
        bodyContour: { searchDomainShelfEntries: async (concepts, opts, terms, state, selected, exhaustive) => {
            calls.push(['body', selected]);
            assert.equal(exhaustive, true);
            return [];
        } },
        expansionReadyCallbacks: new Set([(cursor, n, shelfChanged) => {
            if (shelfChanged === false) progressEvents.push({ ...cursor.searchCoverage });
            else calls.push(['published', n]);
        }]),
    };
    const pass = new LibraryExtendedPass(host);
    pass.resolveDomainScope = async () => {
        calls.push(['domain']);
        return { scopeTransPaths: new Set(paths.slice(-2)) };
    };
    pass.runDeferredExtendedPass = async () => {
        calls.push(['parent']);
        remaining--;
        qs.parentBodyContinuation = { hasPending: () => remaining > 0 };
        return 0;
    };
    const ctx = { concepts: [concept], opts: {}, scoreTokens: [], qs, minHits: 1 };
    return { calls, progressEvents, cursor, bundle, qs, pass, ctx, host };
}

test('an early text batch runs before domain resolution and the whole corpus is covered', async () => {
    const f = fixture();
    f.cursor.shelf.push({ outlinePath: 'first.md', heading: 'First', retrievalQuality: { status: 'direct' } });
    await f.pass.runLibraryCoverage(f.ctx, f.bundle, f.cursor, true);
    assert.deepEqual(f.calls.map(([lane]) => lane), ['body', 'body', 'parent', 'domain', 'body', 'parent', 'body', 'parent', 'parent']);
    const files = f.calls.filter(([lane]) => lane === 'body').flatMap(([, batch]) => batch);
    assert.deepEqual(files.slice(0, 6), paths.slice(0, 6));
    assert.deepEqual(files.slice(6, 8), paths.slice(-2));
    assert.equal(files.length, paths.length);
    assert.equal(new Set(files).size, paths.length);
    assert.deepEqual(f.cursor.searchCoverage, {
        status: 'complete', filesFinished: 45, filesTotal: 45, bodyUnavailable: 0, parentRemaining: 0,
    });
    assert.deepEqual([...new Set(f.progressEvents.map(event => event.filesFinished))], [0, 3, 6, 26, 45]);
    assert.deepEqual(f.progressEvents.at(-1), f.cursor.searchCoverage);
});

test('a failed batch leaves coverage partial and later files still run', async () => {
    const f = fixture();
    const work = f.host.bodyContour.searchDomainShelfEntries;
    f.host.bodyContour.searchDomainShelfEntries = (...args) =>
        f.calls.length === 0 ? (f.calls.push(['failed']), Promise.reject(Error('read failed'))) : work(...args);
    await f.pass.runLibraryCoverage(f.ctx, f.bundle, f.cursor, false);
    assert.deepEqual(f.calls.map(([lane]) => lane), ['failed', 'body', 'domain', 'body', 'body']);
    assert.equal(f.cursor.searchCoverage.bodyUnavailable, 3);
    assert.equal(f.cursor.searchCoverage.status, 'partial');
    assert.ok(f.progressEvents.some(event => event.filesFinished === 3 && event.bodyUnavailable === 3));
    assert.deepEqual(f.progressEvents.at(-1), f.cursor.searchCoverage);
});

test('replacing a cursor during the body batch prevents publication and further reads', async () => {
    const f = fixture();
    f.host.bodyContour.searchDomainShelfEntries = async () => {
        f.calls.push(['read']);
        f.bundle.cursor = { shelf: [] };
        return [];
    };
    await f.pass.runLibraryCoverage(f.ctx, f.bundle, f.cursor, true);
    assert.deepEqual(f.calls, [['read']]);
    assert.equal(f.progressEvents.length, 1);
    assert.equal(f.progressEvents[0].filesFinished, 0);
    assert.equal(f.cursor.searchCoverage.status, 'cancelled');
});

test('explicit book and library-only modes never schedule global coverage', () => {
    const f = fixture();
    assert.equal(f.pass.maybeLaunchLibraryCoverage(f.qs, f.bundle, { forceBook: 'known.md' }), false);
    assert.equal(f.pass.maybeLaunchLibraryCoverage(f.qs, f.bundle, { forceLibraryMode: true }), false);
});

test('a later translation adds a subject-backed partial chapter even with a direct primary hit', async () => {
    const f = fixture();
    const primary = { outlinePath: 'first.md', heading: 'Первый результат', retrievalQuality: { status: 'direct' }, score: 100 };
    f.cursor.shelf.push(primary);
    f.cursor.currentIndex = 0;
    f.host.shelfAssembly = { preResolveShelfTranslations: async () => {} };
    const partial = {
        outlinePath: 'later.md', heading: 'Нарушения мочеиспускания', score: 40,
        retrievalQuality: {
            status: 'partial', reason: 'missing-required-concepts',
            matched: ['острая задержка мочи'], missing: ['острый'], weak: [],
        },
    };
    f.host.bodyContour.searchDomainShelfEntries = async (_concepts, _opts, _terms, _qs, selected) =>
        selected.includes(paths[20]) ? [partial] : [];
    await f.pass.runLibraryCoverage(f.ctx, f.bundle, f.cursor, false);
    assert.deepEqual(f.cursor.shelf.map(r => r.outlinePath), ['first.md', 'later.md']);
    assert.equal(f.cursor.shelf[f.cursor.currentIndex], primary);
    assert.ok(f.calls.some(([event, amount]) => event === 'published' && amount === 1));
});


test('the foreground returns before coverage starts and the first batch can populate the shelf', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    f.qs.execution = new SearchExecution(undefined, Infinity);
    f.qs.extendedPassTried = true;
    f.host.shelfAssembly = { preResolveShelfTranslations: async () => {} };
    let published;
    const firstAddition = new Promise(resolve => { published = resolve; });
    f.host.expansionReadyCallbacks.add((_cursor, count) => { if (count) published(f.cursor.searchCoverage.filesFinished); });
    f.host.bodyContour.searchDomainShelfEntries = async (_concepts, _opts, _terms, _qs, selected) => {
        f.calls.push(['body', selected]);
        return [{ outlinePath: 'early.md', heading: 'Задержка мочи', score: 40,
            retrievalQuality: { status: 'direct', matched: [concept.source] } }];
    };
    assert.equal(f.pass.maybeLaunchLibraryCoverage(f.qs, f.bundle, {}), true);
    assert.deepEqual(f.calls, []);
    t.mock.timers.tick(0);
    assert.equal(await firstAddition, 3);
    assert.deepEqual(f.calls.map(([lane]) => lane), ['body', 'published']);
    f.qs.execution.cancel();
});

test('cancellation before the first turn keeps coverage from opening files', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture();
    const events = [];
    f.qs.execution.diagnostics = { record: (stage, data) => events.push([stage, data.status]) };
    assert.equal(f.pass.maybeLaunchLibraryCoverage(f.qs, f.bundle, {}), true);
    f.qs.execution.cancel();
    t.mock.timers.tick(0);
    assert.deepEqual(f.calls, []);
    assert.equal(f.cursor.searchCoverage.status, 'cancelled');
    assert.deepEqual(events, [['coverage.terminal', 'cancelled']]);
});

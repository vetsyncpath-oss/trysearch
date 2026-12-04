const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, methodClass } = require('./runtime.cjs');
const { SearchDiagnosticsStore } = load('library/SearchDiagnostics');
const { SearchExecution } = load('library/SearchExecution');

test('many repeated checkpoints preserve first, latest and exact aggregate counts', () => {
    const store = new SearchDiagnosticsStore();
    const foreground = new SearchExecution();
    foreground.diagnostics = store.start(foreground.requestId, 'аденома', {}, foreground.signal);
    const background = foreground.forkBackground(() => false);
    for (let i = 0; i < 6000; i++) {
        background.diagnostics.record('parents.batch', { batch: i }, { checkedPages: 8 });
    }
    background.diagnostics.record('shelf.publication', { newRows: 1 }, { newRows: 1 });
    foreground.cancel();
    const run = store.snapshot().searches[0];
    assert.deepEqual(run.checkpoints.map(stage => stage.stage), ['parents.batch', 'shelf.publication', 'request.cancelled']);
    assert.equal(run.checkpoints[0].first.data.batch, 0);
    assert.equal(run.checkpoints[0].latest.data.batch, 5999);
    assert.equal(run.checkpoints[0].occurrences, 6000);
    assert.equal(run.checkpoints[0].totals.checkedPages, 48000);
    assert.ok(JSON.stringify(run).length < 1600);
});

test('the export command saves JSON while processing is still active', async () => {
    const store = new SearchDiagnosticsStore();
    const active = new SearchExecution();
    store.start(active.requestId, 'поисковый запрос', {}, active.signal).record('query.plan', { driver: 'запрос' });
    const Plugin = methodClass('main.ts', 'NoteAIAssistantPlugin', ['registerDebugCommands'], {
        registerPluginDebugCommands() {}, Notice: class {},
    });
    const plugin = new Plugin();
    const exports = [];
    let command;
    plugin.libraryRetriever = { getSearchDiagnostics: () => store.snapshot() };
    plugin.app = { vault: { create: async (path, text) => exports.push({ path, report: JSON.parse(text) }) } };
    plugin.manifest = { version: 'fixture' };
    plugin.addCommand = value => { command = value; };
    plugin.registerDebugCommands();
    assert.equal(command.name, 'Librarian: Export search diagnostics');
    await command.callback();
    assert.match(exports[0].path, /^trysearch-diagnostics-.+\.json$/);
    assert.equal(exports[0].report.pluginVersion, 'fixture');
    assert.equal(exports[0].report.searches[0].foreground, null);
    assert.equal(exports[0].report.searches[0].checkpoints[0].first.data.driver, 'запрос');
});


test('candidate tracking keeps the first disposition and the latest proof without dumping untracked rows', () => {
    const store = new SearchDiagnosticsStore();
    const signal = new AbortController().signal;
    const diagnostics = store.start(42, 'аденома гепатоидной железы', {}, signal);
    diagnostics.watchCandidate('a', { stage: 'related.queue', path: 'withrow.md', heading: 'Perianal Gland Tumors' });
    for (let attempt = 0; attempt < 500; attempt++) {
        diagnostics.recordCandidate('a', { stage: 'parent.proof', status: attempt === 499 ? 'confirmed' : 'pending' });
        diagnostics.recordCandidate('untracked', { stage: 'parent.proof', status: 'not-found' });
        diagnostics.watchCandidate('other-' + attempt, { stage: 'related.queue', path: 'book.md', heading: 'Other' });
    }
    const search = store.snapshot().searches[0];
    assert.equal(search.trackedCandidates.length, 24);
    assert.equal(search.ignoredCandidateRegistrations, 477);
    const [queued, proof] = search.trackedCandidates[0].checkpoints;
    assert.equal(queued.stage, 'related.queue');
    assert.equal(proof.first.data.status, 'pending');
    assert.equal(proof.latest.data.status, 'confirmed');
    assert.equal(proof.occurrences, 500);
});

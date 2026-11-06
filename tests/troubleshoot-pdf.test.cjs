const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), ts = require('typescript');
const { load, TFile, DebugLogger } = require('./runtime.cjs');
DebugLogger.pdf = DebugLogger.lib;
const { buildChromeIndex, isPageChrome } = load('pdf/PdfOverlayProcessing');
const { getCurrentVisiblePageFromDom } = load('pdf/PdfViewportDetection');
const { StaleTranslationDocumentError } = load('pdf/TranslationDocumentStore');
const settings = { chromeLEdge: 0.93, chromeTTop: 0.10, chromeTBottom: 0.85 };
const overlay = (text, t, l = 0.2) => ({ text, r: { t, l } });

test('chapter titles in the page body survive chrome heuristics', () => {
    for (const title of ['ГЛАВА 3 Лечение', 'CHAPTER 3 Therapy', 'ГЛАВА 3']) {
        assert.equal(isPageChrome(overlay(title, 0.5), title, settings), false);
    }
    // A title near the top is not a running header solely due to its prefix.
    assert.equal(isPageChrome(overlay('ГЛАВА 3 Лечение', 0.02), 'ГЛАВА 3 Лечение', settings), false);
    assert.equal(isPageChrome({ text: 'CHAPTER 3' }, 'CHAPTER 3', settings), false);
});

test('cross-page chrome retains its position and never erases body text', () => {
    const parsed = { pageOverlays: { 1: [overlay('Лечение', .02)], 2: [overlay('Лечение', .02)], 3: [overlay('Лечение', .02)] } };
    const index = buildChromeIndex('book.md', parsed, 1);
    assert.equal(isPageChrome(overlay('Лечение', .02), 'Лечение', settings, index), true);
    assert.equal(isPageChrome(overlay('Лечение', .5), 'Лечение', settings, index), false);
    assert.equal(isPageChrome(overlay('Лечение', .94), 'Лечение', settings, index), false);
});

test('visible PDF page is measured against scrollport, not document-sized viewer', () => {
    const page = (n, top, bottom) => ({ getAttribute: () => String(n), getBoundingClientRect: () => ({ top, bottom, height: bottom - top }) });
    const scrollport = { clientHeight: 500, scrollHeight: 2000, getBoundingClientRect: () => ({ top: 0, bottom: 500 }) };
    const viewer = { parentElement: scrollport, querySelectorAll: s => s.startsWith('.page') ? [page(1, -900, 100), page(2, 100, 1100)] : [] };
    const container = { querySelector: s => s === '.pdfViewer, #viewer' ? viewer : null, getBoundingClientRect: () => ({ top: 0, bottom: 500 }) };
    assert.equal(getCurrentVisiblePageFromDom({ containerEl: container }), 2);
});

const helperFile = path.join(__dirname, '../pdf/PdfTranslationHelper.ts');
const js = ts.transpileModule(fs.readFileSync(helperFile, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function('module', 'exports', 'require', js)(mod, mod.exports, s => {
    if (s === 'obsidian') return { TFile };
    if (s === '../types') return { DEFAULT_PDF_EXTRACTION_SETTINGS: {} };
    if (s === '../PluginDiscovery') return {};
    if (s === '../DebugLogger') return { DebugLogger };
    return load(path.relative(path.join(__dirname, '..'), path.resolve(path.dirname(helperFile), s)));
});
const { PdfTranslationHelper } = mod.exports;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture() {
    const file = new TFile('translation.md'), pdf = new TFile('book.pdf'), events = new Map();
    const files = new Map([[file.path, file], [pdf.path, pdf]]);
    const vault = {
        on(e, cb) { const list = events.get(e) || []; list.push(cb); events.set(e, list); },
        getAbstractFileByPath(p) { return files.get(p); },
        cachedRead: async () => '## Page 1\nnew'
    };
    const plugin = { getCurrentPageNumber() { return 1; }, pdfToMdMap: new Map(), storage: {
        parseMarkdownOverlay(content) { return { pageOverlays: { 1: [overlay(content, .5)] } }; }
    } };
    const app = { vault, metadataCache: { getFileCache: () => null }, plugins: { plugins: { 'openrouter-pdf-translator': plugin } } };
    return { app, vault, file, pdf, plugin, emit(e, f) { for (const cb of events.get(e) || []) cb(f); } };
}

test('plugin replacement and disable invalidate only helper-local state', () => {
    const f = fixture(), h = new PdfTranslationHelper(f.app);
    assert.equal(h.getPlugin(), f.plugin);
    h.translationFileMemo.set('old.pdf', { file: null, ts: Date.now() });
    const replacement = { ...f.plugin, pdfToMdMap: new Map(), storage: { ...f.plugin.storage } };
    f.app.plugins.plugins['openrouter-pdf-translator'] = replacement;
    assert.equal(h.getPlugin(), replacement);
    assert.equal(h.translationFileMemo.size, 0);
    delete f.app.plugins.plugins['openrouter-pdf-translator'];
    assert.equal(h.isAvailable(), false);
});

test('translation page read retries once after modification and returns the new text', async () => {
    const f = fixture(), h = new PdfTranslationHelper(f.app), old = deferred(), entered = deferred(); let reads = 0;
    f.vault.cachedRead = async () => { if (++reads === 1) { entered.resolve(); return old.promise; } return 'fresh'; };
    h.extractTextFromOverlays = items => items[0].text;
    const pending = h.getTranslationForPages(f.file, [1], f.pdf);
    await entered.promise; f.emit('modify', f.file); old.resolve('old');
    assert.equal((await pending).get(1), 'fresh');
    assert.equal(reads, 2);
});

test('available pages are retried after a stale read', async () => {
    const f = fixture(), h = new PdfTranslationHelper(f.app), old = deferred(), entered = deferred(); let reads = 0;
    f.vault.cachedRead = async () => { if (++reads === 1) { entered.resolve(); return old.promise; } return '## Page 3\nnew'; };
    const pending = h.getAvailablePages(f.file); await entered.promise; f.emit('modify', f.file); old.resolve('## Page 1\nold');
    assert.deepEqual(await pending, [3]); assert.equal(reads, 2);
});

test('repeated invalidation remains a stale error, not an empty result', async () => {
    const f = fixture(), h = new PdfTranslationHelper(f.app); let reads = 0;
    f.vault.cachedRead = async () => { reads++; f.emit('modify', f.file); return '## Page 1\nchanged'; };
    await assert.rejects(h.getAvailablePages(f.file), StaleTranslationDocumentError);
    assert.equal(reads, 2);
});

test('translator replaced during a read cannot return overlays from the old instance', async () => {
    const f = fixture(), h = new PdfTranslationHelper(f.app), gate = deferred(), entered = deferred();
    f.vault.cachedRead = async () => { entered.resolve(); return gate.promise; };
    f.plugin.storage.parseMarkdownOverlay = () => ({ pageOverlays: { 1: [overlay('old translator', .5)] } });
    const fresh = { ...f.plugin, storage: { parseMarkdownOverlay: () => ({ pageOverlays: { 1: [overlay('new translator', .5)] } }) } };
    h.extractTextFromOverlays = items => items[0].text;
    const pending = h.getTranslationForPages(f.file, [1], f.pdf);
    await entered.promise; f.app.plugins.plugins['openrouter-pdf-translator'] = fresh; gate.resolve('content');
    assert.equal((await pending).get(1), 'new translator');
});

test('reconnecting a translator does not invalidate shared documents', async () => {
    const f = fixture(), h = new PdfTranslationHelper(f.app);
    const { getTranslationDocumentStore } = load('pdf/TranslationDocumentStore');
    const store = getTranslationDocumentStore(f.app), document = await store.get(f.file);
    assert.equal(h.reconnect(), true);
    assert.equal(store.isCurrent(document), true);
});

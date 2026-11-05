const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass } = require('./runtime.cjs');

// Minimal Obsidian DOM: exercise the actual dropdown handlers and rerenders.
class Element {
  constructor(cls = '', text = '') { this.cls = cls; this.text = text; this.children = []; this.listeners = {}; this.value = ''; this.isConnected = true; }
  createDiv(opts = {}) { const c = new Element(opts.cls, opts.text); this.children.push(c); return c; }
  createSpan(opts = {}) { return this.createDiv(opts); }
  createEl(_tag, opts = {}) { return this.createDiv(opts); }
  addEventListener(name, cb) { this.listeners[name] = cb; }
  setAttribute(name, value) { (this.attributes ??= {})[name] = value; }
  querySelector(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1) : '';
    for (const child of this.children) {
      if (cls && child.cls.split(/\s+/).includes(cls)) return child;
      const found = child.querySelector(selector); if (found) return found;
    }
    return null;
  }
  all(cls) { return this.children.flatMap(c => [...(c.cls.split(/\s+/).includes(cls) ? [c] : []), ...c.all(cls)]); }
  empty() { this.children = []; }
  setText(value) { this.text = value; }
  remove() { this.isConnected = false; }
  contains() { return false; }
  focus() {}
}
const Notice = class { constructor() {} };
const UI = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['toggleBooksDropdown', 'openShelfEntryDirect'], { Notice });

function setupDropdown() {
  const previous = { window: global.window, document: global.document, setTimeout: global.setTimeout };
  const timers = new Map(); let next = 0;
  global.window = { setTimeout(fn) { timers.set(++next, fn); return next; }, clearTimeout(id) { timers.delete(id); } };
  global.setTimeout = global.window.setTimeout;
  global.document = { addEventListener() {}, removeEventListener() {} };
  const restore = () => { global.window = previous.window; global.document = previous.document; global.setTimeout = previous.setTimeout; };
  const entry = (heading, page) => ({ heading, page, bookName: 'Book', outlinePath: 'book.md', pdfLinktext: 'book.pdf', score: 1 });
  const shelf = [entry('Alpha', 1)];
  const cursor = { cursorId: 'query-a' };
  const footer = { shelf, cursor, shelfVisitedCount: 0 };
  const live = { shelf, cursor, shelfVisitedCount: 0 };
  const root = new Element(); const ui = new UI(); ui.view = { lastLibraryFooter: live };
  ui.renderShelfEntry = (parent, e) => parent.createDiv({ cls: 'rendered', text: e.heading });
  ui.highlightSelectedShelfEntry = () => {};
  let switched; ui.switchShelfEntry = (_msg, e) => { switched = e; };
  ui.toggleBooksDropdown(root, footer, 'msg');
  const dropdown = root.querySelector('.ai-lib-shelf-dropdown');
  const input = dropdown.querySelector('.ai-lib-shelf-search-input');
  const key = name => input.listeners.keydown({ key: name, preventDefault() {} });
  const inputText = text => { input.value = text; input.listeners.input(); };
  return { restore, ui, live, root, dropdown, input, key, inputText, entry, switched: () => switched };
}

test('bulk controls really toggle children as well as parent flags', async () => {
  const flags = [{ flag: 'parent' }, { flag: 'child', requires: 'parent' }];
  const C = methodClass('settings/SearchEngineSection.ts', 'SearchEngineSection', ['wireBulkButton'], { ROLLOUT_FLAGS: flags });
  const instance = new C(); const group = { parent: false, child: false }; let saves = 0, renders = 0;
  instance.ensureGroup = () => group; instance.plugin = { saveSettings: async () => { saves++; } }; instance.tab = { display: () => { renders++; } };
  for (const on of [true, false]) {
    const button = { setButtonText() { return this; }, setCta() { return this; }, onClick(fn) { this.click = fn; return this; } };
    instance.wireBulkButton(button, on); await button.click();
    assert.deepEqual(group, { parent: on, child: on });
  }
  assert.equal(saves, 2); assert.equal(renders, 2);
});

test('dropdown filters the current shelf and Enter flushes pending input', () => {
  const f = setupDropdown();
  try {
    f.live.shelf = [f.entry('Alpha', 1), f.entry('Beta', 2)];
    f.ui.activeShelfDropdown.renderList();
    f.inputText('Beta'); f.key('Enter');
    assert.equal(f.switched().heading, 'Beta');
    assert.deepEqual(f.dropdown.all('rendered').map(e => e.text), ['Beta']);
    // An async extension while a filter is active must also be filtered.
    f.live.shelf = [f.entry('Beta revised', 3), ...f.live.shelf];
    f.ui.activeShelfDropdown.renderList();
    assert.deepEqual(f.dropdown.all('rendered').map(e => e.text), ['Beta revised', 'Beta']);
    f.key('Enter'); assert.equal(f.switched().heading, 'Beta');
    f.inputText('not found'); f.key('Enter');
    assert.match(f.dropdown.querySelector('.ai-lib-shelf-dropdown-title').text, /0 из 3/);
    assert.equal(f.switched().heading, 'Beta');
  } finally { f.restore(); }
});

test('direct open uses the outline as source and observes async rejection', async () => {
  let args, notices = [];
  class TestNotice { constructor(message) { notices.push(message); } }
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['openShelfEntryDirect'], { Notice: TestNotice });
  const ui = new C();
  ui.view = { lastActiveFile: { path: 'other/active.md' }, app: { workspace: { openLinkText: async (...a) => { args = a; } } } };
  await ui.openShelfEntryDirect({ headingRaw: 'Chapter [[Book.pdf#page=12|alias]]', outlinePath: 'folder/outline.md' });
  assert.deepEqual(args, ['Book.pdf#page=12', 'folder/outline.md']);
  ui.view.app.workspace.openLinkText = async () => { throw new Error('open failed'); };
  const oldWarn = console.warn; console.warn = () => {};
  try { await ui.openShelfEntryDirect({ heading: 'Chapter', pdfLinktext: 'Book.pdf', outlinePath: 'folder/outline.md' }); }
  finally { console.warn = oldWarn; }
  assert.match(notices.at(-1), /Не удалось открыть книгу/);
});

test('candidate-only shelf shows an honest source label and opens the shelf', () => {
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderLibraryFooter']);
  const ui = new C(), root = new Element(), footer = { cursor: { shelfOnly: true }, shelfSize: 5 };
  let opened = false; ui.toggleBooksDropdown = () => { opened = true; };
  ui.makeLabeledButton = () => new Element(); ui.view = {};
  ui.renderLibraryFooter(root, footer, 'msg');
  assert.equal(root.querySelector('.ai-lib-source-label').text, 'Нет проверенного ответа');
  assert.equal(root.querySelector('.ai-lib-source-link'), null);
  root.querySelector('.ai-lib-pill-btn').onclick({ stopPropagation() {} });
  assert.equal(opened, true);
});

test('weak shelf entries visibly identify conflicts and remain manually openable', () => {
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderShelfEntry'], { shelfPreview: () => null });
  const ui = new C(), root = new Element(), dropdown = new Element(), entry = {
    heading: 'Другая глава', outlinePath: 'book.md', score: 1,
    isWeakAlternative: true, retrievalQuality: { status: 'partial', reason: 'species-conflict', missing: [] },
  };
  let opened = false; ui.switchShelfEntry = () => { opened = true; }; ui.view = {};
  ui.renderShelfEntry(root, entry, 0, { shelfCurrentIndex: -1, cursor: {} }, 'msg', dropdown, new Element());
  assert.match(root.querySelector('.ai-lib-shelf-entry-partial').text, /Слабый кандидат/);
  const item = root.querySelector('.ai-lib-shelf-entry'); assert.match(item.attributes.title, /другой вид/);
  item.onclick({ preventDefault() {}, stopImmediatePropagation() {} }); assert.equal(opened, true);
});

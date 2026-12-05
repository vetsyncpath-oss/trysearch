const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, load } = require('./runtime.cjs');
const { shelfDisplayText } = load('library/ShelfDisplay');
const { shelfPreview } = load('library/ShelfPreview');

// Minimal Obsidian DOM: exercise the actual dropdown handlers and rerenders.
class Element {
  constructor(cls = '', text = '') { this.cls = cls; this.text = text; this.children = []; this.listeners = {}; this.value = ''; this.isConnected = true; }
  createDiv(opts = {}) {
    const child = new Element(opts.cls, opts.text); child.parent = this; this.children.push(child); return child;
  }
  get classList() {
    return {
      add: cls => { this.cls += ' ' + cls; },
      remove: cls => { this.cls = this.cls.split(/\s+/).filter(value => value !== cls).join(' '); },
    };
  }
  insertBefore(child, before) {
    this.children = this.children.filter(node => node !== child);
    this.children.splice(this.children.indexOf(before), 0, child);
  }
  createSpan(opts = {}) { return this.createDiv(opts); }
  createEl(_tag, opts = {}) { return this.createDiv(opts); }
  addEventListener(name, cb) { this.listeners[name] = cb; }
  setAttribute(name, value) { (this.attributes ??= {})[name] = value; }
  querySelector(selector) {
    const classes = selector.startsWith('.') ? selector.slice(1).split('.') : [];
    for (const child of this.children) {
      if (classes.length && classes.every(cls => child.cls.split(/\s+/).includes(cls))) return child;
      const found = child.querySelector(selector); if (found) return found;
    }
    return null;
  }
  all(cls) { return this.children.flatMap(c => [...(c.cls.split(/\s+/).includes(cls) ? [c] : []), ...c.all(cls)]); }
  querySelectorAll(selector) {
    const [cls, index] = selector.slice(1).split('[data-shelf-index="');
    return this.all(cls).filter(el => index === undefined || el.dataset.shelfIndex === index.slice(0, -2));
  }
  closest(selector) { return this.cls.split(/\s+/).includes(selector.slice(1)) ? this : this.parent?.closest(selector); }
  getBoundingClientRect() {
    const list = this.closest('.ai-lib-shelf-list-container');
    if (!list || list === this) return { top: 0, bottom: 100 };
    const rows = list.all('ai-lib-shelf-entry');
    const descendants = this.closest('.ai-lib-shelf-entry') === this ? [this] : this.all('ai-lib-shelf-entry');
    const top = rows.indexOf(descendants[0]) * 20 - (list.scrollTop || 0);
    return { top, bottom: top + 20 * descendants.length };
  }
  empty() { this.children = []; }
  get textContent() { return this.text; }
  set textContent(value) { this.text = value; }
  setText(value) { this.text = value; }
  remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  focus() {}
}
const Notice = class { constructor() {} };
const UI = methodClass('library/LibraryUIController.ts', 'LibraryUIController', [
  'toggleBooksDropdown', 'closeShelfDropdown', 'refreshShelfInFooter', 'isShelfInteracting',
  'shelfCoverageLabel', 'updateShelfCoverageStatus',
], { Notice, shelfDisplayText, HTMLElement: Element });

function setupDropdown({ observe = false, reducedMotion = false } = {}) {
  const previous = { window: global.window, document: global.document, now: Date.now };
  const timers = new Map(), documentListeners = new Map();
  let next = 0, now = 10_000;
  const observed = new Set();
  let notifyIntersection;
  Date.now = () => now;
  global.window = {
    setTimeout(fn, delay) { timers.set(++next, { fn, at: now + delay }); return next; },
    clearTimeout(id) { timers.delete(id); },
    matchMedia: () => ({ matches: reducedMotion }),
    IntersectionObserver: observe ? class {
      constructor(notify) { notifyIntersection = notify; }
      observe(node) { observed.add(node); }
      unobserve(node) { observed.delete(node); }
      disconnect() { observed.clear(); }
    } : undefined,
  };
  global.document = {
    addEventListener(name, fn) { documentListeners.set(name, fn); },
    removeEventListener(name, fn) { if (documentListeners.get(name) === fn) documentListeners.delete(name); },
  };
  const advance = (ms) => {
    const end = now + ms;
    while (true) {
      const task = Array.from(timers).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!task || task[1].at > end) break;
      timers.delete(task[0]); now = task[1].at; task[1].fn();
    }
    now = end;
  };
  const restore = () => { global.window = previous.window; global.document = previous.document; Date.now = previous.now; };
  const entry = (heading, page) => ({ heading, page, bookName: 'Book', outlinePath: 'book.md', pdfLinktext: 'book.pdf', score: 1 });
  const shelf = [entry('Alpha', 1)];
  const cursor = { cursorId: 'query-a' };
  const footer = { shelf, cursor, shelfVisitedCount: 0 };
  const live = { shelf, cursor, shelfVisitedCount: 0 };
  const root = new Element(); const ui = new UI(); ui.view = { lastLibraryFooter: live };
  let rendered = 0;
  ui.renderShelfEntry = (parent, e, index) => {
    rendered++;
    const row = parent.createDiv({ cls: 'rendered ai-lib-shelf-entry', text: e.heading });
    row.dataset = { shelfIndex: String(index) };
    return row;
  };
  ui.highlightSelectedShelfEntry = () => {};
  let switched; ui.switchShelfEntry = (_msg, e) => { switched = e; };
  ui.toggleBooksDropdown(root, footer, 'msg');
  const dropdown = root.querySelector('.ai-lib-shelf-dropdown');
  const input = dropdown.querySelector('.ai-lib-shelf-search-input');
  const key = name => input.listeners.keydown({ key: name, preventDefault() {} });
  const inputText = text => { input.value = text; input.listeners.input(); };
  const list = dropdown.querySelector('.ai-lib-shelf-list-container');
  return { restore, ui, live, root, dropdown, input, key, inputText, entry, list, advance, timers, documentListeners,
    observed, intersect: (target, isIntersecting) => notifyIntersection?.([{target, isIntersecting}]),
    rendered: () => rendered, switched: () => switched };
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
    assert.deepEqual(f.dropdown.all('rendered').map(e => e.text), ['Beta', 'Beta revised']);
    f.key('Enter'); assert.equal(f.switched().heading, 'Beta');
    f.inputText('not found'); f.key('Enter');
    assert.match(f.dropdown.querySelector('.ai-lib-shelf-dropdown-title').text, /0 из 3/);
    assert.equal(f.switched().heading, 'Beta');
  } finally { f.restore(); }
});

test('body expansions coalesce and Enter keeps the selected row while matches append', () => {
  const f = setupDropdown();
  try {
    f.inputText('Alpha');
    f.advance(150);
    assert.equal(f.rendered(), 2);
    f.live.shelf = [f.entry('Alpha replacement', 2), ...f.live.shelf];
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 1);
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 0);
    f.key('Enter');
    assert.equal(f.switched().page, 1);
    assert.equal(f.rendered(), 2);
    f.advance(179);
    assert.equal(f.rendered(), 2);
    f.advance(1);
    assert.deepEqual(f.dropdown.all('rendered').map(e => e.text), ['Alpha', 'Alpha replacement']);
    assert.equal(f.rendered(), 3);
    f.key('Enter');
    assert.equal(f.switched().page, 1);
  } finally { f.restore(); }
});

test('scrolling delays live additions and preserves the existing rows and viewport', () => {
  const f = setupDropdown();
  try {
    f.live.shelf = ['Alpha', 'Beta', 'Gamma'].map((title, i) => f.entry(title, i + 1));
    f.ui.activeShelfDropdown.renderList();
    f.list.scrollTop = 22;
    const before = f.dropdown.all('rendered');
    f.live.shelf = [f.entry('New chapter', 4), ...f.live.shelf];
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 1);
    f.list.listeners.scroll();
    assert.equal(f.ui.isShelfInteracting(), true);
    f.advance(179);
    assert.deepEqual(f.dropdown.all('rendered').map(e => e.text), ['Alpha', 'Beta', 'Gamma']);
    f.advance(80);
    assert.equal(f.ui.isShelfInteracting(), false);
    assert.deepEqual(f.dropdown.all('rendered').map(e => e.text), ['Alpha', 'Beta', 'Gamma', 'New chapter']);
    assert.deepEqual(f.dropdown.all('rendered').slice(0, 3), before);
    assert.equal(f.list.scrollTop, 22);
  } finally { f.restore(); }
});

test('new matches arrive in groups of up to three and reopening uses the ranked shelf', () => {
  const f = setupDropdown();
  try {
    const first = f.dropdown.all('rendered')[0];
    const newRows = Array.from({ length: 7 }, (_, i) => f.entry(`Match ${i + 1}`, i + 2));
    f.live.shelf = [...newRows, ...f.live.shelf];
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 7);
    f.advance(80);
    assert.equal(f.dropdown.all('ai-lib-shelf-arrival').length, 3);
    assert.equal(f.dropdown.all('rendered')[0], first);
    f.advance(80);
    assert.equal(f.dropdown.all('ai-lib-shelf-arrival').length, 6);
    f.advance(80);
    assert.equal(f.dropdown.all('ai-lib-shelf-arrival').length, 7);
    assert.equal(f.dropdown.all('rendered').length, 8);
    f.ui.activeShelfDropdown.renderList();
    assert.equal(f.dropdown.all('rendered')[0].text, 'Alpha');
    assert.equal(f.dropdown.all('ai-lib-shelf-book-group').length, 1);
    assert.equal(f.dropdown.all('ai-lib-shelf-arrival').length, 0);

    f.ui.closeShelfDropdown();
    f.ui.toggleBooksDropdown(f.root, f.live, 'msg');
    const reopened = f.root.querySelector('.ai-lib-shelf-dropdown');
    assert.equal(reopened.all('rendered')[0].text, 'Match 1');
    assert.equal(reopened.all('ai-lib-shelf-arrival').length, 0);
  } finally { f.restore(); }
});

test('quiet arrivals merge into existing offscreen groups or insert before a lower-ranked offscreen group', () => {
  const f = setupDropdown({ observe: true });
  try {
    const book = (heading, page, path) => ({ ...f.entry(heading, page), outlinePath: path, bookName: path });
    const visible = Array.from({ length: 5 }, (_, index) => book(`Visible ${index + 1}`, index + 1, 'visible.md'));
    const offscreen = book('Other chapter', 6, 'offscreen.md');
    const last = book('Last chapter', 7, 'last.md');
    f.live.shelf = [...visible, offscreen, last];
    f.ui.activeShelfDropdown.renderList();
    const before = f.dropdown.all('rendered');
    const better = book('New book chapter', 8, 'new.md');
    const sameBook = book('New chapter in existing book', 9, 'offscreen.md');
    f.live.shelf = [better, ...visible, offscreen, sameBook, last];
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 2);
    f.advance(80);
    const after = f.dropdown.all('rendered');
    assert.deepEqual(after.slice(0, 5), before.slice(0, 5));
    assert.deepEqual(after.slice(5).map(row => row.text), [better.heading, offscreen.heading, sameBook.heading, last.heading]);
    assert.equal(after[6], before[5]);
    assert.equal(after[7].parent, after[6].parent);
    assert.equal(f.observed.size, 2);
    assert.equal(f.dropdown.all('ai-lib-shelf-arrival').length, 0);
    f.intersect(after[5], false);
    assert.ok(f.observed.has(after[5]));
    f.intersect(after[5], true);
    assert.equal(f.observed.has(after[5]), false);
    assert.equal(f.dropdown.all('ai-lib-shelf-arrival')[0], after[5]);
    f.ui.closeShelfDropdown();
    assert.equal(f.observed.size, 0);
  } finally { f.restore(); }
});

test('reduced motion reveals appended shelf results immediately', () => {
  const f = setupDropdown({ observe: true, reducedMotion: true });
  try {
    f.live.shelf = [...f.live.shelf, f.entry('New chapter', 2)];
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 1);
    f.advance(80);
    assert.equal(f.observed.size, 0);
    assert.equal(f.dropdown.all('ai-lib-shelf-arrival').length, 0);
    assert.equal(f.dropdown.all('rendered').length, 2);
  } finally { f.restore(); }
});

test('a live match clears a filter empty state without a full render', () => {
  const f = setupDropdown();
  try {
    f.inputText('Beta');
    f.advance(150);
    assert.ok(f.dropdown.querySelector('.ai-lib-shelf-search-empty'));
    f.live.shelf = [f.entry('Beta', 2), ...f.live.shelf];
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 1);
    f.advance(80);
    assert.equal(f.dropdown.querySelector('.ai-lib-shelf-search-empty'), null);
    assert.deepEqual(f.dropdown.all('rendered').map(row => row.text), ['Beta']);
    f.key('Enter');
    assert.equal(f.switched().page, 2);
  } finally { f.restore(); }
});

test('closing the dropdown disposes pending filter and refresh timers and outside listeners', () => {
  const f = setupDropdown();
  try {
    f.advance(0);
    f.inputText('Alpha');
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 0);
    assert.ok(f.documentListeners.size > 0);
    assert.ok(f.timers.size > 0);
    f.ui.closeShelfDropdown();
    f.advance(500);
    assert.equal(f.rendered(), 1);
    assert.equal(f.timers.size, 0);
    assert.equal(f.documentListeners.size, 0);
    assert.equal(f.ui.activeShelfDropdown, null);
    assert.equal(f.ui.isShelfInteracting(), false);
  } finally { f.restore(); }
});

test('the overlay keeps pagination while flushing an expansion', () => {
  const f = setupDropdown();
  try {
    f.live.shelf = Array.from({ length: 45 }, (_, index) => f.entry(`Chapter ${index + 1}`, index + 1));
    f.ui.activeShelfDropdown.renderList();
    assert.equal(f.dropdown.all('rendered').length, 40);
    assert.match(f.dropdown.querySelector('.ai-lib-shelf-show-more').text, /5/);
    f.live.shelf = [...f.live.shelf, f.entry('New chapter', 46)];
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 1);
    f.advance(80);
    assert.equal(f.dropdown.all('rendered').length, 40);
    assert.match(f.dropdown.querySelector('.ai-lib-shelf-show-more').text, /6/);
    for (let i = 0; i < 41; i++) f.key('ArrowDown');
    assert.equal(f.dropdown.all('rendered').length, 46);
    f.key('Enter');
    assert.equal(f.switched().page, 41);
  } finally { f.restore(); }
});

test('a progress-only event updates visible coverage without repainting shelf rows', () => {
  const f = setupDropdown();
  try {
    const button = f.root.createDiv({ cls: 'ai-lib-pill-btn is-standalone' });
    const label = button.createSpan({ cls: 'pill-label', text: 'Полка' });
    const coverage = f.live.cursor.searchCoverage = {
      status: 'running', filesFinished: 6, filesTotal: 45, bodyUnavailable: 0, parentRemaining: 12,
    };
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 0, false);
    const status = f.dropdown.querySelector('.ai-lib-shelf-coverage');
    assert.equal(status.text, 'Идёт обход переводов · обработано 6/45');
    assert.match(label.text, /6\/45/);
    coverage.status = 'partial';
    coverage.filesFinished = 45;
    coverage.bodyUnavailable = 6;
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 0, false);
    assert.match(status.text, /45\/45.*не удалось проверить 6/);
    assert.match(label.text, /неполный/);
    f.advance(500);
    assert.equal(f.rendered(), 1);
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 0);
    f.advance(80);
    assert.equal(f.rendered(), 1);
  } finally { f.restore(); }
});

test('an empty shelf distinguishes a filter miss from a running or finished search', () => {
  const f = setupDropdown();
  try {
    f.inputText('Нет такой главы');
    f.advance(150);
    const emptyText = () => f.dropdown.querySelector('.ai-lib-shelf-search-empty').text;
    assert.equal(emptyText(), 'На полке нет записей по этому фильтру.');

    f.live.shelf = [];
    const coverage = f.live.cursor.searchCoverage = {
      status: 'running', filesFinished: 1, filesTotal: 2, bodyUnavailable: 0,
    };
    f.inputText('');
    f.advance(150);
    assert.equal(emptyText(), 'Полка пока пуста.');

    const empty = f.dropdown.querySelector('.ai-lib-shelf-search-empty');
    coverage.status = 'complete';
    coverage.filesFinished = 2;
    f.ui.refreshShelfInFooter(f.root, f.live, 'msg', 0, false);
    assert.equal(f.dropdown.querySelector('.ai-lib-shelf-search-empty'), empty);
    assert.equal(empty.text, 'Полка пуста.');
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
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderLibraryFooter', 'shelfCoverageLabel']);
  const ui = new C(), root = new Element(), footer = { cursor: { shelfOnly: true }, shelfSize: 5 };
  let opened = false; ui.toggleBooksDropdown = () => { opened = true; };
  ui.makeLabeledButton = () => new Element(); ui.view = {};
  ui.renderLibraryFooter(root, footer, 'msg');
  assert.equal(root.querySelector('.ai-lib-source-label').text, 'Нет проверенного ответа');
  assert.equal(root.querySelector('.ai-lib-source-link'), null);
  root.querySelector('.ai-lib-pill-btn').onclick({ stopPropagation() {} });
  assert.equal(opened, true);
});

test('weak shelf entries remain manually openable without a weak-candidate badge', () => {
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderShelfEntry', 'closeShelfDropdown'], { shelfPreview: () => null, shelfDisplayText });
  const ui = new C(), root = new Element(), dropdown = new Element(), entry = {
    heading: 'Другая глава', outlinePath: 'book.md', score: 1,
    isWeakAlternative: true, retrievalQuality: { status: 'partial', reason: 'species-conflict', missing: [] },
  };
  let opened = false; ui.switchShelfEntry = () => { opened = true; }; ui.view = {};
  ui.renderShelfEntry(root, entry, 0, { shelfCurrentIndex: -1, cursor: {} }, 'msg', dropdown, new Element());
  assert.equal(root.querySelector('.ai-lib-shelf-entry-partial'), null);
  const item = root.querySelector('.ai-lib-shelf-entry'); assert.doesNotMatch(item.attributes?.title ?? '', /Слабый кандидат|не проверен/);
  item.onclick({ preventDefault() {}, stopImmediatePropagation() {} }); assert.equal(opened, true);
});

test('an unchecked candidate has no weak or unchecked label', () => {
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderShelfEntry', 'closeShelfDropdown'], { shelfPreview: () => null, shelfDisplayText });
  const ui = new C(), root = new Element(); ui.view = {};
  const entry = { heading:'Treatment',outlinePath:'book.md',score:1,isWeakAlternative:true,needsSourceCheck:true,
    retrievalQuality:{status:'direct',reason:'local-source-evidence',missing:[]} };
  ui.renderShelfEntry(root,entry,0,{shelfCurrentIndex:-1,cursor:{}},'msg',new Element(),new Element());
  assert.equal(root.querySelector('.ai-lib-shelf-entry-partial'),null);
  assert.doesNotMatch(root.querySelector('.ai-lib-shelf-entry').attributes?.title ?? '',/слабый кандидат|не проверен/i);
});

test('shelf shows readable Markdown and a complete preview window with the body parent in one tooltip', () => {
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderShelfEntry'], { shelfPreview, shelfDisplayText });
  const ui = new C(), root = new Element(), dropdown = new Element();
  const entry = {
    heading: '**Treatment** [[Book.pdf#page=12|p.12]]', headingRaw: '**Treatment** [[Book.pdf#page=12|p.12]]',
    displayParentHeading: '**Chapter 2** [[Book.pdf#page=1|p.1]]', outlinePath: 'book.md', score: 12,
    matchExcerpt: 'First paragraph.\n\n**Second paragraph** with useful detail.',
    retrievalQuality: { status: 'partial', reason: 'missing', missing: ['aspect'] }, hasTranslation: false,
  };
  ui.renderHighlightedHeading = (el, text) => el.setText(text);
  ui.switchShelfEntry = () => {}; ui.view = {};
  ui.renderShelfEntry(root, entry, 0, { shelfCurrentIndex: -1, cursor: { isBodyShelf: true } }, 'msg', dropdown, new Element());
  const item = root.querySelector('.ai-lib-shelf-entry');
  assert.match(item.attributes.title, /📁 Chapter 2 p\.1/);
  assert.equal(root.querySelector('.ai-lib-shelf-entry-heading').text, 'Treatment p.12');
  assert.equal(root.querySelector('.ai-lib-shelf-entry-preview').text, 'First paragraph.\n\nSecond paragraph with useful detail.');
  assert.equal(root.querySelector('.ai-lib-shelf-entry-partial').text, 'Частичное совпадение');
  assert.equal(root.querySelector('.ai-lib-shelf-entry-no-trans-badge').text, 'Нет перевода PDF');
  assert.equal(root.querySelector('.ai-lib-shelf-entry-chapter-title'), null);
  assert.equal(entry.headingRaw, '**Treatment** [[Book.pdf#page=12|p.12]]');
});

test('old body cursors use their enclosing chapter as a tooltip, and no preview duplicates the heading', () => {
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderShelfEntry'], { shelfPreview, shelfDisplayText });
  const ui = new C(), root = new Element(); ui.view = {};
  ui.renderShelfEntry(root, { heading: 'Topic', chapterTitle: '**Chapter**', score: 0 }, 0,
    { shelfCurrentIndex: -1, cursor: { isBodyShelf: true } }, 'msg', new Element(), new Element());
  assert.match(root.querySelector('.ai-lib-shelf-entry').attributes.title, /📁 Chapter/);
  assert.equal(root.querySelector('.ai-lib-shelf-entry-preview'), null);
});

test('shelf filtering also matches the readable title when formatting splits a phrase', () => {
  const f = setupDropdown();
  try {
    f.live.shelf = [f.entry('**Renal** failure', 1)];
    f.ui.activeShelfDropdown.renderList();
    f.inputText('Renal failure'); f.key('Enter');
    assert.equal(f.switched().heading, '**Renal** failure');
  } finally { f.restore(); }
});

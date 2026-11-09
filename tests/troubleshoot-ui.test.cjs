const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, load } = require('./runtime.cjs');
const { shelfDisplayText } = load('library/ShelfDisplay');
const { shelfPreview } = load('library/ShelfPreview');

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
const UI = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['toggleBooksDropdown', 'openShelfEntryDirect'], { Notice, shelfDisplayText });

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
  return { restore, ui, live, root, dropdown, input, key, inputText, entry, timers, switched: () => switched };
}

test('large live shelves render in pages while filtering still searches all entries', () => {
  const f=setupDropdown();
  try {
    f.live.shelf=Array.from({length:205},(_,i)=>f.entry(`Result ${i}`,i+1));
    f.ui.activeShelfDropdown.renderList();
    const list=f.dropdown.querySelector('.ai-lib-shelf-list-container');
    assert.equal(list.all('rendered').length,40);
    const more=list.querySelector('.ai-lib-shelf-show-more');assert.ok(more);more.onclick({stopPropagation(){}});
    assert.equal(list.all('rendered').length,80);
    f.inputText('Result 204');f.key('Enter');
    assert.equal(f.switched().heading,'Result 204');assert.equal(list.all('rendered').length,1);
  } finally { f.restore(); }
});

test('selected-book shelves expose all chapters through show more and the filter', () => {
  const f = setupDropdown();
  try {
    f.live.cursor.bookSearch = true;
    f.live.shelf = Array.from({ length: 45 }, (_, i) => f.entry(`Chapter ${i + 1}`, i + 1));
    f.ui.activeShelfDropdown.renderList();
    const list = f.dropdown.querySelector('.ai-lib-shelf-list-container');
    assert.equal(list.all('rendered').length, 40);
    const more = list.querySelector('.ai-lib-shelf-show-more');
    assert.match(more.text, /5/); more.onclick({ stopPropagation() {} });
    assert.equal(list.all('rendered').length, 45);
    f.inputText('Chapter 45'); f.key('Enter');
    assert.equal(f.switched().heading, 'Chapter 45');
  } finally { f.restore(); }
});

test('background updates are coalesced, preserve scroll position and do not repaint a closed dropdown', () => {
  const f=setupDropdown();
  try {
    const list=f.dropdown.querySelector('.ai-lib-shelf-list-container');list.scrollTop=45;
    const active=f.ui.activeShelfDropdown;const before=f.timers.size;
    f.live.shelf.push(f.entry('Later',2));active.scheduleRefresh();active.scheduleRefresh();
    assert.equal(f.timers.size,before+1);
    const pending=[...f.timers.entries()].at(-1);f.timers.delete(pending[0]);pending[1]();
    assert.equal(list.scrollTop,45);assert.equal(list.all('rendered').length,2);
    active.scheduleRefresh();f.dropdown.isConnected=false;
    const closed=[...f.timers.entries()].at(-1);f.timers.delete(closed[0]);closed[1]();
    assert.equal(list.all('rendered').length,2);
  } finally { f.restore(); }
});

test('the shelf can explicitly resume its own paused search and shows progress', () => {
  const f=setupDropdown();
  try {
    let status='paused', resumed;
    f.ui.view.plugin={libraryRetriever:{deferredBodyStatus:id=>id==='query-a'?status:undefined,
      resumeDeferredBodySearch:id=>{resumed=id;status='running';return true;}}};
    f.ui.activeShelfDropdown.renderList();
    const button=f.dropdown.querySelector('.ai-lib-shelf-resume-search');assert.ok(button);
    assert.equal(button.text,'Найти ещё источники');button.onclick({stopPropagation(){}});
    assert.equal(resumed,'query-a');
    const busy=f.dropdown.querySelector('.ai-lib-shelf-resume-search');assert.equal(busy.disabled,true);
    assert.match(busy.text,/Поиск дополнительных источников/);
  } finally { f.restore(); }
});

test('book search button selects the exact grouped outline, including books without translations', () => {
  const f = setupDropdown();
  try {
    const selected = [];
    f.ui.view.prepareBookSearch = (path, name) => selected.push([path, name]);
    f.live.shelf = [f.entry('Alpha', 1), { ...f.entry('Beta', 2), outlinePath: 'folder/other.md',
      bookName: 'Other', hasTranslation: false }];
    f.ui.activeShelfDropdown.renderList();
    const buttons = f.dropdown.all('ai-lib-shelf-book-search');
    assert.equal(buttons.length, 2);
    buttons[1].onclick({ stopPropagation() {} });
    assert.deepEqual(selected, [['folder/other.md', 'Other']]);
    assert.equal(f.dropdown.isConnected, false);
  } finally { f.restore(); }
});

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

test('weak shelf entries remain manually openable without a weak-candidate badge', () => {
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderShelfEntry'], { shelfPreview: () => null, shelfDisplayText });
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
  const C = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['renderShelfEntry'], { shelfPreview: () => null, shelfDisplayText });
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

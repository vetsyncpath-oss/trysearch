// [ITER-3 / SHELF-DD-REDESIGN] Смоук проверки редизайна dropdown'а полки:
// 1) пагинация «Показать ещё» режет длинную полку порциями по 40;
// 2) заголовок книги рендерится как group-header с ghost-кнопкой поиска;
// 3) фильтр сбрасывает пагинацию и рендерит все совпадения.
// Запуск: node --test shelf-dd-redesign.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, load } = require('./runtime.cjs');
const { shelfDisplayText } = load('library/ShelfDisplay');

class Element {
  constructor(cls = '', text = '') { this.cls = cls; this.text = text; this.children = []; this.listeners = {}; this.value = ''; this.scrollTop = 0; this.isConnected = true; this.disabled = false; }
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
const setIcon = (el, _icon) => { (el.iconSet ??= 0); el.iconSet++; };
const Notice = class { constructor() {} };
const UI = methodClass('library/LibraryUIController.ts', 'LibraryUIController', ['toggleBooksDropdown', 'closeShelfDropdown', 'updateShelfCoverageStatus'],
  { Notice, shelfDisplayText, setIcon });

function setup() {
  const previous = { window: global.window, document: global.document, setTimeout: global.setTimeout };
  const timers = new Map(); let next = 0;
  global.window = { setTimeout(fn) { timers.set(++next, fn); return next; }, clearTimeout(id) { timers.delete(id); } };
  global.setTimeout = global.window.setTimeout;
  global.document = { addEventListener() {}, removeEventListener() {} };
  const restore = () => { global.window = previous.window; global.document = previous.document; global.setTimeout = previous.setTimeout; };
  const entry = (heading, page) => ({ heading, page, bookName: 'Book', outlinePath: 'book.md', pdfLinktext: 'book.pdf', score: 1 });
  // 45 записей: больше одной страницы (40), меньше двух.
  const shelf = Array.from({ length: 45 }, (_, i) => entry(`Глава ${i + 1}`, i + 1));
  const cursor = { cursorId: 'q-1' };
  const footer = { shelf, cursor, shelfVisitedCount: 0 };
  const root = new Element(); const ui = new UI();
  ui.view = { lastLibraryFooter: footer, prepareBookSearch() { ui.prepared = true; } };
  ui.renderShelfEntry = (parent, e) => parent.createDiv({ cls: 'rendered', text: e.heading });
  ui.highlightSelectedShelfEntry = () => {};
  ui.toggleBooksDropdown(root, footer, 'msg');
  const dropdown = root.querySelector('.ai-lib-shelf-dropdown');
  const input = dropdown.querySelector('.ai-lib-shelf-search-input');
  const inputText = text => { input.value = text; input.listeners.input(); };
  const flush = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  return { restore, ui, dropdown, input, inputText, flush, entry };
}

test('пагинация: 45 записей → 40 + «Показать ещё (осталось 5)» → клик догружает', () => {
  const f = setup();
  try {
    let rendered = f.dropdown.all('rendered');
    assert.equal(rendered.length, 40, 'первая страница = 40 записей');
    const more = f.dropdown.all('ai-lib-shelf-show-more')[0];
    assert.ok(more, 'кнопка «Показать ещё» есть');
    assert.match(more.text, /осталось 5/);
    more.onclick({ stopPropagation() {} });
    rendered = f.dropdown.all('rendered');
    assert.equal(rendered.length, 45, 'после клика — все 45');
    assert.equal(f.dropdown.all('ai-lib-shelf-show-more').length, 0, 'кнопка исчезла');
  } finally { f.restore(); }
});

test('заголовок книги — group-header с ghost-кнопкой поиска (setIcon вызван)', () => {
  const f = setup();
  try {
    const headers = f.dropdown.all('ai-lib-shelf-group-header');
    assert.ok(headers.length >= 1, 'group-header отрендерен');
    const btn = f.dropdown.all('ai-lib-shelf-book-search')[0];
    assert.ok(btn, 'ghost-кнопка «Искать в этой книге» есть');
    assert.equal(btn.iconSet, 1, 'иконка lucide поставлена');
    btn.onclick({ stopPropagation() {} });
    assert.equal(f.ui.prepared, true, 'prepareBookSearch вызван');
    assert.equal(f.dropdown.isConnected, false, 'dropdown закрылся');
  } finally { f.restore(); }
});

test('фильтр сбрасывает пагинацию: совпадения рендерятся все сразу', () => {
  const f = setup();
  try {
    // «Глава 4» матчит 7 записей (4, 40–45) — все должны быть видны без «Показать ещё».
    f.inputText('Глава 4'); f.flush();
    const rendered = f.dropdown.all('rendered');
    assert.equal(rendered.length, 7, 'все совпадения сразу: 7 (4, 40-45)');
    assert.equal(f.dropdown.all('ai-lib-shelf-show-more').length, 0, 'пагинации при фильтре нет');
  } finally { f.restore(); }
});

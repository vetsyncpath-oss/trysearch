const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, TFile } = require('./runtime.cjs');
const { chapterPageRange } = load('library/LibraryPdfResolution');

test('chapter ranges distinguish same-page heading levels and reuse a versioned outline', async () => {
    const outline = new TFile('outline.md');
    const pdf = new TFile('books/book.pdf');
    const rows = [
        [2, 'Образования', 10], [3, 'Аденома', 10], [3, 'Карцинома', 12], [2, 'Следующая глава', 20],
    ];
    let offset = 0;
    const headings = rows.map(([level, title, page], line) => {
        const heading = `${title} [[${pdf.path}#page=${page}]]`;
        const raw = `${'#'.repeat(level)} ${heading}`;
        const position = { start: { offset, line }, end: { offset: offset + raw.length } };
        offset += raw.length + 1;
        return { heading, position, level, raw };
    });
    const content = headings.map(h => h.raw).join('\n');
    const listeners = {};
    let reads = 0;
    const app = {
        vault: {
            on: (event, cb) => { listeners[event] = cb; },
            getAbstractFileByPath: path => path === outline.path ? outline : path === pdf.path ? pdf : null,
            cachedRead: async () => { reads++; return content; },
        },
        metadataCache: { getFileCache: () => ({ headings }), getFirstLinkpathDest: () => pdf },
    };
    const range = title => chapterPageRange(app, outline.path, { linktext: pdf.path, page: 10 },
        new Map(), title, 30, { strict: true, pdfPath: pdf.path });
    const [parent, adenoma] = await Promise.all([range('Образования'), range('Аденома')]);
    assert.deepEqual([parent.toInclusive, adenoma.toInclusive], [20, 12]);
    assert.equal(reads, 1);
    assert.equal(await range('Другая глава'), null);
    listeners.modify(outline);
    assert.equal(adenoma.current(), false);
    assert.equal((await range('Аденома')).toInclusive, 12);
    assert.equal(reads, 2);
});

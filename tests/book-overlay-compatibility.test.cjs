const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./runtime.cjs');
const { isLibraryDocument } = load('library/LibrarySearchScope');
const { compareBookShelfEntries, selectShelfEntries } = load('library/RetrievalQuality');

test('the book source classifier recognizes typed notes and excludes translation files', () => {
    assert.equal(isLibraryDocument('Articles/consensus.md', { frontmatter: { type: 'article' } }), true);
    assert.equal(isLibraryDocument('Library/personal.md', { frontmatter: { type: 'note' } }), false);
    assert.equal(isLibraryDocument('Library/book.translations.md'), false);
});

test('the selected-book shelf preserves all chapters and ranks direct evidence first', () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({
        outlinePath: 'Library/book.md',
        heading: `Chapter ${i}`,
        chapterScore: i,
        score: 100 - i,
        retrievalQuality: { status: i === 0 ? 'partial' : 'direct' },
    }));
    assert.ok(compareBookShelfEntries(entries[0], entries[1]) > 0);
    const shelf = selectShelfEntries(entries, [], Infinity, true);
    assert.equal(shelf.length, 30);
    assert.equal(shelf[0].heading, 'Chapter 29');
    assert.equal(shelf.at(-1).heading, 'Chapter 0');
});

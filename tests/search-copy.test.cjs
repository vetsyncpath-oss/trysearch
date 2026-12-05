const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, methodClass } = require('./runtime.cjs');
const { formatSearchNotice, searchCopy } = load('library/SearchCopy');

test('search notice reports provider failures and file/chapter counts in their own units', () => {
    const notice = formatSearchNotice('obsidian', {
        reason: 'provider-timeout', total: 1, remaining: 1,
        additional: [
            { reason: 'parent-incomplete', total: 3000, remaining: 42 },
            { reason: 'unindexed-files', total: 323, remaining: 7 },
        ],
    });
    assert.match(notice, /найдены в заметках/);
    assert.match(notice, /оглавлениям не ответил вовремя/);
    assert.match(notice, /глав по связанным темам: 42/);
    assert.match(notice, /Переводов вне индекса: 7/);
    assert.doesNotMatch(notice, /1 из 1|термин не найден/iu);
});

test('results in translations use the source badge without a redundant popup', () => {
    assert.equal(formatSearchNotice('body'), undefined);
    assert.equal(formatSearchNotice('library'), undefined);
    assert.equal(formatSearchNotice('obsidian'), searchCopy.fromNotes);
});

test('an unverified shelf and incomplete-search reasons reach the chat without grounding', async () => {
    const Assembler = methodClass('chat/ContextAssembler.ts', 'ContextAssembler', ['runLibraryStage'], {
        DebugLogger: { ctx: { debug() {} } },
    });
    const cursor = { shelfOnly: true, shelf: [{ heading: 'Профильная глава' }] };
    const searchIncomplete = { reason: 'parent-incomplete', total: 2, remaining: 1 };
    const assembler = new Assembler();
    const retriever = {
        available: () => true,
        gather: async () => ({ source: 'none', cursor, searchIncomplete }),
        asGroundingText: () => { throw new Error('Discovery shelf cannot supply grounding'); },
    };
    assembler.plugin = { libraryRetriever: retriever };
    const result = await assembler.runLibraryStage({}, {}, 'тема запроса', new Set(), [], [], [], [], []);
    assert.equal(result.cursor, cursor);
    assert.equal(result.firstHit, undefined);
    assert.equal(result.searchIncomplete, searchIncomplete);
});

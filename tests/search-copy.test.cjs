const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, methodClass } = require('./runtime.cjs');
const { formatSearchNotice, searchCopy } = load('library/SearchCopy');

test('search notice reports incomplete chapter checks without a chapter count', () => {
    const notice = formatSearchNotice('obsidian', {
        reason: 'provider-timeout', total: 1, remaining: 1,
        additional: [
            { reason: 'parent-incomplete', total: 3000, remaining: 42 },
            { reason: 'unindexed-files', total: 323, remaining: 7 },
            { reason: 'linear-files', total: 18, remaining: 4 },
        ],
    });
    assert.match(notice, /найдены в заметках/);
    assert.match(notice, /оглавлениям не ответил вовремя/);
    assert.match(notice, /Проверка глав по связанным темам не завершена/);
    assert.doesNotMatch(notice, /42|3000/);
    assert.match(notice, /Вне индекса осталось проверить 7 из 323 переводов/);
    assert.match(notice, /в дополнительном проходе не проверено 4 из 18 переводов/i);
    assert.doesNotMatch(notice, /1 из 1|термин не найден/iu);
});

test('synthetic and inconsistent counts are omitted from incomplete-search notices', () => {
    const notice = formatSearchNotice('body', {
        reason: 'parent-incomplete', total: 1, remaining: 1,
        additional: [
            { reason: 'translation-error', total: 1, remaining: 1 },
            { reason: 'linear-files', total: 5, remaining: 9 },
        ],
    });
    assert.match(notice, /Проверка глав по связанным темам не завершена/);
    assert.match(notice, /Часть переводов не удалось прочитать/);
    assert.match(notice, /Проверка переводов не завершена/);
    assert.doesNotMatch(notice, /\d/);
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

test('a chapter miss limits both the notice and the model instruction to checked fragments', async () => {
    const notices = [];
    const Chat = methodClass('chat/ChatView.ts', 'ChatView', ['buildInChapterWordSearchSystemMessage'], {
        DebugLogger: { chat: null },
        Notice: class { constructor(text) { notices.push(text); } },
        buildStableHead: () => 'head',
        buildEmptyTail: () => 'empty-tail',
    });
    const chat = Object.assign(new Chat(), {
        libraryCursor: { bookName: 'Книга', availablePages: [1] },
        plugin: { libraryRetriever: { searchWithinChapter: async () => ({ found: false }) } },
        makeGroundingOpts: () => ({}),
    });
    const message = await chat.buildInChapterWordSearchSystemMessage('диагностика');
    assert.match(notices[0], /В проверенных фрагментах главы.*«диагностика»/);
    assert.match(message.content, /в проверенных фрагментах главы совпадений нет/);
    assert.match(message.content, /«Новая тема»/);
});

test('a usable library hit with active shelf coverage gets the answer-and-followup notice', () => {
    const incomplete = { reason: 'linear-files', total: 18, remaining: 4 };
    const running = { status: 'running' };
    const withCursor = (answeringFromLibrary, searchCoverage, shelfOnly = false) => ({
        answeringFromLibrary, cursor: { shelfOnly, searchCoverage },
    });
    assert.equal(formatSearchNotice('body', incomplete, withCursor(true, running)), searchCopy.answerWithShelf);
    for (const followup of [withCursor(false, running), withCursor(true, running, true),
        withCursor(true, { status: 'cancelled' }), withCursor(true, { status: 'complete' })]) {
        assert.match(formatSearchNotice('body', incomplete, followup), /не проверено 4 из 18 переводов/);
        assert.doesNotMatch(formatSearchNotice('body', incomplete, followup), /отвечу по нему|результаты поиска могут быть неполными/i);
    }
    assert.match(formatSearchNotice('obsidian', incomplete, withCursor(true, running)), /Совпадения найдены в заметках/);
    assert.equal(formatSearchNotice('body', undefined, withCursor(true, running)), undefined);
});

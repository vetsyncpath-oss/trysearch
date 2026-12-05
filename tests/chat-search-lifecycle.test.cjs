const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, methodClass } = require('./runtime.cjs');
const { SearchExecutionRegistry, scheduleSearchTask } = load('library/SearchExecution');
const { LibraryChapterMapIndex } = load('library/LibraryChapterMapIndex');

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function makeChat(registry) {
    const Chat = methodClass('chat/ChatView.ts', 'ChatView', [
        'clearConversation', 'cancelLibrarySearch', 'removeMessagesFrom', 'applyExpansionToCursor', 'stopProcessing', 'finishLibraryRequest',
    ], {
        Notice: class {},
        DebugLogger: { chat: null },
        resetSession: () => ({ sources: [] }),
        ChatView: { persistedStateByLeaf: new Map() },
        isSameCursorTarget: (first, second) => first.cursorId === second.cursorId,
        buildFooterFromCursor: cursor => ({ shelf: cursor.shelf }),
        syncExpandedShelf: (target, source) => { target.shelf = source.shelf; },
        window: { clearTimeout },
    });
    return Object.assign(new Chat(), {
        librarySearchChannel: 'chat:1',
        librarySearchScope: new AbortController(),
        librarySearchOwner: 'result',
        chapterMapReCheckTimer: null,
        settings: {},
        messages: [{ id: 'older' }, { id: 'result' }, { id: 'later' }],
        inputTextArea: { value: 'draft' },
        messagesContainer: { empty() {}, querySelector: () => null },
        plugin: { libraryRetriever: { cancelSearch: key => registry.cancel(key) } },
        updateContextIndicator() {},
        scheduleDiskPersist() {},
        refreshShelfForMessage() {},
    });
}

test('clearing a chat aborts its deferred lanes and leaves the neighboring channel active', async () => {
    const registry = new SearchExecutionRegistry();
    const visible = registry.begin('chat:1');
    const independent = registry.begin('chat:2');
    const background = visible.forkBackground(() => true);
    const chat = makeChat(registry);
    const previousScope = chat.librarySearchScope;
    const events = [];
    chat.chapterMapReadyUnsubscribe = () => events.push('map unsubscribed');
    chat.expansionReadyUnsubscribe = () => events.push('shelf unsubscribed');
    chat.libraryUI = { closeShelfDropdown: () => events.push('dropdown closed') };
    chat.chapterMapReCheckTimer = setTimeout(() => events.push('map timeout'), 0);
    scheduleSearchTask(background, () => events.push('deferred launch'), 0);
    await chat.clearConversation();
    await tick();
    assert.deepEqual(events, ['map unsubscribed', 'shelf unsubscribed', 'dropdown closed']);
    assert.deepEqual(chat.messages, []);
    assert.equal(chat.inputTextArea.value, '');
    assert.equal(previousScope.signal.aborted, true);
    assert.equal(chat.librarySearchScope.signal.aborted, false);
    assert.equal(background.signal.aborted, true);
    assert.equal(independent.signal.aborted, false);
});

test('removing a message cancels loading only when the owner is removed', () => {
    const registry = new SearchExecutionRegistry();
    const execution = registry.begin('chat:1');
    const chat = makeChat(registry);
    chat.removeMessagesFrom(2);
    assert.equal(execution.signal.aborted, false);
    chat.removeMessagesFrom(1);
    assert.equal(execution.signal.aborted, true);
});

test('a removed message or replaced cursor cannot publish any late shelf changes', () => {
    const chat = makeChat(new SearchExecutionRegistry());
    const snapshot = { cursorId: 'old', shelf: ['old'] };
    const update = { cursorId: 'old', shelf: ['old', 'new'] };
    chat.libraryCursor = { cursorId: 'fresh' };
    const footer = chat.lastLibraryFooter = { shelf: ['fresh'] };
    chat.applyExpansionToCursor(update, snapshot, 'result', 1);
    chat.libraryCursor = snapshot;
    chat.applyExpansionToCursor(update, snapshot, 'removed', 1);
    assert.deepEqual(snapshot.shelf, ['old']);
    assert.equal(chat.lastLibraryFooter, footer);
    chat.applyExpansionToCursor(update, snapshot, 'result', 1);
    assert.deepEqual(chat.lastLibraryFooter.shelf, ['old', 'new']);
});

test('cancelled chapter-map computation cannot publish an empty map or a late eager hit', async () => {
    const execution = new SearchExecutionRegistry().begin('chat:1');
    let resolveEntry;
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { resolveEntry = resolve; });
    const cursor = { outlinePath: 'book.translations.md', availablePages: [1] };
    let published = 0;
    const index = new LibraryChapterMapIndex({
        chapterCacheGeneration: 1,
        chapterMapReadyCallbacks: new Set([() => published++]),
        plugin: { bodySearchCache: { getChapterMapEntry: () => { entered(); return pending; } } },
    });
    const building = index.buildChapterMapInBackground(cursor, execution);
    await started;
    execution.cancel();
    await building;
    resolveEntry({ topicKeywords: new Map([['1', ['диагностика']]]) });
    await tick();
    assert.equal(cursor.chapterMap, undefined);
    assert.equal(published, 0);
});

test('background execution yields to interaction and still returns all steps in order', async () => {
    const execution = new SearchExecutionRegistry().begin('chat:1');
    let interacting = true;
    const background = execution.forkBackground(() => interacting);
    const order = [];
    setTimeout(() => { order.push('input'); interacting = false; }, 0);
    for (const item of [1, 2, 3]) await background.run(() => order.push(item));
    assert.deepEqual(order, ['input', 1, 2, 3]);
    assert.ok(background.getInteractionWaitMs() > 0);
    assert.equal(execution.stats().yields, 0);
});


test('continuous interaction gives concurrent readers a single short pause', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const background = new SearchExecutionRegistry().begin('chat:1').forkBackground(() => true);
    const readers = Promise.all([background.yield(), background.yield()]);
    t.mock.timers.tick(8);
    await readers;
    assert.equal(background.stats().yields, 1);
});

test('Stop cancels generation and the owning library queue while preserving other channels', () => {
    const registry = new SearchExecutionRegistry();
    const search = registry.begin('chat:1');
    const other = registry.begin('chat:2');
    const chat = makeChat(registry);
    const request = new AbortController();
    const stopped = [];
    chat.isProcessing = true;
    chat.activeBotMsgId = 'result';
    chat.messages[1].isLoading = true;
    chat.activeRequestController = request;
    chat.updateUIMessage = (...args) => stopped.push(args);
    chat.setLoadingState = () => {};
    chat.stopProcessing();
    assert.equal(search.signal.aborted, true);
    assert.equal(request.signal.aborted, true);
    assert.equal(other.signal.aborted, false);
    assert.equal(chat.librarySearchScope.signal.aborted, false);
    assert.deepEqual(stopped, [['result', '_Остановлено пользователем._', false]]);
});

test('a stopped deep search restores the reading position once', () => {
    const chat = makeChat(new SearchExecutionRegistry());
    const previousCursor = { cursorId: 'previous' };
    const previousSession = { cursor: previousCursor, sources: [] };
    chat.libraryRequestGeneration = 1;
    chat.libraryAbortSnapshot = { generation: 1, restoreIfEmpty: true, state: {
        cursor: previousCursor, session: previousSession, footer: { cursor: previousCursor }, sources: [],
        parts: { previous: true },
    } };
    chat.librarySession = { sources: [] };
    chat.setLoadingState = () => {};
    chat.rerenderLastLibraryFooter = () => {};
    chat.stopProcessing();
    assert.equal(chat.libraryCursor, previousCursor);
    assert.equal(chat.librarySession, previousSession);
    assert.deepEqual(chat.libraryContextParts, { previous: true });
    assert.equal(chat.libraryAbortSnapshot, null);
});

test('an empty deep search restores the previous cursor, preserving newly published shelves', () => {
    const chat = makeChat(new SearchExecutionRegistry());
    const previousCursor = { cursorId: 'previous' };
    const previousSession = { cursor: previousCursor, sources: [] };
    const pending = { generation: 2, restoreIfEmpty: true, state: {
        cursor: previousCursor, session: previousSession, footer: { cursor: previousCursor }, sources: [],
    } };
    chat.rerenderLastLibraryFooter = () => {};
    chat.librarySession = { sources: [] };
    chat.libraryAbortSnapshot = pending;
    chat.finishLibraryRequest(1, true);
    assert.equal(chat.libraryAbortSnapshot, pending);
    assert.equal(chat.libraryCursor, undefined);
    chat.finishLibraryRequest(2, false);
    assert.equal(chat.libraryCursor, previousCursor);

    const shelfOnly = { cursorId: 'discoveries', shelfOnly: true };
    chat.librarySession = { cursor: shelfOnly, sources: [] };
    chat.libraryCursor = shelfOnly;
    chat.libraryAbortSnapshot = pending;
    chat.finishLibraryRequest(2, true);
    assert.equal(chat.libraryCursor, shelfOnly);
    assert.equal(chat.libraryAbortSnapshot, null);
});

test('loading status updates text in place and ignores another or finished message', () => {
    const Chat = methodClass('chat/ChatView.ts', 'ChatView', ['updateSearchLoadingText']);
    const content = { textContent: 'Ищу информацию…' };
    const message = { id: 'current', isLoading: true, content: content.textContent };
    const chat = Object.assign(new Chat(), {
        activeBotMsgId: 'current', isProcessing: true, messages: [message],
        renderTokens: new Map(),
        messagesContainer: { querySelector: () => content },
    });
    chat.updateSearchLoadingText('old', 'Устаревший поиск');
    assert.equal(content.textContent, 'Ищу информацию…');
    chat.updateSearchLoadingText('current', 'Ищу по оглавлениям…');
    assert.equal(content.textContent, 'Ищу по оглавлениям…');
    assert.equal(message.content, content.textContent);
    assert.equal(chat.renderTokens.get('current'), 1);
    message.isLoading = false;
    chat.updateSearchLoadingText('current', 'Позднее событие');
    assert.equal(content.textContent, 'Ищу по оглавлениям…');
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { methodClass, load } = require('./runtime.cjs');

function fixture(replay) {
 const C = methodClass('chat/ChatView.ts', 'ChatView', ['subscribeExpansionReady'],
  { isSameCursorTarget: (a, b) => a.cursorId === b.cursorId, syncExpandedShelf: load('library/ShelfNavigation').syncExpandedShelf });
 const view = new C(), callbacks = new Set(), updates = [];
 view.plugin = { libraryRetriever: { getLastExpansionFor: () => replay,
  onExpansionReady: cb => { callbacks.add(cb); return () => callbacks.delete(cb); } } };
 view.applyExpansionToCursor = (ready, snapshot, message, n) => updates.push({ ready, snapshot, message, n });
 return { view, callbacks, updates, emit(cursor, n) { for (const cb of callbacks) cb(cursor, n); } };
}

test('each background wave updates the current cursor; unrelated events are ignored', () => {
 const f = fixture(), cursor = { cursorId: 'a', shelf: [] };
 f.view.subscribeExpansionReady(cursor, 'message');
 f.emit(cursor, 1); f.emit({ cursorId: 'other' }, 10); f.emit(cursor, 2); f.emit(cursor, 0);
 assert.deepEqual(f.updates.map(x => x.n), [1, 2, 0]);
 assert.equal(f.callbacks.size, 1);
 f.view.subscribeExpansionReady({ cursorId: 'b', shelf: [] }, 'next');
 assert.equal(f.callbacks.size, 1); f.emit(cursor, 3); assert.equal(f.updates.length, 3);
});

test('replay of an existing update does not prevent subscription to later waves', () => {
 const shelf = [{ heading: 'new' }], f = fixture({ addedCount: 0, shelf });
 const cursor = { cursorId: 'a', shelf: [] };
 f.view.subscribeExpansionReady(cursor, 'message'); f.emit(cursor, 2);
 assert.equal(f.updates[0].ready.shelf, shelf); assert.equal(f.updates[0].snapshot, cursor);
 assert.deepEqual(f.updates.map(x => x.n), [0, 2]);
});

test('reordered shared shelf preserves the selected chapter on cloned cursors',()=>{
 const {syncExpandedShelf}=load('library/ShelfNavigation');
 const a={outlinePath:'a.md',heading:'A',pageFrom:1,pageTo:5},b={outlinePath:'b.md',heading:'B',pageFrom:1,pageTo:5};
 const shared=[b,a],target={shelf:shared,currentIndex:0,outlinePath:'a.md',heading:'A',currentPage:2};
 syncExpandedShelf(target,{shelf:shared,currentIndex:1});
 assert.equal(target.shelf[target.currentIndex],a);
});

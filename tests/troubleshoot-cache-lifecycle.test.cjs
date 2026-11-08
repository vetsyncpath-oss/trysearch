const {test} = require('node:test');
const assert = require('node:assert/strict');
const {load, methodClass, DebugLogger} = require('./runtime.cjs');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const windowMock = {setTimeout, clearTimeout};

function queueProbe() {
 const C = methodClass('library/BodySearchCache.ts', 'BodySearchCache', ['processRebuildQueue'],
   {DebugLogger, window: windowMock, REBUILD_BATCH_SIZE: 2, REBUILD_BATCH_DELAY_MS: 1, REBUILD_DEBOUNCE_MS: 2});
 const p = new C(); Object.assign(p, {unloaded:false, rebuildInFlight:false, rebuildTimer:null,
   rebuildQueue:new Set(['a.translations.md']), inflightRebuilds:new Map(), markDirty() {}}); return p;
}

test('invalidation during an active rebuild is retried instead of dropped', async () => {
 const p = queueProbe(), previous = deferred(); let calls = 0;
 p.inflightRebuilds.set('a.translations.md', previous.promise);
 p.hasIndexedFile = () => false; p.rebuildFile = async () => { calls++; return {}; };
 const task = p.processRebuildQueue(); assert.equal(calls, 0); previous.resolve(null); await task;
 assert.equal(calls, 1); assert.equal(p.rebuildQueue.size, 0);
});

test('an already fresh result after waiting does not trigger a duplicate rebuild', async () => {
 const p = queueProbe(), previous = deferred(); let calls = 0;
 p.inflightRebuilds.set('a.translations.md', previous.promise);
 p.hasIndexedFile = () => true; p.rebuildFile = async () => { calls++; return {}; };
 const task = p.processRebuildQueue(); previous.resolve({}); await task; assert.equal(calls, 0);
});

test('unload waits for an existing save and then flushes a newer dirty snapshot', async () => {
 const C = methodClass('library/BodySearchCache.ts', 'BodySearchCache', ['unload'], {DebugLogger, window:windowMock});
 const p = new C(), previous = deferred(); let saves = 0, done = false;
 Object.assign(p, {unloaded:false,cacheGen:0,buildAbortController:null,buildCompletion:null,
   inflightRebuilds:new Map(),rebuildTimer:null,rebuildQueue:new Set(),saveTimer:null,
   savePromise:previous.promise,dirty:true,unsubscribeFromInvalidation(){},save:async()=>{saves++;}});
 const task = p.unload().then(()=>{done=true;}); await Promise.resolve();
 assert.equal(done,false); previous.resolve(); await task;
 assert.equal(saves,1); assert.equal(p.unloaded,true); assert.equal(p.dirty,false);
});

test('queue does not launch a rebuild after unloading while it waits for an older one', async () => {
 const p = queueProbe(), previous = deferred(); let calls = 0;
 p.inflightRebuilds.set('a.translations.md', previous.promise);
 p.hasIndexedFile = () => false; p.rebuildFile = async () => { calls++; return {}; };
 const task = p.processRebuildQueue(); p.unloaded = true; previous.resolve(); await task;
 assert.equal(calls,0); assert.equal(p.rebuildTimer,null);
});

test('store disposal unregisters all vault listeners and invalidates pending reads', async () => {
 const {getTranslationDocumentStore,disposeTranslationDocumentStore,StaleTranslationDocumentError} = load('pdf/TranslationDocumentStore');
 const oldRead = deferred(), refs = new Set(), file = {path:'a.md',stat:{mtime:1,size:1}};
 const app={vault:{getAbstractFileByPath:()=>file,cachedRead:()=>oldRead.promise,
   on:(event,callback)=>{const ref={event,callback};refs.add(ref);return ref;}, offref:ref=>refs.delete(ref)}};
 const store=getTranslationDocumentStore(app), task=store.get(file); await Promise.resolve();
 const rejected=assert.rejects(task, StaleTranslationDocumentError);
 assert.equal(refs.size,4); disposeTranslationDocumentStore(app); assert.equal(refs.size,0);
 oldRead.resolve('old'); await rejected;
 const fresh=getTranslationDocumentStore(app); assert.notEqual(fresh,store); assert.equal(refs.size,4);
 disposeTranslationDocumentStore(app); assert.equal(refs.size,0);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./runtime.cjs');
const { SearchExecution } = load('library/SearchExecution');
const { LibraryExtendedPass } = load('library/LibraryExtendedPass');

const row = (i, status = 'direct') => ({ outlinePath: `book${i % 3}.md`, heading: `Chapter ${i}`,
 score: i, retrievalQuality: { status, proximity: { level: 2 } } });
function setup(waves, shelf = []) {
 const host = { shelfAssembly: { preResolveShelfTranslations: async () => {} }, expansionReadyCallbacks: new Set() };
 const ext = new LibraryExtendedPass(host), execution = new SearchExecution();
 const cursor = { cursorId: 'cursor', shelf: shelf.slice(), currentIndex: shelf.length ? 0 : -1 };
 const bundle = { cursor }, qs = { execution, deferredBodySearch: waves };
 ext.maybeLaunchDeferredBodySearch(qs, bundle);
 return { ext, execution, cursor, bundle, qs, state: ext.bodyContinuations.get('cursor') };
}
function resumeAndWait(f) {
 return new Promise(resolve => {
  const cb = () => { if (f.ext.deferredBodyStatus('cursor') !== 'running') { f.ext.host.expansionReadyCallbacks.delete(cb); resolve(); } };
  f.ext.host.expansionReadyCallbacks.add(cb);
  assert.equal(f.ext.resumeDeferredBodySearch('cursor'), true);
 });
}

test('sufficient distinct sources pause before scanning; explicit continuation resumes in bounded waves', async () => {
 let scanned = 0;
 const f = setup(async function* () { for (let i = 0; i < 5; i++) { scanned++; yield [row(i + 10)]; } }, Array.from({length:5},(_,i)=>row(i)));
 try {
  await f.ext.driveDeferredBodySearch(f.state, true);
  assert.equal(scanned, 0); assert.equal(f.ext.deferredBodyStatus('cursor'), 'paused');
  await resumeAndWait(f); assert.equal(scanned, 2); assert.equal(f.ext.deferredBodyStatus('cursor'), 'paused');
  await resumeAndWait(f); assert.equal(scanned, 4);
  await resumeAndWait(f); assert.equal(scanned, 5); assert.equal(f.ext.deferredBodyStatus('cursor'), undefined);
 } finally { f.execution.cancel(); }
});

test('empty waves consume the automatic budget and do not scan the entire corpus', async () => {
 let scanned = 0;
 const f = setup(async function* () { for (let i = 0; i < 20; i++) { scanned++; yield []; } });
 try {
  await f.ext.driveDeferredBodySearch(f.state, true);
  assert.equal(scanned, 2); assert.equal(f.ext.deferredBodyStatus('cursor'), 'paused');
  await resumeAndWait(f); assert.equal(scanned, 4);
 } finally { f.execution.cancel(); }
});

test('a partial delivered answer is not treated as sufficient merely because the shelf is large', async () => {
 let scanned=0;
 const f=setup(async function*(){for(let i=0;i<4;i++){scanned++;yield []; }},Array.from({length:5},(_,i)=>row(i)));
 f.bundle.hits=[{retrievalQuality:{status:'partial'}}];
 try {await f.ext.driveDeferredBodySearch(f.state,true);assert.equal(scanned,2);}
 finally {f.execution.cancel();}
});

test('cancelling an in-flight continuation discards its result and removes the resume action', async () => {
 let release, started;
 const ready = new Promise(resolve => { started = resolve; });
 const f = setup(async function* () { started(); await new Promise(resolve => { release = resolve; }); yield [row(7)]; });
 const running = f.ext.driveDeferredBodySearch(f.state, true);
 await ready; f.execution.cancel(); release(); await running;
 assert.equal(f.ext.deferredBodyStatus('cursor'), undefined); assert.equal(f.cursor.shelf.length, 0);
 assert.equal(f.ext.resumeDeferredBodySearch('cursor'), false);
});

test('the global shelf limit retains selected rows and limits partial alternatives', async () => {
 const selected = { ...row(0), selected: true }, f = setup(async function* () {}, [selected]);
 try {
  const additions = [...Array.from({length:30},(_,i)=>row(i+1)), ...Array.from({length:20},(_,i)=>row(i+40,'partial'))];
  await f.ext.runDeferredBodySearch(f.qs,f.bundle,f.cursor,async function*(){ yield additions; });
  assert.equal(f.cursor.shelf.length, 24); assert.ok(f.cursor.shelf.includes(selected));
  assert.equal(f.cursor.shelf[f.cursor.currentIndex], selected);
  assert.ok(f.cursor.shelf.filter(x=>x.retrievalQuality.status==='partial').length <= 3);
 } finally { f.execution.cancel(); }
});

test('topic-only matches cannot flood a shelf for a specific breed', async () => {
 const f=setup(async function*(){},[row(0),row(1),row(2)]);
 f.cursor.searchRequirements=[{source:'breed',species:true,terms:['specific breed']}];
 try {
  await f.ext.runDeferredBodySearch(f.qs,f.bundle,f.cursor,async function*(){
   yield Array.from({length:20},(_,i)=>({...row(i+10,'partial'),retrievalQuality:{status:'partial',missing:['breed']}}));
  });
  assert.equal(f.cursor.shelf.filter(x=>x.retrievalQuality.status==='partial').length,3);
 } finally { f.execution.cancel(); }
});

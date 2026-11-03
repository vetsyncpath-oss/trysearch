const {test}=require('node:test'),assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');const {prepareShelfNavigation}=load('library/ShelfNavigation');
const e=n=>({outlinePath:'book.md',heading:n});
function fixture(){const a=e('A'),b=e('B');const cursor={cursorId:'same',shelf:[a],currentIndex:0};const view={messages:[{id:'m',libraryContext:{cursor}}],libraryCursor:{...cursor},lastLibraryFooter:{cursor:{...cursor},shelf:[a,b]}};return{view,a,b,cursor};}
test('deferred entry displayed in live footer is appended to the message cursor before clicking',()=>{
 const f=fixture();assert.equal(prepareShelfNavigation(f.view,'m',f.b),1);assert.equal(f.cursor.shelf[1].heading,'B');assert.equal(f.view.libraryCursor,f.cursor);
});
test('entry identity survives reordering and duplicate headings in different sources',()=>{
 const f=fixture();f.cursor.shelf=[f.b,f.a];assert.equal(prepareShelfNavigation(f.view,'m',f.b),0);
 const other={outlinePath:'other.md',heading:'B'};f.view.lastLibraryFooter.shelf.push(other);assert.equal(prepareShelfNavigation(f.view,'m',other),2);
});
test('a different search session cannot supply a missing chapter to an old message',()=>{
 const f=fixture();f.view.lastLibraryFooter.cursor.cursorId='other';assert.equal(prepareShelfNavigation(f.view,'m',f.b),-1);assert.equal(f.cursor.shelf.length,1);
});
test('UI click resolves rendered identity before invoking the external index handler',()=>{
 const {methodClass}=require('./runtime.cjs');const calls=[];
 const C=methodClass('library/LibraryUIController.ts','LibraryUIController',['switchShelfEntry'],{prepareShelfNavigation,Notice:class{constructor(){throw Error('unexpected notice');}}});
 const f=fixture();f.view.handleLibrarySwitchToShelfIndex=(id,index)=>{calls.push([id,index,f.view.messages[0].libraryContext.cursor.shelf[index].heading]);return Promise.resolve();};
 const ui=new C();ui.view=f.view;ui.switchShelfEntry('m',f.b);assert.deepEqual(calls,[['m',1,'B']]);
});

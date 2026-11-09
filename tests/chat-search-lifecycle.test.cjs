const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,load,TFile}=require('./runtime.cjs');
const {syncExpandedShelf}=load('library/ShelfNavigation');
const wait=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const logger=new Proxy({}, {get:(_,key)=>key==='group'?()=>()=>{}:()=>{}});
const Notice=class { constructor(){} };

function sendFixture(){
 const C=methodClass('chat/ChatView.ts','ChatView',['sendMessage','cancelChatSearch'],{
  ...load('library/BookSearch'),DebugLogger:{chat:logger},Notice,CHAT_HISTORY_CHAR_BUDGET:1000,
  getSafeChatHistoryChars:()=>1000,budgetMessages:x=>x,
 });
 const v=new C(),started=wait(),oldGate=wait(),aiStarted=wait(),aiGate=wait(),cancelled=[];
 Object.assign(v,{librarySearchChannel:'pane-one',activeRequestController:null,activeLibraryRollback:null,
  plugin:{settings:{apiProvider:'test'},libraryRetriever:{cancelSearch:key=>cancelled.push(key)},
   agentManager:{processUserRequest:async(_mode,_messages,_file,_model,_cb,opts)=>{aiStarted.resolve(opts.signal);return aiGate.promise;}}},
  inputTextArea:{value:'old',style:{}},imagePreviewContainer:{hide(){},empty(){}},commandDropdown:{value:'custom'},
  selectedCommand:'custom',messages:[],apiHistory:[],isHistoryEnabled:true,isProcessing:false,
  librarySession:{},libraryCursor:null,lastLibraryFooter:null,lastRoutedSources:[],libraryContextParts:null,
  setLoadingState(value){this.isProcessing=value;},updateContextIndicator(){},updateInputPlaceholder(){},
  prepareSendInput:async(text)=>({rawQuestion:text,finalUserText:text}),
  buildApiHistoryHead:async()=>{},addUIMessage(role,content,_image,_loading,id){this.messages.push({id,role,content});},
  nextMsgId:(()=>{let n=0;return role=>`${role}-${++n}`;})(),
  buildSystemMessageForSend:async q=>{if(q==='old'){started.resolve();await oldGate.promise;}},
  updateUIMessage(id,content){const m=this.messages.find(m=>m.id===id);if(m)m.content=content;},
  processSendResponse:async()=>{},rollbackLibraryStateAfterAbort(){this.rollbacks=(this.rollbacks||0)+1;},
 });
 return {v,started,oldGate,aiStarted,aiGate,cancelled};
}

test('stop during context then a new send cannot clear the new controller, history or loading state',async()=>{
 const f=sendFixture(), first=f.v.sendMessage();await f.started.promise;
 const oldController=f.v.activeRequestController;assert.ok(oldController);
 f.v.cancelChatSearch(true);f.v.setLoadingState(false);assert.equal(oldController.signal.aborted,true);
 f.v.inputTextArea.value='new';const second=f.v.sendMessage();const newSignal=await f.aiStarted.promise;
 f.oldGate.resolve();await first;
 assert.equal(f.v.isProcessing,true);assert.equal(f.v.activeRequestController.signal,newSignal);
 assert.equal(f.v.rollbacks,1);assert.deepEqual(f.v.apiHistory.map(m=>m.content),['new']);
 assert.ok(f.cancelled.every(key=>key==='pane-one'));
 f.aiGate.resolve('answer');await second;assert.equal(f.v.isProcessing,false);
});

test('a selected book remains scoped if it disappears while the message is being prepared',async()=>{
 const f=sendFixture(),file=new TFile('Library/Book.md');let exists=true,chosen,preparedWithScope,agentFile;
 f.v.app={vault:{getMarkdownFiles:()=>exists?[file]:[],getAbstractFileByPath:p=>exists&&p===file.path?file:null},
  metadataCache:{getFileCache:()=>({})}};
 f.v.inputTextArea.value='rabbits в [[Library/Book.md]]';f.v.lastActiveFile={path:'unrelated.md'};
 f.v.prepareSendInput=async(text,_retry,_signal,bookSearch)=>{preparedWithScope=bookSearch;exists=false;return{rawQuestion:text,finalUserText:text};};
 f.v.buildSystemMessageForSend=async(_q,_override,_messages,_signal,book)=>{chosen=book;};
 f.v.plugin.agentManager.processUserRequest=async(_mode,_messages,activeFile)=>{agentFile=activeFile;return 'done';};
 await f.v.sendMessage();
 assert.equal(preparedWithScope,true);assert.equal(chosen.kind,'matched');assert.equal(chosen.book.path,file.path);
 assert.equal(agentFile,null);
});

test('a delayed in-chapter result cannot overwrite a newer session after stop',async()=>{
 const C=methodClass('chat/ChatView.ts','ChatView',['buildInChapterWordSearchSystemMessage'],{DebugLogger:{chat:logger},Notice});
 const v=new C(),gate=wait(),controller=new AbortController(),original={currentPage:1,availablePages:[1,2],secondaryWords:[]};
 Object.assign(v,{libraryCursor:original,librarySession:{sources:[]},plugin:{libraryRetriever:{searchWithinChapter:()=>gate.promise}}});
 const running=v.buildInChapterWordSearchSystemMessage('term',controller.signal);
 controller.abort();const replacement={currentPage:99};v.libraryCursor=replacement;
 gate.resolve({found:true,page:2,pageText:'term'});
 await assert.rejects(running,e=>e.code==='SEARCH_CANCELLED');assert.equal(v.libraryCursor,replacement);
});

test('clear while searching cancels the old channel and removes cached library context',async()=>{
 const fakeClass={persistedStateByLeaf:new Map()};
 const C=methodClass('chat/ChatView.ts','ChatView',['clearConversation','cancelChatSearch'],{
  Notice,ChatView:fakeClass,resetSession:()=>({cursor:null,footer:null,sources:[]}),
 });
 const v=new C(),controller=new AbortController(),cancelled=[];let removed=0;
 Object.assign(v,{settings:{confirmClearChat:false},isProcessing:true,topicsGenerating:false,
  activeRequestController:controller,librarySearchChannel:'chat-a',activeLibraryRollback:()=>assert.fail('clear must not restore old context'),
  plugin:{libraryRetriever:{cancelSearch:key=>cancelled.push(key)},agentManager:{cancelActiveRequest:()=>removed++}},
  chapterMapReadyUnsubscribe:()=>removed++,expansionReadyUnsubscribe:()=>removed++,
  _lastLibraryText:'old source',_lastLibraryLabel:'old label',messages:[1],apiHistory:[1],
  inputTextArea:{value:'old'},messagesContainer:{empty(){}},updateContextIndicator(){},scheduleDiskPersist(){},
  setLoadingState(value){this.isProcessing=value;},persistKey:'pane',
 });
 await v.clearConversation();assert.equal(controller.signal.aborted,true);assert.deepEqual(cancelled,['chat-a']);
 assert.equal(v.activeRequestController,null);assert.equal(v.isProcessing,false);assert.equal(v._lastLibraryText,'');
 assert.equal(v._lastLibraryLabel,'');assert.deepEqual(v.messages,[]);assert.deepEqual(v.apiHistory,[]);assert.equal(removed,3);
});

test('a later expansion keeps a chapter selected during the background search',()=>{
 const C=methodClass('chat/ChatView.ts','ChatView',['applyExpansionToCursor'],{
  syncExpandedShelf,isSameCursorTarget:(a,b)=>!!a&&!!b&&a.cursorId===b.cursorId,
  buildFooterFromCursor:c=>({cursor:c,shelf:c.shelf,heading:c.heading}),
 });
 const a={outlinePath:'a',heading:'A',page:1},b={outlinePath:'b',heading:'B',page:2};
 const original={cursorId:'id',outlinePath:'a',heading:'A',currentPage:1,currentIndex:0,shelf:[a,b]};
 const selected={...original,outlinePath:'b',heading:'B',currentPage:2,currentIndex:1,shelf:[a,b]};
 const v=new C();v.libraryCursor=selected;v.messages=[{id:'m',libraryContext:{cursor:original}}];v.refreshShelfForMessage=()=>{};
 v.applyExpansionToCursor({...original,shelf:[b,a],currentIndex:1},original,'m',1);
 assert.equal(v.libraryCursor.heading,'B');assert.equal(v.lastLibraryFooter.heading,'B');
 assert.equal(v.libraryCursor.shelf[v.libraryCursor.currentIndex],b);
 assert.equal(v.messages[0].libraryFooter.heading,'A');
});

test('chapter-map events for another chapter of the same search do not overwrite the selected chapter',()=>{
 const previous=global.window;global.window={setTimeout:()=>1,clearTimeout(){}};
 try {
  const C=methodClass('chat/ChatView.ts','ChatView',['subscribeChapterMapReady'],{
   ChatView:{CHAPTER_MAP_READY_TIMEOUT_MS:30000},
   isSameCursorTarget:(a,b)=>!!a&&!!b&&a.cursorId===b.cursorId,
   buildFooterFromCursor:c=>({heading:c.heading,cursor:c}),
  });
  const a={cursorId:'id',outlinePath:'a',pdfLinktext:'a.pdf',heading:'A',chapterFrom:1,chapterTo:3};
  const b={...a,outlinePath:'b',pdfLinktext:'b.pdf',heading:'B',chapterFrom:4,chapterTo:6};
  let callback,refresh=0;const v=new C();v.libraryCursor=b;v.chapterMapReCheckTimer=null;
  v.plugin={libraryRetriever:{onChapterMapReady:cb=>{callback=cb;return ()=>{};}}};
  v.messages=[{id:'m',libraryContext:{cursor:{...a}}}];v.refreshChapterMapForMessage=()=>refresh++;
  v.subscribeChapterMapReady(a,'m');callback({...b,chapterMap:[{page:4}]});
  assert.equal(refresh,0);assert.equal(a.chapterMap,undefined);
  callback({...a,chapterMap:[{page:1}]});assert.equal(refresh,1);
  assert.equal(v.libraryCursor,b);assert.equal(v.libraryCursor.chapterMap,undefined);
  assert.equal(v.lastLibraryFooter,undefined);assert.equal(v.messages[0].libraryFooter.heading,'A');
 } finally {global.window=previous;}
});

test('chapter-map requests for the same cursor coalesce and stop without a late callback',async()=>{
 const C=methodClass('library/LibraryChapterMapIndex.ts','LibraryChapterMapIndex',['buildChapterMapInBackground','buildChapterMap'],{
  DebugLogger:{lib:logger},TFile,yieldToEventLoop:async()=>{},
 });
 const v=new C(),gate=wait(),started=wait(),controller=new AbortController();let lookups=0,callbacks=0;
 v.chapterMapInFlight=new WeakMap();v.fillChapterMapFromEagerCache=async()=>{};
 v.host={chapterCacheGeneration:0,ensurePdfHelper:()=>true,resolvePdfFileCached:()=>new TFile('a.pdf'),
  pdfHelper:{findTranslationFile:()=>{lookups++;started.resolve();return gate.promise;}},
  chapterMapReadyCallbacks:new Set([()=>callbacks++])};
 const cursor={pdfLinktext:'a.pdf',outlinePath:'a.md',availablePages:[1,2]};
 const first=v.buildChapterMapInBackground(cursor,controller.signal),second=v.buildChapterMapInBackground(cursor,controller.signal);
 await started.promise;assert.equal(lookups,1);controller.abort();await Promise.all([first,second]);
 gate.resolve(null);assert.equal(callbacks,0);assert.equal(cursor.chapterMap,undefined);
});

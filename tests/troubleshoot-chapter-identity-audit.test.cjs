const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger}=require('./runtime.cjs');
const q=load('library/RetrievalQuality'),scoring=load('library/LibraryScoring');
const evidence=load('library/SearchEvidence'),parents=load('library/ParentBodySearch');
const nav=load('library/ShelfNavigation'),outline=load('library/LibraryOutlineIndex');
const quality={status:'direct',matched:['лечение'],missing:[],weak:[],topicAligned:true,reason:'local-source-evidence',evidence:'лечение'};
const candidate=page=>({filePath:'book.md',noteName:'book',heading:'Лечение',headingRaw:`Лечение [[book.pdf#page=${page}]]`,score:10,queryEvidence:'topic'});
const shelf=page=>({outlinePath:'book.md',bookName:'book',heading:'Лечение',headingRaw:`Лечение [[book.pdf#page=${page}]]`,score:10,retrievalQuality:quality});

test('different chapter anchors survive candidate, parent, supported-count and shelf deduplication',()=>{
 const a=candidate(10),b=candidate(30),a2={...candidate(10),score:5};
 assert.equal(scoring.dedupCandidatesByShelfKey([a,b,a2]).length,2);
 assert.equal(parents.parentBodyCandidates([a,b,a2]).length,2);
 assert.equal(evidence.supportedResultCount([a,b,a2]),2);
 assert.equal(q.selectShelfEntries([shelf(10),shelf(30),shelf(10)],[]).length,2);
 const C=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['groupAndSelectByBook'],
  {DebugLogger,...scoring});const p=new C();
 assert.equal(p.groupAndSelectByBook([a,b,a2],{},5,{se:{}}).selected.length,2);
});

test('navigation resolves the selected repeated title to its actual PDF anchor',()=>{
 const first=shelf(10),second=shelf(30),cursor={cursorId:'query',shelf:[first,second],currentIndex:0};
 const view={messages:[{id:'message',libraryContext:{cursor}}]};
 assert.equal(nav.prepareShelfNavigation(view,'message',second,cursor),1);
});

test('the outline parser keeps a PDF path and page from a link below the heading',async()=>{
 const content='# Treatment\n[[dir/clinical.pdf#page=31]]\n';
 const headings=[{level:1,heading:'Treatment',position:{start:{offset:0},end:{offset:11}}}];
 const found=await outline.extractHeadingsWithPages(headings,content,'book.md');
 assert.equal(found[0].page,31);assert.equal(found[0].linktext,'dir/clinical.pdf');
});

test('the result keeps its raw chapter anchor during shelf finalization',()=>{
 const concept={source:'лечение',terms:['лечение'],isMain:true,class:'nosology',weight:1,synonyms:[]};
 const hit={filePath:'book.md',noteName:'book',heading:'Лечение',headingRaw:candidate(30).headingRaw,text:'лечение',source:'pdf',pdfName:'book.pdf',pdfPage:35};
 const result=q.completeSearchBundle({source:'library',hits:[hit],cursor:{shelf:[shelf(10),shelf(30)],currentIndex:1}},[concept],{});
 assert.equal(result.cursor.shelf.length,2);assert.equal(result.cursor.shelf[result.cursor.currentIndex].headingRaw,candidate(30).headingRaw);
});

test('a duplicate unchecked shelf row cannot hide the verified row for the same chapter',()=>{
 const unchecked={...shelf(10),needsSourceCheck:true,score:100};
 const verified={...shelf(10),needsSourceCheck:false,score:1};
 const result=q.selectShelfEntries([unchecked,verified],[]);
 assert.equal(result.length,1);assert.equal(result[0],verified);assert.equal(result[0].isWeakAlternative,false);
});

test('allowing partial navigation does not reinsert a duplicate after a better row wins',()=>{
 const cs=[{source:'needle',terms:['needle'],isMain:true,class:'nosology',weight:1,synonyms:[]},
  {source:'kidney',terms:['kidney'],isMain:false,class:'anatomy',weight:1,synonyms:[]}];
 const weak={...shelf(10),heading:'needle',matchExcerpt:'needle',retrievalQuality:undefined,needsSourceCheck:false};
 const strong={...weak,matchExcerpt:'needle kidney'};
 const bundle={source:'none',hits:[],cursor:{shelf:[weak,strong],currentIndex:0}};
 q.validateSearchBundle(bundle,cs,{}, {allowPartialHit:true});
 assert.equal(bundle.cursor.shelf.length,1);assert.equal(bundle.cursor.shelf[0],strong);assert.equal(bundle.cursor.currentIndex,0);
});

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {load,methodClass,TFile,DebugLogger,u,score}=require('./runtime.cjs');
const q=load('library/RetrievalQuality');
const concept=(source,main=true)=>({source,terms:[source],class:'nosology',isMain:main,weight:1});
const concepts=[concept('уремия'),concept('анемия',false)];
const requirements=q.searchRequirements(concepts);
const entry=(name,text,score=1)=>({outlinePath:`${name}.md`,bookName:name,heading:name,score,retrievalQuality:q.assessRetrieval(name,text,requirements)});
const candidate=(name,score=1)=>({filePath:`${name}.md`,noteName:name,heading:name,headingRaw:`# ${name}`,sectionText:'Текст раздела',score,queryEvidence:'related'});
const hit=(name,text)=>({filePath:`${name}.md`,noteName:name,heading:name,text,source:'section'});
const bundle=hits=>({note:null,source:hits.length?'library':'none',hits,alternatives:[]});

test('shelf keeps good sources first and uses only as many weak alternatives as needed to reach five',()=>{
 const direct=entry('Уремия и анемия','Уремия и анемия',50);
 const partial=entry('Уремия','Общие сведения',40);
 const weaker=[entry('Нефрит','Общие сведения',10),entry('Диета','Диета',30),entry('Терапия','Лечение',20),entry('Контроль','Проверка',5)];
 const shelf=q.selectShelfEntries([weaker[0],direct,...weaker.slice(1),partial],requirements);
 assert.equal(shelf.length,5);assert.equal(shelf[0],direct);assert.equal(shelf[1],partial);
 assert.deepEqual(shelf.slice(2).map(e=>e.heading),['Диета','Терапия','Нефрит']);
 assert.ok(shelf.slice(2).every(e=>e.isWeakAlternative&&!e.isTopMatch));
});

test('strong answers retain real candidate alternatives without adding weak text to the answer',()=>{
 const original=hit('Уремия и анемия','Уремия и анемия: подтверждённые сведения.');
 const candidates=['A','B','C','D','E','F'].map((name,i)=>candidate(name,10-i));
 const result=q.completeSearchBundle(bundle([original]),concepts,{shelfCandidates:candidates});
 assert.equal(result.hits.length,1);assert.equal(result.hits[0].filePath,original.filePath);
 assert.equal(result.cursor.shelf.length,5);assert.equal(result.cursor.shelf[0].heading,original.heading);
 assert.ok(result.cursor.shelf.slice(1).every(e=>e.isWeakAlternative&&e.needsSourceCheck));
 assert.equal(new Set(result.cursor.shelf.map(e=>e.outlinePath)).size,5);
});

test('fewer than five actual candidates are never padded with fabricated entries',()=>{
 const result=q.completeSearchBundle(bundle([hit('Уремия и анемия','Уремия и анемия')]),concepts,{shelfCandidates:[candidate('A')]});
 assert.equal(result.cursor.shelf.length,2);
});

test('an unconfirmed candidate-only shelf survives revalidation without fabricating a hit',()=>{
 const candidates=['A','B','C','D','E','F'].map((name,i)=>candidate(name,10-i));
 const qs={shelfCandidates:candidates,roleTelemetry:{tokens:[{token:'уремия'},{token:'анемия'}]}};
 let result=q.completeSearchBundle(bundle([]),concepts,qs);result=q.completeSearchBundle(result,concepts,qs);
 assert.equal(result.source,'none');assert.equal(result.hits.length,0);assert.equal(result.cursor.shelf.length,5);
 assert.equal(result.cursor.currentIndex,-1);assert.equal(result.cursor.shelfOnly,true);
 assert.ok(result.cursor.shelf.every(e=>e.isWeakAlternative));
 const core=load('library/LibraryCore');
 const session=core.updateSessionFromAssembled(core.createEmptySession(),{coverage:'empty',sources:[],libraryCursor:result.cursor});
 assert.equal(session.footer.shelfSize,5);assert.equal(session.sources.length,0);
 const old={cursor:null,footer:null,sources:[{path:'old.md'}]};
 assert.equal(core.updateSessionFromBundle(old,result).sources.length,0);
 assert.equal(core.updateSessionFromAssembled(old,{coverage:'empty',sources:old.sources,libraryCursor:result.cursor}).sources.length,0);
 const S=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['asGroundingText']);const summary=new S();summary.host={DEFAULT_MAX_CHARS:10000};
 const context=summary.asGroundingText(result);assert.match(context,/Подтверждённый фрагмент.*не загружен/);assert.match(context,/кандидаты для ручной проверки/);
});

test('chat variable keeps the candidate-only shelf when no verified hit was found',async()=>{
 const candidates=['A','B','C','D','E'].map((name,i)=>candidate(name,10-i));
 const result=q.completeSearchBundle(bundle([]),concepts,{shelfCandidates:candidates});
 const S=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['asGroundingText']);const summary=new S();summary.host={DEFAULT_MAX_CHARS:10000};
 const C=methodClass('main.ts','NoteAIAssistantPlugin',['resolveLibraryVariable'],{TFile,Notice:class{},getSafeLibraryContextChars:(_p,n)=>n,getContextWindow:()=>100000});
 const p=new C();p.settings={libraryPageMaxChars:5000,libraryContextMaxChars:10000,apiProvider:'test'};
 p.libraryRetriever={gather:async()=>result,asGroundingText:(b,max)=>summary.asGroundingText(b,max)};
 const output=await p.resolveLibraryVariable('уремия анемия',null);
 assert.equal(output.cursor.shelf.length,5);assert.equal(output.cursor.shelfOnly,true);assert.match(output.text,/Подтверждённый фрагмент.*не загружен/);
});

test('a manually opened weak candidate is available with an explicit unverified warning',async()=>{
 const e=entry('Нефрит','Данные о нефрите');e.isWeakAlternative=true;e.needsSourceCheck=true;
 const cursor={shelf:[e],currentIndex:-1,shelfOnly:true,searchRequirements:requirements,originalQuery:'уремия анемия',
  availablePages:[0],currentPage:0,chapterFrom:0,chapterTo:0,bookName:'Нефрит',heading:'Нефрит',kind:'article'};
 const opened={note:null,source:'library',hits:[hit('Нефрит','Данные о нефрите')],cursor:{...cursor,currentIndex:0}};
 const C=methodClass('library/LibraryRetriever.ts','LibraryRetriever',['gatherSwitchToShelfIndex'],{DebugLogger});const p=new C();
 p.isBodyChapterSwitchTarget=()=>false;p.cursorNav={gatherSwitchToShelfIndex:async()=>opened};
 const result=await p.gatherSwitchToShelfIndex(cursor,0);assert.equal(result.hits.length,1);
 assert.equal(result.hits[0].retrievalQuality.status,'unverified');assert.equal(result.cursor.shelfOnly,false);
 const S=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['asGroundingText']);const s=new S();s.host={DEFAULT_MAX_CHARS:10000,makeCiteWithAlias:()=>''};
 assert.match(s.asGroundingText(result),/Слабый источник: соответствие запросу не подтверждено/);
});

test('comparison of a manually selected weak chapter remains labelled unverified',async()=>{
 const weak=entry('Нефрит','Данные о нефрите');weak.isWeakAlternative=true;
 const C=methodClass('library/LibraryChapterSummary.ts','LibraryChapterSummary',['gatherMultipleShelfChapters'],{DebugLogger,TFile});
 const p=new C();p.host={ensurePdfHelper:()=>false,bodyContour:{appendOutlineNoteFallback:async(b,e)=>{b.hits.push(hit(e.heading,'Данные о нефрите'));}}};
 const result=await p.gatherMultipleShelfChapters({shelf:[weak],currentIndex:-1,searchRequirements:requirements},[0]);
 assert.equal(result.hits[0].retrievalQuality.status,'unverified');
});

test('normal cold linear search indexes at most 60 new files and reports the remaining scope',async()=>{
 const source=fs.readFileSync(require('node:path').join(__dirname,'../library/BodySearch.ts'),'utf8');const match=source.match(/export const LINEAR_L1_MAX_FILES_DEFAULT\s*=\s*(\d+)/);
 assert.ok(match);const limit=Number(match[1]);assert.equal(limit,60);
 const chapter=load('library/ChapterSearch'),paths=Array.from({length:100},(_,i)=>`book-${i}.translations.md`),reports=[];let requested;
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['findRareTerms','scoreMatch','scoreFilesFromTermsCache','hashConcepts'],
  {...u,...score,...chapter,DebugLogger,pickLinearSource:()=> 'L1',LINEAR_L1_MAX_FILES_DEFAULT:limit});
 const p=new C();Object.assign(p,{plugin:{settings:{}},queryCache:new Map(),fileTermsGen:0,MAX_QUERY_CACHE:50,fileTermsCache:new Map(),
  getBodySearchCache:()=>null,getAllTransPaths:()=>paths,buildFileTermsForCandidates:async(_c,cap)=>{requested=cap;for(const path of paths.slice(0,cap))p.fileTermsCache.set(path,new Set(['уремия']));},
  parseFile:async path=>({pdfPath:path+'.pdf',pages:new Map([[1,{ru:'Уремия',en:''}]])})});
 await p.findRareTerms([concept('уремия')],{minConcepts:1,onIncomplete:r=>reports.push(r)});
 assert.equal(requested,60);assert.deepEqual(reports,[{reason:'linear-files',total:100,remaining:40}]);assert.equal(p.queryCache.size,0);
});

test('coverage filter preserves real discarded candidates for the shelf and rejects missing paths',async()=>{
 const scoring=load('library/LibraryScoring');
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['collectCandidates'],
  {DebugLogger,TFile,...scoring,isMainConcept:c=>c.isMain===true});
 const p=new C(),items=['A','B','C','D','E','F','missing'].map((name,i)=>({...candidate(name,10-i),matchKind:'heading'}));
 p.host={plugin:{settings:{}},app:{vault:{getAbstractFileByPath:path=>path==='missing.md'?null:new TFile(path)}},readTagsByPath:()=>[]};
 p.collectBuildCandidates=async()=>items;p.bodyCheckPass=async()=>{};p.a1TermPagesCitizenship=async()=>{};p.b1MapRescuePass=async()=>{};
 p.collectCoverageFilter=()=>[items[0]];p.collectLogResults=()=>{};
 const qs={se:{},trace:null};const filtered=await p.collectCandidates([],[],[],[],1,false,qs);
 assert.equal(filtered.length,1);assert.deepEqual(qs.shelfCandidates.map(c=>c.filePath),items.slice(0,6).map(c=>c.filePath));
});

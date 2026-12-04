const {test}=require('node:test'), assert=require('node:assert/strict');
const {load,TFile,methodClass,DebugLogger}=require('./runtime.cjs');
const q=load('library/RetrievalQuality');
const concepts=[{source:'карцинома',terms:['карцинома'],class:'nosology',isMain:true}];
test('matching title is a route, not proof of an unrelated or empty page',()=>{
 const req=q.searchRequirements(concepts);
 for(const text of ['', 'Расположение и лечение']){const x=q.assessRetrieval('Карцинома',text,req);assert.equal(x.status,'partial');assert.equal(x.reason,'heading-only');}
 assert.equal(q.assessRetrieval('Карцинома','Карцинома характеризуется инвазией.',req).status,'direct');
 assert.equal(q.assessRetrieval('Карцинома','Расположение и лечение',req,'',undefined,true).status,'direct');
});
test('unresolvable links do not consume read quota, and anchor survives three hints',async()=>{
 const file=new TFile('book.translations.md'), pdf=new TFile('book.pdf'), reads=[];
 const host={app:{vault:{getAbstractFileByPath:p=>p===file.path?file:p===pdf.path?pdf:null,on(){}}},
 resolvePdfFileCached:(name)=>name==='good.pdf'?pdf:null,headingForExtraction:h=>h,
 pdfHelper:{findTranslationFile:async()=>file,getTranslationForPages:async(_f,pages)=>{reads.push(pages);return new Map(pages.map(p=>[p,p===10?'Карцинома и ее лечение.':'Прочие ткани.']));}}};
 const base={heading:'Карцинома',filePath:'a.md',queryEvidence:'topic',retrievalQuality:{status:'partial'}};
 const bad=Array.from({length:3},()=>({...base,headingRaw:'Карцинома [[bad.pdf#page=10]]'}));
 const good={...base,headingRaw:'Карцинома [[good.pdf#page=10]]',indexPageHints:{translationPath:file.path,from:1,to:20,pages:[11,12,13]}};
 await load('library/CandidatePageProof').verifyCandidatePages(host,[...bad,good],concepts,{se:{}});
 assert.deepEqual(reads,[[11,12,10]]);assert.equal(good.resolvedPageProof.page,10);
});
test('unsupported title triggers recovery rather than counting towards threshold',async()=>{
 let called=0;const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...load('library/LibraryScoring'),...load('library/SearchEvidence')});
 const collector=new C();collector.host={extendedPass:{runQueryFallbackChain:async()=>{called++;return {extendedCandidates:[]}}}};
 const candidate={heading:'Карцинома',filePath:'book',queryEvidence:'topic',matchKind:'heading',sectionText:'',score:100};
 const qs={se:{unifiedExtendedPass:true,extendedPassMinCandidates:5},plan:load('library/LibrarySearchPlanner').buildSearchPlan(concepts,null)};
 await collector.filterAndFallbackCandidates([candidate],concepts,{deepMode:false},{hits:[],source:'none'},[],qs);
 assert.equal(candidate.retrievalQuality.reason,'heading-only');assert.equal(called,1);
});
test('markdown fallback trusts real section boundaries but not a filename as a heading',async()=>{
 const C=methodClass('library/LibraryObsidianFallback.ts','LibraryObsidianFallback',['obsidianScanMarkdownFiles'],{...load('TextUtils'),DebugLogger,TFile});
 const p=new C(),files=[new TFile('Library/Карцинома.md'),new TFile('Library/section.md')];
 p.host={app:{vault:{getMarkdownFiles:()=>files,cachedRead:async f=>f===files[0]?'Unrelated paragraph.':'# Карцинома\n\nОписание лечения.'}},readTagsByPath:()=>[]};
 const matches=await p.obsidianScanMarkdownFiles(concepts);
 assert.deepEqual(matches.map(m=>m.file.path),['Library/section.md']);assert.equal(matches[0].markdownSectionVerified,true);
});

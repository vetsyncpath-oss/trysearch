const {test}=require('node:test'),assert=require('node:assert/strict');
const {load,TFile,methodClass,DebugLogger}=require('./runtime.cjs');
const {verifyCandidatePages}=load('library/CandidatePageProof');
const concepts=[{source:'эритропоэтин',terms:['эритропоэтин','erythropoietin'],class:'drug',isMain:true},{source:'анемия',terms:['анемия','anemia'],class:'nosology',isMain:true}];
function fixture(text='Показания и клиническое применение: Epoetin alfa используется для лечения анемии.'){
 const pdf=new TFile('Papich.pdf'),file=new TFile('Papich.translations.md'),reads=[];
 const host={app:{vault:{getAbstractFileByPath:p=>p===file.path?file:p===pdf.path?pdf:null,on(){}}},resolvePdfFileCached:()=>pdf,headingForExtraction:h=>h,pdfHelper:{findTranslationFile:async()=>file,getTranslationForPages:async(f,pages)=>{reads.push(pages);return new Map(pages.map(p=>[p,text]));}}};
 const candidate={heading:'Epoetin Alfa (Erythropoietin)',headingRaw:'Epoetin Alfa (Erythropoietin) [[Papich.pdf#page=363]]',filePath:file.path,noteName:'Papich',score:100,queryEvidence:'topic',sectionText:'',matchKind:'heading',retrievalQuality:{status:'partial'}};
 const qs={plan:load('library/LibrarySearchPlanner').buildSearchPlan(concepts,null),se:{unifiedExtendedPass:true,extendedPassMinCandidates:5}};
 return {host,candidate,qs,reads,file};
}
test('Papich indication page repairs the gate before corpus fallback',async()=>{
 const f=fixture();let fallbacks=0;f.host.extendedPass={runQueryFallbackChain:async()=>{fallbacks++;return{extendedCandidates:[]};}};
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...load('library/LibraryScoring'),...load('library/SearchEvidence')});
 const c=new C();c.host=f.host;await c.filterAndFallbackCandidates([f.candidate],concepts,{deepMode:false},{hits:[],source:'none'},[],f.qs);
 assert.equal(fallbacks,0);assert.equal(f.candidate.retrievalQuality.status,'direct');assert.deepEqual(f.reads,[[363]]);assert.equal(f.candidate.resolvedPageProof.page,363);
});
test('one direct article does not prevent the stronger book candidate from proving its page',async()=>{
 const f=fixture();f.host.extendedPass={runQueryFallbackChain:async()=>({extendedCandidates:[]})};
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...load('library/LibraryScoring'),...load('library/SearchEvidence')});
 const c=new C();c.host=f.host;
 const article={...f.candidate,filePath:'article.md',heading:'Erythropoietin anemia',headingRaw:'Erythropoietin anemia',score:40,sectionText:'Erythropoietin anemia'};
 await c.filterAndFallbackCandidates([f.candidate,article],concepts,{deepMode:true},{hits:[],source:'none'},[],f.qs);
 assert.equal(f.candidate.retrievalQuality.status,'direct');assert.deepEqual(f.reads,[[363]]);
});
test('bounded page hints exclude addresses outside the chapter; wrong text is not proof',async()=>{
 const f=fixture('Эпинефрин. Анестезия.');f.candidate.indexPageHints={translationPath:f.file.path,from:363,to:364,pages:[900,364,363]};
 await verifyCandidatePages(f.host,[f.candidate],concepts,f.qs);assert.deepEqual(f.reads,[[364,363]]);assert.equal(f.candidate.resolvedPageProof,undefined);
});
test('proof invalidates on same-stat document modification',async()=>{
 const f=fixture();await verifyCandidatePages(f.host,[f.candidate],concepts,f.qs);const proof=f.candidate.resolvedPageProof;
 assert.ok(proof.current());load('pdf/TranslationDocumentStore').getTranslationDocumentStore(f.host.app).invalidate(f.file.path);assert.equal(proof.current(),false);
});
test('a broad outline ancestor cannot turn an unrelated PDF page into direct proof',async()=>{
 const f=fixture('Fluid therapy: the catheter was placed.');
 const cs=[{source:'hypovolemia',terms:['hypovolemia'],class:'nosology',isMain:true},
  {source:'fluid therapy',terms:['fluid therapy'],class:'procedure',isMain:true}];
 f.candidate.heading='Fluid therapy';f.candidate.headingRaw='Fluid therapy [[Papich.pdf#page=363]]';
 f.candidate.headingChain=['Hypovolemia'];
 await verifyCandidatePages(f.host,[f.candidate],cs,{se:{}});
 assert.equal(f.candidate.resolvedPageProof,undefined);
 const checked=load('library/RetrievalQuality').assessRetrieval(f.candidate.heading,'Fluid therapy: the catheter was placed.',
  load('library/RetrievalQuality').searchRequirements(cs));
 assert.equal(checked.status,'partial');
});
test('a broad outline ancestor does not close the fallback gate before final validation',async()=>{
 const f=fixture('Fluid therapy: the catheter was placed.');let fallbacks=0;
 const cs=[{source:'hypovolemia',terms:['hypovolemia'],class:'nosology',isMain:true},
  {source:'fluid therapy',terms:['fluid therapy'],class:'procedure',isMain:true}];
 f.candidate.heading='Fluid therapy';f.candidate.headingRaw='Fluid therapy [[Papich.pdf#page=363]]';
 f.candidate.headingChain=['Hypovolemia'];f.candidate.sectionText='The catheter was placed.';
 f.host.extendedPass={runQueryFallbackChain:async()=>{fallbacks++;return{extendedCandidates:[]};}};
 const C=methodClass('library/LibraryCandidateCollector.ts','LibraryCandidateCollector',['filterAndFallbackCandidates'],{DebugLogger,...load('library/LibraryScoring'),...load('library/SearchEvidence')});
 const collector=new C();collector.host=f.host;
 const qs={plan:load('library/LibrarySearchPlanner').buildSearchPlan(cs,null),se:{unifiedExtendedPass:true,extendedPassMinCandidates:5}};
 await collector.filterAndFallbackCandidates([f.candidate],cs,{}, {hits:[],source:'none'},[],qs);
 assert.equal(fallbacks,1);assert.equal(f.candidate.retrievalQuality.status,'partial');
});
test('at most three candidates are read and direct results cause no reads',async()=>{
 const f=fixture('Unrelated text');await verifyCandidatePages(f.host,Array.from({length:9},()=>({...f.candidate})),concepts,f.qs);assert.equal(f.reads.length,3);
 f.reads.length=0;await verifyCandidatePages(f.host,[{...f.candidate,retrievalQuality:{status:'direct'}}],concepts,f.qs);assert.equal(f.reads.length,0);
});
test('ordinary shelf delivery reuses the verified page with its own citation',async()=>{
 const f=fixture();await verifyCandidatePages(f.host,[f.candidate],concepts,f.qs);
 const C=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['resolvePdfAndAlternatives'],{DebugLogger,...load('library/QueryConstraints')});
 const s=new C();s.host={...f.host,makeCiteWithAlias:(path,page)=>`${path}#page=${page}`,extractPdfLink:()=>{throw Error('must not reopen another page');}};
 const bundle={hits:[],alternatives:[],source:'none'};
 await s.resolvePdfAndAlternatives([f.candidate],[],true,[],bundle,concepts,f.qs);
 assert.equal(bundle.hits.length,1);assert.equal(bundle.hits[0].pdfPage,363);assert.equal(bundle.hits[0].rawCite,'Papich.pdf#page=363');assert.equal(bundle.hits[0].retrievalQuality.status,'direct');
});
test('page proof, candidate and complete shelf bundle support structuredClone without functions',async()=>{
 const f=fixture();await verifyCandidatePages(f.host,[f.candidate],concepts,f.qs);
 assert.equal(typeof f.candidate.resolvedPageProof.current,'function');
 assert.equal(typeof f.candidate.originalBodyEvidence.current,'function');
 const cloned=structuredClone(f.candidate);
 assert.equal(cloned.resolvedPageProof.page,363);
 assert.equal(cloned.originalBodyEvidence.current,undefined);
 assert.equal(cloned.resolvedPageProof.current,undefined);
 const bundle=load('library/RetrievalQuality').completeSearchBundle({hits:[{filePath:f.file.path,noteName:'Papich',heading:f.candidate.heading,text:f.candidate.resolvedPageProof.text,source:'pdf',pdfName:'Papich.pdf',pdfPage:363}],source:'library'},concepts,{...f.qs,shelfCandidates:[f.candidate]});
 assert.doesNotThrow(()=>structuredClone(bundle));
 load('pdf/TranslationDocumentStore').getTranslationDocumentStore(f.host.app).invalidate(f.file.path);
 assert.equal(f.candidate.originalBodyEvidence.current(),false);
 assert.equal(f.candidate.resolvedPageProof.current(),false);
});

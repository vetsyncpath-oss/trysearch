const {test}=require('node:test'),assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');const {scoreProximity}=load('library/SearchProximity');const q=load('library/RetrievalQuality');
const concepts=[{source:'эритропоэтин',terms:['эритропоэтин','erythropoietin'],class:'drug',isMain:true},{source:'анемия',terms:['анемия','anemia'],class:'nosology',isMain:true}];const requirements=q.searchRequirements(concepts);
const distant='erythropoietin '+('other words '.repeat(30))+'anemia';
const page={pages:[{page:363,text:'erythropoietin\n\nanemia'}]};
const chapter={pages:[{page:363,text:'erythropoietin'},{page:364,text:'anemia'}],chapter:{from:363,to:365,verified:true}};
test('phrase > paragraph > page > chapter with aliases and inflections',()=>{
 const inputs=[['эритропоэтин при анемии',undefined], [distant,undefined],['',page],['',chapter]];
 const scores=inputs.map(([text,ctx])=>q.assessRetrieval('Treatment',text,requirements,'',ctx));
 assert.deepEqual(scores.map(s=>s.proximity.tier),['phrase','paragraph','page','chapter']);assert.ok(scores.every(s=>s.status==='direct'));
 const ranks=scores.map(q.qualityRank);assert.ok(ranks.every((r,i)=>!i||r<ranks[i-1]));
});
test('a specific breed participates in proximity without generic dogs proving the breed',()=>{
 const breed={source:'кавалер-кинг-чарльз-спаниель',terms:['cavalier king charles spaniel'],class:'species',isMain:false};
 const lab={source:'тромбоциты',terms:['platelets'],class:'laboratory',isMain:true};
 const r=q.searchRequirements([breed,lab]);
 const near=q.assessRetrieval('Haematology','Cavalier King Charles Spaniel platelets.',r);
 const far=q.assessRetrieval('Haematology','',r,'',{pages:[{page:1,text:'Cavalier King Charles Spaniel'},{page:100,text:'Platelets'}],chapter:{from:1,to:100,verified:true}});
 assert.equal(near.status,'direct');assert.equal(far.status,'direct');
 assert.equal(far.proximity.tier,'chapter');assert.ok(q.qualityRank(near)>q.qualityRank(far));
 assert.notEqual(q.assessRetrieval('Haematology','Dogs have platelets.',r).status,'direct');
 const mismatch=load('library/LibraryScoring').computeSpeciesMismatchPenalty('Feline platelet disorders',[breed]);
 assert.equal(mismatch.mismatch,true);assert.ok(mismatch.penalty<1);
});
test('a bounded explicit breed acronym agrees with index coverage',()=>{
 const breed={source:'кавалер-кинг-чарльз-спаниель',terms:['cavalier king charles spaniel','ckcs'],abbreviations:['ckcs'],class:'species'};
 const lab={source:'тромбоциты',terms:['platelets'],class:'laboratory',isMain:true};
 assert.equal(q.assessRetrieval('Haematology','CKCS platelets.',q.searchRequirements([breed,lab])).status,'direct');
 assert.notEqual(q.assessRetrieval('Haematology','BACKCS platelets.',q.searchRequirements([breed,lab])).status,'direct');
});
test('a specific breed keeps a small fallback instead of dozens of topic-only chapters',()=>{
 const breed={source:'кавалер-кинг-чарльз-спаниель',terms:['cavalier king charles spaniel'],class:'species'};
 const lab={source:'тромбоциты',terms:['platelets'],class:'laboratory',isMain:true};
 const req=q.searchRequirements([breed,lab]);
 const generic=q.assessRetrieval('Platelets','Platelets',req);
 const exact=q.assessRetrieval('Platelets','Cavalier King Charles Spaniel platelets',req);
 const rows=Array.from({length:20},(_,i)=>({outlinePath:`book${i}`,heading:'Platelets',score:20-i,retrievalQuality:generic}));
 assert.equal(q.selectShelfEntries(rows,req).length,5);
 assert.equal(q.selectShelfEntries([{outlinePath:'exact',heading:'Platelets',score:1,retrievalQuality:exact},...rows],req).length,4);
});
test('unknown or crossed chapter boundaries cannot prove joint coverage',()=>{
 assert.equal(q.assessRetrieval('Treatment','',requirements,'',{...chapter,chapter:{from:363,to:363,verified:true}}).status,'partial');
 assert.equal(q.assessRetrieval('Treatment','',requirements,'',{...chapter,chapter:{from:363,to:365,verified:false}}).status,'partial');
});
test('soft aspect aliases influence proximity without excluding the disease chapter',()=>{
 const cs=[{source:'трихобластома',terms:['trichoblastoma','hair germ tumor'],class:'nosology',isMain:true},{source:'морфология',terms:['morphology','histologic appearance'],class:'subsubject',isMain:false}];const r=q.searchRequirements(cs);
 const near=q.assessRetrieval('Tumor','hair germ tumor histologic appearance',r);
 const only=q.assessRetrieval('Trichoblastoma','General information',r);
 assert.equal(near.proximity.tier,'phrase');assert.equal(only.status,'partial');assert.ok(q.qualityRank(near)>q.qualityRank(only));
});
test('proximity cannot override explicit species or direction conflicts',()=>{
 const r=q.searchRequirements([{source:'повышение',terms:['increased'],isMain:true,class:'laboratory'},{source:'ГГТ',terms:['GGT'],class:'laboratory'}]);
 assert.notEqual(q.assessRetrieval('Decreased GGT','increased GGT',r,'повышение ГГТ').status,'direct');
});
test('matching a word inside a synonym cannot count as a multi-concept phrase',()=>{
 const score=scoreProximity('','urinary retention',[{source:'a',terms:['urinary retention']},{source:'b',terms:['retention']}]);assert.notEqual(score.tier,'phrase');
});
test('a single multiword concept has phrase priority, but its single-word alias does not',()=>{
 const cs=[{source:'карцинома надпочечника',terms:['адренокортикальная карцинома','опухоль']}];
 const phrase=scoreProximity('','у собак с адренокортикальной карциномой',cs);
 const single=scoreProximity('','у собаки диагностирована опухоль',cs);
 assert.equal(phrase.tier,'phrase');assert.equal(single.tier,'paragraph');assert.ok(phrase.level>single.level);
});
test('phrase combinations never cross sentence or paragraph boundaries',()=>{
 const cs=[{source:'лечение',terms:['erythropoietin']},{source:'болезнь',terms:['anemia']}];
 for(const text of ['erythropoietin. anemia','erythropoietin; anemia','erythropoietin\n\nanemia'])
  assert.notEqual(scoreProximity('',text,cs,{pages:[{page:1,text}]}).tier,'phrase');
 assert.equal(scoreProximity('','erythropoietin при anemia',cs).tier,'phrase');
});
test('page and verified chapter evidence retain separate page boundaries',()=>{
 const cs=[{source:'a',terms:['erythropoietin']},{source:'b',terms:['anemia']}];
 const page=scoreProximity('','',cs,{pages:[{page:1,text:'erythropoietin\n\nanemia'}]});
 const chapter=scoreProximity('','',cs,{pages:[{page:1,text:'erythropoietin'},{page:2,text:'anemia'}],chapter:{from:1,to:2,verified:true}});
 const unknown=scoreProximity('','',cs,{pages:[{page:1,text:'erythropoietin'},{page:2,text:'anemia'}],chapter:{from:1,to:2,verified:false}});
 assert.equal(page.tier,'page');assert.equal(chapter.tier,'chapter');assert.equal(unknown.tier,'partial');assert.ok(page.level>chapter.level);
});
test('final validation retains bounded chapter coverage when all supporting pages are delivered',()=>{
 const hits=chapter.pages.map(p=>({filePath:'Papich.md',noteName:'Papich',heading:'Treatment',text:p.text,source:'pdf',pdfName:'Papich.pdf',pdfPage:p.page,proximityContext:chapter}));
 const bundle=q.validateSearchBundle({hits,source:'library'},concepts,{});
 assert.equal(bundle.hits.length,2);assert.ok(hits.every(hit=>hit.retrievalQuality.proximity.tier==='chapter'));assert.doesNotThrow(()=>structuredClone(bundle));
});
test('shelf ranking applies proximity before raw score and remaps current entry',()=>{
 const near=q.assessRetrieval('Treatment','erythropoietin anemia',requirements);
 const far=q.assessRetrieval('Treatment','',requirements,'',chapter);
 const entries=[{outlinePath:'far',heading:'Treatment',score:1000,retrievalQuality:far},{outlinePath:'near',heading:'Treatment',score:1,retrievalQuality:near}];
 assert.deepEqual(q.selectShelfEntries(entries,requirements).map(e=>e.outlinePath),['near','far']);
});
test('a long paragraph is not rejected merely because terms exceed the old window',()=>{
 const quality=q.assessRetrieval('Treatment','erythropoietin '+('background '.repeat(200))+'anemia',requirements);
 assert.equal(quality.status,'direct');assert.equal(quality.proximity.tier,'paragraph');
});
test('a chapter title is not synthetically adjacent to a distant paragraph',()=>{
 const quality=q.assessRetrieval('Erythropoietin','anemia',requirements,'',{pages:[{page:364,text:'anemia'}],chapter:{from:363,to:365,verified:true}});
 assert.equal(quality.proximity.tier,'chapter');assert.equal(quality.status,'direct');
});
test('multi-page PDF text cannot masquerade as a single page',()=>{
 const text='[стр. 363]\nerythropoietin\n\n[стр. 364]\nanemia';
 const result=q.assessRetrieval('Treatment',text,requirements,'',{pages:[{page:363,text}]});
 assert.equal(result.status,'partial');assert.notEqual(result.proximity.tier,'page');
});
test('the returned proof uses the best paragraph rather than the first subject mention',()=>{
 const cs=[{source:'трихобластома',terms:['trichoblastoma'],class:'nosology',isMain:true},{source:'морфология',terms:['morphology'],class:'subsubject',isMain:false}];
 const quality=q.assessRetrieval('Chapter','Trichoblastoma general information.\n\nTrichoblastoma morphology.',q.searchRequirements(cs));
 assert.equal(quality.proximity.tier,'phrase');assert.equal(quality.evidence,'Trichoblastoma morphology.');
});

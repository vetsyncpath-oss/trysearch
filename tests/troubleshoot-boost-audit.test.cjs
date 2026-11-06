const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,TFile}=require('./runtime.cjs');
const thematic=load('library/LibraryThematicTags'),scoring=load('library/LibraryScoring');

test('frontmatter tags with a hash participate in drug class boost and score',()=>{
 const file=new TFile('book.md');
 const tags=scoring.readTags({metadataCache:{getFileCache:()=>({frontmatter:{tags:['#Фармакология']},tags:[]})}},file);
 assert.deepEqual(tags,['фармакология']);
 const match=thematic.matchBookTags(tags,['drug']);assert.equal(match.matchKind,'class');
 assert.equal(thematic.matchBookTags(['#фармакология'],['drug']).matchKind,'class');
 const cfg=thematic.resolveThematicBoostConfig({thematicClassBoostMultiplier:6},{domainPriorityMode:false,domainBoostCap:10});
 const factor=thematic.computeThematicBoostByKind(cfg,match.matchKind);assert.equal(factor,6);
 const input={preScore:10,softFilterPenalty:1,coveragePenalty:1,subsubjectBoost:1,thematicBoost:factor,coverageBonus:1,bodyMatchBonus:1};
 assert.equal(scoring.applySoftPenalties(input).finalScore,60);
});

test('disabling domain boost retains the class boost for a combined match',()=>{
 const cfg=thematic.resolveThematicBoostConfig({domainBookBoostEnabled:false,thematicClassBoostMultiplier:6,thematicDomainClassBoostMultiplier:2},null);
 assert.equal(thematic.computeThematicBoostByKind(cfg,'both'),6);
 assert.equal(thematic.computeThematicBoostByKind(cfg,'domain'),1);
});

test('class-weighted score matters when ordinary sources have comparable evidence',()=>{
 const q=load('library/RetrievalQuality');
 const quality=level=>({status:'direct',matched:['prednisolone','dog'],missing:[],weak:[],topicAligned:true,reason:'local-source-evidence',evidence:'prednisolone dog',proximity:{level}});
 const book={outlinePath:'book',bookName:'Papich',heading:'Prednisolone',score:90,retrievalQuality:quality(1)};
 const article={outlinePath:'article',bookName:'Case',heading:'Prednisolone dog',score:49,retrievalQuality:quality(1)};
 assert.deepEqual(q.selectShelfEntries([article,book],[]).map(e=>e.bookName),['Papich','Case']);
});

test('a canine and feline PDF filename cannot impose a cat-only penalty on dogs',()=>{
 const dog={source:'собака',terms:['собака','dog','canine'],class:'species',isMain:false};
 const heading='3.12 Prednisolone or prednisone [[pdf-Canine and Feline Respiratory Medicine.pdf#page=25]]';
 const result=scoring.computeSpeciesMismatchPenalty(heading,[dog],{noteName:'Canine and Feline Respiratory Medicine'});
 assert.equal(result.penalty,1);assert.equal(result.mismatch,false);
 assert.equal(scoring.computeSpeciesMismatchPenalty('Prednisolone in cats',[dog]).penalty,0.3);
});

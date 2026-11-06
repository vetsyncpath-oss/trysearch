const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const {shelfPreview}=load('library/ShelfPreview');
const {shelfDisplayText}=load('library/ShelfDisplay');
const q=load('library/RetrievalQuality');
const requirements=[{source:'анемия',terms:['анемия','anemia'],abbreviations:[]}];
const entry={outlinePath:'book.md',heading:'Epoetin alfa',score:10};
test('heading, topic and deferred candidates show stored source evidence without body metadata',()=>{
 for(const queryEvidence of ['heading','topic','related']) {
  const p=shelfPreview({...entry,queryEvidence,retrievalQuality:{evidence:'Применяют при анемии у кошек.'}},requirements);
  assert.equal(p.label,'Фрагмент');assert.match(p.text,/анемии/);assert.deepEqual(p.matchedTerms,['анемии']);
 }
});
test('body preview prefers the ranked evidence paragraph and falls back to the original snippet',()=>{
 const e={...entry,originalBodyEvidence:{pages:[{snippet:'Anemia body snippet'}]},retrievalQuality:{evidence:'Anemia selected paragraph'}};
 assert.equal(shelfPreview(e,requirements).text,'Anemia selected paragraph');
 delete e.retrievalQuality;assert.equal(shelfPreview(e,requirements).text,'Anemia body snippet');
});
test('preview centers on a multiword alias and uses its actual source spelling for highlighting',()=>{
 const p=shelfPreview({...entry,matchExcerpt:'Начало. '.repeat(80)+'При renal failure назначают лечение.'},[{source:'почечная недостаточность',terms:['renal failure'],abbreviations:[]}]);
 assert.match(p.text,/^…/);assert.match(p.text,/renal failure/);assert.deepEqual(p.matchedTerms,['renal failure']);assert.ok(p.text.length<300);
});
test('heading fallback is distinguished from source text; invalid body proof is not displayed',()=>{
 assert.equal(shelfPreview(entry,requirements).label,'Заголовок');
 const p=shelfPreview({...entry,matchExcerpt:'stale anemia',retrievalQuality:{evidence:'stale anemia'},originalBodyEvidence:{current:()=>false,pages:[{snippet:'stale anemia'}]}},requirements);
 assert.equal(p.label,'Заголовок');assert.equal(p.text,'Epoetin alfa');
});
test('PDF layout metadata is excluded from visible previews',()=>{
 const p=shelfPreview({...entry,matchExcerpt:'%% {"ot":"hidden anemia"} %%\n**Анемия** диагностирована.'},requirements);
 assert.equal(p.text,'Анемия диагностирована.');assert.deepEqual(p.matchedTerms,['Анемия']);
});
test('revalidation retains five source-backed candidates even without legacy matchExcerpt',()=>{
 const concepts=[{source:'анемия',terms:['анемия','anemia'],class:'nosology',isMain:true,weight:1,synonyms:[]}];
 const req=q.searchRequirements(concepts);
 const shelf=Array.from({length:5},(_,i)=>({...entry,outlinePath:`book${i}.md`,heading:`Treatment ${i}`,chapterEvidence:{pages:[]},retrievalQuality:q.assessRetrieval(`Treatment ${i}`,'Indicated for anemia.',req)}));
 const bundle={hits:[],source:'library',cursor:{shelf,currentIndex:0,searchRequirements:req}};
 q.validateSearchBundle(bundle,concepts,{});
 assert.equal(bundle.cursor.shelf.length,5);assert.ok(bundle.cursor.shelf.every(e=>e.retrievalQuality.status==='direct'));
});
test('preview highlights both the main concept and its aliased aspect',()=>{
 const p=shelfPreview({...entry,matchExcerpt:'Trichoblastoma: microscopic morphology.'},[{source:'трихобластома',terms:['trichoblastoma'],aspects:[{source:'морфология',terms:['microscopic morphology']}]}]);
 assert.deepEqual(p.matchedTerms,['Trichoblastoma','microscopic morphology']);
});
test('display formatting preserves meaningful names, aliases, page references and paragraphs',()=>{
 assert.equal(shelfDisplayText('## **Renal** [[folder/Note#part|failure]] [[Book.pdf#page=42]]'), 'Renal failure стр. 42');
 assert.equal(shelfDisplayText('First.\n\n- **Second** [source](https://example.com)\n- Third',true), 'First.\n\n• Second source\n• Third');
 assert.equal(shelfDisplayText('GENE_NAME and _italic_'), 'GENE_NAME and italic');
});

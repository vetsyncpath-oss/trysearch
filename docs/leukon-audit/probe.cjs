// Run with node probe.cjs /path/to/v22.8-source
const assert = require('node:assert/strict');
const {load,TFile} = require(require('path').resolve(process.argv[2],'tests/runtime.cjs'));
const Q = load('library/RetrievalQuality');
const {resolvePdfFile} = load('library/LibraryPdfResolution');
const terms = [["кролики", "кролик", "rabbit", "rabbits", "oryctolagus cuniculus", "european rabbit", "domestic rabbit", "bunny", "домашний кролик", "декоративный кролик", "крольчиха", "крольчата"], ["ретикулоциты", "reticulocytes", "reticulocyte count", "ret", "absolute reticulocyte count", "рет", "число ретикулоцитов"]];
for (const kind of ['laboratory','entity']) {
  const req = Q.searchRequirements(terms.map((terms,i)=>({source:terms[0], terms,
    isMain:!!i, weight:1, synonyms:[], class:i?kind:'species'})));
  const enabled = Q.concentrationForSpecies(req);
  console.log(kind, 'species concentration',enabled);
  assert.equal(enabled,kind==='entity');
  function row(book,heading,text,score) {
    const retrievalQuality=Q.assessRetrieval(heading,text,req,'кролики ретикулоциты');
    assert.equal(retrievalQuality.status,'direct');
    return {bookName:book,outlinePath:book+'.md',heading,retrievalQuality,score,chapterScore:score};
  }
  const refs=row('A','REFERENCES p.157','Rabbits. Reticulocyte count.',0.483);
  const target=row('A','LEUKON p.1062','Rabbit reticulocytes.',100);
  for(const r of [refs,target]) console.log(r.heading,r.score,r.retrievalQuality.proximity,Q.qualityRank(r.retrievalQuality));
  const others=Array.from('BCDEF',(b,i)=>row(b,'Other '+b,'Rabbit reticulocytes.',55-i));
  const order=Q.selectShelfEntries([target,refs,...others],req);
  console.log(order.map(e=>e.heading).join(' > '));
  assert.equal(order.indexOf(target),enabled?0:6);
}
const ghost=new TFile('pdf-Book.pdf.md');
const pdf=Object.assign(new TFile('Book.pdf'),{extension:'pdf'});
const app={metadataCache:{getFirstLinkpathDest:()=>ghost},vault:{getAbstractFileByPath:()=>null,getFiles:()=>[pdf,ghost]}};
const found=resolvePdfFile(app,'pdf-Book.pdf#page=10','');
console.log('mock resolver returns',found?.path);
assert.equal(found,ghost);

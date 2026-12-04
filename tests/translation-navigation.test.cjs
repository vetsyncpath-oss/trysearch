const {test}=require('node:test');
const assert=require('node:assert/strict');
const {methodClass,TFile}=require('./runtime.cjs');
const logger={warn(){},debug(){}};
const C=methodClass('pdf/PdfTranslationHelper.ts','PdfTranslationHelper',['findTranslationFile'],{TFile,DebugLogger:{pdf:logger},PdfTranslationHelper:{TRANSLATION_MEMO_NEGATIVE_TTL_MS:60000}});
function fixture(memo){
 const pdf=new TFile('book.pdf'),translation=new TFile('book.translations.md');
 const plugin={pdfToMdMap:new Map([[pdf.path,translation.path]]),storage:{findTranslationFileForPdf(){throw Error('unexpected slow path');}}};
 const h=new C();h.getPlugin=()=>plugin;h.translationFileMemo=new Map([[pdf.path,{file:memo,ts:Date.now()}]]);
 h.app={vault:{getAbstractFileByPath:p=>p===translation.path?translation:null}};
 return {h,pdf,translation,plugin};
}
test('live translation mapping overrides a fresh negative memo used by PDF navigation',async()=>{
 const {h,pdf,translation}=fixture(null);assert.equal(await h.findTranslationFile(pdf),translation);
 assert.equal(h.translationFileMemo.get(pdf.path).file,translation);
});
test('remapped translation overrides an old positive memo',async()=>{
 const {h,pdf,translation}=fixture(new TFile('old.translations.md'));assert.equal(await h.findTranslationFile(pdf),translation);
});
test('a genuine missing translation still uses its negative cache without storage scans',async()=>{
 const {h,pdf,plugin}=fixture(null);plugin.pdfToMdMap.clear();assert.equal(await h.findTranslationFile(pdf),null);
});
test('shelf source path bypasses negative memo while translation map is incomplete',async()=>{
 const {h,pdf,translation,plugin}=fixture(null);plugin.pdfToMdMap.clear();
 assert.equal(await h.findTranslationFile(pdf,undefined,translation.path),translation);
});
test('live remapping wins over an existing shelf translation hint',async()=>{
 const {h,pdf,translation}=fixture(null);const old=new TFile('old.translations.md');
 h.app.vault.getAbstractFileByPath=p=>p===old.path?old:p===translation.path?translation:null;
 assert.equal(await h.findTranslationFile(pdf,undefined,old.path),translation);
});
test('missing shelf source does not turn a real negative into a false positive',async()=>{
 const {h,pdf,plugin}=fixture(null);plugin.pdfToMdMap.clear();assert.equal(await h.findTranslationFile(pdf,undefined,'deleted.md'),null);
});
test('outline switch uses known PDF/page without requiring a stored raw citation and forwards source identity',async()=>{
 const N=methodClass('library/LibraryCursorNavigator.ts','LibraryCursorNavigator',['switchResolvePdf'],{TFile});
 const n=new N(),pdf=new TFile('book.pdf'),trans=new TFile('known.md');let path;
 n.host={ensurePdfHelper:()=>true,makeCiteWithAlias:()=> 'cite',extractPdfLink:()=>{throw Error('unexpected outline extraction');},resolvePdfFileCached:()=>pdf,pdfHelper:{findTranslationFile:async(p,e,hint)=>{path=hint;return trans;}}};
 const result=await n.switchResolvePdf({pdfLinktext:pdf.path,page:12,transFilePath:trans.path},{});
 assert.equal(result.transFile,trans);assert.equal(result.link.page,12);assert.equal(path,trans.path);
});
test('mixed body shelf routes an appended outline entry through outline navigation',async()=>{
 const N=methodClass('library/LibraryCursorNavigator.ts','LibraryCursorNavigator',['gatherSwitchToShelfIndex']);const n=new N();let route;
 n.host={newQueryState:()=>({}),bodyContour:{gatherBodySwitchToIndex:()=>{route='body';}}};
 n.gatherSwitchBook=()=>{route='outline';};const cursor={isBodyShelf:true,shelf:[{heading:'Added chapter'},{pdfLinktext:'book.pdf',page:12}]};
 await n.gatherSwitchToShelfIndex(cursor,0);assert.equal(route,'outline');
 await n.gatherSwitchToShelfIndex(cursor,1);assert.equal(route,'body');
});
test('preview translation status distinguishes an incomplete map from a proven missing file',async()=>{
 const {load,DebugLogger,u}=require('./runtime.cjs');
 const N=methodClass('library/LibraryShelfAssembly.ts','LibraryShelfAssembly',['preResolveShelfTranslations'],{TFile,DebugLogger,...u});
 const n=new N();const pdf=new TFile('book.pdf'),trans=new TFile('known.md');
 n.host={resolvePdfFileCached:()=>pdf,app:{vault:{getAbstractFileByPath:p=>p===trans.path?trans:null}}};
 n.getTranslationPluginFast=()=>({pdfToMdMap:new Map()});
 const entries=[{pdfLinktext:'book.pdf',hasTranslation:false,pageCount:10},{transFilePath:trans.path}];
 await n.preResolveShelfTranslations(entries);assert.equal(entries[0].hasTranslation,undefined);assert.equal(entries[1].hasTranslation,true);
});


test('page context delegates translation readiness to the bounded file resolver', async () => {
 const Helper = methodClass('pdf/PdfTranslationHelper.ts', 'PdfTranslationHelper', ['getTranslationContext'], { TFile });
 const helper = new Helper();
 helper.getPlugin = () => ({ get isReady() { assert.fail('redundant unbounded readiness wait'); } });
 const pdf = new TFile('book.pdf');
 helper.findTranslationFile = async file => {
  assert.equal(file, pdf);
  return null;
 };
 helper.logDebug = () => {};
 assert.equal(await helper.getTranslationContext({}, pdf), null);
});

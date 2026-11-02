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

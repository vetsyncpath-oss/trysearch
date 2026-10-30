const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const {DebugLogger,TFile}=require('./runtime.cjs');
// Compile the real method WITH its real static fields. No global limit bindings:
// the regression was exactly an unqualified identifier emitted by transpilation.
function fixture(){
 const file=path.join(__dirname,'../library/LibraryRetriever.ts');
 const ast=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
 const cls=ast.statements.find(n=>ts.isClassDeclaration(n)&&n.name.text==='LibraryRetriever');
 const names=new Set(['KIND_CACHE_MAX','PDF_BINARY_PAGE_CACHE_MAX','resolveFileKindCached']);
 const members=cls.members.filter(n=>n.name&&names.has(n.name.getText(ast))).map(n=>n.getText(ast));
 assert.equal(members.length,3);
 const code=ts.transpileModule('class LibraryRetriever { '+members.join('\n')+' }; return LibraryRetriever;', {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const files=new Map(),calls=[];
 const detectLibraryFileKindV2=async(app,p,link,count,content,binary)=>{calls.push(p);binary.set(p+'.pdf',100);return {kind:count>30?'book':'article',confidence:'translated-low'};};
 const C=new Function('TFile','DebugLogger','detectLibraryFileKindV2',code)(TFile,DebugLogger,detectLibraryFileKindV2);
 const h=new C();Object.assign(h,{kindCache:new Map(),pdfBinaryPageCache:new Map(),kindContentCache:new Map(),app:{vault:{getAbstractFileByPath:p=>files.get(p)}}});
 return {h,files,calls};
}
test('cold classification returns normally, warm cache reuses result, metadata changes refresh it',async()=>{
 const {h,files,calls}=fixture(),f=new TFile('book.md');files.set(f.path,f);
 assert.deepEqual(await h.resolveFileKindCached(f.path,null,100),{kind:'book',confidence:'translated-low'});
 await h.resolveFileKindCached(f.path,null,100);assert.equal(calls.length,1);
 f.stat.mtime++;await h.resolveFileKindCached(f.path,null,100);assert.equal(calls.length,2);
 assert.equal((await h.resolveFileKindCached(f.path,null,10)).kind,'article');assert.equal(calls.length,3);
});
test('both caches enforce their real limits without throwing or discarding newest entry',async()=>{
 const {h}=fixture();for(let i=0;i<2001;i++)await h.resolveFileKindCached('b'+i,null,100);
 assert.equal(h.kindCache.size,2000);assert.equal(h.pdfBinaryPageCache.size,1000);
 assert.equal(h.kindCache.has('b0'),false);assert.equal(h.kindCache.has('b2000'),true);
 assert.equal(h.pdfBinaryPageCache.has('b2000.pdf'),true);
});

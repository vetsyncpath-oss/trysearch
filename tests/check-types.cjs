// This partial repository cannot type-check standalone. Compare diagnostics with
// the checked-out commit to detect regressions without masking missing modules.
const ts=require('typescript');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const baseline=fs.mkdtempSync(path.join(os.tmpdir(),'trysearch-types-'));
function diagnostics(dir){
 const files=[];
 function walk(current){for(const e of fs.readdirSync(current,{withFileTypes:true})){
  if(e.name.startsWith('.')||e.name==='tests'||e.name==='node_modules')continue;
  const file=path.join(current,e.name);
  if(e.isDirectory())walk(file);else if(file.endsWith('.ts'))files.push(file);
 }}
 walk(dir);
 const program=ts.createProgram(files,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,moduleResolution:ts.ModuleResolutionKind.Node10,noEmit:true,skipLibCheck:true});
 return ts.getPreEmitDiagnostics(program).map(d=>({
  key:path.relative(dir,d.file?.fileName??dir)+' '+d.code+' '+ts.flattenDiagnosticMessageText(d.messageText,' '),
  line:d.file?d.file.getLineAndCharacterOfPosition(d.start??0).line+1:0,
 }));
}
try{
 const files=execFileSync('git',['ls-tree','-r','--name-only','HEAD'],{cwd:root,encoding:'utf8'}).trim().split('\n').filter(f=>f.endsWith('.ts')&&!f.startsWith('tests/'));
 for(const file of files){const target=path.join(baseline,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,execFileSync('git',['show',`HEAD:${file}`],{cwd:root}));}
 const before=diagnostics(baseline),after=diagnostics(root),counts=new Map();
 for(const d of before)counts.set(d.key,(counts.get(d.key)??0)+1);
 const added=after.filter(d=>{const count=counts.get(d.key)??0;if(count){counts.set(d.key,count-1);return false;}return true;});
 console.log(JSON.stringify({baselineDiagnostics:before.length,currentDiagnostics:after.length,newDiagnostics:added},null,2));
 if(added.length)process.exitCode=1;
}finally{fs.rmSync(baseline,{recursive:true,force:true});}

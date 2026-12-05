const fs=require('fs'),path=require('path'),assert=require('assert/strict'),ts=require('typescript');
const root=path.resolve(__dirname,'..'),modules=new Map();
const logs=[];
const logger=new Proxy({}, {get:(_,k)=>k==='group'?()=>()=>{}:(...args)=>logs.push({kind:k,args})});
const DebugLogger={lib:logger,cache:logger};
class TFile{constructor(p){this.path=p;this.name=p.split('/').pop();this.basename=this.name.replace(/\.[^.]+$/,'');this.stat={mtime:1,size:10};this.extension='md';}}
function load(rel){const file=path.resolve(root,rel.endsWith('.ts')?rel:rel+'.ts');if(modules.has(file))return modules.get(file).exports;
 const module={exports:{}};modules.set(file,module);
 const js=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 function req(s){if(s==='obsidian')return{TFile,App:class{},TAbstractFile:class{}};if(s.endsWith('DebugLogger'))return{DebugLogger};if(s.startsWith('.'))return load(path.relative(root,path.resolve(path.dirname(file),s)));throw Error('Unexpected dependency '+s);}
 new Function('module','exports','require',js)(module,module.exports,req);return module.exports;}
const u=load('TextUtils'),score=load('library/BodySearchScoring'),planner=load('library/LibrarySearchPlanner');
function methodClass(file,name,names,bindings={}){bindings={...load('types/searchEngine'),...load('library/SearchCopy'),...load('library/RelatedTopic'),...load('library/CandidatePageProof'),...load('library/RetrievalQuality'),...load('library/SearchEvidence'),...load('library/QueryConstraints'),...load('library/SearchExecution'),...load('library/SearchIncomplete'),...load('library/LibrarySearchScope'),...load('library/ChapterSearch'),LINEAR_L1_MAX_FILES_DEFAULT:60,...bindings};const ast=ts.createSourceFile(file,fs.readFileSync(path.join(root,file),'utf8'),ts.ScriptTarget.Latest,true);const c=ast.statements.find(x=>ts.isClassDeclaration(x)&&x.name.text===name);const ms=c.members.filter(m=>m.name&&names.includes(m.name.getText(ast)));assert.equal(ms.length,names.length);
 const src='class Probe { '+ms.map(m=>m.getText(ast)).join('\n')+' }; return Probe;';const js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 return new Function(...Object.keys(bindings),js)(...Object.values(bindings));}

module.exports={u,score,planner,load,methodClass,DebugLogger,TFile};

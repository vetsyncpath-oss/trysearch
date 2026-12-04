const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger}=require('./runtime.cjs');
const {normalizeSearchEngineSettings}=load('types/searchEngine');

test('an explicit modern false wins over the old deferred-round setting',()=>{
 assert.equal(normalizeSearchEngineSettings({deferredExplosionRound2:true,deferredDomainRound2:false}).deferredDomainRound2,false);
 assert.equal(normalizeSearchEngineSettings({deferredExplosionRound2:true}).deferredDomainRound2,true);
});

test('warmup and per-class chapter weights survive normalization and invalid values do not',()=>{
 const cfg=normalizeSearchEngineSettings({bodyLinearWarmup:'idle',inChapterClassWeights:{species:2,drug:0,anatomy:-1,bad:'5'}});
 assert.equal(cfg.bodyLinearWarmup,'idle');assert.deepEqual(cfg.inChapterClassWeights,{species:2,drug:0});
 assert.deepEqual(normalizeSearchEngineSettings(cfg).inChapterClassWeights,cfg.inChapterClassWeights);
 assert.equal(normalizeSearchEngineSettings({bodyLinearWarmup:'unknown'}).bodyLinearWarmup,undefined);
});

test('disabled thematic boost reports neutral effective multipliers',()=>{
 const t=load('library/LibraryThematicTags');
 const cfg=t.resolveThematicBoostConfig({thematicBookBoostEnabled:false,thematicClassBoostMultiplier:6},null);
 for(const kind of ['class','domain','both'])assert.equal(t.computeThematicBoostByKind(cfg,kind),1);
});

test('class, domain, combined and cap use their own configured values',()=>{
 const t=load('library/LibraryThematicTags');
 const settings={thematicClassBoostMultiplier:8,thematicDomainBoostMultiplier:4,thematicDomainClassBoostMultiplier:3};
 const cap={domainPriorityMode:false,domainBoostCap:6,thematicCapEnabled:true};
 const cfg=t.resolveThematicBoostConfig(settings,cap);
 const kind=tags=>t.matchBookTags(tags,['drug'],undefined,['нефрология']).matchKind;
 assert.equal(kind(['фармакология']),'class');assert.equal(kind(['нефрология']),'domain');
 assert.equal(kind(['фармакология','нефрология']),'both');
 assert.equal(t.computeThematicBoostByKind(cfg,'class'),6);
 assert.equal(t.computeThematicBoostByKind(cfg,'domain'),4);
 assert.equal(t.computeThematicBoostByKind(cfg,'both'),3);
 assert.equal(t.computeThematicBoostByKind({...cfg,capEnabled:false},'class'),8);
 assert.equal(t.computeThematicBoostByKind({...cfg,domainEnabled:false},'both'),6);
});

test('normal context assembly forwards the page limit and cancellation channel',async()=>{
 const logger={debug(){},warn(){},info(){},group(){return ()=>{}}};
 const C=methodClass('chat/ContextAssembler.ts','ContextAssembler',['runLibraryStage'],{DebugLogger:{ctx:logger}});
 const p=new C();let actual;const controller=new AbortController();
 p.plugin={settings:{libraryPageMaxChars:12345},libraryRetriever:{available:()=>true,gather:async(_q,opts)=>{actual=opts;return {source:'none'};}}};
 const state={signal:controller.signal,libraryCancellationKey:'pane-a',activeFile:null,forceGlobalLibrary:true};
 await p.runLibraryStage(state,{},'query',new Set(),[],[],[],[],[]);
 assert.equal(actual.deep.pageMaxChars,12345);assert.equal(actual.signal,controller.signal);assert.equal(actual.cancellationKey,'pane-a');
 const incomplete={reason:'linear-files',total:90,remaining:30};
 p.plugin.libraryRetriever.gather=async()=>({source:'none',searchIncomplete:incomplete});
 const miss=await p.runLibraryStage(state,{},'query',new Set(),[],[],[],[],[]);
 assert.equal(miss.searchIncomplete,incomplete);
 p.plugin.libraryRetriever.gather=async()=>{controller.abort();return {source:'none'};};
 await assert.rejects(p.runLibraryStage(state,{},'query',new Set(),[],[],[],[],[]),e=>e.code==='SEARCH_CANCELLED');
});

test('linear warmup uses the searchEngine group and honors explicit off over legacy setting',()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['scheduleLinearWarmup'],{DebugLogger,setTimeout:()=>1});
 const p=new C();p.plugin={settings:{bodyLinearWarmup:'idle',searchEngine:{bodyLinearWarmup:'off'}}};
 p.scheduleLinearWarmup();assert.equal(p.warmupScheduled,undefined);
 p.plugin.settings.searchEngine.bodyLinearWarmup='idle';p.scheduleLinearWarmup();assert.equal(p.warmupScheduled,true);
});

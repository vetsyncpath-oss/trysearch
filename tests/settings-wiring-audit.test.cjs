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

test('linear warmup uses the searchEngine group and honors explicit off over legacy setting',()=>{
 const C=methodClass('library/BodySearch.ts','TranslationIndex',['scheduleLinearWarmup'],{DebugLogger,setTimeout:()=>1});
 const p=new C();p.plugin={settings:{bodyLinearWarmup:'idle',searchEngine:{bodyLinearWarmup:'off'}}};
 p.scheduleLinearWarmup();assert.equal(p.warmupScheduled,undefined);
 p.plugin.settings.searchEngine.bodyLinearWarmup='idle';p.scheduleLinearWarmup();assert.equal(p.warmupScheduled,true);
});

// [ITER-2 / PROGRESSIVE-REDESIGN] Тесты автоматической цепочки фоновых волн:
// полка дорастает до порога без кнопки, единый гейт верификации с основным
// поиском, тупик-детект, тумблер domain-волн, настройки deferredMaxWaves.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load,methodClass,DebugLogger}=require('./runtime.cjs');
const {supportedResultCount}=load('library/SearchEvidence');
const {normalizeSearchEngineSettings}=load('types/searchEngine');

// ── Хелпер: проба ExtendedPass с заглушками волн ──────────────────────────
// runDeferredPassWithRounds / runDeferredExtendedPass / runDeferredDomainRound
// извлекаются в изолированный класс; волны подменяются счётчиками.
function waveProbe({minHits=8,maxWaves,domainRound2,shelfEntries,domainAdds,chainBudgetMs,clock,
  concepts=[{source:'тест',terms:['тест'],isMain:true}]}={}) {
  const calls={waves:0,parent:0,domain:0};
  const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',
    ['runDeferredPassWithRounds','runDeferredExtendedPass','runDeferredDomainRound','llmBusy','deferredRoundBoundaryYield'],
    {DebugLogger,awaitSearch:(_e,work)=>work(),supportedResultCount,
     DEFERRED_PASS_START_DELAY_MS:1,DEFERRED_PASS_IDLE_RETRY_MS:1,DEFERRED_PASS_IDLE_RETRY_CAP:3,DEFERRED_WAVE_GAP_MS:1,
     DEFERRED_MAX_WAVES_DEFAULT:3,DEFERRED_CHAIN_BUDGET_MS_DEFAULT:15000,DEFERRED_WAVE_IDLE_RETRY_CAP:8,
     DEFERRED_WAVE_MIN_GAIN_RATIO:0.3,...clock});
  const p=new C();
  p.llmBusy=()=>false;
  p.deferredRoundBoundaryYield=async()=>{};
  p.runDeferredExtendedPass=async()=>{
    calls.parent++;calls.waves++;
    // Волна родителей пушит свои записи в живую полку (HOTFIX-11 семантика).
    const cursor=probe.bundle.cursor;
    if(cursor&&Array.isArray(cursor.shelf))cursor.shelf.push(...shelfEntries.map(e=>({...e})));
    return shelfEntries.length;
  };
  p.runDeferredDomainRound=async()=>{
    calls.domain++;calls.waves++;
    const cursor=probe.bundle.cursor;
    // Domain-волна добавляет domainAdds записей за вызов (0 — тупик).
    const add=(domainAdds[calls.domain-1]??0);
    if(cursor&&Array.isArray(cursor.shelf)&&add>0)
      cursor.shelf.push(...Array.from({length:add},(_,i)=>directEntry(`домен${calls.domain}-${i}`)));
    return add;
  };
  const qs={se:{deferredMaxWaves:maxWaves,deferredDomainRound2:domainRound2,
    deferredChainBudgetMs:chainBudgetMs},execution:undefined};
  const ctx={concepts,opts:{},scoreTokens:[],minHits,qs};
  const probe={p,qs,ctx,calls,bundle:{source:'library',cursor:{cursorId:'c1',shelf:[]}}};
  return probe;
}
// Прямая (direct) запись полки — проходит гейт supportedResultCount.
function directEntry(heading){
  return {outlinePath:'book.md',heading,headingRaw:heading,score:10,
    retrievalQuality:{status:'direct',matched:['тест'],missing:[],weak:[],reason:'ok'}};
}

function waveClock(){
 let now=0;
 return {Date:{now:()=>now},setTimeout:(callback,delay)=>{now+=delay;callback();}};
}

test('настройки ITER-2: deferredMaxWaves default 3, clamp 1–5, целое; domain-раунд ON; порог 8',()=>{
 const d=normalizeSearchEngineSettings({});
 assert.equal(d.deferredMaxWaves,3);
 assert.equal(d.deferredDomainRound2,true);
 assert.equal(d.extendedPassMinCandidates,8);
 assert.equal(normalizeSearchEngineSettings({deferredMaxWaves:99}).deferredMaxWaves,5);
 assert.equal(normalizeSearchEngineSettings({deferredMaxWaves:0}).deferredMaxWaves,1);
 assert.equal(normalizeSearchEngineSettings({deferredMaxWaves:2.7}).deferredMaxWaves,3);
 // Явный false доменного тумблера по-прежнему уважается (канал отката)
 assert.equal(normalizeSearchEngineSettings({deferredDomainRound2:false}).deferredDomainRound2,false);
});

test('автоцепочка: волны идут до порога supportedResultCount, затем останавливаются',async()=>{
 // Полка 0 → волна 1 даёт 5 direct < 8 → волна 2 (домен) даёт 3 → порог достигнут.
 const probe=waveProbe({minHits:8,shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[3]});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,1);
 assert.equal(probe.bundle.cursor.shelf.length,8);
 assert.equal(supportedResultCount(probe.bundle.cursor.shelf),8);
 // Порог достигнут — статус сброшен (нет оговорок о неполноте)
 assert.equal(probe.p.host,undefined); // проба без host: статус проверяется ниже на инстансе с host
});

test('тупик-детект: domain-волна без новых записей останавливает цепочку до cap',async()=>{
 // Волна 1 даёт 5 < 8; волна 2 (домен) даёт 0 → тупик, cap волн не выбирается.
 const probe=waveProbe({minHits:8,shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[0,0,0]});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,1); // вторая domain-волна не стартует
 assert.equal(probe.bundle.cursor.shelf.length,5);
});

test('cap волн: deferredMaxWaves ограничивает цепочку при вечно недостающей полке',async()=>{
 // Домен каждый раз добавляет по 1 < 8: волны идут, пока не исчерпан cap=3.
 const probe=waveProbe({minHits:8,shelfEntries:[],domainAdds:[1,1,1,1,1],maxWaves:3});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,2); // волна 1 + 2 domain = 3 волны (cap)
 assert.equal(probe.bundle.cursor.shelf.length,2);
});

test('тумблер deferredDomainRound2 OFF: цепочка кончается после волны родителей',async()=>{
 const probe=waveProbe({minHits:8,domainRound2:false,
   shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[9]});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,0); // domain-волна выключена тумблером
 assert.equal(probe.bundle.cursor.shelf.length,5);
});

test('смена курсора между волнами останавливает цепочку (anti-staleness)',async()=>{
 const probe=waveProbe({minHits:8,shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[3]});
 const run=probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 // Пауза между волнами (DEFERRED_WAVE_GAP_MS=1 в пробе) — подменяем полку:
 const int=setTimeout(()=>{probe.bundle.cursor={cursorId:'c2',shelf:[]};},0);
 await run;clearTimeout(int);
 // Курсор заменён: вторая волна не стартует, старая полка не мутирована
 assert.equal(probe.calls.domain,0);
});

test('domain-гейт единой верификации: запись без direct/shelf-alternative не попадает на полку',()=>{
 // mergeDomainShelfEntries через изолированную пробу: слабые записи отсечены.
 const C=methodClass('library/LibraryExtendedPass.ts','LibraryExtendedPass',
   ['mergeDomainShelfEntries'],
   {DebugLogger,isShelfAlternative:load('library/RetrievalQuality').isShelfAlternative,shelfEntryKey:(e)=>`${e.outlinePath}|${e.heading}`});
 const p=new C();
 const requirements=[{source:'тест',terms:['тест'],main:true,species:false,anatomy:false,abbreviations:[],provenance:'concept'}];
 const direct=directEntry('прямая');
 const weak={outlinePath:'book.md',heading:'слабая',headingRaw:'слабая',score:5,
   retrievalQuality:{status:'unverified',matched:[],missing:['тест'],weak:[],reason:'no-source-evidence'}};
 const noquality={outlinePath:'book.md',heading:'без-оценки',headingRaw:'без-оценки',score:5};
 // С требованиями (domain-волна): гейт основного поиска отсекает слабых.
 const merged=p.mergeDomainShelfEntries([direct,weak,noquality],[],requirements);
 assert.equal(merged.length,1);
 assert.equal(merged[0].heading,'прямая');
 assert.equal(merged[0].extendedPass,true);
 // Без требований (body-волны континуации): прежняя семантика «только дедуп».
 assert.equal(p.mergeDomainShelfEntries([weak,noquality],[]).length,2);
});

test('supportedResultCount: частичные/непроверенные записи не считаются в порог волн',()=>{
 const entries=[
   directEntry('прямая'),
   {outlinePath:'b.md',heading:'частичная',headingRaw:'частичная',retrievalQuality:{status:'partial',matched:['x'],missing:['тест'],weak:[],reason:'missing-required-concepts'}},
   {outlinePath:'b.md',heading:'непроверенная',headingRaw:'непроверенная',retrievalQuality:{status:'unverified',matched:[],missing:[],weak:[],reason:'x'}},
 ];
 assert.equal(supportedResultCount(entries),1);
});

test('wave-статус: running при живой цепочке, settled при тупике, сброшен при пороге',async()=>{
 // Тот же харнес, что и тест тупика, но с host-заглушкой для статуса.
 const probe=waveProbe({minHits:8,shelfEntries:[],domainAdds:[0]});
 probe.p.host={expansionWaveStatus:undefined};
 probe.p.runDeferredExtendedPass=async()=>{probe.calls.parent++;return 0;};
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 // Волна 1 ничего не дала (0 < 8), волна 2 (домен) тоже 0 → тупик → settled.
 assert.equal(probe.p.host.expansionWaveStatus,'settled');

 // Порог достигнут сразу → статус сброшен.
 const probe2=waveProbe({minHits:2,shelfEntries:[directEntry('a'),directEntry('b'),directEntry('c')],domainAdds:[]});
 probe2.p.host={expansionWaveStatus:undefined};
 await probe2.p.runDeferredPassWithRounds(probe2.ctx,probe2.bundle);
 assert.equal(probe2.p.host.expansionWaveStatus,undefined);
});


// ══ [ITER-3 / TIME-BOX] Бюджет цепочки + убывающая отдача + фоновый cap ══

test('настройки ITER-3: deferredChainBudgetMs default 15000, clamp 0–60000, целое',()=>{
 const d=normalizeSearchEngineSettings({});
 assert.equal(d.deferredChainBudgetMs,15000);
 assert.equal(normalizeSearchEngineSettings({deferredChainBudgetMs:999999}).deferredChainBudgetMs,60000);
 assert.equal(normalizeSearchEngineSettings({deferredChainBudgetMs:-5}).deferredChainBudgetMs,0);
 assert.equal(normalizeSearchEngineSettings({deferredChainBudgetMs:12345.6}).deferredChainBudgetMs,12346);
 // 0 = без бюджета (канал отката к прежнему поведению)
 assert.equal(normalizeSearchEngineSettings({deferredChainBudgetMs:0}).deferredChainBudgetMs,0);
});

test('TIME-BOX: бюджет 0 = без бюджета (канал отката к прежнему поведению)',async()=>{
 // chainBudgetMs=0 отключает time-box: цепочка живёт до тупик-детекта/
 // cap волн — как в ITER-2 (порог недостижим, домен добавляет по 1 →
 // убывающая отдача всё же останавливает; budget-ветка не участвует).
 const probe=waveProbe({minHits:8,chainBudgetMs:0,
   shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[9],maxWaves:3});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1); // волны стартуют без budget-гейта
 assert.equal(probe.calls.domain,1);
 assert.equal(supportedResultCount(probe.bundle.cursor.shelf),14); // 5+9 — порог достигнут
});

test('TIME-BOX: маленький бюджет останавливает хвост — редкий термин не выжигает минуту',async()=>{
 // Порог недостижим (домен стабильно +1), бюджет 1 мс: волна 1 успевает,
 // дальше пауза → бюджет исчерпан → волна 2 не стартует. Прежнее поведение
 // (ITER-2, без бюджета): все 5 волн + паузы + llmBusy-ожидание до 30 с.
 const probe=waveProbe({minHits:8,chainBudgetMs:1,clock:waveClock(),
   shelfEntries:[],domainAdds:[1,1,1,1,1],maxWaves:5});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.waves,1); // только волна 1
 assert.equal(probe.bundle.cursor.shelf.length,0); // полка родителей пуста
});

test('TIME-BOX: бюджет, исчерпанный после волны 1, не пускает волну 2',async()=>{
 // Волна 1 (родители) стартует и доигрывает; бюджета на паузу+волну 2 уже нет.
 const probe=waveProbe({minHits:8,chainBudgetMs:1,clock:waveClock(),
   shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[9],maxWaves:3});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1); // волна 1 успела
 assert.equal(probe.calls.domain,0); // волна 2 — за бюджетом
 assert.equal(probe.bundle.cursor.shelf.length,5);
});

test('background budget is rechecked after waiting for an idle turn',async()=>{
 const clock=waveClock();
 const probe=waveProbe({minHits:8,chainBudgetMs:2,clock,shelfEntries:[],domainAdds:[9]});
 probe.p.llmBusy=()=>true;
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(clock.Date.now(),2);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,0);
});

test('TIME-BOX: начавшаяся волна доигрывает — бюджет не роняет живой поиск',async()=>{
 // Большой бюджет: обе волны стартуют нормально (бюджет не мешает).
 const probe=waveProbe({minHits:8,chainBudgetMs:60000,
   shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[3],maxWaves:3});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,1);
 assert.equal(supportedResultCount(probe.bundle.cursor.shelf),8); // порог достигнут
});

test('DIMINISHING RETURNS: прирост < 30% от лучшей волны останавливает цепочку до cap',async()=>{
 // Волна 1 даёт 5 (bestGain=5); волна 2 даёт 1 (1 < max(1, 5×0.3)=1.5) → стоп.
 // Прежний тупик-детект (ровно 0) крутил бы цепочку дальше до cap=5.
 const probe=waveProbe({minHits:8,
   shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[1,1,1,1,1],maxWaves:5});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,1); // +1 от лучшей 5 — убывающая отдача, стоп
 assert.equal(probe.bundle.cursor.shelf.length,6);
});

test('DIMINISHING RETURNS: устойчивый прирост цепочку не роняет',async()=>{
 // Волна 1 даёт 5; волна 2 даёт 5 (5 ≥ max(1, 5×0.3)) → цепочка жива,
 // волна 3 (cap=3) стартует. Порог 20 недостижим — стоп только по cap.
 const probe=waveProbe({minHits:20,
   shelfEntries:Array.from({length:5},(_,i)=>directEntry('глава'+i)),domainAdds:[5,5],maxWaves:3});
 await probe.p.runDeferredPassWithRounds(probe.ctx,probe.bundle);
 assert.equal(probe.calls.parent,1);
 assert.equal(probe.calls.domain,2); // обе domain-волны: прирост устойчив
 assert.equal(probe.bundle.cursor.shelf.length,15);
});

test('IDLE-CAP: фоновый llmBusy-cap 8 < стартового 30 (константы независимы)',()=>{
 // Проба загружает модуль с реальными константами: фоновое ожидание короче
 // стартового — редкий термин не ждёт до 30 с между волнами.
 const src=require('fs').readFileSync(require('path').resolve(__dirname,'..','library/LibraryExtendedPass.ts'),'utf8');
 const cap=Number((src.match(/DEFERRED_WAVE_IDLE_RETRY_CAP\s*=\s*(\d+)/)||[])[1]);
 const startCap=Number((src.match(/DEFERRED_PASS_IDLE_RETRY_CAP\s*=\s*(\d+)/)||[])[1]);
 assert.equal(cap,8);
 assert.ok(startCap===30);
 assert.ok(cap<startCap);
});

test('waiting for user interaction does not consume the next wave budget', async () => {
    let now = 0;
    let interactionWait = 0;
    const clock = { Date: { now: () => now }, setTimeout: (callback, delay) => { now += delay; callback(); } };
    const probe = waveProbe({ minHits: 2, maxWaves: 2, domainRound2: true,
        shelfEntries: [directEntry('глава')], domainAdds: [1], chainBudgetMs: 5, clock });
    probe.qs.execution = { check() {}, getInteractionWaitMs: () => interactionWait };
    const firstWave = probe.p.runDeferredExtendedPass;
    probe.p.runDeferredExtendedPass = () => {
        now += 100;
        interactionWait += 100;
        return firstWave();
    };
    await probe.p.runDeferredPassWithRounds(probe.ctx, probe.bundle);
    assert.equal(probe.calls.domain, 1);
    assert.equal(supportedResultCount(probe.bundle.cursor.shelf), 2);
});

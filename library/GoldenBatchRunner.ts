import { Notice, TFile } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import { DebugLogger } from '../DebugLogger';
import { resolveSearchEngineSettings } from '../types/searchEngine';

export const DIAGNOSTIC_QUERIES = [
    'недостаточность таурина',
    'желудочковая аритмия',
    'обструкция верхних дыхательных путей терапия',
    'носоглоточный зонд',
    'кристаллоидные растворы показания',
    'острая почечная недостаточность симптоматика',
    'повышение билирубина, ГГТ',
    'антикоагулянты кошки терапия',
    'кодоциты анемия собаки',
    'перикардиальный выпот причины',
    "атопический дерматит диагностика",
    "АИГА",
    "разрыв мочевого пузыря",
    "повышение ГГТ",
    "понижение ГГТ",
    "аускультация брюшной полости",
    "токсоплазмоз ПЦР",
    "диагностическая лапаротомия",
    "хроническая рвота собака",
    "острая задержка мочи кошка",
    "мегаколон",
    "уремия",
    "побочные эффекты антикоагулянты",
    "атаксия дифференциальная диагностика",
    "нейтропения причины",
    "коллоидные растворы введение",
    "респираторный дистресс-синдром",
    'трихобластома морфология',
    'трихобластома морфологическая картина',
    'эритропоэтин при анемии',
    'мандибулэктомия',
    'мандибулэктомия край',
    'пододерматит',
    'пододерматит терапия',
    'инфузионная терапия основные принципы',
    'хроническая болезнь почек антибиотики',
    'гиповолемия коррекция',
] as const;

const active = new WeakSet<object>();
let sequence = 0;

/** JSON-safe diagnostic snapshot; repeated references are allowed, cycles marked. */
export function diagnosticSnapshot(value: unknown): any {
    const ancestors = new Set<object>();
    const visit = (v: any): any => {
        if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
        if (typeof v === 'bigint') return String(v);
        if (typeof v === 'function' || typeof v === 'symbol') return undefined;
        if (!v || typeof v !== 'object') return v;
        if (v instanceof TFile) return { path: v.path, basename: v.basename, stat: v.stat };
        if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
        if (ancestors.has(v)) return '[Circular]';
        ancestors.add(v);
        try {
            if (v instanceof Map) return [...v].map(([k, item]) => [visit(k), visit(item)]);
            if (v instanceof Set) return [...v].map(visit);
            if (Array.isArray(v)) return v.map(visit);
            const out: Record<string, unknown> = {};
            for (const key of Object.keys(v)) {
                try { out[key] = visit(v[key]); } catch { out[key] = '[Unreadable]'; }
            }
            return out;
        } finally { ancestors.delete(v); }
    };
    return visit(value);
}

/** Structural checks are not a substitute for a human relevance judgment. */
export function goldenQualityChecks(bundle: any): any {
    const hits = bundle?.hits ?? [], shelf = bundle?.cursor?.shelf ?? [];
    const key = (path: string, heading: string) => `${path}::${heading}`;
    const shelfKeys = new Set(shelf.map((e: any) => key(e.outlinePath, e.heading)));
    const verified = new Set(shelf.filter((e: any) => !e.isWeakAlternative && !e.needsSourceCheck && e.retrievalQuality?.status === 'direct')
        .map((e: any) => key(e.outlinePath, e.heading)));
    const partial = new Set(shelf.filter((e: any) => !e.isWeakAlternative && !e.needsSourceCheck && e.retrievalQuality?.status === 'partial')
        .map((e: any) => key(e.outlinePath, e.heading)));
    const weak = new Set(shelf.filter((e: any) => e.isWeakAlternative || e.needsSourceCheck
        || !['direct', 'partial'].includes(e.retrievalQuality?.status))
        .map((e: any) => key(e.outlinePath, e.heading)));
    return {
        relevance: 'unjudged', targetAlternatives: 5, hits: hits.length, shelf: shelf.length,
        verifiedSwitchable: verified.size, verifiedBelowTarget: verified.size < 5,
        belowTarget: shelfKeys.size < 5,
        partialSwitchable: partial.size, weakSwitchable: weak.size, candidateShortfall: Math.max(0, 5 - shelfKeys.size),
        firstHeading: hits[0]?.heading ?? null,
        deliveredMissingFromShelf: hits.filter((h: any) => !shelfKeys.has(key(h.filePath, h.heading)))
            .map((h: any) => ({ filePath: h.filePath, heading: h.heading })),
        requirements: bundle?.qualityDiagnostics?.requirements ?? [],
        rejected: bundle?.qualityDiagnostics?.rejected ?? [],
        judgments: { top1Relevant: null, usefulAlternatives: null, comments: '' },
    };
}

/** Run the public search pipeline; persist each query before starting the next. */
export async function runGoldenBatch(plugin: NoteAIAssistantPlugin, runs = 1, mode: 'standard' | 'deep' = 'standard'): Promise<string> {
    if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error('runs must be an integer in [1, 10]');
    if (active.has(plugin)) throw new Error('Golden-прогон уже выполняется');
    if (!plugin.libraryRetriever?.gather) throw new Error('Library retriever не инициализирован');
    active.add(plugin);
    const adapter = plugin.app.vault.adapter;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-') + `-${++sequence}`;
    const dir = `library/golden/run-${stamp}`;
    const summaryPath = `${dir}/summary.json`;
    const write = (path: string, data: unknown) => adapter.write(path, JSON.stringify(data, null, 2));
    const manifest: any = {
        schemaVersion: 2, kind: 'golden-query-batch', startedAt: new Date().toISOString(),
        status: 'running', runs, queries: [...DIAGNOSTIC_QUERIES], completed: [],
        logScope: 'DebugLogger events during each query; concurrent background events may be included',
        mode, execution: 'public gather, deferredExtendedPass=false; caches are not reset',
        navigation: 'first five shelf entries independently opened; separate switch logs and timings',
        relevance: 'unjudged — successful execution does not establish relevance',
    };
    let initialized = false;
    try {
        for (const path of ['library', 'library/golden', dir]) {
            if (!await adapter.exists(path)) await adapter.mkdir(path);
        }
        initialized = true;
        await write(summaryPath, manifest);
        const corpus = () => plugin.app.vault.getFiles()
            .filter(f => !f.path.startsWith('library/golden/'))
            .map(f => ({ path: f.path, size: f.stat.size, mtime: f.stat.mtime }))
            .sort((a, b) => a.path.localeCompare(b.path));
        const before = corpus();
        await write(`${dir}/environment.json`, {
            schemaVersion: 2, pluginVersion: plugin.manifest?.version,
            searchEngine: resolveSearchEngineSettings(plugin.settings),
            bodySearchCacheEnabled: plugin.settings.bodySearchCacheEnabled,
            corpus: before,
            corpusFingerprintNote: 'path/size/mtime metadata, not content hashes',
        });
        for (let run = 1; run <= runs; run++) {
            for (let index = 0; index < DIAGNOSTIC_QUERIES.length; index++) {
                const query = DIAGNOSTIC_QUERIES[index];
                const id = `q${String(index + 1).padStart(2, '0')}`;
                const file = `${dir}/r${run}-${id}.json`;
                const startedAt = new Date().toISOString();
                const options = { collectTrace: true, deepMode: mode === 'deep', deferredExtendedPass: false,
                    cancellationKey: 'golden-diagnostic' };
                manifest.current = { run, id, query, file, startedAt };
                await write(summaryPath, manifest);
                await write(file, { schemaVersion: 2, status: 'running', run, id, query, startedAt, options });
                new Notice(`Golden ${run}/${runs}: ${index + 1}/${DIAGNOSTIC_QUERIES.length} — ${query}`, 3000);
                const logs: unknown[] = [];
                let droppedEvents = 0;
                let logChars = 0;
                const unsubscribe = DebugLogger.subscribe(event => {
                    const snapshot = diagnosticSnapshot(event);
                    const chars = JSON.stringify(snapshot).length;
                    // Bounded memory; truncation is explicit in the output.
                    if (logs.length >= 20000 || logChars + chars > 20000000) { droppedEvents++; return; }
                    logs.push(snapshot); logChars += chars;
                });
                let bundle: any;
                let liveBundle: any;
                let error: any;
                const t0 = performance.now();
                const settingsBefore = diagnosticSnapshot(resolveSearchEngineSettings(plugin.settings));
                try {
                    liveBundle = await plugin.libraryRetriever.gather(query, options);
                    bundle = diagnosticSnapshot(liveBundle);
                } catch (e) {
                    error = diagnosticSnapshot(e instanceof Error ? e : new Error(String(e)));
                } finally { unsubscribe(); }
                const durationMs = performance.now() - t0;
                const settingsAfter = diagnosticSnapshot(resolveSearchEngineSettings(plugin.settings));
                const warnings: string[] = [];
                if (!bundle?.trace) warnings.push('missing-trace');
                if (bundle?.trace?.overlapped) warnings.push('overlapping-search');
                if (bundle?.trace?.error) warnings.push('trace-error');
                if (droppedEvents) warnings.push('log-truncated');
                if (JSON.stringify(settingsBefore) !== JSON.stringify(settingsAfter)) warnings.push('settings-changed');
                if (bundle?.searchIncomplete) warnings.push('search-incomplete');
                const quality = goldenQualityChecks(bundle);
                if (quality.belowTarget) warnings.push('fewer-than-five-shelf-candidates');
                if (quality.verifiedBelowTarget) warnings.push('fewer-than-five-verified-shelf-candidates');
                if (!bundle?.hits?.length && bundle?.cursor?.shelfOnly) warnings.push('no-verified-answer');
                if (quality.deliveredMissingFromShelf.length) warnings.push('delivered-results-missing-from-shelf');
                const status = error ? 'error' : !bundle?.hits?.length && !bundle?.cursor?.shelf?.length ? 'empty' : 'ok';
                await write(file, {
                    schemaVersion: 2, run, id, query, options, startedAt,
                    finishedAt: new Date().toISOString(), durationMs, status, error, warnings,
                    settingsBefore, settingsAfter, bundle, logs, droppedEvents, quality,
                });
                manifest.completed.push({ run, id, query, file, status, durationMs, warnings,
                    hits: bundle?.hits?.length ?? 0, shelf: bundle?.cursor?.shelf?.length ?? 0,
                    searchPath: bundle?.searchPath, error, quality, navigation: [] });
                // Switching is measured separately and does not contaminate search latency.
                const navigator = plugin.libraryRetriever as any;
                if (liveBundle?.cursor && typeof navigator.gatherSwitchToShelfIndex === 'function') {
                    for (let target = 0; target < Math.min(5, liveBundle.cursor.shelf.length); target++) {
                        const navigationFile = `${dir}/r${run}-${id}-switch-${target + 1}.json`;
                        const cursor = { ...liveBundle.cursor,
                            shelf: liveBundle.cursor.shelf.map((entry: any) => ({ ...entry })) };
                        const expected = cursor.shelf[target];
                        const events: unknown[] = [];
                        let dropped = 0, chars = 0;
                        const stop = DebugLogger.subscribe(event => {
                            const snap = diagnosticSnapshot(event), size = JSON.stringify(snap).length;
                            if (events.length >= 20000 || chars + size > 20000000) { dropped++; return; }
                            events.push(snap); chars += size;
                        });
                        const begin = performance.now();
                        let opened: any, navigationError: any;
                        try { opened = diagnosticSnapshot(await navigator.gatherSwitchToShelfIndex(cursor, target)); }
                        catch (e) { navigationError = diagnosticSnapshot(e instanceof Error ? e : new Error(String(e))); }
                        finally { stop(); }
                        const matching = opened?.hits?.some((h: any) => h.filePath === expected.outlinePath
                            && h.heading === expected.heading && h.text?.trim());
                        const check = { target, file: navigationFile, expected: { path: expected.outlinePath, heading: expected.heading },
                            status: navigationError ? 'error' : matching ? 'ok' : 'empty-or-different-target',
                            retrievalStatus: opened?.hits?.find((h: any) => h.filePath === expected.outlinePath && h.heading === expected.heading)?.retrievalQuality?.status ?? null,
                            durationMs: performance.now() - begin, error: navigationError };
                        await write(navigationFile, { schemaVersion: 2, query, ...check, bundle: opened, logs: events, droppedEvents: dropped });
                        manifest.completed[manifest.completed.length - 1].navigation.push(check);
                        await write(summaryPath, manifest);
                    }
                }
                const navigation = manifest.completed[manifest.completed.length - 1].navigation;
                quality.navigationChecked = navigation.length;
                quality.openedCandidates = navigation.filter((n: any) => n.status === 'ok').length;
                quality.openedVerified = navigation.filter((n: any) => n.status === 'ok' && n.retrievalStatus === 'direct').length;
                quality.navigationLimit = 5;
                if (navigation.some((n: any) => n.status !== 'ok')) warnings.push('navigation-not-confirmed');
                if (navigation.some((n: any) => n.status === 'error')) warnings.push('navigation-error');
                if (navigation.length && quality.openedVerified === 0) warnings.push('no-verified-opened-candidates');
                await write(file, {
                    schemaVersion: 2, run, id, query, options, startedAt,
                    finishedAt: new Date().toISOString(), durationMs, status, error, warnings,
                    settingsBefore, settingsAfter, bundle, logs, droppedEvents, quality, navigation,
                });
                delete manifest.current;
                await write(summaryPath, manifest);
            }
        }
        const after = corpus();
        manifest.corpusChanged = JSON.stringify(before) !== JSON.stringify(after);
        if (manifest.corpusChanged) await write(`${dir}/corpus-after.json`, after);
        manifest.status = manifest.completed.some((e: any) => e.status === 'error') ? 'completed-with-errors' : 'completed';
        manifest.finishedAt = new Date().toISOString();
        await write(summaryPath, manifest);
        new Notice(`Golden завершён. Логи: ${dir}`, 10000);
        return summaryPath;
    } catch (e) {
        manifest.status = 'failed';
        manifest.error = diagnosticSnapshot(e instanceof Error ? e : new Error(String(e)));
        if (initialized) {
            try { await write(summaryPath, manifest); } catch { /* Preserve original I/O error. */ }
        }
        throw e;
    } finally { active.delete(plugin); }
}

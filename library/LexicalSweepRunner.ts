// ============================================================================
//  LexicalSweepRunner.ts
//
//  Диагностический прогон «лексических кейсов» через ЖИВОЙ движок (gather()
//  со всеми каналами: heading-пассы, bodyCheckPass по PDF, BM25-кэш,
//  fallback-маршруты, groupAndSelectByBook). Принцип — тот же, что у
//  GoldenRunner: dev-команда в Obsidian → JSON-отчёт в скрытую папку
//  `.library-golden/` → файл прикрепляется в чат для разбора.
//
//  Отличие от приближённого Node-свейпа (scripts/sweep_lexical_cases.mjs —
//  ⚠ скрипт в архиве отсутствует, живёт вне кодовой базы): Node-свейп —
//  заголовки .md-заметок, приближение формулы, БЕЗ PDF-каналов,
//  fallback-маршрутов и группировки по книгам; этот раннер — ПОЛНЫЙ живой
//  конвейер: показывает, КАКОЙ канал доставил хиты (source/searchPath/
//  passes в трейсе), включая rescue через body-fallback.
//
//  Кейсы — 13 лексических кейсов (id синхронизированы с Node-свейпом):
//    cyst-ther      «бактериальный цистит терапия»     (номинатив)
//    cyst-ther-gen  «терапия бактериального цистита»   (генитив, исходная жалоба)
//    mel-skin-dog   «меланома кожи собак прогноз»
//    mel-skin-dog-u «прогноз меланома кожи у собак»     (исходный запрос бага dropdown)
//    mam-cat-grad   «градация карцинома молочной железы кошек»
//    pemph-fol      «листовидная пузырчатка терапия»
//    cut-epi-lymph  «кожная эпителиотропная лимфома»
//    mz-lymph       «лимфома маргинальной зоны»
//    + кейсы dysp-dx / resp-fail-dx / prop-dose / acanth-morph / acanth-solo
//      (смысл каждого — в поле note массива LEXICAL_CASES).
//
//  Что пишет в `.library-golden/lexical-sweep-<ts>.json` (на кейс):
//    - concepts: что построил buildConcepts (класс/вес/термы + флаги
//      ATTACH-отравления, species-дубли) — лексический субстрат;
//    - lostTokens: слова запроса без концепта (главный механизм «задавливания»);
//    - shelf: топ-30 полки с абсолютными скорами + пометкой target;
//    - hits/alternatives: фактическая выдача (что реально вернул gather);
//    - trace: полная трейс-декомпозиция (воронка, passes-счётчики, скоры
//      кандидатов по компонентам) — какой пасс/фолбэк сработал и почему;
//    - verdict: OK (#1) / MISS (top-5) / FAIL / NO-TARGET + MRR@5.
//
//  Запуск: команда «Librarian: Lexical cases sweep (dev)» (main.ts).
//  DEV-инструмент: не вызывается из продакшн-потока поиска; поведение движка
//  НЕ меняет (только чтение: gather + buildConcepts на тех же входах).
// ============================================================================

import { Notice } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type { LibraryBundle } from './LibraryRetrieverTypes';
import type { QueryTrace } from './SearchTrace';
import { resolveSearchEngineSettings } from '../types/searchEngine';
import { buildConcepts } from '../concepts/ConceptBuilder';
import type { Concept } from '../concepts/ConceptBuilder';
import { tokenize, isVerbWord, wbContainsStem } from '../TextUtils';
import { extractSpeciesMentioned } from './LibraryScoring';
import type { LibraryRetriever } from './LibraryRetriever';

// ── Кейсы (id синхронизированы с Node-свейпом — скрипт вне архива) ─────────

export interface LexicalCase {
    id: string;
    query: string;
    /** Паттерны цели: подстроки (lowercase) в heading ИЛИ bookName полки. */
    targets: string[];
    /** Что проверяем / ожидаем (попадает в отчёт как подсказка). */
    note: string;
}

export const LEXICAL_CASES: LexicalCase[] = [
    {
        id: 'cyst-ther',
        query: 'бактериальный цистит терапия',
        targets: ['recurrent bacterial cystitis'],
        note: 'номинатив: ожидание RECURRENT BACTERIAL CYSTITIS (т.4, p.308) на #1; ' +
            'зонды: ATTACH «бактериальный», density коротких заголовков, «терапия» только в теле',
    },
    {
        id: 'cyst-ther-gen',
        query: 'терапия бактериального цистита',
        targets: ['recurrent bacterial cystitis'],
        note: 'генитив (исходная жалоба): прилагательное в генитиве против номинативных ' +
            'заголовков (TAIL-TU-1); live-наблюдение — цель доставлялась только body-fallback',
    },
    {
        id: 'mel-skin-dog',
        query: 'меланома кожи собак прогноз',
        targets: ['melanoma'],
        note: 'зонды: wikilink в матчинге (фантом species/anatomy из имени файла), ' +
            'SPECIES-DUP, заливка полки skin-главами',
    },
    {
        id: 'mel-skin-dog-u',
        query: 'прогноз меланома кожи у собак',
        targets: ['melanoma'],
        note: '[variant] исходный запрос бага dropdown-заливки: «у» → species-дубль ' +
            '«собаки/собак» → diversity ×4 у фантомов',
    },
    {
        id: 'mam-cat-grad',
        query: 'градация карцинома молочной железы кошек',
        targets: ['mammary'],
        note: 'зонды: вид=кошка (speciesPen на собачьих главах), распад «молочной железы» ' +
            'на 3 anatomy-концепта, шум FIBROADENOMATOUS',
    },
    {
        id: 'pemph-fol',
        query: 'листовидная пузырчатка терапия',
        targets: ['foliaceus'],
        note: 'зонды: «листовидная» без концепта (спасает ли токен-канал/alias ' +
            'pemphigus foliaceus), intent «терапия» в теле',
    },
    {
        id: 'cut-epi-lymph',
        query: 'кожная эпителиотропная лимфома',
        targets: ['epitheliotropic'],
        note: 'зонды: многословная абсорбция («эпителиотропная лимфома» глотает ' +
            '«лимфому» → generic LYMPHOMA без матча), ATTACH «кожная»',
    },
    {
        id: 'mz-lymph',
        query: 'лимфома маргинальной зоны',
        targets: ['marginal zone'],
        note: 'зонды: «маргинальной»/«зоны» без концепта и записи в словаре — ' +
            'спасает ли токен-канал (Ф6 perConcept глушит) или body-fallback',
    },
    {
        id: 'dysp-dx',
        query: 'одышка диагностика',
        targets: ['dyspnea', 'одышк', 'respiratory distress'],
        note: 'зонды: «одышка» НЕТ в словаре → Tier-6 self-концепт (только точный ' +
            'same-case матч, без EN-алиасов); «диагностика» — subsubject isMain → ' +
            'заливка полки диагност*-главами; доставал ли цель fallback — см. trace.passes',
    },
    {
        id: 'resp-fail-dx',
        query: 'дыхательная недостаточность диагностика',
        targets: ['respiratory failure', 'дыхательная недостаточность',
            'дыхательной недостаточности'],
        note: 'зонды: многословный концепт «дыхательная недостаточность» в словаре ' +
            'ЕСТЬ (alias respiratory failure, точный номинативный матч); ловушки — ' +
            '13 других «недостаточность»-записей словаря (ХСН, ХБП/ОПП, клапаны)',
    },
    {
        id: 'prop-dose',
        query: 'пропофол дозировка',
        targets: ['propofol', 'пропофол'],
        note: 'зонды (жалоба: главы Propofol найдены, но запрос уходит в длительный ' +
            'bodysearch): «пропофол» в словаре (drug, alias propofol/diprivan) — ' +
            'pass1 ищет только main-термы; смотреть trace.passes (fullBodySearch?) и ' +
            'funnel.candidates (0 = каскад; >0 = heading-канал жив); «дозировка» — ' +
            'subsubject, в Phase 1 НЕ участвует — если она заливает полку, то из body-канала',
    },
    {
        id: 'acanth-morph',
        query: 'акантоциты морфология',
        targets: ['erythrocyte morphology', 'морфологи'],
        note: 'зонды (golden rare-2, 128.6 с): каскад pass1→candidates:0→' +
            'fullBodySearch(104.6 с, холодный кэш)→bodyFallback; «акантоциты» НЕТ в ' +
            'словаре (Tier-6 self), «морфология» subsubject с alias morphology; ' +
            'загадка: почему heading-кандидат «Erythrocyte Morphology» умер в live, ' +
            'хотя морфология→morphology матчится — снимать по trace.passes + funnel',
    },
    {
        id: 'acanth-solo',
        query: 'акантоциты',
        targets: ['erythrocyte morphology'],
        note: 'зонды (golden rare-1, 18.6 с): единственный токен без словарной записи → ' +
            'Tier-6 self-концепт без EN-алиасов → RU-токен не матчит EN-заголовок → ' +
            'heading-канал слеп; lowConfidenceAnchor тяжёлые стадии не остановил',
    },
];

// ── Типы отчёта ────────────────────────────────────────────────────────────

export interface LexicalConceptSnapshot {
    source: string;
    class: string;
    isMain: boolean;
    weight: number;
    terms: string[];
    tier6Demoted?: boolean;
    lowConfidenceAnchor?: boolean;
    /** Диагностические флаги: ATTACH(→«…»), species:dog, SPECIES-DUP. */
    flags: string[];
}

export interface LexicalShelfEntry {
    heading: string;
    bookName: string;
    score: number;
    page?: number;
    hasTranslation?: boolean;
    isTopMatch?: boolean;
    /** Первый сработавший паттерн цели (для глаз в отчёте). */
    targetHit?: string;
}

export interface LexicalCaseResult {
    id: string;
    query: string;
    note: string;
    targets: string[];
    ms: number;
    verdict: 'OK' | 'MISS' | 'FAIL' | 'NO-TARGET';
    /** Ранг первой записи полки, сработавшей по паттерну цели (1-based). */
    targetRank: number | null;
    mrr5: number;
    /** Канал-победитель: bundle.source / searchPath / navStatus. */
    source: string;
    searchPath?: string;
    navStatus?: string;
    error?: string;
    hitsCount: number;
    shelfCount: number;
    concepts: LexicalConceptSnapshot[];
    queryTokens: string[];
    lostTokens: string[];
    hits: Array<{
        heading: string;
        noteName: string;
        filePath: string;
        source: string;
        pdfPage?: number;
        textChars: number;
        textPreview: string;
    }>;
    alternatives: Array<{ book: string; why: string }>;
    shelf: LexicalShelfEntry[];
    trace?: QueryTrace;
}

// ── Runner ─────────────────────────────────────────────────────────────────

/**
 * Прогонщик лексических кейсов через живой движок. Dev-инструмент;
 * создаётся командой «Librarian: Lexical cases sweep (dev)» и живёт один
 * запуск. Читает состояние движка (gather/buildConcepts) — ничего не изменяет.
 */
export class LexicalSweepRunner {
    private readonly goldenDir = '.library-golden';
    // NOTE: без parameter-property (constructor(private plugin)) — Node
    // type-stripping (strip-only) их не поддерживает; явное поле сохраняет
    // модуль Node-импортируемым для смоук-тестов.
    private readonly plugin: NoteAIAssistantPlugin;

    constructor(plugin: NoteAIAssistantPlugin) {
        this.plugin = plugin;
    }

    /** Основной сценарий: по одному traced-прогону на кейс → отчёт JSON. */
    async runSweep(): Promise<string> {
        const retriever: LibraryRetriever = this.plugin.libraryRetriever;  // измерительный контур — полный тип (harness, не потребитель)
        if (!retriever?.gather) {
            throw new Error('libraryRetriever недоступен (плагин не инициализирован?)');
        }

        const settings = resolveSearchEngineSettings((this.plugin as any).settings);
        const results: LexicalCaseResult[] = [];

        for (const kase of LEXICAL_CASES) {
            const entry = await this.runOne(retriever, kase);
            results.push(entry);
            // Мягкая пауза между запросами (как GoldenRunner): меньше
            // интерференции фоновых задач между кейсами.
            await sleep(50);
        }

        const marked = results.filter(r => r.verdict !== 'NO-TARGET');
        const mrr5 = marked.length
            ? marked.reduce((s, r) => s + r.mrr5, 0) / marked.length
            : 0;
        const summary = {
            mrr5: round(mrr5, 3),
            ok: marked.filter(r => r.verdict === 'OK').length,
            miss: marked.filter(r => r.verdict === 'MISS').length,
            fail: marked.filter(r => r.verdict === 'FAIL').length,
            noTarget: results.length - marked.length,
            total: results.length,
            perCase: results.map(r => ({
                id: r.id, verdict: r.verdict, targetRank: r.targetRank,
                source: r.source, searchPath: r.searchPath ?? '',
                shelfCount: r.shelfCount, lostTokens: r.lostTokens,
            })),
        };

        const ts = timestampForFile();
        const reportPath = `${this.goldenDir}/lexical-sweep-${ts}.json`;
        const report = {
            kind: 'lexical-sweep-v1',
            createdAt: new Date().toISOString(),
            settings,
            approximation: 'нет: полный живой gather() со всеми каналами ' +
                '(heading-пассы, bodyCheckPass, BM25-кэш, fallback, groupAndSelectByBook)',
            howToRead: {
                concepts: 'лексический субстрат: ATTACH(→«…») — одиночный токен ' +
                    'прицеплен к многословной словарной записи (отравление термов); ' +
                    'SPECIES-DUP — дубли видовых концептов; species:<вид> — видовой концепт',
                lostTokens: 'слова запроса без концепта: в perConcept-режиме (Ф6) ' +
                    'полностью глушатся — главный механизм «задавливания» цели',
                verdict: 'OK — цель #1; MISS — цель в top-5; FAIL — вне top-5; ' +
                    'NO-TARGET — паттерн цели не найден на полке вовсе',
                trace: 'полная декомпозиция: funnel (воронка), passes (какие пассы ' +
                    'сработали — видно rescue через fallback), candidates (скор по ' +
                    'компонентам: evidence/block/soft/covPen/speciesPen)',
            },
            cases: LEXICAL_CASES.map(k => ({ id: k.id, query: k.query, targets: k.targets, note: k.note })),
            results,
            summary,
        };

        await this.ensureDir();
        await this.plugin.app.vault.adapter.write(reportPath, JSON.stringify(report, null, 2));

        const summaryLine = [
            `Lexical sweep: ${results.length} кейсов`,
            `MRR@5=${summary.mrr5.toFixed(3)}`,
            `OK=${summary.ok} MISS=${summary.miss} FAIL=${summary.fail}`,
            summary.noTarget > 0 ? `NO-TARGET=${summary.noTarget}` : '',
        ].filter(Boolean).join(' | ');
        console.log(`[LexicalSweepRunner] ${summaryLine}`);
        new Notice(`🧪 ${summaryLine}\nОтчёт: ${reportPath}\nПрикрепите JSON в чат для разбора.`, 10000);

        return reportPath;
    }

    // ── Прогон одного кейса ───────────────────────────────────────────────

    private async runOne(retriever: any, kase: LexicalCase): Promise<LexicalCaseResult> {
        // 1. Лексический субстрат: концепты на ТОЧНО тех же входах, что в
        //    gather() (aliasState/classifierCache/plugin + оба резолвера ON).
        //    buildConcepts детерминирован на фиксированном словаре → повторный
        //    вызов вне gather даёт тот же результат.
        const concepts: Concept[] = await buildConcepts(
            kase.query,
            retriever.aliasState,
            retriever.classifierCache,
            this.plugin,
            { useVaultContext: true, useIntentResolver: true },
        );
        const diag = this.conceptDiagnostics(concepts);
        const queryTokens = tokenize(kase.query, 4).filter(t => !isVerbWord(t));
        const lostTokens = queryTokens.filter(tok =>
            !concepts.some(c => wbContainsStem(c.source.toLowerCase(), tok.toLowerCase())));

        // 2. Живой прогон: полный конвейер, трейс включён.
        const t0 = performance.now();
        let bundle: LibraryBundle | null = null;
        let error: string | undefined;
        try {
            // deferredExtendedPass: false — фоновая мутация полки
            // недетерминирована по таймингам; sweep-замер обязан быть
            // воспроизводимым (синхронная семантика как в GoldenRunner).
            bundle = await retriever.gather(kase.query, { deepMode: true, collectTrace: true, deferredExtendedPass: false, cancellationKey: 'lexical-sweep' }) as LibraryBundle;
        } catch (e) {
            error = e instanceof Error ? e.message : String(e);
        }
        const ms = Math.round((performance.now() - t0) * 1000) / 1000;

        const b = bundle ?? { note: null, hits: [], source: 'none', alternatives: [] } as LibraryBundle;
        const trace = (b as any).trace ?? retriever.lastTrace ?? undefined;

        // 3. Полка + вердикт по паттернам цели.
        const rawShelf = (b.cursor?.shelf ?? []) as Array<Record<string, unknown>>;
        const shelf: LexicalShelfEntry[] = rawShelf.map(s => {
            const heading = String(s.heading ?? '');
            const bookName = String(s.bookName ?? '');
            const targetHit = matchTarget(kase.targets, heading, bookName) ?? undefined;
            return {
                heading,
                bookName,
                score: typeof s.score === 'number' ? s.score : -1,
                page: typeof s.page === 'number' ? s.page : undefined,
                hasTranslation: typeof s.hasTranslation === 'boolean' ? s.hasTranslation : undefined,
                isTopMatch: typeof s.isTopMatch === 'boolean' ? s.isTopMatch : undefined,
                targetHit,
            };
        });
        const targetRank = shelf.findIndex(s => s.targetHit !== undefined) + 1 || null;
        const mrr5 = targetRank !== null && targetRank <= 5 ? 1 / targetRank : 0;
        const verdict: LexicalCaseResult['verdict'] =
            targetRank === null ? 'NO-TARGET'
            : targetRank === 1 ? 'OK'
            : targetRank <= 5 ? 'MISS' : 'FAIL';

        return {
            id: kase.id,
            query: kase.query,
            note: kase.note,
            targets: kase.targets,
            ms,
            verdict,
            targetRank,
            mrr5: round(mrr5, 3),
            source: String((b as any).source ?? 'none'),
            searchPath: (b as any).searchPath,
            navStatus: (b as any).navStatus,
            error,
            hitsCount: (b.hits ?? []).length,
            shelfCount: shelf.length,
            concepts: diag,
            queryTokens,
            lostTokens,
            hits: (b.hits ?? []).slice(0, 10).map(h => ({
                heading: String(h.heading ?? ''),
                noteName: String(h.noteName ?? ''),
                filePath: String(h.filePath ?? ''),
                source: String(h.source ?? ''),
                pdfPage: typeof h.pdfPage === 'number' ? h.pdfPage : undefined,
                textChars: (h.text ?? '').length,
                textPreview: String(h.text ?? '').slice(0, 120),
            })),
            alternatives: (b.alternatives ?? []).slice(0, 5).map(a => ({
                book: String(a.book ?? ''),
                why: String(a.why ?? ''),
            })),
            shelf: shelf.slice(0, 30),
            trace,
        };
    }

    // ── Диагностика концептов (порт из Node-свейпа — скрипт вне архива) ─────

    private conceptDiagnostics(concepts: Concept[]): LexicalConceptSnapshot[] {
        const per = concepts.map(c => {
            const flags: string[] = [];
            const srcWords = c.source.trim().split(/\s+/).length;
            const multiTerms = c.terms.filter(t => t.trim().split(/\s+/).length > 1);
            if (srcWords === 1 && multiTerms.length > 0) {
                flags.push(`ATTACH(→«${multiTerms[0]}»${multiTerms.length > 1 ? ` +${multiTerms.length - 1}` : ''})`);
            }
            const speciesKey = c.class === 'species'
                ? [...extractSpeciesMentioned((c.terms ?? []).join(' '))].sort().join('+')
                : '';
            if (speciesKey) flags.push(`species:${speciesKey}`);
            return {
                source: c.source,
                class: c.class,
                isMain: c.isMain === true,
                weight: c.weight,
                terms: c.terms,
                tier6Demoted: c.tier6Demoted,
                lowConfidenceAnchor: c.lowConfidenceAnchor,
                flags,
                speciesKey,
            };
        });
        // SPECIES-DUP: один и тот же вид несколькими концептами запроса.
        const speciesCounts = new Map<string, number>();
        for (const p of per) {
            if (!p.speciesKey) continue;
            speciesCounts.set(p.speciesKey, (speciesCounts.get(p.speciesKey) ?? 0) + 1);
        }
        for (const p of per) {
            if (p.speciesKey && (speciesCounts.get(p.speciesKey) ?? 0) > 1) {
                p.flags.push('SPECIES-DUP');
            }
        }
        return per.map(({ speciesKey, ...rest }) => rest);
    }

    // ── Файлы .library-golden/ ──────────────────────────────────────────────

    private async ensureDir(): Promise<void> {
        const adapter = this.plugin.app.vault.adapter;
        if (!(await adapter.exists(this.goldenDir))) {
            await adapter.mkdir(this.goldenDir);
        }
    }
}

// ── Вспомогательные функции ────────────────────────────────────────────────

function matchTarget(targets: string[], heading: string, bookName: string): string | null {
    const h = heading.toLowerCase();
    const b = bookName.toLowerCase();
    for (const p of targets) {
        const pat = p.toLowerCase();
        if (pat.length > 0 && (h.includes(pat) || b.includes(pat))) return p;
    }
    return null;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function round(n: number, digits: number): number {
    const f = 10 ** digits;
    return Math.round(n * f) / f;
}

function timestampForFile(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

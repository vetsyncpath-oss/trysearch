import { awaitSearch } from './SearchExecution';
// ============================================================================
//  LibraryRescueStage.ts — LLM-страховка слабого покрытия (КОД-ВОЛНА 6 / RS)
//
//  Спецификация: docs/rs-rescue-wave6-spec.md (Task 30: сверка дизайн-спеки
//  Task 24 после волн 1–5 + корректировки K19–K24; дельты смоука §10).
//  Смоук: scripts/smoke_wave6_rs_rescue.js — 87/87 на РЕАЛЬНОМ коде
//  владельца (волны 1–5 из zip) ДО интеграции; прототип = этот модуль.
//
//  Архитектура (§3): LLM ПОСЛЕ верификации — концепты решают ЧТО ищем,
//  FV решает КАК проверяем найденное, rescue измеряет согласованность двух
//  сторон (coverageScore по UNION доставленного контекста полки) и чинит её
//  ОДНИМ карантинным раундом через opts.extraTerms-OR-канал. Карантин
//  сигнатурен: термы входят ТОЛЬКО в tokenize→scoreTokens, buildConcepts их
//  не видит (§3.6 — концепты раунда 2 ≡ раунда 1).
//
//  Триггер (§3.2): R1 ∧ (R2 ∨ R3 ∨ R4) по qs.roleTelemetry (K19 — волна 4
//  вычисляет телеметрию ВСЕГДА: продакшн-путь без трейса). Guard'ы §3.3 —
//  до вычисления формул. Гистерезис rescueMemory (хеш ≡ hashQuery волны 5,
//  cyrb53 NFC-lower-trim). Глубина ≤ 1 (K24: раунд 2 выполняется замыканием
//  runRound МИМО gather-обёртки; флаг opts.rescueRound — вторая линия).
//
//  Инварианты (§7.1):
//    - I5 ANY сбой → bundle0 (try/catch — RS не валит gather);
//    - I6 LLM вызывается ТОЛЬКО при полном триггере (шаг 3 §3.4);
//    - I7 ПЕРСИСТ-ИЗОЛЯЦИЯ (PR-10 C-BUG-1 + WARM-POISON): за время запроса
//      RS не пишет ни в JSON, ни в aliasMetadata — термы живут в локальной
//      переменной раунда; амортизация — ТОЛЬКО miss-report-запись исхода
//      (K21) через host.recordRescueOutcome → раздел «Rescue-рецепты»
//      пакета куратора (высший приоритет; автоприёма НЕТ — человек решает).
//
//  Настройки (§6): searchEngine.rescue* (V.4: rescueEnabled дефолт OFF —
//  паттерн тумблера missReportCuratorEnabled волны 5).
// ============================================================================

// [HOTFIX v1.2.1 / тип] TFile — только тип (import type, в рантайме стирается):
// LR-обёртка передаёт в maybeRescue input ДО resolveGatherInput (string | TFile).
import type { TFile } from 'obsidian';
import { wbContainsStem, stemRuLight } from '../TextUtils';
import { hashQuery } from './MissReport';
import type { MissRescueRecord } from './MissReport';
import type { AliasState } from './LibraryAliasDictionary';
import type { LibraryBundle, LibraryGatherOptions } from './LibraryRetrieverTypes';
import type { QueryState } from './LibraryQueryState';
import type { QueryRoleTelemetry, TokenRoleRecord } from '../concepts/RoleTelemetry';

// ── Константы (спека §3.4/§6; все пороги-настройки — в searchEngine) ────────

/** §4.1 Task 24: Δmin — минимальный честный рост coverage (шумовой отсев). */
const RESCUE_MIN_COVERAGE_GAIN = 0.1;
/** §6.1: LRU-cap rescueMemory (сеансовая память). */
const RESCUE_MEMORY_CAP = 200;
/** §3.2 Task 24 — веса ролей (цифры владельца); species/unstructured → 0. */
const RESCUE_ROLE_WEIGHTS: Partial<Record<TokenRoleRecord['role'], number>> = {
    'head': 2.0,
    'modifier-gen': 1.5,
    'modifier-adj': 0.5,
    'functional-head': 0.5,
};

const RESCUE_PROMPT_SYSTEM =
    'Ты — ассистент поисковой системы ветеринарной библиотеки. ' +
    'Поиск пользователя нашёл главу, в которой отсутствуют некоторые ключевые ' +
    'слова запроса. Сгенерируй 5–10 ПОИСКОВЫХ ТЕРМИНОВ — русские слова или ' +
    'короткие фразы (опционально английские синонимы), которые могут ' +
    'встречаться в релевантной главе ВМЕСТО непокрытых слов. Опирайся на ' +
    'словарную подвыборку; не выдумывай лекарства и болезни вне словаря — ' +
    'предпочти синонимы, однокоренные формы и переводы. Один термин на строку, ' +
    'без объяснений, без нумерации.';

// ── Локальные структурные типы (узкие view против циклов импортов) ─────────

/** Узкий view настроек RS (QS.se удовлетворяет структурно). */
export interface RescueSettingsView {
    rescueEnabled?: boolean;
    rescueCoverageThreshold?: number;
    rescueMarginThreshold?: number;
    rescueMaxTerms?: number;
    rescueLlmTimeoutMs?: number;
}

/** Хост-контракт (LibraryRetriever удовлетворяет структурно; тестируемость). */
export interface RescueHost {
    plugin: unknown;
    aliasState: AliasState | null;
    recordRescueOutcome(rec: MissRescueRecord): void;
}

/** Непокрытый токен (корм промпта §5.2). */
export interface RescueUncovered {
    token: string;
    role: TokenRoleRecord['role'];
    weight: number;
}

/** Вердикт триггера (§3.3). */
export interface RescueVerdict {
    coverageScore: number;
    r1: boolean;
    r2: boolean;
    r3: boolean;
    r4: boolean;
    verdict: boolean;
    uncovered: RescueUncovered[];
}

/** Строка словарной подвыборки промпта (§5.2). */
export interface RescueDictHint {
    token: string;
    stem: string;
    keys: string;
}

// ── Чистые функции (§3.1–§3.2, §5) ─────────────────────────────────────────

/** Вес токена по роли (K19: роли — из qs.roleTelemetry). */
export function rescueTokenWeight(rec: TokenRoleRecord): number {
    if (!rec) return 0;
    if (rec.consumedByPhrase) return 0;
    const w = RESCUE_ROLE_WEIGHTS[rec.role];
    return typeof w === 'number' ? w : 0;
}

/** UNION доставленного контекста: тексты + заголовки всех hits полки. */
export function rescueDeliveredText(bundle: LibraryBundle): string {
    if (!bundle || !Array.isArray(bundle.hits)) return '';
    const parts: string[] = [];
    for (const h of bundle.hits) {
        parts.push(String((h && h.text) || ''));
        parts.push(' ' + String((h && h.heading) || ''));
    }
    return parts.join(' ');
}

/**
 * coverageScore §3.2: Σ W·covered / Σ W по qs.roleTelemetry.tokens.
 * covered — wbContainsStem (семантика L2: стем needle + граница слова;
 * стем-путь только для needle ≥ 6 символов — Δ1 смоука). ΣW=0 → 1.0
 * (EN-запрос/однословный/мусор — не триггерим). Чистая функция.
 */
export function computeCoverageScore(bundle: LibraryBundle, telemetry: QueryRoleTelemetry): number {
    if (!telemetry || !Array.isArray(telemetry.tokens) || telemetry.tokens.length === 0) {
        return 1.0;
    }
    const D = rescueDeliveredText(bundle);
    let sumW = 0, sumCovered = 0;
    for (const rec of telemetry.tokens) {
        const w = rescueTokenWeight(rec);
        if (w <= 0) continue;
        sumW += w;
        if (D && wbContainsStem(D, rec.token)) sumCovered += w;
    }
    if (sumW <= 0) return 1.0;
    return sumCovered / sumW;
}

/**
 * Правила R1–R4 (§3.3). R2: modifier-adj покрыт, а партнёр (partnerStem
 * волн 2/4) — нет. R3: слабый якорь (lowConfidenceMain, K20) ∧ непокрытый
 * токен с W ≥ 1.5. R4: малый margin победителя полки (шкала top-1 = 100).
 * Конъюнкция принципиальна (Task 20): R1 один — ложный триггер; R2/R3/R4
 * без R1 — чинить нечего.
 */
export function evaluateRescueRules(
    bundle: LibraryBundle,
    telemetry: QueryRoleTelemetry,
    se: RescueSettingsView,
): RescueVerdict {
    const coverageScore = computeCoverageScore(bundle, telemetry);
    const D = rescueDeliveredText(bundle);
    const tokens = (telemetry && Array.isArray(telemetry.tokens)) ? telemetry.tokens : [];
    const uncovered: RescueUncovered[] = [];
    let r2 = false;
    for (const rec of tokens) {
        const w = rescueTokenWeight(rec);
        if (w <= 0) continue;
        const cov = !!(D && wbContainsStem(D, rec.token));
        if (!cov) uncovered.push({ token: rec.token, role: rec.role, weight: w });
        if (rec.role === 'modifier-adj' && cov && rec.partnerStem
            && !(D && wbContainsStem(D, rec.partnerStem))) {
            r2 = true;
        }
    }
    const r1 = coverageScore < (typeof se.rescueCoverageThreshold === 'number'
        ? se.rescueCoverageThreshold : 0.5);
    const r3 = !!(telemetry && telemetry.anchor && telemetry.anchor.lowConfidenceMain)
        && uncovered.some(u => u.weight >= 1.5);
    let r4 = false;
    const shelf = bundle && bundle.cursor && Array.isArray(bundle.cursor.shelf)
        ? bundle.cursor.shelf : null;
    if (shelf && shelf.length >= 2 && typeof shelf[0].score === 'number'
        && typeof shelf[1].score === 'number' && shelf[0].score > 0) {
        const margin = shelf[1].score / shelf[0].score;
        r4 = margin < (typeof se.rescueMarginThreshold === 'number'
            ? se.rescueMarginThreshold : 0.6);
    }
    return { coverageScore, r1, r2, r3, r4, verdict: r1 && (r2 || r3 || r4), uncovered };
}

/**
 * Валидация LLM-вывода §5.3: фильтры прецедента generateEnglishAliases
 * (trim/lower → 3–60 → префикс-мусор → dedup → slice maxTerms) + RS-дельта:
 * кириллица НЕ отфильтрована; термы, совпадающие с уже покрытыми токенами
 * (точным или лёгко-стемовым равенством), выбрасываются — LLM не предлагает
 * то, что уже найдено.
 *
 * NB (Δ2 смоука): `\\b` в JS определён только на ASCII-\\w — кириллические
 * префиксы («перевод:») им не отсекаются; у прецедента баг латентно безвреден
 * (кириллица вырезается позже), RS кириллицу ДЕРЖИТ → негативный lookahead.
 */
export function validateRescueTerms(
    response: string,
    se: RescueSettingsView,
    coveredTokens: string[],
): string[] {
    const maxTerms = typeof se.rescueMaxTerms === 'number' ? se.rescueMaxTerms : 10;
    const coveredExact = new Set((coveredTokens || []).map(t => String(t).toLowerCase()));
    const coveredStems = new Set(Array.from(coveredExact).map(t => stemRuLight(t)));
    return String(response || '')
        .split('\n')
        // [F9 FIX / ВОЛНА 7, а] Срез маркеров списков ДО фильтров: промпт
        // просит «без нумерации», но пайплайн trim/lower не трогал `^\d+[.)]`
        // и `-`/`•` — «1. нефрит»/«- нефрит» проходили как термы (N9-а);
        // extra-путь tokenize их тоже не чистил — теперь чистит и там (N8.3).
        .map(s => s
            .replace(/^[\s\-–—•*·>]+/, '')
            .replace(/^\d+[.)]\s*/, '')
            .trim().toLowerCase())
        .filter(s => s.length >= 3 && s.length <= 60)
        // [F9 FIX / ВОЛНА 7, б] ANCHORED-фильтр служебных префиксов (было:
        // /^(…|the|a|an|…)(?![a-zа-яё])/ — отвергал термы, начинающиеся с
        // a/the/an перед ЛЮБЫМ не-буквенным символом: «a-fib» (фибрилляция
        // предсердий) и «a1c» (гликированный гемоглобин) отбрасывались).
        // Теперь: (1) целиком служебное слово (включая голые артикли the/a/an);
        // (2) артикль + пробел («the treatment»); «a-fib»/«a1c» выживают.
        .filter(s => !/^(?:translation|перевод|answer|ответ|here|вот|это|запрос|термин|the|a|an)$/i.test(s))
        .filter(s => !/^(?:the|a|an)\s/i.test(s))
        .filter(s => !coveredExact.has(s) && !coveredStems.has(stemRuLight(s)))
        .filter((s, i, arr) => arr.indexOf(s) === i)
        .slice(0, maxTerms);
}

/**
 * Стем-лукап — ЗЕРКАЛО Tier 1c (Δ3 смоука): buildStemPrefixIndex индексирует
 * ключи ≥ 6 симв. под стемами slice(−1/−2/−3) (STEM-FIX волны 1). Токен
 * ищется теми же тремя длинами среза при стеме ≥ 4 — совпадение с бакетом
 * гарантировано при любой длине окончания. 5-симв. слова честно вне
 * индекса (хинтов нет — словарная подвыборка промпта опирается на ≥6-ключи).
 */
export function rescueStemLookupKeys(
    token: string,
    spi: Map<string, Set<string>> | undefined | null,
): Set<string> {
    const keys = new Set<string>();
    if (!spi || typeof spi.get !== 'function') return keys;
    const t = String(token || '').toLowerCase();
    if (t.length < 6 || !/[а-яё]/i.test(t)) return keys; // порог Tier 1c
    for (const removeLen of [1, 2, 3]) {
        if (t.length - removeLen < 4) continue;           // стем ≥ 4
        const bucket = spi.get(t.slice(0, -removeLen));
        if (bucket) for (const k of bucket) keys.add(k);
    }
    return keys;
}

/**
 * Словарная подвыборка §5.2 (якорная генерация против галлюцинаций):
 * стем-лукап по механике Tier 1c + префикс-соседи aliasCache с LS-M3
 * class-guard (прецедент generateEnglishAliases). ≤3 ключа на токен,
 * ≤12 записей всего — LLM расширяет ТОЛЬКО вокруг реальных словарных узлов.
 */
export function buildRescueDictionaryHints(
    uncovered: RescueUncovered[],
    aliasState: AliasState | null | undefined,
    opts?: { maxPerToken?: number; maxTotal?: number },
): RescueDictHint[] {
    const maxPerToken = (opts && opts.maxPerToken) || 3;
    const maxTotal = (opts && opts.maxTotal) || 12;
    const hints: RescueDictHint[] = [];
    if (!aliasState || !Array.isArray(uncovered)) return hints;
    const spi = aliasState.stemPrefixIndex;
    const aliasCache = aliasState.aliasCache;
    const aliasMetadata = aliasState.aliasMetadata;
    for (const u of uncovered.slice(0, 8)) {
        const stem = stemRuLight(u.token);
        const keys = rescueStemLookupKeys(u.token, spi);
        // Префикс-соседи (LS-M3: class-match guard)
        if (aliasCache && typeof aliasCache.entries === 'function' && stem.length >= 4) {
            const minPrefix = Math.max(4, Math.floor(stem.length * 2 / 3));
            const myMeta = aliasMetadata && aliasMetadata.get(u.token);
            for (const [dictTerm, dictAliases] of aliasCache.entries()) {
                if (keys.size >= maxPerToken) break;
                if (dictTerm.length < 5 || !dictAliases || dictAliases.length === 0) continue;
                const prefixLen = Math.min(stem.length, dictTerm.length, minPrefix);
                if (stem.slice(0, prefixLen) === dictTerm.slice(0, prefixLen)
                    && Math.abs(stem.length - dictTerm.length) <= 4) {
                    const dictMeta = aliasMetadata && aliasMetadata.get(dictTerm);
                    if (myMeta && myMeta.class && dictMeta && dictMeta.class
                        && myMeta.class !== dictMeta.class) continue;
                    keys.add(dictTerm);
                }
            }
        }
        for (const k of Array.from(keys).slice(0, maxPerToken)) {
            if (hints.length >= maxTotal) return hints;
            hints.push({ token: u.token, stem, keys: k });
        }
    }
    return hints;
}

/** Промпты §5.2: запрос + глава-победитель + непокрытые слова + словарь. */
export function buildRescuePrompts(
    input: string,
    bundle0: LibraryBundle,
    uncovered: RescueUncovered[],
    hints: RescueDictHint[],
): { system: string; user: string } {
    const winner = bundle0 && bundle0.hits && bundle0.hits[0]
        ? (bundle0.hits[0].heading || '') + ' (книга ' + (bundle0.hits[0].noteName || '') + ')'
        : '—';
    const uncLines = (uncovered || []).slice(0, 8).map(u =>
        '  - ' + u.token + ' (' + (u.weight >= 1.5 ? 'содержательное' : 'модификатор') + ')');
    const dictLines = (hints || []).slice(0, 12).map(h =>
        '  - ' + h.stem + ' → [' + h.keys + ']');
    const user = 'Запрос: ' + input + '\n'
        + 'Глава-победитель: ' + winner + '\n'
        + 'Непокрытые слова (роль):\n' + (uncLines.join('\n') || '  (нет)') + '\n'
        + 'Словарь (стем → словарные ключи рядом):\n' + (dictLines.join('\n') || '  (нет)');
    return { system: RESCUE_PROMPT_SYSTEM, user };
}

// ── Сеансовая память (§6.1) ─────────────────────────────────────────────────

/** rescueMemory: Map<hashQuery, исход>; LRU-cap; TTL — сессия. */
export class RescueMemory {
    private cap: number;
    private map = new Map<string, { outcome: string; coverage0?: number; coverage1?: number; terms?: string[]; ts: number }>();

    constructor(cap?: number) {
        this.cap = cap || RESCUE_MEMORY_CAP;
    }

    get(key: string) { return this.map.get(key) || null; }

    put(key: string, value: { outcome: string; coverage0?: number; coverage1?: number; terms?: string[]; ts: number }): void {
        if (this.map.has(key)) this.map.delete(key);
        this.map.set(key, value);
        if (this.map.size > this.cap) {
            const oldest = this.map.keys().next();
            if (!oldest.done) this.map.delete(oldest.value);
        }
    }

    get size(): number { return this.map.size; }
}

// ── Стейдж (§3.4) ───────────────────────────────────────────────────────────

/**
 * [ВОЛНА 6 / RS] LLM-страховка слабого покрытия. Host-паттерн; раунд 2 —
 * замыканием runRound МИМО gather-обёртки (K24: структурная анти-вложенность;
 * флаг rescueRound — вторая линия). Инварианты §7.1 — в шапке модуля.
 */
export class LibraryRescueStage {
    private host: RescueHost;
    readonly memory: RescueMemory;
    private llmCall: ((system: string, user: string) => Promise<string>) | null;
    private nowOf: () => number;

    constructor(host: RescueHost, opts?: { llmCall?: (system: string, user: string) => Promise<string>; nowOf?: () => number }) {
        this.host = host;
        this.memory = new RescueMemory();
        const o = opts || {};
        this.llmCall = o.llmCall || null;   // тест-инъекция; продакшн — plugin
        this.nowOf = o.nowOf || (() => Date.now());
    }

    /**
     * LLM-вызов — дословно по прецеденту generateEnglishAliases (AD:2385):
     * aiEngine.processText + plugin.utilityModel() + temperature 0.1 +
     * reasoningEnabled false. aiEngine на типе плагина не объявлен —
     * узкий structural-cast (тот же приём, что у прецедента).
     */
    private defaultLlmCall(system: string, user: string): Promise<string> {
        const plugin = this.host.plugin as {
            aiEngine?: { processText?: (s: string, u: string, h: undefined,
                m?: string, p?: string, o?: { temperature?: number; reasoningEnabled?: boolean }) => Promise<string> };
            utilityModel?: () => { model?: string; provider?: string };
        };
        const aiEngine = plugin && plugin.aiEngine;
        if (!aiEngine || typeof aiEngine.processText !== 'function') return Promise.resolve('');
        // [S2-D / KM-11 — fix] typeof-гейт (симметрично соседнему aiEngine):
        // плагин без utilityModel → TypeError → rescue-раунд падал ЦЕЛИКОМ.
        // Теперь — вызов на дефолтной модели (model/provider = undefined —
        // движок выбирает свою дефолтную пару, как у прецедента generateEnglishAliases).
        const utilityModel = typeof plugin.utilityModel === 'function' ? plugin.utilityModel() : undefined;
        return Promise.resolve(aiEngine.processText(
            system, user, undefined,
            (utilityModel && utilityModel.model) || undefined,
            (utilityModel && utilityModel.provider) || undefined,
            { temperature: 0.1, reasoningEnabled: false }));
    }

    /** K21: miss-report-запись исхода (чистое наблюдение, I3-деградация). */
    private recordOutcome(rec: MissRescueRecord): void {
        try {
            if (this.host && typeof this.host.recordRescueOutcome === 'function') {
                this.host.recordRescueOutcome(rec);
            }
        } catch { /* no-op — запись не рвёт раунд */ }
    }

    /**
     * Пайплайн §3.4 (синхронный v1): guard'ы → coverage0 → verdict → LLM →
     * карантинный раунд (extraTerms ∪ terms, rescueRound) → честное
     * сравнение (Δmin) → memory + miss-report-исход. ANY сбой → bundle0.
     */
    async maybeRescue(
        // [HOTFIX v1.2.1 / тип] честная аннотация: guard ниже
        // (typeof input !== 'string') уже сужал тип в runtime — поведение
        // байт-в-байт (TFile-вход → bundle0 тем же guard'ом).
        input: string | TFile,
        opts: LibraryGatherOptions,
        qs: QueryState,
        bundle0: LibraryBundle,
        runRound: (roundOpts: LibraryGatherOptions) => Promise<LibraryBundle>,
    ): Promise<LibraryBundle> {
        qs.execution?.check();
        try {
            // ── Guard'ы §3.3 (все до вычисления формул) ──
            if (!qs || !qs.se || qs.se.rescueEnabled !== true) return bundle0;
            if (opts && opts.rescueRound === true) return bundle0;
            if (typeof input !== 'string' || !input) return bundle0;
            if (opts && opts.cursor) return bundle0;
            if (!qs.roleTelemetry) return bundle0;
            if (!bundle0 || !Array.isArray(bundle0.hits) || bundle0.hits.length === 0) return bundle0;

            const hash = hashQuery(input);
            if (this.memory.get(hash)) return bundle0; // гистерезис §6.1

            // ── Чек-пойнт: coverage + R1–R4 (K19: qs.roleTelemetry) ──
            const tCheck = qs.trace && typeof qs.trace.mark === 'function' ? qs.trace.mark() : undefined;
            const ev = evaluateRescueRules(bundle0, qs.roleTelemetry, qs.se);
            if (qs.trace && typeof qs.trace.measure === 'function') qs.trace.measure('rescueCheck', tCheck);
            const coverage0 = ev.coverageScore;
            if (!ev.verdict) {
                this.memory.put(hash, { outcome: 'no-trigger', coverage0, ts: this.nowOf() });
                return bundle0;
            }

            // ── LLM §4: термы или llm-failed (bundle0 нетронут) ──
            const hints = buildRescueDictionaryHints(ev.uncovered, this.host && (this.host as { aliasState?: AliasState | null }).aliasState);
            const prompts = buildRescuePrompts(input, bundle0, ev.uncovered, hints);
            const call = this.llmCall || ((s: string, u: string) => this.defaultLlmCall(s, u));
            const timeoutMs = qs.se.rescueLlmTimeoutMs || 15000;
            let response = '';
            let llmError: string | null = null;
            // [S2-D / KM-11] true — вызов проиграл гонку таймаута и доживает
            // серверно (движок без поддержки отмены): маркируем в записи.
            let llmAbandoned = false;
            // [F9 FIX / ВОЛНА 7, в] Таймер гонки хранится и очищается в
            // finally — при успехе гонки он раньше жил rescueLlmTimeoutMs
            // вхолостую (утечка, не блокирующая).
            let f9Timer: ReturnType<typeof setTimeout> | undefined;
            try {
                // [S2-D / KM-11 — fix] Гонка таймаута НЕ абортирует LLM-запрос:
                // контракт processText не поддерживает сигнал отмены — промис
                // продолжает исполняться (пустой расход), ответ отбрасывается.
                // Меры: (а) no-op catch на проигравшем промисе — поздний
                // reject не становится unhandled rejection; (б) вызов
                // помечается abandoned в MissRescueRecord (наблюдаемость).
                // ИНВАРИАНТ (сохранить): поздний ответ НЕ мутирует стейт —
                // ниже используется только `response`, присвоенный ДО
                // таймаута-отклонения (гонка уже завершилась rejection'ом,
                // присвоения не будет); terms = [] при llmError → bundle0
                // нетронут.
                const inFlight = Promise.resolve(call(prompts.system, prompts.user));
                // no-op catch: поражение гонки не роняет процесс поздним reject'ом.
                inFlight.catch(() => { /* доживает серверно, ответ отброшен */ });
                response = await awaitSearch(qs.execution, () => Promise.race([
                    inFlight,
                    new Promise<never>((_, rej) => {
                        f9Timer = setTimeout(() => rej(new Error('rescue-llm-timeout')), timeoutMs);
                    }),
                ]));
            } catch (e) {
                qs.execution?.check();
                llmError = (e instanceof Error ? e.message : String(e));
                llmAbandoned = llmError === 'rescue-llm-timeout';
            } finally {
                if (f9Timer !== undefined) clearTimeout(f9Timer); // [F9 FIX]
            }
            const coveredTokens = (qs.roleTelemetry.tokens || [])
                .filter(r => rescueTokenWeight(r) > 0
                    && wbContainsStem(rescueDeliveredText(bundle0), r.token))
                .map(r => r.token);
            const terms = llmError ? [] : validateRescueTerms(response, qs.se, coveredTokens);
            if (terms.length === 0) {
                this.memory.put(hash, { outcome: 'llm-failed', coverage0, ts: this.nowOf() });
                this.recordOutcome({
                    query: input, outcome: 'llm-failed', ts: this.nowOf(),
                    coverageBefore: coverage0,
                    uncovered: ev.uncovered.slice(0, 8).map(u => ({ token: u.token, role: u.role })),
                    winnerBefore: bundle0.hits[0] && bundle0.hits[0].heading,
                    error: llmError || 'empty-terms',
                    // [S2-D / KM-11] Маркер доживающего запроса — наблюдаемость
                    // вместо молчаливого расхода (движок без отмены).
                    abandoned: llmAbandoned || undefined,
                });
                return bundle0;
            }
            if (qs.trace && typeof qs.trace.pass === 'function') qs.trace.pass('rescue');

            // ── Карантинный раунд §3.4 (K24: runRound — замыкание обёртки) ──
            const tRound = qs.trace && typeof qs.trace.mark === 'function' ? qs.trace.mark() : undefined;
            const extra = Array.from(new Set([...((opts && opts.extraTerms) || []), ...terms]));
            const bundle1 = await awaitSearch(qs.execution, () => runRound({ ...opts, extraTerms: extra, rescueRound: true }));
            if (qs.trace && typeof qs.trace.measure === 'function') qs.trace.measure('rescueRound', tRound);
            const coverage1 = computeCoverageScore(bundle1, qs.roleTelemetry);
            const ok = (coverage1 - coverage0) > RESCUE_MIN_COVERAGE_GAIN;
            const bundle = ok ? bundle1 : bundle0;

            this.memory.put(hash, {
                outcome: ok ? 'rescue-ok' : 'rescue-failed',
                coverage0, coverage1, terms, ts: this.nowOf(),
            });
            this.recordOutcome({
                query: input, outcome: ok ? 'rescue-ok' : 'rescue-failed', ts: this.nowOf(),
                coverageBefore: coverage0, coverageAfter: coverage1,
                terms,
                uncovered: ev.uncovered.slice(0, 8).map(u => ({ token: u.token, role: u.role })),
                winnerBefore: bundle0.hits[0] && bundle0.hits[0].heading,
                winnerAfter: bundle1 && bundle1.hits && bundle1.hits[0]
                    ? bundle1.hits[0].heading : undefined,
            });
            return bundle;
        } catch {
            qs.execution?.check();
            return bundle0; // I5: сбой RS не валит gather
        }
    }
}

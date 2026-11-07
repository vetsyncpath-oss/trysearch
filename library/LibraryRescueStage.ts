import { DebugLogger } from '../DebugLogger';
import { assessRetrieval, searchRequirements, resultKey, completeSearchBundle, type SearchRequirement } from './RetrievalQuality';
import { awaitSearch } from './SearchExecution';
// Bounded query-local rescue. Trigger: missing required evidence or fewer than
// the target number of distinct verified alternatives. JSON proposals expand
// retrieval, never the persistent dictionary. Dictionary constraints remain
// mandatory; only previously uncovered tokens can receive translation hypotheses.
// One round, timeout/cancellation, and source validation apply before acceptance.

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
    'Ты планировщик поиска ветеринарной библиотеки. Верни только JSON: ' +
    '{"queries":["полный поисковый запрос"],"aliases":[{"source":"непокрытое слово","terms":["точный перевод"]}]}. ' +
    'Число запросов ограничено параметром пользователя, переводов — не более 3 на слово. Сохраняй орган, локализацию, вид животного, ' +
    'направление изменения и течение болезни. aliases разрешены только для перечисленных ' +
    'непокрытых слов. Не заменяй понятие его причиной, осложнением или дифференциальным диагнозом. ' +
    'Предлагай поисковые формулировки, а не ответы. Не добавляй объяснения.';

export function parseRescuePlan(response: string, requirements: readonly SearchRequirement[], maxQueries = 3): {
    queries: string[]; aliases: Record<string, string[]>;
} {
    const data = JSON.parse(response.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    const clean = (s: unknown): s is string => typeof s === 'string' && s.trim().length >= 3
        && s.length <= 120 && !/[\n\r<>]/.test(s);
    const limit = Number.isFinite(maxQueries) ? Math.max(1, Math.min(20, Math.floor(maxQueries))) : 3;
    const queries = Array.isArray(data.queries) ? [...new Set<string>(data.queries.filter(clean).map((s: string) => s.trim()))].slice(0, limit) : [];
    const aliases: Record<string, string[]> = Object.create(null);
    for (const item of Array.isArray(data.aliases) ? data.aliases.slice(0, 8) : []) {
        const requirement = requirements.find(r => r.source === item?.source && r.provenance === 'uncovered-token');
        if (!requirement || !Array.isArray(item.terms)) continue;
        aliases[requirement.source] = [...new Set<string>(item.terms.filter(clean).map((s: string) => s.trim()))].slice(0, 3);
    }
    return { queries, aliases };
}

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
    // Phrase consumption is parser bookkeeping, never proof of result coverage.
    const w = RESCUE_ROLE_WEIGHTS[rec.role];
    return typeof w === 'number' ? w : 0;
}

/** Text view used for prompt diagnostics; never used as proof of query coverage. */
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
export function computeCoverageScore(bundle: LibraryBundle, telemetry: QueryRoleTelemetry, requirements?: readonly SearchRequirement[]): number {
    if (!bundle?.hits?.length) return 0;
    if (requirements?.length) {
        return Math.max(...bundle.hits.map(hit => {
            const proof = assessRetrieval(hit.heading, hit.text, requirements, '', hit.proximityContext ?? (hit.pdfPage ? {pages:[{page:hit.pdfPage,text:hit.text}]} : undefined));
            return proof.status === 'incidental' ? 0 : proof.matched.length / Math.max(1, proof.matched.length + proof.missing.length);
        }));
    }
    const tokens = telemetry?.tokens ?? [];
    const total = tokens.reduce((n, r) => n + rescueTokenWeight(r), 0);
    if (!total) return 0;
    return Math.max(...bundle.hits.map(hit => {
        const text = `${hit.heading}\n${hit.text}`;
        return tokens.reduce((n, r) => n + (wbContainsStem(text, r.token) ? rescueTokenWeight(r) : 0), 0) / total;
    }));
}

/** Compatibility diagnostic for token telemetry. Production rescue uses the
 * requirement contract, per-result evidence and distinct verified counts below. */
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
        r4 = margin > (typeof se.rescueMarginThreshold === 'number'
            ? se.rescueMarginThreshold : 0.6);
    }
    return { coverageScore, r1, r2, r3, r4, verdict: r1 || r2 || r3, uncovered };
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

/** Bounded diagnostic history. Outcomes do not suppress later attempts. */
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
            if (!bundle0 || !Array.isArray(bundle0.hits)) return bundle0;

            const hash = hashQuery(input);
            // Earlier outcomes describe a different execution. They cannot
            // suppress a retry after the corpus, settings, or provider changes.
            // The bounded memory remains diagnostic, not a negative cache.

            // ── Чек-пойнт: coverage + R1–R4 (K19: qs.roleTelemetry) ──
            const tCheck = qs.trace && typeof qs.trace.mark === 'function' ? qs.trace.mark() : undefined;
            const ev = evaluateRescueRules(bundle0, qs.roleTelemetry, qs.se);
            if (qs.trace && typeof qs.trace.measure === 'function') qs.trace.measure('rescueCheck', tCheck);
            const requirements = searchRequirements(qs.resolvedConcepts ?? [], qs);
            const coverage0 = computeCoverageScore(bundle0, qs.roleTelemetry, requirements);
            const useful = (b: LibraryBundle) => new Set([
                ...b.hits.filter(h => h.retrievalQuality?.status === 'direct').map(h => resultKey(h.filePath, h.heading, h.headingRaw)),
                ...(b.cursor?.shelf ?? []).filter(e => e.retrievalQuality?.status === 'direct').map(e => resultKey(e.outlinePath, e.heading, e.headingRaw)),
            ]).size;
            const count0 = useful(bundle0);
            // Shelf variety is filled from the candidate pool. A successful
            // answer must not wait for another LLM/retrieval round just to reach 5.
            const coverageThreshold = typeof qs.se.rescueCoverageThreshold === 'number' ? qs.se.rescueCoverageThreshold : 0.5;
            const needsExpansion = bundle0.hits.length === 0 || (coverage0 < 1
                && (coverage0 <= coverageThreshold || ev.r2 || ev.r3 || ev.r4));
            DebugLogger.lib.info('rescue decision', { coverage: coverage0, useful: count0, needsExpansion,
                requirements: requirements.map(r => ({ source: r.source, provenance: r.provenance })) });
            if (!requirements.length || !needsExpansion) {
                this.memory.put(hash, { outcome: 'no-trigger', coverage0, ts: this.nowOf() });
                return bundle0;
            }

            // ── LLM §4: термы или llm-failed (bundle0 нетронут) ──
            const hints = buildRescueDictionaryHints(ev.uncovered, this.host && (this.host as { aliasState?: AliasState | null }).aliasState);
            const prompts = buildRescuePrompts(input, bundle0, ev.uncovered, hints);
            prompts.user += '\nОбязательные условия (данные запроса): ' + JSON.stringify(requirements)
                + '\nРазрешённые source для aliases: ' + JSON.stringify(requirements.filter(r => r.provenance === 'uncovered-token').map(r => r.source))
                + '\nМаксимум поисковых запросов: ' + (qs.se.rescueMaxTerms ?? 10);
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
            let plan: ReturnType<typeof parseRescuePlan> = { queries: [], aliases: {} };
            if (!llmError) {
                try { plan = parseRescuePlan(response, requirements, qs.se.rescueMaxTerms ?? 10); }
                catch { llmError = 'invalid-rescue-json'; }
            }
            const terms = plan.queries;
            DebugLogger.lib.info('rescue plan', { response, accepted: plan, error: llmError });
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
            // Only skip a truly identical execution. A bounded or failed
            // earlier pass may still gain coverage by continuing, and newly
            // accepted aliases alter proof even if provider terms are old.
            const key = (term: string) => term.trim().toLowerCase();
            const oldExtra = new Set((opts.extraTerms ?? []).map(key));
            const oldForced = new Set((opts.forceSearchTerms ?? []).map(key));
            const hasNewAliases = Object.entries(plan.aliases).some(([source, aliases]) => {
                const old = new Set((opts.rescueAliases?.[source] ?? []).map(key));
                return aliases.some(alias => !old.has(key(alias)));
            });
            if (!qs.searchIncomplete && !qs.parentBodyContinuation && !hasNewAliases
                && terms.every(term => oldExtra.has(key(term)) && oldForced.has(key(term)))) {
                this.memory.put(hash, { outcome: 'no-trigger', coverage0, ts: this.nowOf() });
                DebugLogger.lib.info('rescue plan skipped: no new terms or aliases');
                return bundle0;
            }
            if (qs.trace && typeof qs.trace.pass === 'function') qs.trace.pass('rescue');

            // ── Карантинный раунд §3.4 (K24: runRound — замыкание обёртки) ──
            const tRound = qs.trace && typeof qs.trace.mark === 'function' ? qs.trace.mark() : undefined;
            const extra = Array.from(new Set([...((opts && opts.extraTerms) || []), ...terms]));
            const bundle1 = await awaitSearch(qs.execution, () => runRound({ ...opts, extraTerms: extra,
                forceSearchTerms: [...new Set([...(opts.forceSearchTerms ?? []), ...terms])],
                rescueAliases: plan.aliases, rescueRound: true }));
            if (qs.trace && typeof qs.trace.measure === 'function') qs.trace.measure('rescueRound', tRound);
            const roundQs = { ...qs, rescueAliases: plan.aliases };
            const coverage1 = computeCoverageScore(bundle1, qs.roleTelemetry, searchRequirements(qs.resolvedConcepts ?? [], roundQs));
            const count1 = useful(bundle1);
            const ok = count1 > 0 && ((coverage1 - coverage0) > RESCUE_MIN_COVERAGE_GAIN || count1 > count0);
            // Additional results never silently replace an existing direct winner.
            const bundle = ok ? (bundle0.hits.length
                ? completeSearchBundle(bundle0, qs.resolvedConcepts ?? [], { ...roundQs, supplementalBundle: bundle1 })
                : bundle1) : bundle0;
            if (ok) qs.rescueAliases = { ...qs.rescueAliases, ...plan.aliases };
            DebugLogger.lib.info('rescue outcome', { accepted: ok, coverage0, coverage1, usefulBefore: count0, usefulAfter: useful(bundle) });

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

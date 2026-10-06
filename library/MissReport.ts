// ============================================================================
//  MissReport.ts — miss-report триагетта + кураторский этап (КОД-ВОЛНА 5)
//
//  Спецификация: docs/missreport-spec.md (Task 29); смоук-прототип:
//  scripts/smoke_wave5_missreport.js (46/46 на реальном коде владельца).
//
//  Архитектура (Task 19 + дополнение владельца 2026-09-23):
//    [runtime, Intake]  qs.roleTelemetry (волна 4, всегда) →
//        collectMissQueryEntry → MissReportCollector.record()
//        (чистое наблюдение I1: разбор не меняется; персист — дебаунс).
//    [offline, job]     runMissReportCurator: загрузка лога →
//        triageMissReport (классы A/B/C/D/R + виртуальные кандидаты 1d,
//        гистерезис K15 — различающиеся строки запроса, ре-валидация
//        против ТЕКУЩЕГО словаря K16) → КУРАТОРСКИЙ ЭТАП:
//        missReportCuratorEnabled === true  → при выполненных условиях
//          (гистерезис пройден, есть A/B/C-кандидаты) запускается —
//          автоприём A (провенанс _missreport/batch-id/откат) + пакет
//          куратору B/C (missreport-curator-package.md);
//        false (дефолт, V.4)  → этап ПРОПУСКАЕТСЯ: словарь не пишется,
//          пакета нет, промахи продолжают копиться в логе.
//
//  Инварианты (§6 спеки):
//    - I1 коллекция — чистое наблюдение (смоук D1);
//    - I2 откат тумблера: OFF → словарь/пакет не трогаются ВООБЩЕ (смоук C2);
//    - I3 сбой storage не рвёт ни запись, ни job (смоук D2/C9);
//    - I4 детерминизм: сортировки (occurrences desc, token asc), фиксированные
//      пороги из настроек (смоук C10/E1);
//    - I5 провенанс и откат: партия = запись в _missreport (лоадер
//      пропускает _-секции — processParsedJson), откат байт-в-байт (смоук C6);
//    - I7 MERGE-семантика Q3 наследована: только synonyms += у СУЩЕСТВУЮЩЕГО
//      ключа, class/aliases не тронуты (смоук C1b/C1c).
//
//  Чистые функции, единственный runtime-import — cyrb53/isMultiWordKey
//  (type-only остальное); storage — интерфейс формы app.vault.adapter
//  (прецедент saveAliasToFile), смоук передаёт Map-фейк.
// ============================================================================

import { cyrb53 } from '../TextUtils';
import { DebugLogger } from '../DebugLogger';
import { isMultiWordKey } from '../concepts/ConceptClassifier';
import type { AliasState, ConceptClass } from './LibraryAliasDictionary';
import type { QueryRoleTelemetry } from '../concepts/RoleTelemetry';

// ── Константы ──────────────────────────────────────────────────────────────

export const MISSREPORT_LOG_VERSION = 1;
export const MISSREPORT_FLIP_CAP = 100;
export const MISSREPORT_TOKEN_CAP = 2000;
const MISSREPORT_EXAMPLE_CAP = 3;
const MISSREPORT_PENDING_TOP = 10;

/** [ВОЛНА 6 / RS] K21: ring-кап rescue-записей в логе (секция rescue). */
export const MISSREPORT_RESCUE_CAP = 200;

/** [ВОЛНА 20 / ZERO-HIT CASCADE] ring-кап zero-hit записей (секция zeroHit). */
export const MISSREPORT_ZEROHIT_CAP = 200;

/** Хранилище-адаптер (форма app.vault.adapter — прецедент saveAliasToFile). */
export interface MissReportStorage {
    exists(path: string): Promise<boolean>;
    read(path: string): Promise<string>;
    write(path: string, content: string): Promise<void>;
    /** [N16 FIX / ВОЛНА 6] Опциональные шаги атомарной записи (эталон
     * BodySearchCache:601-643 — но для НЕВОССТАНОВИМОГО пользовательского
     * словаря; раньше — один write: обрыв → усечённый JSON → загрузчик молча
     * откатывался на встроенный словарь = потеря ВСЕХ пользовательских форм).
     * Отсутствуют (тестовый двойник) → fallback на одиночный write.
     * Сигнатуры — объединение со стабом DataAdapter (remove возвращает
     * Promise<boolean>, реальный адаптер — void): объединение совместимо
     * с обоими; writeTmp возвращает путь (или void — Caller берёт .tmp). */
    writeTmp?(path: string, content: string): Promise<string | void>;
    remove?(path: string): Promise<boolean | void>;
    rename?(from: string, to: string): Promise<void>;
}

/**
 * [N16 FIX / ВОЛНА 6] Прод-обёртка: адаптирует vault.adapter (форма
 * app.vault.adapter) к ПОЛНОМУ атомарному MissReportStorage. Реальный
 * DataAdapter не имеет writeTmp (и может не иметь rename/remove) — без
 * обёртки atomicWriteJson молча падал бы в fallback одиночного write.
 * writeTmp реализован через adapter.write в .tmp-путь; rename/remove —
 * опционально с деградацией (см. atomicWriteJson).
 */
export function makeAtomicStorageFromDataAdapter(adapter: {
    exists(path: string, options?: any): Promise<boolean>;
    read(path: string): Promise<string>;
    write(path: string, data: string, options?: any): Promise<void>;
    remove?(path: string): Promise<boolean | void>;
    rename?(from: string, to: string): Promise<void>;
}): MissReportStorage {
    return {
        exists: (p) => adapter.exists(p),
        read: (p) => adapter.read(p),
        write: (p, c) => adapter.write(p, c),
        writeTmp: async (p, c) => {
            await adapter.write(p, c);
            return p;
        },
        remove: (p) => (adapter.remove ? adapter.remove(p) : Promise.resolve(false)),
        // [FIX P3-21 / OVERHAUL] rename ЧЕСТНО отсутствует, если адаптер его не
        // поддерживает (прежде обёртка всегда предоставляла rejecting-функцию:
        // atomicWriteJson удалял целевой файл (remove поддержан), rename падал
        // — словарь уничтожен, .bak не читается, fallback-ветка была мертва).
        // Теперь без rename атомарная ветка не выбирается вовсе — одиночный
        // write поверх целого файла (деградация, но без потери данных).
        rename: adapter.rename ? ((f, t) => adapter.rename(f, t)) : undefined,
    };
}

/**
 * [N16 FIX / ВОЛНА 6] Атомарная запись JSON-хранилища: tmp → bak →
 * remove(target) → rename(tmp→target). Промежуточные шаги толерантны к
 * отсутствию файла (первая запись). При сбее после rename — целевой файл
 * УЖЕ обновлён; при сбее ДО rename — целевой файл НЕ тронут (старое
 * содержимое целое, .bak — подстраховка для ручного восстановления).
 */
async function atomicWriteJson(storage: MissReportStorage, path: string, content: string): Promise<void> {
    if (!storage.writeTmp || !storage.remove || !storage.rename) {
        // Тестовый двойник / урезанный адаптер — прежний одиночный write.
        await storage.write(path, content);
        return;
    }
    const tmpPath = path + '.tmp';
    const bakPath = path + '.bak';
    try {
        // Step 1: во временный файл.
        const tmp = await storage.writeTmp!(tmpPath, content);
        const finalTmp = typeof tmp === 'string' && tmp ? tmp : tmpPath;
        // Step 2: бэкап предыдущего (если был).
        try {
            const previous = await storage.read(path);
            await storage.write(bakPath, previous);
        } catch { /* нет предыдущего файла — ок */ }
        // Step 3: удалить целевой (rename не перезаписывает существующий).
        try { await storage.remove!(path); } catch { /* файла может не быть — ок */ }
        // Step 4: атомарный rename.
        await storage.rename!(finalTmp, path);
    } catch (e) {
        // Очистка .tmp при сбее — целевой файл не тронут.
        try { await storage.remove!(tmpPath); } catch { /* ignore */ }
        throw e;
    }
}

/** Представление настроек волны 5 (подмножество SearchEngineSettings, V.4). */
export interface MissReportSettingsView {
    /** Кураторский этап: ON → запускается при выполненных условиях; OFF (дефолт) → пропускается. */
    missReportCuratorEnabled?: boolean;
    /** D-гистерезис: промах actionable при ≥N РАЗЛИЧНЫХ строках запроса. */
    missReportHysteresisMin?: number;
    /** Кап автоприёмов класса A за один прогон кураторского этапа. */
    missReportAutoAcceptCap?: number;
}

// ── Типы лога ──────────────────────────────────────────────────────────────

/** Наблюдение промаха одного токена (снимок последнего запроса). */
export interface MissObservation {
    token: string;
    role: 'red' | 'green' | 'info';
    fsLayer?: string;
    echoHit?: { cls: string; canonical: string };
    phraseHeadOf?: string[];
}

/** Единица сбора одного запроса (чистая функция из qs.roleTelemetry). */
export interface MissQueryEntry {
    query: string;
    misses: MissObservation[];
    virtuals: Array<{ head: string; class: string; phrases: string[] }>;
    flip: { withStructure: string; withoutStructure: string } | null;
}

/** Счётчик одной строки запроса (K15: гистерезис = число РАЗЛИЧНЫХ ключей). */
export interface MissQueryCounter { n: number; text: string; ts: number; }

/** Запись токена в логе (аддитивные счётчики per query-hash). */
export interface MissTokenRecord {
    queries: Record<string, MissQueryCounter>;
    firstTs: number;
    lastTs: number;
    role?: 'red' | 'green' | 'info';
    fsLayer?: string;
    echoHit?: { cls: string; canonical: string } | null;
    phraseHeadOf?: string[];
    /** Виртуальный кандидат 1d (голова фразового ключа без записи). */
    virtual?: { class: string; phrases: string[] };
}

/** Структурный флип (разрез б — observability, golden-фид). */
export interface MissFlipRecord {
    query: string; ts: number;
    withStructure: string; withoutStructure: string;
}

/** [ВОЛНА 6 / RS] K21: исход rescue-раунда — рецепт куратору (раздел
 * «Rescue-рецепты» пакета, высший приоритет; PR-10 C-BUG-1: никаких
 * автозаписей LLM-термов в словарь — только человек решает). */
export interface MissRescueRecord {
    query: string;
    outcome: 'rescue-ok' | 'rescue-failed' | 'llm-failed';
    ts: number;
    coverageBefore?: number;
    coverageAfter?: number;
    terms?: string[];
    uncovered?: Array<{ token: string; role?: string }>;
    winnerBefore?: string;
    winnerAfter?: string;
    error?: string;
    /** [S2-D / KM-11] true — LLM-вызов проиграл гонку таймаута и продолжал
     * доживать серверно (движок без поддержки отмены): наблюдаемость вместо
     * молчаливого дожития. Поздний ответ НЕ мутирует стейт (см. инвариант
     * в LibraryRescueStage §LLM). */
    abandoned?: boolean;
}

/** [ВОЛНА 20 / ZERO-HIT CASCADE — F5] Финально пустой бандл после ВСЕХ
 * слоёв каскада (кеш → линейный стем → obsidian-терминал). Тег причины
 * ПОСЛЕДНЕГО слоя различает «нет в индексе» и «нет в корпусе» — раньше
 * zero-hit запросы были неразличимы (аудит F5):
 *   - 'layer0-blindzone' — ни один алиас запроса не является ключом
 *     словарного termPages-индекса (терм невидим кеш-движку; рецепт для
 *     словаря — кандидат на запись, решение за человеком);
 *   - 'not-in-corpus' — терм индексирован/искался всеми слоями, но не
 *     найден нигде (честный miss).
 * Прецедент: MissRescueRecord (K21) — ring-кап, персист тем же дебаунсом. */
export interface MissZeroHitRecord {
    query: string;
    // [FIX P1-10 / OVERHAUL] 'unmeasured' — диагностика слоёв не проводилась
    // (кеш выключен / тело не искалось): прежде такая запись без измерений
    // получала уверенное 'not-in-corpus'. Обратная совместимость: старые
    // читатели нормализуют неизвестное значение в 'not-in-corpus'
    // (mergeMissReportLogs — строки ниже).
    reason: 'layer0-blindzone' | 'not-in-corpus' | 'unmeasured';
    ts: number;
}

/** Персистентный лог промахов (missreport-log.json, рядом со словарём). */
export interface MissReportLog {
    _v: number;
    tokens: Record<string, MissTokenRecord>;
    flips: MissFlipRecord[];
    /** [ВОЛНА 6 / RS] K21: исходы rescue-раундов (ring, кап). */
    rescue?: MissRescueRecord[];
    /** [ВОЛНА 20 / ZERO-HIT CASCADE — F5] zero-hit исходы каскада (ring). */
    zeroHit?: MissZeroHitRecord[];
}

// ── Триагетта ──────────────────────────────────────────────────────────────

export type TriageClass = 'A' | 'B' | 'C' | 'D' | 'R';

/** Кандидат класса A (эхо единственно — доказуемый автоприём). */
export interface TriageCandidateA {
    token: string; distinctQueries: number; occurrences: number; examples: string[];
    echo: { canonical: string; cls: ConceptClass; stem: string; delta: number };
}
/** Кандидат класса B (родственники есть, эхо нет/не единственно — шаблон). */
export interface TriageCandidateB {
    token: string; distinctQueries: number; occurrences: number; examples: string[];
    echoCandidates: string[]; stemRelatives: string[]; fsLayer?: string;
}
/** Кандидат класса C (семантический промах — пакет куратору). */
export interface TriageCandidateC {
    token: string; distinctQueries: number; occurrences: number; examples: string[];
    fsLayer?: string;
}
/** Отложенный (гистерезис) или green/info (не actionable). */
export interface TriageCandidatePending {
    token: string; distinctQueries: number; occurrences: number;
    role?: string; examples: string[];
}
/** Виртуальный кандидат 1d (рецепт одиночной записи, Task 15 §9). */
export interface TriageVirtualCandidate {
    token: string; class: string; phrases: string[];
    distinctQueries: number; occurrences: number; examples: string[];
}

export interface TriageResult {
    a: TriageCandidateA[];
    b: TriageCandidateB[];
    c: TriageCandidateC[];
    d: TriageCandidatePending[];
    r: Array<{ token: string; distinctQueries: number; occurrences: number }>;
    greenInfo: TriageCandidatePending[];
    virtuals: TriageVirtualCandidate[];
    flips: MissFlipRecord[];
}

// ── Кураторский этап ───────────────────────────────────────────────────────

/** Отчёт прогона кураторского этапа (возвращается и при skip). */
export interface CuratorStageReport {
    ran: boolean;
    skippedReason: 'disabled' | 'no-candidates' | null;
    batchId: string | null;
    accepted: Array<{ form: string; canonical: string; class: string }>;
    rejected: Array<{ token: string; canonical: string; reason: string }>;
    packageWritten: boolean;
    packagePath?: string;
    triage: TriageResult;
    ts: number;
    error: string | null;
}

export interface MissReportCuratorDeps {
    storage: MissReportStorage;
    logPath: string;
    dictionaryPath: string;
    packagePath: string;
    aliasState: AliasState;
    settings?: MissReportSettingsView;
    /** [S2-E / Р5-3 — Спринт 2] Сессионная статистика REFERENCES-гейта
     * (bodyReferencesPolicy='exclude'): сколько страниц-литературы исключено
     * + журнал первых 10 заголовков исключённых страниц (ручная проверка
     * владельцем на ложные срабатывания — таблицы с годами). Источник —
     * BodySearchCache.getReferenceStats(); не передан — раздел не рендерится. */
    referencesStats?: { excludedTotal: number; falsePositives: string[] };
    /** Инъекция часов/идентификаторов партий (детерминизм тестов). */
    opts?: { now?: number; makeBatchId?: (now: number) => string };
}

// ═══ Хеш и сбор ═══════════════════════════════════════════════════════════

/** K15: хеш строки запроса (cyrb53, NFC-lower-trim — детерминизм формулировки). */
export function hashQuery(query: string): string {
    return 'q' + cyrb53(String(query ?? '').normalize('NFC').trim().toLowerCase()).toString(36);
}

/**
 * Сбор miss-записи одного запроса из qs.roleTelemetry (чистая функция).
 * Роль — семантика разреза (а) finalizeRoleTelemetry: red = head /
 * functional-head без покрытия; green = modifier-*; info = прочее.
 * covered / consumedByPhrase / species — не промахи.
 */
export function collectMissQueryEntry(
    query: string,
    telemetry: QueryRoleTelemetry | null | undefined,
): MissQueryEntry | null {
    if (!telemetry || !telemetry.cuts) return null;
    const q = String(query ?? '').trim();
    const misses: MissObservation[] = [];
    const seen = new Set<string>();
    for (const tok of telemetry.tokens || []) {
        if (!tok || !tok.token) continue;
        if (seen.has(tok.token)) continue;
        seen.add(tok.token);
        if (tok.covered || tok.consumedByPhrase) continue;
        if (tok.role === 'species') continue;
        let role: 'red' | 'green' | 'info';
        if (tok.role === 'head' || tok.role === 'functional-head') role = 'red';
        else if (tok.role === 'modifier-adj' || tok.role === 'modifier-gen') role = 'green';
        else role = 'info';
        misses.push({
            token: tok.token, role,
            fsLayer: tok.fsLayer,
            echoHit: tok.echoHit ? { cls: tok.echoHit.cls, canonical: tok.echoHit.canonical } : undefined,
            phraseHeadOf: tok.phraseHeadOf,
        });
    }
    const virtuals = (telemetry.cuts.virtualCandidates || []).map(v => ({
        head: v.head, class: v.class, phrases: (v.phrases || []).slice(),
    }));
    const flip = telemetry.cuts.structuralFlip
        ? { withStructure: telemetry.cuts.structuralFlip.withStructure,
            withoutStructure: telemetry.cuts.structuralFlip.withoutStructure }
        : null;
    if (misses.length === 0 && virtuals.length === 0 && !flip) return null;
    return { query: q, misses, virtuals, flip };
}

export function createEmptyMissReportLog(): MissReportLog {
    return { _v: MISSREPORT_LOG_VERSION, tokens: {}, flips: [] };
}

/**
 * Аддитивное слияние записи запроса в лог (K15): счётчики per (token,
 * queryHash) — повтор той же строки наращивает n, но НЕ число различающихся
 * строк (гистерезис = distinct). Флипы — ring-буфер. Токены — LRU-кап 2000
 * по lastTs (гигиена роста). Виртуальные кандидаты 1d — отдельная метка
 * (дубль с red-промахом головы не считается дважды).
 */
export function mergeMissQueryEntry(
    log: MissReportLog,
    entry: MissQueryEntry,
    now?: number,
): void {
    if (!log || !entry) return;
    const ts = typeof now === 'number' ? now : Date.now();
    const qh = hashQuery(entry.query);
    const text = String(entry.query).slice(0, 120);
    const touch = (token: string, extra?: (rec: MissTokenRecord) => void) => {
        let rec = log.tokens[token];
        if (!rec) rec = log.tokens[token] = { queries: {}, firstTs: ts, lastTs: ts };
        let q = rec.queries[qh];
        if (!q) q = rec.queries[qh] = { n: 0, text, ts };
        q.n += 1; q.ts = ts;
        rec.lastTs = ts;
        if (extra) extra(rec);
    };
    const missTokens = new Set((entry.misses || []).map(m => m.token));
    for (const m of entry.misses || []) {
        touch(m.token, rec => {
            rec.role = m.role;
            if (m.fsLayer !== undefined) rec.fsLayer = m.fsLayer;
            rec.echoHit = m.echoHit ? { cls: m.echoHit.cls, canonical: m.echoHit.canonical } : null;
            if (m.phraseHeadOf !== undefined) rec.phraseHeadOf = m.phraseHeadOf;
        });
    }
    for (const v of entry.virtuals || []) {
        if (!v.head || missTokens.has(v.head)) continue;
        touch(v.head, rec => {
            rec.role = 'red';
            rec.virtual = { class: v.class, phrases: (v.phrases || []).slice() };
        });
    }
    if (entry.flip) {
        log.flips.push({ query: text, ts,
            withStructure: entry.flip.withStructure, withoutStructure: entry.flip.withoutStructure });
        if (log.flips.length > MISSREPORT_FLIP_CAP) log.flips.splice(0, log.flips.length - MISSREPORT_FLIP_CAP);
    }
    const keys = Object.keys(log.tokens);
    if (keys.length > MISSREPORT_TOKEN_CAP) {
        keys.sort((a, b) => (log.tokens[a].lastTs || 0) - (log.tokens[b].lastTs || 0));
        for (let i = 0; i < keys.length - MISSREPORT_TOKEN_CAP; i++) delete log.tokens[keys[i]];
    }
}

/** Слияние двух логов (файл + память коллектора) — аддитивные счётчики. */
/** [ВОЛНА 6 / RS] K21: append rescue-исхода в лог (ring-кап). */
export function appendRescueRecord(log: MissReportLog, entry: MissRescueRecord): void {
    if (!Array.isArray(log.rescue)) log.rescue = [];
    log.rescue.push(entry);
    if (log.rescue.length > MISSREPORT_RESCUE_CAP) {
        log.rescue.splice(0, log.rescue.length - MISSREPORT_RESCUE_CAP);
    }
}

/** [ВОЛНА 20 / ZERO-HIT CASCADE — F5] append zero-hit исхода (ring-кап,
 * прецедент appendRescueRecord). Запись НЕ дедупится по запросу: повторы
 * = частота.zero-hit-событий (как rescue-исходы). */
export function appendZeroHitRecord(log: MissReportLog, entry: MissZeroHitRecord): void {
    if (!Array.isArray(log.zeroHit)) log.zeroHit = [];
    log.zeroHit.push({
        query: String(entry.query ?? '').slice(0, 120),
        // [FIX P1-10 / OVERHAUL] Нормализация с сохранением 'unmeasured'
        // (неизвестные значения легаси — в 'not-in-corpus', как прежде).
        reason: (entry.reason === 'layer0-blindzone' || entry.reason === 'unmeasured')
            ? entry.reason : 'not-in-corpus',
        ts: typeof entry.ts === 'number' ? entry.ts : Date.now(),
    });
    if (log.zeroHit.length > MISSREPORT_ZEROHIT_CAP) {
        log.zeroHit.splice(0, log.zeroHit.length - MISSREPORT_ZEROHIT_CAP);
    }
}

export function mergeMissReportLogs(dst: MissReportLog, src: MissReportLog | null | undefined): MissReportLog {
    if (!dst || !src) return dst;
    for (const token of Object.keys(src.tokens || {})) {
        const rec = src.tokens[token];
        let d = dst.tokens[token];
        if (!d) d = dst.tokens[token] = { queries: {}, firstTs: rec.firstTs, lastTs: rec.lastTs };
        for (const qh of Object.keys(rec.queries || {})) {
            const q = rec.queries[qh];
            let dq = d.queries[qh];
            if (!dq) dq = d.queries[qh] = { n: 0, text: q.text, ts: q.ts };
            dq.n += q.n || 0;
            if ((q.ts || 0) > (dq.ts || 0)) { dq.ts = q.ts; dq.text = q.text; }
        }
        const prevLast = d.lastTs || 0;
        d.firstTs = Math.min(d.firstTs || Infinity, rec.firstTs || Infinity);
        d.lastTs = Math.max(prevLast, rec.lastTs || 0);
        if ((rec.lastTs || 0) >= prevLast) {
            d.role = rec.role; d.fsLayer = rec.fsLayer; d.echoHit = rec.echoHit;
            d.phraseHeadOf = rec.phraseHeadOf; d.virtual = rec.virtual;
        }
    }
    for (const f of src.flips || []) dst.flips.push(f);
    dst.flips.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    if (dst.flips.length > MISSREPORT_FLIP_CAP) dst.flips.splice(0, dst.flips.length - MISSREPORT_FLIP_CAP);
    // [ВОЛНА 6 / RS] K21: rescue-секция сливаются аддитивно (ring-кап).
    if (Array.isArray(src.rescue) && src.rescue.length > 0) {
        if (!Array.isArray(dst.rescue)) dst.rescue = [];
        for (const r of src.rescue) dst.rescue.push(r);
        dst.rescue.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        if (dst.rescue.length > MISSREPORT_RESCUE_CAP) {
            dst.rescue.splice(0, dst.rescue.length - MISSREPORT_RESCUE_CAP);
        }
    }
    // [ВОЛНА 20 / ZERO-HIT CASCADE — F5] zeroHit-секция — аддитивно (ring-кап).
    if (Array.isArray(src.zeroHit) && src.zeroHit.length > 0) {
        if (!Array.isArray(dst.zeroHit)) dst.zeroHit = [];
        for (const r of src.zeroHit) dst.zeroHit.push(r);
        dst.zeroHit.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        if (dst.zeroHit.length > MISSREPORT_ZEROHIT_CAP) {
            dst.zeroHit.splice(0, dst.zeroHit.length - MISSREPORT_ZEROHIT_CAP);
        }
    }
    return dst;
}

// ═══ Зеркала стем-каскада (K16) ═══════════════════════════════════════════

/** Победители стем-каскада [2,1,3]: {source, stem, removeLen, delta, candidates}. */
export interface StemWinners {
    source: 'key' | 'syn';
    stem: string;
    removeLen: number;
    delta: number;
    candidates: string[];
}

/**
 * Ядро зеркала (K16): победители стем-каскада [2,1,3] — ключи приоритетнее
 * синонимов (как в реальном эхо/1c), только классные однословные записи.
 * Возвращает ВСЕХ кандидатов min-delta на победившем removeLen —
 * уникальность победителя = доказуемость автоприёма. lower — однословный
 * RU ≥5 (порог на вызывающем: эхо — ровно 5, R-проверка — ≥6).
 */
export function findStemWinners(lower: string, aliasState: AliasState): StemWinners | null {
    for (const removeLen of [2, 1, 3]) {
        const stem = lower.slice(0, -removeLen);
        if (stem.length < 4) continue;
        const keyCandidates = aliasState.stemPrefixIndex && aliasState.stemPrefixIndex.get(stem);
        if (keyCandidates && keyCandidates.size > 0) {
            let minDelta = Infinity;
            const deltas = new Map<string, number>();
            for (const k of keyCandidates) {
                if (isMultiWordKey(k)) continue;
                if (!k.startsWith(stem)) continue;
                const meta = aliasState.aliasMetadata && aliasState.aliasMetadata.get(k);
                if (!meta || !meta.class) continue;
                const d = Math.abs(k.length - lower.length);
                deltas.set(k, d);
                if (d < minDelta) minDelta = d;
            }
            if (deltas.size > 0) {
                const winners = Array.from(deltas.keys()).filter(k => deltas.get(k) === minDelta).sort();
                return { source: 'key', stem, removeLen, delta: minDelta, candidates: winners };
            }
        }
        const synCandidates = aliasState.synonymStemIndex && aliasState.synonymStemIndex.get(stem);
        if (synCandidates && synCandidates.size > 0) {
            let bestSynDelta = Infinity;
            for (const s of synCandidates) {
                if (isMultiWordKey(s)) continue;
                if (!s.startsWith(stem)) continue;
                const d = Math.abs(s.length - lower.length);
                if (d < bestSynDelta) bestSynDelta = d;
            }
            if (isFinite(bestSynDelta)) {
                const canonSet = new Set<string>();
                for (const s of synCandidates) {
                    if (isMultiWordKey(s) || !s.startsWith(stem)) continue;
                    if (Math.abs(s.length - lower.length) !== bestSynDelta) continue;
                    const canon = aliasState.synonymForwardMap && aliasState.synonymForwardMap.get(s);
                    const meta = canon ? aliasState.aliasMetadata.get(canon) : null;
                    if (canon && meta && meta.class) canonSet.add(canon);
                }
                if (canonSet.size > 0) {
                    return { source: 'syn', stem, removeLen, delta: bestSynDelta,
                        candidates: Array.from(canonSet).sort() };
                }
            }
        }
    }
    return null;
}

/** Зеркало эха (зона РОВНО 5 символов — K7 волны 3): findStemWinners для 5. */
export function findEchoCandidates(token: string, aliasState: AliasState): StemWinners | null {
    const lower = String(token ?? '').toLowerCase().trim();
    if (lower.length !== 5 || !/[а-яё]/i.test(lower)) return null;
    return findStemWinners(lower, aliasState);
}

/**
 * R-проверка (K16): разрешается ли токен ТЕКУЩИМ словарём — точный
 * ключ/синоним (Tier 1a/1b) ИЛИ 1c/1b.5-эквивалент для ≥6 (классный
 * стем-победитель существует — рантайм бы классифицировал). FS3/эхо НЕ
 * считаются разрешением: 5-символьная зона — территория автоприёма A
 * (перевод из «последнего шанса» в прямой Tier 1b — улучшение, не шум).
 */
export function isResolvedToken(token: string, aliasState: AliasState): boolean {
    const lower = String(token ?? '').toLowerCase().trim();
    if (!lower) return false;
    const meta = aliasState.aliasMetadata && aliasState.aliasMetadata.get(lower);
    if (meta && meta.class) return true;
    const synCanon = aliasState.synonymForwardMap && aliasState.synonymForwardMap.get(lower);
    if (synCanon && aliasState.aliasMetadata.get(synCanon)) return true;
    if (lower.length >= 6 && /[а-яё]/i.test(lower)) {
        const w = findStemWinners(lower, aliasState);
        if (w && w.candidates.length > 0) return true;
    }
    return false;
}

/** Родственники по стему (без требования класса) — зона B-шаблонов. */
export function findStemRelatives(token: string, aliasState: AliasState): string[] {
    const lower = String(token ?? '').toLowerCase().trim();
    if (lower.length < 5 || !/[а-яё]/i.test(lower)) return [];
    const rel = new Set<string>();
    for (const removeLen of [1, 2, 3]) {
        const stem = lower.slice(0, -removeLen);
        if (stem.length < 4) continue;
        const keys = aliasState.stemPrefixIndex && aliasState.stemPrefixIndex.get(stem);
        if (keys) for (const k of keys) {
            if (!isMultiWordKey(k) && k.startsWith(stem)) rel.add(k);
        }
        const syns = aliasState.synonymStemIndex && aliasState.synonymStemIndex.get(stem);
        if (syns) for (const s of syns) {
            if (isMultiWordKey(s) || !s.startsWith(stem)) continue;
            const canon = aliasState.synonymForwardMap && aliasState.synonymForwardMap.get(s);
            rel.add(canon || s);
        }
    }
    return Array.from(rel).sort();
}

// ═══ Триагетта ════════════════════════════════════════════════════════════

/**
 * Триагетта (§4 спеки): R (разрешается сейчас) / D (гистерезис, green-info) /
 * A (эхо единственно) / B (родственники есть, эха нет/не единственно) /
 * C (семантический промах) + виртуальные кандидаты 1d. Сортировки
 * детерминированы: (occurrences desc, token asc).
 */
export function triageMissReport(
    log: MissReportLog,
    aliasState: AliasState,
    settings?: MissReportSettingsView,
): TriageResult {
    const hyst = Math.max(2, (settings && settings.missReportHysteresisMin) || 2);
    const result: TriageResult = { a: [], b: [], c: [], d: [], r: [], greenInfo: [], virtuals: [], flips: [] };
    for (const token of Object.keys(log.tokens || {}).sort()) {
        const rec = log.tokens[token];
        const distinct = Object.keys(rec.queries || {}).length;
        const occurrences = Array.from(Object.values(rec.queries || {}))
            .reduce((acc, q) => acc + (q.n || 0), 0);
        const examples = Array.from(Object.values(rec.queries || {}))
            .sort((x, y) => (x.ts || 0) - (y.ts || 0))
            .slice(0, MISSREPORT_EXAMPLE_CAP).map(q => q.text);
        // R: токен уже разрешается текущим словарём (самоочистка петли — K16)
        if (isResolvedToken(token, aliasState)) {
            result.r.push({ token, distinctQueries: distinct, occurrences });
            continue;
        }
        const lower = token.toLowerCase();
        const actionable = rec.role === 'red' && distinct >= hyst;
        if (!actionable) {
            const cand: TriageCandidatePending =
                { token, distinctQueries: distinct, occurrences, role: rec.role, examples };
            if (rec.role !== 'red') result.greenInfo.push(cand);
            else result.d.push(cand);
            continue;
        }
        // виртуальный кандидат 1d → рецепт одиночной записи (K18; A/B/C не нужен)
        if (rec.virtual) {
            result.virtuals.push({ token, class: rec.virtual.class, phrases: rec.virtual.phrases,
                distinctQueries: distinct, occurrences, examples });
            continue;
        }
        const echo = findEchoCandidates(lower, aliasState);
        if (echo && echo.candidates.length === 1) {
            const canonical = echo.candidates[0];
            const meta = aliasState.aliasMetadata && aliasState.aliasMetadata.get(canonical);
            result.a.push({ token, distinctQueries: distinct, occurrences, examples,
                echo: { canonical, cls: (meta && meta.class as ConceptClass) || 'generic' as ConceptClass,
                    stem: echo.stem, delta: echo.delta } });
        } else {
            const relatives = findStemRelatives(lower, aliasState);
            if (echo || relatives.length > 0) {
                result.b.push({ token, distinctQueries: distinct, occurrences, examples,
                    echoCandidates: echo ? echo.candidates : [], stemRelatives: relatives,
                    fsLayer: rec.fsLayer });
            } else {
                result.c.push({ token, distinctQueries: distinct, occurrences, examples,
                    fsLayer: rec.fsLayer });
            }
        }
    }
    result.flips = (log.flips || []).slice(-20);
    const byOcc = <T extends { occurrences: number; token: string }>(x: T, y: T) =>
        (y.occurrences - x.occurrences) || (x.token < y.token ? -1 : 1);
    for (const k of ['a', 'b', 'c', 'd', 'greenInfo', 'virtuals', 'r'] as const) {
        (result[k] as Array<{ occurrences: number; token: string }>).sort(byOcc);
    }
    return result;
}

// ═══ Валидатор и автоприём ════════════════════════════════════════════════

/**
 * Единый валидатор писателей (K17): автоприём разрешён ТОЛЬКО для
 * доказуемо-нейтральной записи — форма однословная RU длины 5 (зона эха),
 * каноник существует с классом, форма не является чужой поверхностью
 * (ключ/синоним другого каноника) и не дублируется.
 */
export function validateAutoForm(
    form: string,
    canonical: string,
    aliasState: AliasState,
): { ok: boolean; reason?: string } {
    const f = String(form ?? '').toLowerCase().trim();
    if (!f) return { ok: false, reason: 'empty' };
    if (/\s/.test(f) || (f.includes('-') && f.replace(/[^а-яёa-z]-/gi, '').includes('-'))) {
        return { ok: false, reason: 'multiword' };
    }
    if (f.length !== 5 || !/[а-яё]/i.test(f)) return { ok: false, reason: 'not-echo-zone' };
    const canon = String(canonical ?? '').toLowerCase().trim();
    if (!canon) return { ok: false, reason: 'no-canonical' };
    const meta = aliasState.aliasMetadata && aliasState.aliasMetadata.get(canon);
    if (!meta) return { ok: false, reason: 'canonical-missing' };
    if (!meta.class) return { ok: false, reason: 'canonical-classless' };
    if (aliasState.aliasMetadata && aliasState.aliasMetadata.has(f)) return { ok: false, reason: 'foreign-key' };
    const fCanon = aliasState.synonymForwardMap ? aliasState.synonymForwardMap.get(f) : undefined;
    if (fCanon && fCanon !== canon) return { ok: false, reason: 'foreign-synonym' };
    if (Array.isArray(meta.synonyms)
        && meta.synonyms.map(s => String(s).toLowerCase().trim()).includes(f)) {
        return { ok: false, reason: 'duplicate' };
    }
    return { ok: true };
}

/** Кандидат автоприёма (из триагетты A). */
export interface AutoFormCandidate {
    token: string;
    echo: { canonical: string; cls: string; stem: string; delta: number };
}

/** Результат партии автоприёма. */
export interface AutoFormBatch {
    batchId: string | null;
    accepted: Array<{ form: string; canonical: string; class: string }>;
    rejected: Array<{ token: string; canonical: string; reason: string }>;
    error?: string;
}

/**
 * Автоприём класса A (K17): форма → synonyms СУЩЕСТВУЮЩЕЙ записи каноника
 * (MERGE-семантика Q3 — не создаёт конкурирующих копий, class/aliases не
 * тронуты) + провенанс в _missreport (лоадер пропускает _-секции).
 */
export async function writeAutoFormBatch(
    storage: MissReportStorage,
    dictionaryPath: string,
    candidates: AutoFormCandidate[],
    aliasState: AliasState,
    opts?: { cap?: number; now?: number; makeBatchId?: (now: number) => string },
): Promise<AutoFormBatch> {
    opts = opts || {};
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    // [FIX P3-20 / OVERHAUL] `opts.cap ?? 25` вместо `Math.max(1, opts.cap || 25)`:
    // прежде cap=0 превращался в 25 — «отключить автоприём нулём» было
    // невозможно, задокументированный тумблер был фиктивен.
    const cap = typeof opts.cap === 'number' && opts.cap >= 0 ? opts.cap : 25;
    const accepted: AutoFormBatch['accepted'] = [];
    const rejected: AutoFormBatch['rejected'] = [];
    if (!candidates || candidates.length === 0) return { batchId: null, accepted, rejected };
    if (!(await storage.exists(dictionaryPath))) {
        return { batchId: null, accepted, rejected, error: 'no-dictionary' };
    }
    let parsed: any;
    try {
        parsed = JSON.parse(await storage.read(dictionaryPath));
    } catch {
        return { batchId: null, accepted, rejected, error: 'unparseable' };
    }
    if (!parsed || typeof parsed !== 'object') {
        return { batchId: null, accepted, rejected, error: 'unparseable' };
    }
    if (!parsed._missreport || typeof parsed._missreport !== 'object') parsed._missreport = { batches: {} };
    if (!parsed._missreport.batches) parsed._missreport.batches = {};
    const batchId = opts.makeBatchId ? opts.makeBatchId(now) : 'b-' + now.toString(36);
    const batchEntries: Array<{ section: string; term: string; form: string; class: string; synonymsCreated?: boolean }> = [];
    const sectionOf = new Map<string, string>();
    for (const section of Object.keys(parsed)) {
        if (section.startsWith('_')) continue;
        const items = parsed[section];
        if (!items || typeof items !== 'object') continue;
        for (const k of Object.keys(items)) {
            // [N16 FIX / ВОЛНА 6] first-wins: при дубле канона в нескольких
            // секциях НЕ перезаписываем ключ — детерминизм (раньше побеждала
            // последняя секция по порядку Object.keys).
            const kLower = String(k).toLowerCase().trim();
            if (!sectionOf.has(kLower)) sectionOf.set(kLower, section);
        }
    }
    let budget = cap;
    for (const cand of candidates) {
        if (budget <= 0) { rejected.push({ token: cand.token, canonical: cand.echo.canonical, reason: 'cap' }); continue; }
        const v = validateAutoForm(cand.token, cand.echo.canonical, aliasState);
        if (!v.ok) { rejected.push({ token: cand.token, canonical: cand.echo.canonical, reason: v.reason || 'invalid' }); continue; }
        const canonLower = String(cand.echo.canonical).toLowerCase().trim();
        const section = sectionOf.get(canonLower);
        if (!section) { rejected.push({ token: cand.token, canonical: cand.echo.canonical, reason: 'canonical-not-in-file' }); continue; }
        const items = parsed[section];
        const key = Object.keys(items).find(k => String(k).toLowerCase().trim() === canonLower);
        const entry = key ? items[key] : null;
        if (!entry || typeof entry !== 'object') { rejected.push({ token: cand.token, canonical: cand.echo.canonical, reason: 'canonical-not-in-file' }); continue; }
        const syns = Array.isArray(entry.synonyms)
            ? entry.synonyms.map((s: unknown) => String(s).toLowerCase().trim()) : [];
        if (syns.includes(cand.token)) { rejected.push({ token: cand.token, canonical: cand.echo.canonical, reason: 'duplicate' }); continue; }
        // [N16 FIX] Провенанс: массив создан ЭТОЙ партией → при откате пустой
        // массив можно удалить целиком; существовавший до партии — НЕ трогаем
        // (пользовательский "synonyms": [] остаётся в файле).
        const synonymsCreated = !Array.isArray(entry.synonyms);
        if (!Array.isArray(entry.synonyms)) entry.synonyms = [];
        entry.synonyms.push(cand.token);
        batchEntries.push({ section, term: key as string, form: cand.token, class: cand.echo.cls, synonymsCreated });
        accepted.push({ form: cand.token, canonical: cand.echo.canonical, class: cand.echo.cls });
        budget -= 1;
    }
    let batchIdOut: string | null = null;
    if (batchEntries.length > 0) {
        batchIdOut = batchId;
        parsed._missreport.batches[batchId] = { ts: now, entries: batchEntries };
        // [N16 FIX / ВОЛНА 6] Атомарная запись (tmp→bak→remove→rename) вместо
        // одиночного write: обрыв записи больше не превращает словарь в
        // усечённый JSON (загрузчик молча откатывался на встроенный словарь).
        await atomicWriteJson(storage, dictionaryPath, JSON.stringify(parsed, null, 2));
    }
    return { batchId: batchIdOut, accepted, rejected };
}

/** Откат партии автоприёма: снять формы + удалить запись партии. */
export async function rollbackAutoFormBatch(
    storage: MissReportStorage,
    dictionaryPath: string,
    batchId: string,
): Promise<boolean> {
    if (!(await storage.exists(dictionaryPath))) return false;
    let parsed: any;
    try {
        parsed = JSON.parse(await storage.read(dictionaryPath));
    } catch {
        return false;
    }
    const batch = parsed && parsed._missreport && parsed._missreport.batches
        && parsed._missreport.batches[batchId];
    if (!batch || !Array.isArray(batch.entries)) return false;
    for (const e of batch.entries) {
        const items = parsed[e.section];
        if (!items || !items[e.term]) continue;
        const entry = items[e.term];
        if (Array.isArray(entry.synonyms)) {
            entry.synonyms = entry.synonyms.filter(
                (s: unknown) => String(s).toLowerCase() !== String(e.form).toLowerCase());
            // [N16 FIX / ВОЛНА 6] Поле synonyms удаляем ТОЛЬКО если массив был
            // создан этой партией (провенанс synonymsCreated в записи партии).
            // Раньше: «пусто → delete» сносил пользовательское "synonyms": []
            // вместе с пустотой. Осознанное ограничение (ВП-14): string-equality
            // остаётся — если пользователь вручную добавил ту же форму между
            // приёмом и откатом, откат снимет и её (полномочия отката —
            // «снять форму», не «снять мою форму»).
            if (entry.synonyms.length === 0 && e.synonymsCreated === true) delete entry.synonyms;
        }
    }
    delete parsed._missreport.batches[batchId];
    if (Object.keys(parsed._missreport.batches).length === 0) delete parsed._missreport;
    // [N16 FIX / ВОЛНА 6] Атомарная запись — как в writeAutoFormBatch.
    await atomicWriteJson(storage, dictionaryPath, JSON.stringify(parsed, null, 2));
    return true;
}

// ═══ Пакет куратору ═══════════════════════════════════════════════════════

function fmtQueries(cand: { distinctQueries: number; occurrences: number }): string {
    return cand.distinctQueries + ' запр./' + cand.occurrences + ' вхожд.';
}

/** Пакет куратору — детерминированный markdown от (триагетта, партия, now). */
export function renderCuratorPackage(
    triage: TriageResult,
    batch: AutoFormBatch | null,
    opts?: { now?: number; rescue?: MissRescueRecord[]; referencesStats?: { excludedTotal: number; falsePositives: string[] } },
): string {
    const now = opts && typeof opts.now === 'number' ? opts.now : Date.now();
    const L: string[] = [];
    L.push('# Miss-Report: пакет куратору');
    L.push('');
    L.push('- сгенерировано: ' + new Date(now).toISOString());
    L.push('- партия автоприёма: ' + ((batch && batch.batchId) || '—'));
    L.push('- кандидаты: A=' + triage.a.length + ' B=' + triage.b.length + ' C=' + triage.c.length
        + ' виртуальные=' + triage.virtuals.length + ' | отложено(D)=' + triage.d.length
        + ' green/info=' + triage.greenInfo.length + ' | самоочистка(R)=' + triage.r.length);
    L.push('');
    // [ВОЛНА 6 / RS] K21: rescue-рецепты — ВЫСШИЙ приоритет курирования:
    // термы LLM уже помогли (coverage-Δ доказана) — кандидаты-синонимы.
    // Никакого автоприёма: PR-10 C-BUG-1 — LLM-выдача только через куратора.
    const rescueRecs = (opts && Array.isArray(opts.rescue)) ? opts.rescue : [];
    L.push('## Rescue-рецепты — LLM-подсказки при слабом покрытии (высший приоритет)');
    if (rescueRecs.length === 0) L.push('(пусто)');
    for (const r of rescueRecs.slice(-MISSREPORT_RESCUE_CAP)) {
        L.push('- «' + r.query + '» → ' + r.outcome
            + ' (coverage ' + Number(r.coverageBefore).toFixed(2)
            + ' → ' + (r.coverageAfter != null ? Number(r.coverageAfter).toFixed(2) : '—') + ')'
            + (r.terms && r.terms.length ? '; термы: ' + r.terms.map(t => '«' + t + '»').join(', ') : ''));
        if (r.uncovered && r.uncovered.length) {
            L.push('  непокрытые: ' + r.uncovered.map(u => '«' + u.token + '» (' + u.role + ')').join(', '));
        }
    }
    L.push('');
    // [S2-E / Р5-3 — Спринт 2] Наблюдаемость REFERENCES-политики 'exclude':
    // сколько страниц-литературы исключено за окно наблюдения + журнал
    // заголовков исключённых страниц — ручная проверка на ложные срабатывания
    // (таблицы с годами рискуют попасть под исключение; Р4-дискуссия).
    // Не передано (deps без referencesStats) — раздел пропускается.
    if (opts && opts.referencesStats) {
        L.push('## REFERENCES-политика — исключённые страницы (проверьте на ложные срабатывания)');
        L.push('- исключено страниц за окно наблюдения: ' + opts.referencesStats.excludedTotal);
        if (opts.referencesStats.falsePositives.length === 0) {
            L.push('- журнал заголовков: (пусто)');
        } else {
            L.push('- журнал заголовков (первые 10 за сессию):');
            for (const fp of opts.referencesStats.falsePositives) {
                L.push('  - ' + fp);
            }
        }
        L.push('- политика: bodyReferencesPolicy=exclude — отключение/откат: режим badge (настройка поиска)');
        L.push('');
    }
    L.push('## Класс A — автоприём (применено / отклонено)');
    if (triage.a.length === 0) L.push('(пусто)');
    for (const a of triage.a) {
        const acc = batch && batch.accepted && batch.accepted.some(x => x.form === a.token);
        const rej = batch && batch.rejected && batch.rejected.find(x => x.token === a.token);
        L.push('- «' + a.token + '» → «' + a.echo.canonical + '» (' + a.echo.cls
            + ', стем «' + a.echo.stem + '», delta ' + a.echo.delta + '): synonyms += «' + a.token + '»'
            + (acc ? ' — применено (партия ' + batch!.batchId + ')'
                : (rej ? ' — отклонено: ' + rej.reason : ' — не выполнялось')));
    }
    L.push('');
    L.push('## Класс B — готовые шаблоны (проверьте канон)');
    if (triage.b.length === 0) L.push('(пусто)');
    for (const b of triage.b) {
        const rel = (b.echoCandidates.length > 0 ? 'эхо-кандидаты: ' + b.echoCandidates.join(', ')
            : 'родственники: ' + b.stemRelatives.join(', '));
        L.push('- «' + b.token + '» (' + rel + '; ' + fmtQueries(b) + ') — предлагаем: '
            + 'synonyms каноника += «' + b.token + '»');
    }
    L.push('');
    L.push('## Класс C — семантические промахи (нужна запись)');
    if (triage.c.length === 0) L.push('(пусто)');
    for (const c of triage.c) {
        L.push('- «' + c.token + '»' + (c.fsLayer ? ' (посл. слой: ' + c.fsLayer + ')' : '')
            + ' — ' + fmtQueries(c) + '; примеры: '
            + c.examples.map(e => '«' + e + '»').join(', '));
    }
    L.push('');
    L.push('## Виртуальные кандидаты — рецепт одиночной записи (Task 15 §9)');
    if (triage.virtuals.length === 0) L.push('(пусто)');
    for (const v of triage.virtuals) {
        L.push('- «' + v.token + '» — консенсус-класс: ' + v.class + '; фразы: '
            + v.phrases.map(p => '«' + p + '»').join(', ') + '; ' + fmtQueries(v));
        L.push('  { "' + v.token + '": { "aliases": [], "class": "' + v.class + '", "synonyms": [] } }');
    }
    L.push('');
    L.push('## Структурные флипы (golden-фид, последние 20)');
    if (triage.flips.length === 0) L.push('(пусто)');
    for (const f of triage.flips) {
        L.push('- «' + f.query + '»: без структуры «' + f.withoutStructure
            + '» → со структурой «' + f.withStructure + '»');
    }
    L.push('');
    L.push('## Отложено (гистерезис) и green/info (топ-' + MISSREPORT_PENDING_TOP + ')');
    const pending = triage.d.concat(triage.greenInfo).slice(0, MISSREPORT_PENDING_TOP);
    if (pending.length === 0) L.push('(пусто)');
    for (const p of pending) {
        L.push('- «' + p.token + '» (' + (p.role || 'red') + ', ' + fmtQueries(p) + ')');
    }
    L.push('');
    L.push('## Самоочистка (R): ' + triage.r.length + ' записей');
    for (const r of triage.r.slice(0, MISSREPORT_PENDING_TOP)) {
        L.push('- «' + r.token + '» — разрешается текущим словарём (' + fmtQueries(r) + ')');
    }
    return L.join('\n') + '\n';
}

// ═══ Кураторский этап (тумблер — дополнение владельца) ════════════════════

/**
 * КУРАТОРСКИЙ ЭТАП (дополнение владельца 2026-09-23): включён И условия
 * выполнены → автоприём A + пакет B/C; отключён → этап ПРОПУСКАЕТСЯ
 * (skipped: 'disabled' — словарь не тронут, пакета нет). Условия:
 * гистерезис D пройден, ≥1 actionable-кандидат.
 */
export async function runMissReportCurator(deps: MissReportCuratorDeps): Promise<CuratorStageReport> {
    const opts = deps.opts || {};
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    let log: MissReportLog = createEmptyMissReportLog();
    try {
        if (await deps.storage.exists(deps.logPath)) {
            const raw = JSON.parse(await deps.storage.read(deps.logPath));
            if (raw && raw._v === MISSREPORT_LOG_VERSION) log = raw;
        }
    } catch {
        log = createEmptyMissReportLog(); // деградация: триагетта по пустому логу
    }
    const triage = triageMissReport(log, deps.aliasState, deps.settings);
    const enabled = !!(deps.settings && deps.settings.missReportCuratorEnabled);
    const actionable = triage.a.length + triage.b.length + triage.c.length + triage.virtuals.length;
    if (!enabled) {
        return { ran: false, skippedReason: 'disabled', batchId: null, accepted: [],
            rejected: [], packageWritten: false, triage, ts: now, error: null };
    }
    if (actionable === 0) {
        return { ran: false, skippedReason: 'no-candidates', batchId: null, accepted: [],
            rejected: [], packageWritten: false, triage, ts: now, error: null };
    }
    let batch: AutoFormBatch = { batchId: null, accepted: [], rejected: [] };
    let error: string | null = null;
    try {
        batch = await writeAutoFormBatch(deps.storage, deps.dictionaryPath, triage.a,
            deps.aliasState, {
                // [S2-D / KL-1 — fix] ?? вместо ||: программный 0 («не принимать
                // ничего») больше не молча превращается в 25. Через UI cap
                // недостижим (NUMBER_CLAMPS [1,100]), но программные вызовы и
                // тесты получали ложную семантику (регресс P3-20).
                cap: (deps.settings?.missReportAutoAcceptCap) ?? 25,
                now, makeBatchId: opts.makeBatchId,
            });
        if (batch.error) error = 'auto-form: ' + batch.error;
    } catch (e) {
        error = 'auto-form: ' + ((e && (e as Error).message) || String(e));
    }
    let packageWritten = false;
    try {
        // [S2-D / KM-19 — fix] rescue передаётся в пакет куратора: лог уже
        // прочитан выше (:961-969) тем же пайплайном; раньше параметр не
        // передавался — раздел вечно «(пусто)», хотя данные собираются и
        // персистятся (K21, лог :419-426; TX4: с rescue — рендерится).
        const pkg = renderCuratorPackage(triage, batch, { now, rescue: log.rescue, referencesStats: deps.referencesStats });
        await deps.storage.write(deps.packagePath, pkg);
        packageWritten = true;
    } catch (e) {
        error = error || ('package: ' + ((e && (e as Error).message) || String(e)));
    }
    return { ran: true, skippedReason: null, batchId: batch.batchId,
        accepted: batch.accepted, rejected: batch.rejected,
        packageWritten, packagePath: deps.packagePath, triage, ts: now, error };
}

// ═══ Коллектор (runtime) ══════════════════════════════════════════════════

/** Коллектор промахов: чистое наблюдение + ленивый лог + дебаунс-персист. */
export interface MissReportCollector {
    record(query: string, telemetry: QueryRoleTelemetry | null | undefined): boolean;
    /** [ВОЛНА 6 / RS] K21: append rescue-исхода (тот же дебаунс-персист). */
    recordRescueOutcome(rec: MissRescueRecord): void;
    /** [ВОЛНА 20 / ZERO-HIT CASCADE — F5] append zero-hit исхода каскада
     * (layer0-blindzone / not-in-corpus; тот же дебаунс-персист). */
    recordZeroHitOutcome(rec: MissZeroHitRecord): void;
    ensureLoaded(): Promise<void>;
    flush(): Promise<void>;
    actionableCount(hysteresisMin?: number): Promise<number>;
    getLog(): MissReportLog | null;
}

export function createMissReportCollector(
    storage: MissReportStorage,
    logPath: string,
    opts?: { saveDebounceMs?: number; nowOf?: () => number },
): MissReportCollector {
    opts = opts || {};
    const saveDebounceMs = opts.saveDebounceMs != null ? opts.saveDebounceMs : 10000;
    const nowOf = opts.nowOf || (() => Date.now());
    let log: MissReportLog | null = null;
    let pending: Array<[MissQueryEntry, number]> = [];
    let pendingRescue: MissRescueRecord[] = [];
    let pendingZeroHit: MissZeroHitRecord[] = [];
    let initPromise: Promise<void> | null = null;
    let saveTimer: ReturnType<typeof setTimeout> | null = null;

    function record(query: string, telemetry: QueryRoleTelemetry | null | undefined): boolean {
        const entry = collectMissQueryEntry(query, telemetry);
        if (!entry) return false;
        const now = nowOf();
        if (log) mergeMissQueryEntry(log, entry, now);
        else pending.push([entry, now]);
        scheduleSave();
        return true;
    }

    function recordRescueOutcome(rec: MissRescueRecord): void {
        if (!rec || !rec.query) return;
        const entry: MissRescueRecord = {
            query: String(rec.query),
            outcome: rec.outcome,
            ts: typeof rec.ts === 'number' ? rec.ts : nowOf(),
            coverageBefore: rec.coverageBefore,
            coverageAfter: rec.coverageAfter,
            terms: Array.isArray(rec.terms) ? rec.terms.slice() : [],
            uncovered: Array.isArray(rec.uncovered) ? rec.uncovered.slice() : [],
            winnerBefore: rec.winnerBefore,
            winnerAfter: rec.winnerAfter,
            error: rec.error,
        };
        if (log) appendRescueRecord(log, entry);
        else pendingRescue.push(entry);
        scheduleSave();
    }

    // [ВОЛНА 20 / ZERO-HIT CASCADE — F5] прецедент recordRescueOutcome: guard
    // на пустой записи, нормализация полей, ленивый лог/пендинг, тот же дебаунс.
    function recordZeroHitOutcome(rec: MissZeroHitRecord): void {
        if (!rec || !rec.query) return;
        const entry: MissZeroHitRecord = {
            query: String(rec.query).slice(0, 120),
            reason: (rec.reason === 'layer0-blindzone' || rec.reason === 'unmeasured')
            ? rec.reason : 'not-in-corpus',
            ts: typeof rec.ts === 'number' ? rec.ts : nowOf(),
        };
        if (log) appendZeroHitRecord(log, entry);
        else pendingZeroHit.push(entry);
        scheduleSave();
    }

    function ensureLoaded(): Promise<void> {
        if (initPromise) return initPromise;
        initPromise = (async () => {
            const fresh = createEmptyMissReportLog();
            // [FIX P1-9 / OVERHAUL] Parse-fail больше НЕ молча сбрасывает историю
            // на пустой лог: сначала пробуем .bak (его пишет атомарный flush),
            // затем диагностируемый сброс. Прежнее поведение — обрыв записи
            // (частичный JSON при краше в середине write) терял ВСЮ
            // гистерезисную историю промахов без следа.
            let loaded = false;
            try {
                if (await storage.exists(logPath)) {
                    const raw = JSON.parse(await storage.read(logPath));
                    if (raw && raw._v === MISSREPORT_LOG_VERSION) { mergeMissReportLogs(fresh, raw); loaded = true; }
                }
            } catch {
                DebugLogger.lib?.warn?.('missreport-log parse failed — пробуем .bak', { logPath });
                try {
                    if (await storage.exists(logPath + '.bak')) {
                        const rawBak = JSON.parse(await storage.read(logPath + '.bak'));
                        if (rawBak && rawBak._v === MISSREPORT_LOG_VERSION) {
                            mergeMissReportLogs(fresh, rawBak);
                            loaded = true;
                        }
                    }
                } catch { /* bak тоже непригоден — честный сброс с диагностикой */ }
            }
            if (!loaded && (pending.length > 0 || pendingRescue.length > 0 || pendingZeroHit.length > 0)) {
                DebugLogger.lib?.warn?.('missreport-log: непригоден/пуст — старт с чистого лога (pending-записи сохранены)', { logPath });
            }
            for (const [entry, ts] of pending) mergeMissQueryEntry(fresh, entry, ts);
            pending = [];
            for (const rec of pendingRescue) appendRescueRecord(fresh, rec);
            pendingRescue = [];
            for (const rec of pendingZeroHit) appendZeroHitRecord(fresh, rec);
            pendingZeroHit = [];
            log = fresh;
        })();
        return initPromise;
    }

    function scheduleSave(): void {
        if (saveTimer !== null) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            flush().catch(() => { /* I3: персист молча откладывается */ });
        }, saveDebounceMs);
    }

    async function flush(): Promise<void> {
        await ensureLoaded();
        try {
            // [FIX P1-9 / OVERHAUL] Атомарная запись (tmp→bak→remove→rename,
            // N16 FIX применяется к ЛОГУ, а не только к словарю): прежний
            // одиночный storage.write мог оборваться посередине — частичный
            // JSON без следующей загрузки терял всю гистерезисную историю
            // промахов (ensureLoaded тогда сбрасывал лог с нуля).
            await atomicWriteJson(storage, logPath, JSON.stringify(log, null, 2));
        } catch { /* I3: деградация персиста */ }
    }

    async function actionableCount(hysteresisMin?: number): Promise<number> {
        await ensureLoaded();
        const hyst = Math.max(2, hysteresisMin || 2);
        let n = 0;
        for (const rec of Object.values(log!.tokens)) {
            if (rec.role === 'red' && Object.keys(rec.queries || {}).length >= hyst) n += 1;
        }
        return n;
    }

    return { record, recordRescueOutcome, recordZeroHitOutcome, ensureLoaded, flush, actionableCount, getLog: () => log };
}

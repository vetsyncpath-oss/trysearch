import { searchAliasCount } from '../TextUtils';
import { resultKey } from './ResultIdentity';
// ============================================================================
//  LibraryScoring.ts — [STAGE 2.4 OVERHAULED]
//
//  Pure scoring + evidence computation helpers extracted from LibraryRetriever
//  + concept-aware scoring from Stage 1.5 plan section 6.
//
//  Все функции — pure (или принимают App как параметр для metadataCache).
//  Не имеют состояния, не мутируют класс.
//
//  ── KEY CHANGES [STAGE 2.4] ───────────────────────────────────────────────
//  1. SOFT PENALTY replaces hard filter everywhere.
//       - Hard filter (×0.0) → computeSoftFilterPenalty (×0.3 if no Class-1)
//       - Coverage strict threshold → computeCoveragePenalty soft (min ×0.3)
//       - Candidates with score > 0 ALWAYS stay in shelf (sorted by score).
//  2. Weighted coverage replaces count-based coverage.
//       - computeWeightedCoverage = Σ(weight_matched) / Σ(weight_all)
//       - Class-1 (nosology/drug/entity, w=3.0) dominates coverage signal.
//  3. subjectSubsubjectBoost ×2.0 — subject in heading + subsubject in
//     chapterMap section marker. Uses getSubsubjectAliases(canonical).
//  4. computeChapterEvidence — OVERHAULED, NEVER returns 0 for match > 0
//     (min 0.1 — sortable, user can browse all possible literature).
//     [Ф1 / гигиена] Функция была фантомом (объявлена в доках, никогда не
//     существовала в этом файле) — её роль живой формулы выполняет
//     applySoftPenalties (см. docstring там).
//  5. Old tokens-based computeChapterEvidence(tokens, heading, ...)
//     RENAMED to computeRawChapterEvidence(...) returning RawChapterEvidence.
//     This preserves existing formula (headingScore×10 + bodyScore + chainScore)
//     × bodyBoost × chainBoost — used as input to the preScore chain in the
//     collector (headingBoost applied ONCE via headingBlock there — [FIX P2-1]).
//
//  ── IMPORTS — assume Stage 1 + Stage 2.3 applied ─────────────────────────
//  ConceptClass, CLASS_WEIGHTS, getSubsubjectAliases — from LibraryAliasDictionary
//  Concept — from ConceptBuilder (Stage 2.3)
// ============================================================================
//
//  Содержит:
//    [PRESERVED] tags / aliases:
//      - readTags / readTagsByPath / readAliases
//    [PRESERVED] book prior:
//      - computeBookPrior
//    [PRESERVED + RENAMED] raw chapter evidence (heading/body/chain formulas):
//      - computeRawChapterEvidence (formerly computeChapterEvidence(tokens,...))
//      - computeMatchedTerms
//    [NEW — STAGE 2.4] concept-aware scoring with SOFT PENALTY:
//      - computeWeightedCoverage
//      - computeSoftFilterPenalty       (replaces passesHardFilter)
//      - computeSubjectSubsubjectBoost  (×1.3 / ×1.0; [FIX P3-2] док-синхрон:
//        тиры ×2.0/×1.5 удалены волной U-2, достижимы только ×1.3/×1.0)
//      - computeCoveragePenalty         (SOFT, min ×0.3)
//      - computeHeadingDiversityBonus   (extracted from LibraryRetriever)
//      - computeMatchKindBoost          (extracted from LibraryRetriever)
//      - applySoftPenalties              (NEW concept-aware soft-penalty chain;
//                                        [Ф1 / гигиена] заменяет фантомный
//                                        computeChapterEvidence — P3)
//    [PRESERVED] small utilities:
//      - markTopMatches / computeArticleChunk / clip / noteName
//      - makeCiteWithAlias / headingForExtraction
// ============================================================================

import { App, TFile } from 'obsidian';
import { STOP_ROOTS, sharedDepth } from './tagTaxonomy';
import { wbCountStem, wbContainsStem, cleanHeadingForScoring, wordsStemEqual, countStemEqualWords, stripPdfWikilinks } from '../TextUtils';
import type { ShelfEntry } from './LibraryRetrieverTypes';
// [STAGE 1] concept classification primitives
import type { ConceptClass } from './LibraryAliasDictionary';
import { CLASS_WEIGHTS, getSubsubjectAliases, SPECIES_PATTERNS } from './LibraryAliasDictionary';
// [STAGE 2.3] ConceptBuilder — Concept type (assumed applied)
import type { Concept } from '../concepts/ConceptBuilder';
// [Э5.1 / C-6] isMainConcept — единый предикат «main» (флаг isMain);
// isMainConceptClass больше не используется здесь (класс — только для веса).
import { isMainConcept } from '../concepts/ConceptBuilder';

// ============================================================================
//  Types
// ============================================================================

/**
 * [STAGE 2.4] ChapterMap section marker (## Diagnosis, ## Treatment, etc.).
 * [Э5.9 / U-2-финал — 2026-09-20] Тиры «subsubject in section» (×2.0/×1.5)
 * УДАЛЕНЫ из computeSubjectSubsubjectBoost: chapterMapSections не заполнялся
 * ни одним call-site (пуст годами — аудит U-2), тирья были латентны. Тип
 * секции СОХРАНЁН — механика ChapterMap жива в UI-подписках chapterMapReady;
 * если заполнение когда-нибудь будет реализовано, буст вернётся отдельным
 * коммитом с золотыми воротами.
 */
export interface ChapterMapSection {
    title: string;
    page?: number;
    level?: number;
}

/**
 * [STAGE 2.4] Pre-scored candidate — populated by LibraryRetriever gather
 * pipeline, then passed to computeChapterEvidence(scored, concepts, forceLibrary)
 * to apply soft penalty + boosts.
 *
 * LibraryRetriever computes:
 *   - Raw scores via computeRawChapterEvidence(tokens, heading, sectionText, chain)
 *   - matchedConcepts / headingMatchedConcepts / bodyMatchedConcepts via
 *     checkConceptsCoverage / wbContainsStem against concept terms
 *   - chapterMapSections via outline parser (## headings on translation page)
 */
export interface ScoredCandidate {
    heading: string;
    headingChain: string[];
    sectionText: string;

    // Raw formula outputs (from computeRawChapterEvidence)
    headingScore: number;
    bodyScore: number;
    chainScore: number;
    headingBoost: number;
    bodyBoost: number;
    chainBoost: number;

    // Matched concepts (subset of `concepts` query)
    matchedConcepts: Concept[];
    headingMatchedConcepts: Concept[];
    bodyMatchedConcepts: Concept[];

    // [Э5.9 / U-2-финал] chapterMapSections удалено: не заполнялось ни одним
    // call-site (латентные тиры ×2.0/×1.5 удалены вместе с чтением).

    // Match kind — 'heading' | 'callout' | 'frontmatter' | 'body'
    // (used by computeMatchKindBoost)
    matchKind?: string;

    // Number of unique heading tokens matched (used by headingDiversityBonus)
    headingDiversityCount?: number;
}

/**
 * [STAGE 2.4] Structured output of computeRawChapterEvidence — preserves
 * the original formula from the audit version of LibraryScoring.ts so the
 * body-shelf cursor scoring and LibraryRetriever migration can use the
 * same headingScore × 10 + bodyScore + chainScore × boosts.
 */
export interface RawChapterEvidence {
    headingScore: number;
    bodyScore: number;
    chainScore: number;
    headingBoost: number;
    bodyBoost: number;
    chainBoost: number;
    tokensInHeading: number;
    tokensInBody: number;
    tokensInChain: number;
    /** Raw evidence = (headingScore×10 + bodyScore + chainScore) × boosts */
    evidence: number;
    /**
     * [HOTFIX-12 / TOKEN-STEM-ORDER] Буст порядка слов запроса в заголовке:
     * ×1.0 — нет совпавших пар / порядок не сохранён;
     * ×1.3 — ≥2 юнитов в ТОМ ЖЕ порядке, что в запросе;
     * ×1.5 — плюс СОСЕДНИЕ слова (точная фраза, «бактериального цистита» →
     * «острой бактериальный цистит»). Уже включён в evidence (отдельный
     * множитель, НЕ съедается капом headingBoost=6). ×1.0 при флаге OFF.
     */
    orderBonus?: number;
    /** [HOTFIX-12] Сколько юнитов запроса нашлись в заголовке (диагностика). */
    orderMatchedUnits?: number;
    /** [HOTFIX-12] Число СОСЕДНИХ пар «запрос→заголовок» (диагностика). */
    orderAdjacentPairs?: number;
    /**
     * [Ф6 / perConceptEvidence — лог-режим] Diagnostics dual-run: per-concept
     * значения до density-множителя (для трейса расхождений на воротах G6-б:
     * «каждая смена порядка в golden-топ-5 объяснима концепт-семантикой»).
     * undefined при perConcept=false.
     */
    perConceptDiagnostics?: {
        headingScore: number;
        bodyScore: number;
    };
}

// ── [HOTFIX-12 / TOKEN-STEM-ORDER — 2026-09-11] Буст порядка слов ───────────

/**
 * Юнит запроса для порядкового мэтчинга: слово запроса в исходном порядке
 * + термины, которыми оно может быть представлено в заголовке.
 *
 * Для СЛОВАРНОГО слова (цистита) terms = алиасы покрывающего концепта
 * (цистит, cystitis, …) — заголовок может содержать ЛЮБОЙ из них.
 * Для ТОКЕНА (бактериального — вне словаря) terms = [само слово]; матчинг
 * идёт по лёгкому стему (stemRuLight) — «бактериальный» в заголовке
 * находится несмотря на падеж запроса (запрос пользователя).
 */
export interface QueryOrderUnit {
    /** Слово запроса как есть (для логов/диагностики). */
    word: string;
    /** Термины представления (word + алиасы покрывающего концепта). */
    terms: string[];
}

/** Результат computeQueryOrderBonus. */
export interface QueryOrderBonusResult {
    /** Итоговый множитель: 1.0 / 1.3 (порядок сохранён) / 1.5 (точная фраза). */
    bonus: number;
    /** Юниты, найденные в заголовке (0..units.length). */
    matchedUnits: number;
    /** true — позиции найденных юнитов строго возрастают (порядок запроса). */
    orderPreserved: boolean;
    /** Соседние пары «запрос→заголовок» (позиции отличаются на 1). */
    adjacentPairs: number;
}

/** Порядок сохранён → ×1.3. */
export const ORDER_BONUS_PRESERVED = 1.3;
/** Точная фраза (соседние слова) → ×1.5 (потолок буста). */
export const ORDER_BONUS_ADJACENT = 1.5;

/**
 * [HOTFIX-12] Чистая функция буста порядка слов запроса в заголовке.
 *
 * Алгоритм (запрос пользователя: «бактериального цистита» — токен + словарное
 * слово; глава «острой бактериальный цистит» → heading boost):
 *   1) заголовок чистится (cleanHeadingForScoring + вырез PDF-wikilink'ов —
 *      имя файла — атрибут книги, не слова заголовка) и разбивается на слова;
 *   2) для каждого юнита запроса ищется ПЕРВАЯ позиция слова заголовка,
 *      равного по лёгкому стему любому термину юнита (wordsStemEqual);
 *   3) ≥2 найденных и позиции строго возрастают (тот же порядок, что в
 *      запросе) → ×1.3; есть соседняя пара (позиции differ на 1) → ×1.5;
 *   4) иначе ×1.0 (обратный порядок НЕ штрафуется — только без буста).
 *
 * Примеры:
 *   [бактериального, цистита] vs «острой бактериальный цистит» → 1.5
 *     (бактериальн@1, цистит@2 — порядок сохранён, слова соседние);
 *   [бактериального, цистита] vs «цистит при бактериальной инфекции» → 1.0
 *     (порядок обращён);
 *   [лимфома, маргинальной, зоны] vs «5.2.7 Lymphoma (Marginal Zone)…» → 1.5
 *     (через алиасы концепта: лимфома→Lymphoma@1, зоны→Zone@3, соседние 2 пары).
 */
export function computeQueryOrderBonus(
    units: QueryOrderUnit[],
    heading: string,
): QueryOrderBonusResult {
    const none: QueryOrderBonusResult = { bonus: 1, matchedUnits: 0, orderPreserved: false, adjacentPairs: 0 };
    if (!units || units.length < 2 || !heading) return none;

    // (1) Слова заголовка: чистка + wikilink-вырез + токенизация.
    const cleaned = stripPdfWikilinksForOrder(cleanHeadingForScoring(heading));
    const headingWords = String(cleaned)
        .split(/[\s\u00A0]+/)
        .map(w => w.replace(/[^\p{L}\p{N}_-]/gu, ''))
        .filter(w => w.length >= 3 && !/^\d+$/.test(w));
    if (headingWords.length === 0) return none;

    // (2) Первая СВОБОДНАЯ позиция каждого юнита (по любому термину,
    //     стем-равенство). Позиции «занимаются»: юнит не может встать на
    //     слово, уже занятое предыдущим юнитом — иначе многословный термин
    //     («маргинальная зона») перекрывал бы слово соседнего юнита
    //     («маргинальной») и ломал строго-возрастающий порядок.
    const positions: number[] = [];
    const claimed = new Array<boolean>(headingWords.length).fill(false);
    for (const unit of units) {
        let pos = -1;
        let claimedLen = 1;
        const terms = (unit.terms ?? []).map(t => String(t).toLowerCase()).filter(t => t.length >= 3);
        if (terms.length === 0) terms.push(String(unit.word ?? '').toLowerCase());
        for (let i = 0; i < headingWords.length && pos === -1; i++) {
            if (claimed[i]) continue;
            for (const t of terms) {
                // многословный термин: все слова подряд (стем-равенство)
                const tw = t.split(/\s+/).filter(Boolean);
                if (tw.length === 0) continue;
                let ok = true;
                for (let k = 0; k < tw.length; k++) {
                    if (i + k >= headingWords.length
                        || (k > 0 && claimed[i + k])
                        || !wordsStemEqual(tw[k], headingWords[i + k])) {
                        ok = false; break;
                    }
                }
                if (ok) { pos = i; claimedLen = tw.length; break; }
            }
        }
        if (pos >= 0) {
            for (let k = 0; k < claimedLen; k++) claimed[pos + k] = true;
        }
        positions.push(pos);
    }

    const matchedIdx = positions.map((p, i) => p >= 0 ? i : -1).filter(i => i >= 0);
    if (matchedIdx.length < 2) return { ...none, matchedUnits: matchedIdx.length };

    // (3) Порядок сохранён = позиции строго возрастают в порядке запроса.
    let preserved = true;
    for (let j = 1; j < matchedIdx.length; j++) {
        if (positions[matchedIdx[j]] <= positions[matchedIdx[j - 1]]) { preserved = false; break; }
    }
    if (!preserved) return { bonus: 1, matchedUnits: matchedIdx.length, orderPreserved: false, adjacentPairs: 0 };

    // (4) Соседние пары — точная фраза в заголовке.
    let adjacent = 0;
    for (let j = 1; j < matchedIdx.length; j++) {
        if (positions[matchedIdx[j]] - positions[matchedIdx[j - 1]] === 1) adjacent++;
    }

    const bonus = adjacent > 0 ? ORDER_BONUS_ADJACENT : ORDER_BONUS_PRESERVED;
    return { bonus, matchedUnits: matchedIdx.length, orderPreserved: true, adjacentPairs: adjacent };
}

/** [HOTFIX-12] Вырез PDF-wikilink'ов для порядкового мэтчинга (локальная копия
 *  логики stripPdfWikilinks — без импорта цикла; [[pdf-…]] — атрибут книги). */
function stripPdfWikilinksForOrder(text: string): string {
    return String(text ?? '').replace(/\[\[[^\]]*\]\]/g, ' ');
}

// ── tags / aliases [PRESERVED] ──────────────────────────────────────────────

/**
 * Прочитать теги из frontmatter и inline-тегов заметки.
 * Возвращает lowercase-теги без '#'-префикса, deduplicated.
 *
 * [PHASE 1 / prompt-system] Теги используются для tag-routed prompts
 * (selectPromptModules в ContextAssembler).
 */
export function readTags(app: App, file: TFile): string[] {
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) return [];
    const tags: string[] = [];
    if (cache.frontmatter?.tags) {
        const raw = cache.frontmatter.tags;
        if (Array.isArray(raw)) tags.push(...raw.map(String));
        else if (typeof raw === 'string') tags.push(raw);
    }
    for (const t of (cache.tags || [])) tags.push(t.tag.replace(/^#/, ''));
    return [...new Set(tags.map(t => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean))];
}

/**
 * То же что readTags, но принимает path вместо TFile.
 * Возвращает [] если файл не найден.
 */
export function readTagsByPath(app: App, path: string): string[] {
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return [];
    return readTags(app, file);
}

/**
 * Прочитать aliases из frontmatter (aliases | alias). Lowercase, length >= 3.
 */
export function readAliases(app: App, note: TFile): string[] {
    const cache = app.metadataCache.getFileCache(note);
    const fm = cache?.frontmatter;
    if (!fm) return [];
    const aliases = fm.aliases ?? fm.alias;
    if (!aliases) return [];
    const arr = Array.isArray(aliases) ? aliases.map(String) : [String(aliases)];
    return arr.map(a => a.toLowerCase()).filter(a => a.length >= 3);
}

// ── book prior [PRESERVED] ──────────────────────────────────────────────────

/**
 * [PRESERVED] Book prior — tag-overlap между заметкой и книгой.
 * Возвращает максимум sharedDepth / ntSeg.length по всем парам (bookTag, noteTag).
 * STOP_ROOTS теги исключаются (они слишком общие).
 *
 * 0 = нет overlap, 1 = noteTag полностью содержится в bookTag (по сегментам).
 */
export function computeBookPrior(bookTags: string[], noteTags: string[]): number {
    if (!bookTags.length || !noteTags.length) return 0;
    let max = 0;
    for (const bt of bookTags) {
        const btRoot = bt.split('/')[0];
        if (STOP_ROOTS.has(btRoot)) continue;
        const btSeg = bt.split('/');
        for (const nt of noteTags) {
            const ntSeg = nt.split('/');
            const d = sharedDepth(btSeg, ntSeg);
            if (d > 0) {
                const prior = d / ntSeg.length;
                if (prior > max) max = prior;
            }
        }
    }
    return max;
}

// ── raw chapter evidence [PRESERVED + RENAMED] ─────────────────────────────

/**
 * [STAGE 2.4 / RENAMED from computeChapterEvidence(tokens,...)]
 *
 * Raw chapter evidence — heading-weight × body × chain boost.
 * NO concept logic, NO soft penalty, NO coverage.
 *
 * Returns structured RawChapterEvidence so callers can inspect components
 * and feed them into ScoredCandidate for the new computeChapterEvidence.
 *
 * Formula (PRESERVED from audit):
 *   headingScore = Σ wbCountStem(heading, token) — per token
 *   bodyScore    = Σ wbCountStem(body,    token) — per token (capped 10/token)
 *   chainScore   = Σ 5 × (token matched in headingChain)
 *   headingCoverage = tokensInHeading / tokens.length
 *   bodyCoverage    = tokensInBody    / tokens.length
 *   chainCoverage   = tokensInChain   / tokens.length
 *   headingBoost = pow(5, headingCoverage)   // 1..3125
 *   bodyBoost    = 1 + bodyCoverage           // 1..2
 *   chainBoost   = 1 + chainCoverage × 0.5    // 1..1.5
 *   evidence     = (headingScore×10 + bodyScore + chainScore) × boosts
 *
 * [HEADING-CHAIN A] Parent context boost — tokens found in parent headings
 * contribute chainScore (×5 per matched token, moderate — less than direct
 * heading match, more than body match). Solves "гистопатология глаукомы" vs
 * "печень / гистопатология" — the second has parent "Печень" matching token
 * "печень" → chainBoost > 1.
 *
 * Migration note: LibraryRetriever.ts currently calls
 *   `this.computeChapterEvidence(tokens, heading, sectionText, chain)`
 * — Stage 2.5 migration will replace with
 *   `const raw = computeRawChapterEvidence(tokens, heading, sectionText, chain);`
 * then populate ScoredCandidate and call the new computeChapterEvidence.
 */
export function computeRawChapterEvidence(
    tokens: string[],
    heading: string,
    sectionText: string,
    headingChain: string[] = [],
    concepts?: Concept[],
    opts?: {
        /**
         * [Ф6 / perConceptEvidence — Док. 5, III.7.1 + I.3.1] Evidence
         * per-CONCEPT: внутри концепта max по алиасам (синонимы не задваиваются).
         * Кейс «mammary gland carcinoma»: глава «Опухоли молочной железы»
         * покрывает 3/3 концептов; конкурент с «карцинома + carcinoma + железы +
         * gland» — 2 концепта (инфляция синонимов устранена).
         */
        perConcept?: boolean;
        /** [Ф6 / D8] density-множитель (слабый сигнал, default 0.2, cap). */
        densityWeight?: number;
        /** [HOTFIX-12 / TOKEN-STEM-ORDER] Упорядоченные юниты запроса для
         * буста порядка слов (см. QueryOrderUnit / computeQueryOrderBonus).
         * Порядок «токен + словарное слово» из запроса, совпадающий с их
         * порядком в заголовке, даёт orderBonus ×1.3/×1.5. */
        queryUnits?: QueryOrderUnit[];
        /** [HOTFIX-12] Гейт searchEngine.tokenOrderBoost: OFF → и токены-вклад,
         * и буст порядка отключены (дословно прежнее поведение). */
        tokenOrderBoost?: boolean;
        /** [HOTFIX-12] Непокрытые словарём токены запроса (uncovered) — в
         * per-CONCEPT режиме они НЕ представлены концептами и раньше не давали
         * ВООБЩЕ никакого вклада в evidence; теперь считаются по стему
         * (headingScore/bodyScore/coverage). */
        uncoveredTokens?: string[];
    },
): RawChapterEvidence {
    const empty: RawChapterEvidence = {
        headingScore: 0, bodyScore: 0, chainScore: 0,
        headingBoost: 1, bodyBoost: 1, chainBoost: 1,
        tokensInHeading: 0, tokensInBody: 0, tokensInChain: 0,
        evidence: 0,
    };
    if (!tokens || tokens.length === 0) return empty;
    const headingLow = heading.toLowerCase();
    const bodyLow = sectionText.toLowerCase();

    let headingScore = 0;
    let bodyScore = 0;
    let chainScore = 0;
    let tokensInHeading = 0;
    let tokensInBody = 0;
    let tokensInChain = 0;

    // [Ф6 / perConceptEvidence] Двухступенчато (III.0.5 — лог-режим перед
    // поведением): считаем ОБА варианта, расхождение логируется, применяем —
    // по флагу. Флаг OFF → токен-формула дословно (обратимость G6).
    let perConceptHeadingScore = 0;
    let perConceptBodyScore = 0;
    if (concepts && concepts.length > 0) {
        for (const c of concepts) {
            let maxH = 0, maxB = 0;
            for (const t of c.terms) {
                const tl = t.toLowerCase();
                if (tl.length < 3) continue;
                maxH = Math.max(maxH, searchAliasCount(headingLow, tl, c.abbreviations));
                maxB = Math.max(maxB, searchAliasCount(bodyLow, tl, c.abbreviations, 10));
            }
            perConceptHeadingScore += maxH;
            perConceptBodyScore += maxB;
        }
    }

    if (opts?.perConcept === true && concepts && concepts.length > 0) {
        // per-CONCEPT: Σ по концептам, внутри — max по алиасам (синонимы не
        // задваиваются). density (D8): плотность повтора как СЛАБЫЙ сигнал —
        // ×(1 + densityWeight × min(perConceptScore, 2)/2).
        const dw = opts?.densityWeight ?? 0.2;
        headingScore = perConceptHeadingScore * (1 + dw * Math.min(perConceptHeadingScore, 2) / 2);
        bodyScore = perConceptBodyScore * (1 + dw * Math.min(perConceptBodyScore, 2) / 2);
        tokensInHeading = concepts.filter(c =>
            c.terms.some(t => t.length >= 3 && searchAliasCount(headingLow, t, c.abbreviations, 1) > 0)).length;
        tokensInBody = concepts.filter(c =>
            c.terms.some(t => t.length >= 3 && searchAliasCount(bodyLow, t, c.abbreviations, 1) > 0)).length;
        // [HOTFIX-12 / TOKEN-STEM-ORDER — запрос пользователя 2026-09-11]
        // Непокрытые словарём токены запроса участвуют в evidence СО
        // стеммингом: «бактериального» (токен) находит «бактериальный» в
        // заголовке/тексте и даёт вклад в headingScore/bodyScore/coverage —
        // раньше в per-CONCEPT режиме токены вообще не считались (только
        // концепты), а стемминг для них нигде не применялся. Вклад аддитивный
        // (без density-множителя — плотность повторов токена — слабый сигнал).
        // Флаг OFF → дословно прежнее поведение (обратимость).
        if (opts?.tokenOrderBoost === true && opts.uncoveredTokens && opts.uncoveredTokens.length > 0) {
            for (const t of opts.uncoveredTokens) {
                const tl = String(t).toLowerCase();
                if (tl.length < 3) continue;
                // max(wbCountStem, countStemEqualWords): wbCountStem силён в EN
                // plural, но его adjective-защита (TAIL-TU-1) режает ПАДЕЖИ
                // прилагательных («бактериального» ≡ «бактериальный»);
                // стем-равенство покрывает RU падежи. Объединение — max.
                const thCount = Math.max(wbCountStem(headingLow, tl), countStemEqualWords(headingLow, tl));
                const tbCount = Math.max(wbCountStem(bodyLow, tl, 10), countStemEqualWords(bodyLow, tl, 10));
                headingScore += thCount;
                bodyScore += tbCount;
                if (thCount > 0) tokensInHeading++;
                if (tbCount > 0) tokensInBody++;
            }
        }
        // Лог-режим (dual-run): per-concept значения до density — в diagnostics
        // (вызывающий логирует/трейсит расхождения; ворота G6-б).
    } else {
        for (const t of tokens) {
            const tl = t.toLowerCase();
            if (tl.length < 3) continue;
            // [STEM] wbCountStem handles Russian declensions
            const hCount = wbCountStem(headingLow, tl);
            const bCount = wbCountStem(bodyLow, tl, 10);
            headingScore += hCount;
            bodyScore += bCount;
            if (hCount > 0) tokensInHeading++;
            if (bCount > 0) tokensInBody++;
        }
        // perConcept запрошен, но concepts пуст → токен-уровень (см.
        // perConceptDiagnostics: undefined — вызывающий видит деградацию).
    }

    // [H-11 FIX] Coverage denominator: use valid tokens (length >= 3) only.
    // Раньше: tokens.length включает short tokens (< 3 chars), которые skip'нуты
    // в numerator → coverage искусственно занижается → boost уменьшается.
    const validTokensCount = tokens.filter(t => t.length >= 3).length;
    // [HIGH-1 FIX / ВОЛНА 1] Знаменатель в единицах числителя. perConcept-режим:
    // числитель — концепты (:490-493) + непокрытые токены как их заменители
    // (HOTFIX-12, :514-515), а знаменатель был validTokensCount = scoreTokens
    // (запрос ∪ ВСЕ алиасы всех концептов) — дробь «концепты/алиасы» у
    // двуязычных концептов (5–8 алиасов) систематически занижала bodyBoost.
    // Теперь: концепты + uncovered (длиной ≥3), как в числителе; ветка OFF —
    // без изменений (числитель токенный, знаменатель токенный).
    const perConceptDenominator = (opts?.perConcept === true && concepts && concepts.length > 0)
        ? concepts.length + (opts.uncoveredTokens?.filter(t => String(t).length >= 3).length ?? 0)
        : validTokensCount;
    const headingCoverage = perConceptDenominator > 0 ? tokensInHeading / perConceptDenominator : 0;
    const bodyCoverage = perConceptDenominator > 0 ? tokensInBody / perConceptDenominator : 0;

    // [FIX-2.1] Concept-level headingBoost + density normalization.
    // Previously: pow(5, headingCoverage) — alias-level inflation.
    //   Bilingual heading (3 aliases) → 5× boost, monolingual (1 alias) → 1.71×.
    // Now: pow(3, conceptCoverage) × (1 + headingDensity).
    //   - conceptCoverage: 1 concept = 1 match regardless of alias count.
    //   - headingDensity: matched concepts / heading word count (length normalization).
    // Range: 1.0 (0 concepts) to 6.0 (all concepts, 100% density).
    // Backward compat: if no concepts provided → old token-level formula.
    let headingBoost: number;
    if (concepts && concepts.length > 0) {
        // [KM-13 / P0-d / TX1] Канонический текст заголовка для headingBoost —
        // stripPdfWikilinks(cleanHeadingForScoring(heading)), РОВНО тот же, что
        // у diversity/concentration-множителей (CandidateCollector
        // headingOnlyCoverage): имя файла — атрибут КНИГИ, не слова заголовка;
        // «Cat»/«Diagnosis» в [[Dog and Cat.pdf#page=13|p.13]] иначе дают
        // фантомные бусты ×1,7–×3,4 у глав с видовым словом в имени файла
        // (TX1: headingBoost 3,43 против 1,00 при coverage-канале 0).
        // Recall-каналы (headingScore/coverage/matchedConcepts) видят полный
        // заголовок — не тронуты (см. комментарий CandidateCollector:735-737).
        const headingBoostLow = stripPdfWikilinks(cleanHeadingForScoring(heading)).toLowerCase();
        const conceptsInHeading = concepts.filter(c =>
            c.terms.some(t => {
                const tl = t.toLowerCase();
                return tl.length >= 3 && wbContainsStem(headingBoostLow, tl);
            })
        ).length;
        const conceptCoverage = conceptsInHeading / concepts.length;
        // [KM-13] Плотность — по тому же каноническому тексту (без слов
        // викилинка в знаменателе): один источник для всех трёх множителей
        // заголовочного блока (headingBoost × diversity × concentration).
        const headingWords = headingBoostLow
            .split(/\s+/)
            .filter(w => w.length >= 3 && !/^\d+$/.test(w) && !w.startsWith('pdf-'));
        const headingWordCount = Math.max(headingWords.length, 1);
        // [FIX-P2-6] Cap headingDensity at 1.0 — prevents extreme boost when multiple
        // concepts match the same heading word (e.g., "Лимфома-саркома" 1 word, 2 concepts).
        const headingDensity = Math.min(1, conceptsInHeading / headingWordCount);
        // [FIX-P2-6] Cap headingBoost at 6.0 (was unbounded — could reach 36 for 3 concepts on 1 word).
        headingBoost = conceptCoverage > 0
            ? Math.min(6.0, Math.pow(3, conceptCoverage) * (1 + headingDensity))
            : 1;
    } else {
        headingBoost = headingCoverage > 0 ? Math.pow(5, headingCoverage) : 1;
    }
    const bodyBoost = bodyCoverage > 0 ? 1 + bodyCoverage : 1;

    // [HEADING-CHAIN A] Parent context boost
    // [HIGH-2 FIX / ВОЛНА 1] Цепочка родителей — per-CONCEPT (max по алиасам
    // внутри концепта, эталон — perConceptHeadingScore :470-480), + uncovered-
    // токены поштучно (HOTFIX-12-семантика). Раньше цикл шёл по `tokens` (все
    // алиасы): концепт с 6 синонимами в цепочке давал +30/6 инкрементов —
    // «родительский контекст» бустится многословностью словаря, а не
    // релевантностью → chainBoost = 1 + coverage·0.5 инфлировался синонимами.
    if (headingChain.length > 0) {
        const chainText = headingChain.join(' ').toLowerCase();
        if (concepts && concepts.length > 0) {
            for (const c of concepts) {
                let found = false;
                for (const t of c.terms) {
                    const tl = t.toLowerCase();
                    if (tl.length < 3) continue;
                    if (wbContainsStem(chainText, tl)) { found = true; break; }
                }
                if (found) { chainScore += 5; tokensInChain++; }
            }
            if (opts?.tokenOrderBoost === true && opts.uncoveredTokens) {
                for (const t of opts.uncoveredTokens) {
                    const tl = String(t).toLowerCase();
                    if (tl.length >= 3 && wbContainsStem(chainText, tl)) {
                        chainScore += 5; tokensInChain++;
                    }
                }
            }
        } else {
            for (const t of tokens) {
                const tl = t.toLowerCase();
                if (tl.length < 3) continue;
                if (wbContainsStem(chainText, tl)) {
                    chainScore += 5;
                    tokensInChain++;
                }
            }
        }
    }
    // [HIGH-2 FIX, следствие] chainCoverage — на согласованном знаменателе
    // HIGH-1 (в perConcept-режиме это концепты+uncovered, не алиасы).
    const chainCoverage = perConceptDenominator > 0 ? tokensInChain / perConceptDenominator : 0;
    const chainBoost = chainCoverage > 0 ? 1 + chainCoverage * 0.5 : 1;

    // [HOTFIX-12 / TOKEN-STEM-ORDER — запрос пользователя 2026-09-11] Буст
    // порядка слов запроса в заголовке. Кейс: «бактериального цистита»
    // (токен «бактериального» + словарное «цистита») против главы «острый
    // бактериальный цистит» — слова стоят в ТОМ ЖЕ порядке, что в запросе
    // → ×1.3, а если ещё и СОСЕДНИЕ (точная фраза) → ×1.5. Обратный порядок
    // («цистит при бактериальной инфекции») — без буста (не штраф). СТЕММИНГ
    // токена обязательный: «бактериального» ≡ «бактериальный» (stemRuLight).
    // Отдельный множитель evidence (НЕ внутри headingBoost) — кап 6.0
    // FIX-P2-6 не съедает порядок-сигнал. Флаг OFF → ×1.0 дословно.
    let orderBonus = 1;
    let orderMatchedUnits = 0;
    let orderAdjacentPairs = 0;
    if (opts?.tokenOrderBoost === true && opts.queryUnits && opts.queryUnits.length >= 2) {
        const orderRes = computeQueryOrderBonus(opts.queryUnits, heading);
        orderBonus = orderRes.bonus;
        orderMatchedUnits = orderRes.matchedUnits;
        orderAdjacentPairs = orderRes.adjacentPairs;
    }

    // [BUG-4 FIX] Removed Math.round — it collapsed weak scores to 0 or 1,
    // losing sortability for candidates with evidence < 1.5. Now returns
    // float evidence, preserving granularity for downstream scoring.
    // Example: bodyScore=0.5, bodyBoost=1.5 → evidence=0.75 (was Math.round→1).
    // Another candidate with bodyScore=1.0, bodyBoost=1.0 → evidence=1.0 (was
    // Math.round→1). Both had score=1, now 0.75 vs 1.0 — sortable.
    //
    // [FIX P2-1 / OVERHAUL] headingBoost УДАЛЁН из evidence. Раньше он
    // применялся здесь И второй раз в preScore коллектора через
    // headingBlock = f(headingBoost, diversity, concentration) — эффективный
    // заголовочный множитель был headingBoost² (до ×36 до капа ×50), тогда
    // как bodyBoost/chainBoost применялись один раз. Единственная точка
    // применения заголовочного множителя теперь — combineHeadingBlock
    // (капнутая, с diversity/concentration) в LibraryCandidateCollector;
    // headingScore×10 в аддитивной части сохранён. Потребители evidence:
    // только коллектор (chapterEvidence) — другого двойного учёта нет.
    const evidence =
        (headingScore * 10 + bodyScore + chainScore) * bodyBoost * chainBoost
        * orderBonus;

    return {
        headingScore, bodyScore, chainScore,
        headingBoost, bodyBoost, chainBoost,
        tokensInHeading, tokensInBody, tokensInChain,
        evidence,
        // [HOTFIX-12] порядок-буст (×1.0 при флаге OFF / нет юнитов)
        orderBonus,
        orderMatchedUnits,
        orderAdjacentPairs,
        // [Ф6 / лог-режим] per-concept значения (undefined при perConcept=false).
        perConceptDiagnostics: (opts?.perConcept === true && concepts && concepts.length > 0)
            ? { headingScore: perConceptHeadingScore, bodyScore: perConceptBodyScore }
            : undefined,
    };
}

/**
 * [PRESERVED] Вычислить, какие термины из запроса совпали в heading.
 * Использует stem matching для русских склонений.
 * Возвращает массив совпавших терминов (оригинальная форма из tokens).
 *
 * [HEADING-CHAIN A] Если headingChain передан — также проверяет токены в
 * родительских headings. Это позволяет подсветить "Гистопатологию" под
 * "Печень" для запроса "печень гистопатология" — оба термина подсветятся
 * (один в direct heading, другой в parent).
 */
export function computeMatchedTerms(
    tokens: string[],
    heading: string,
    headingChain: string[] = [],
): string[] {
    if (!tokens || tokens.length === 0 || !heading) return [];
    const headingLow = heading.toLowerCase();
    const matched: string[] = [];
    const allHeadings = headingChain.length > 0
        ? `${headingLow} ${headingChain.join(' ').toLowerCase()}`
        : headingLow;
    for (const t of tokens) {
        const tl = t.toLowerCase();
        if (tl.length < 3) continue;
        if (wbContainsStem(allHeadings, tl)) {
            matched.push(t);
        }
    }
    return matched;
}

// ============================================================================
//  [STAGE 2.4 — NEW] Concept-aware scoring with SOFT PENALTY
// ============================================================================

/**
 * [STAGE 2.4 / NEW] Class weight lookup — exposes CLASS_WEIGHTS from
 * LibraryAliasDictionary for scoring tests and debug UI.
 *
 * Class weights:
 *   nosology: 3.0, drug: 3.0, entity: 3.0    (Class-1, heavy)
 *   anatomy: 2.0, procedure: 2.0              (Class-2)
 *   subsubject: 1.5                           (Class-2)
 *   species: 1.0, generic: 0.5                (Class-3, light)
 */
export function getClassWeight(cls: ConceptClass): number {
    return CLASS_WEIGHTS[cls] ?? 0.5;
}

/**
 * Heavy class = Class-1 (nosology/drug/entity) — high-signal concepts.
 * Used by computeSoftFilterPenalty to apply ×0.3 SOFT penalty when
 * query contains Class-1 but candidate misses it.
 */
// [SPRINT-3] isHeavyClass removed — was a duplicate of isMainConceptClass
// from ConceptBuilder. All call sites now use isMainConceptClass directly
// (imported above).

/**
 * [STAGE 2.4 / NEW] Weighted coverage — Σ(weight_matched) / Σ(weight_all).
 *
 * Replaces count-based coverage (matchedConcepts / totalConcepts).
 * Class-1 concepts (nosology/drug/entity, weight=3.0) dominate the signal:
 * missing them costs more than missing a generic term (weight=0.5).
 *
 * Example: query "Диминазин дозировка кошки"
 *   concepts: drug(3.0) + subsubject(1.5) + species(1.0) = total 5.5
 *
 *   candidate A matches all 3:           5.5/5.5 = 100%
 *   candidate B matches subsubject+species: 2.5/5.5 = 45%
 *   candidate C matches species only:    1.0/5.5 = 18%
 *
 * Used by:
 *   - computeCoveragePenalty (soft threshold)
 *   - computeChapterEvidence (combined with soft filter)
 */
export function computeWeightedCoverage(
    matchedConcepts: Concept[],
    allConcepts: Concept[],
): number {
    if (!allConcepts || allConcepts.length === 0) return 0;
    const safeWeight = (c: Concept): number => (typeof c.weight === 'number' && c.weight > 0)
        ? c.weight
        : getClassWeight(c.class);
    const matchedWeight = (matchedConcepts || []).reduce((sum, c) => sum + safeWeight(c), 0);
    const totalWeight = allConcepts.reduce((sum, c) => sum + safeWeight(c), 0);
    return totalWeight > 0 ? matchedWeight / totalWeight : 0;
}

/**
 * [STAGE 2.4 / NEW — SOFT PENALTY] Soft filter penalty multiplier.
 *
 * REPLACES the old `passesHardFilter` (boolean) from Stage 1.5 plan.
 * Returns a MULTIPLIER (1.0 or 0.3) — NEVER 0.0.
 *
 * RATIONALE: instead of hard-discarding candidates that miss Class-1
 * (nosology/drug/entity) matches, apply ×0.3 soft penalty. The candidate
 * STAYS in the shelf (sorted by score) so the user can browse all
 * possible literature.
 *
 * [N8 FIX / ВОЛНА 7, часть 1] ЧЕСТНЫЙ докблок (был док-дрейф): ветка 0.7
 * («main не сматчен, но сматчен anatomy/species») НЕДОСТИЖИМА в основном
 * конвейере: ровно этот класс кандидатов перехватывается РАНЬШЕ в
 * collectCoverageFilter — дроп №2 species-only (~Collector:1334) и дроп №3
 * additional-only (~:1352) с rescue-штрафом ×0.3 или return null; авторы
 * сами признают это комментарием Collector:~1398 («Ветки "penalty-0.7 +
 * bodyChecked → drop/×0.3" здесь НЕТ»). 0.7 сохранена как ЗАЩИТНАЯ для
 * будущих call-sites вне Collector-цепочки дропов; единственный текущий
 * call-site — Collector:1326; примеры ниже — ИЛЛЮСТРАТИВНЫЕ (не фактические
 * исходы конвейера). Порядок перехвата: bodyCheckPass-апгрейд 0.7→1.0
 * при main в теле [BODY-CHECK] жив только для кандидатов, доживших до
 * сюда (в основном конвейере — не доживает ни один).
 *
 * Behavior:
 *   - Query has NO heavy class → 1.0 (ordinary mode, no penalty)
 *   - Query HAS heavy class AND candidate matched it → 1.0 (no penalty)
 *   - Query HAS heavy class AND candidate did NOT match, but matched discriminative
 *     (anatomy/species/entity) → 0.7 (ЗАЩИТНАЯ; в основном конвейере — см. выше)
 *   - Query HAS heavy class AND candidate did NOT match anything → 0.3 (SOFT)
 *
 * @param allConcepts     All concepts in the query
 * @param matchedConcepts Concepts the candidate matched (subset of allConcepts)
 * @returns Multiplier in [0.3, 1.0]
 */
export function computeSoftFilterPenalty(
    allConcepts: Concept[],
    matchedConcepts: Concept[],
): number {
    // [Э5.1 / C-6 / решение владельца 2026-09-20] Истина «main» — ФЛАГ isMain
    // (единый предикат isMainConcept), не класс. Для продакшн-концептов
    // (ConceptBuilder всегда ставит isMain = isMainConceptClass(class))
    // результат идентичен; дрейф класс-vs-флаг закрыт для внешних создателей.
    const hasHeavyClassInQuery = (allConcepts || []).some(isMainConcept);
    if (!hasHeavyClassInQuery) return 1.0;  // no heavy in query → ordinary mode

    const hasHeavyClassInMatch = (matchedConcepts || []).some(isMainConcept);
    if (hasHeavyClassInMatch) return 1.0;  // heavy matched → no penalty

    // [BODY-CHECK] Adaptive penalty: if discriminative class matched
    // (anatomy/species) but no main → 0.7 (benefit of the doubt).
    // bodyCheckPass may upgrade to 1.0 if main concept found in body text.
    // [Ф1 / гигиена — Док. 5, III.2.5] 'entity' УДАЛЁН из discriminative-сета:
    // entity — heavy class (isMainConceptClass), значит любой entity-матч уже
    // вернул 1.0 выше; ветка была недостижима (P-аудит, дрейф isMain vs класса).
    const hasDiscriminativeMatch = (matchedConcepts || []).some(c =>
        c.class === 'anatomy' || c.class === 'species');
    if (hasDiscriminativeMatch) return 0.7;  // [BODY-CHECK] was 0.3

    // SOFT PENALTY: ×0.3 if no Class-1 match AND no discriminative match (NOT ×0.0)
    return 0.3;
}

/**
 * [BODY-CHECK] Body match bonus multiplier based on count of pages where
 * main concept was found in body text (within chapter range).
 *
 * Used by bodyCheckPass to boost candidates with strong body presence
 * of main concept, even when heading doesn't contain it.
 *
 * @param bodyMatchCount  Number of pages in [headingPage-1, headingPage+31]
 *                        where at least one main concept alias was found.
 * @returns Multiplier: ×1.0 (1-2 pages or no match), ×1.2 (3-5), ×1.5 (6+)
 */
export function computeBodyMatchBonus(bodyMatchCount: number): number {
    // [BODY-CHECK] Ranking bonus based on body presence strength.
    if (bodyMatchCount >= 6) return 1.5;   // main concept dominant in chapter
    if (bodyMatchCount >= 3) return 1.2;   // main concept central
    return 1.0;                            // 1-2 pages or no body match
}

/**
 * [STAGE 2.4 / NEW] subjectSubsubjectBoost multiplier.
 *
 * Boosts candidates where the subject (main concept) is in the heading
 * AND the subsubject is in the chapter body.
 *
 * [Э5.9 / U-2-финал — 2026-09-20] Тиры «subsubject in section marker»
 * УДАЛЕНЫ (×2.0 subject-in-heading + subsubject-in-section; ×1.5
 * subject-in-body + subsubject-in-section): chapterMapSections никогда
 * не заполнялся (все call-sites каскада передавали [] с момента появления
 * функции — аудит U-2, характеризация e1.hygiene 1.8), тирья были
 * недостижимы. Фактически достижимые исходы ДО и ПОСЛЕ идентичны:
 *   ×1.3 — subject in heading + subsubject in body
 *   ×1.0 — otherwise (NEVER ×0.0 — soft penalty is in computeSoftFilterPenalty)
 * Удаление — решение владельца (запись §11 (12)); возврат возможен только
 * вместе с реализацией заполнения chapterMapSections (отдельный коммит).
 *
 * [Э5.1 / C-6] subjects — по флагу isMain (единый предикат), не по классу.
 *
 * Uses getSubsubjectAliases(canonical) to match subsubject in various
 * literature formats: RU canonical, EN aliases, RU synonyms (e.g.
 * "диагностика" matches "Diagnosis", "diagnostic", "диагностический").
 *
 * @param scored    Pre-scored candidate with matchedConcepts
 * @param concepts  All query concepts (to identify subject + subsubject)
 * @returns Multiplier in [1.0, 1.3]
 */
export function computeSubjectSubsubjectBoost(
    scored: ScoredCandidate,
    concepts: Concept[],
): number {
    // [C2 FIX] Используем ВСЕ subsubjects — boost если хотя бы один match.
    // [FIX-P2-5] Also check ALL subjects (not just first) — for multi-Class-1 queries
    // like "лимфома саркома" both should be checked for subjectInHeading.
    const subjectsInQuery = (concepts || []).filter(isMainConcept);
    if (subjectsInQuery.length === 0) return 1.0;  // no subject → neutral

    const subsubjectsInQuery = (concepts || []).filter(c => c.class === 'subsubject');
    if (subsubjectsInQuery.length === 0) {
        // No subsubject in query — neutral (subject-only queries don't get boost)
        return 1.0;
    }

    // [FIX-P2-5] Check ALL subjects (was: only first via find()).
    // [FIX M3.9 / OVERHAUL] Стем-сравнение вместо точного равенства: в том же
    // файле весь остальной матчинг стемовый, здесь заголовок «Дозировки
    // противогельминтиков» не матился с термом «дозировка» — буст
    // проседал на склонённых формах (wordsStemEqual уже импортирован).
    const subjectInHeading = subjectsInQuery.some(subj =>
        (scored.headingMatchedConcepts || []).some(c =>
            wordsStemEqual(String(c.source ?? ''), String(subj.source ?? ''))));

    // [C2 FIX] Проверяем ВСЕ subsubjects — любой match в body даёт boost.
    const anySubsubjectInBody = subsubjectsInQuery.some(ss => {
        const canonicalSub = ss.canonicalSubsubject ?? ss.source;
        const subsubjectAliases = getSubsubjectAliases(canonicalSub);
        return (scored.bodyMatchedConcepts || []).some(c =>
            wordsStemEqual(String(c.source ?? ''), String(ss.source ?? '')))
            || subsubjectAliases.some(a => a && (scored.bodyMatchedConcepts || [])
                .some(bmc => bmc.terms?.some(t => wordsStemEqual(t, a))));
    });

    if (subjectInHeading && anySubsubjectInBody) return 1.3;
    return 1.0;
}

/**
 * [STAGE 2.4 / CHANGED — SOFT PENALTY] Coverage penalty multiplier.
 *
 * REPLACES the hard threshold (which returned 0 = discard).
 * Now returns a multiplier (1.0 / 0.7 / 0.5 / 0.3) — NEVER 0.0.
 *
 * Thresholds:
 *   coverage >= 50% (25% if forceLibrary) → ×1.0   (strong match)
 *   coverage >= 25% (10% if forceLibrary) → ×0.7   (×0.5 if forceLibrary)
 *   coverage <  25%                       → ×0.3   (SOFT — stays in shelf)
 *
 * @param weightedCoverage  Output of computeWeightedCoverage (0..1)
 * @param forceLibrary      If true — relaxed thresholds (user explicitly
 *                          requested library mode, even weak matches count)
 * @returns Multiplier in [0.3, 1.0] (NEVER 0.0)
 */
export function computeCoveragePenalty(
    weightedCoverage: number,
    forceLibrary: boolean,
): number {
    const strictThreshold = forceLibrary ? 0.25 : 0.50;
    const relaxedThreshold = forceLibrary ? 0.10 : 0.25;

    if (weightedCoverage >= strictThreshold) return 1.0;
    if (weightedCoverage >= relaxedThreshold) return forceLibrary ? 0.5 : 0.7;
    // SOFT PENALTY: ×0.3 (not ×0.0) — candidate stays in shelf for browsing
    return 0.3;
}

/**
 * [FIX-5.A / Fix 3 reworked] Coverage bonus for high-coverage candidates.
 * Previously: computeCoveragePenalty didn't differentiate 50% from 100% (both → ×1.0).
 * Now: separate bonus function, applied AFTER totalPenalty, to preserve penalty symmetry.
 * Applied in LibraryRetriever.collectCoverageFilter as: finalScore = preScore * totalPenalty * coverageBonus.
 *
 * @param weightedCoverage  Coverage in [0, 1].
 * @returns Bonus multiplier: 1.5 for 100%, 1.2 for 75%+, 1.0 otherwise.
 */
export function computeCoverageBonus(weightedCoverage: number): number {
    // [FIX-5.A] Bonus за высокое coverage — раньше 50% и 100% получали одинаковый ×1.0,
    // что позволяло 67% chapters обгонять 100% chapters с более высоким preScore.
    if (weightedCoverage >= 1.0) return 1.5;   // [FIX-5.A] full coverage bonus
    if (weightedCoverage >= 0.75) return 1.2;  // [FIX-5.A] high coverage bonus
    return 1.0;
}

/**
 * [STAGE 2.4 / EXTRACTED from LibraryRetriever.ts:633-640] Heading diversity
 * bonus — multiplier based on number of unique query concepts matched
 * in the heading (NOT body, NOT chain).
 *
 * [1.3d RELEVANCE FIX / concentration tuning] Усилены множители, чтобы
 * heading с 3+ query concepts доминировал над body-heavy matches.
 * Проблема: запрос "вирус лейкемии кошек диагностика" → топ-кандидат
 * "GIANT CELL DERMATOSIS IN FeLV-POSITIVE CATS" (тело статьи изобилует
 * упоминаниями FeLV/leukemia) обходил "Feline Leukemia Virus Infection"
 * (3/4 query concepts прямо в heading) из-за Phase 2 body re-rank.
 * Решение: поднять множители для 2+ heading matches так, чтобы heading
 * concentration перевешивала body match count.
 *
 * Original audit formula (PRESERVED as fallback):
 *   3+ heading matches → ×5.0  (very strong — usually top-1)
 *   2 heading matches  → ×3.0  (strong)
 *   1 heading match    → ×1.0  (baseline)
 *   0 heading matches  → ×0.5  (normal) / ×0.8 (forceLibrary)
 *
 * [1.3d] Updated formula — concentration-weighted:
 *   4+ heading matches → ×12.0 (was 5.0)  — near-perfect heading match
 *   3 heading matches  → ×8.0  (was 5.0)  — strong heading concentration
 *   2 heading matches  → ×4.0  (was 3.0)  — moderate
 *   1 heading match    → ×1.0  (unchanged)
 *   0 heading matches  → ×0.5  (unchanged) / ×0.8 (forceLibrary)
 *
 * NOTE: even at 0 heading matches, multiplier is ×0.5 (NOT ×0.0) —
 * body-only matches still survive. Combined with computeSoftFilterPenalty
 * and computeCoveragePenalty, the minimum total multiplier for a
 * candidate with any match > 0 is ×0.3 × 0.3 × 0.5 = ×0.045 — small
 * but non-zero, so the candidate stays in the shelf for browsing.
 *
 * @param scored         ScoredCandidate with headingMatchedConcepts
 * @param forceLibrary   If true — relaxed penalty for 0 heading matches (×0.8 vs ×0.5)
 */
export function computeHeadingDiversityBonus(
    scored: ScoredCandidate,
    forceLibrary: boolean = false,
): number {
    // [PR-5 FIX] frontmatter match — no diversity bonus.
    // NoteName case report'а не должен получать ×3.0/×5.0 bonus как heading.
    // NoteName — это название статьи, а не heading главы книги. Без этого
    // case report'ы с длинными названиями (содержащими 2+ concept'а) получали
    // ×3.0 и обыгрывали ETTINGER-главы с 1 concept в heading'е.
    if (scored.matchKind === 'frontmatter') return 1.0;

    const n = scored.headingDiversityCount
        ?? (scored.headingMatchedConcepts || []).length;
    // [1.3d RELEVANCE FIX] Усиленные множители для 2+ heading matches.
    if (n >= 4) return 12.0;
    if (n === 3) return 8.0;
    if (n === 2) return 4.0;
    if (n === 0) return forceLibrary ? 0.8 : 0.5;
    return 1.0;  // n === 1
}

/**
 * [1.3d RELEVANCE FIX / NEW] Heading concentration bonus — fraction of
 * UNIQUE query concepts matched in the heading.
 *
 * В отличие от computeHeadingDiversityBonus (который считает absolute count),
 * эта функция измеряет RELATIVE coverage: какая доля query concepts
 * представлена в heading. Это помогает различать:
 *   - "Feline Leukemia Virus Infection" + query [virus, leukemia, cats, diagnosis]
 *     → 3/4 = 75% concentration → ×2.0
 *   - "GIANT CELL DERMATOSIS IN FeLV-POSITIVE CATS" + тот же query
 *     → 2/4 = 50% concentration (FeLV=alias для leukemia, cats) → ×1.3
 *
 * Множители:
 *   concentration >= 0.75 → ×2.0  (heading покрывает почти весь запрос)
 *   concentration >= 0.50 → ×1.3  (heading покрывает половину запроса)
 *   concentration >= 0.25 → ×1.0  (baseline — небольшое покрытие)
 *   concentration >  0    → ×0.8  (минимальное покрытие — слабый сигнал)
 *   concentration === 0   → ×0.7  (no heading concentration — мягкий штраф)
 *
 * В сочетании с computeHeadingDiversityBonus:
 *   "Feline Leukemia Virus Infection": diversity ×8.0 × concentration ×2.0 = ×16.0
 *   "GIANT CELL DERMATOSIS": diversity ×4.0 × concentration ×1.3 = ×5.2
 *   Ratio ≈ ×3.0 — heading-concentrated кандидат уверенно выигрывает.
 *
 * @param scored    ScoredCandidate with headingMatchedConcepts
 * @param concepts  All query concepts (for total denominator)
 * @returns Multiplier in [0.7, 2.0]
 */
export function computeHeadingConcentrationBonus(
    scored: ScoredCandidate,
    concepts: Concept[],
): number {
    // [FIX P3-12 / OVERHAUL] PR-5-гвард, как у соседнего diversity (:986-1005):
    // frontmatter — метаданные (matchKindBoost ×0.8), NoteName case-репорта
    // не должен получать concentration ×2.0 как контентный заголовок. Прежде
    // гвард был ТОЛЬКО в diversity — concentration «частично воспроизводил»
    // PR-5 (кандидат с 2+ концептами в NoteName обыгрывал heading-главы).
    if (scored.matchKind === 'frontmatter') return 1.0;
    if (!concepts || concepts.length === 0) return 1.0;
    const matchedInHeading = (scored.headingMatchedConcepts || []).length;
    if (matchedInHeading === 0) return 0.7;
    const concentration = matchedInHeading / concepts.length;
    if (concentration >= 0.75) return 2.0;
    if (concentration >= 0.50) return 1.3;
    if (concentration >= 0.25) return 1.0;
    return 0.8;
}

/**
 * [STAGE 2.4 / EXTRACTED from LibraryRetriever.ts:173-178] matchKind boost.
 *
 * Original audit constant MATCH_KIND_WEIGHT (preserved verbatim — the
 * comment "НЕ ПЕРЕУПОРЯДОЧИВАТЬ без анализа реальных query→result пар"
 * applies here):
 *   heading    → ×1.0   (heading boost lives in computeRawChapterEvidence ×10)
 *   callout    → ×2.0   (callouts are high-signal — quotes, warnings, key facts)
 *   frontmatter → ×0.8  (PR-5 FIX: metadata, not chapter content)
 *   body       → ×1.0   (baseline)
 *
 * [Ф1 / Док. 5, III.2.2] Каналы плагина открыты (matchKindChannels):
 *   callout-title → ×2.0  реальный kind callout-механики плагина (высокосигнальный)
 *   callout-body  → ×1.2  тело коллаута — умеренный сигнал
 *   filename      → ×0.9  имя файла — главный канал статей (систематически ниже
 *                         heading, но не ноль — C2)
 *   list          → ×0.8  пункт списка — слабый сигнал
 * Новые kind'ы недостижимы при matchKindChannels=false (фильтр
 * collectBuildCandidates отбрасывает их до скоринга) — обратимость флаг-OFF
 * не нарушена добавлением значений безусловно.
 *
 * @param matchKind  One of: 'heading' | 'callout' | 'callout-title' |
 *                   'callout-body' | 'filename' | 'list' | 'frontmatter' | 'body'
 * @returns Multiplier in [0.8, 2.0]
 */
export function computeMatchKindBoost(matchKind: string | undefined): number {
    if (!matchKind) return 1.0;
    switch (matchKind) {
        case 'heading':       return 1.0;
        case 'callout':       return 2.0;   // legacy kind (старые версии плагина)
        case 'callout-title': return 2.0;   // [Ф1] callout > [!type]- Title
        case 'callout-body':  return 1.2;   // [Ф1] тело коллаута
        case 'filename':      return 0.9;   // [Ф1] канал статей
        case 'list':          return 0.8;   // [Ф1] пункт списка
        case 'frontmatter':   return 0.8;   // [PR-5 FIX] was 1.5 — metadata, not chapter content
        case 'body':          return 1.0;
        default:              return 1.0;
    }
}

/**
 * [Ф1 / гигиена — Док. 5, III.2.5] ФАНТОМ УДАЛЁН.
 *
 * Этот doc-блок описывал «computeChapterEvidence — OVERHAULED concept-aware
 * chapter evidence» — функцию, которой в файле НИКОГДА не было (P3 аудита:
 * объявлена в доках, не вызвана, не определена). Живая формула мягких
 * штрафов — applySoftPenalties (ниже, [PHASE 4-А / Г3]):
 *
 *   finalScore = max(0.01, preScore × softFilterPenalty × coveragePenalty
 *                    × subsubjectBoost × thematicBoost × coverageBonus
 *                    × bodyMatchBonus × speciesMismatchPenalty)
 *
 * Миграционный план в старом док-блоке («Stage 2.5 migration will…») давно
 * выполнен — collectCoverageFilter вызывает applySoftPenalties напрямую.
 * Никакого кода удалено не было — только мёртвая документация.
 */

// ── [HOTFIX 5.1 / species-mismatch] Species agreement between query and heading ─

/**
 * [HOTFIX 5.1] Канонические ключи видов — ПО ИНДЕКСУ выровнены с
 * LibraryAliasDictionary.SPECIES_PATTERNS (17 regex-строк; любое изменение
 * там требует синхронизации здесь — помечено комментарием у массива).
 * [SPECIES-COV FIX 2026-09-21] +7 экзотов: hamster, guinea_pig, ferret,
 * turtle, parrot, reptile, hedgehog — порядок строго повторяет порядок
 * regex-строк SPECIES_PATTERNS (10 «больших» видов, затем экзоты).
 */
export const SPECIES_KEYS: readonly string[] = [
    'cat', 'dog', 'horse', 'cattle', 'sheep', 'goat', 'pig', 'rabbit', 'bird', 'rodent',
    'hamster', 'guinea_pig', 'ferret', 'turtle', 'parrot', 'reptile', 'hedgehog',
];

/**
 * [HOTFIX 5.1] Какие виды упомянуты в тексте (заголовок/строка термов).
 * Использует SPECIES_PATTERNS (склонённые RU-формы + EN) с границами слов —
 * «у собак», «cats», «собак и кошек» → {dog}, {cat}, {dog,cat}.
 */
export function extractSpeciesMentioned(text: string): Set<string> {
    const out = new Set<string>();
    if (!text) return out;
    const t = text.toLowerCase();
    for (let i = 0; i < SPECIES_PATTERNS.length && i < SPECIES_KEYS.length; i++) {
        try {
            if (SPECIES_PATTERNS[i].test(t)) out.add(SPECIES_KEYS[i]);
        } catch { /* malformed pattern — skip */ }
    }
    return out;
}

/** Множитель за видовое НЕСООТВЕТСТВИЕ заголовка запросу (см. ниже). */
export const SPECIES_MISMATCH_PENALTY = 0.3;

export interface SpeciesMismatchResult {
    penalty: number;
    querySpecies: string[];
    headingSpecies: string[];
    /** true — штраф применён (для логов/метрик). */
    mismatch: boolean;
    /**
     * [W1 / SPECIES-BY-NAME] Источник видового сигнала, определивший вердикт:
     * 'heading' — вид назван в заголовке (прежняя семантика HOTFIX 5.1);
     * 'noteName' — заголовок без вида, вид определён по имени книги/pdf
     *   («The Cat», «Diseases of Companion Rats» — вид закодирован в имени);
     * 'mapText' — вид определён по строкам карты главы (W2: topics).
     * undefined = нейтральный вердикт (источник не важен).
     */
    source?: 'heading' | 'noteName' | 'mapText';
}

/**
 * [HOTFIX 5.1] Вид, названный в заголовке, ДОЛЖЕН соответствовать виду запроса.
 *
 * Кейс из поля: «мастоцитома кошек прогноз» поднимал статью «Прогностические
 * факторы мастоцитомы У СОБАК»: слово «собак» — третий matched-концепт —
 * УСИЛИВАЛ чужую статью (diversity ×4→×8, concentration ×1.3→×2.0, итог ×3.1
 * преимущества), тогда как несовпадение вида никак не штрафовалось: species
 * был только позитивным сигналом.
 *
 * Правила (мягкие, в духе системы):
 *   - в запросе нет вида → нейтрально (×1) всегда;
 *   - в заголовке нет вида → нейтрально (общая глава; вид может уточняться
 *     книгой/телом — не наказываем молчание);
 *   - в заголовке ≥2 видов → нейтрально («…собак и кошек» — глава охватывает
 *     оба вида, включая наш);
 *   - пересечение множеств непусто → совпадение (×1; позитивное усиление уже
 *     дают diversity/concentration/Phase-2 — двойной счёт не нужен);
 *   - в заголовке ровно виды, НЕ входящие в запрос → ×0.3 (сильный мягкий
 *     штраф: глава про ДРУГОЙ вид семантически нерелевантна при явном виде
 *     в запросе).
 *
 * [W1 / SPECIES-BY-NAME — 2026-10-01] Слепота к источникам вне заголовка
 * закрыта каскадом (кейс «солидная карцинома молочной железы собаки»:
 * крысиная глава «Diseases of Companion Rats» выиграла на alias-бусте ×8 —
 * вид был в ИМЕНИ КНИГИ, невидимом для штрафа):
 *   заголовок (1 вид) → noteName — имя книги/pdf (1 вид) → mapText — строки
 *   карты главы (1 вид, W2). Каждый следующий источник консультируется ТОЛЬКО
 *   если предыдущий молчит (0 видов); ≥2 видов на любом уровне = нейтрально
 *   (мультивидовый источник покрывает наш вид). Обратная совместимость:
 *   вызов без opts байт-в-байт прежний (2 call-сайта из HOTFIX 5.1).
 */
export function computeSpeciesMismatchPenalty(
    headingText: string,
    concepts: Concept[],
    opts?: { noteName?: string | null; mapText?: string | null },
): SpeciesMismatchResult {
    const querySpecies = new Set<string>();
    for (const c of concepts) {
        if (c.class !== 'species') continue;
        for (const s of extractSpeciesMentioned((c.terms ?? []).join(' '))) querySpecies.add(s);
    }
    const neutral: SpeciesMismatchResult = { penalty: 1, querySpecies: [...querySpecies], headingSpecies: [], mismatch: false };
    if (querySpecies.size === 0) return neutral;

    // Уровень 1 — заголовок главы (прежняя семантика HOTFIX 5.1).
    // A PDF filename inside a wikilink is not chapter text. In particular,
    // the `pdf-` prefix can also hide the first species from word-boundary
    // matching and turn a canine-and-feline book into a false cat-only hit.
    const headingSpecies = extractSpeciesMentioned(stripPdfWikilinks(headingText ?? ''));
    if (headingSpecies.size >= 2) return { ...neutral, headingSpecies: [...headingSpecies] };
    if (headingSpecies.size === 1) {
        for (const s of headingSpecies) {
            if (querySpecies.has(s)) {
                return { penalty: 1, querySpecies: [...querySpecies], headingSpecies: [...headingSpecies], mismatch: false, source: 'heading' };
            }
        }
        return {
            penalty: SPECIES_MISMATCH_PENALTY,
            querySpecies: [...querySpecies],
            headingSpecies: [...headingSpecies],
            mismatch: true,
            source: 'heading',
        };
    }

    // Уровень 2 [W1] — имя книги/pdf: вид часто закодирован в нём
    // («The Cat», «Diseases of Companion Rats», «Патология собак»).
    // Заголовок без вида + одновидовая книга про ДРУГОЙ вид = та же
    // семантическая нерелевантность, что и вид в заголовке.
    if (opts?.noteName) {
        const nameSpecies = extractSpeciesMentioned(opts.noteName);
        if (nameSpecies.size === 1) {
            for (const s of nameSpecies) {
                if (querySpecies.has(s)) {
                    return { penalty: 1, querySpecies: [...querySpecies], headingSpecies: [...nameSpecies], mismatch: false, source: 'noteName' };
                }
            }
            return {
                penalty: SPECIES_MISMATCH_PENALTY,
                querySpecies: [...querySpecies],
                headingSpecies: [...nameSpecies],
                mismatch: true,
                source: 'noteName',
            };
        }
        // 0 видов (общая книга) или ≥2 (мультивидовая) → молчание источника,
        // каскад продолжается.
    }

    // Уровень 3 [W2] — строки карты главы (topics «…у собак» как секция).
    // Подключается в W2 (eager topicPages); сигнатура готова.
    if (opts?.mapText) {
        const mapSpecies = extractSpeciesMentioned(opts.mapText);
        if (mapSpecies.size === 1) {
            for (const s of mapSpecies) {
                if (querySpecies.has(s)) {
                    return { penalty: 1, querySpecies: [...querySpecies], headingSpecies: [...mapSpecies], mismatch: false, source: 'mapText' };
                }
            }
            return {
                penalty: SPECIES_MISMATCH_PENALTY,
                querySpecies: [...querySpecies],
                headingSpecies: [...mapSpecies],
                mismatch: true,
                source: 'mapText',
            };
        }
    }

    return { ...neutral };
}

/**
 * [PHASE 4-А / Г3] REPLACES the former dead `computeChapterEvidence` (which
 * self-admittedly was never called — LibraryRetriever used a diverged inline
 * copy in collectCoverageFilter with 4 extra refinements).
 *
 * `applySoftPenalties` IS the live formula, extracted verbatim from
 * collectCoverageFilter so there is ONE source of truth. The retriever keeps
 * only the POLICY decisions (species-only drop, bodyCheck drop/downgrade) and
 * calls this for the math.
 *
 * Formula (order matters only for the log; the product is commutative):
 *   finalScore = max(0.01,
 *       preScore                              // evidence × matchKind × bookFactor × headingBlock (thematic-FREE, см. 4-В)
 *       × softFilterPenalty                   // ×1.0 / ×0.7 / ×0.3 (после bodyCheck-даунгрейда — политика ретривера)
 *       × coveragePenalty                     // ×1.0 / ×0.7 / ×0.3 (forceLibrary: ×1.0/×0.5/×0.3)
 *       × subsubjectBoost                     // ×2.0 / ×1.5 / ×1.3 / ×1.0
 *       × thematicBoost                       // [PHASE 4-В / Г4] тематический буст применяется ПОСЛЕ
 *                                           // штрафов — структурно «честный скор, затем тег»;
 *                                           // численно произведение коммутативно (идентично), но
 *                                           // позиция фиксирует порядок для будущих clamps.
 *       × coverageBonus                       // ×1.5 (100%) / ×1.2 (75%+) / ×1.0
 *       × bodyMatchBonus)                    // ×1.0 / ×1.2 / ×1.5 (bodyMatchCount)
 */
export interface SoftPenaltyInput {
    /** Pre-score БЕЗ thematic (evidence × matchKindBoost × bookFactor × headingBlock). */
    preScore: number;
    /** Мультипликатор после bodyCheck-даунгрейда (0.7→0.3 — политика ретривера). */
    softFilterPenalty: number;
    coveragePenalty: number;
    subsubjectBoost: number;
    /** ×1.0 если тег не matched. [PHASE 4-В] применяется здесь, не в preScore. */
    thematicBoost: number;
    coverageBonus: number;
    bodyMatchBonus: number;
    /**
     * [Ф5 / III.6.4 — I.3.2] inChapterScore: λ·IDF-presence + μ·coPage +
     * ν·notInHeading (пирамида L2, computeInChapterScore). ЗАМЕНЯЕТ
     * bodyMatchBonus при pyramidVerification=ON (передающий обязан тогда
     * передать bodyMatchBonus=1.0 — анти-двойной-счёт E-нюанса).
     * Опционально: 1.0/undefined = прежнее поведение (обратимость).
     */
    inChapterScore?: number;
    /**
     * [Ф6 / III.7.2 — D3] kindGroupWeight: book 1.0 / article α
     * (kindArticleWeight, старт 1.0); при kind-intent «статья» —
     * article 1.0 / book β (kindBookWeightBeta, 0.9). Один множитель,
     * НЕ отдельная формула (разрешение противоречия №5). undefined = 1.0.
     */
    kindGroupWeight?: number;
    /**
     * [Ф7 / D5] priorityTagBoost: ×1.25 c потолком priorityTagCap (дефолт 3.0;
     * [FIX P3-3] док-синхронизация: «(1.3)» устарел — migration поднимает к 3.0,
     * LC:574 уже верен).
     * «Приоритет рассмотрения» — bypass L0 + умеренный множитель; ручной
     * тег не может обогнать вычислимую релевантность (противоречие №8).
     * undefined = 1.0.
     */
    priorityTagBoost?: number;
    /**
     * [HOTFIX 5.1] ×1.0 нейтрально / ×0.3 когда заголовок называет ДРУГОЙ вид
     * (см. computeSpeciesMismatchPenalty). Опционально — обратная совместимость
     * (паритет-тест Фазы 4 проходит без него: отсутствие = 1).
     */
    speciesMismatchPenalty?: number;
    /**
     * [ВОЛНА 18 / RELATIONS] Тир-множитель отношения запроса
     * (QueryRelationDetector.computeRelationTier): conj-main T1 ×4 / T2 ×2.5 /
     * T3 ×1; conj-subject S1 ×1.8 / S2 ×0.7 / S0 ×1. undefined = 1.0 —
     * обратимость: без отношения (или при relationMode=OFF) произведение
     * байт-в-байт прежнее (uniform-degradation инвариант волны 18).
     * Передающий коллектор при активной A2 обязан одновременно передать
     * subsubjectBoost=1.0 (тир ЗАМЕНЯЕТ generic ×1.3 — анти-двойной-счёт).
     */
    relationTier?: number;
    /**
     * [W5 / OVERHAUL v3] Map-буст: ранжирующий множитель за структурное
     * доказательство секционности (строки карты главы, тир B1). ТОЛЬКО ≥1
     * (никого не штрафует), кап ×2.5, НЕ входит в diversity/concentration/
     * комбинационные фильтры. undefined = 1.0 — обратимость тем же паттерном,
     * что inChapterScore/relationTier. Глушение дублей — ДО передачи
     * (computeMapBoost: main-in-body глушит T1/T2a, вид-в-заголовке глушит
     * speciesConfirmed — анти-двойной-счёт с bodyMatchBonus).
     */
    mapBoost?: number;
}

export interface SoftPenaltyResult {
    finalScore: number;
    /** softFilter × coveragePenalty × subsubjectBoost × thematic × coverageBonus × bodyMatchBonus (× relationTier волна 18). */
    totalPenalty: number;
}

export function applySoftPenalties(i: SoftPenaltyInput): SoftPenaltyResult {
    // [Ф5 / III.6.4] inChapterScore входит в мультипликативную цепь (опционально,
    // undefined = 1.0 — обратимость флага pyramidVerification).
    // [ВОЛНА 18 / RELATIONS] relationTier — тем же паттерном (undefined = 1.0).
    // [W5 / OVERHAUL v3] mapBoost — тем же паттерном (undefined = 1.0).
    const totalPenalty = i.softFilterPenalty * i.coveragePenalty * i.subsubjectBoost
        * (i.thematicBoost ?? 1) * (i.speciesMismatchPenalty ?? 1) * i.coverageBonus * i.bodyMatchBonus
        * (i.inChapterScore ?? 1) * (i.kindGroupWeight ?? 1) * (i.priorityTagBoost ?? 1)
        * (i.relationTier ?? 1) * (i.mapBoost ?? 1);
    // [C-12 FIX сохранён] float без round; floor 0.01 как в живом пайплайне.
    const finalScore = Math.max(0.01, i.preScore * totalPenalty);
    return { finalScore, totalPenalty };
}

// ── [W5 / OVERHAUL v3] Map-буст — ранжирующий тир за строки карты главы ─────

/**
 * [W5 / OVERHAUL v3] Map-буст: множитель ≥1 за структурное доказательство
 * секционности (вердикты B1 — тир/floor/страницы). Кап ×2.5.
 *
 * Составляющие (только живые сигналы, без дублей):
 *   +0.6 — T1 (uncovered + main в ОДНОЙ строке: «Солидная карцинома»);
 *          ГЛУШИТСЯ при mainInBody (main уже найден телом — bodyMatchBonus
 *          зачёл вклад, анти-двойной-счёт);
 *   +0.4 — T2, первая фраза (полная фраза main/anatomy в строке);
 *          глушится при mainInBody тем же правилом;
 *   +0.2 — T2, вторая+ РАЗНЫЕ фразы (независимое доказательство — не
 *          глушится: разные фразы = разные секции);
 *   +0.3 — speciesConfirmed (вид запроса в строке тира: «…у собак»);
 *          ГЛУШИТСЯ при speciesInHeading (заголовок уже назвал вид).
 *
 * T3 буста не даёт (только rescue-floor ×0.3 — как сегодняшнее
 * uncovered-спасение). Флаг OFF (settings.searchEngine.mapBoost === false)
 * → вызывающий передаёт 1. Pure function — гейт-скрипт W5.
 */
export function computeMapBoost(i: {
    tier?: 0 | 1 | 2 | 3;
    matchedPhraseCount?: number;
    speciesConfirmed?: boolean;
    /** main найден в теле (A1/bodyCheck) — глушит T1/T2a. */
    mainInBody?: boolean;
    /** вид запроса назван в заголовке — глушит speciesConfirmed. */
    speciesInHeading?: boolean;
}): number {
    let boost = 1;
    const tier = i.tier ?? 0;
    if (tier === 1 && !i.mainInBody) boost += 0.6;
    if (tier === 2) {
        const phrases = i.matchedPhraseCount ?? 0;
        if (phrases >= 1 && !i.mainInBody) boost += 0.4;
        if (phrases >= 2) boost += 0.2;
    }
    if (i.speciesConfirmed === true && !i.speciesInHeading) boost += 0.3;
    return Math.min(2.5, boost);
}

// ── [PHASE 4-Б / Г2] Heading-block saturation + candidate ordering ──────────

/**
 * [PHASE 4-Б / Г2] Потолок суммарного «заголовочного» мультипликатора.
 * ДО: headingBoost (≤6 / ≤3125 token-mode) × diversity (≤12) × concentration
 * (≤2) умножались свободно → разброс оценок ~10⁶, слабые кандидаты сжимались
 * к floor 0.01 и теряли дифференциацию. ТЕПЕРЬ: блок множителей ограничен
 * сверху (типичный кандидат ≪ 50 — порядок не меняется; насыщаются только
 * экстремумы). Эмпирическая калибровка — по логам 'candidate: score-chain'.
 */
export const HEADING_BLOCK_CAP = 50;

/** Комбинированный заголовочный блок: min(headingBoost × diversity × concentration, CAP). */
export function combineHeadingBlock(
    headingBoost: number,
    headingDiversityBonus: number,
    headingConcentrationBonus: number,
): number {
    const product = headingBoost * headingDiversityBonus * headingConcentrationBonus;
    return Math.min(product, HEADING_BLOCK_CAP);
}

/**
 * [PHASE 4-Б / Г2] Канонический компаратор порядка кандидатов:
 *   1. score (убыв.)
 *   2. matchedConceptCount (убыв.) — тай-брейк по числу покрытых концептов
 *   3. noteName (алфавит) — детерминированный финальный тай-брейк
 * ДО: все сортировки были `b.score - a.score` — после штрафов множество
 * кандидатов давали ничьи и ordering зависел от порядка обхода файлов.
 */
export function candidateOrderComparator(
    a: { score: number; matchedConceptCount?: number; noteName?: string },
    b: { score: number; matchedConceptCount?: number; noteName?: string },
): number {
    return (b.score - a.score)
        || ((b.matchedConceptCount ?? 0) - (a.matchedConceptCount ?? 0))
        || String(a.noteName ?? '').localeCompare(String(b.noteName ?? ''));
}

// ── top matches / utilities [PRESERVED] ─────────────────────────────────────

/**
 * [PRESERVED] Пометить top-N entries как isTopMatch.
 * Берёт top-N по score (после сортировки), но не более 10% от shelf размера.
 * Минимум 3, максимум N (default 5).
 *
 * NOTE [STAGE 2.4]: with SOFT PENALTY, shelf теперь может содержать больше
 * кандидатов (раньше hard-filtered, теперь demoted). Top-N по-прежнему
 * выбирается по score — top match это high-confidence picks, остальные
 * доступны через "show more" в footer.
 */
export function markTopMatches(shelf: ShelfEntry[], topN: number = 5): void {
    if (!shelf || shelf.length === 0) return;
    const sorted = [...shelf].sort((a, b) => b.score - a.score);
    const n = Math.min(topN, Math.max(3, Math.floor(shelf.length * 0.1)));
    const topSet = new Set(sorted.slice(0, n));
    for (const entry of shelf) {
        entry.isTopMatch = topSet.has(entry);
    }
}

/**
 * [PRESERVED] Compute article chunk pages.
 *
 * Article-режим (для файлов без стандартных outline headings) читает
 * страницы чанками по `articleChunkSize`. Логика дублировалась 3 раза
 * (gatherDeep, gatherSwitchBook, stepInBook) — теперь единый helper.
 */
/**
 * [PRESERVED] Compute the page window for an ARTICLE cursor.
 *
 * Статьи читаются «чанками» по articleChunkSize страниц (у книг — главы по
 * outline). availArr — доступные (переведённые) страницы статьи; функция
 * возвращает окно чанка + его индекс.
 *
 * [Ф1 / гигиена — Док. 5, III.2.5] Добавлен опциональный параметр chunkIndex
 * (default 0 — обратная совместимость): раньше функция ВСЕГДА возвращала окно
 * чанка 0 и articleChunkIndex: 0, а индекс следующего чанка вычислялся
 * потребителем вручную (stepInBook: Math.floor(posInBook / ARTICLE_CHUNK_SIZE)).
 * Теперь семантика едина: окно любого чанка считается здесь. Вызовы без
 * аргумента — прежнее поведение (чанк 0).
 */
export function computeArticleChunk(
    availArr: number[],
    link: { linktext: string; page: number; raw: string },
    articleChunkSize: number,
    chunkIndex = 0,
): { from: number; to: number; chapterPages: number[]; articleChunkIndex: number } {
    if (availArr.length === 0) {
        return { from: link.page, to: link.page, chapterPages: [link.page], articleChunkIndex: 0 };
    }
    const allAvailPages = [...availArr].sort((a, b) => a - b);
    if (allAvailPages.length <= articleChunkSize) {
        return {
            from: allAvailPages[0],
            to: allAvailPages[allAvailPages.length - 1],
            chapterPages: allAvailPages,
            articleChunkIndex: 0,
        };
    }
    // [Ф1] Окно заданного чанка (chunkIndex ограничен длиной книги).
    const safeChunk = Math.max(0, Math.min(chunkIndex, Math.floor((allAvailPages.length - 1) / articleChunkSize)));
    const start = Math.min(safeChunk * articleChunkSize, allAvailPages.length - 1);
    const chunkEnd = Math.min(start + articleChunkSize - 1, allAvailPages.length - 1);
    const chapterPages = allAvailPages.slice(start, chunkEnd + 1);
    return {
        from: chapterPages[0],
        to: chapterPages[chapterPages.length - 1],
        chapterPages,
        articleChunkIndex: safeChunk,
    };
}

/**
 * [PRESERVED] Trim text to `max` chars, with ellipsis if truncated.
 */
export function clip(s: string, max: number): string {
    const t = (s || '').trim();
    return t.length > max ? t.slice(0, max).trimEnd() + ' …' : t;
}

/**
 * [PRESERVED + V7 P0-1] Сгенерировать wikilink с page alias.
 *
 * Прямой поиск даёт cite с alias ([[...pdf#page=341&offset=,,|p.309]]),
 * но body search и gatherBodySwitchToIndex генерировали без alias.
 * Helper нормализует pdfPath (strip quotes, [[, ]], |alias, #page=) и
 * добавляет |p.N alias.
 *
 * [V7 P0-1] Unified citation format — везде используем `|стр. N` (русский
 * локализованный alias), как в промптах и fixBrokenCitations.
 * Это совпадает с форматом, который LLM проинструктирован генерировать,
 * и упрощает дальнейший парсинг (MessageRenderer.cleanWikilinksForCopy
 * уже извлекает alias через `$3 (стр. $2)`).
 */
export function makeCiteWithAlias(pdfPath: string, page: number): string {
    const clean = (pdfPath || '')
        .replace(/['"]/g, '')
        .replace(/^\[\[/, '')
        .replace(/\]\]/g, '')
        .split('|')[0]
        .split('#')[0]
        .trim();
    if (!clean) return '';
    return `[[${clean}#page=${page}|стр. ${page}]]`;
}

/**
 * [PRESERVED] Очистить heading для использования в extractSemanticBlock.
 *
 * Проблема: body-shelf cursor без outline-match имеет heading = "Body match (стр. N)".
 * Если передать это в extractSemanticBlock, он ищет слова "body"/"match" → false
 * positives (любой body text содержит "body" word).
 *
 * Решение: если heading — fake body-match pattern, вернуть undefined.
 * extractSemanticBlock с undefined НЕ запускает adaptive — возвращает raw prose.
 */
export function headingForExtraction(heading: string | undefined): string | undefined {
    if (!heading) return undefined;
    if (/^Body match \(стр\.\s*\d+\)$/i.test(heading)) return undefined;
    const cleaned = heading
        .replace(/\[\[[^\]]*\]\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned || undefined;
}

/**
 * [PRESERVED] Извлечь basename файла без расширения .md из path.
 * "/path/to/Book.md" → "Book"
 */
export function noteName(path: string): string {
    return (path.split('/').pop() || path).replace(/\.md$/i, '');
}

// ── [Ф3 / unifiedExtendedPass — Док. 5, III.4.4-5] Расширенный пасс ─────────

/**
 * [Ф3 / III.4.4] ≥2-of-N parents в ОДНОМ заголовке (замена ALL-parents).
 *
 * Правило: порог = 2 при N≥2 (два различных parents в одном заголовке —
 * «Неопластические заболевания щитовидной железы» несёт оба); N=1 вырождается
 * в ALL=1 (одиночный parent — базовая семантика). Chain (parent в заголовке +
 * parent в под-заголовке на 1-2 уровня глубже) считается отдельным способом
 * (Способ B) и возвращает минимум 2 (родитель + потомок).
 *
 * Чистая функция (stem-матчинг через wbContainsStem вызывающего).
 *
 * @param headingLow   Заголовок (lowercase).
 * @param parentAliases Parents с алиасами (словарь).
 * @returns Число РАЗНЫХ parents, сматченных в заголовке.
 */
export function countParentsInHeading(
    headingLow: string,
    parentAliases: ReadonlyArray<{ parent: string; aliases: string[] }>,
): number {
    let matched = 0;
    for (const pa of parentAliases) {
        if (pa.aliases.some(a => wbContainsStem(headingLow, a.toLowerCase()))) matched++;
    }
    return matched;
}

/**
 * [HOTFIX-13 / PARENTS-AS-CONCEPTS] Число РАЗНЫХ концептов-родителей,
 * присутствующих в тексте (заголовок + цепочка заголовков).
 *
 * Матчинг термина родителя — ДВУХУРОВНЕВЫЙ (устраняет провал
 * wbContainsStem на многословных терминах в падеже):
 *   1. wbContainsStem (как countParentsInHeading) — точное слово/фраза
 *      + стем-префикс одиночных слов: «опухоль» ↔ «опухоли» ✓;
 *   2. многословный термин: ВСЕ слова (≥3) термина стем-равны каким-то
 *      словам текста — «гепатоидная железа» (им. п. термина) ↔
 *      «опухоль гепатоиднОЙ железЫ» (род. п. заголовка): гепатоидн|гепатоидной,
 *      желез|железы → ✓. Прежний wbContainsStem резал второй уровень
 *      (needle.slice(0,-2) давал «гепатоидная желе» — не находится).
 *
 * «В словаре или headingchain»: terms родителя = словарные алиасы/синонимы
 * (словарь), текст = заголовок + цепочка (headingchain) — оба источника
 * сведены в один вызов.
 */
export function countParentConceptsInText(
    text: string,
    parentConcepts: ReadonlyArray<{ source: string; terms: string[] }>,
): number {
    if (!text || !parentConcepts || parentConcepts.length === 0) return 0;
    const textLow = String(text).toLowerCase();
    const textWords = textLow.split(/[^\p{L}\p{N}_]+/u).filter(w => w.length >= 3);

    let matched = 0;
    for (const pc of parentConcepts) {
        const terms = pc.terms ?? [];
        const hit = terms.some(t => {
            const tl = String(t ?? '').toLowerCase().trim();
            if (!tl) return false;
            // Уровень 1 — прежняя семантика (точная фраза / стем одиночного слова).
            if (wbContainsStem(textLow, tl)) return true;
            // Уровень 2 — все слова многословного термина стем-равны словам текста.
            const words = tl.split(/[^\p{L}\p{N}_]+/u).filter(w => w.length >= 3);
            if (words.length <= 1) return false;
            return words.every(w => textWords.some(tw => wordsStemEqual(tw, w)));
        });
        if (hit) matched++;
    }
    return matched;
}

/**
 * [Ф3 / III.4.4] Порог срабатывания расширенного пасса для заголовка.
 * N=1 → 1 (вырожденный случай); N≥2 → 2 («2-of-N»).
 */
export function extendedPassParentThreshold(parentCount: number): number {
    return parentCount <= 1 ? Math.max(1, parentCount) : 2;
}

// ============================================================================
//  [HOTFIX-11 / Ф3 — 2026-09-11] Триггер расширенного пасса: отложенный режим
// ============================================================================

/**
 * [HOTFIX-11] Решение триггера расширенного пасса в filterAndFallback —
 * ЧИСТАЯ функция (юнит-тестируемая, как extendedPassParentThreshold).
 *
 * Семантика (запрос пользователя 2026-09-11: «должен как дополнительный шанс
 * применяться при <5 hits (результатов на полке); ответ запускать по найденным
 * кандидатам, результаты расширения подгрузить к ним»):
 *
 *   'skip'       — кандидатов ≥ N / forceLibraryMode / нет концептов /
 *                  пасс уже сработал на шаге [3] (второй запуск запрещён
 *                  инвариантом G3-д) → ничего не делать;
 *   'sync-chain' — 0 кандидатов (ответу не на чем стоять — полный каскад
 *                  explosion → domain → body, как в базовой линии) ИЛИ
 *                  deferredEnabled=false (флаг OFF → прежнее поведение
 *                  дословно);
 *   'defer'      — 1..N-1 каскадных кандидатов при включённом отложенном
 *                  режиме → НЕ блокируем ответ: кандидаты идут дальше по
 *                  конвейеру, а расширенный пасс запускается В ФОНЕ после
 *                  построения полки (если полка < N результатов).
 *
 * Бонус 'defer' против 'sync-chain' при 1..N-1: прежний синхронный путь
 * выполнял tryDomainThenBodyFallback ПОЛНОСТЬЮ (холодный BodySearchCache —
 * десятки секунд) и ОТБРАСЫВАЛ его результат при candidates>0 (ветка
 * bodyBundle использовалась только при 0) — чистая потеря времени.
 */
export type ExtendedPassTriggerDecision = 'sync-chain' | 'defer' | 'skip';

export function resolveExtendedPassTrigger(o: {
    deferredEnabled: boolean;
    candidatesCount: number;
    minCandidates: number;
    conceptsCount: number;
    forceLibraryMode: boolean;
    extendedPassTried: boolean;
}): ExtendedPassTriggerDecision {
    if (o.forceLibraryMode || o.conceptsCount < 1) return 'skip';
    if (o.candidatesCount >= o.minCandidates) return 'skip';
    if (o.candidatesCount === 0) return 'sync-chain';
    if (!o.deferredEnabled) return 'sync-chain';
    if (o.extendedPassTried) return 'skip';
    return 'defer';
}

/**
 * [HOTFIX-11] Дедупликация подгружаемых записей полки против существующих —
 * ЧИСТАЯ функция. Ключ дедупа: outlinePath + heading (case-insensitive) —
 * та же пара, которой группируется полка в gatherSwitchBook-флоу.
 *
 * @param existingKeys Ключи уже стоящих на полке записей.
 * @param incoming     Кандидаты на подгрузку (outlinePath, heading).
 * @returns Индексы incoming, чей ключ ещё не занят (порядок сохранён).
 */
export function filterNewShelfEntries(
    existingKeys: ReadonlySet<string>,
    incoming: ReadonlyArray<{ outlinePath: string; heading: string; headingRaw?: string }>,
): number[] {
    const seen = new Set<string>();
    const out: number[] = [];
    for (let i = 0; i < incoming.length; i++) {
        const key = shelfEntryKey(incoming[i]);
        if (existingKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        out.push(i);
    }
    return out;
}

/** [HOTFIX-11] Ключ дедупа полки (outlinePath + lowercase heading). */
export function shelfEntryKey(entry: { outlinePath: string; heading: string; headingRaw?: string }): string {
    return resultKey(entry.outlinePath, entry.heading, entry.headingRaw);
}

/**
 * [KM-6 / P0-d / Спринт 1 §3.7] Дедуп мерджа «кандидаты + extended» (фиолетовый
 * путь filterAndFallback: candidates = [...candidates, ...chain.extended]).
 * Ключ — (filePath, lowercase heading), дословно тот же, что у полки
 * (shelfEntryKey) и mergeExtendedCandidates (ExtendedPass).
 *
 * Правила (спека):
 *   - выживающий — best-score-wins: после KC-2 обе партии нормализованы в
 *     единую шкалу [0.01, 100] — сравнение осмысленно (до фикта
 *     конкатенация без дедупа давала видимые дубли глав при
 *     deferredExtendedPass=OFF + deep);
 *   - mapRescuePages дубликата переносится выжившему, если у того их нет
 *     (page-focus при переключении главы не теряется — паттерн
 *     mergeExtendedCandidates);
 *   - порядок: выживший занимает позицию ПЕРВОГО вхождения пары (стабильность
 *     для последующих сортировок).
 *
 * ЧИСТАЯ по структуре: массив-результат новый; объекты-кандидаты не
 * клонируются (перенос mapRescuePages мутирует выжившего — тот же паттерн,
 * что у mergeExtendedCandidates).
 */
type DedupEvidence = {
    retrievalQuality?: { status?: string };
    originalBodyEvidence?: { status?: string; current?: () => boolean };
    resolvedPageProof?: { current?: () => boolean };
    chapterEvidence?: unknown;
    queryEvidence?: unknown;
    mapRescuePages?: unknown[];
};

function dedupEvidenceRank(candidate: DedupEvidence): number {
    if (candidate.originalBodyEvidence?.status === 'confirmed' && candidate.originalBodyEvidence.current?.() === true) return 5;
    if (candidate.resolvedPageProof?.current?.() === true
        || (candidate.chapterEvidence as { verified?: boolean } | undefined)?.verified === true) return 4;
    if (candidate.retrievalQuality?.status === 'direct') return 3;
    if (candidate.retrievalQuality?.status === 'partial') return 2;
    if (candidate.retrievalQuality?.status === 'incidental') return 1;
    return 0;
}

export function dedupCandidatesByShelfKey<T extends { filePath: string; heading: string; headingRaw?: string; score: number } & DedupEvidence>(
    candidates: readonly T[],
): T[] {
    if (!candidates || candidates.length <= 1) return [...(candidates as T[])];
    const out: T[] = [];
    const keyToIndex = new Map<string, number>();
    for (const c of candidates) {
        const key = resultKey(c.filePath, String(c.heading ?? ''), c.headingRaw);
        const idx = keyToIndex.get(key);
        if (idx === undefined) {
            keyToIndex.set(key, out.length);
            out.push(c);
            continue;
        }
        const survivor = out[idx];
        const cScore = Number.isFinite(c.score) ? c.score : -Infinity;
        const sScore = Number.isFinite(survivor.score) ? survivor.score : -Infinity;
        // Deduplication must not erase a stronger source proof simply because
        // another producer emitted a larger generic score.
        const cEvidence = dedupEvidenceRank(c);
        const sEvidence = dedupEvidenceRank(survivor);
        const cWins = cEvidence !== sEvidence ? cEvidence > sEvidence : cScore > sScore;
        const loser = cWins ? survivor : c;
        const winner = cWins ? c : survivor;
        out[idx] = winner;
        // Page hints are advisory and can be merged for this identical shelf
        // key. Proof objects stay with their originating candidate: their
        // freshness and page identity may differ even when headings collide.
        if (!winner.mapRescuePages?.length && loser.mapRescuePages?.length)
            Object.assign(winner, { mapRescuePages: [...loser.mapRescuePages] });
    }
    return out;
}

/**
 * [Ф3 / III.4.5] Ранжирующая верификация кандидата расширенного пасса —
 * ЗАМЕНА бинарного reject'а и прежней формулы 50+30p+15b (Док. 5, I.3.3;
 * [FIX P3-1 / OVERHAUL] док-синхронизация: актуальная формула ниже —
 * 40 + 25p + 20·present + 3·min(pages,5), прежние «50+30p+15b»-цитаты
 * в трёх файлах врали).
 *
 *   score = 40 + 25 × parentCombinationCount      — сколько parents в heading/chain
 *         + 20 × (bodyMainPresent ? 1 : 0)        — main-термин в границах главы
 *         + 3  × min(bodyMainPages, 5)            — широта присутствия (с насыщением)
 *
 * Свойства:
 *   - кандидат БЕЗ body-подтверждения не отбрасывается (ранжирующая, не
 *     бинарная верификация — B4: слабые parent-кандидаты не вытесняют
 *     body-находки, но и не возглавляют полку);
 *   - шкала ~40-150 — сопоставима с mid-tier каскада ДО нормализации
 *     collectCoverageFilter (лучший = 100 после);
 *   - в Ф5 компоненты уходят в L0-ключ (parentCombination) и inChapterScore
 *     (bodyMainPresent/Pages) — эта формула переходная.
 *
 * @param parentCombinationCount  Разных parents в heading/chain (≥threshold).
 * @param bodyMainPresent         Main-термин найден в окне глава±1.
 * @param bodyMainPages           Страниц с main-термином в окне.
 */
export function extendedPassVerificationScore(
    parentCombinationCount: number,
    bodyMainPresent: boolean,
    bodyMainPages: number,
): number {
    return 40
        + 25 * Math.max(0, parentCombinationCount)
        + (bodyMainPresent ? 20 : 0)
        + 3 * Math.min(Math.max(0, bodyMainPages), 5);
}

// ── [Ф5 / pyramidVerification — Док. 5, III.6 + I.3.2] Пирамида L0–L3 ────────

/**
 * [Ф5 / I.3.2] inChapterScore — присутствие + сочетание + notInHeading
 * концептов в границах главы (глава±1). ЗАМЕНЯЕТ bodyMatchBonus (×1.5 за
 * 6+ страниц — награда за широту разброса) в единой формуле.
 *
 *   inChapterScore = 1
 *     + λ · Σᵢ IDF_file(cᵢ) · present(cᵢ)        // E1: редкость (IDF уже написан — BodySearchScoring)
 *     + μ · coPage                                  // E3: «сочетание всех слов» на одной странице
 *     + ν · Σᵢ IDF_file(cᵢ) · ¬inHeading(cᵢ)       // E4: приоритет отсутствующим в heading
 *
 * Правило композиции двух «ИЛИ»-схем (противоречие №2 раунда 2, разрешение E4):
 * вес концепта = IDF × (не в heading ? k₁ : k₂), k₁>k₂ — «приоритет отсутствующим
 * в heading» применяется только к концептам с осмысленным IDF.
 *
 * Чистая функция; IDF-веса и presence считаются вызывающим (L1 по termPages).
 * Непроверенные кандидаты: вызывающий НЕ вызывает эту функцию и оставляет
 * множитель 1.0 + метку unverified (I.3.2: «непроверенным — 1.0 + метка»).
 *
 * @param presence   Per-concept: { idf, present, inHeading }.
 * @param coPage     Все концепты встретились на одной общей странице (termPages-
 *                   пересечение; аппроксимация coPageBonus=1/(1+minSpan/1000) —
 *                   точный minSpan требует загрузки страниц, L2-данные).
 * @param lambda λ   Вес presence-IDF (searchEngine.inChapterLambda, старт 0.6).
 * @param mu     μ   Вес co-page (inChapterMu, старт 0.3).
 * @param nu     ν   Вес notInHeading (inChapterNu, старт 0.2).
 */
export interface InChapterPresenceEntry {
    /**
     * IDF_file концепта (нормировка на максимум df=1 → (0,1], F4-фикс).
     * [S2/B-9 doc-drift] idfApprox (df неизвестен) — ФИКСИРОВАННАЯ 0.95
     * (idfFile(dfc=0)), а не 0.5: комментарий дрейфовал со старой шкалы.
     */
    idf: number;
    /** Присутствует в окне глава±1 (L1 по termPages). */
    present: boolean;
    /** Концепт уже найден в heading/chain (для ν-компоненты E4). */
    inHeading: boolean;
}

export function computeInChapterScore(
    presence: ReadonlyArray<InChapterPresenceEntry>,
    coPage: boolean,
    lambda: number,
    mu: number,
    nu: number,
): number {
    let presenceSum = 0;
    let notInHeadingSum = 0;
    for (const p of presence) {
        if (!p.present) continue;
        presenceSum += p.idf;
        if (!p.inHeading) notInHeadingSum += p.idf;
    }
    return 1
        + lambda * presenceSum
        + mu * (coPage ? 1 : 0)
        + nu * notInHeadingSum;
}

/**
 * [Ф5 / III.6.2 — IDF_file] BM25-IDF по файлу (BodySearchScoring:249-310
 * семантика, без загрузки текстов): log((N − df + 0.5)/(df + 0.5) + 1),
 * нормированный на теоретический максимум (df=1) → (0, 1].
 * N — НАБЛЮДАЕМЫЕ страницы (R5-митигация: частичные переводы не искажают IDF;
 * полное число страниц используется только для kind — Ф2).
 * df = 0 (терм не в индексе) → фиксированная умеренная редкость 0.95
 * (не даём ненаблюдаемому терму доминировать).
 *
 * [F4 FIX / ВОЛНА 3] Кап 0.95 на всю шкалу ЗАМЕНЁН нормировкой: раньше
 * `Math.min(0.95, idf)` делал идентичным вес для всех df ≤ ~38% страниц
 * (N=200: df=1 и df=77 — оба 0.95) — «редкость» вырождалась в счётчик
 * концептов. Теперь: idf_df / idf_df=1 — порядок внутри шкалы различает
 * редкие и частые термы, а ВЕЛИЧИНЫ остаются в привычной полосе (≤1.0,
 * df=0 — прежние 0.95): калибровка λ/μ/ν (0.6/0.3/0.2) сохранена, оба
 * потребителя (computeInChapterScore и emergencyIdfRerank
 * BodyContour:618) меняются согласованно. Вариант «снять кап совсем» —
 * отдельная перекалибровка (ВП-1), здесь не делается.
 */
export function idfFile(df: number, totalPages: number): number {
    const N = Math.max(1, totalPages);
    const dfc = Math.max(0, df);
    if (dfc === 0) return 0.95; // ненаблюдаемый терм — фиксированная умеренная редкость
    // [F4 FIX] Нормировка на теоретический максимум df=1:
    // idf(1) = log((N − 1 + 0.5)/(1 + 0.5) + 1) = log((N − 0.5)/1.5 + 1).
    // (В плане §B.3 стояло (N + 0.5) — арифметическая неточность: давало
    // idf(1) = 0.999 ≠ 1.0 и ломало монотонность df=0→df=1. Здесь — точный
    // максимум: df=1 → ровно 1.0, df=0 (константа 0.95) ниже редчайшего
    // наблюдаемого, кривая df≥1 монотонно убывает.)
    const idf = Math.log((N - dfc + 0.5) / (dfc + 0.5) + 1);
    const maxIdf = Math.log((N - 0.5) / 1.5 + 1); // df=1 — теоретический максимум
    return Math.max(0, idf / maxIdf);
}

/**
 * [Ф5 / III.6.6 — verified-first] Кандидат с вычисленным inChapterScore
 * ранжируется выше РАВНОГО непроверенного (метка unverified — Dok. 04 Блок I,
 * решение (а): verified-пул выше при прочих равных).
 * Встроено в candidateOrderComparator как tie-break ПОСЛЕ score/coverage:
 * флаг OFF → поле undefined у всех → порядок идентичен базовой линии.
 */
export function candidateOrderComparatorV2(
    a: { score: number; matchedConceptCount?: number; noteName?: string; inChapterVerified?: boolean },
    b: { score: number; matchedConceptCount?: number; noteName?: string; inChapterVerified?: boolean },
): number {
    return (b.score - a.score)
        || ((b.matchedConceptCount ?? 0) - (a.matchedConceptCount ?? 0))
        || ((b.inChapterVerified === true ? 1 : 0) - (a.inChapterVerified === true ? 1 : 0))
        || String(a.noteName ?? '').localeCompare(String(b.noteName ?? ''));
}

// ── [Ф7 / anchorSignals + priorityTags — Док. 5, III.8] ──────────────────────

/** [Ф7 / H1+H2] Дефолтная строка имён приоритетных тегов (UI-плейсхолдер + settings default). */
export const PRIORITY_TAG_NAMES_DEFAULT = 'приоритет, priority';

/** [Ф7 / H1+H2] Теги приоритета (frontmatter книги / строка заголовка) — ДЕФОЛТ-набор. */
export const PRIORITY_TAG_NAMES: ReadonlySet<string> = new Set(
    PRIORITY_TAG_NAMES_DEFAULT.split(',').map(t => t.trim().toLowerCase()),
);

/**
 * [PRIORITY-V2 / запрос пользователя 2026-09-11] Дефолт множителя приоритетного
 * тега. Прежде значение ×1.25 было ЗАХАРДКОЖЕНО в computePriorityTagBoost;
 * теперь буст настраивается (settings.priorityTagBoost, слайдер 1.0–3.0),
 * а кап — settings searchEngine.priorityTagCap (дефолт 3.0; [FIX P3-3] док-синхрон).
 */
export const PRIORITY_TAG_BOOST_DEFAULT = 1.25;

// Кеш резолва имён тегов: строка-ключ сравнивается по ссылке/значению —
// резолв на каждый кандидат (сотни за gather) не парсит строку заново.
let _priorityNamesCache: { raw: string | string[] | undefined; set: ReadonlySet<string> } | null = null;

/**
 * [PRIORITY-V2] Резолв имён приоритетных тегов из настроек.
 *
 * settings.priorityTagNames — строка «через запятую» (UI: текстовое поле) или
 * массив. Регистронезависимо, '#' префикс срезается, пустые элементы
 * отбрасываются. Некорректное/пустое значение → дефолт {приоритет, priority}.
 *
 * @param custom значение settings.priorityTagNames (undefined = дефолт)
 * @returns ReadonlySet нижних регистров имён тегов
 */
export function resolvePriorityTagNames(custom?: string | string[]): ReadonlySet<string> {
    if (_priorityNamesCache && _priorityNamesCache.raw === custom) {
        return _priorityNamesCache.set;
    }
    let names: string[] = [];
    if (typeof custom === 'string') {
        names = custom
            .split(/[,;]\s*/)
            .map(t => t.trim().toLowerCase().replace(/^#/, ''))
            .filter(t => t.length > 0);
    } else if (Array.isArray(custom)) {
        names = custom
            .map(t => String(t).trim().toLowerCase().replace(/^#/, ''))
            .filter(t => t.length > 0);
    }
    const set: ReadonlySet<string> = names.length > 0 ? new Set(names) : PRIORITY_TAG_NAMES;
    _priorityNamesCache = { raw: custom, set };
    return set;
}

/**
 * [Ф7 / H1] Тег #приоритет в frontmatter outline-заметки книги.
 * bookTags — уже прочитанные теги (readTagsByPath); проверка по каноническим
 * именам (RU/EN), регистронезависимо.
 *
 * [PRIORITY-V2] Опциональный names — резолв из settings.priorityTagNames
 * (resolvePriorityTagNames); отсутствует → дефолт-набор PRIORITY_TAG_NAMES.
 */
export function hasPriorityTag(bookTags: string[], names?: ReadonlySet<string>): boolean {
    if (!bookTags || bookTags.length === 0) return false;
    const priorityNames = names ?? PRIORITY_TAG_NAMES;
    return bookTags.some(t => priorityNames.has(String(t).toLowerCase().split('/')[0]));
}

/**
 * [Ф7 / H2] Маркер приоритета в строке заголовка:
 * `## Пойкилоцитоз [[Hema.pdf#page=412]] #приоритет`.
 * ЕДИНЫЙ парсер для всех трёх точек (heading-матч, скан расширенного пасса,
 * shelf-резолв) — анти-рассинхрон R8.
 *
 * [PRIORITY-V2] Опциональный names — резолв из settings.priorityTagNames.
 */
export function hasPriorityMarkerInHeading(heading: string, names?: ReadonlySet<string>): boolean {
    if (!heading) return false;
    const priorityNames = names ?? PRIORITY_TAG_NAMES;
    // #тег — до пробела/конца строки; викилинки [[X#page=N]] не матчатся:
    // их внутренние '#page…' отфильтрованы (тег обязан быть известным именем).
    const m = heading.match(/#([^\s#\]\[]+)/g);
    if (!m) return false;
    for (const raw of m) {
        const tag = raw.slice(1).toLowerCase();
        if (priorityNames.has(tag)) return true;
    }
    return false;
}

/**
 * [Ф7 / D5 + PRIORITY-V2] priorityTagBoost: настраиваемый множитель с потолком.
 *
 * Буст задаётся settings.priorityTagBoost (дефолт PRIORITY_TAG_BOOST_DEFAULT
 * ×1.25 — прежнее захардкоженное значение) и клэмпится СВЕРХУ капом
 * searchEngine.priorityTagCap (дефолт 3.0, диапазон 1–3; [FIX P3-3] док-синхрон).
 * Снизу — не ниже 1.0 (приоритет не должен превращаться в штраф).
 * Ручной приоритет — «приоритет рассмотрения» (bypass L0 + множитель), НЕ
 * доминирование над вычислимой релевантностью (разрешение противоречия №8:
 * тег ×1.5 на слабом кандидате не обгоняет сильного без тега).
 */
export function computePriorityTagBoost(
    hasTag: boolean,
    boost: number = PRIORITY_TAG_BOOST_DEFAULT,
    cap: number = 2.0,
): number {
    if (!hasTag) return 1.0;
    const b = (typeof boost === 'number' && Number.isFinite(boost)) ? boost : PRIORITY_TAG_BOOST_DEFAULT;
    const c = (typeof cap === 'number' && Number.isFinite(cap)) ? cap : 2.0;
    return Math.max(1.0, Math.min(b, c));
}

/**
 * [Ф7 / A2+A3] Якорный вклад в bookFactor — ОТДЕЛЬНЫЙ множитель со своим
 * капом (anchorBoostCap, default 1.25):
 *   A2 — теги активной (якорной) заметки ∩ теги книги (тематическое совпадение);
 *   A3 — исходящие [[Book.pdf]]-ссылки якоря, ведущие в эту книгу.
 * bookPrior (упомянутая заметка) уже ограничен wBook — якорный вклад НЕ
 * складывается с ним нелинейно (R1: двойной сигнал), а множится с потолком.
 */
export function computeAnchorBoost(
    anchorTags: string[] | null,
    anchorOutlinks: string[] | null,
    bookTags: string[],
    bookFilePath: string,
    bookLinktext: string | undefined,
    cap: number,
): number {
    if (!anchorTags?.length && !anchorOutlinks?.length) return 1.0;
    let score = 0;
    // A2: пересечение тегов (sharedDepth > 0 — та же семантика, что computeBookPrior).
    if (anchorTags?.length && bookTags.length > 0) {
        for (const at of anchorTags) {
            const atSeg = at.split('/');
            if (STOP_ROOTS.has(atSeg[0])) continue;
            for (const bt of bookTags) {
                if (sharedDepth(atSeg, bt.split('/')) > 0) { score += 0.15; break; }
            }
        }
    }
    // A3: outlink якоря ведёт в эту книгу (pdf-линк или имя книги).
    if (anchorOutlinks?.length) {
        const fp = (bookFilePath || '').toLowerCase();
        const lt = (bookLinktext || '').toLowerCase();
        const bn = fp.split('/').pop()?.replace(/\.md$/, '') ?? '';
        for (const link of anchorOutlinks) {
            const l = (link || '').toLowerCase();
            if ((l && fp && (fp.includes(l.replace(/\.pdf$/, '')) || l.includes(bn)))
                || (l && lt && (lt.includes(l.replace(/\.pdf$/, '')) || l.includes(lt.replace(/\.pdf$/, ''))))) {
                score += 0.25;
                break;
            }
        }
    }
    if (score <= 0) return 1.0;
    return Math.min(cap, 1 + score);
}

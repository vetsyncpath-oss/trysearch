// ============================================================================
//  ChatViewEnrich.ts
//
//  Pure parser for the unified enrich flow. Extracted from ChatView.ts
//  so it can be unit-tested without instantiating the full ChatView.
//
//  Contents:
//    - parseEnrichProposal(response, ontology) — robust JSON extraction
//      (code-block → balanced braces → greedy regex → loose parse →
//      field-by-field), then structural re-classification of tags via
//      OntologyService and key normalisation via property aliases.
//
//  This module imports `extractBalancedJson` and `extractFieldsManually`
//  from ChatViewCitations.ts — those were previously class methods on
//  ChatView (`this.extractBalancedJson`, `this.extractFieldsManually`).
// ============================================================================

import type {
    EnrichProposal,
    EnrichTagProposal,
    EnrichPropertyProposal,
    ApprovedEnrich,
} from '../enrich/EnrichTypes';
import { extractBalancedJson, extractFieldsManually } from '../ChatViewCitations';
import type { App, TFile } from 'obsidian';

// ---------------------------------------------------------------------------
//  applyApprovedEnrich — extracted from EnrichFlow inline closure (P1-10)
//  Pure testable function for applying approved tags + properties via processFrontMatter.
// ---------------------------------------------------------------------------

/**
 * [P1-10] Apply approved enrich changes to note frontmatter.
 *
 * Extracted from EnrichFlow.runEnrich inline closure — now unit-testable.
 *
 * Tags: MERGE (preserve existing casing, dedup by lowercase key).
 * Properties: arrays MERGE (dedup via Set), scalars ADD-if-absent.
 *
 * @param app Obsidian App instance (for fileManager.processFrontMatter)
 * @param noteFile Target TFile
 * @param approved ApprovedEnrich from modal or auto-apply
 */
export async function applyApprovedEnrich(
    app: App,
    noteFile: TFile,
    approved: ApprovedEnrich,
): Promise<void> {
    await app.fileManager.processFrontMatter(noteFile, (fm: any) => {
        // ─── Tags: MERGE (preserve existing casing) ───
        if (approved.tags.length > 0) {
            const existing: string[] = Array.isArray(fm.tags)
                ? fm.tags.map(String)
                : (typeof fm.tags === 'string' ? [fm.tags] : []);

            const tagMap = new Map<string, string>();
            for (const t of existing) {
                const key = t.toLowerCase();
                if (!tagMap.has(key)) tagMap.set(key, t);
            }
            for (const t of approved.tags) {
                const key = t.toLowerCase();
                if (!tagMap.has(key)) tagMap.set(key, t);
            }
            fm.tags = Array.from(tagMap.values());
        }

        // ─── Properties: arrays MERGE, scalars ADD-if-absent ───
        for (const [k, v] of Object.entries(approved.properties)) {
            if (k === 'tags' || k === 'aliases') continue;
            if (Array.isArray(v)) {
                if (Array.isArray(fm[k])) {
                    fm[k] = Array.from(new Set([
                        ...fm[k].map((x: any) => String(x)),
                        ...v.map((x: any) => String(x)),
                    ]));
                } else if (fm[k] === undefined || fm[k] === null) {
                    fm[k] = v;
                }
            } else if (fm[k] === undefined || fm[k] === null) {
                fm[k] = v;
            }
        }
    });
}

// ---------------------------------------------------------------------------
//  parseEnrichProposal
// ---------------------------------------------------------------------------

/**
 * [ENRICH] Парсер ответа LLM с структурной пере-классификацией тегов.
 *
 * LLM может ошибаться в поле "classification" — мы переопределяем её
 * через OntologyService (проверка по tagIndex/axes).
 *
 * Также нормализуем property keys через aliases (consolidated properties).
 *
 * [FIX] Robust JSON extraction:
 *   1. ```json ... ``` code block (preferred)
 *   2. ``` ... ``` (any code block)
 *   3. Balanced brace matching (largest valid {...} block)
 *   4. Greedy regex fallback
 *   5. Loose parse (single quotes, trailing commas, unquoted keys)
 *   6. Field-by-field extraction as last resort
 *
 * Pure: takes `response` and `ontology` as parameters (no `this.*` access).
 */

/**
 * [ENR-P0-1 FIX] Safe JSON normalization with string-context awareness.
 *
 * Iterates char-by-char, tracking whether we're inside a string value.
 * Only applies fixes (single→double quotes, trailing commas, unquoted keys)
 * OUTSIDE of string values — preventing corruption of strings containing
 * patterns like `word:` or `,`.
 *
 * Fixes applied:
 *   1. Single quotes → double quotes (outside strings only)
 *   2. Trailing commas before } or ] (outside strings only)
 *   3. Unquoted keys → quoted keys (outside strings only)
 */
function safeNormalizeJson(raw: string): string {
    // [P2-9] Normalize Unicode curly quotes to straight quotes BEFORE processing.
    // LLMs (especially with Russian output) may return « », ‘ ’, „ " — these
    // are NOT valid JSON delimiters and cause parse failures.
    let input = raw
        .replace(/[\u201C\u201D\u201E\u201F]/g, '"')  // " " „ " → "
        .replace(/[\u2018\u2019\u201A\u201B]/g, "'")  // ' ' ‚ ‛ → '
        .replace(/\u00AB/g, '"').replace(/\u00BB/g, '"'); // « » → "

    let result = '';
    let inString = false;
    let stringChar = '';
    let escape = false;

    for (let i = 0; i < input.length; i++) {
        const ch = input[i];

        // Handle escape sequences inside strings
        if (escape) {
            result += ch;
            escape = false;
            continue;
        }
        if (ch === '\\' && inString) {
            result += ch;
            escape = true;
            continue;
        }

        // Track string boundaries
        if ((ch === '"' || ch === "'") && !inString) {
            inString = true;
            stringChar = ch;
            result += '"';
            continue;
        }
        if (ch === stringChar && inString) {
            inString = false;
            stringChar = '';
            result += '"';
            continue;
        }

        if (inString) {
            result += ch;
            continue;
        }

        // Outside string — apply fixes

        // Trailing comma before } or ]
        if (ch === ',') {
            let j = i + 1;
            while (j < input.length && /\s/.test(input[j])) j++;
            if (j < input.length && (input[j] === '}' || input[j] === ']')) {
                continue;
            }
            result += ch;
            continue;
        }

        // Unquoted keys: after { or , (allowing whitespace), if we see \w+:
        if (ch === '{' || ch === ',') {
            result += ch;
            let j = i + 1;
            while (j < input.length && /\s/.test(input[j])) j++;
            if (j < input.length && input[j] === '"') {
                result += input.slice(i + 1, j);
                i = j - 1;
                continue;
            }
            let keyEnd = j;
            while (keyEnd < input.length && /\w/.test(input[keyEnd])) keyEnd++;
            if (keyEnd > j) {
                let k = keyEnd;
                while (k < input.length && /\s/.test(input[k])) k++;
                if (k < input.length && input[k] === ':') {
                    result += input.slice(i + 1, j);
                    result += '"' + input.slice(j, keyEnd) + '"';
                    result += input.slice(keyEnd, k + 1);
                    i = k;
                    continue;
                }
            }
            result += input.slice(i + 1, j);
            i = j - 1;
            continue;
        }

        result += ch;
    }

    return result;
}

export function parseEnrichProposal(
    response: string,
    ontology: any,
): EnrichProposal | null {
    const raw = (response || '').trim();
    if (!raw) {
        console.warn('[enrich] Empty response from LLM');
        return null;
    }

    // [FIX] Стратегия 1: ```json ... ``` code block
    let jsonStr: string | null = null;
    const codeBlockMatch = raw.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/i);
    if (codeBlockMatch) {
        jsonStr = codeBlockMatch[1].trim();
    }

    // [FIX] Стратегия 2: balanced brace matching — найти валидный {...} блок
    if (!jsonStr) {
        jsonStr = extractBalancedJson(raw);
    }

    // [FIX] Стратегия 3: greedy regex fallback
    if (!jsonStr) {
        const greedyMatch = raw.match(/\{[\s\S]*\}/);
        if (greedyMatch) jsonStr = greedyMatch[0];
    }

    if (!jsonStr) {
        console.warn('[enrich] No JSON found in response. Raw (first 2000 chars):', raw.slice(0, 2000));
        return null;
    }

    // [FIX] Стратегия парсинга: strict → loose → field extraction
    let parsed: any = null;

    // strict JSON.parse
    try {
        parsed = JSON.parse(jsonStr);
    } catch (e1) {
        // [ENR-P0-1 FIX] loose parse with string-context awareness.
        // Previous regex-based fix `([{,]\s*)(\w+)\s*:` didn't track string
        // context — it corrupted string values containing `word:` patterns
        // (e.g., {"summary": "the value is key: foo"} → broken JSON).
        // Now we iterate char-by-char, only applying fixes outside strings.
        try {
            const fixed = safeNormalizeJson(jsonStr);
            parsed = JSON.parse(fixed);
        } catch (e2) {
            // [FIX] Стратегия field-by-field extraction — последнее средство
            parsed = extractFieldsManually(jsonStr);
            if (!parsed) {
                console.warn('[enrich] Failed to parse JSON. Raw (first 2000 chars):', raw.slice(0, 2000));
                console.warn('[enrich] Extracted JSON string (first 2000 chars):', jsonStr.slice(0, 2000));
                return null;
            }
        }
    }

    if (!parsed || typeof parsed !== 'object') {
        console.warn('[enrich] Parsed is not object. Raw (first 1000 chars):', raw.slice(0, 1000));
        return null;
    }

    // ─── Properties: нормализация ключей через aliases ───
    const knownPropsLower = new Map<string, any>();
    for (const p of (ontology.properties || [])) {
        knownPropsLower.set(p.key.toLowerCase(), p);
        for (const alias of (p.aliases || [])) {
            knownPropsLower.set(alias.toLowerCase(), p);
        }
    }

    const properties: EnrichPropertyProposal[] = (Array.isArray(parsed.properties) ? parsed.properties : [])
        .filter((p: any) => p && typeof p.key === 'string')
        .map((p: any) => {
            const canonical = knownPropsLower.get(String(p.key).toLowerCase().trim());
            const key = canonical?.key ?? String(p.key).trim();
            const value = Array.isArray(p.value)
                ? p.value.map((v: any) => String(v).trim()).filter(Boolean)
                : [String(p.value).trim()].filter(Boolean);
            return {
                key,
                value,
                confidence: typeof p.confidence === 'number' ? p.confidence : 0.5,
                evidence: String(p.evidence || '').slice(0, 250),
                isNewKey: !canonical,
            };
        })
        .filter(p => p.value.length > 0);

    // ─── Tags: структурная пере-классификация ───
    const tagIndex: Map<string, number> = ontology.tagIndex ?? new Map();
    const axes: any[] = ontology.axes ?? [];
    const axesRoots = new Set(axes.map((a: any) => a.root));

    const tags: EnrichTagProposal[] = (Array.isArray(parsed.tags) ? parsed.tags : [])
        .filter((t: any) => t && typeof t.path === 'string')
        .map((t: any) => {
            const path = String(t.path).toLowerCase().replace(/^#/, '').trim();
            const segments = path.split('/').filter(Boolean);
            const axis = segments[0] || '';

            let classification: 'existing' | 'new-leaf' | 'new-branch' | 'new-root';
            if (tagIndex.has(path)) {
                classification = 'existing';
            } else if (segments.length >= 2) {
                const parentPath = segments.slice(0, -1).join('/');
                if (tagIndex.has(parentPath)) {
                    classification = 'new-leaf';
                } else {
                    classification = axesRoots.has(axis) ? 'new-branch' : 'new-root';
                }
            } else {
                classification = axesRoots.has(axis) ? 'existing' : 'new-root';
            }

            return {
                path,
                classification,
                axis,
                confidence: typeof t.confidence === 'number' ? t.confidence : 0.5,
                evidence: String(t.evidence || '').slice(0, 250),
                newBranchRationale: classification === 'new-branch' || classification === 'new-root'
                    ? String(t.newBranchRationale || t.rationale || '') : undefined,
                nomenclature: classification !== 'existing'
                    ? String(t.nomenclature || '') : undefined,
            };
        });

    return {
        tags,
        properties,
        summary: String(parsed.summary || ''),
        skipped: parsed.skipped ? String(parsed.skipped) : undefined,
    };
}

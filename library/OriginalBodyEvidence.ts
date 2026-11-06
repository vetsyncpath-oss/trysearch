import { checkConceptsCoverage, extractBestSnippet, type Concept } from '../TextUtils';
import { isLikelyIndexPage, isLikelyReferences } from './BodySearchScoring';
import { scoreProximity, type ProximityScore } from './SearchProximity';

export interface OriginalBodyEvidence {
    status: 'confirmed' | 'not-found' | 'partial' | 'unavailable';
    from: number;
    to: number;
    perConcept: boolean[];
    pages: Array<{ page: number; snippet: string }>;
    /** Strength of the retained original-query evidence, not a parent match. */
    proximity?: ProximityScore;
    /** Spatial relation between the matching parent terms, when applicable. */
    parentProximity?: ProximityScore;
    /** Ephemeral guard for evidence held across awaits; omitted by JSON serialization. */
    current?: () => boolean;
}

/** Incremental chapter proof. Each attempted page is checked at most once. */
export class OriginalBodyVerifier {
    private attempted = new Set<number>();
    private perConcept: boolean[];
    private pages: OriginalBodyEvidence['pages'] = [];
    private loaded = 0;
    private evidenceIncomplete = false;

    constructor(private concepts: Concept[], private required: readonly number[],
        private from: number, private to: number, private excludeReferences = true) {
        this.perConcept = concepts.map(() => false);
    }

    has(page: number): boolean { return this.attempted.has(page); }
    get checkedPages(): number { return this.attempted.size; }
    get confirmed(): boolean {
        return this.required.length > 0 && this.required.every(i => this.perConcept[i] === true);
    }
    covers(idx: number): boolean { return this.perConcept[idx] === true; }

    private get proximityConcepts() {
        return this.required.map(i => this.concepts[i]).filter(Boolean).map((c, i) => ({
            source: String((c as Concept & { source?: string }).source ?? i),
            terms: c.terms, abbreviations: c.abbreviations,
        }));
    }

    get proximity(): ProximityScore {
        return scoreProximity('', '', this.proximityConcepts, {
            pages: this.pages.map(p => ({ page: p.page, text: p.snippet })),
            chapter: { from: this.from, to: this.to, verified: true },
        });
    }

    /** True only for usable chapter text (not a missing page, index or bibliography). */
    addPage(page: number, text: string | undefined): boolean {
        if (page < this.from || page > this.to || this.attempted.has(page)) return false;
        this.attempted.add(page);
        if (!text?.trim()) return false;
        this.loaded++;
        if (isLikelyIndexPage(text) || (this.excludeReferences && isLikelyReferences(text))) return false;
        const coverage = checkConceptsCoverage(text, this.concepts);
        const addsEvidence = this.required.some(i => coverage.perConcept[i] && !this.perConcept[i]);
        // Preserve the original telemetry/score coverage for non-required
        // concepts; only required proof must be backed by retained snippets.
        coverage.perConcept.forEach((present, i) => {
            if (!this.required.includes(i)) this.perConcept[i] ||= present;
        });
        // Already-covered concepts can occur in a stronger relationship on a
        // later page. Keep that page when its retained text improves proximity.
        const before = this.proximity;
        if (!addsEvidence && !this.required.some(i => coverage.perConcept[i])) return true;
        let snippet = extractBestSnippet(text, this.concepts, 800);
        for (const i of this.required) {
            if (!coverage.perConcept[i] || !this.concepts[i]
                || checkConceptsCoverage(snippet, [this.concepts[i]]).perConcept[0]) continue;
            let extra = extractBestSnippet(text, [this.concepts[i]], 800);
            if (!checkConceptsCoverage(extra, [this.concepts[i]]).perConcept[0]) {
                for (let start = 0; start < text.length; start += 400) {
                    const window = text.slice(start, start + 1200);
                    if (checkConceptsCoverage(window, [this.concepts[i]]).perConcept[0]) {
                        extra = window; break;
                    }
                }
            }
            if (extra && !snippet.includes(extra)) snippet += `\n\n${extra}`;
        }
        // A subsequent gate sees snippets, not the full page. Claim only the
        // evidence that is actually retained and re-verifiable there.
        const retained = checkConceptsCoverage(snippet, this.concepts);
        if (this.required.some(i => coverage.perConcept[i] && !retained.perConcept[i])) this.evidenceIncomplete = true;
        retained.perConcept.forEach((present, i) => { this.perConcept[i] ||= present; });
        const local = scoreProximity('', snippet, this.proximityConcepts, { pages: [{ page, text: snippet }] });
        if (addsEvidence || local.level > before.level ||
            (local.level > 0 && local.level === before.level && (local.span ?? Infinity) < (before.span ?? Infinity))) {
            this.pages.push({ page, snippet });
        }
        return true;
    }

    evidence(complete: boolean): OriginalBodyEvidence {
        return { status: this.confirmed ? 'confirmed' : this.loaded === 0 ? 'unavailable'
            : complete && !this.evidenceIncomplete && this.loaded === this.attempted.size ? 'not-found' : 'partial',
            from: this.from, to: this.to, perConcept: [...this.perConcept], pages: [...this.pages], proximity: this.proximity };
    }
}

/** Only original query concepts participate. Missing text never proves absence. */
export function verifyOriginalBody(
    texts: ReadonlyMap<number, string>, requested: readonly number[], concepts: Concept[],
    required: readonly number[], from: number, to: number, complete: boolean, excludeReferences = true,
): OriginalBodyEvidence {
    const verifier = new OriginalBodyVerifier(concepts, required, from, to, excludeReferences);
    for (const page of requested) {
        verifier.addPage(page, texts.get(page));
    }
    return verifier.evidence(complete);
}

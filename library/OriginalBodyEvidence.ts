import { checkConceptsCoverage, extractBestSnippet, type Concept } from '../TextUtils';
import { isLikelyIndexPage, isLikelyReferences } from './BodySearchScoring';

export interface OriginalBodyEvidence {
    status: 'confirmed' | 'not-found' | 'partial' | 'unavailable';
    from: number;
    to: number;
    perConcept: boolean[];
    pages: Array<{ page: number; snippet: string }>;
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

    addPage(page: number, text: string | undefined): void {
        if (page < this.from || page > this.to || this.attempted.has(page)) return;
        this.attempted.add(page);
        if (!text?.trim()) return;
        this.loaded++;
        if (isLikelyIndexPage(text) || (this.excludeReferences && isLikelyReferences(text))) return;
        const coverage = checkConceptsCoverage(text, this.concepts);
        const addsEvidence = this.required.some(i => coverage.perConcept[i] && !this.perConcept[i]);
        // Preserve the original telemetry/score coverage for non-required
        // concepts; only required proof must be backed by retained snippets.
        coverage.perConcept.forEach((present, i) => {
            if (!this.required.includes(i)) this.perConcept[i] ||= present;
        });
        if (!addsEvidence) return;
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
        this.pages.push({ page, snippet });
    }

    evidence(complete: boolean): OriginalBodyEvidence {
        return { status: this.confirmed ? 'confirmed' : this.loaded === 0 ? 'unavailable'
            : complete && !this.evidenceIncomplete && this.loaded === this.attempted.size ? 'not-found' : 'partial',
            from: this.from, to: this.to, perConcept: [...this.perConcept], pages: [...this.pages] };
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

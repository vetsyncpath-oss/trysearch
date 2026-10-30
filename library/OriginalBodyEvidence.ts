import { checkConceptsCoverage, extractBestSnippet, type Concept } from '../TextUtils';
import { isLikelyIndexPage, isLikelyReferences } from './BodySearchScoring';
import { UNCERTAIN_SECTION_NOTICE } from '../pdf/PdfDocumentModel';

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
    private rows = new Map<number, { mask: boolean[]; snippet: string }>();

    constructor(private concepts: Concept[], private required: readonly number[],
        private from: number, private to: number, private excludeReferences = true,
        private windowPages?: number) {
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
        if (!text?.trim() || text.includes(UNCERTAIN_SECTION_NOTICE)) return;
        this.loaded++;
        if (isLikelyIndexPage(text) || (this.excludeReferences && isLikelyReferences(text))) return;
        const coverage = checkConceptsCoverage(text, this.concepts);
        if (this.windowPages !== undefined) {
            this.rows.set(page, { mask: coverage.perConcept, snippet: extractBestSnippet(text, this.concepts, 800) });
            this.selectWindow();
            return;
        }
        const addsEvidence = this.required.some(i => coverage.perConcept[i] && !this.perConcept[i]);
        coverage.perConcept.forEach((present, i) => { this.perConcept[i] ||= present; });
        if (addsEvidence) this.pages.push({ page, snippet: extractBestSnippet(text, this.concepts, 800) });
    }

    /** Only readable consecutive pages may jointly establish a bounded query match. */
    private selectWindow(): void {
        const pages = [...this.rows.keys()].sort((a, b) => a - b);
        let best: { pages: number[]; mask: boolean[]; hard: number; count: number } | undefined;
        for (const start of pages) {
            const selected: number[] = [], mask = this.concepts.map(() => false);
            for (let page = start; page < start + this.windowPages! && this.rows.has(page); page++) {
                selected.push(page);
                this.rows.get(page)!.mask.forEach((yes, i) => { mask[i] ||= yes; });
                const hard = this.required.filter(i => mask[i]).length, count = mask.filter(Boolean).length;
                if (!best || hard > best.hard || (hard === best.hard && (count > best.count
                    || (count === best.count && selected.length < best.pages.length)))) {
                    best = { pages: [...selected], mask: [...mask], hard, count };
                }
            }
        }
        if (!best) return;
        this.perConcept = best.mask;
        this.pages = best.pages.filter(page => this.rows.get(page)!.mask.some(Boolean))
            .map(page => ({ page, snippet: this.rows.get(page)!.snippet }));
    }

    evidence(complete: boolean): OriginalBodyEvidence {
        return { status: this.confirmed ? 'confirmed' : this.loaded === 0 ? 'unavailable'
            : complete && this.loaded === this.attempted.size ? 'not-found' : 'partial',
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

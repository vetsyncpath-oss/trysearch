import { awaitSearch } from './SearchExecution';
import type { SearchExecution } from './SearchExecution';
import { checkConceptsCoverage, conceptPages, type Concept } from '../TextUtils';

export interface ChapterRange { from: number; to: number; title?: string; verified?: boolean; evidenceTo?: number; }
export type ChapterResolver = (pdfPath: string, page: number) => Promise<ChapterRange | null>;
export interface ChapterEvidence extends ChapterRange {
    perConcept: boolean[];
    matchedPageCount: number;
    coPageCount: number;
    bestPageScore: number;
    bestCdScore?: number;
    pages: Array<{ page: number; perConcept: boolean[]; snippet: string }>;
}
export interface ChapterSearchOptions {
    matchScope?: 'page' | 'chapter';
    resolveChapter?: ChapterResolver;
}
export function chapterBounds(range: ChapterRange | null | undefined, page: number): ChapterRange {
    const to = range?.evidenceTo ?? range?.to;
    return range && range.verified !== false && Number.isInteger(range.from) && Number.isInteger(to)
        && range.from >= 1 && range.from <= page && page <= to!
        ? { ...range, to: to! } : { from: page, to: page };
}
export interface ConceptPageEvidence { verified: boolean; perConceptPages: number[][]; }

/** Postings propose pages; only actual text can confirm a phrase or acronym. */
export function verifyConceptPageEvidence(
    postings: Map<string, number[]>, concepts: readonly Concept[],
    pages: ReadonlyMap<number, { ru: string; en: string }>, from: number, to: number,
): ConceptPageEvidence {
    const candidates = new Set(concepts.flatMap(c => conceptPages(postings, c.terms, from, to)));
    const perConceptPages = concepts.map(() => [] as number[]);
    let verified = true;
    for (const page of [...candidates].sort((a, b) => a - b)) {
        const text = pages.get(page);
        if (!text) { verified = false; continue; }
        const coverage = checkConceptsCoverage(`${text.ru}\n\n${text.en}`, [...concepts]);
        coverage.perConcept.forEach((present, i) => { if (present) perConceptPages[i].push(page); });
    }
    return { verified, perConceptPages };
}

interface PageMatch { pdfPath: string; transFilePath: string; page: number; perConcept?: boolean[]; score: number; cdScore?: number; snippet: string; chapterEvidence?: ChapterEvidence; }
/** Applied per file, before page/result caps. Never synthesizes page-level coverage. */
export async function collectChapterMatches<T extends PageMatch>(
    matches: T[], required: readonly number[], driver: number | undefined,
    resolve: ChapterResolver, execution?: SearchExecution,
): Promise<T[]> {
        execution?.check();
    const allPresent = (mask: readonly boolean[]) => required.length
        ? required.every(i => mask[i] === true) : mask.some(Boolean);
    const groups = new Map<string, { range: ChapterRange; anchor: T }>();
    const output: T[] = [];
    const anchors = driver !== undefined && required.includes(driver)
        ? matches.filter(m => m.perConcept?.[driver]) : [...matches];
    anchors.sort((a, b) => b.score - a.score || a.page - b.page);
    for (const anchor of anchors) {
        execution?.check();
        if (execution?.needsYield()) await execution.yield();

        if ([...groups.values()].some(g => g.anchor.transFilePath === anchor.transFilePath
            && g.range.from <= anchor.page && anchor.page <= g.range.to)) continue;
        let range: ChapterRange | null = null;
        try { range = await awaitSearch(execution, () => resolve(anchor.pdfPath, anchor.page)); } catch { execution?.check(); /* page fallback */ }
        const bounds = chapterBounds(range, anchor.page);
        groups.set(`${anchor.transFilePath}:${bounds.from}:${bounds.to}`, { range: bounds, anchor });
    }
    for (const { range, anchor } of groups.values()) {
        execution?.check();
        if (execution?.needsYield()) await execution.yield();

        const inChapter = matches.filter(m => m.transFilePath === anchor.transFilePath
            && m.page >= range.from && m.page <= range.to);
        const mask = Array.from({ length: anchor.perConcept?.length ?? 0 }, (_, i) =>
            inChapter.some(m => m.perConcept?.[i] === true));
        if (!allPresent(mask)) continue;
        // Minimal supporting set: retain the rare-term anchor, then cover missing requirements.
        const selected = [anchor];
        const covered = [...(anchor.perConcept ?? [])];
        for (const i of required) {
            execution?.check();
            if (execution?.needsYield()) await execution.yield();

            if (covered[i]) continue;
            const next = inChapter.filter(m => m.perConcept?.[i]).sort((a, b) =>
                (b.perConcept?.filter((yes, j) => yes && !covered[j]).length ?? 0)
                - (a.perConcept?.filter((yes, j) => yes && !covered[j]).length ?? 0)
                || Math.abs(a.page - anchor.page) - Math.abs(b.page - anchor.page))[0];
            if (next && !selected.includes(next)) {
                selected.push(next);
                next.perConcept?.forEach((yes, j) => { covered[j] ||= yes; });
            }
        }
        const bestPageScore = Math.max(...inChapter.map(m => m.score));
        const cdScores = inChapter.map(m => m.cdScore).filter((n): n is number => n !== undefined && Number.isFinite(n));
        output.push({ ...anchor, score: bestPageScore, chapterEvidence: {
            ...range, perConcept: covered,
            matchedPageCount: inChapter.filter(m => required.length
                ? required.some(i => m.perConcept?.[i]) : m.perConcept?.some(Boolean)).length,
            coPageCount: inChapter.filter(m => allPresent(m.perConcept ?? [])).length,
            bestPageScore,
            bestCdScore: cdScores.length ? Math.max(...cdScores) : undefined,
            pages: selected.sort((a, b) => a.page - b.page).map(m => ({
                page: m.page, perConcept: [...(m.perConcept ?? [])], snippet: m.snippet,
            })),
        } });
    }
    return output;
}

/** Rare-first expansion: inspect common-term candidates only inside driver chapters. */
export async function chapterCandidatePages(
    pdfPath: string, driverPages: Iterable<number>, candidatePages: Iterable<number>, resolve: ChapterResolver, execution?: SearchExecution,
): Promise<Set<number>> {
        execution?.check();
    const ranges: ChapterRange[] = [];
    for (const page of driverPages) {
        execution?.check();
        if (execution?.needsYield()) await execution.yield();

        if (ranges.some(r => r.from <= page && page <= r.to)) continue;
        let range: ChapterRange | null = null;
        try { range = await awaitSearch(execution, () => resolve(pdfPath, page)); } catch { execution?.check(); /* unknown boundaries: page only */ }
        ranges.push(chapterBounds(range, page));
    }
    return new Set([...candidatePages].filter(p => ranges.some(r => r.from <= p && p <= r.to)));
}

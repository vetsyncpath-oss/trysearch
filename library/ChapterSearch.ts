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
    /** Page identities allow independently searched lanes to merge counts. */
    matchedPageNumbers?: number[];
    coPageNumbers?: number[];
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
    resolve: ChapterResolver, execution?: SearchExecution, recordPageNumbers = false,
): Promise<T[]> {
        execution?.check();
    const allPresent = (mask: readonly boolean[]) => required.length
        ? required.every(i => mask[i] === true) : mask.some(Boolean);
    const groups = new Map<string, { range: ChapterRange; anchor: T }>();
    const rangesByFile = new Map<string, ChapterRange[]>();
    const matchesByFile = new Map<string, T[]>();
    for (const match of matches) {
        const rows = matchesByFile.get(match.transFilePath);
        if (rows) rows.push(match);
        else matchesByFile.set(match.transFilePath, [match]);
    }
    for (const rows of matchesByFile.values()) rows.sort((a, b) => a.page - b.page);
    const output: T[] = [];
    const anchors = driver !== undefined && required.includes(driver)
        ? matches.filter(m => m.perConcept?.[driver]) : [...matches];
    anchors.sort((a, b) => b.score - a.score || a.page - b.page);
    for (const anchor of anchors) {
        execution?.check();
        if (execution?.needsYield()) await execution.yield();

        if (groups.has(`${anchor.transFilePath}:${anchor.page}:${anchor.page}`)) continue;
        if (rangesByFile.get(anchor.transFilePath)?.some(r => r.from <= anchor.page && anchor.page <= r.to)) continue;
        let range: ChapterRange | null = null;
        try { range = await awaitSearch(execution, () => resolve(anchor.pdfPath, anchor.page)); } catch { execution?.check(); /* page fallback */ }
        const bounds = chapterBounds(range, anchor.page);
        if (bounds.from !== bounds.to) {
            const ranges = rangesByFile.get(anchor.transFilePath);
            if (ranges) ranges.push(bounds);
            else rangesByFile.set(anchor.transFilePath, [bounds]);
        }
        groups.set(`${anchor.transFilePath}:${bounds.from}:${bounds.to}`, { range: bounds, anchor });
    }
    for (const { range, anchor: originalAnchor } of groups.values()) {
        execution?.check();
        if (execution?.needsYield()) await execution.yield();

        const rows = matchesByFile.get(originalAnchor.transFilePath)!;
        let lo = 0, hi = rows.length;
        while (lo < hi) {
            const mid = lo + Math.floor((hi - lo) / 2);
            if (rows[mid].page < range.from) lo = mid + 1;
            else hi = mid;
        }
        let end = lo;
        while (end < rows.length && rows[end].page <= range.to) end++;
        const inChapter = rows.slice(lo, end);
        const mask = Array.from({ length: originalAnchor.perConcept?.length ?? 0 }, (_, i) =>
            inChapter.some(m => m.perConcept?.[i] === true));
        if (!allPresent(mask)) continue;
        // Find the smallest page interval covering every required concept. The
        // highest-scoring driver page alone can be far from the best evidence.
        const indices = [...new Set(required)];
        const counts = new Map<number, number>();
        let left = 0, bestLeft = 0, bestRight = inChapter.length - 1, bestWidth = Infinity, bestScore = -Infinity;
        for (let right = 0; right < inChapter.length && indices.length; right++) {
            execution?.check();
            if (execution?.needsYield()) await execution.yield();
            for (const i of indices) if (inChapter[right].perConcept?.[i]) counts.set(i, (counts.get(i) ?? 0) + 1);
            while (counts.size === indices.length && left <= right) {
                const width = inChapter[right].page - inChapter[left].page;
                const score = inChapter[left].score + inChapter[right].score;
                if (width < bestWidth || (width === bestWidth && score > bestScore)) {
                    bestLeft = left; bestRight = right; bestWidth = width; bestScore = score;
                }
                for (const i of indices) if (inChapter[left].perConcept?.[i]) {
                    const n = (counts.get(i) ?? 0) - 1;
                    if (n) counts.set(i, n); else counts.delete(i);
                }
                left++;
            }
        }
        const window = inChapter.slice(bestLeft, bestRight + 1);
        const driverAnchors = driver !== undefined && required.includes(driver)
            ? window.filter(m => m.perConcept?.[driver]) : window;
        const anchor = driverAnchors.slice().sort((a, b) => b.score - a.score || a.page - b.page)[0] ?? originalAnchor;
        // Keep page-level evidence distinct while selecting the smallest support set.
        const selected = [anchor];
        const covered = [...(anchor.perConcept ?? [])];
        for (const i of required) {
            execution?.check();
            if (execution?.needsYield()) await execution.yield();

            if (covered[i]) continue;
            const next = window.filter(m => m.perConcept?.[i]).sort((a, b) =>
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
        const matchedPages = inChapter.filter(m => required.length
            ? required.some(i => m.perConcept?.[i]) : m.perConcept?.some(Boolean));
        const coPages = inChapter.filter(m => allPresent(m.perConcept ?? []));
        output.push({ ...anchor, score: bestPageScore, chapterEvidence: {
            ...range, perConcept: covered,
            matchedPageCount: matchedPages.length,
            coPageCount: coPages.length,
            matchedPageNumbers: recordPageNumbers ? matchedPages.map(m => m.page) : undefined,
            coPageNumbers: recordPageNumbers ? coPages.map(m => m.page) : undefined,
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
    const pages = new Set<number>();
    const contains = (page: number) => pages.has(page) || ranges.some(r => r.from <= page && page <= r.to);
    for (const page of driverPages) {
        execution?.check();
        if (execution?.needsYield()) await execution.yield();

        if (contains(page)) continue;
        let range: ChapterRange | null = null;
        try { range = await awaitSearch(execution, () => resolve(pdfPath, page)); } catch { execution?.check(); /* unknown boundaries: page only */ }
        const bounds = chapterBounds(range, page);
        if (bounds.from === bounds.to) pages.add(bounds.from);
        else ranges.push(bounds);
    }
    return new Set([...candidatePages].filter(contains));
}

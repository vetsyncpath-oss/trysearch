import type { Concept } from '../concepts/ConceptBuilder';
import { SPECIES_DIRECT } from '../concepts/ConceptClassifier';
import { searchAliasCount } from '../TextUtils';
import { mapChapterRoles } from './ChapterRoleMapper';
import { UNCERTAIN_SECTION_NOTICE } from '../pdf/PdfDocumentModel';

export interface ChapterQueryCoverage {
    status: 'complete' | 'partial' | 'none' | 'unavailable';
    matched: string[];
    missing: string[];
    evidencePages: number[];
    sameChapterVerified: boolean;
}
export interface ChapterQueryResult {
    found: boolean;
    page?: number;
    pageText?: string;
    allMatchingPages?: number[];
    coverage: ChapterQueryCoverage;
}
export interface VerifiedChapterScope { from: number; to: number }
/** A phrase is one concept. A topic plus a navigation intent is not a conjunction. */
export function chapterEvidenceWindow(concepts: readonly Concept[]): number {
    const constraints = concepts.filter(c => !['subsubject', 'intent'].includes(String(c.class)));
    return new Set(constraints.map(c => c.source.toLowerCase().trim())).size >= 2 ? 3 : 1;
}
const present = (text: string, c: Concept) => c.terms.some(t =>
    t.length >= 3 && searchAliasCount(text, t, c.abbreviations ?? [], 1) > 0);

/** Discard evidence explicitly assigned to another species, without erasing the source text. */
function evidenceText(text: string, concepts: Concept[]): { text: string; mixedSpecies: boolean } {
    const species = concepts.filter(c => c.class === 'species');
    if (!species.length) return { text, mixedSpecies: false };
    let foreign = false, mixedSpecies = false;
    const filtered = text.split(/(?<=[.!?])\s+|\n+/).filter(sentence => {
        if (species.some(c => present(sentence, c))) { foreign = false; return true; }
        if ([...SPECIES_DIRECT].some(s => searchAliasCount(sentence, s, [], 1) > 0)) { foreign = true; mixedSpecies = true; }
        return !foreign;
    }).join('\n');
    return { text: filtered, mixedSpecies };
}

export function emptyChapterResult(status: 'none' | 'unavailable', concepts: Concept[] = []): ChapterQueryResult {
    return {found:false,coverage:{status,matched:[],missing:concepts.map(c=>c.source),evidencePages:[],sameChapterVerified:false}};
}

/** Up to three numerically adjacent, readable pages in an independently verified chapter. */
export function selectChapterPages(
    texts: Map<number, string>, pages: number[], concepts: Concept[], heading: string,
    scope?: VerifiedChapterScope, tieScore: (page: number, text: string) => number = () => 0,
): ChapterQueryResult {
    const roles = mapChapterRoles(concepts, heading);
    const ordered = [...new Set(pages)].filter(p => !scope || (p >= scope.from && p <= scope.to)).sort((a,b) => a-b);
    const windowPages = chapterEvidenceWindow(concepts);
    const rows = ordered.filter(p => texts.get(p)?.trim()).map(page => {
        const text = texts.get(page)!;
        const evidence = evidenceText(text.replace(UNCERTAIN_SECTION_NOTICE, ''), concepts);
        return { page, text, mask: concepts.map(c => present(evidence.text, c)),
            score: tieScore(page, text),
            verified: !evidence.mixedSpecies && !!scope && page >= scope.from && page <= scope.to && !text.includes(UNCERTAIN_SECTION_NOTICE) };
    });
    const candidates: Array<{ rows: typeof rows; mask: boolean[]; hard: boolean; count: number; score: number }> = [];
    for (let i=0;i<rows.length;i++) {
        const group: typeof rows = [];
        for (let j=i;j<Math.min(rows.length,i+windowPages);j++) {
            if (j>i && (!rows[j].verified || !rows[j-1].verified || rows[j].page !== rows[j-1].page+1)) break;
            group.push(rows[j]);
            const mask=concepts.map((_,k)=>group.some(r=>r.mask[k]));
            const count=mask.filter(Boolean).length;
            if (!count) continue;
            const hard=roles.every((r,k)=>!r.required || mask[k]);
            candidates.push({rows:[...group],mask,hard,count,score:group.reduce((n,r)=>n+r.score,0)});
        }
    }
    candidates.sort((a,b)=>Number(b.hard)-Number(a.hard) || b.count-a.count || a.rows.length-b.rows.length || b.score-a.score || a.rows[0].page-b.rows[0].page);
    const best=candidates[0];
    if (!best) return {found:false,coverage:{status:rows.length?'none':'unavailable',matched:[],missing:concepts.map(c=>c.source),evidencePages:[],sameChapterVerified:false}};
    const selected=best.rows.map(r=>r.page);
    return {found:best.hard,page:selected[0],pageText:best.rows.map(r=>`--- стр. ${r.page} ---\n${r.text}`).join('\n\n'),allMatchingPages:selected,
        coverage:{status:best.count===concepts.length?'complete':'partial',matched:concepts.filter((_,i)=>best.mask[i]).map(c=>c.source),
            missing:concepts.filter((_,i)=>!best.mask[i]).map(c=>c.source),evidencePages:selected,sameChapterVerified:best.rows.every(r=>r.verified)}};
}

/** Cursor page lists alone do not prove shared chapter membership. Exclude a shared end page conservatively. */
export async function verifiedChapterScope(host: any, cursor: {outlinePath: string; heading: string; chapterFrom?: number; currentPage?: number; pdfLinktext: string}): Promise<VerifiedChapterScope | undefined> {
    if (typeof host.getChapterRange !== 'function') return undefined;
    try {
        const range = await host.getChapterRange(cursor.outlinePath, cursor.heading, cursor.chapterFrom ?? cursor.currentPage ?? 1, cursor.pdfLinktext);
        if (range?.verified && Number.isFinite(range.from) && Number.isFinite(range.evidenceTo) && range.evidenceTo >= range.from)
            return {from:range.from,to:range.evidenceTo};
    } catch { /* unknown membership: retain individual-page candidates */ }
    return undefined;
}

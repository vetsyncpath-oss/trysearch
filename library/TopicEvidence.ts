import { stripPdfWikilinks } from '../TextUtils';

/** A map hit proposes pages; only current page text can confirm the original query. */
export function confirmedTopicPages(
    heading: string, proposed: readonly number[], required: readonly number[],
    evidence: { verified: boolean; perConceptPages: number[][] },
): number[] {
    const title = stripPdfWikilinks(heading).trim();
    if (/\b(references|bibliography)\b|список\s+литературы|библиограф/iu.test(title)) return [];
    if (!evidence.verified || required.length === 0) return [];
    return [...new Set(proposed)].filter(page =>
        required.every(index => evidence.perConceptPages[index]?.includes(page)))
        .sort((a, b) => a - b);
}

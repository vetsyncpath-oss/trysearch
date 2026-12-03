import { foldYo, stripPdfWikilinks } from '../TextUtils';

/** A chapter's title plus its source anchor, when available. */
export function resultKey(path: string, heading: string, headingRaw?: string): string {
    const text = foldYo(stripPdfWikilinks(heading).toLowerCase()).replace(/\s+/g, ' ').trim();
    const pdf = (headingRaw ?? '').match(/\[\[([^\]|#]+\.pdf)#page=(\d+)(?:[^\]]*)\]\]/i)
        ?? heading.match(/\[\[([^\]|#]+\.pdf)#page=(\d+)(?:[^\]]*)\]\]/i);
    const markdown = headingRaw?.startsWith(`[[${path}#`) && headingRaw.endsWith(']]')
        ? headingRaw.slice(path.length + 3, -2) : '';
    const anchor = pdf ? `${foldYo(pdf[1].trim().toLowerCase())}#page=${Number(pdf[2])}` : markdown;
    return `${path}\u0000${text}\u0000${anchor}`;
}

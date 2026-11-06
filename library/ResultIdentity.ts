import { foldYo, stripPdfWikilinks } from '../TextUtils';

/** A chapter's title plus its PDF anchor, when the source supplies one. */
export function resultKey(path: string, heading: string, headingRaw?: string): string {
    const text = foldYo(stripPdfWikilinks(heading).toLowerCase()).replace(/\s+/g, ' ').trim();
    const pdf = (headingRaw ?? '').match(/\[\[([^\]|#]+\.pdf)#page=(\d+)(?:[^\]]*)\]\]/i)
        ?? heading.match(/\[\[([^\]|#]+\.pdf)#page=(\d+)(?:[^\]]*)\]\]/i);
    const anchor = pdf ? `${foldYo(pdf[1].trim().toLowerCase())}#page=${Number(pdf[2])}` : '';
    return `${path}\u0000${text}\u0000${anchor}`;
}

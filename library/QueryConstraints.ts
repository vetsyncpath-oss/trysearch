import { foldYo, stripPdfWikilinks } from '../TextUtils';

/** Only explicit, unambiguous direction clashes are rejected; mixed headings stay eligible. */
export function directionConflict(query: string, heading: string): boolean {
    const direction = (text: string): number => {
        const words = foldYo(text.toLowerCase()).match(/[a-zа-я]+/g) ?? [];
        const up = words.some(w => /^(повышен|увеличен|возрастан)/.test(w) || /^(increase[ds]?|elevat(ed|ion)|rising)$/.test(w));
        const down = words.some(w => /^(снижен|уменьшен|понижен)/.test(w) || /^(decrease[ds]?|reduc(ed|tion)|falling)$/.test(w));
        return up === down ? 0 : up ? 1 : -1;
    };
    const requested = direction(query);
    const actual = direction(stripPdfWikilinks(heading));
    return requested !== 0 && actual !== 0 && requested !== actual;
}

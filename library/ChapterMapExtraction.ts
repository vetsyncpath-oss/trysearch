import { wbContainsStem, extractPseudoHeadingTopics, mapStemContains, buildStemSet } from '../TextUtils';
import { STRUCTURAL_TERMS, FALLBACK_MEDICAL_TRANSLATIONS } from './LibraryAliasDictionary';

/** Canonical per-page projection used by both the eager index and chapter map. */
export interface ChapterMapPageData {
    keywords: string[];
    topics: string[];
}

function containsShortToken(text: string, token: string): boolean {
    const escaped = token.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'u').test(text);
}

/**
 * Extract the chapter-map projection from the raw Russian overlay text.
 * `topicPages` consumers keep their existing topic-only data separately;
 * this helper makes the page-level keyword/topic rules identical everywhere.
 */
export function extractChapterMapPage(
    pageText: string,
    aliasCache?: ReadonlyMap<string, string[]>,
): ChapterMapPageData {
    if (!pageText || !pageText.trim()) return { keywords: [], topics: [] };

    const text = pageText.toLowerCase();
    const found = new Set<string>();
    let pageStems: ReadonlySet<string> | null = null;
    const getPageStems = (): ReadonlySet<string> => pageStems ??= buildStemSet(pageText);

    for (const term of STRUCTURAL_TERMS) {
        const variants: string[] = [term];
        const enAliases = aliasCache?.get(term)
            ?? (FALLBACK_MEDICAL_TRANSLATIONS as any)?.[term];
        if (Array.isArray(enAliases)) variants.push(...enAliases);
        let matched = false;
        for (const variant of variants) {
            if (variant.length <= 4) {
                if (containsShortToken(text, variant)) { matched = true; break; }
            } else if (wbContainsStem(text, variant) || mapStemContains(text, variant, getPageStems())) {
                matched = true;
                break;
            }
        }
        if (matched) {
            // Keep established acronyms as authored, title-case ordinary labels.
            found.add(/^[A-ZА-ЯЁ0-9]+$/u.test(term) ? term : term[0].toLocaleUpperCase('ru-RU') + term.slice(1));
        }
    }

    return { keywords: [...found], topics: extractPseudoHeadingTopics(pageText) };
}

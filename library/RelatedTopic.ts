import { checkConceptsCoverage, stripPdfWikilinks } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';

/** A heading names both the specific anatomy and a neoplasm-related topic. */
export function isRelatedNeoplasmHeading(heading: string, headingChain: readonly string[],
    concepts: readonly Concept[]): boolean {
    const main = concepts.filter(c => c.isMain && c.class === 'nosology');
    const neoplasm = /(?:опухол|неоплаз|новообразован|образован|tumou?r|neoplas|cancer|malignan|аденом|карцином|adenom|carcinom)/iu;
    const queryIsNeoplastic = main.some(c => [c.source, ...(c.parents ?? []), ...c.terms].some(t => neoplasm.test(t)));
    if (!queryIsNeoplastic) return false;
    const anatomy = concepts.filter(c => c.class === 'anatomy'
        && c.terms.some(t => t.trim().split(/\s+/u).length > 1));
    if (!anatomy.length) return false;
    const title = stripPdfWikilinks(heading);
    const context = [...headingChain, title].map(stripPdfWikilinks).join(' ');
    return neoplasm.test(title) && checkConceptsCoverage(context, anatomy).perConcept.some(Boolean);
}

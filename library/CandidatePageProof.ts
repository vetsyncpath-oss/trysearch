import { getTranslationDocumentStore } from '../pdf/TranslationDocumentStore';
import type { Candidate } from './LibraryRetrieverTypes';
import type { Concept } from '../concepts/ConceptBuilder';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';
import { extractPdfWikilink } from '../TextUtils';
import { assessRetrieval, searchRequirements } from './RetrievalQuality';
import { awaitSearch } from './SearchExecution';
import { DebugLogger } from '../DebugLogger';

/** Index hits are addresses to verify, not proof. Never scan the vault here. */
export async function verifyCandidatePages(host: LibraryRetriever, candidates: Candidate[], concepts: Concept[], qs: QueryState): Promise<void> {
    if (!host.resolvePdfFileCached || !host.pdfHelper?.findTranslationFile) return;
    const requirements = searchRequirements(concepts, qs);
    const query = qs.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
    let attempted = 0;
    for (const c of candidates) {
        if (c.retrievalQuality?.status === 'direct' || c.queryEvidence !== 'topic') continue;
        const link = extractPdfWikilink(c.headingRaw || c.heading);
        if (!link?.page) continue;
        if (attempted++ >= 3) break;
        try {
            const pdf = host.resolvePdfFileCached(link.linktext, c.filePath);
            if (!pdf) continue;
            const file = await awaitSearch(qs.execution, () => host.pdfHelper.findTranslationFile(pdf, qs.execution));
            if (!file) continue;
            const current = getTranslationDocumentStore(host.app).captureVersion(file);
            const hint = c.indexPageHints;
            const indexed = hint?.translationPath === file.path ? hint.pages.filter(p => p >= hint.from && p <= hint.to) : [];
            const pages = [...new Set([...indexed, link.page])].slice(0, 3);
            const texts = await awaitSearch(qs.execution, () => host.pdfHelper.getTranslationForPages(file, pages, pdf, host.headingForExtraction(c.heading), false, qs.execution));
            if (!current()) continue;
            for (const page of pages) {
                const text = texts.get(page);
                if (!text) continue;
                const quality = assessRetrieval([...(c.headingChain ?? []), c.heading].join('\n'), text, requirements, query, { pages: [{ page, text }] });
                DebugLogger.lib?.info?.('candidate page proof', { heading: c.heading, pdfPath: pdf.path, translationPath: file.path, page, chars: text.length, status: quality.status, missing: quality.missing });
                if (quality.status !== 'direct') continue;
                c.retrievalQuality = quality;
                c.resolvedPageProof = Object.defineProperty(
                    { pdfPath: pdf.path, translationPath: file.path, page, text: quality.evidence || text },
                    'current', { value: current, enumerable: false },
                ) as NonNullable<Candidate['resolvedPageProof']>;
                c.originalBodyEvidence = { status: 'confirmed', from: page, to: page, perConcept: concepts.map(concept => requirements.some(r => r.source === concept.source)), pages: [{ page, snippet: quality.evidence || text }] };
                Object.defineProperty(c.originalBodyEvidence, 'current', { value: current, enumerable: false });
                break;
            }
        } catch (error) {
            qs.execution?.check();
            DebugLogger.lib?.warn?.('candidate page proof unavailable', { heading: c.heading, error: String(error) });
        }
    }
}

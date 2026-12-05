import { isLibraryDocument } from './LibrarySearchScope';
import { awaitSearch, type SearchExecution } from './SearchExecution';
import { assessRetrieval, searchRequirements } from './RetrievalQuality';
import { stripPdfWikilinks } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';
import type { Candidate } from './LibraryRetrieverTypes';
import type { QueryState } from './LibraryQueryState';

type FileRef = { path: string; basename: string; stat: unknown };
function isFile(value: any): value is FileRef {
    return !!value && typeof value.path === 'string' && typeof value.basename === 'string' && !!value.stat;
}

export interface BookCandidate { path: string; name: string; aliases?: string[]; }
export type BookQuery =
    | { kind: 'none' }
    | { kind: 'matched'; query: string; book: BookCandidate }
    | { kind: 'ambiguous'; query: string; candidates: BookCandidate[] }
    | { kind: 'missing'; query: string; reference: string };

/** Compare complete names only; keep edition numbers and distinguish paths. */
export function normalizeBookName(value: string): string {
    return value.normalize('NFKC').toLowerCase().replace(/\.md$/i, '')
        .replace(/[’'`]/g, '').replace(/(\d+)\s*(?:st|nd|rd|th)\b/gu, '$1')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

const nameIndexes = new WeakMap<object, BookCandidate[] | null>();

/** The retriever owns metadata and vault listeners for this app. */
export function invalidateBookNames(app: object): void {
    nameIndexes.set(app, null);
}

/** Only cache when an active retriever maintains the index. */
export function bookCandidates(app: any): BookCandidate[] {
    const cached = nameIndexes.get(app);
    if (cached) return cached;
    const out: BookCandidate[] = [];
    const files: FileRef[] = app?.vault?.getMarkdownFiles?.() ?? [];
    for (const file of files) {
        const meta = app.metadataCache?.getFileCache?.(file);
        if (!isLibraryDocument(file.path, meta)) continue;
        const values = meta?.frontmatter?.aliases ?? meta?.frontmatter?.alias;
        const aliases = Array.isArray(values) ? values : typeof values === 'string' ? [values] : [];
        out.push({ path: file.path, name: file.basename, aliases: aliases.filter((v: unknown): v is string => typeof v === 'string') });
    }
    if (nameIndexes.has(app)) nameIndexes.set(app, out);
    return out;
}

/** A name must occupy the complete suffix following a source preposition. */
export function parseBookQuery(raw: string, candidates: readonly BookCandidate[]): BookQuery {
    const query = String(raw ?? '').trim();
    const connectors = /(?:^|\s)(?:в\s+книге|из\s+книги|по\s+книге|в|из|in|from)\s+/giu;
    for (const match of query.matchAll(connectors)) {
        const before = query.slice(0, match.index).trim();
        const suffix = query.slice(match.index! + match[0].length).trim();
        const wiki = suffix.match(/^\[\[([^\]]+)\]\][\s?.!,]*$/u);
        const reference = wiki ? wiki[1].split('|')[0].trim() : suffix.replace(/[\s?.!,]+$/u, '');
        if (!reference) continue;
        const key = normalizeBookName(reference);
        if (!key) continue;
        const exact = candidates.filter(c => c.path === reference || c.path === reference + '.md');
        if (wiki && exact.length === 1) return { kind: 'matched', query: before, book: exact[0] };
        if (wiki && reference.includes('/') && !exact.length) return { kind: 'missing', query: before, reference };
        const pathMatches = candidates.filter(c => normalizeBookName(c.path) === key);
        const matched = pathMatches.length ? pathMatches : candidates.filter(c =>
            [c.name, ...(c.aliases ?? [])].some(name => normalizeBookName(name) === key));
        if (matched.length === 1) return { kind: 'matched', query: before, book: matched[0] };
        if (matched.length > 1) return { kind: 'ambiguous', query: before, candidates: matched };
        if (wiki || /книге|книги/iu.test(match[0])) return { kind: 'missing', query: before, reference };
    }
    return { kind: 'none' };
}

/** Explicit paths from the shelf can also refer to notes outside the library. */
export function resolveBookQueryFromApp(app: any, raw: string): BookQuery {
    if (!/(?:^|\s)(?:в|из|по\s+книге|in|from)\s+/iu.test(raw)) return { kind: 'none' };

    const wiki = raw.match(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\][\s?.!,]*$/u);
    if (wiki) {
        const path = wiki[1].trim();
        const file = app?.vault?.getAbstractFileByPath?.(path)
            ?? app?.vault?.getAbstractFileByPath?.(`${path}.md`);
        if (isFile(file) && /\.md$/i.test(file.path)) {
            return parseBookQuery(raw, [{ path: file.path, name: file.basename }]);
        }
    }
    return parseBookQuery(raw, bookCandidates(app));
}

export type BookTranslationScope =
    | { status: 'ready'; paths: string[]; pdfPath: string }
    | { status: 'no-translation'; paths: []; pdfPath: string }
    | { status: 'missing-outline' | 'missing-pdf' | 'ambiguous-pdf' | 'unavailable'; paths: [] };

/** Only structural PDF links identify the book; cross-references in prose do not. */
export async function resolveBookTranslationScope(host: any, outlinePath: string, execution?: SearchExecution): Promise<BookTranslationScope> {
    execution?.check();
    const file = host.app.vault.getAbstractFileByPath(outlinePath);
    if (!isFile(file)) return { status: 'missing-outline', paths: [] };
    try {
        const content: string = await awaitSearch(execution, () => host.app.vault.cachedRead(file));
        const resolvePdf = (name: string, from: string): FileRef | null => {
            const clean = name.trim().replace(/^["']|["']$/g, '').replace(/^\[\[/, '').replace(/\]\]$/, '')
                .split('|')[0].split('#')[0].trim();
            const resolved = host.app.metadataCache?.getFirstLinkpathDest?.(clean, from)
                ?? host.app.vault.getAbstractFileByPath(clean);
            return isFile(resolved) && /\.pdf$/i.test(resolved.path) ? resolved : null;
        };
        const translationPdf = (translation: FileRef, text: string): string => {
            const meta = host.app.metadataCache?.getFileCache?.(translation)?.frontmatter;
            const field = meta?.['pdf-source'] ?? meta?.pdf_source ?? meta?.pdfsource;
            if (typeof field === 'string' && field.trim()) return field;
            return text.match(/^---\r?\n[\s\S]*?^pdf[_-]?source:\s*(.+)$/im)?.[1]?.trim() ?? '';
        };
        if (/\.translations\.md$/i.test(outlinePath)) {
            const reference = translationPdf(file, content);
            const pdf = reference ? resolvePdf(reference, file.path) : null;
            return pdf ? { status: 'ready', paths: [file.path], pdfPath: pdf.path }
                : { status: 'missing-pdf', paths: [] };
        }
        const links = (text: string) => [...text.matchAll(/\[\[([^\]#|]+\.pdf)(?:#page=\d+[^\]]*|\|[^\]]*|)\]\]/gi)]
            .map(match => match[1].trim());
        const headings = content.split(/\r?\n/).filter(line => /^\s*#{1,6}\s+/.test(line)).join('\n');
        const structural = links(headings);
        const names = structural.length ? structural : links(content);
        if (!names.length) return { status: 'missing-pdf', paths: [] };
        const pdfs = new Map<string, FileRef>();
        let unresolved = false;
        for (const name of new Set(names)) {
            execution?.check();
            // Respect Obsidian's own link resolution and exact paths; never use
            // the existing basename/prefix fuzzy fallback for a strict scope.
            const resolved = resolvePdf(name, outlinePath);
            if (!resolved) { unresolved = true; continue; }
            pdfs.set(resolved.path, resolved);
        }
        if (unresolved) return { status: 'missing-pdf', paths: [] };
        if (pdfs.size !== 1) return { status: 'ambiguous-pdf', paths: [] };
        if (!host.pdfHelper?.findTranslationFile) return { status: 'unavailable', paths: [] };
        const pdf = [...pdfs.values()][0];
        const translation = await awaitSearch(execution, () => host.pdfHelper.findTranslationFile(pdf, execution));
        if (!isFile(translation)) return { status: 'no-translation', paths: [], pdfPath: pdf.path };
        const translationText = await awaitSearch(execution, () => host.app.vault.cachedRead(translation));
        const reference = translationPdf(translation, translationText);
        if (reference && resolvePdf(reference, translation.path)?.path !== pdf.path)
            return { status: 'unavailable', paths: [] };
        return { status: 'ready', paths: [translation.path], pdfPath: pdf.path };
    } catch (error) {
        execution?.check();
        return { status: 'unavailable', paths: [] };
    }
}

/** Headings are useful navigation candidates, not source evidence. */
export async function collectBookHeadings(host: any, outlinePath: string, concepts: Concept[], qs: QueryState, pdfPath: string): Promise<Candidate[]> {
    const file = host.app.vault.getAbstractFileByPath(outlinePath);
    if (!isFile(file) || /\.translations\.md$/i.test(outlinePath)) return [];
    const requirements = searchRequirements(concepts, qs);
    if (!requirements.length) return [];
    const content: string = await awaitSearch(qs.execution, () => host.app.vault.cachedRead(file));
    const out: Candidate[] = [];
    for (const line of content.split(/\r?\n/)) {
        qs.execution?.check();
        const match = line.match(/^\s*#{1,6}\s+(.+?)\s*$/);
        if (!match) continue;
        const raw = match[1], heading = stripPdfWikilinks(raw).trim();
        if (!heading) continue;
        const linkedPdfs = [...raw.matchAll(/\[\[([^\]#|]+\.pdf)(?:[^\]]*)\]\]/gi)];
        if (linkedPdfs.some(link => {
            const target = host.app.metadataCache?.getFirstLinkpathDest?.(link[1].trim(), outlinePath)
                ?? host.app.vault.getAbstractFileByPath(link[1].trim());
            return !isFile(target) || target.path !== pdfPath;
        })) continue;
        const quality = assessRetrieval(heading, '', requirements);
        const anchors = requirements.some(r => !r.species) ? requirements.filter(r => !r.species) : requirements;
        if (!quality.matched.some(source => anchors.some(r => r.source === source))) continue;
        out.push({ filePath: file.path, noteName: file.basename, heading, headingRaw: raw,
            score: quality.matched.length, queryEvidence: 'topic', matchKind: 'heading', retrievalQuality: quality } as Candidate);
    }
    return out;
}

import type { App, CachedMetadata } from 'obsidian';
import type { LibraryRetriever } from './LibraryRetriever';
import { normalizeFrontmatterKindValue } from './LibraryPdfResolution';
import { getEffectiveDomainTags } from './LibraryThematicTags';
type SourceFile = Awaited<ReturnType<LibraryRetriever['listOutlineFiles']>>[number];

/** Exact translation paths take precedence; legacy book names match as whole
 * names, never substrings ("book" must not include "book-long"). */
export function translationScopePredicate(scope?: readonly string[]): (path: string) => boolean {
    if (!scope?.length) return () => true;
    const exact = new Set(scope.filter(p => p.toLowerCase().endsWith('.translations.md')));
    const bookKey = (p: string) => (p.split('/').pop() ?? p).toLowerCase()
        .replace(/^pdf-/i, '').replace(/(?:\.translations)?\.md$/i, '').replace(/\.pdf$/i, '');
    const books = new Set(scope.filter(p => !p.toLowerCase().endsWith('.translations.md')).map(bookKey));
    return path => exact.has(path) || books.has(bookKey(path));
}

function declaredDocumentKind(meta?: CachedMetadata | null): string {
    const rawKind = meta?.frontmatter?.['тип'] ?? meta?.frontmatter?.type;
    return String((Array.isArray(rawKind) ? rawKind[0] : rawKind) ?? '').trim().toLowerCase();
}

export function isLibraryDocument(path: string, meta?: CachedMetadata | null, tags: readonly string[] = []): boolean {
    if (!/\.md$/i.test(path) || /\.translations\.md$/i.test(path)
        || /(?:^|\/)(?:\.obsidian|templates|шаблоны|translations)(?:\/|$)/i.test(path)) return false;
    const kind = declaredDocumentKind(meta);
    if (kind === 'note' || kind === 'заметка') return false;
    if (normalizeFrontmatterKindValue(kind)) return true;
    const fmTags = meta?.frontmatter?.tags;
    const allTags = [...tags, ...(meta?.tags ?? []).map(tag => tag.tag),
        ...(Array.isArray(fmTags) ? fmTags : typeof fmTags === 'string' ? [fmTags] : [])];
    return /(?:^|\/)(?:library|библиотека)(?:\/|$)/i.test(path)
        || allTags.some(tag => /^#?(?:данные_книги|данные_статьи)(?:\/|$)/i.test(String(tag).trim()));
}

export function collectLibraryCatalog(app: App) {
    const outlines = new Set<string>();
    const pdfs = new Set<string>();
    for (const file of app.vault.getMarkdownFiles()) {
        const meta = app.metadataCache.getFileCache(file);
        if (!isLibraryDocument(file.path, meta)) continue;
        outlines.add(file.path);
        const links = [...(meta?.links ?? []), ...(meta?.embeds ?? [])];
        const headingLines = new Set(meta?.headings?.map(h => h.position.start.line));
        const structural = links.filter(link => {
            const start = link.position?.start;
            return !!start && (headingLines.has(start.line)
                || (start.col === 0 && headingLines.has(start.line - 1) && /\.pdf#page=\d+/i.test(link.link)));
        });
        const pdfLinks = (items: typeof links) => items.filter(link => /\.pdf(?:#|\||$)/i.test(link.link));
        const anchors = pdfLinks(structural);
        const candidates = new Set<string>();
        for (const link of anchors.length ? anchors : pdfLinks(links)) {
            const target = app.metadataCache.getFirstLinkpathDest(link.link.split(/[|#]/)[0], file.path);
            if (target?.extension.toLowerCase() === 'pdf') candidates.add(target.path);
        }
        // Without structural anchors a single PDF is unambiguous.
        if (anchors.length || candidates.size === 1) for (const path of candidates) pdfs.add(path);
    }
    return { outlines, pdfs };
}

/** Metadata-only source discovery. Listing vault metadata is cheap; reading
 * every note body is not. Ordinary notes never become a library merely because
 * their text happens to contain a query word. */
export function librarySourceFiles(host: LibraryRetriever, domains: readonly string[] = []): SourceFile[] {
    const domainTags = domains.flatMap(d => getEffectiveDomainTags(d, host.aliasState?.domainRegistry,
        (host.plugin as any)?.settings?.customDomainTagMapping)).map(t => t.replace(/^#/, '').toLowerCase());
    const ranked: Array<{ file: SourceFile; priority: number }> = [];
    for (const file of host.app.vault.getMarkdownFiles()) {
        const path = file.path.toLowerCase();
        if (path.endsWith('.translations.md') || /(^|\/)(?:\.obsidian|templates|шаблоны|translations)(?:\/|$)/i.test(path)) continue;
        const meta = host.app.metadataCache?.getFileCache(file);
        const kind = declaredDocumentKind(meta);
        if (kind === 'note' || kind === 'заметка') continue;
        const tags = (host.readTagsByPath?.(file.path) ?? []).map(t => t.replace(/^#/, '').toLowerCase());
        const inLibrary = /(^|\/)(?:library|библиотека)(?:\/|$)/i.test(path);
        const sourceTag = tags.some(t => /^(?:данные_книги|данные_статьи|книга|статья|book|article)(?:\/|$)/i.test(t));
        const pdfLinked = [...(meta?.links ?? []), ...(meta?.embeds ?? [])].some(l => /\.pdf(?:#|\||$)/i.test(l.link));
        if (!inLibrary && !sourceTag && !pdfLinked && !isLibraryDocument(file.path, meta, tags)) continue;
        const priority = domainTags.some(d => tags.some(t => t === d || t.startsWith(d + '/') || t.endsWith('/' + d))) ? 1 : 0;
        ranked.push({ file, priority });
    }
    // Domain is a starting order, never an exclusion of other library sources.
    return ranked.sort((a, b) => b.priority - a.priority).map(r => r.file);
}

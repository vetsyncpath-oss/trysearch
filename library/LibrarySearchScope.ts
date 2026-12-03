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
        const tags = (host.readTagsByPath?.(file.path) ?? []).map(t => t.replace(/^#/, '').toLowerCase());
        const inLibrary = /(^|\/)(?:library|библиотека)(?:\/|$)/i.test(path);
        const sourceTag = tags.some(t => /^(?:данные_книги|данные_статьи|книга|статья|book|article)(?:\/|$)/i.test(t));
        const pdfLinked = [...(meta?.links ?? []), ...(meta?.embeds ?? [])].some(l => /\.pdf(?:#|\||$)/i.test(l.link));
        const explicitKind = normalizeFrontmatterKindValue(meta?.frontmatter?.['тип'])
            ?? normalizeFrontmatterKindValue(meta?.frontmatter?.type);
        if (!inLibrary && !sourceTag && !pdfLinked && !explicitKind) continue;
        const priority = domainTags.some(d => tags.some(t => t === d || t.startsWith(d + '/') || t.endsWith('/' + d))) ? 1 : 0;
        ranked.push({ file, priority });
    }
    // Domain is a starting order, never an exclusion of other library sources.
    return ranked.sort((a, b) => b.priority - a.priority).map(r => r.file);
}

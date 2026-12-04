import { resultKey } from './RetrievalQuality';
import type { ShelfEntry, LibraryCursor } from './LibraryRetrieverTypes';

/** Keep a cloned cursor on its selected chapter when a background shelf is reordered. */
export function syncExpandedShelf(target: LibraryCursor, source: LibraryCursor): void {
    if (source.searchCoverage) target.searchCoverage = source.searchCoverage;
    if (target === source) return;
    const previous = target.shelf?.[target.currentIndex];
    target.shelf = source.shelf;
    const matchesTarget = (entry: ShelfEntry) => entry.outlinePath === target.outlinePath && entry.heading === target.heading;
    if (previous && matchesTarget(previous)) {
        const byIdentity = target.shelf.indexOf(previous);
        if (byIdentity >= 0) { target.currentIndex = byIdentity; return; }
    }
    const matches = target.shelf.map((entry, index) => ({ entry, index })).filter(({ entry }) => matchesTarget(entry));
    if (matches.length === 1) { target.currentIndex = matches[0].index; return; }
    const byPage = matches.filter(({ entry }) => {
        const from = entry.pageFrom ?? entry.page, to = entry.pageTo ?? entry.page;
        return from !== undefined && to !== undefined && from <= target.currentPage && target.currentPage <= to;
    });
    target.currentIndex = byPage.length === 1 ? byPage[0].index : -1;
}

/** Resolve the rendered identity against the message's session, never another query. */
export function prepareShelfNavigation(view: any, msgId: string, entry: ShelfEntry, renderedCursor?: LibraryCursor): number {
    const message = view.messages.find((m: any) => m.id === msgId);
    const cursor: LibraryCursor | undefined = message?.libraryContext?.cursor ?? renderedCursor;
    if (!cursor || !entry) return -1;
    const same = (other?: LibraryCursor) => other === cursor || !!(cursor.cursorId && other?.cursorId === cursor.cursorId);
    const key = resultKey(entry.outlinePath, entry.heading, entry.headingRaw);
    const liveFooter = view.lastLibraryFooter;
    const live = same(liveFooter?.cursor) ? (liveFooter?.shelf ?? liveFooter?.cursor?.shelf) : undefined;
    const rendered = same(renderedCursor) ? renderedCursor?.shelf : undefined;
    // Retain message ordering/selection, append only missing identities from this session.
    const shelf = [...cursor.shelf];
    const keys = new Set(shelf.map(e => resultKey(e.outlinePath, e.heading, e.headingRaw)));
    for (const e of [...(rendered ?? []), ...(live ?? [])]) {
        const k = resultKey(e.outlinePath, e.heading, e.headingRaw);
        if (!keys.has(k)) { shelf.push(e); keys.add(k); }
    }
    const index = shelf.findIndex(e => resultKey(e.outlinePath, e.heading, e.headingRaw) === key);
    if (index < 0) return -1;
    cursor.shelf = shelf;
    if (message?.libraryContext) message.libraryContext.cursor = cursor;
    if (same(view.libraryCursor)) view.libraryCursor = cursor;
    if (same(liveFooter?.cursor)) { liveFooter.cursor = cursor; liveFooter.shelf = shelf; liveFooter.shelfCurrentIndex = cursor.currentIndex; }
    return index;
}

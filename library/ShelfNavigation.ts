import { resultKey } from './RetrievalQuality';
import type { ShelfEntry, LibraryCursor } from './LibraryRetrieverTypes';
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

import { checkSearchSignal, SharedSearchWork, waitForSearch, type SearchExecution } from '../library/SearchExecution';
// Structural vault contract keeps the store testable without an Obsidian runtime.
interface DocumentFile { path: string; stat: { mtime: number; size: number }; }
interface DocumentApp {
    vault: {
        getAbstractFileByPath(path: string): unknown;
        cachedRead(file: DocumentFile): Promise<string>;
        on(event: string, callback: (file: { path: string }, oldPath?: string) => void): unknown;
    };
}

/** A stale read is unavailable evidence, never a negative search result. */
export class StaleTranslationDocumentError extends Error {
    constructor() { super('Translation document changed while loading'); }
}

export interface TranslationDocument {
    readonly file: DocumentFile;
    readonly path: string;
    readonly mtime: number;
    readonly size: number;
    readonly content: string;
    valid: boolean;
    readonly eventVersion: number;
    estimatedBytes: number;
    readonly views: Map<object, Map<string, unknown>>;
}

/** One store per vault, independent of the persistent dictionary/postings cache.
 * Views are immutable by convention and keyed by parser/consumer
 * identity plus processing parameters. Different extraction semantics stay separate.
 *
 * [TROUBLESHOOT-2026-12-01] Бюджет поднят 24 МБ/16 док → 96 МБ/64 док. Рабочий
 * набор полного body-обхода — 43 перевода (плюс ~45 PDF родителей), а типовой
 * перевод медицинской книги (~500 стр.) вместе с parsed-view (×4 к длине
 * контента) и page-views оценивается в 10–25 МБ — прежний бюджет вмещал 1–2
 * книги, и каждый шаг обхода эвиктил предыдущую. След: 102 rebuild'а
 * buildChromeIndex на ~45 файлов в одном поиске (каждая книга парсилась ~2.3
 * раза) — это и был основной источник «90 секунд» до ответа. Oversized-документ
 * по-прежнему usable-but-not-retained (тест document-store.test.cjs:50),
 * поэтому рост бюджета не ломает память при гигантских файлах.
 */
export class TranslationDocumentStore {
    private documents = new Map<string, TranslationDocument>();
    private pending = new Map<string, { file: DocumentFile; mtime: number; size: number;
        valid: boolean; promise: Promise<TranslationDocument> }>();
    private pendingViews = new WeakMap<TranslationDocument, Map<object, Map<string, SharedSearchWork<unknown>>>>();
    private retainedBytes = 0;
    private eventVersion = 0;
    // Detached tokens keep query/shelf guards from pinning whole document snapshots.
    private evidenceVersions = new Map<string, { valid: boolean }>();
    private counters = { reads: 0, hits: 0, joins: 0, viewBuilds: 0, evictions: 0, stale: 0 };

    constructor(private app: DocumentApp, private maxBytes = 96 * 1024 * 1024,
        private maxDocuments = 64) {
        // Lifetime is the vault lifetime: a WeakMap singleton installs these once.
        const vault = app.vault;
        vault.on('modify', file => this.invalidate(file.path));
        vault.on('delete', file => this.invalidate(file.path));
        vault.on('create', file => this.invalidate(file.path));
        vault.on('rename', (file, oldPath) => {
            if (oldPath) this.invalidate(oldPath);
            this.invalidate(file.path);
        });
    }

    isCurrent(doc: TranslationDocument): boolean {
        // Evicted snapshots may still be held by a caller. Conservatively reject
        // those after any invalidation; retained snapshots use per-path validity.
        return doc.valid && (this.documents.get(doc.path) === doc || doc.eventVersion === this.eventVersion) && this.matches(doc.file, doc.path, doc.mtime, doc.size);
    }

    /** Guard derived query evidence without triggering another document read. */
    captureVersion(file: DocumentFile): () => boolean {
        const path = file.path, mtime = file.stat.mtime, size = file.stat.size;
        const token = this.evidenceVersions.get(path) ?? { valid: true };
        this.evidenceVersions.delete(path); this.evidenceVersions.set(path, token);
        // A very old guard expires conservatively if its path leaves this bounded map.
        while (this.evidenceVersions.size > 1024) {
            const oldest = this.evidenceVersions.keys().next().value!;
            this.evidenceVersions.get(oldest)!.valid = false;
            this.evidenceVersions.delete(oldest);
        }
        return () => token.valid && this.matches(file, path, mtime, size);
    }

    private matches(file: DocumentFile, path: string, mtime: number, size: number): boolean {
        return this.app.vault.getAbstractFileByPath(path) === file &&
            file.path === path && file.stat.mtime === mtime && file.stat.size === size;
    }

    get(file: DocumentFile, signal?: AbortSignal): Promise<TranslationDocument> {
        checkSearchSignal(signal);
        return waitForSearch(this.getShared(file), signal);
    }

    private async getShared(file: DocumentFile): Promise<TranslationDocument> {
        const path = file.path, mtime = file.stat.mtime, size = file.stat.size;
        const cached = this.documents.get(path);
        if (cached && this.isCurrent(cached)) {
            this.documents.delete(path);
            this.documents.set(path, cached);
            this.counters.hits++;
            return cached;
        }
        const pending = this.pending.get(path);
        if (pending && pending.valid && pending.file === file &&
            pending.mtime === mtime && pending.size === size && this.matches(file, path, mtime, size)) {
            this.counters.joins++;
            return pending.promise;
        }
        if (cached || pending) this.invalidate(path);
        if (!this.matches(file, path, mtime, size)) throw new StaleTranslationDocumentError();
        const task = { file, mtime, size, valid: true, promise: null as unknown as Promise<TranslationDocument> };
        // Defer I/O until the pending slot exists, including synchronous read errors.
        task.promise = Promise.resolve().then(async () => {
            this.counters.reads++;
            const content = await this.app.vault.cachedRead(file);
            if (!task.valid || !this.matches(file, path, mtime, size)) {
                this.counters.stale++;
                throw new StaleTranslationDocumentError();
            }
            const doc: TranslationDocument = { file, path, mtime, size, content,
                valid: true, eventVersion: this.eventVersion, estimatedBytes: content.length * 2 + 256, views: new Map() };
            this.documents.set(path, doc);
            this.retainedBytes += doc.estimatedBytes;
            this.trim();
            return doc;
        }).finally(() => {
            // An invalidated old task must not remove its replacement.
            if (this.pending.get(path) === task) this.pending.delete(path);
        });
        this.pending.set(path, task);
        return task.promise;
    }

    view<T>(doc: TranslationDocument, owner: object, key: string,
        build: (content: string) => T, estimate: (value: T) => number): T {
        if (!this.isCurrent(doc)) throw new StaleTranslationDocumentError();
        let views = doc.views.get(owner);
        if (views?.has(key)) return views.get(key) as T;
        // Failed builds are never memoized; a later call can retry.
        const value = build(doc.content);
        if (!this.isCurrent(doc)) throw new StaleTranslationDocumentError();
        const bytes = Math.max(0, estimate(value)) + key.length * 2 + 64;
        if (!views) doc.views.set(owner, views = new Map());
        views.set(key, value);
        doc.estimatedBytes += bytes;
        this.counters.viewBuilds++;
        if (this.documents.get(doc.path) === doc) {
            this.retainedBytes += bytes;
            this.trim();
        }
        return value;
    }

    /** Build a larger view cooperatively and share it until the last consumer leaves. */
    async viewAsync<T>(doc: TranslationDocument, owner: object, key: string,
        build: (content: string, execution: SearchExecution) => Promise<T>, estimate: (value: T) => number,
        signal?: AbortSignal): Promise<T> {
        checkSearchSignal(signal);
        if (!this.isCurrent(doc)) throw new StaleTranslationDocumentError();
        const cached = doc.views.get(owner);
        if (cached?.has(key)) return cached.get(key) as T;

        let owners = this.pendingViews.get(doc);
        if (!owners) this.pendingViews.set(doc, owners = new Map());
        let views = owners.get(owner);
        if (!views) owners.set(owner, views = new Map());
        const pending = views.get(key);
        if (pending && !pending.cancelled) return await pending.join(signal) as T;

        const work = new SharedSearchWork(async execution => {
            const value = await build(doc.content, execution);
            execution.check();
            return this.view(doc, owner, key, () => value, estimate);
        }, () => {
            if (views.get(key) !== work) return;
            views.delete(key);
            if (!views.size) owners.delete(owner);
        });
        views.set(key, work);
        return await work.join(signal);
    }

    invalidate(path: string): void {
        this.eventVersion++;
        const token = this.evidenceVersions.get(path);
        if (token) { token.valid = false; this.evidenceVersions.delete(path); }
        const doc = this.documents.get(path);
        if (doc) { doc.valid = false; this.remove(path); }
        const pending = this.pending.get(path);
        if (pending) { pending.valid = false; this.pending.delete(path); }
    }

    clear(): void {
        this.eventVersion++; // Also invalidate snapshots already evicted from the LRU.
        for (const token of this.evidenceVersions.values()) token.valid = false;
        this.evidenceVersions.clear();
        for (const path of new Set([...this.documents.keys(), ...this.pending.keys()])) this.invalidate(path);
    }

    trimToPaths(paths: ReadonlySet<string>): number {
        let count = 0;
        for (const path of this.documents.keys()) {
            if (!paths.has(path)) { this.remove(path); count++; }
        }
        return count;
    }

    stats() { return { ...this.counters, retainedBytes: this.retainedBytes,
        documents: this.documents.size, pending: this.pending.size }; }

    private remove(path: string): void {
        const doc = this.documents.get(path);
        if (doc) { this.retainedBytes -= doc.estimatedBytes; this.documents.delete(path); }
    }

    private trim(): void {
        while (this.retainedBytes > this.maxBytes || this.documents.size > this.maxDocuments) {
            const path = this.documents.keys().next().value;
            if (path === undefined) break;
            this.remove(path);
            this.counters.evictions++;
        }
    }
}

const stores = new WeakMap<object, TranslationDocumentStore>();
export function getTranslationDocumentStore(app: DocumentApp): TranslationDocumentStore {
    let store = stores.get(app.vault);
    if (!store) stores.set(app.vault, store = new TranslationDocumentStore(app));
    return store;
}

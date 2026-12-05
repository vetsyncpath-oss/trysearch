import { isSearchWorkspaceBusy } from './SearchWorkspaceInteraction';
import type { SearchDiagnosticRun } from './SearchDiagnostics';

/** Cancellation is a distinct outcome, never a search miss. */
export class SearchCancelledError extends Error {
    readonly code = 'SEARCH_CANCELLED';
    constructor(readonly requestId?: number) {
        super('Search cancelled');
        this.name = 'AbortError';
    }
}
export function isSearchCancelled(error: unknown): boolean {
    return error instanceof SearchCancelledError ||
        (!!error && typeof error === 'object' && (error as { code?: string }).code === 'SEARCH_CANCELLED');
}
export function checkSearchSignal(signal?: AbortSignal): void {
    if (signal?.aborted) throw new SearchCancelledError();
}

/** Detach one consumer without cancelling or duplicating a shared operation. */
export function waitForSearch<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
        // The operation may already be running: observe its eventual rejection.
        void promise.catch(() => {});
        return Promise.reject(new SearchCancelledError());
    }
    return new Promise<T>((resolve, reject) => {
        const abort = () => { cleanup(); reject(new SearchCancelledError()); };
        const cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        promise.then(value => {
            cleanup();
            if (signal.aborted) reject(new SearchCancelledError()); else resolve(value);
        }, error => { cleanup(); reject(signal.aborted ? new SearchCancelledError() : error); });
    });
}

const now = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
let nextRequestId = 0;
const INTERACTIVE_SLICE_MS = 4;
const INTERACTIVE_YIELD_MS = 8;

export type SearchProgressStage = 'preparing' | 'chapter' | 'outlines' | 'related' | 'proof' | 'vocabulary' | 'translations' | 'notes' | 'rag';
export type SearchProgress = { stage: SearchProgressStage; processed?: number; total?: number };
export type SearchProgressListener = (progress: SearchProgress) => void;

/** A per-request budget shared by original, parent and deferred rounds. */
export class SearchExecution {
    readonly requestId = ++nextRequestId;
    diagnostics?: SearchDiagnosticRun;
    private controller = new AbortController();
    readonly signal = this.controller.signal;
    private sliceStart = now();
    private sliceWorkMs = 0;
    private yielded = 0;
    private maxObservedSliceMs = 0;
    private waits = 0;
    private startedAt = now();
    private unlink?: () => void;
    private nextInteractionCheckAt = 0;
    private interactionWaitMs = 0;
    private pendingYield?: Promise<void>;
    private lastProgress?: SearchProgress;
    private lastProgressAt = 0;

    constructor(external?: AbortSignal, private sliceBudgetMs = 8,
        private isInteractionActive?: () => boolean, private onProgress?: SearchProgressListener) {
        if (external) {
            const abort = () => this.cancel();
            external.addEventListener('abort', abort, { once: true });
            this.unlink = () => external.removeEventListener('abort', abort);
            if (external.aborted) this.cancel();
        }
    }
    check(): void { if (this.signal.aborted) throw new SearchCancelledError(this.requestId); }
    cancel(): void { this.controller.abort(); this.unlink?.(); this.unlink = undefined; }
    forkBackground(isInteractionActive?: () => boolean): SearchExecution {
        const background = new SearchExecution(this.signal, 8, isInteractionActive);
        background.diagnostics = this.diagnostics;
        return background;
    }
    getInteractionWaitMs(): number { return this.interactionWaitMs; }
    isInteractionBusy(): boolean {
        return isSearchWorkspaceBusy() || this.isInteractionActive?.() === true;
    }
    finishProgress(): void { this.onProgress = undefined; }
    reportProgress(stage: SearchProgressStage, processed?: number, total?: number): void {
        if (!this.onProgress || this.signal.aborted) return;
        const current = now();
        const previous = this.lastProgress;
        if (previous?.stage === stage) {
            if (processed === undefined || (previous.processed === processed && previous.total === total)) return;
            if (previous.total === total && current - this.lastProgressAt < 200) return;
        }
        const progress = { stage, processed, total };
        this.lastProgress = progress;
        this.lastProgressAt = current;
        try { this.onProgress(progress); } catch { /* Display failures must not interrupt retrieval. */ }
    }
    needsYield(): boolean {
        this.check();
        const current = now();
        const active = this.isInteractionBusy();
        const budget = active ? Math.min(this.sliceBudgetMs, INTERACTIVE_SLICE_MS) : this.sliceBudgetMs;
        return this.pendingYield !== undefined
            || this.sliceWorkMs + current - this.sliceStart >= budget
            || (active && current >= this.nextInteractionCheckAt);
    }
    private observe(): void {
        const current = now();
        this.sliceWorkMs += current - this.sliceStart;
        this.maxObservedSliceMs = Math.max(this.maxObservedSliceMs, this.sliceWorkMs);
        this.sliceStart = current;
    }
    async yield(): Promise<void> {
        this.check();
        // Parallel readers share one event-loop pause and one work budget.
        this.pendingYield ??= this.pauseForEventLoop().finally(() => { this.pendingYield = undefined; });
        await this.pendingYield;
        this.check();
    }
    private async pauseForEventLoop(): Promise<void> {
        this.observe();
        this.yielded++;
        const active = this.isInteractionBusy();
        const start = now();
        await this.waitForTimer(active ? INTERACTIVE_YIELD_MS : 0);
        if (active) this.interactionWaitMs += now() - start;
        this.nextInteractionCheckAt = active ? now() + INTERACTIVE_SLICE_MS : 0;
        this.sliceWorkMs = 0;
        this.sliceStart = now();
    }
    private async waitForTimer(delay: number): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await waitForSearch(new Promise<void>(resolve => { timer = setTimeout(resolve, delay); }), this.signal);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }
    async run<T>(work: () => T | PromiseLike<T>): Promise<T> {
        this.check(); this.observe(); this.waits++;
        // Warm cache hits form a microtask chain. Keep their accumulated budget:
        // resetting it after every await would prevent UI yields indefinitely.
        if (this.needsYield()) await this.yield();
        try {
            const pending = Promise.resolve(work());
            this.observe();
            const result = await waitForSearch(pending, this.signal);
            this.check(); return result;
        } finally { this.sliceStart = now(); }
    }
    stats() {
        return { requestId: this.requestId, cancelled: this.signal.aborted,
            elapsedMs: now() - this.startedAt, waits: this.waits, yields: this.yielded,
            interactionWaitMs: this.interactionWaitMs,
            maxObservedSliceMs: this.maxObservedSliceMs };
    }
}

/** Foreground calls supersede only their own channel; independent callers use keys. */
export class SearchExecutionRegistry {
    private channels = new Map<string, SearchExecution>();
    begin(key = 'foreground', external?: AbortSignal, isInteractionActive?: () => boolean,
        onProgress?: SearchProgressListener): SearchExecution {
        this.channels.get(key)?.cancel();
        const execution = new SearchExecution(external, 8, isInteractionActive, onProgress);
        this.channels.set(key, execution);
        return execution;
    }
    cancel(key?: string): void {
        if (key !== undefined) { this.channels.get(key)?.cancel(); this.channels.delete(key); }
        else { for (const execution of this.channels.values()) execution.cancel(); this.channels.clear(); }
    }
}

export function awaitSearch<T>(execution: SearchExecution | undefined, work: () => T | PromiseLike<T>): Promise<T> {
    return execution ? execution.run(work) : Promise.resolve().then(work);
}

/** A provider may be unavailable without ever settling its Promise. */
export class SearchProviderTimeoutError extends Error {
    constructor(readonly timeoutMs: number) {
        super(`Search provider did not respond within ${timeoutMs} ms`);
        this.name = 'SearchProviderTimeoutError';
    }
}

/** Bound a provider wait without cancelling a shared query or treating timeout as a miss. */
export async function awaitSearchWithTimeout<T>(
    execution: SearchExecution | undefined,
    work: () => T | PromiseLike<T>,
    timeoutMs: number,
): Promise<T> {
    execution?.check();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await awaitSearch(execution, () => {
            const pending = Promise.resolve().then(() => { execution?.check(); return work(); });
            const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new SearchProviderTimeoutError(timeoutMs)), timeoutMs);
            });
            // Promise.race observes a late provider rejection even after timeout.
            return Promise.race([pending, timeout]);
        });
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/** A cancelled query releases deferred launch timers and their captured bundles. */
export function scheduleSearchTask(execution: SearchExecution | undefined, work: () => void,
    delay: number): ReturnType<typeof setTimeout> | undefined {
    if (execution?.signal.aborted) return undefined;
    const signal = execution?.signal;
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        if (!signal?.aborted) work();
    }, delay);
    signal?.addEventListener('abort', abort, { once: true });
    return timer;
}

/** Bound independent I/O without changing result order or launching work after abort. */
export async function mapSearchLimited<T, R>(values: readonly T[], concurrency: number,
    work: (value: T, index: number) => Promise<R>, execution?: SearchExecution): Promise<R[]> {
    execution?.check();
    const out = new Array<R>(values.length);
    let next = 0;
    const slots = Math.floor(concurrency) || 1;
    const count = Math.max(1, Math.min(values.length, execution?.isInteractionBusy?.() ? Math.min(2, slots) : slots));
    await awaitSearch(execution, () => Promise.all(Array.from({ length: count }, async () => {
        while (next < values.length) {
            execution?.check();
            if (execution?.needsYield()) await execution.yield();
            const index = next++;
            // A sibling can reserve the last slot while this worker yields.
            if (index >= values.length) return;
            out[index] = await awaitSearch(execution, () => work(values[index], index));
        }
    })));
    return out;
}

/** Cooperative work shared by consumers with independent cancellation. */
export class SharedSearchWork<T> {
    private readonly execution = new SearchExecution();
    private readonly result: Promise<T>;
    private consumers = 0;
    private settled = false;

    constructor(work: (execution: SearchExecution) => Promise<T>, onSettled: () => void) {
        this.result = Promise.resolve().then(() => {
            this.execution.check();
            return work(this.execution);
        }).finally(() => {
            this.settled = true;
            onSettled();
        });
    }

    get cancelled(): boolean { return this.execution.signal.aborted; }

    async join(signal?: AbortSignal): Promise<T> {
        this.consumers++;
        try {
            return await waitForSearch(this.result, signal);
        } finally {
            if (--this.consumers === 0 && !this.settled) this.execution.cancel();
        }
    }
}

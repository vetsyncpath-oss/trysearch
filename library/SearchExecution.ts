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

/** A per-request budget shared by original, parent and deferred rounds. */
export class SearchExecution {
    readonly requestId = ++nextRequestId;
    private controller = new AbortController();
    readonly signal = this.controller.signal;
    private sliceStart = now();
    private sliceWorkMs = 0;
    private yielded = 0;
    private maxObservedSliceMs = 0;
    private waits = 0;
    private startedAt = now();
    private unlink?: () => void;

    constructor(external?: AbortSignal, private sliceBudgetMs = 8) {
        if (external) {
            const abort = () => this.cancel();
            external.addEventListener('abort', abort, { once: true });
            this.unlink = () => external.removeEventListener('abort', abort);
            if (external.aborted) this.cancel();
        }
    }
    check(): void { if (this.signal.aborted) throw new SearchCancelledError(this.requestId); }
    cancel(): void { this.controller.abort(); this.unlink?.(); this.unlink = undefined; }
    needsYield(): boolean { this.check(); return this.sliceWorkMs + now() - this.sliceStart >= this.sliceBudgetMs; }
    private observe(): void {
        const current = now();
        this.sliceWorkMs += current - this.sliceStart;
        this.maxObservedSliceMs = Math.max(this.maxObservedSliceMs, this.sliceWorkMs);
        this.sliceStart = current;
    }
    async yield(): Promise<void> {
        this.check(); this.observe(); this.yielded++;
        await waitForSearch(new Promise<void>(resolve => setTimeout(resolve, 0)), this.signal);
        this.sliceWorkMs = 0; this.sliceStart = now(); this.check();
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
            maxObservedSliceMs: this.maxObservedSliceMs };
    }
}

/** Foreground calls supersede only their own channel; independent callers use keys. */
export class SearchExecutionRegistry {
    private channels = new Map<string, SearchExecution>();
    begin(key = 'foreground', external?: AbortSignal): SearchExecution {
        this.channels.get(key)?.cancel();
        const execution = new SearchExecution(external);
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
    const count = Math.max(1, Math.min(values.length, Math.floor(concurrency) || 1));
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

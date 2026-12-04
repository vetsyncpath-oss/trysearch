import type { QueryTrace } from './SearchTrace';

type DiagnosticFields = Record<string, unknown>;

interface StageSummary {
    stage: string;
    occurrences: number;
    first: { ms: number; data: DiagnosticFields };
    latest: { ms: number; data: DiagnosticFields };
    totals: Record<string, number>;
}

export class SearchDiagnosticRun {
    private readonly startedAt = new Date().toISOString();
    private readonly startedMs = performance.now();
    private readonly stages = new Map<string, StageSummary>();
    private trace?: QueryTrace;

    constructor(
        private readonly id: number,
        private readonly query: string,
        private readonly mode: DiagnosticFields,
        signal: AbortSignal,
    ) {
        if (signal.aborted) this.record('request.cancelled');
        else signal.addEventListener('abort', () => this.record('request.cancelled'), { once: true });
    }

    /** A stage retains its first/latest checkpoint and exact totals, regardless of repeat count. */
    record(stage: string, data: DiagnosticFields = {}, increments: Record<string, number> = {}): void {
        const point = { ms: Math.round(performance.now() - this.startedMs), data };
        let summary = this.stages.get(stage);
        if (!summary) {
            summary = { stage, occurrences: 0, first: point, latest: point, totals: {} };
            this.stages.set(stage, summary);
        }
        summary.occurrences++;
        summary.latest = point;
        for (const [key, count] of Object.entries(increments)) {
            if (Number.isFinite(count)) summary.totals[key] = (summary.totals[key] ?? 0) + count;
        }
    }

    finish(trace: QueryTrace): void {
        const { candidates: _candidates, ...summary } = trace;
        this.trace = summary;
    }

    snapshot() {
        return {
            requestId: this.id, query: this.query, mode: this.mode, startedAt: this.startedAt,
            foreground: this.trace ?? null,
            checkpoints: [...this.stages.values()],
        };
    }
}

export class SearchDiagnosticsStore {
    private readonly history: SearchDiagnosticRun[] = [];
    private replacedRequests = 0;

    start(id: number, query: string, mode: DiagnosticFields, signal: AbortSignal): SearchDiagnosticRun {
        const run = new SearchDiagnosticRun(id, query, mode, signal);
        this.history.push(run);
        if (this.history.length > 6) {
            this.history.shift();
            this.replacedRequests++;
        }
        return run;
    }

    snapshot() {
        return {
            schema: 'trysearch-search-diagnostics-v1',
            capturedAt: new Date().toISOString(),
            replacedRequests: this.replacedRequests,
            searches: this.history.map(run => run.snapshot()),
        };
    }
}

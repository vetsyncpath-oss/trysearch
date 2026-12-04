import type { QueryTrace } from './SearchTrace';

type DiagnosticFields = Record<string, unknown>;

interface StageSummary {
    stage: string;
    occurrences: number;
    first: { ms: number; data: DiagnosticFields };
    latest: { ms: number; data: DiagnosticFields };
    totals: Record<string, number>;
}

interface CandidateDiagnosticPoint extends DiagnosticFields { stage: string; }
interface CandidateDiagnostic {
    key: string;
    heading: string;
    path: string;
    stages: Map<string, StageSummary>;
}

const MAX_TRACKED_CANDIDATES = 24;
const MAX_CANDIDATE_STAGES = 8;

export class SearchDiagnosticRun {
    private readonly startedAt = new Date().toISOString();
    private readonly startedMs = performance.now();
    private readonly stages = new Map<string, StageSummary>();
    private readonly candidates = new Map<string, CandidateDiagnostic>();
    private ignoredCandidateRegistrations = 0;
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

    watchCandidate(key: string, { heading, path, ...point }: CandidateDiagnosticPoint & { heading: string; path: string }): void {
        if (!this.candidates.has(key)) {
            if (this.candidates.size >= MAX_TRACKED_CANDIDATES) {
                this.ignoredCandidateRegistrations++;
                return;
            }
            this.candidates.set(key, { key, heading, path, stages: new Map() });
        }
        this.recordCandidate(key, point);
    }

    isCandidateWatched(key: string): boolean { return this.candidates.has(key); }

    recordCandidate(key: string, { stage, ...data }: CandidateDiagnosticPoint): void {
        const candidate = this.candidates.get(key);
        if (!candidate) return;
        const checkpoint = { ms: Math.round(performance.now() - this.startedMs), data };
        const previous = candidate.stages.get(stage);
        if (previous) {
            previous.latest = checkpoint;
            previous.occurrences++;
        } else if (candidate.stages.size < MAX_CANDIDATE_STAGES) {
            candidate.stages.set(stage, { stage, first: checkpoint, latest: checkpoint, occurrences: 1, totals: {} });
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
            trackedCandidates: [...this.candidates.values()].map(({ stages, ...candidate }) => ({
                ...candidate, checkpoints: [...stages.values()],
            })),
            ignoredCandidateRegistrations: this.ignoredCandidateRegistrations,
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

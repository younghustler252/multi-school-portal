import { TenantContext } from "../../database/prisma/tenant.context";
import { SweepGate } from "./sweep-gate";
import { PressureProbe, poolPressure, waitForRelief } from "./sweep-pressure";

/*
|--------------------------------------------------------------------------
| ALL-SCHOOL SWEEP RUNNER (R0.6)
| One BullMQ job = one sweep OCCURRENCE. This runs it: schools are read in keyset pages, each school's work runs inside that
| school's own tenant context, at most `gate.capacity` schools run at once (shared by every sweep in the process), and one
| school failing, or being slow, never stops the others.
|
| Recovery: the work done for one school is replay-safe (see docs/backend/ALL_SCHOOL_JOBS_R0_6.md, section 3), so recovery is
| "replay the page". After a page has FINISHED (never before) the cursor is saved in the job's progress. A retry or a redelivery
| of the same job resumes after that cursor, so a crash can replay at most one page and can never mark work done that was not.
| Nothing is enqueued, so there is no "enqueued but not recorded" gap either.
|
| Shutdown: when `shouldStop()` turns true no new school is started, the running ones finish, and the sweep throws
| SweepInterruptedError so the job FAILS (and is retried from the cursor) instead of being reported complete.
|--------------------------------------------------------------------------
*/
export interface SweepSchool { id: string; name: string; schemaName: string }

/** Where the schools come from: one keyset page at a time, ordered by id. */
export interface SweepSource { findSweepPage(page: { after?: string; limit: number }): Promise<SweepSchool[]> }

/** The parts of a BullMQ job the sweep uses. */
export interface SweepJob {
    id?: string | number; attemptsMade?: number; timestamp?: number; processedOn?: number; progress?: unknown;
    updateProgress(progress: object): Promise<void>;
}

export interface SweepContext {
    sweep: string;
    occurrenceId: string;
    /** Stable for (sweep, occurrence, school): the same on every retry, replay or duplicate delivery. */
    idempotencyKey: string;
}

export type SweepOutcome = "completed" | "completed_with_failures" | "interrupted";

export interface SweepReport {
    sweep: string; occurrenceId: string; attempt: number; queueLagMs: number | null;
    resumedAfter: string | null; cursor: string | null;
    pages: number; discovered: number; completed: number; failed: number;
    durationMs: number; schoolMs: { avg: number; p95: number; max: number };
    peakConcurrent: number; gateCapacity: number; pageSize: number;
    pressureWaits: number; pressureWaitMs: number; pressureTimeouts: number;
    outcome: SweepOutcome;
    failures: Array<{ schoolId: string; error: string }>;      // first 20, message truncated; no tenant data
}

export class SweepInterruptedError extends Error {
    constructor(readonly report: SweepReport) {
        super(`Sweep "${report.sweep}" (occurrence ${report.occurrenceId}) was interrupted by shutdown after ${report.completed} schools; it resumes after cursor ${report.cursor ?? "(start)"}`);
        this.name = "SweepInterruptedError";
    }
}

/** What a caller (the worker) may pass to a use case that runs a sweep. Everything is optional: the shared gate and page size are the defaults. */
export interface SweepRunControl { job?: SweepJob; shouldStop?: () => boolean; gate?: SweepGate; pageSize?: number }

export interface RunSweepOptions {
    sweep: string;
    source: SweepSource;
    /** The per-school work. Runs inside the school's tenant context. Throwing marks the school failed; the sweep carries on. */
    runSchool: (school: SweepSchool, ctx: SweepContext) => Promise<unknown>;
    /** Called (inside no tenant context) for a school whose work threw, e.g. to write an audit entry. Its own errors are swallowed. */
    onFailure?: (school: SweepSchool, error: unknown, ctx: SweepContext) => Promise<void>;
    job?: SweepJob;
    occurrenceId?: string;
    gate: SweepGate;
    pageSize: number;
    shouldStop?: () => boolean;
    /** Opens the school's tenant context. Default: TenantContext.run. Tests may replace it. */
    inSchool?: <T>(school: SweepSchool, fn: () => Promise<T>) => Promise<T>;
    pressure?: PressureProbe;
    pressureMaxWaitMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string, data: SweepReport) => void;
}

const defaultInSchool = <T>(school: SweepSchool, fn: () => Promise<T>): Promise<T> =>
    TenantContext.run({ tenantSchema: school.schemaName, schoolId: school.id }, fn);

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

function readCheckpoint(job: SweepJob | undefined, sweep: string, occurrenceId: string): string | null {
    const p = job?.progress as { sweep?: unknown; occurrenceId?: unknown; after?: unknown } | undefined;
    return p && typeof p === "object" && p.sweep === sweep && p.occurrenceId === occurrenceId && typeof p.after === "string" ? p.after : null;
}

export async function runSchoolSweep(o: RunSweepOptions): Promise<SweepReport> {
    const now = o.now ?? Date.now;
    const startedAt = now();
    const occurrenceId = o.occurrenceId ?? (o.job?.id !== undefined ? String(o.job.id) : `manual-${startedAt}`);
    const inSchool = o.inSchool ?? defaultInSchool;
    const probe = o.pressure ?? poolPressure;
    const pressureMaxWaitMs = o.pressureMaxWaitMs ?? 2_000;

    const resumedAfter = readCheckpoint(o.job, o.sweep, occurrenceId);
    let after: string | null = resumedAfter;
    const durations: number[] = [];
    const failures: SweepReport["failures"] = [];
    let pages = 0, discovered = 0, completed = 0, failed = 0, running = 0, peak = 0;
    let pressureWaits = 0, pressureWaitMs = 0, pressureTimeouts = 0;
    let interrupted = false;

    const runOne = async (school: SweepSchool): Promise<void> => {
        const ctx: SweepContext = { sweep: o.sweep, occurrenceId, idempotencyKey: `${o.sweep}:${occurrenceId}:${school.id}` };
        const t0 = now();
        running++; if (running > peak) peak = running;
        try {
            await inSchool(school, () => o.runSchool(school, ctx));
            completed++;
        } catch (error) {
            failed++;
            if (failures.length < 20) failures.push({ schoolId: school.id, error: message(error) });
            try { await o.onFailure?.(school, error, ctx); } catch { /* recording a failure must never break the sweep */ }
        } finally {
            running--;
            durations.push(now() - t0);
        }
    };

    for (;;) {
        if (o.shouldStop?.()) { interrupted = true; break; }
        const page = await o.source.findSweepPage({ ...(after ? { after } : {}), limit: o.pageSize });
        if (!page.length) break;
        discovered += page.length;

        // At most `gate.capacity` lanes pull schools from this page; the gate also caps ALL sweeps in the process together.
        let next = 0;
        const lane = async (): Promise<void> => {
            for (;;) {
                if (o.shouldStop?.()) { interrupted = true; return; }
                const i = next++;
                if (i >= page.length) return;
                const school = page[i];
                const relief = await waitForRelief(probe, pressureMaxWaitMs, o.sleep, now);
                if (relief.waitedMs > 0) { pressureWaits++; pressureWaitMs += relief.waitedMs; if (relief.timedOut) pressureTimeouts++; }
                await o.gate.run(async () => {
                    if (o.shouldStop?.()) { interrupted = true; return; }
                    await runOne(school);
                });
            }
        };
        await Promise.all(Array.from({ length: Math.min(page.length, o.gate.capacity) }, lane));
        if (interrupted) break;                       // the page is not finished: the cursor stays where it was, the page is replayed later

        pages++;
        after = page[page.length - 1].id;
        try {
            await o.job?.updateProgress({ sweep: o.sweep, occurrenceId, after, pages, completed, failed });
        } catch { /* the cursor only saves work: if it cannot be written the page is simply replayed (it is replay-safe) */ }
        if (page.length < o.pageSize) break;
    }

    const sorted = [...durations].sort((a, b) => a - b);
    const report: SweepReport = {
        sweep: o.sweep, occurrenceId, attempt: (o.job?.attemptsMade ?? 0) + 1,
        queueLagMs: o.job?.timestamp !== undefined && o.job.processedOn !== undefined ? Math.max(0, o.job.processedOn - o.job.timestamp) : null,
        resumedAfter, cursor: after, pages, discovered, completed, failed,
        durationMs: now() - startedAt,
        schoolMs: { avg: sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : 0, p95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : 0, max: sorted.length ? sorted[sorted.length - 1] : 0 },
        peakConcurrent: peak, gateCapacity: o.gate.capacity, pageSize: o.pageSize,
        pressureWaits, pressureWaitMs, pressureTimeouts,
        outcome: interrupted ? "interrupted" : failed ? "completed_with_failures" : "completed",
        failures,
    };
    (o.log ?? ((line, data) => console.log(line, JSON.stringify(data))))(`📊 Sweep ${o.sweep}`, report);
    if (interrupted) throw new SweepInterruptedError(report);
    return report;
}

/** Adapts a plain list (tests, or a caller that already has the schools) to the keyset interface, keeping the list's order. */
export function listSweepSource(list: () => Promise<SweepSchool[]>): SweepSource {
    return {
        async findSweepPage({ after, limit }) {
            const all = await list();
            const start = after ? all.findIndex(s => s.id === after) + 1 : 0;
            return all.slice(start, start + limit);
        },
    };
}

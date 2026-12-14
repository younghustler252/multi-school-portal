import { TenantContext } from "../../database/prisma/tenant.context";
import { SweepGate } from "./sweep-gate";
import { PressureProbe, poolPressure, waitForRelief, isSqueezed } from "./sweep-pressure";

/*
|--------------------------------------------------------------------------
| ALL-SCHOOL SWEEP RUNNER (R0.6)
| One BullMQ job = one sweep OCCURRENCE. This runs it: schools are read in keyset pages, each school's work runs inside that
| school's own tenant context, at most `gate.capacity` schools run at once (shared by every sweep in the process), and one
| school failing, or being slow, never stops the others.
|
| CHECKPOINT CONTRACT (job.progress, one write per page):   { sweep, occurrenceId, after, pending: [school, ...] }
|   after    every school with an id <= after has been ATTEMPTED in this occurrence.
|   pending  the schools in that range whose work has NOT succeeded (they failed). Their identity is stored with the cursor.
| The two are written together, in one write, only after a whole page has finished. So the cursor can never move past a school
| that failed without that school being recorded as pending: a school is either done or in `pending`, never silently skipped.
| A crash can replay at most one page (the work is replay-safe, see docs/backend/ALL_SCHOOL_JOBS_R0_6.md section 3) and can never
| mark work done that was not done.
|
| ATTEMPT = one run of the job. A new attempt of the SAME occurrence (BullMQ retry, or redelivery of a stalled job) first retries
| the pending schools (successes are removed from `pending` at once), then continues the walk after `after`. Schools that already
| succeeded are not run again. A new occurrence (the next scheduler tick) starts from the beginning.
|
| OUTCOME
|   completed    every school done, nothing pending.
|   incomplete   some schools are still pending (or too many failed: see MAX_PENDING_SCHOOLS). The workers FAIL the job
|                (SweepIncompleteError) so it is not reported as complete: BullMQ retries it from the checkpoint if the queue gives it
|                attempts left, otherwise the next scheduled occurrence redoes everything. Nothing is retried inside one attempt.
|   interrupted  shutdown: no new school started, running ones finished, SweepInterruptedError is thrown (same retry rules).
|
| BACKPRESSURE. Before starting a school the sweep checks whether the database is squeezed (someone waits for a tenant pool or a
| connection). If so it waits, in growing steps, up to `pressureMaxWaitMs`. If the squeeze is STILL there after that wait, the sweep
| does not give up and does not carry on at full speed: it asks the shared gate for ONE-SCHOOL-AT-A-TIME (SweepGate.enterFallback) and
| keeps going that way for the rest of the pressure episode, without waiting again for every school. The first time it sees the
| database relieved it hands the full capacity back. The fallback is always released when the sweep ends, however it ends. It only
| lowers sweep concurrency; no pool size, worker setting or cadence changes.
|--------------------------------------------------------------------------
*/
/** Most failed schools one occurrence will carry. More than this means something systemic (database down, bad deploy): the sweep stops
 *  at once instead of walking every remaining school into the same failure, and the job fails. Bounded so the checkpoint stays small. */
export const MAX_PENDING_SCHOOLS = 100;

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

export type SweepOutcome = "completed" | "incomplete" | "interrupted";

export interface SweepReport {
    sweep: string; occurrenceId: string; attempt: number; queueLagMs: number | null;
    resumedAfter: string | null; cursor: string | null;
    /** Schools carried over from an earlier attempt of this occurrence and retried first. */
    resumedPending: number;
    /** Schools still not done when this attempt ended (they stay in the checkpoint). */
    pending: number; pendingSchoolIds: string[];            // first 20 ids
    /** Too many schools failed, so the sweep stopped walking (see MAX_PENDING_SCHOOLS). */
    circuitBroken: boolean;
    checkpointWriteFailures: number;
    pages: number; discovered: number; completed: number; failed: number;
    durationMs: number; schoolMs: { avg: number; p95: number; max: number };
    peakConcurrent: number; gateCapacity: number; pageSize: number;
    pressureWaits: number; pressureWaitMs: number; pressureTimeouts: number;
    /** Times this sweep dropped to one school at a time because the squeeze outlasted the wait, and how many schools it started that way. */
    pressureFallbacks: number; fallbackSchools: number;
    outcome: SweepOutcome;
    failures: Array<{ schoolId: string; error: string }>;      // first 20, message truncated; no tenant data
}

export class SweepInterruptedError extends Error {
    constructor(readonly report: SweepReport) {
        super(`Sweep "${report.sweep}" (occurrence ${report.occurrenceId}) was interrupted by shutdown after ${report.completed} schools; the checkpoint is at cursor ${report.cursor ?? "(start)"} with ${report.pending} school(s) pending, for a retry of this occurrence to resume from`);
        this.name = "SweepInterruptedError";
    }
}

/** The sweep finished its attempt with schools still not done. Thrown by the WORKER (after it has logged the summary), never by the runner. */
export class SweepIncompleteError extends Error {
    constructor(readonly report: SweepReport) {
        super(`Sweep "${report.sweep}" (occurrence ${report.occurrenceId}, attempt ${report.attempt}) left ${report.pending} school(s) not done${report.circuitBroken ? ` (stopped early: more than ${MAX_PENDING_SCHOOLS} failed)` : ""}: ${report.pendingSchoolIds.join(", ")}${report.pending > report.pendingSchoolIds.length ? ", ..." : ""}`);
        this.name = "SweepIncompleteError";
    }
}

/** What a caller (the worker) may pass to a use case that runs a sweep. Everything is optional: the shared gate and page size are the defaults. */
export interface SweepRunControl { job?: SweepJob; shouldStop?: () => boolean; gate?: SweepGate; pageSize?: number; onReport?: (report: SweepReport) => void }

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
    /** Receives the final report (also for an interrupted sweep, just before SweepInterruptedError is thrown). */
    onReport?: (report: SweepReport) => void;
}

const defaultInSchool = <T>(school: SweepSchool, fn: () => Promise<T>): Promise<T> =>
    TenantContext.run({ tenantSchema: school.schemaName, schoolId: school.id }, fn);

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

interface Checkpoint { after: string | null; pending: SweepSchool[] }

const isSchool = (x: any): x is SweepSchool => !!x && typeof x.id === "string" && typeof x.name === "string" && typeof x.schemaName === "string";

/** Reads the checkpoint of THIS sweep and occurrence from job.progress; anything else (another sweep, another occurrence, nothing) is "start from the beginning". */
function readCheckpoint(job: SweepJob | undefined, sweep: string, occurrenceId: string): Checkpoint {
    const p = job?.progress as { sweep?: unknown; occurrenceId?: unknown; after?: unknown; pending?: unknown } | undefined;
    if (!p || typeof p !== "object" || p.sweep !== sweep || p.occurrenceId !== occurrenceId) return { after: null, pending: [] };
    return { after: typeof p.after === "string" ? p.after : null, pending: Array.isArray(p.pending) ? p.pending.filter(isSchool).map(({ id, name, schemaName }) => ({ id, name, schemaName })) : [] };
}

export async function runSchoolSweep(o: RunSweepOptions): Promise<SweepReport> {
    const now = o.now ?? Date.now;
    const startedAt = now();
    const occurrenceId = o.occurrenceId ?? (o.job?.id !== undefined ? String(o.job.id) : `manual-${startedAt}`);
    const inSchool = o.inSchool ?? defaultInSchool;
    const probe = o.pressure ?? poolPressure;
    const pressureMaxWaitMs = o.pressureMaxWaitMs ?? 2_000;

    const checkpoint = readCheckpoint(o.job, o.sweep, occurrenceId);
    const resumedAfter = checkpoint.after;
    let after: string | null = resumedAfter;
    /** Schools whose work has not succeeded in this occurrence. Everything that is not here and is <= `after` is done. */
    const pending = new Map<string, SweepSchool>(checkpoint.pending.map(s => [s.id, s]));
    const resumedPending = pending.size;
    const durations: number[] = [];
    const failures: SweepReport["failures"] = [];
    let pages = 0, discovered = resumedPending, completed = 0, failed = 0, running = 0, peak = 0;
    let pressureWaits = 0, pressureWaitMs = 0, pressureTimeouts = 0, pressureFallbacks = 0, fallbackSchools = 0, checkpointWriteFailures = 0;
    /** This run's claim on the gate's one-at-a-time mode (the gate is shared by every sweep, so the claim is per run). */
    const fallbackOwner = {};
    let interrupted = false, circuitBroken = false, fallbackActive = false;

    /** Runs one school. Returns whether its work succeeded; a failure is recorded and never thrown. */
    const runOne = async (school: SweepSchool): Promise<boolean> => {
        const ctx: SweepContext = { sweep: o.sweep, occurrenceId, idempotencyKey: `${o.sweep}:${occurrenceId}:${school.id}` };
        const t0 = now();
        running++; if (running > peak) peak = running;
        if (o.gate.inFallback) fallbackSchools++;
        try {
            await inSchool(school, () => o.runSchool(school, ctx));
            completed++;
            return true;
        } catch (error) {
            failed++;
            if (failures.length < 20) failures.push({ schoolId: school.id, error: message(error) });
            try { await o.onFailure?.(school, error, ctx); } catch { /* recording a failure must never break the sweep */ }
            return false;
        } finally {
            running--;
            durations.push(now() - t0);
        }
    };

    /** Backpressure, asked before every school is started. See the BACKPRESSURE note at the top of the file. */
    const beforeDispatch = async (): Promise<void> => {
        if (fallbackActive) {
            // Already one at a time for this episode: no second wait. The first time the database is relieved, full capacity returns.
            if (!isSqueezed(probe())) { o.gate.leaveFallback(fallbackOwner); fallbackActive = false; }
            return;
        }
        const relief = await waitForRelief(probe, pressureMaxWaitMs, o.sleep, now);
        if (relief.waitedMs > 0) { pressureWaits++; pressureWaitMs += relief.waitedMs; if (relief.timedOut) pressureTimeouts++; }
        if (relief.timedOut) {
            if (o.gate.enterFallback(fallbackOwner)) { fallbackActive = true; pressureFallbacks++; }
        } else if (fallbackActive) {
            o.gate.leaveFallback(fallbackOwner); fallbackActive = false;   // another lane already dropped to one at a time, and the squeeze has now gone
        }
    };

    /** Runs `list` through at most `gate.capacity` lanes. Resolves with the outcome of every school that was STARTED (a stop leaves the rest out). */
    const runSchools = async (list: SweepSchool[]): Promise<Map<string, boolean>> => {
        const results = new Map<string, boolean>();
        let next = 0;
        const lane = async (): Promise<void> => {
            for (;;) {
                if (o.shouldStop?.()) { interrupted = true; return; }
                const i = next++;
                if (i >= list.length) return;
                const school = list[i];
                await beforeDispatch();
                await o.gate.run(async () => {
                    if (o.shouldStop?.()) { interrupted = true; return; }
                    results.set(school.id, await runOne(school));
                });
            }
        };
        await Promise.all(Array.from({ length: Math.min(list.length, o.gate.capacity) }, lane));
        return results;
    };

    /** One write holds BOTH the cursor and the failed schools, so they can never disagree. If it cannot be written the last good checkpoint stays and the work since is replayed. */
    const persist = async (): Promise<void> => {
        try { await o.job?.updateProgress({ sweep: o.sweep, occurrenceId, after, pending: [...pending.values()], pages, completed, failed }); }
        catch { checkpointWriteFailures++; }
    };

    try {
    // 1. Schools an earlier attempt of this occurrence could not finish go first. A success is recorded right away.
    if (pending.size) {
        const results = await runSchools([...pending.values()]);
        for (const [id, ok] of results) if (ok) pending.delete(id);
        if (results.size) await persist();
    }

    // 2. Walk the rest, page by page.
    while (!interrupted) {
        if (o.shouldStop?.()) { interrupted = true; break; }
        const page = await o.source.findSweepPage({ ...(after ? { after } : {}), limit: o.pageSize });
        if (!page.length) break;
        discovered += page.length;

        const results = await runSchools(page);
        if (interrupted) break;                       // the page is not finished: the cursor stays where it was, the page is replayed later

        for (const school of page) if (results.get(school.id) === false) pending.set(school.id, school);
        if (pending.size > MAX_PENDING_SCHOOLS) { circuitBroken = true; break; }   // systemic failure: stop, do NOT move the cursor past this page

        pages++;
        after = page[page.length - 1].id;
        await persist();                              // cursor and pending move together
        if (page.length < o.pageSize) break;
    }
    } finally {
        // however the sweep ends (done, interrupted, circuit broken, or an unexpected error) it must not leave the shared gate reduced
        o.gate.leaveFallback(fallbackOwner); fallbackActive = false;
    }

    const sorted = [...durations].sort((a, b) => a - b);
    const outcome: SweepOutcome = interrupted ? "interrupted" : (pending.size > 0 || circuitBroken) ? "incomplete" : "completed";
    const report: SweepReport = {
        sweep: o.sweep, occurrenceId, attempt: (o.job?.attemptsMade ?? 0) + 1,
        queueLagMs: o.job?.timestamp !== undefined && o.job.processedOn !== undefined ? Math.max(0, o.job.processedOn - o.job.timestamp) : null,
        resumedAfter, cursor: after, resumedPending, pending: pending.size, pendingSchoolIds: [...pending.keys()].slice(0, 20), circuitBroken, checkpointWriteFailures,
        pages, discovered, completed, failed,
        durationMs: now() - startedAt,
        schoolMs: { avg: sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : 0, p95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : 0, max: sorted.length ? sorted[sorted.length - 1] : 0 },
        peakConcurrent: peak, gateCapacity: o.gate.capacity, pageSize: o.pageSize,
        pressureWaits, pressureWaitMs, pressureTimeouts, pressureFallbacks, fallbackSchools,
        outcome,
        failures,
    };
    (o.log ?? ((line, data) => console.log(line, JSON.stringify(data))))(`📊 Sweep ${o.sweep}`, report);
    o.onReport?.(report);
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

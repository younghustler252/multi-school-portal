import { jobResources } from "../lifecycle/resource-registry";
import { SweepIncompleteError, SweepInterruptedError, SweepJob, SweepReport, SweepRunControl } from "./school-sweep";

/*
|--------------------------------------------------------------------------
| WORKER SIDE OF A SWEEP (R0.6)
| What the three sweep workers share: how a job starts a sweep, how it learns the sweep did not finish, and what it says about a
| job that failed because of that.
|
| What happens to a sweep job that did NOT finish depends on the queue, and is the queue's EXISTING retry policy (R0.6 changes none):
|
|   queue            attempts   shutdown-interrupted or incomplete job
|   automation       1 (default) the job fails and is not retried. The next tick (5 min) is a NEW occurrence and starts from the beginning.
|   audit-outbox     1           same, next tick in 60 s.
|   ledger-integrity 2           attempt 2 resumes the SAME occurrence from its checkpoint: pending schools first, then the rest of the walk.
|
| Whatever the queue, a job that BullMQ redelivers after a stall (a forced shutdown, R0.7) is the same job, so it resumes from its checkpoint too.
|--------------------------------------------------------------------------
*/
export interface WorkerSweepJob extends SweepJob { opts?: { attempts?: number } }

/** `shouldStop` is overridable for tests only; the workers use the default: stop when the process is shutting down (R0.7). */
export function beginWorkerSweep(job: WorkerSweepJob, opts: { shouldStop?: () => boolean } = {}): { control: SweepRunControl; assertResolved: () => void } {
    let report: SweepReport | undefined;
    return {
        control: { job, shouldStop: opts.shouldStop ?? (() => jobResources.state !== "open"), onReport: r => { report = r; } },
        /** Call after the summary has been logged and reported: fails the job (SweepIncompleteError) if schools were left not done. */
        assertResolved: () => { if (report?.outcome === "incomplete") throw new SweepIncompleteError(report); },
    };
}

/** True when BullMQ will run this job again after this failure (attempts left). Reads the job's real options, so it cannot drift from the queue. */
export const willBeRetried = (job: { attemptsMade?: number; opts?: { attempts?: number } } | undefined): boolean =>
    !!job && (job.attemptsMade ?? 0) < (job.opts?.attempts ?? 1);

/**
 * For the workers' "failed" handlers. Returns the log line for a failure that is a sweep's own outcome (interrupted or incomplete), or
 * undefined for any other error (the worker then reports it as before). These are not sent to Sentry: the failing schools were already
 * reported when they failed, and a shutdown interruption is expected.
 */
export function describeSweepFailure(label: string, job: (WorkerSweepJob & { attemptsMade?: number }) | undefined, err: Error): { level: "warn" | "error"; line: string } | undefined {
    const next = willBeRetried(job)
        ? `attempt ${(job?.attemptsMade ?? 0) + 1} of ${job?.opts?.attempts} will resume this occurrence from its checkpoint`
        : "it will not be retried (no attempts left); the next scheduled run starts a new occurrence";
    if (err instanceof SweepInterruptedError || err.name === "SweepInterruptedError") return { level: "warn", line: `⏸️  ${label} job ${job?.id} interrupted by shutdown; ${next}` };
    if (err instanceof SweepIncompleteError || err.name === "SweepIncompleteError") return { level: "error", line: `❌ ${label} job ${job?.id} left schools not done (${err.message}); ${next}` };
    return undefined;
}

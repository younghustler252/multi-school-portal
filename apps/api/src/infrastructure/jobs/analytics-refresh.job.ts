import { runRefresh, type RefreshEngineDeps, type RefreshSummary } from "../../modules/analytics/refresh/refresh-engine";
import { toStoredFailure } from "../../modules/analytics/refresh/refresh.failures";
import { sanitizeSignal, type RefreshSignals, type SignalEvent, type SignalFields } from "../../modules/analytics/refresh/refresh.signals";

/*
| The job body, separated from the BullMQ Worker (which needs Redis at import time) so tests can drive it with fakes.
| - `job.data` is never read: nothing from the queue influences which schools are read.
| - An unexpected error is replaced by an Error carrying ONE closed code before it reaches BullMQ (failedReason is stored in Redis and
|   shown in bull-board) and Sentry: the raw database error never leaves this function.
| - Sentry receives sanitized aggregate fields only, and only for an aborted run.
*/
export interface JobLike { timestamp?: number; processedOn?: number }
export interface SentryLike { captureMessage(message: string, context: { level: "error" | "warning"; tags: Record<string, string>; extra: Record<string, unknown> }): unknown }

export function sentrySignals(inner: RefreshSignals, sentry: SentryLike): RefreshSignals {
    return {
        emit(event: SignalEvent, fields: SignalFields) {
            inner.emit(event, fields);
            const s = sanitizeSignal(event, fields as Record<string, unknown>);
            if (event === "run_finished" && s.fields.outcome === "aborted")
                sentry.captureMessage("Analytics refresh run aborted", { level: "error", tags: { stopReason: String(s.fields.stopReason ?? "none") }, extra: s.fields });
        },
    };
}

export async function runAnalyticsRefreshJob(job: JobLike, build: (queueLagMs: number | undefined) => RefreshEngineDeps): Promise<RefreshSummary> {
    const lag = job.processedOn !== undefined && job.timestamp !== undefined ? Math.max(0, job.processedOn - job.timestamp) : undefined;
    try {
        return await runRefresh(build(lag), { trigger: "schedule", ...(lag !== undefined ? { queueLagMs: lag } : {}) });
    } catch (error) {
        throw new Error(`analytics refresh failed (${toStoredFailure(error)})`);
    }
}

const SAFE_FAILURE = /^analytics refresh failed \((timeout|pool_capacity|schema_error|connection_error|unknown)\)$/;
/** What a failed-job handler may log or send: the closed-code message this file creates, or a fixed generic text. Never anything else. */
export const safeJobFailure = (err: unknown): string => (err instanceof Error && SAFE_FAILURE.test(err.message) ? err.message : "analytics refresh failed (unclassified)");

export interface RefreshRunState { envEnabled: () => boolean; isPaused: () => Promise<boolean>; isShuttingDown: () => boolean }

/** False stops the sweep before its next school; the schools not reached are read first next time. If the pause state cannot be read, stop. */
export async function refreshMayContinue(state: RefreshRunState): Promise<boolean> {
    try { return !state.isShuttingDown() && state.envEnabled() && !(await state.isPaused()); }
    catch { return false; }
}

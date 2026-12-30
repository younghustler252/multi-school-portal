// R5.2 S6.3: policy constants of the bounded refresh engine. Targets and limits, NOT measured guarantees (S6.6 measures later).

/** Existing BullMQ stack (infrastructure/jobs): one repeatable job on the existing worker process. No separate deployment, no extra DB connection. */
export const REFRESH_QUEUE_NAME = "analytics-refresh";
export const REFRESH_SCHEDULER_ID = "analytics-refresh-sweep";
/** Every 15 minutes at minute 2, 17, 32, 47 (offset from the :00/:15 jobs of other schedulers). Evaluated in ONE documented zone. */
export const REFRESH_CRON = "2,17,32,47 * * * *";
export const REFRESH_TIME_ZONE = "Africa/Lagos";

/** Freshness policy targets (design 7.2.2). The read path applies the same numbers; one source of truth. */
export const FRESHNESS_POLICY = Object.freeze({
    sweepIntervalMs: 15 * 60_000,
    staleAfterMs: 30 * 60_000,
    hardStaleAfterMs: 2 * 60 * 60_000,
});

export interface RefreshLimits {
    /** Database time ONE school may use (each statement gets what is left as statement_timeout). */
    perSchoolTimeoutMs: number;
    /** Database time for each platform read (candidate list). */
    populationTimeoutMs: number;
    /** After this, no further school is started and the run ends `partial`. Must be below leaseTtlMs. */
    runDeadlineMs: number;
    /** An unfinished run older than this is treated as dead (worker crash) and aborted by the next run. */
    leaseTtlMs: number;
    /** Pressure gate: wait this long, re-sample, up to the two bounds below, then abort the run (never push through). */
    pressurePauseMs: number;
    maxPauseMsPerSchool: number;
    maxTotalPauseMs: number;
    /** Run summaries and closed failure codes are kept this long (owner decision A5; mirrors REFRESH_RUN_RETENTION_DAYS). */
    runRetentionDays: number;
}

export const DEFAULT_REFRESH_LIMITS: RefreshLimits = Object.freeze({
    perSchoolTimeoutMs: 2_000,
    populationTimeoutMs: 3_000,
    runDeadlineMs: 10 * 60_000,
    leaseTtlMs: 12 * 60_000,
    pressurePauseMs: 500,
    maxPauseMsPerSchool: 10_000,
    maxTotalPauseMs: 120_000,
    runRetentionDays: 30,
});

/** Per-process tenant-read concurrency. Fixed at 1 (owner decision). It is a constant, not a setting: raising it is a reviewed code change. */
export const REFRESH_TENANT_READ_CONCURRENCY = 1 as const;

/**
 * Emergency switch (env, read at call time): ANALYTICS_REFRESH_ENABLED=false|0|off|no stops new runs and ends a running run between
 * schools. Changing an env var needs a worker restart; the live lever is pausing the BullMQ queue (also honoured between schools).
 */
export function refreshEnabledByEnv(env: Record<string, string | undefined> = process.env): boolean {
    const v = (env.ANALYTICS_REFRESH_ENABLED ?? "").trim().toLowerCase();
    return !["false", "0", "off", "no"].includes(v);
}

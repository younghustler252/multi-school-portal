import type { JobsOptions, WorkerOptions } from "bullmq";

/*
|--------------------------------------------------------------------------
| CLASS PDF QUEUE SETTINGS (R2.4 S2, provisional under D6)
| Every number is an owner-approved PROVISIONAL value, overridable by environment, to be revisited once PD-5 volumes and
| render times are measured. The job-record retention below applies to BullMQ job records ONLY; it is not the class-PDF
| cache period (D5), which is a separate decision.
|--------------------------------------------------------------------------
*/
export interface ClassPdfQueueSettings {
    attempts: number;
    backoffDelayMs: number;
    failedRetentionAgeSeconds: number;
    failedRetentionCount: number;
    completedRetentionAgeSeconds: number;
    completedRetentionCount: number;
    lockDurationMs: number;
    stalledIntervalMs: number;
    maxStalledCount: number;
    cleanupLimit: number;
}

export const CLASS_PDF_QUEUE_ENV: Record<keyof ClassPdfQueueSettings, string> = {
    attempts: "CLASS_PDF_ATTEMPTS",
    backoffDelayMs: "CLASS_PDF_BACKOFF_MS",
    failedRetentionAgeSeconds: "CLASS_PDF_FAILED_RETENTION_SECONDS",
    failedRetentionCount: "CLASS_PDF_FAILED_RETENTION_COUNT",
    completedRetentionAgeSeconds: "CLASS_PDF_COMPLETED_RETENTION_SECONDS",
    completedRetentionCount: "CLASS_PDF_COMPLETED_RETENTION_COUNT",
    lockDurationMs: "CLASS_PDF_LOCK_DURATION_MS",
    stalledIntervalMs: "CLASS_PDF_STALLED_INTERVAL_MS",
    maxStalledCount: "CLASS_PDF_MAX_STALLED_COUNT",
    cleanupLimit: "CLASS_PDF_CLEANUP_LIMIT",
};

export const CLASS_PDF_QUEUE_DEFAULTS: Readonly<ClassPdfQueueSettings> = Object.freeze({
    attempts: 2,
    backoffDelayMs: 5_000,
    failedRetentionAgeSeconds: 24 * 60 * 60,
    failedRetentionCount: 500,
    completedRetentionAgeSeconds: 60 * 60,
    completedRetentionCount: 500,
    lockDurationMs: 30_000,
    stalledIntervalMs: 30_000,
    maxStalledCount: 1,
    cleanupLimit: 100,
});

/** Defaults, overridden by environment. A value that is not a positive whole number is refused loudly rather than silently ignored. */
export function loadClassPdfQueueSettings(env: NodeJS.ProcessEnv = process.env): ClassPdfQueueSettings {
    const out = { ...CLASS_PDF_QUEUE_DEFAULTS } as ClassPdfQueueSettings;
    for (const key of Object.keys(CLASS_PDF_QUEUE_ENV) as Array<keyof ClassPdfQueueSettings>) {
        const raw = env[CLASS_PDF_QUEUE_ENV[key]];
        if (raw === undefined || raw === "") continue;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) throw new Error(`${CLASS_PDF_QUEUE_ENV[key]} must be a positive whole number, got "${raw}"`);
        out[key] = n;
    }
    return out;
}

export const classPdfSettings: ClassPdfQueueSettings = loadClassPdfQueueSettings();

export const classPdfJobOptions = (s: ClassPdfQueueSettings = classPdfSettings): Pick<JobsOptions, "attempts" | "backoff" | "removeOnComplete" | "removeOnFail"> => ({
    attempts: s.attempts,
    backoff: { type: "exponential", delay: s.backoffDelayMs },
    removeOnComplete: { age: s.completedRetentionAgeSeconds, count: s.completedRetentionCount },
    removeOnFail: { age: s.failedRetentionAgeSeconds, count: s.failedRetentionCount },
});

export const classPdfWorkerOptions = (s: ClassPdfQueueSettings = classPdfSettings): Pick<WorkerOptions, "concurrency" | "lockDuration" | "stalledInterval" | "maxStalledCount"> => ({
    concurrency: 1,
    lockDuration: s.lockDurationMs,
    stalledInterval: s.stalledIntervalMs,
    maxStalledCount: s.maxStalledCount,
});

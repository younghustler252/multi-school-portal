import * as Sentry from "@sentry/node";
import { Worker } from "bullmq";
import { redisConnection } from "../connection";
import { analyticsRefreshQueue } from "../queues/analytics-refresh.queue";
import { createRefreshEngineDeps } from "../../../modules/analytics/refresh/create-refresh-engine";
import { refreshEnabledByEnv, REFRESH_QUEUE_NAME } from "../../../modules/analytics/refresh/refresh.config";
import { consoleRefreshSignals } from "../../../modules/analytics/refresh/refresh.signals";
import { runAnalyticsRefreshJob, safeJobFailure, sentrySignals } from "../analytics-refresh.job";

/* Thin wiring only; the behaviour is in modules/analytics/refresh (pure, tested) and analytics-refresh.job.ts. concurrency 1: one sweep at a time per process. */
const control = {
    // Env flag AND the live queue pause are both honoured between schools. If Redis cannot answer, fail closed (stop).
    enabled: async () => { try { return refreshEnabledByEnv() && !(await analyticsRefreshQueue.isPaused()); } catch { return false; } },
};
const signals = sentrySignals(consoleRefreshSignals(), Sentry);

export const analyticsRefreshWorker = new Worker(
    REFRESH_QUEUE_NAME,
    async (job) => runAnalyticsRefreshJob(job, () => createRefreshEngineDeps(control, signals)),
    { connection: redisConnection, concurrency: 1 },
);

analyticsRefreshWorker.on("failed", (_job, err) => {
    const message = safeJobFailure(err);                                    // a closed-code message or a fixed text, never the raw error
    console.error(`❌ ${message}`);
    Sentry.captureMessage("Analytics refresh job failed", { level: "error", extra: { message } });
});
analyticsRefreshWorker.on("error", () => console.error("❌ Analytics refresh worker error"));

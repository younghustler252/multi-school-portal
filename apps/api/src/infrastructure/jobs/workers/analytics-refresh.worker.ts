import * as Sentry from "@sentry/node";
import { createWorker, jobResources } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { analyticsRefreshQueue } from "../queues/analytics-refresh.queue";
import { createRefreshEngineDeps } from "../../../modules/analytics/refresh/create-refresh-engine";
import { refreshEnabledByEnv, REFRESH_QUEUE_NAME } from "../../../modules/analytics/refresh/refresh.config";
import { consoleRefreshSignals } from "../../../modules/analytics/refresh/refresh.signals";
import { refreshMayContinue, runAnalyticsRefreshJob, safeJobFailure, sentrySignals } from "../analytics-refresh.job";

/* Thin wiring only; the behaviour is in modules/analytics/refresh (pure, tested) and analytics-refresh.job.ts. concurrency 1: one sweep at a time per process. */
const control = {
    // Checked between schools: the env flag, the live queue pause, and worker shutdown (so a long sweep does not outlive the drain window).
    enabled: () => refreshMayContinue({ envEnabled: refreshEnabledByEnv, isPaused: () => analyticsRefreshQueue.isPaused(), isShuttingDown: () => jobResources.state !== "open" }),
};
const signals = sentrySignals(consoleRefreshSignals(), Sentry);

export const analyticsRefreshWorker = createWorker(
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

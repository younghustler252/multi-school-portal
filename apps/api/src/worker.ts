
// worker.ts (project root)

import "./config/env";

import { env } from "./config/env";
import { assertReportPdfControls, reportPdfControls } from "./modules/report-cards/services/report-pdf-controls";
import { initContainer } from "./container";
import { initWorkers } from "./infrastructure/jobs/index";
import { initSentry, Sentry } from "./infrastructure/monitoring/sentry";
import { getSweepRuntime } from "./infrastructure/jobs/sweep/sweep-settings";
import { initSchedulers } from "./infrastructure/jobs/schedulers";
import { redisConnection } from "./infrastructure/jobs/connection";
import { jobResources } from "./infrastructure/jobs/lifecycle/resource-registry";
import { WorkerLifecycle, StartupInterruptedError, closeSharedRedis } from "./infrastructure/jobs/lifecycle/worker-lifecycle";
import { disconnectPrisma } from "./infrastructure/database/prisma/prisma.client";

/*
| Start-up is complete only when every worker is connected AND every recurring scheduler is registered. If anything fails (or takes longer
| than WORKER_STARTUP_TIMEOUT_MS), what was already created is closed and the error reaches the catch below, which exits with 1.
| SIGTERM / SIGINT run the graceful shutdown in infrastructure/jobs/lifecycle/worker-lifecycle.ts (docs/architecture/background-processing.md).
*/
const lifecycle = new WorkerLifecycle({
    registry:           jobResources,
    closeRedis:         () => closeSharedRedis(redisConnection),
    disconnectRedisNow: () => redisConnection.disconnect(),
    disconnectDatabase: (opts) => disconnectPrisma(opts),
    flushTelemetry:     (timeoutMs) => Sentry.flush(timeoutMs),
    exit:               (code) => process.exit(code),
    log: {
        info:  (msg) => console.log(`🛑 ${msg}`),
        warn:  (msg, extra) => console.warn(`⚠️ ${msg}`, extra ?? ""),
        error: (msg, extra) => console.error(`❌ ${msg}`, extra ?? ""),
    },
    signals: process,
}, env.workerLifecycle);

const startWorker = async (): Promise<void> => {
    await lifecycle.start(async ({ signal, throwIfCancelled }) => {
        assertReportPdfControls(reportPdfControls(), process.env.NODE_ENV === "production");
        initContainer();

        initSentry("worker");

        getSweepRuntime();                       // bad sweep settings stop start-up with a clear message (R0.6)
        throwIfCancelled();                      // nothing new is created once a stop has been requested
        initWorkers();
        await jobResources.waitUntilWorkersReady({ signal });

        await initSchedulers({ signal });        // checks the signal before each registration; a running one is awaited to the end
    });

    console.log("🔧 Worker process started");
};

startWorker().catch((err) => {
    // A SIGTERM/SIGINT during start-up is a requested stop: the lifecycle has already cleaned up and chosen the exit code (0 if clean).
    if (err instanceof StartupInterruptedError) return;
    console.error("❌ Worker process failed to start:", err);
    process.exit(1);
});

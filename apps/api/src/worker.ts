
// worker.ts (project root)

import "./config/env";

import { env } from "./config/env";
import { initContainer } from "./container";
import { initWorkers } from "./infrastructure/jobs/index";
import { initSentry, Sentry } from "./infrastructure/monitoring/sentry";
import { initSchedulers } from "./infrastructure/jobs/schedulers";
import { redisConnection } from "./infrastructure/jobs/connection";
import { jobResources } from "./infrastructure/jobs/lifecycle/resource-registry";
import { WorkerLifecycle, closeSharedRedis } from "./infrastructure/jobs/lifecycle/worker-lifecycle";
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
    await lifecycle.start(async () => {
        initContainer();

        initSentry("worker");

        initWorkers();
        await jobResources.waitUntilWorkersReady();

        await initSchedulers();
    });

    console.log("🔧 Worker process started");
};

startWorker().catch((err) => {
    console.error("❌ Worker process failed to start:", err);
    process.exit(1);
});

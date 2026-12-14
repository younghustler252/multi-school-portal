import * as Sentry from "@sentry/node";
import { createWorker } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { processAuditOutboxSweep } from "../sweep/sweep-processors";
import { describeSweepFailure } from "../sweep/worker-sweep";

// What a job does is in sweep/sweep-processors.ts (so it can be tested as it runs). Queue policy is unchanged: see sweep/worker-sweep.ts.
export const auditOutboxWorker = createWorker(
    "audit-outbox",
    (job) => processAuditOutboxSweep(job),
    { connection: redisConnection, concurrency: 1 },
);

auditOutboxWorker.on("failed", (job, err) => {
    const sweepOutcome = describeSweepFailure("Audit outbox", job, err);
    if (sweepOutcome) { console[sweepOutcome.level](sweepOutcome.line); return; }
    console.error(`❌ Audit outbox job ${job?.id} failed:`, err.message);
    Sentry.captureException(err, { extra: { jobId: job?.id } });
});
auditOutboxWorker.on("error", err => console.error("❌ Audit outbox worker error:", err.message));

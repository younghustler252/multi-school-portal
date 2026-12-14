import * as Sentry from "@sentry/node";
import { createWorker } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { processAutomationSweep } from "../sweep/sweep-processors";
import { describeSweepFailure } from "../sweep/worker-sweep";

// What a job does is in sweep/sweep-processors.ts (so it can be tested as it runs). Queue policy is unchanged: see sweep/worker-sweep.ts.
export const automationWorker = createWorker(
    "automation",
    (job) => processAutomationSweep(job),
    { connection: redisConnection, concurrency: 1 },
);

automationWorker.on("failed", (job, err) => {
    const sweepOutcome = describeSweepFailure("Automation", job, err);
    if (sweepOutcome) { console[sweepOutcome.level](sweepOutcome.line); return; }
    console.error(`❌ Automation job ${job?.id} failed:`, err.message);
    Sentry.captureException(err, { extra: { jobId: job?.id } });
});
automationWorker.on("error", err => console.error("❌ Automation worker error:", err.message));

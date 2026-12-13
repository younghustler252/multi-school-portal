import * as Sentry from "@sentry/node";
import { createWorker } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { processLedgerIntegritySweep } from "../sweep/sweep-processors";
import { describeSweepFailure } from "../sweep/worker-sweep";

// What a job does is in sweep/sweep-processors.ts (so it can be tested as it runs). Queue policy is unchanged: see sweep/worker-sweep.ts.
export const ledgerIntegrityWorker = createWorker(
    "ledger-integrity",
    (job) => processLedgerIntegritySweep(job),
    { connection: redisConnection, concurrency: 1 },
);

ledgerIntegrityWorker.on("failed", (job, err) => {
    const sweepOutcome = describeSweepFailure("Ledger integrity", job, err);
    if (sweepOutcome) { console[sweepOutcome.level](sweepOutcome.line); return; }
    console.error(`❌ Ledger integrity job ${job?.id} failed:`, err.message);
    Sentry.captureException(err, { extra: { jobId: job?.id } });
});
ledgerIntegrityWorker.on("error", err => console.error("❌ Ledger integrity worker error:", err.message));

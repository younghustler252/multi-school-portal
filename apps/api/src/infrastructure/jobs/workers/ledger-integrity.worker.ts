import * as Sentry from "@sentry/node";
import { createWorker, jobResources } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { container } from "../../../container";
import { RunLedgerIntegrityForAllSchoolsUseCase } from "../../../modules/ledger/usecases/ledger-integrity.usecases";

export const ledgerIntegrityWorker = createWorker(
    "ledger-integrity",
    async (job) => {
        // Scoped registrations need a scope when resolved outside a request
        const useCase = container.createScope().resolve<RunLedgerIntegrityForAllSchoolsUseCase>("runLedgerIntegrityForAllSchoolsUseCase");
        const summary = await useCase.execute({ job, shouldStop: () => jobResources.state !== "open" });

        if (summary.failing.length || summary.crashed.length) {
            console.error("❌ Ledger integrity problems:", JSON.stringify(summary));
            Sentry.captureMessage("Ledger integrity check found problems", { level: "error", extra: { summary } });
        } else {
            console.log(`✅ Ledger integrity: ${summary.clean}/${summary.schools} schools clean`);
        }
        return summary;
    },
    { connection: redisConnection, concurrency: 1 },
);

ledgerIntegrityWorker.on("failed", (job, err) => {
    // A sweep stopped by shutdown is expected: it is retried from its cursor, so it is logged, not reported as an error (R0.6)
    if (err.name === "SweepInterruptedError") { console.warn(`⏸️  Ledger integrity job ${job?.id} interrupted by shutdown; it resumes from its cursor`); return; }
    console.error(`❌ Ledger integrity job ${job?.id} failed:`, err.message);
    Sentry.captureException(err, { extra: { jobId: job?.id } });
});
ledgerIntegrityWorker.on("error", err => console.error("❌ Ledger integrity worker error:", err.message));

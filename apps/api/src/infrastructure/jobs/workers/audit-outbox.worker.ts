import * as Sentry from "@sentry/node";
import { createWorker, jobResources } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { container } from "../../../container";
import { AuditOutboxRelay } from "../../../modules/audit/services/audit-outbox-relay.service";
import { ISchoolRepository } from "../../../modules/school/repositories/school.repository";

export const auditOutboxWorker = createWorker(
    "audit-outbox",
    async (job) => {
        const scope = container.createScope();
        const relay = scope.resolve<AuditOutboxRelay>("auditOutboxRelay");
        const summary = await relay.drainSweep(scope.resolve<ISchoolRepository>("schoolRepository"), { job, shouldStop: () => jobResources.state !== "open" });
        if (summary.delivered || summary.failed || summary.crashedSchools.length) console.log("📜 Audit outbox:", JSON.stringify(summary));
        return summary;
    },
    { connection: redisConnection, concurrency: 1 },
);

auditOutboxWorker.on("failed", (job, err) => {
    // A sweep stopped by shutdown is expected: it is retried from its cursor, so it is logged, not reported as an error (R0.6)
    if (err.name === "SweepInterruptedError") { console.warn(`⏸️  Audit outbox job ${job?.id} interrupted by shutdown; it resumes from its cursor`); return; } console.error(`❌ Audit outbox job ${job?.id} failed:`, err.message); Sentry.captureException(err, { extra: { jobId: job?.id } }); });
auditOutboxWorker.on("error", err => console.error("❌ Audit outbox worker error:", err.message));

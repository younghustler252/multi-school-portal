import * as Sentry from "@sentry/node";
import { container } from "../../../container";
import type { RunAutomationsForAllSchoolsUseCase } from "../../../modules/automation/usecases/automation.usecases";
import type { RunLedgerIntegrityForAllSchoolsUseCase } from "../../../modules/ledger/usecases/ledger-integrity.usecases";
import type { AuditOutboxRelay } from "../../../modules/audit/services/audit-outbox-relay.service";
import type { ISchoolRepository } from "../../../modules/school/repositories/school.repository";
import { beginWorkerSweep, WorkerSweepJob } from "./worker-sweep";

/*
|--------------------------------------------------------------------------
| THE THREE SWEEP JOB PROCESSORS (R0.6)
| The code a worker runs for one job of each all-school sweep, kept out of the worker files so the integration tests can run EXACTLY
| this against real PostgreSQL and a real BullMQ job. The workers (workers/*.worker.ts) only wire these to their queue.
| Each one: runs the sweep, logs / reports the summary as before, then FAILS the job if schools were left not done.
|--------------------------------------------------------------------------
*/
export interface SweepProcessorOptions { /** Tests only. */ shouldStop?: () => boolean }

export async function processAutomationSweep(job: WorkerSweepJob, opts: SweepProcessorOptions = {}) {
    const useCase = container.createScope().resolve<RunAutomationsForAllSchoolsUseCase>("runAutomationsForAllSchoolsUseCase");
    const sweep = beginWorkerSweep(job, opts);
    const summary = await useCase.execute(sweep.control);
    if (summary.crashed.length || summary.failed) {
        console.error("❌ Automation problems:", JSON.stringify(summary));
        Sentry.captureMessage("Automation tick had failures", { level: "error", extra: { summary } });
    }
    sweep.assertResolved();                    // schools left not done fail the job: it is never reported complete
    return summary;
}

export async function processAuditOutboxSweep(job: WorkerSweepJob, opts: SweepProcessorOptions = {}) {
    const scope = container.createScope();
    const relay = scope.resolve<AuditOutboxRelay>("auditOutboxRelay");
    const sweep = beginWorkerSweep(job, opts);
    const summary = await relay.drainSweep(scope.resolve<ISchoolRepository>("schoolRepository"), sweep.control);
    if (summary.delivered || summary.failed || summary.crashedSchools.length) console.log("📜 Audit outbox:", JSON.stringify(summary));
    sweep.assertResolved();                    // schools left not done fail the job: it is never reported complete
    return summary;
}

export async function processLedgerIntegritySweep(job: WorkerSweepJob, opts: SweepProcessorOptions = {}) {
    // Scoped registrations need a scope when resolved outside a request
    const useCase = container.createScope().resolve<RunLedgerIntegrityForAllSchoolsUseCase>("runLedgerIntegrityForAllSchoolsUseCase");
    const sweep = beginWorkerSweep(job, opts);
    const summary = await useCase.execute(sweep.control);

    if (summary.failing.length || summary.crashed.length) {
        console.error("❌ Ledger integrity problems:", JSON.stringify(summary));
        Sentry.captureMessage("Ledger integrity check found problems", { level: "error", extra: { summary } });
    } else {
        console.log(`✅ Ledger integrity: ${summary.clean}/${summary.schools} schools clean`);
    }
    sweep.assertResolved();                    // schools whose check crashed fail the job: it is never reported complete
    return summary;
}

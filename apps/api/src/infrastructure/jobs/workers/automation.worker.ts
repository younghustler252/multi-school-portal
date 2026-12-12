import * as Sentry from "@sentry/node";
import { createWorker, jobResources } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { container } from "../../../container";
import { RunAutomationsForAllSchoolsUseCase } from "../../../modules/automation/usecases/automation.usecases";

export const automationWorker = createWorker(
    "automation",
    async (job) => {
        const useCase = container.createScope().resolve<RunAutomationsForAllSchoolsUseCase>("runAutomationsForAllSchoolsUseCase");
        const summary = await useCase.execute({ job, shouldStop: () => jobResources.state !== "open" });
        if (summary.crashed.length || summary.failed) {
            console.error("❌ Automation problems:", JSON.stringify(summary));
            Sentry.captureMessage("Automation tick had failures", { level: "error", extra: { summary } });
        }
        return summary;
    },
    { connection: redisConnection, concurrency: 1 },
);

automationWorker.on("failed", (job, err) => {
    // A sweep stopped by shutdown is expected: it is retried from its cursor, so it is logged, not reported as an error (R0.6)
    if (err.name === "SweepInterruptedError") { console.warn(`⏸️  Automation job ${job?.id} interrupted by shutdown; it resumes from its cursor`); return; }
    console.error(`❌ Automation job ${job?.id} failed:`, err.message);
    Sentry.captureException(err, { extra: { jobId: job?.id } });
});
automationWorker.on("error", err => console.error("❌ Automation worker error:", err.message));

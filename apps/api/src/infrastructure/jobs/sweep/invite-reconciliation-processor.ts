import * as Sentry from "@sentry/node";
import { container } from "../../../container";
import type { InviteReconciliationService, InviteReconciliationReport } from "../../../modules/auth/services/invite-reconciliation.service";
import { jobResources } from "../lifecycle/resource-registry";
import { getSweepRuntime } from "./sweep-settings";

/* The code the worker runs for one job, kept out of the worker file so the integration tests can run exactly this. */
export async function processInviteReconciliation(opts: { /** Tests only. */ shouldStop?: () => boolean } = {}): Promise<InviteReconciliationReport> {
    const service = container.createScope().resolve<InviteReconciliationService>("inviteReconciliationService");
    const report = await service.run({ gate: getSweepRuntime().gate, shouldStop: opts.shouldStop ?? (() => jobResources.state !== "open") });

    if (report.failed) {
        console.error("❌ Invite reconciliation problems:", JSON.stringify(report));
        Sentry.captureMessage("Invite reconciliation had failures", { level: "error", extra: { report } });
    } else if (report.released || report.completed || report.alreadyCompleted || report.deferredCapacity) {
        // Capacity deferrals are backpressure, not failed jobs; the recurring sweep retries after lease expiry.
        console.log("📨 Invite reconciliation:", JSON.stringify(report));
    }
    return report;
}

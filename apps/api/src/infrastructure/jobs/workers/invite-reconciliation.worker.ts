import { createWorker } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { processInviteReconciliation } from "../sweep/invite-reconciliation-processor";

export const inviteReconciliationWorker = createWorker(
    "invite-reconciliation",
    () => processInviteReconciliation(),
    { connection: redisConnection, concurrency: 1 },
);

// No Sentry/message here beyond the error name: a database error message can echo statement values (claim tokens).
inviteReconciliationWorker.on("failed", (job, err) => console.error(`❌ Invite reconciliation job ${job?.id} failed: ${err.name}`));
inviteReconciliationWorker.on("error", err => console.error(`❌ Invite reconciliation worker error: ${err.name}`));

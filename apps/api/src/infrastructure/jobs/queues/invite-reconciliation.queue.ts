import { createQueue } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";

/*
| INVITE RECONCILIATION QUEUE (R4.1.2F): one repeating job, every minute. The job carries NO data: candidates are read from the database
| by the worker, so no invite id, token or address is ever stored in Redis. Safe to run twice at once (database claims).
*/
export const inviteReconciliationQueue = createQueue("invite-reconciliation", { connection: redisConnection });

export async function scheduleInviteReconciliation(): Promise<void> {
    await inviteReconciliationQueue.upsertJobScheduler(
        "invite-reconciliation-sweep",
        { every: 60_000 },
        { name: "run", opts: { removeOnComplete: 20, removeOnFail: 50, attempts: 1 } },
    );
}

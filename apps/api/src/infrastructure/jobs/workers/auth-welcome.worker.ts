import type { Job } from "bullmq";
import { createWorker } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { AUTH_WELCOME_QUEUE, AuthWelcomeJob } from "../queues/auth-welcome.job";
import { container } from "../../../container";
import type { InviteWelcomeDeliveryService } from "../../../modules/auth/services/invite-welcome-delivery.service";
import { sanitizeForLog } from "../../../modules/auth/services/welcome-log";

/*
|--------------------------------------------------------------------------
| AUTH WELCOME WORKER (R4.1.2E, P6)
| Sends one welcome email for one completed invitation. PUBLIC: no tenant context. The job names only the invite; the delivery service re-reads the invite,
| user and school and skips (the job then completes) when they no longer describe a finished acceptance. A provider failure throws a sanitised error so the
| job is recorded as failed and KEPT (attempts = 1: nothing retries a welcome email).
|
| @public-database-only: this worker reads only the PUBLIC database (Invite, User, School) and opens no tenant pool, so it does not compete for the worker's
| managed tenant pools (see tests/helpers/worker-inventory.ts, which reads this marker). Concurrency 1: one welcome email per completed invitation is rare and
| each send is short, and the R0.5/R0.6 budget arithmetic counts every job that can run at once.
|--------------------------------------------------------------------------
*/
export const authWelcomeWorker = createWorker<AuthWelcomeJob>(
    AUTH_WELCOME_QUEUE,
    async (job: Job<AuthWelcomeJob>) => {
        const service = container.createScope().resolve<InviteWelcomeDeliveryService>("inviteWelcomeDeliveryService");
        return service.deliver(job.data);
    },
    { connection: redisConnection, concurrency: 1 },
);

authWelcomeWorker.on("failed", (job, err) => {
    // `err.message` is already sanitised by the delivery service; the payload is identifiers only, so the invite id is safe to log.
    console.error(`❌ Welcome email job ${job?.id} failed: ${sanitizeForLog(err)}`);
});
authWelcomeWorker.on("error", err => console.error("❌ Welcome worker error:", sanitizeForLog(err)));

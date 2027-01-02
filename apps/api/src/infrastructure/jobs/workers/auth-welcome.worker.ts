import * as Sentry from "@sentry/node";
import { createWorker } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { processAuthWelcomeJob } from "./auth-welcome.processor";
import { AuthWelcomeJob, WELCOME_QUEUE_NAME } from "../../../modules/auth/domain/invite-welcome.constants";
import { safeFailureText } from "../../../modules/auth/services/invite-welcome-safe-text";

/*
|--------------------------------------------------------------------------
| AUTH WELCOME WORKER (R4.1.2E, P6)
| Sends the welcome email for one accepted invitation. Public database only: no tenant context, no session credentials.
| maxStalledCount 0: if this process dies while a job is running, BullMQ does NOT run it again (the default would run it once more, and a send that
| completed just before the crash could then be sent twice). The job is failed instead: at most once, best effort, by design.
| Registered through the job resource registry, so graceful shutdown closes it with every other worker.
|--------------------------------------------------------------------------
*/
export const authWelcomeWorker = createWorker<AuthWelcomeJob>(
    WELCOME_QUEUE_NAME,
    job => processAuthWelcomeJob(job),
    { connection: redisConnection, concurrency: 1, maxStalledCount: 0 },
);

authWelcomeWorker.on("failed", (job, err) => {
    const text = safeFailureText(err);
    console.error(`❌ Welcome email job ${job?.id} failed: ${text}`);
    Sentry.captureException(new Error(text), { extra: { jobId: job?.id, inviteId: job?.data?.inviteId } });
});
authWelcomeWorker.on("error", err => console.error("❌ Welcome email worker error:", safeFailureText(err)));

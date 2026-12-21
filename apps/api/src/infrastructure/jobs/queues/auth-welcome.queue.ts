import { createQueue } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { AuthWelcomeJob, WELCOME_JOB_OPTIONS, WELCOME_QUEUE_NAME } from "../../../modules/auth/domain/invite-welcome.constants";

/*
|--------------------------------------------------------------------------
| AUTH WELCOME QUEUE (R4.1.2E, P6)
| One job per accepted invitation, added only by InviteWelcomeDispatchService for the call that won P4. The job id is the logical key `welcome:<inviteId>`
| with its colon encoded (invite-welcome.constants.ts), so adding the same invitation twice never creates a second job, from any API instance, for as long
| as the finished job is retained (30 days completed, 90 days failed). The job holds identifiers only; the worker re-reads the recipient and the school.
| This is NOT the tenant notification queue: it carries no tenant schema or school context and is never routed through the notification delivery path.
|--------------------------------------------------------------------------
*/
export const authWelcomeQueue = createQueue<AuthWelcomeJob>(
    WELCOME_QUEUE_NAME,
    { connection: redisConnection, defaultJobOptions: { ...WELCOME_JOB_OPTIONS } },
);

/*
|--------------------------------------------------------------------------
| P6 WELCOME EMAIL: KEYS, JOB SHAPE AND QUEUE POLICY (R4.1.2E)
|
| LOGICAL KEY  : `welcome:<inviteId>`   (R4.1.1 design, sections 6.3 P6 and 7). This is the key in code, docs and tests.
| PHYSICAL ID  : `welcome_<inviteId>`   BullMQ rejects a custom job id that contains ":" (queue-library rule), so the single colon is replaced by "_".
|                The mapping is injective because an invite id may only contain letters, digits and "-" (checked below): no id can contain "_" or ":".
|
| DEDUPE WINDOW: a BullMQ job id is unique while the job exists in Redis in ANY state. A second add() with the same id is ignored. The job is removed
| only by the retention below, so the id is reserved for at least that long, across API instances and worker restarts, as far as Redis keeps its data.
| This is a bounded window, NOT a permanent guarantee. The permanent guarantee is P4: its conditional Invite update changes the row for exactly one call,
| and only that call's result carries winner authority (finalization-authority.ts), so the queue key is a second line of defence, not the first.
|--------------------------------------------------------------------------
*/

/** The queue and the job name. One queue, one job type, no tenant context. */
export const WELCOME_QUEUE_NAME = "auth-welcome";
export const WELCOME_JOB_NAME   = "welcome";

/** The ONLY data a job carries: identifiers. The worker re-reads the recipient, the school name and the URL from the database. */
export interface AuthWelcomeJob {
    inviteId: string;
    userId:   string;
    schoolId: string;
}

const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;
export const isSafeWelcomeId = (v: unknown): v is string => typeof v === "string" && SAFE_ID.test(v);

export function welcomeLogicalKey(inviteId: string): string {
    if (!isSafeWelcomeId(inviteId)) throw new Error("welcome key: the invite id has characters that cannot be encoded safely");
    return `welcome:${inviteId}`;
}

/** The exact job id handed to BullMQ: the logical key with its one colon encoded. */
export const welcomeJobId = (inviteId: string): string => welcomeLogicalKey(inviteId).replace(":", "_");

const DAY_SECONDS = 24 * 60 * 60;
/** Completed jobs keep their id for this long, so a repeat enqueue of the same invitation is ignored for at least this long. */
export const WELCOME_COMPLETED_RETENTION_SECONDS = 30 * DAY_SECONDS;
/** Failed jobs are kept longer: the failure stays inspectable and the id stays reserved, so a failed delivery is never silently retried by a second enqueue. */
export const WELCOME_FAILED_RETENTION_SECONDS    = 90 * DAY_SECONDS;

/**
 * Single delivery attempt: the accept path must not retry, and a queue-level retry would turn "best effort" into "at least once".
 * Retention is by AGE (not by count), because a count window is consumed by unrelated traffic and would shrink the dedupe window under load.
 */
export const WELCOME_JOB_OPTIONS = {
    attempts:         1,
    removeOnComplete: { age: WELCOME_COMPLETED_RETENTION_SECONDS },
    removeOnFail:     { age: WELCOME_FAILED_RETENTION_SECONDS },
} as const;

/** The producer waits at most this long for Redis. Without it an unreachable Redis would hold the accept request (the shared client queues commands offline). */
export const INVITE_P6_ENQUEUE_TIMEOUT_MS = 3_000;

import type { Queue } from "bullmq";
import { welcomeDedupeKey, welcomeJobId } from "../../../modules/auth/domain/invite-welcome.keys";

/*
|--------------------------------------------------------------------------
| AUTH WELCOME JOB (R4.1.2E, P6): identity, payload, options and `addWelcomeJob`. SIDE-EFFECT FREE (opens no Redis connection on import).
| The queue singleton itself lives in auth-welcome.queue.ts, following the codebase's queue-file pattern.
|
| AUTH WELCOME QUEUE (R4.1.2E, P6)
| One best-effort job per completed invitation: "send the welcome email for invite X". It is PUBLIC (no tenant context, no tenant schema in the payload)
| and carries IDENTIFIERS ONLY: the invite id and its logical dedupe key. The worker re-reads the invite, user and school, so the recipient and the text are
| always the persisted, current ones; no token, claim token, credential, address or name is ever stored in Redis.
|
| DEDUPE = the job id (`welcome_<inviteId>`, logical key `welcome:<inviteId>`). BullMQ ignores `add` while a job with that id still EXISTS in Redis (waiting,
| active, delayed, completed or failed), also from another Queue object or process. That makes the guarantee exactly as long as the job is RETAINED, so:
|   - retention is AGE-based only and identical for every job in this queue (a count-based `removeOnComplete` lets other jobs' completions trim older ones
|     and frees their ids; measured on real Redis, see docs/backend/r4.1.2e-implementation-notes.md);
|   - it is NOT permanent. After WELCOME_RETENTION_SECONDS the job may be removed and the id reused, and a Redis that loses its data loses it sooner.
|     The design accepts this: only the one call that wins P4 can dispatch, and a winner exists once per invitation, so the window only has to cover a
|     duplicate dispatch of that same winner (a caller bug or a double-fired orchestrator).
| attempts = 1: the accept path never retries, and nothing here retries a send either (design F8: "Accept succeeds; not retried"). A failed job is KEPT
| (same retention), which also keeps its dedupe.
|--------------------------------------------------------------------------
*/
export const AUTH_WELCOME_QUEUE = "auth-welcome";

export const WELCOME_RETENTION_SECONDS = 30 * 24 * 60 * 60;

export interface AuthWelcomeJob {
    /** The only datum that identifies the work. Everything else is re-read by the worker. */
    inviteId:  string;
    /** The logical key, kept in the payload so a stored job is self-describing and the worker can verify it matches the id. */
    dedupeKey: string;
}

export const WELCOME_JOB_OPTIONS = {
    attempts:         1,
    removeOnComplete: { age: WELCOME_RETENTION_SECONDS },
    removeOnFail:     { age: WELCOME_RETENTION_SECONDS },
} as const;

export type WelcomeEnqueueOutcome = "queued" | "duplicate";

/**
 * Adds the welcome job for `inviteId` to `queue`. The outcome is informational: `duplicate` means a job with this id already existed when we looked; the race
 * between that look and `add` is harmless because BullMQ itself refuses the second `add`.
 */
export async function addWelcomeJob(queue: Pick<Queue<AuthWelcomeJob>, "add" | "getJob">, inviteId: string): Promise<WelcomeEnqueueOutcome> {
    const jobId     = welcomeJobId(inviteId);
    const dedupeKey = welcomeDedupeKey(inviteId);
    const existing  = await queue.getJob(jobId);
    await queue.add("welcome", { inviteId, dedupeKey }, { jobId, ...WELCOME_JOB_OPTIONS });
    return existing ? "duplicate" : "queued";
}

import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import { winnerAuthorityOf } from "./finalization-authority";
import { safeFailureText } from "./invite-welcome-safe-text";
import {
    AuthWelcomeJob, INVITE_P6_ENQUEUE_TIMEOUT_MS, WELCOME_JOB_NAME, WELCOME_JOB_OPTIONS, welcomeJobId, welcomeLogicalKey,
} from "../domain/invite-welcome.constants";

/** The one thing the dispatcher needs from a queue. In production it is the `auth-welcome` BullMQ queue (container), in tests a real queue on an isolated prefix or a fake. */
export interface WelcomeQueuePort {
    add(name: string, data: AuthWelcomeJob, opts: { jobId: string } & typeof WELCOME_JOB_OPTIONS): Promise<unknown>;
}

export type WelcomeDispatchOutcome =
    /** A job for this invitation exists in the queue after the call (newly added, or already there: BullMQ ignores a duplicate id). */
    | { status: "queued" }
    /** The input is not the object P4 returned to the winning call, or the call is in a place P6 must not run. Nothing was sent to the queue. */
    | { status: "refused"; reason: "not_a_winner_result" | "open_tenant_transaction" }
    /** The enqueue failed or timed out. Logged, sanitised, ignored. Nothing is retried by this call. */
    | { status: "failed" };

/*
|--------------------------------------------------------------------------
| WELCOME-EMAIL DISPATCH (P6, producer side), R4.1.1 design sections 6.3 P6, 7 and 9; task R4.1.2E
|
| Called AFTER P4 has committed, with the object P4 returned. Only the call whose conditional Invite update changed the row (`completedByThisCall`) holds an
| object that has winner authority; the invite, user and school identifiers are read from THAT authority (module-private, finalization-authority.ts),
| never from an argument. A follower's `alreadyCompleted` result, a spread copy, a literal, a result with a flipped flag, a non-object, and anything that
| is not a P4 result have no authority and are refused before any queue or provider I/O.
|
| It adds ONE job named by the logical key `welcome:<inviteId>` (physical id `welcome_<inviteId>`, see invite-welcome.constants.ts). The job holds three
| identifiers and nothing else: no token, claim token, password, address or name. The worker (invite-welcome-delivery.service.ts) re-reads everything.
|
| BEST EFFORT, by contract: this method never throws and never retries. A refusal, a Redis error and a timeout are logged (sanitised, bounded) and returned
| as an outcome. It does not look at, wait for or depend on P5: the future endpoint can call it for a P4 winner whose session issuance failed.
|
| It does NOT: send mail, open a transaction, touch the Invite, User or tenant data, issue sessions, sweep, or replay itself. Dormant: nothing calls it yet.
|--------------------------------------------------------------------------
*/
export class InviteWelcomeDispatchService {
    private readonly queue: WelcomeQueuePort;

    constructor({ welcomeQueue }: { welcomeQueue: WelcomeQueuePort }) {
        this.queue = welcomeQueue;
    }

    async dispatch(finalization: unknown): Promise<WelcomeDispatchOutcome> {
        let inviteId: string | undefined;
        let claimToken: string | undefined;
        try {
            // Authority comes from the object P4 returned to the winning call. It is checked FIRST: a refused input reaches no I/O of any kind.
            const authority = winnerAuthorityOf(finalization);
            if (!authority) {
                console.warn("[auth-welcome] refused: the input is not the result P4 returned to the winning call");
                return { status: "refused", reason: "not_a_winner_result" };
            }
            inviteId = authority.inviteId; claimToken = authority.claimToken;
            // Enqueue only after P4 has committed. A tenant transaction in this async context means the caller is still inside the acceptance work.
            if (TenantContext.getTransaction()) {
                console.warn(`[auth-welcome] refused: dispatch must not run inside an open tenant transaction (invite ${inviteId})`);
                return { status: "refused", reason: "open_tenant_transaction" };
            }

            welcomeLogicalKey(authority.inviteId);                                   // throws on an id that cannot be encoded safely
            const job: AuthWelcomeJob = { inviteId: authority.inviteId, userId: authority.userId, schoolId: authority.schoolId };
            await this.withTimeout(this.queue.add(WELCOME_JOB_NAME, job, { jobId: welcomeJobId(authority.inviteId), ...WELCOME_JOB_OPTIONS }));
            return { status: "queued" };
        } catch (err) {
            // Best effort: the failure is recorded and ignored. The claim token is redacted even though nothing here puts it in a message.
            console.error(`[auth-welcome] enqueue failed (invite ${inviteId ?? "unknown"}): ${safeFailureText(err, [claimToken])}`);
            return { status: "failed" };
        }
    }

    /** Redis that never answers must not hold the accept request: the shared client queues commands while it is offline. A late success is harmless (the id dedupes). */
    private withTimeout<T>(pending: Promise<T> | T): Promise<T> {
        const work = Promise.resolve(pending);
        let timer: NodeJS.Timeout | undefined;
        const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`enqueue timed out after ${INVITE_P6_ENQUEUE_TIMEOUT_MS} ms`)), INVITE_P6_ENQUEUE_TIMEOUT_MS); });
        work.catch(() => undefined);                                                 // the loser of the race must never become an unhandled rejection
        return Promise.race([work, limit]).finally(() => { if (timer) clearTimeout(timer); });
    }
}

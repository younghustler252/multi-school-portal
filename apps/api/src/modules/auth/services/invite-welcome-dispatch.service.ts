import { winnerAuthorityOf } from "./finalization-authority";
import type { PublicFinalizationResult } from "./invite-public-finalization.service";
import { sanitizeForLog } from "./welcome-log";

export type WelcomeDispatchOutcome = "queued" | "duplicate" | "not_winner" | "failed";

/** The queue boundary: injected, so the production queue module (which opens a Redis client) is only loaded when a winner actually dispatches. */
export type WelcomeEnqueuer = (inviteId: string) => Promise<"queued" | "duplicate">;

/** Upper bound on how long P6 may hold the accept request while it talks to Redis. A hung or unreachable Redis must not stall acceptance. */
export const WELCOME_ENQUEUE_TIMEOUT_MS = 2_000;

/*
|--------------------------------------------------------------------------
| WELCOME DISPATCH (P6, R4.1.2E), R4.1.1 design 6.3 P6 / 9; task R4.1.2E
|
| Called by the future endpoint orchestrator AFTER P4 has committed, with the object P4 returned. It enqueues at most one deduplicated best-effort welcome job
| and NEVER throws: nothing here can change, roll back or delay beyond a bounded wait the completed Invite, the verified User, UserSchool, the Membership or
| a P5 session.
|
| WINNER ONLY. Authority comes from the exact frozen object P4 returned to the winning call (finalization-authority.ts, the same registry P5 uses). The
| invite id is taken from THAT authority, never from an argument; the claim token and every other secret in it are never read. A follower's
| `alreadyCompleted` result, a copy, a literal, a prototype child, a flipped flag, a failed P4 (which returns nothing) and any sweep (which cannot obtain
| authority: only P4 mints it, asserted by a test) are answered `not_winner` BEFORE any queue or provider I/O.
|
| INDEPENDENT OF P5. It needs only the P4 winner object, so the orchestrator can call it whether P5 issued a session or returned the sign-in-required
| outcome. It is not called from P4's transaction and it never replays itself: a failed enqueue is logged (sanitised) and ignored; there is no retry.
|
| It does NOT send mail, read the database, touch tenant data, issue credentials or sweep. Dormant: not called by the accept endpoint yet.
|--------------------------------------------------------------------------
*/
export class InviteWelcomeDispatchService {
    private readonly enqueue: WelcomeEnqueuer;
    private readonly timeoutMs: number;

    constructor({ welcomeEnqueuer, welcomeEnqueueTimeoutMs }: { welcomeEnqueuer: WelcomeEnqueuer; welcomeEnqueueTimeoutMs: number }) {
        this.enqueue   = welcomeEnqueuer;
        this.timeoutMs = welcomeEnqueueTimeoutMs;
    }

    async dispatch(finalization: Readonly<PublicFinalizationResult> | unknown): Promise<WelcomeDispatchOutcome> {
        const authority = winnerAuthorityOf(finalization);
        if (!authority) {
            console.warn("[welcome] skipped: not the P4 winner (no queue or provider I/O)");
            return "not_winner";
        }

        const inviteId = authority.inviteId;
        let timer: NodeJS.Timeout | undefined;
        try {
            // `Promise.resolve().then(...)` turns a SYNCHRONOUS throw from the enqueuer into a rejection, so every failure takes the same path below.
            // (Promise.race subscribes to every promise it is given, so a rejection of the attempt that arrives after the timeout already answered is handled
            // too: no unhandled rejection. A unit test pins that behaviour.)
            const attempt = Promise.resolve().then(() => this.enqueue(inviteId));
            return await Promise.race([
                attempt,
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`enqueue timed out after ${this.timeoutMs} ms`)), this.timeoutMs); }),
            ]);
        } catch (err) {
            console.error(`[welcome] enqueue failed for invite ${inviteId}: ${sanitizeForLog(err)}`);
            return "failed";
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
}

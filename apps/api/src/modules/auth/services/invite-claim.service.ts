import { randomBytes } from "crypto";
import { inspect } from "util";
import { IInviteRepository } from "../repositories/invite.repository";
import { InvitePhaseName } from "../domain/auth.entity";
import { INVITE_CLAIM_LEASE_SECONDS, INVITE_LAST_ERROR_PATTERN } from "../domain/invite-recovery.constants";

/** Everything an owner needs to act on, and prove ownership of, one claim. `claimToken` is a server-side secret. */
export interface ClaimHandle {
    inviteId:       string;
    claimToken:     string;
    /** CLAIMED for a fresh claim; a takeover resumes at the recorded phase (USER_READY once P2 committed). */
    phase:          Extract<InvitePhaseName, "CLAIMED" | "USER_READY">;
    claimExpiresAt: Date;
    claimAttempts:  number;
    acceptedUserId: string | null;
}

/**
 * The handle `claim()` returns. Behaves as a plain data object, but its secret never leaves the process by accident:
 * JSON.stringify, util.inspect and therefore console.log / logger output all show `[redacted]` instead of the token.
 * (Code that needs the token, such as the fenced writes, reads `.claimToken` directly.)
 */
export class InviteClaim implements ClaimHandle {
    constructor(
        readonly inviteId:       string,
        readonly claimToken:     string,
        readonly phase:          Extract<InvitePhaseName, "CLAIMED" | "USER_READY">,
        readonly claimExpiresAt: Date,
        readonly claimAttempts:  number,
        readonly acceptedUserId: string | null,
    ) {}
    toJSON() {
        return { inviteId: this.inviteId, claimToken: "[redacted]", phase: this.phase, claimExpiresAt: this.claimExpiresAt, claimAttempts: this.claimAttempts, acceptedUserId: this.acceptedUserId };
    }
    [inspect.custom](): string { return `InviteClaim { inviteId: '${this.inviteId}', phase: '${this.phase}', claimToken: [redacted] }`; }
}

/*
|--------------------------------------------------------------------------
| INVITE CLAIM (P1)
| Takes and gives back the durable, leased, token-fenced claim on an invitation (R4.1.1 design, sections 6.3 P1 and 6.4).
| The claim is owned by `claimToken`, a fresh random value per claim; every later write that matters is fenced on it, so a
| worker whose lease expired and was taken over can no longer change the invite.
|
| Called by AcceptInviteUseCase (claim) and the reconciliation sweep (takeover of abandoned claims).
|--------------------------------------------------------------------------
*/
export class InviteClaimService {
    private readonly invites: IInviteRepository;

    constructor({ inviteRepository }: { inviteRepository: IInviteRepository }) {
        this.invites = inviteRepository;
    }

    /** null = not claimable (revoked, used, expired, or another live lease holds it). */
    async claim(inviteId: string, leaseSeconds: number = INVITE_CLAIM_LEASE_SECONDS): Promise<ClaimHandle | null> {
        const claimToken = randomBytes(32).toString("hex");
        const row = await this.invites.claimForAcceptance(inviteId, claimToken, leaseSeconds);
        if (!row) return null;
        return new InviteClaim(row.id, row.claimToken, row.phase, row.claimExpiresAt, row.claimAttempts, row.acceptedUserId);
    }

    /** R4.1.2F: takes over an expired USER_READY claim the sweep observed. null = renewed, taken over, finished or revoked since. */
    async takeOverAbandoned(inviteId: string, observedToken: string, leaseSeconds: number = INVITE_CLAIM_LEASE_SECONDS): Promise<ClaimHandle | null> {
        const row = await this.invites.takeOverAbandonedUserReady(inviteId, observedToken, randomBytes(32).toString("hex"), leaseSeconds);
        if (!row) return null;
        return new InviteClaim(row.id, row.claimToken, row.phase, row.claimExpiresAt, row.claimAttempts, row.acceptedUserId);
    }

    /**
     * True only while THIS handle is still the live owner of a USER_READY claim for the user it records (database-backed; the lease is judged
     * on the database clock). A stale, taken-over, expired, revoked or forged handle gets false. Read-only: it never changes the invite.
     */
    async ownsUserReady(handle: ClaimHandle): Promise<boolean> {
        if (!handle.acceptedUserId) return false;
        return this.invites.verifyUserReadyOwnership(handle.inviteId, handle.claimToken, handle.acceptedUserId);
    }

    /** True only if this owner's claim was still releasable (CLAIMED, no user decided). Never undoes a committed P2. */
    release(handle: ClaimHandle, reason?: string): Promise<boolean> {
        return this.invites.releaseClaim(handle.inviteId, handle.claimToken, reason && INVITE_LAST_ERROR_PATTERN.test(reason) ? reason : null);
    }

    /**
     * For error paths: never throws, so it cannot hide the error being handled. A failed release is harmless to correctness
     * (the lease simply runs out and the invite becomes claimable again) and is logged without the token.
     */
    async releaseQuietly(handle: ClaimHandle, reason?: string): Promise<void> {
        try { await this.release(handle, reason); }
        catch (err) {
            // A database error message can echo the statement's values; the token must never reach a log, so it is scrubbed and the text bounded.
            const text = String((err as Error)?.message ?? err).split(handle.claimToken).join("[redacted]").slice(0, 300);
            console.error(`⚠️  Invite claim release failed (invite ${handle.inviteId}): ${text}`);
        }
    }
}

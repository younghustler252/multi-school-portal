import { Prisma } from "../../../generated/public/client";
import { InviteEntity, InvitePhaseName } from "../domain/auth.entity";

/** What a successful P1 claim returns: the state the new owner must resume from (a takeover keeps `phase` and `acceptedUserId`). */
export interface InviteClaimRow {
    id:             string;
    phase:          Extract<InvitePhaseName, "CLAIMED" | "USER_READY">;
    claimToken:     string;
    claimedAt:      Date;
    claimExpiresAt: Date;
    claimAttempts:  number;
    acceptedUserId: string | null;
}

/** A sweep candidate. `claimToken` is the observed fence: a server-side secret that must never be logged or queued. */
export interface AbandonedInvite {
    id:         string;
    schoolId:   string;
    claimToken: string;
}

export interface IInviteRepository {
    create(data: Prisma.InviteUncheckedCreateInput): Promise<InviteEntity>;
    findByTokenHash(hash: string): Promise<InviteEntity | null>;
    findById(id: string, schoolId: string): Promise<InviteEntity | null>;
    listPending(schoolId: string): Promise<InviteEntity[]>;
    revokePendingForEmail(schoolId: string, email: string, persona: string): Promise<void>;
    revoke(id: string, schoolId: string): Promise<boolean>;

    // ── Legacy claim (no longer used by the accept flow). Maintains  accepted = true <=> phase = COMPLETED. ──
    claim(id: string): Promise<boolean>;
    unclaim(id: string): Promise<void>;

    // ── R4.1.2A durable claim (P1). Used by the accept flow and the reconciliation sweep. ──
    /**
     * Atomically takes the claim: PENDING -> CLAIMED for a fresh claim, or a takeover of a CLAIMED / USER_READY invite whose
     * lease has expired. One conditional UPDATE; lease times come from the database clock (UTC). Returns null when the invite
     * is not claimable (revoked, used, expired, or another live lease). A takeover keeps `phase` and `acceptedUserId`.
     */
    claimForAcceptance(id: string, claimToken: string, leaseSeconds: number): Promise<InviteClaimRow | null>;
    /** Ownership-safe release: only the owner (matching token), only while CLAIMED with no user decided. A committed P2 can never be undone by it. */
    releaseClaim(id: string, claimToken: string, reason: string | null): Promise<boolean>;

    /**
     * Read-only, database-clock ownership check used before a USER_READY attempt is resumed: true only when this exact owner still holds
     * the live claim on this invite at USER_READY for this exact user (matching token, `accepted = false`, not revoked, lease not expired).
     */
    verifyUserReadyOwnership(id: string, claimToken: string, acceptedUserId: string): Promise<boolean>;

    /**
     * Phase-boundary lease check before P3 (design 6.4 rules 7 and 8). One fenced UPDATE on the DATABASE clock: the owner must still hold the live
     * USER_READY claim for `acceptedUserId` (token, phase, user, not accepted/revoked, lease not expired). If less than `minRemainingSeconds` of lease
     * remain, the lease is extended to now + `leaseSeconds`; otherwise it is left alone. Returns the lease end, or null when the claim is lost
     * (stop at once, write nothing). Never changes phase, token or user.
     */
    renewLeaseForTenantStep(id: string, claimToken: string, acceptedUserId: string, minRemainingSeconds: number, leaseSeconds: number): Promise<Date | null>;
    /** The same fenced, database-clock renewal for any later phase boundary (R4.1.2C: before P4). Identical semantics and checks as `renewLeaseForTenantStep`. */
    renewLeaseAtBoundary(id: string, claimToken: string, acceptedUserId: string, minRemainingSeconds: number, leaseSeconds: number): Promise<Date | null>;
    /**
     * Records a short machine code (`lastError`) on the invite for later administrative reconciliation. Fenced on the owner's token and USER_READY;
     * changes nothing else (the phase, user and lease stay), so it can never release or reset a resolved user. Returns whether a row was updated.
     */
    recordClaimError(id: string, claimToken: string, code: string): Promise<boolean>;

    // ── R4.1.2F: reconciliation sweep. Expiry is judged with clock_timestamp(), the advancing database clock. ──
    /** Expired CLAIMED rows with no decided user, oldest lease first. Read-only: a candidate is only a hint and is re-fenced by the write. */
    findAbandonedClaimed(limit: number): Promise<AbandonedInvite[]>;
    /**
     * Expired USER_READY rows whose school can currently be served (active and provisioned), oldest lease first. Rows that keep failing wait
     * longer after each attempt (from `claimAttempts`), so they cannot fill every batch. The stored lease is not changed by this wait.
     */
    findAbandonedUserReady(limit: number): Promise<AbandonedInvite[]>;
    /** CLAIMED -> PENDING, only while the observed token still owns it, no user is decided, it is not revoked and the lease is STILL expired. */
    releaseAbandonedClaim(id: string, observedToken: string): Promise<boolean>;
    /** Takes an expired USER_READY lease, fenced on the observed token. Never claims a PENDING invite. Phase and user are kept. */
    takeOverAbandonedUserReady(id: string, observedToken: string, claimToken: string, leaseSeconds: number): Promise<InviteClaimRow | null>;

    /** Conditional: false when the invite is no longer a plain pending one (accepted, revoked or in flight). */
    replaceToken(id: string, tokenHash: string, expiresAt: Date): Promise<boolean>;
    deleteExpired(): Promise<void>;
}

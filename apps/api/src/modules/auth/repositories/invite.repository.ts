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

export interface IInviteRepository {
    create(data: Prisma.InviteUncheckedCreateInput): Promise<InviteEntity>;
    findByTokenHash(hash: string): Promise<InviteEntity | null>;
    findById(id: string, schoolId: string): Promise<InviteEntity | null>;
    listPending(schoolId: string): Promise<InviteEntity[]>;
    revokePendingForEmail(schoolId: string, email: string, persona: string): Promise<void>;
    revoke(id: string, schoolId: string): Promise<boolean>;

    // ── Legacy claim (the current accept flow). Maintains  accepted = true <=> phase = COMPLETED. ──
    claim(id: string): Promise<boolean>;
    unclaim(id: string): Promise<void>;

    // ── R4.1.2A durable claim (P1). Not yet used by the accept endpoint. ──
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

    /** Conditional: false when the invite is no longer a plain pending one (accepted, revoked or in flight). */
    replaceToken(id: string, tokenHash: string, expiresAt: Date): Promise<boolean>;
    deleteExpired(): Promise<void>;
}

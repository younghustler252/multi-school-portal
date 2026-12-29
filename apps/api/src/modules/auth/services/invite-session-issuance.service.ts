import { Prisma, PrismaClient } from "../../../generated/public/client";
import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import { AuthSessionService } from "./auth-session.service";
import { PublicFinalizationResult } from "./invite-public-finalization.service";
import { winnerAuthorityOf, WinnerAuthority } from "./finalization-authority";
import { authErrors } from "../domain/auth.errors";
import { inviteSessionTokenId } from "../domain/invite-recovery.ids";
import { INVITE_P5_TX_MAX_WAIT_MS, INVITE_P5_TX_TIMEOUT_MS } from "../domain/invite-recovery.constants";
import { AuthTokens } from "../types/auth.types";

export interface SessionIssuanceInput {
    /** The object P4 returned to the WINNING call. Not a flag, not a copy: only that exact object carries authority (see finalization-authority.ts). */
    finalization: Readonly<PublicFinalizationResult>;
    /** Request details stored on the session row, exactly as login stores them. */
    meta: { ip: string; userAgent: string | null };
}

/** Test seams only. Each runs INSIDE the public transaction and receives its client. */
export interface SessionIssuanceHooks {
    afterFence?:   (tx: Prisma.TransactionClient) => Promise<void>;
    beforeIssue?:  (tx: Prisma.TransactionClient) => Promise<void>;
    afterIssue?:   (tx: Prisma.TransactionClient) => Promise<void>;
}

interface InviteRow {
    phase: string; accepted: boolean; revokedAt: Date | null; acceptedUserId: string | null; claimToken: string | null; live: boolean;
}
interface UserRow { id: string; isActive: boolean; isEmailVerified: boolean; mustChangePassword: boolean }

const TX = { timeout: INVITE_P5_TX_TIMEOUT_MS, maxWait: INVITE_P5_TX_MAX_WAIT_MS } as const;

/** Duplicate id on the refresh row (the invite's deterministic session id). */
const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === "P2002";

/*
|--------------------------------------------------------------------------
| SESSION ISSUANCE (P5), R4.1.1 design section 6.3 P5 and 6.5; task R4.1.2D
|
| Issues the invitee's FIRST session, through the existing AuthSessionService (same token format, signing keys, HMAC-hashed RefreshToken row, family and
| expiry rules as login), and only for the call that WON P4. Inside ONE public transaction:
|   1. Fence (fresh read, database clock, row LOCKED): the Invite is still COMPLETED, accepted, for the P4 user, not revoked, and still carries the SAME
|      claim token with a LIVE lease. Anything else fails closed with no row and no credentials.
|   2. The recorded user still exists, is active and verified (P4 made it so).
|   3. The session row is written under the invite's DETERMINISTIC id (primary key): a second P5 for the same invitation cannot add a row, whatever the
|      application does. A repeat is refused with SESSION_ALREADY_ISSUED.
|   4. The fence is checked again, as the last statement, still inside the transaction.
| The access/refresh tokens exist only in memory until the transaction COMMITS and are returned only after it. A failure at any step rolls the row back.
|
| ATOMICITY: Invite and RefreshToken share the public database, so fence and persistence are one transaction (no cross-database claim). The only thing
| left outside it is the response: if the process dies after COMMIT and before the response, a row exists whose token nobody holds. It cannot be used,
| expires with the normal refresh lifetime and is removed by the existing cleanup; the invitee signs in normally (a repeat P5 is refused, by design).
|
| It does NOT: change password, verification, UserSchool, roles or the Invite (P4 finished all of that); send mail (P6); retry on its own; touch tenant data.
| Dormant: not called by the accept endpoint yet.
|--------------------------------------------------------------------------
*/
export class InviteSessionIssuanceService {
    private readonly prisma:   PrismaClient;
    private readonly sessions: AuthSessionService;

    constructor({ prismaClient, authSessionService }: { prismaClient: PrismaClient; authSessionService: AuthSessionService }) {
        this.prisma   = prismaClient;
        this.sessions = authSessionService;
    }

    async execute(input: SessionIssuanceInput, hooks: SessionIssuanceHooks = {}): Promise<AuthTokens> {
        // Winner authority: taken from the object P4 returned, never from an argument. A follower's result, a copy and a literal all have none.
        const authority = winnerAuthorityOf(input.finalization);
        if (!authority) throw new Error("InviteSessionIssuanceService.execute requires the result P4 returned to the winning call (completedByThisCall)");
        if (TenantContext.getTransaction()) throw new Error("InviteSessionIssuanceService.execute must not run inside an open tenant transaction");

        try {
            return await this.prisma.$transaction(tx => this.run(tx, authority, input.meta, hooks), TX);
        } catch (err) {
            // The deterministic primary key is the last line of defence against a duplicate session: surface it as the coded outcome.
            if (isUniqueViolation(err)) throw authErrors.sessionAlreadyIssued();
            throw err;
        }
    }

    private async run(tx: Prisma.TransactionClient, a: Readonly<WinnerAuthority>, meta: SessionIssuanceInput["meta"], hooks: SessionIssuanceHooks): Promise<AuthTokens> {
        // 1. first fence, on the locked row
        await this.fence(tx, a, true);
        await hooks.afterFence?.(tx);

        // 2. the user
        const user = (await tx.$queryRaw<UserRow[]>`
            SELECT "id", "isActive", "isEmailVerified", "mustChangePassword" FROM "User" WHERE "id" = ${a.userId} FOR UPDATE`)[0];
        if (!user || !user.isActive || !user.isEmailVerified) throw authErrors.acceptStateInconsistent();

        // 3. one session per invitation: a clean answer first, the primary key as the backstop
        const tokenId = inviteSessionTokenId(a.inviteId);
        if (await tx.refreshToken.findUnique({ where: { id: tokenId }, select: { id: true } })) throw authErrors.sessionAlreadyIssued();
        await hooks.beforeIssue?.(tx);
        const tokens = await this.sessions.issue({
            proof: { kind: "school" },
            userId: a.userId, schoolId: a.schoolId, membershipId: a.membershipId, mustChangePassword: user.mustChangePassword,
            ip: meta.ip, userAgent: meta.userAgent, tokenId,
        }, { tx });
        await hooks.afterIssue?.(tx);

        // 4. final ownership check, last statement before commit
        await this.fence(tx, a, false);
        return tokens;
    }

    /**
     * The database-backed ownership fence. `lock` takes the row lock on the first pass; the second pass re-reads it under that same lock. Every predicate is
     * evaluated against the persisted row, and the lease against the DATABASE clock: nothing is inferred from P4's earlier read, from the receipt or from a flag.
     *
     * CLOCK: the lease is compared with `clock_timestamp()`, which ADVANCES between statements. `now()` / CURRENT_TIMESTAMP is the transaction-start time and is
     * constant for the whole transaction, so a second fence written with it could never see the lease run out during signing or persistence (review finding).
     * `timezone('UTC', ...)` converts to the UTC timestamp the column stores, whatever the session time zone.
     */
    private async fence(tx: Prisma.TransactionClient, a: Readonly<WinnerAuthority>, lock: boolean): Promise<void> {
        const rows = lock
            ? await tx.$queryRaw<InviteRow[]>`
                SELECT "phase"::text AS "phase", "accepted", "revokedAt", "acceptedUserId", "claimToken",
                       ("claimExpiresAt" IS NOT NULL AND "claimExpiresAt" > timezone('UTC', clock_timestamp())) AS "live"
                FROM "Invite" WHERE "id" = ${a.inviteId} FOR UPDATE`
            : await tx.$queryRaw<InviteRow[]>`
                SELECT "phase"::text AS "phase", "accepted", "revokedAt", "acceptedUserId", "claimToken",
                       ("claimExpiresAt" IS NOT NULL AND "claimExpiresAt" > timezone('UTC', clock_timestamp())) AS "live"
                FROM "Invite" WHERE "id" = ${a.inviteId}`;
        const row = rows[0];
        if (!row) throw authErrors.acceptStateInconsistent();
        if (row.revokedAt) throw authErrors.acceptStateInconsistent();
        if (row.phase !== "COMPLETED" || !row.accepted) throw authErrors.acceptStateInconsistent();
        if (row.acceptedUserId !== a.userId) throw authErrors.acceptStateInconsistent();
        // Same owner and still within its lease. A different token (takeover or reset) or a lease that ran out means this winner no longer has authority:
        // terminal and NOT retryable (the invite is already completed), so it gets its own code instead of the "wait and retry" one.
        if (row.claimToken !== a.claimToken || !row.live) throw authErrors.sessionAuthorityLost();
    }
}

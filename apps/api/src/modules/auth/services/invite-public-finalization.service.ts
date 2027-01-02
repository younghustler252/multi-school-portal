import { Prisma, PrismaClient } from "../../../generated/public/client";
import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import { AppError } from "../../../shared/errors/domain.errors";
import { IInviteRepository } from "../repositories/invite.repository";
import { ClaimHandle } from "./invite-claim.service";
import { TenantAcceptanceResult } from "./invite-tenant-acceptance.service";
import { isIssuedTenantReceipt } from "./tenant-receipt";
import { issueFinalizationResult } from "./finalization-authority";
import { authErrors } from "../domain/auth.errors";
import { AuthCodes } from "../domain/auth.enums";
import { PersonaType } from "../types/auth.types";
import { inviteMembershipId } from "../domain/invite-recovery.ids";
import {
    INVITE_CLAIM_LEASE_SECONDS, INVITE_P4_MIN_REMAINING_SECONDS, INVITE_P4_TX_MAX_WAIT_MS, INVITE_P4_TX_TIMEOUT_MS,
} from "../domain/invite-recovery.constants";

/** The persisted facts about the invite the caller believes it is finishing. P4 compares them with the locked row and trusts the ROW. */
export interface PublicFinalizationInvite {
    id:              string;
    schoolId:        string;
    persona:         PersonaType;
    personaEntityId: string | null;
}

export interface PublicFinalizationInput {
    /** The live USER_READY claim handle, with the exact `acceptedUserId` P2 recorded. */
    claim:   ClaimHandle;
    invite:  PublicFinalizationInvite;
    /** The result of the immediately preceding P3 call (fresh, or the verified `alreadyCommitted` result of a retry). A P2-only handle has none and is refused. */
    receipt: Readonly<TenantAcceptanceResult>;
}

export interface PublicFinalizationResult {
    /**
     * TRUE only for the single call whose conditional Invite update changed the row. Only that call may go on to P5 (session) and P6 (welcome mail);
     * a call that merely found the invite already completed gets FALSE and must never issue a session.
     */
    completedByThisCall: boolean;
    /** The mirror image: the invite was already COMPLETED (same recorded user) when this call looked. Exactly one of the two flags is true. */
    alreadyCompleted:    boolean;
    userId:              string;
    membershipId:        string;
    personaEntityId:     string;
}

/** Test seams only. Each runs INSIDE the public transaction right after the named step and receives its client, so a test can fail, pause or change state on the same connection at that exact point. */
export interface PublicFinalizationHooks {
    /** Outside any transaction, right after the boundary renewal succeeded and before the transaction starts (a claim can still be lost in that gap). */
    afterBoundary?:      () => Promise<void>;
    afterInviteLock?:    (tx: Prisma.TransactionClient) => Promise<void>;
    afterUserLock?:      (tx: Prisma.TransactionClient) => Promise<void>;
    afterUserSchool?:    (tx: Prisma.TransactionClient) => Promise<void>;
    afterVerification?:  (tx: Prisma.TransactionClient) => Promise<void>;
    beforeInviteTransition?: (tx: Prisma.TransactionClient) => Promise<void>;
    afterInviteTransition?:  (tx: Prisma.TransactionClient) => Promise<void>;
}

interface InviteRow {
    id: string; schoolId: string; persona: string; personaEntityId: string | null; email: string; phase: string;
    accepted: boolean; revokedAt: Date | null; acceptedUserId: string | null; claimToken: string | null; live: boolean;
}
interface UserRow { id: string; email: string; isActive: boolean; isEmailVerified: boolean; emailVerifiedAt: Date | null }

const TX = { timeout: INVITE_P4_TX_TIMEOUT_MS, maxWait: INVITE_P4_TX_MAX_WAIT_MS } as const;

/** The caller's own facts disagree with the persisted invite or the receipt: a refusal, but not evidence about the invite, so nothing is recorded on it. */
class CallerMismatch extends Error {}

/** Thrown inside the transaction (rolling it back) when the final conditional Invite update changes no row; the caller then re-reads and classifies. */
class FenceMissed extends Error {}

/** Terminal, coded outcomes recorded on the invite for reconciliation (the lost-claim code is deliberately NOT recorded: the claim is not ours). */
const RECORDED_CODES: ReadonlySet<string> = new Set([AuthCodes.ACCEPT_STATE_INCONSISTENT]);

const normaliseEmail = (e: string): string => e.trim().toLowerCase();

/*
|--------------------------------------------------------------------------
| PUBLIC FINALIZATION (P4), R4.1.1 design sections 6.3 P4, 6.4, 6.5, 7, 9; task R4.1.2C
|
| ONE public-database transaction that, for the live owner of a USER_READY claim whose P3 has committed (receipt in hand):
|   1. locks the Invite row and checks it still belongs to this owner and user (or is already completed by the same user),
|   2. locks the recorded User and re-checks it exists, is active and still carries the invite's email,
|   3. upserts the UserSchool link (insert-only: an existing link is left exactly as it is),
|   4. if the account is unverified: isEmailVerified = true, emailVerifiedAt = (kept if already set, else now),
|   5. LAST: the conditional Invite update USER_READY -> COMPLETED (accepted, acceptedAt, completedAt), fenced on token + phase + user +
|      not accepted/revoked + live lease on the DATABASE clock. Zero rows rolls everything back.
| Steps 3 to 5 commit or roll back together. No cross-database transaction is claimed: P3 (tenant) has already committed before this starts.
|
| WINNER SEMANTICS: `completedByThisCall` is true for exactly one call per invitation. A retry after a lost response, a follower of a concurrent call and a
| different valid owner who finds the invite completed all get `alreadyCompleted` and must never issue a session (P5) or send a welcome mail (P6).
|
| It does NOT: issue sessions or tokens, send mail, sweep, touch the tenant database, change passwords or any other User field. Called by
| AcceptInviteUseCase and the reconciliation sweep.
|--------------------------------------------------------------------------
*/
export class InvitePublicFinalizationService {
    private readonly prisma:  PrismaClient;
    private readonly invites: IInviteRepository;

    constructor({ prismaClient, inviteRepository }: { prismaClient: PrismaClient; inviteRepository: IInviteRepository }) {
        this.prisma  = prismaClient;
        this.invites = inviteRepository;
    }

    async execute(input: PublicFinalizationInput, hooks: PublicFinalizationHooks = {}): Promise<Readonly<PublicFinalizationResult>> {
        const result = await this.executeUnstamped(input, hooks);
        // R4.1.2D: every result leaves P4 as a frozen, registered object; only the winner's carries session authority (finalization-authority.ts).
        return issueFinalizationResult(result, result.completedByThisCall
            ? { inviteId: input.invite.id, claimToken: input.claim.claimToken, userId: result.userId, schoolId: input.invite.schoolId, membershipId: result.membershipId }
            : null);
    }

    private async executeUnstamped(input: PublicFinalizationInput, hooks: PublicFinalizationHooks): Promise<PublicFinalizationResult> {
        const { claim, invite, receipt } = input;
        const userId = claim.acceptedUserId;

        // Handle: a USER_READY claim for THIS invite that names its user. A CLAIMED / P2-less handle has nothing to finish.
        if (claim.phase !== "USER_READY" || !userId || claim.inviteId !== invite.id) throw authErrors.acceptStateInconsistent();
        // Receipt: P4 follows P3. A handle that has only been through P2 has no receipt; a lookalike object, or a receipt of another invite or user, is refused.
        if (!isIssuedTenantReceipt(receipt)) throw new Error("InvitePublicFinalizationService.execute requires the receipt returned by the immediately preceding P3 call");
        if (receipt.userId !== userId || receipt.membershipId !== inviteMembershipId(invite.id) || !receipt.personaEntityId) throw authErrors.acceptStateInconsistent();
        // The invite facts the caller passes must be EXACTLY the ones P3 ran on, NULL included: a null persona record paired with an entity-bound receipt
        // (or the reverse) is refused here, before any I/O.
        if ((invite.personaEntityId ?? null) !== (receipt.invitePersonaEntityId ?? null)) throw authErrors.acceptStateInconsistent();
        // The task forbids an open tenant transaction here: P4 must start from a clean public boundary.
        if (TenantContext.getTransaction()) throw new Error("InvitePublicFinalizationService.execute must not run inside an open tenant transaction");

        // Phase boundary (design 6.4 rules 7 and 8): one fenced, database-clock statement. Lost or expired claim = stop, nothing was written.
        const leaseEnd = await this.invites.renewLeaseAtBoundary(invite.id, claim.claimToken, userId, INVITE_P4_MIN_REMAINING_SECONDS, INVITE_CLAIM_LEASE_SECONDS);
        if (!leaseEnd) return this.afterLostFence(input, userId);

        await hooks.afterBoundary?.();

        try {
            return await this.prisma.$transaction(tx => this.run(tx, input, userId, hooks), TX);
        } catch (err) {
            if (err instanceof FenceMissed) return this.afterLostFence(input, userId);
            if (err instanceof CallerMismatch) throw authErrors.acceptStateInconsistent();
            const code = err instanceof AppError ? err.code : undefined;
            if (code && RECORDED_CODES.has(code)) await this.recordQuietly(claim, code);
            throw this.mapKnown(err);
        }
    }

    // ── the transaction ──────────────────────────────────────────────────────────────────────────────────────────────────────
    private async run(tx: Prisma.TransactionClient, input: PublicFinalizationInput, userId: string, hooks: PublicFinalizationHooks): Promise<PublicFinalizationResult> {
        const { claim, invite, receipt } = input;
        const done = (completedByThisCall: boolean): PublicFinalizationResult => ({
            completedByThisCall, alreadyCompleted: !completedByThisCall, userId, membershipId: receipt.membershipId, personaEntityId: receipt.personaEntityId,
        });

        // 1. Lock the invite first. A takeover or completion by anyone else now waits for this transaction, and a stale owner is refused BEFORE it can write anything.
        const row = (await tx.$queryRaw<InviteRow[]>`
            SELECT "id", "schoolId", "persona"::text AS "persona", "personaEntityId", "email", "phase"::text AS "phase", "accepted", "revokedAt",
                   "acceptedUserId", "claimToken", ("claimExpiresAt" IS NOT NULL AND "claimExpiresAt" > timezone('UTC', clock_timestamp())) AS "live"
            FROM "Invite" WHERE "id" = ${invite.id} FOR UPDATE`)[0];
        await hooks.afterInviteLock?.(tx);
        const verdict = this.classify(row, input, userId);
        if (verdict === "completed") return done(false);                       // idempotent: nothing to write, and no winner status

        // 2. The recorded user, locked so a deactivation or password reset waits for us instead of slipping between check and commit
        const user = (await tx.$queryRaw<UserRow[]>`
            SELECT "id", "email", "isActive", "isEmailVerified", "emailVerifiedAt" FROM "User" WHERE "id" = ${userId} FOR UPDATE`)[0];
        await hooks.afterUserLock?.(tx);
        if (!user || !user.isActive || normaliseEmail(user.email) !== normaliseEmail(row.email)) throw authErrors.acceptStateInconsistent();

        // 3. UserSchool: insert-only. `update: {}` leaves an existing link untouched; the table has no status to reactivate (key: userId + schoolId).
        await tx.userSchool.upsert({ where: { userId_schoolId: { userId, schoolId: row.schoolId } }, update: {}, create: { userId, schoolId: row.schoolId } });
        await hooks.afterUserSchool?.(tx);

        // 4. Verification, only when needed. An existing timestamp is never replaced; nothing else on the User is written.
        if (!user.isEmailVerified) {
            await tx.user.update({ where: { id: userId }, data: { isEmailVerified: true, emailVerifiedAt: user.emailVerifiedAt ?? new Date() } });
        }
        await hooks.afterVerification?.(tx);

        // 5. The authoritative fence, and the LAST write: the conditional completion.
        // CLOCKS (R4.1.2C follow-up): the LEASE is compared with clock_timestamp(), which advances between statements. now() / CURRENT_TIMESTAMP is the
        // transaction-START time and is constant for this whole transaction, so a fence written with it could not see the lease run out while the earlier steps
        // ran. acceptedAt and completedAt deliberately stay on now(): they must be ONE identical instant (two clock_timestamp() calls in one statement differ),
        // and the transaction's start is an accurate "accepted at" for a transaction that commits or rolls back as a unit.
        await hooks.beforeInviteTransition?.(tx);
        const changed = await tx.$executeRaw`
            UPDATE "Invite" SET
                "phase" = 'COMPLETED'::"InvitePhase", "accepted" = true,
                "acceptedAt" = timezone('UTC', now()), "completedAt" = timezone('UTC', now()), "lastError" = NULL
            WHERE "id" = ${invite.id}
              AND "claimToken" = ${claim.claimToken}
              AND "phase" = 'USER_READY'::"InvitePhase"
              AND "acceptedUserId" = ${userId}
              AND "accepted" = false
              AND "revokedAt" IS NULL
              AND "claimExpiresAt" > timezone('UTC', clock_timestamp())`;
        if (changed !== 1) throw new FenceMissed();                             // rolls back the UserSchool and verification writes above
        await hooks.afterInviteTransition?.(tx);
        return done(true);
    }

    /**
     * Decides from the LOCKED invite row whether to proceed, answer "already completed", or fail closed. Runs before any write.
     * The persisted row is the authority: caller-supplied school, persona and persona record must agree with it and with the P3 receipt.
     * `live` (lease still valid) is computed with clock_timestamp() by the callers' queries: it is a point-in-time reading, and the final conditional UPDATE re-checks it.
     */
    private classify(row: InviteRow | undefined, input: PublicFinalizationInput, userId: string): "proceed" | "completed" {
        const { claim, invite, receipt } = input;
        if (!row) throw authErrors.acceptStateInconsistent();
        if (row.schoolId !== invite.schoolId || row.persona !== invite.persona || (row.personaEntityId ?? null) !== (invite.personaEntityId ?? null)) throw new CallerMismatch();
        // Exact equality with what P3 ran on, NULL included (an unconditional check: the persisted column is the authority, not the caller).
        if ((row.personaEntityId ?? null) !== (receipt.invitePersonaEntityId ?? null)) throw new CallerMismatch();
        // An entity-bound invite must also have produced a membership on that same record; only a founding STAFF invite may carry NULL.
        if (row.personaEntityId !== null && row.personaEntityId !== receipt.personaEntityId) throw new CallerMismatch();
        if (row.personaEntityId === null && row.persona !== "STAFF") throw authErrors.acceptStateInconsistent();

        if (row.phase === "COMPLETED") {
            // Completed by whichever owner got there first. The SAME recorded user is an idempotent success; any other user is an integrity conflict.
            if (row.accepted && row.acceptedUserId === userId) return "completed";
            throw authErrors.acceptStateInconsistent();
        }
        if (row.revokedAt || row.accepted) throw authErrors.acceptStateInconsistent();           // revoked, or accepted by the legacy flow without completing
        if (row.phase !== "USER_READY") throw authErrors.acceptInProgress();                      // released or reset: this handle no longer owns anything
        if (row.acceptedUserId !== userId) throw authErrors.acceptStateInconsistent();            // write-once user differs: never finish for someone else
        if (row.claimToken !== claim.claimToken || !row.live) throw authErrors.acceptInProgress();   // other owner, or the lease ran out
        return "proceed";
    }

    /**
     * The fence was missed (boundary renewal or final update affected no row). Re-reads the invite OUTSIDE any transaction and answers truthfully:
     * completed for the same user = idempotent success without winner status; otherwise the precise failure. Never writes.
     */
    private async afterLostFence(input: PublicFinalizationInput, userId: string): Promise<PublicFinalizationResult> {
        const { invite, receipt } = input;
        const row = (await this.prisma.$queryRaw<InviteRow[]>`
            SELECT "id", "schoolId", "persona"::text AS "persona", "personaEntityId", "email", "phase"::text AS "phase", "accepted", "revokedAt",
                   "acceptedUserId", "claimToken", ("claimExpiresAt" IS NOT NULL AND "claimExpiresAt" > timezone('UTC', clock_timestamp())) AS "live"
            FROM "Invite" WHERE "id" = ${invite.id}`)[0];
        let verdict: "proceed" | "completed";
        try { verdict = this.classify(row, input, userId); }
        catch (err) { throw err instanceof CallerMismatch ? authErrors.acceptStateInconsistent() : err; }
        if (verdict === "completed") {
            return { completedByThisCall: false, alreadyCompleted: true, userId, membershipId: receipt.membershipId, personaEntityId: receipt.personaEntityId };
        }
        // Still looks like ours, yet the fenced statement refused it a moment ago (the lease ended in between): the claim is lost.
        throw authErrors.acceptInProgress();
    }

    /** A foreign-key failure on UserSchool (the school row is gone) is a state problem, not a crash. */
    private mapKnown(err: unknown): unknown {
        if ((err as { code?: string } | null)?.code === "P2003") return authErrors.acceptStateInconsistent();
        return err;
    }

    /** Sanitised, fenced, never throws: a machine code only; phase, user and lease stay as they are. */
    private async recordQuietly(claim: ClaimHandle, code: string): Promise<void> {
        try { await this.invites.recordClaimError(claim.inviteId, claim.claimToken, code); }
        catch (err) {
            const text = String((err as Error)?.message ?? err).split(claim.claimToken).join("[redacted]").slice(0, 300);
            console.error(`⚠️  Could not record invite error code (invite ${claim.inviteId}): ${text}`);
        }
    }
}

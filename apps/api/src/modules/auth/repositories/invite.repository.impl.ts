import { Prisma, PrismaClient } from "../../../generated/public/client";
import { InviteEntity }         from "../domain/auth.entity";
import { AbandonedInvite, IInviteRepository, InviteClaimRow } from "./invite.repository";
import {
    INVITE_LAST_ERROR_PATTERN, INVITE_SWEEP_BACKOFF_BASE_SECONDS, INVITE_SWEEP_BACKOFF_MAX_SECONDS,
} from "../domain/invite-recovery.constants";

export class InviteRepositoryImpl implements IInviteRepository {
    private readonly prisma: PrismaClient;

    constructor({ prismaClient }: { prismaClient: PrismaClient }) {
        this.prisma = prismaClient;
    }

    async create(data: Prisma.InviteUncheckedCreateInput): Promise<InviteEntity> {
        return (await this.prisma.invite.create({ data })) as unknown as InviteEntity;
    }

    async findByTokenHash(hash: string): Promise<InviteEntity | null> {
        return (await this.prisma.invite.findUnique({ where: { token: hash } })) as unknown as InviteEntity | null;
    }

    async findById(id: string, schoolId: string): Promise<InviteEntity | null> {
        return (await this.prisma.invite.findFirst({ where: { id, schoolId } })) as unknown as InviteEntity | null;
    }

    // Only plain pending invites: one that is being accepted (CLAIMED / USER_READY) is not "pending" for an administrator
    async listPending(schoolId: string): Promise<InviteEntity[]> {
        return (await this.prisma.invite.findMany({
            where:   { schoolId, accepted: false, phase: "PENDING", revokedAt: null, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: "desc" },
        })) as unknown as InviteEntity[];
    }

    // A newer invite for the same person and capacity supersedes older PENDING ones. An invite already being accepted is never
    // revoked from under its owner: revoking after the tenant commit would make completion impossible (R4.1.1 design, section 6.4 rule 5).
    async revokePendingForEmail(schoolId: string, email: string, persona: string): Promise<void> {
        await this.prisma.invite.updateMany({
            where: { schoolId, email, persona: persona as never, accepted: false, phase: "PENDING", revokedAt: null },
            data:  { revokedAt: new Date() },
        });
    }

    async revoke(id: string, schoolId: string): Promise<boolean> {
        const res = await this.prisma.invite.updateMany({
            where: { id, schoolId, accepted: false, phase: "PENDING", revokedAt: null },
            data:  { revokedAt: new Date() },
        });
        return res.count === 1;
    }

    // ── Legacy claim: single winner when the same invite is accepted twice at once ──
    // Writes both the legacy flag and the phase in ONE statement so the invariant  accepted <=> COMPLETED  never breaks, and so it
    // can never take an invite that the durable (new) protocol currently holds (phase CLAIMED / USER_READY).
    async claim(id: string): Promise<boolean> {
        const now = new Date();
        const res = await this.prisma.invite.updateMany({
            where: { id, accepted: false, phase: "PENDING", revokedAt: null, expiresAt: { gt: now } },
            data:  { accepted: true, acceptedAt: now, phase: "COMPLETED", completedAt: now },
        });
        return res.count === 1;
    }

    // Legacy compensation. `acceptedUserId: null` keeps it from ever reverting an invite completed by the durable protocol.
    async unclaim(id: string): Promise<void> {
        await this.prisma.invite.updateMany({
            where: { id, accepted: true, phase: "COMPLETED", acceptedUserId: null },
            data:  { accepted: false, acceptedAt: null, phase: "PENDING", completedAt: null },
        });
    }

    // ── P1: durable claim with a lease ────────────────────────────────────────────────────────────────────────────────────────
    // One conditional UPDATE ... RETURNING. Timestamp columns are `timestamp without time zone` holding UTC (Prisma's convention),
    // so "now" is timezone('UTC', now()): comparing against a bare now() would shift by the session time zone.
    async claimForAcceptance(id: string, claimToken: string, leaseSeconds: number): Promise<InviteClaimRow | null> {
        if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) throw new RangeError("leaseSeconds must be an integer from 1 to 3600");
        const rows = await this.prisma.$queryRaw<InviteClaimRow[]>`
            UPDATE "Invite" SET
                "phase"          = CASE WHEN "phase" = 'PENDING'::"InvitePhase" THEN 'CLAIMED'::"InvitePhase" ELSE "phase" END,
                "claimToken"     = ${claimToken},
                "claimedAt"      = timezone('UTC', now()),
                "claimExpiresAt" = timezone('UTC', now()) + make_interval(secs => ${leaseSeconds}::double precision),
                "claimAttempts"  = "claimAttempts" + 1,
                "lastError"      = NULL
            WHERE "id" = ${id}
              AND "accepted" = false
              AND "revokedAt" IS NULL
              AND (
                    ("phase" = 'PENDING'::"InvitePhase" AND "expiresAt" > timezone('UTC', now()))
                 OR ("phase" IN ('CLAIMED'::"InvitePhase", 'USER_READY'::"InvitePhase") AND "claimExpiresAt" < timezone('UTC', now()))
              )
            RETURNING "id", "phase", "claimToken", "claimedAt", "claimExpiresAt", "claimAttempts", "acceptedUserId"`;
        return rows[0] ?? null;
    }

    async releaseClaim(id: string, claimToken: string, reason: string | null): Promise<boolean> {
        const lastError = reason && INVITE_LAST_ERROR_PATTERN.test(reason) ? reason : null;
        const res = await this.prisma.invite.updateMany({
            where: { id, claimToken, phase: "CLAIMED", acceptedUserId: null },
            data:  { phase: "PENDING", claimToken: null, claimedAt: null, claimExpiresAt: null, lastError },
        });
        return res.count === 1;
    }

    // ── R4.1.2F: reconciliation sweep ─────────────────────────────────────────────────────────────────────────────────────────
    findAbandonedClaimed(limit: number): Promise<AbandonedInvite[]> {
        return this.prisma.$queryRaw<AbandonedInvite[]>`
            SELECT "id", "schoolId", "claimToken" FROM "Invite"
            WHERE "phase" = 'CLAIMED'::"InvitePhase"
              AND "accepted" = false AND "revokedAt" IS NULL AND "acceptedUserId" IS NULL AND "claimToken" IS NOT NULL
              AND "claimExpiresAt" < timezone('UTC', clock_timestamp())
            ORDER BY "claimExpiresAt", "id"
            LIMIT ${limit}`;
    }

    findAbandonedUserReady(limit: number): Promise<AbandonedInvite[]> {
        // Extra wait after expiry: base * (2^(attempts - 1) - 1), capped. A first abandonment waits 0 s. The exponent is bounded to avoid overflow.
        return this.prisma.$queryRaw<AbandonedInvite[]>`
            SELECT i."id", i."schoolId", i."claimToken" FROM "Invite" i
            JOIN "School" s ON s."id" = i."schoolId"
            WHERE i."phase" = 'USER_READY'::"InvitePhase"
              AND i."accepted" = false AND i."revokedAt" IS NULL AND i."acceptedUserId" IS NOT NULL AND i."claimToken" IS NOT NULL
              AND i."claimExpiresAt" < timezone('UTC', clock_timestamp()) - make_interval(secs => LEAST(
                    ${INVITE_SWEEP_BACKOFF_MAX_SECONDS}::double precision,
                    ${INVITE_SWEEP_BACKOFF_BASE_SECONDS}::double precision * (power(2, LEAST(GREATEST(i."claimAttempts" - 1, 0), 16)) - 1)))
              AND s."status"::text = 'active' AND s."isActive" = true AND s."deletedAt" IS NULL
              AND s."schemaName" IS NOT NULL AND s."schemaProvisionedAt" IS NOT NULL
            ORDER BY i."claimExpiresAt", i."id"
            LIMIT ${limit}`;
    }

    async releaseAbandonedClaim(id: string, observedToken: string): Promise<boolean> {
        const changed = await this.prisma.$executeRaw`
            UPDATE "Invite" SET
                "phase" = 'PENDING'::"InvitePhase", "claimToken" = NULL, "claimedAt" = NULL, "claimExpiresAt" = NULL, "lastError" = NULL
            WHERE "id" = ${id}
              AND "claimToken" = ${observedToken}
              AND "phase" = 'CLAIMED'::"InvitePhase"
              AND "acceptedUserId" IS NULL
              AND "accepted" = false
              AND "revokedAt" IS NULL
              AND "claimExpiresAt" < timezone('UTC', clock_timestamp())`;
        return changed === 1;
    }

    async takeOverAbandonedUserReady(id: string, observedToken: string, claimToken: string, leaseSeconds: number): Promise<InviteClaimRow | null> {
        if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) throw new RangeError("leaseSeconds must be an integer from 1 to 3600");
        const rows = await this.prisma.$queryRaw<InviteClaimRow[]>`
            UPDATE "Invite" SET
                "claimToken"     = ${claimToken},
                "claimedAt"      = timezone('UTC', clock_timestamp()),
                "claimExpiresAt" = timezone('UTC', clock_timestamp()) + make_interval(secs => ${leaseSeconds}::double precision),
                "claimAttempts"  = "claimAttempts" + 1,
                "lastError"      = NULL
            WHERE "id" = ${id}
              AND "claimToken" = ${observedToken}
              AND "phase" = 'USER_READY'::"InvitePhase"
              AND "acceptedUserId" IS NOT NULL
              AND "accepted" = false
              AND "revokedAt" IS NULL
              AND "claimExpiresAt" < timezone('UTC', clock_timestamp())
            RETURNING "id", "phase", "claimToken", "claimedAt", "claimExpiresAt", "claimAttempts", "acceptedUserId"`;
        return rows[0] ?? null;
    }

    // Fenced read for resume (R4.1.1 design 6.4 rule 1: stale or expired owners must not proceed). The lease is judged on the DATABASE clock.
    async verifyUserReadyOwnership(id: string, claimToken: string, acceptedUserId: string): Promise<boolean> {
        const rows = await this.prisma.$queryRaw<{ ok: number }[]>`
            SELECT 1 AS ok FROM "Invite"
            WHERE "id" = ${id}
              AND "claimToken" = ${claimToken}
              AND "phase" = 'USER_READY'::"InvitePhase"
              AND "acceptedUserId" = ${acceptedUserId}
              AND "accepted" = false
              AND "revokedAt" IS NULL
              AND "claimExpiresAt" > timezone('UTC', now())`;
        return rows.length === 1;
    }

    // Phase-boundary renewal / safe-start check for P3. A single statement so check and extension cannot interleave.
    renewLeaseForTenantStep(id: string, claimToken: string, acceptedUserId: string, minRemainingSeconds: number, leaseSeconds: number): Promise<Date | null> {
        return this.renewLeaseAtBoundary(id, claimToken, acceptedUserId, minRemainingSeconds, leaseSeconds);
    }

    // The one statement behind every phase-boundary renewal (before P3 and before P4): same fence, same database clock.
    async renewLeaseAtBoundary(id: string, claimToken: string, acceptedUserId: string, minRemainingSeconds: number, leaseSeconds: number): Promise<Date | null> {
        if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) throw new RangeError("leaseSeconds must be an integer from 1 to 3600");
        if (!Number.isInteger(minRemainingSeconds) || minRemainingSeconds < 0 || minRemainingSeconds > leaseSeconds) {
            throw new RangeError("minRemainingSeconds must be an integer from 0 up to leaseSeconds (a renewed lease must itself satisfy the safe-start rule)");
        }
        const rows = await this.prisma.$queryRaw<{ claimExpiresAt: Date }[]>`
            UPDATE "Invite" SET
                "claimExpiresAt" = CASE
                    WHEN "claimExpiresAt" < timezone('UTC', now()) + make_interval(secs => ${minRemainingSeconds}::double precision)
                    THEN timezone('UTC', now()) + make_interval(secs => ${leaseSeconds}::double precision)
                    ELSE "claimExpiresAt" END
            WHERE "id" = ${id}
              AND "claimToken" = ${claimToken}
              AND "phase" = 'USER_READY'::"InvitePhase"
              AND "acceptedUserId" = ${acceptedUserId}
              AND "accepted" = false
              AND "revokedAt" IS NULL
              AND "claimExpiresAt" > timezone('UTC', now())
            RETURNING "claimExpiresAt"`;
        return rows[0]?.claimExpiresAt ?? null;
    }

    async recordClaimError(id: string, claimToken: string, code: string): Promise<boolean> {
        if (!INVITE_LAST_ERROR_PATTERN.test(code)) throw new RangeError("lastError must be a short machine code");
        const res = await this.prisma.invite.updateMany({
            where: { id, claimToken, phase: "USER_READY", accepted: false },
            data:  { lastError: code },
        });
        return res.count === 1;
    }

    // Conditional: a resend must not rotate the token of an invite that was accepted, revoked or is being accepted
    async replaceToken(id: string, tokenHash: string, expiresAt: Date): Promise<boolean> {
        const res = await this.prisma.invite.updateMany({
            where: { id, accepted: false, phase: "PENDING", revokedAt: null },
            data:  { token: tokenHash, expiresAt },
        });
        return res.count === 1;
    }

    // Never deletes an invite that is in flight, whatever its own expiry says
    async deleteExpired(): Promise<void> {
        await this.prisma.invite.deleteMany({ where: { expiresAt: { lt: new Date() }, accepted: false, phase: "PENDING" } });
    }
}

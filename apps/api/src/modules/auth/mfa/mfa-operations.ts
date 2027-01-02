/*
| Server-side operations (no HTTP route): first-time bootstrap, reset, and the one-time session cutover.
| Each runs in one transaction with its audit row; if the audit cannot be written, nothing changes.
*/
import type { PrismaClient } from "../../../generated/public/client";
import { GRANT_TTL_MS, hashSetupCode, newSetupCode } from "./mfa.service";

export class MfaRefusal extends Error {}
export interface Operator { name: string; serverAccount: string; host: string }

const activeAdmin = (db: PrismaClient, email: string) =>
    db.user.findFirst({ where: { email: email.trim().toLowerCase(), isActive: true, platformMember: { is: { status: "active" } } }, select: { id: true, email: true } });

const audit = (action: string, targetId: string | null, operator: Operator, metadata: Record<string, unknown> = {}) => ({ data: {
    userId: null, schoolId: null, actorType: "system" as const, action, entity: "User", entityId: targetId, module: "auth",
    metadata: { operator: operator.name, serverAccount: operator.serverAccount, host: operator.host, ...metadata },
} });

/** One target, one outstanding grant; see design section 3. Returns the grant, to be printed once. */
export async function bootstrapMfa(db: PrismaClient, email: string, operator: Operator): Promise<string> {
    const target = await activeAdmin(db, email);
    const grant = newSetupCode();
    try {
        await db.$transaction(async tx => {
            const [state] = await tx.$queryRaw<{ bootstrapTargetUserId: string | null; grantExpiresAt: Date | null; bootstrapCompletedAt: Date | null }[]>`
                SELECT "bootstrapTargetUserId", "grantExpiresAt", "bootstrapCompletedAt" FROM "PlatformSecurityState" WHERE "id" = 1 FOR UPDATE`;
            if (!state) throw new MfaRefusal("The security state row is missing. Run the database migrations.");
            if (state.bootstrapCompletedAt) throw new MfaRefusal("First-time setup is already complete. This command is permanently disabled.");
            if (await tx.userMfa.findFirst({ where: { firstConfirmedAt: { not: null } } })) throw new MfaRefusal("An administrator has already set up MFA.");
            if (!target) throw new MfaRefusal("That email is not an active platform administrator.");
            if (state.bootstrapTargetUserId && state.bootstrapTargetUserId !== target.id) {
                throw new MfaRefusal("First-time setup is bound to a different administrator and cannot be moved.");
            }
            const pending = await tx.userMfa.findUnique({ where: { userId: target.id }, select: { pendingExpiresAt: true } });
            const liveUntil = [state.grantExpiresAt, pending?.pendingExpiresAt].filter((d): d is Date => !!d && d > new Date()).sort((a, b) => +b - +a)[0];
            if (liveUntil) throw new MfaRefusal(`A setup code or setup is still in progress. Try again after ${liveUntil.toISOString()}.`);
            await tx.platformSecurityState.update({ where: { id: 1 }, data: {
                bootstrapTargetUserId: target.id, grantHash: hashSetupCode(grant), grantExpiresAt: new Date(Date.now() + GRANT_TTL_MS), grantGeneration: { increment: 1 },
            } });
            await tx.auditLog.create(audit("auth.mfa_bootstrap_issued", target.id, operator));
        });
    } catch (e) {
        if (e instanceof MfaRefusal) await db.auditLog.create(audit("auth.mfa_bootstrap_refused", target?.id ?? null, operator, { reason: e.message }));
        throw e;
    }
    return grant;
}

/** Design section 7. Only for someone who has enrolled before; never a way to add an administrator. */
export async function resetMfa(db: PrismaClient, o: { email: string; reason: string; operator: Operator; override24h?: boolean }) {
    const target = await activeAdmin(db, o.email);
    if (!target) throw new MfaRefusal("That email is not an active platform administrator.");
    if (o.reason.trim().length < 5) throw new MfaRefusal("A reason is required.");
    const grant = newSetupCode();
    const summary = await db.$transaction(async tx => {
        const [state] = await tx.$queryRaw<{ bootstrapCompletedAt: Date | null }[]>`SELECT "bootstrapCompletedAt" FROM "PlatformSecurityState" WHERE "id" = 1 FOR UPDATE`;
        if (!state?.bootstrapCompletedAt) throw new MfaRefusal("First-time setup has not been completed. Use mfa:bootstrap.");
        const row = await tx.userMfa.findUnique({ where: { userId: target.id } });
        if (!row?.firstConfirmedAt) throw new MfaRefusal("That administrator has never set up MFA, so there is nothing to reset.");
        const recent = !!row.lastResetAt && Date.now() - row.lastResetAt.getTime() < 24 * 3600_000;
        // An unused, expired reset grant may be reissued; a second reset of a working factor within a day needs the override.
        if (recent && row.secret && !o.override24h) throw new MfaRefusal("This administrator was reset less than 24 hours ago. Add --override-24h if this is intended.");
        const updated = await tx.userMfa.update({ where: { userId: target.id }, data: {
            secret: null, confirmedAt: null, pendingSecret: null, pendingExpiresAt: null, pendingGeneration: null,
            mfaVersion: { increment: 1 }, lastUsedStep: null, attemptCount: 0, attemptWindowStart: null, lastResetAt: new Date(),
        } });
        await tx.mfaRecoveryCode.deleteMany({ where: { userId: target.id } });
        const revoked = await tx.refreshToken.updateMany({
            where: { revokedAt: null, OR: [{ userId: target.id, schoolId: null }, { impersonatorId: target.id }] },
            data:  { revokedAt: new Date() },
        });
        const data = { codeHash: hashSetupCode(grant), kind: "reset", expiresAt: new Date(Date.now() + GRANT_TTL_MS), createdById: null };
        await tx.mfaEnrolmentGrant.upsert({ where: { userId: target.id }, create: { userId: target.id, ...data }, update: data });
        const facts = { reason: o.reason.trim(), previousVersion: row.mfaVersion, newVersion: updated.mfaVersion, sessionsRevoked: revoked.count, override24h: !!o.override24h && recent };
        await tx.auditLog.create(audit("auth.mfa_reset", target.id, o.operator, facts));
        return facts;
    });
    const admins = await db.user.findMany({ where: { isActive: true, platformMember: { is: { status: "active" } } }, select: { email: true } });
    return { grant, ...summary, targetEmail: target.email, adminEmails: admins.map(a => a.email) };
}

/** Design section 5: end every platform and impersonation session, once. Run after all old API instances have stopped. */
export async function cutoverSessions(db: PrismaClient, operator: Operator): Promise<number> {
    return db.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "PlatformSecurityState" WHERE "id" = 1 FOR UPDATE`;
        if (await tx.auditLog.findFirst({ where: { action: "auth.mfa_cutover" } })) throw new MfaRefusal("The session cutover has already been run.");
        const revoked = await tx.refreshToken.updateMany({ where: { revokedAt: null, OR: [{ schoolId: null }, { impersonatorId: { not: null } }] }, data: { revokedAt: new Date() } });
        await tx.auditLog.create(audit("auth.mfa_cutover", null, operator, { sessionsRevoked: revoked.count }));
        return revoked.count;
    });
}

/*
| Every change to MFA state. PostgreSQL decides: grants, replay, recovery-code use, attempt limits and bootstrap are conditional
| updates or locked transactions, so concurrent requests cannot both win. Secrets, codes and grants are never logged.
*/
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient, Prisma } from "../../../generated/public/client";
import type { EncryptionService } from "../../../shared/services/encryption.service";
import { matchTotp, newTotpSecret } from "./totp";
import { mfaErrors } from "./mfa.errors";

export const GRANT_TTL_MS = 15 * 60_000;
export const PENDING_TTL_MS = 10 * 60_000;
export const RECOVERY_CODE_COUNT = 10;
export const ATTEMPTS_PER_USER = 10;
export const ATTEMPT_WINDOW_SECONDS = 15 * 60;

type Tx = Prisma.TransactionClient;
export type Factor = { code?: string; recoveryCode?: string };

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const normalise = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** 20 hex characters (80 bits), shown in groups. Stored as a plain hash so that recovery works even if the encryption key is lost. */
export const newSetupCode = () => randomBytes(10).toString("hex").toUpperCase().match(/.{5}/g)!.join("-");
export const hashSetupCode = (code: string) => sha(normalise(code));

export class MfaService {
    private readonly db: PrismaClient;
    private readonly encryption: EncryptionService;
    constructor({ prismaClient, encryptionService }: { prismaClient: PrismaClient; encryptionService: EncryptionService }) {
        this.db = prismaClient;
        this.encryption = encryptionService;
    }

    async status(userId: string): Promise<{ enrolled: boolean; version: number }> {
        const row = await this.db.userMfa.findUnique({ where: { userId } });
        return { enrolled: Boolean(row?.secret && row.confirmedAt), version: row?.mfaVersion ?? 1 };
    }

    async audit(db: Tx | PrismaClient, action: string, userId: string | null, metadata: Record<string, unknown> = {}, actorId: string | null = userId) {
        await db.auditLog.create({ data: {
            userId: actorId, schoolId: null, actorType: "super_admin", action, entity: "User", entityId: userId,
            module: "auth", metadata: metadata as Prisma.InputJsonValue,
        } });
    }

    /** Reserves one of the user's attempts, atomically. A new challenge or a Redis flush does not reset this. */
    private async reserveAttempt(userId: string): Promise<void> {
        const changed = await this.db.$executeRaw`
            UPDATE "UserMfa" SET
                "attemptCount" = CASE WHEN "attemptWindowStart" IS NULL OR "attemptWindowStart" < timezone('UTC', clock_timestamp()) - make_interval(secs => ${ATTEMPT_WINDOW_SECONDS}::double precision) THEN 1 ELSE "attemptCount" + 1 END,
                "attemptWindowStart" = CASE WHEN "attemptWindowStart" IS NULL OR "attemptWindowStart" < timezone('UTC', clock_timestamp()) - make_interval(secs => ${ATTEMPT_WINDOW_SECONDS}::double precision) THEN timezone('UTC', clock_timestamp()) ELSE "attemptWindowStart" END
            WHERE "userId" = ${userId}
              AND ("attemptWindowStart" IS NULL OR "attemptCount" < ${ATTEMPTS_PER_USER}
                   OR "attemptWindowStart" < timezone('UTC', clock_timestamp()) - make_interval(secs => ${ATTEMPT_WINDOW_SECONDS}::double precision))`;
        if (changed !== 1) throw mfaErrors.locked();
    }

    private decrypt(packed: string): string {
        try { return this.encryption.decrypt(packed); }
        catch { throw mfaErrors.unavailable(); } // wrong or lost key: fail closed
    }

    /**
     * Checks a TOTP or recovery code for an enrolled user. Returns the step that uses it up; `spend` must run in the same
     * transaction as whatever the code unlocks, and fails if someone else used the code first.
     */
    async check(userId: string, factor: Factor): Promise<{ version: number; spend: (tx: Tx) => Promise<void>; usedRecoveryCode: boolean }> {
        await this.reserveAttempt(userId);
        const row = await this.db.userMfa.findUnique({ where: { userId } });
        if (!row?.secret || !row.confirmedAt) throw mfaErrors.codeInvalid();
        const version = row.mfaVersion;
        const succeeded = { attemptCount: 0, attemptWindowStart: null };

        if (factor.recoveryCode) {
            const found = await this.db.mfaRecoveryCode.findUnique({ where: { userId_codeHash: { userId, codeHash: hashSetupCode(factor.recoveryCode) } } });
            if (!found || found.usedAt) throw mfaErrors.codeInvalid();
            return { version, usedRecoveryCode: true, spend: async tx => {
                const used = await tx.mfaRecoveryCode.updateMany({ where: { id: found.id, usedAt: null }, data: { usedAt: new Date() } });
                const same = await tx.userMfa.updateMany({ where: { userId, mfaVersion: version }, data: succeeded });
                if (used.count !== 1 || same.count !== 1) throw mfaErrors.codeInvalid();
                await this.audit(tx, "auth.mfa_recovery_code_used", userId);
            } };
        }

        const step = matchTotp(this.decrypt(row.secret), factor.code ?? "");
        if (step === null) throw mfaErrors.codeInvalid();
        return { version, usedRecoveryCode: false, spend: async tx => {
            const won = await tx.userMfa.updateMany({
                where: { userId, mfaVersion: version, OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: step } }] },
                data:  { lastUsedStep: step, ...succeeded },
            });
            if (won.count !== 1) throw mfaErrors.codeInvalid();
        } };
    }

    private lockState(tx: Tx) {
        return tx.$queryRaw<{ bootstrapTargetUserId: string | null; grantGeneration: number; bootstrapCompletedAt: Date | null }[]>`
            SELECT "bootstrapTargetUserId", "grantGeneration", "bootstrapCompletedAt" FROM "PlatformSecurityState" WHERE "id" = 1 FOR UPDATE`
            .then(rows => { if (!rows[0]) throw mfaErrors.unavailable(); return rows[0]; });
    }

    /** Uses up an enrolment grant and creates a pending secret, returned once. A password alone never gets here. */
    async startEnrolment(userId: string, grant: string): Promise<string> {
        const secret = newTotpSecret();
        const codeHash = hashSetupCode(grant);
        await this.db.$transaction(async tx => {
            const state = await this.lockState(tx);
            let generation: number | null = null;
            if (!state.bootstrapCompletedAt) {
                const used = await tx.platformSecurityState.updateMany({
                    where: { id: 1, bootstrapTargetUserId: userId, grantHash: codeHash, grantExpiresAt: { gt: new Date() } },
                    data:  { grantHash: null }, // the expiry stays: it still governs when a new grant may be issued
                });
                if (used.count !== 1) throw mfaErrors.grantInvalid();
                generation = state.grantGeneration;
            } else {
                const used = await tx.mfaEnrolmentGrant.deleteMany({ where: { userId, codeHash, expiresAt: { gt: new Date() } } });
                if (used.count !== 1) throw mfaErrors.grantInvalid();
            }
            const pending = { pendingSecret: this.encryption.encrypt(secret), pendingExpiresAt: new Date(Date.now() + PENDING_TTL_MS), pendingGeneration: generation };
            await tx.userMfa.upsert({ where: { userId }, create: { userId, ...pending }, update: pending });
            await this.audit(tx, "auth.mfa_enrolment_started", userId);
        });
        return secret;
    }

    /** Checks the first code from the authenticator. `activate` runs in one transaction with the session it unlocks. */
    async checkEnrolment(userId: string, code: string): Promise<{ activate: (tx: Tx) => Promise<{ version: number; recoveryCodes: string[] }> }> {
        await this.reserveAttempt(userId);
        const row = await this.db.userMfa.findUnique({ where: { userId } });
        const pending = row?.pendingSecret;
        if (!pending || !row.pendingExpiresAt || row.pendingExpiresAt <= new Date()) throw mfaErrors.enrolmentExpired();
        const step = matchTotp(this.decrypt(pending), code);
        if (step === null) throw mfaErrors.codeInvalid();

        return { activate: async tx => {
            const state = await this.lockState(tx); // serialises concurrent confirmations
            const current = await tx.userMfa.findUnique({ where: { userId } });
            if (current?.pendingSecret !== pending || !current.pendingExpiresAt || current.pendingExpiresAt <= new Date()) throw mfaErrors.enrolmentExpired();
            if (!state.bootstrapCompletedAt) {
                if (state.bootstrapTargetUserId !== userId || current.pendingGeneration !== state.grantGeneration) throw mfaErrors.enrolmentExpired();
                await tx.platformSecurityState.update({ where: { id: 1 }, data: { bootstrapCompletedAt: new Date(), grantHash: null, grantExpiresAt: null } });
                await tx.mfaEnrolmentGrant.deleteMany({});
                await tx.userMfa.updateMany({ where: { userId: { not: userId } }, data: { pendingSecret: null, pendingExpiresAt: null, pendingGeneration: null } });
            }
            await tx.userMfa.update({ where: { userId }, data: {
                secret: pending, confirmedAt: new Date(), firstConfirmedAt: current.firstConfirmedAt ?? new Date(),
                pendingSecret: null, pendingExpiresAt: null, pendingGeneration: null,
                lastUsedStep: step, attemptCount: 0, attemptWindowStart: null,
            } });
            const recoveryCodes = await this.replaceRecoveryCodes(tx, userId);
            await this.audit(tx, "auth.mfa_enrolled", userId);
            return { version: current.mfaVersion, recoveryCodes };
        } };
    }

    async replaceRecoveryCodes(tx: Tx, userId: string): Promise<string[]> {
        const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newSetupCode);
        await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
        await tx.mfaRecoveryCode.createMany({ data: codes.map(c => ({ id: randomUUID(), userId, codeHash: hashSetupCode(c) })) });
        return codes;
    }

    async regenerateRecoveryCodes(userId: string, code: string): Promise<string[]> {
        const proof = await this.check(userId, { code });
        return this.db.$transaction(async tx => {
            await proof.spend(tx);
            const codes = await this.replaceRecoveryCodes(tx, userId);
            await this.audit(tx, "auth.mfa_recovery_codes_regenerated", userId);
            return codes;
        });
    }

    /** D11: an enrolled admin, with a fresh code, lets an admin who has NEVER enrolled set up MFA. */
    async issueAdminGrant(actorId: string, targetUserId: string, code: string): Promise<string> {
        if (actorId === targetUserId) throw mfaErrors.notEligible("You cannot issue a setup code to yourself.");
        const proof = await this.check(actorId, { code });
        const grant = newSetupCode();
        await this.db.$transaction(async tx => {
            await proof.spend(tx);
            const state = await this.lockState(tx);
            if (!state.bootstrapCompletedAt) throw mfaErrors.notEligible("First-time setup has not been completed.");
            const member = await tx.platformMember.findFirst({ where: { userId: targetUserId, status: "active" } });
            if (!member) throw mfaErrors.notEligible("That person is not an active platform administrator.");
            if ((await tx.userMfa.findUnique({ where: { userId: targetUserId } }))?.firstConfirmedAt) {
                throw mfaErrors.notEligible("That administrator has already set up MFA. Use the reset command.");
            }
            const data = { codeHash: hashSetupCode(grant), kind: "admin", expiresAt: new Date(Date.now() + GRANT_TTL_MS), createdById: actorId };
            await tx.mfaEnrolmentGrant.upsert({ where: { userId: targetUserId }, create: { userId: targetUserId, ...data }, update: data });
            await this.audit(tx, "auth.mfa_grant_issued", targetUserId, {}, actorId);
        });
        return grant;
    }
}

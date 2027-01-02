import { PrismaClient } from "../../../generated/public/client";
import { withTenantTransaction } from "../../../infrastructure/database/prisma/prisma.client";
import { TenantContext, TenantTransactionClient } from "../../../infrastructure/database/prisma/tenant.context";
import { AppError } from "../../../shared/errors/domain.errors";
import { AuditService, auditEventId } from "../../audit/services/audit.service";
import { IInviteRepository } from "../repositories/invite.repository";
import { ClaimHandle } from "./invite-claim.service";
import { createFoundingStaffRecord } from "./founding-staff";
import { issueTenantReceipt } from "./tenant-receipt";
import { authErrors } from "../domain/auth.errors";
import { AuthCodes } from "../domain/auth.enums";
import { PersonaType } from "../types/auth.types";
import { inviteAcceptedAuditKey, inviteMembershipId } from "../domain/invite-recovery.ids";
import {
    INVITE_CLAIM_LEASE_SECONDS, INVITE_P3_MIN_REMAINING_SECONDS, INVITE_P3_TX_MAX_WAIT_MS, INVITE_P3_TX_TIMEOUT_MS,
} from "../domain/invite-recovery.constants";

/** What P3 needs to know about the invite. The caller (P0) loaded it and resolved the role; P3 re-checks everything tenant-side that can change. */
export interface TenantAcceptanceInvite {
    id:              string;
    schoolId:        string;
    persona:         PersonaType;
    personaEntityId: string | null;
    /** Recorded as `MembershipRole.assignedById`, as the legacy flow does. */
    sentById:        string;
}

export interface TenantAcceptanceInput {
    /** The live USER_READY claim handle (from `claim()`, after P2 or on resume). P3 writes nothing unless it still owns that claim. */
    claim:   ClaimHandle;
    invite:  TenantAcceptanceInvite;
    role:    { id: string; sourceTemplateKey: string | null };
    /**
     * For the audit event metadata only: whether this acceptance created the account. Omit it when the caller does not know (a background
     * resume); the event then carries no `newAccount` key at all, which means "unknown", never "existing account".
     */
    newAccount?: boolean;
    /** Request details for the audit row (absent for a background resume). */
    meta?:   { ip?: string; userAgent?: string };
}

export interface TenantAcceptanceResult {
    membershipId:    string;
    personaEntityId: string;
    /**
     * The persona record the INVITE named when P3 ran (null = a founding-administrator invite, whose Staff record P3 created or reused). Carried so P4 can
     * require exact equality, NULL included, with the persisted invite: `personaEntityId` above can never be compared with a NULL column, because a
     * founding invite legitimately has one.
     */
    invitePersonaEntityId: string | null;
    userId:          string;
    /** True when the deterministic Membership already existed (an earlier P3 committed): it was verified and nothing was written. */
    alreadyCommitted: boolean;
}

/** Test seams only. Each runs INSIDE the tenant transaction right after the named write, so a test can fail or pause at that exact point. */
export interface TenantAcceptanceHooks {
    afterLock?:        () => Promise<void>;
    afterPersonaLink?: () => Promise<void>;
    afterFoundingStaff?: () => Promise<void>;
    afterMembership?:  () => Promise<void>;
    afterMembershipRole?: () => Promise<void>;
    afterAudit?:       () => Promise<void>;
}

type PersonaTable = "Staff" | "Guardian" | "Student";
const TABLE: Record<PersonaType, PersonaTable> = { STAFF: "Staff", GUARDIAN: "Guardian", STUDENT: "Student" };

interface PersonaRow { id: string; userId: string | null; isActive: boolean; deletedAt: Date | null }

const TX = { timeout: INVITE_P3_TX_TIMEOUT_MS, maxWait: INVITE_P3_TX_MAX_WAIT_MS } as const;

/** Unique-constraint violation (any column): a concurrent writer won a race inside the transaction. */
const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === "P2002";

/** The coded outcomes that no retry can fix without an administrator. They are recorded on the invite (`lastError`) for reconciliation. */
const TERMINAL_CODES: ReadonlySet<string> = new Set([AuthCodes.PERSONA_LINKED_ELSEWHERE, AuthCodes.PERSONA_INACTIVE, AuthCodes.ACCEPT_MEMBERSHIP_CONFLICT, AuthCodes.ACCEPT_STATE_INCONSISTENT]);

/*
|--------------------------------------------------------------------------
| TENANT ACCEPTANCE (P3), R4.1.1 design sections 6.3 P3, 6.3.4, 6.4 to 6.7; D13 policy from the R4.1.2B task
|
| ONE idempotent tenant transaction that, for a live USER_READY claim:
|   (a) finds the persona record (locked) and re-checks it is still eligible (D13), then links it to `acceptedUserId` (idempotent),
|   (b) creates a founding Staff row, its employee-number sequence step and its StaffBranch where no record exists,
|   (c) creates the Membership under its DETERMINISTIC id plus its MembershipRole,
|   (d) enqueues exactly one `auth.invite_accepted` event in the tenant AuditOutbox, in the same transaction.
| Any failure rolls back every tenant write, including the sequence increment and the outbox row.
|
| It does NOT: touch UserSchool, e-mail verification or the Invite's phase (P4), issue sessions (P5), send mail (P6), or delete users. It is
| NOT called by the accept endpoint yet (R4.1.2B is a dormant slice, like R4.1.2A).
|
| ATOMICITY LIMIT: the Invite lives in the public database and the memberships in the tenant schema, so there is NO cross-database transaction.
| The public claim is checked at the boundary (fenced, database clock) before the tenant transaction starts, and the tenant transaction is
| idempotent, so an attempt that outlives its lease converges with its successor on the same Membership rather than duplicating it.
|--------------------------------------------------------------------------
*/
export class InviteTenantAcceptanceService {
    private readonly prisma:  PrismaClient;
    private readonly invites: IInviteRepository;
    private readonly audit:   AuditService;

    constructor({ prismaClient, inviteRepository, auditService }: { prismaClient: PrismaClient; inviteRepository: IInviteRepository; auditService: AuditService }) {
        this.prisma  = prismaClient;
        this.invites = inviteRepository;
        this.audit   = auditService;
    }

    async execute(input: TenantAcceptanceInput, hooks: TenantAcceptanceHooks = {}): Promise<Readonly<TenantAcceptanceResult>> {
        const { claim, invite, role } = input;
        const userId = claim.acceptedUserId;

        // A handle without a decided user is not a USER_READY claim: P2 has not committed, so there is nothing for P3 to attach to.
        if (claim.phase !== "USER_READY" || !userId || claim.inviteId !== invite.id) throw authErrors.acceptStateInconsistent();
        // Never nest inside someone else's transaction: P3 owns its boundary (and its timeout), and the lease check must come first.
        if (TenantContext.getTransaction()) throw new Error("InviteTenantAcceptanceService.execute must not run inside an open tenant transaction");

        // Public reads happen BEFORE the tenant transaction so no tenant connection is held across them.
        const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true, email: true, phone: true } });
        if (!user) throw authErrors.acceptStateInconsistent();     // recorded user vanished: fail closed (P2 notes: acceptedUserId has no FK on purpose)

        // Phase boundary (design 6.4 rules 7 and 8): fenced, database-clock renewal so the lease outlives the transaction. Lost claim = stop, write nothing.
        const leaseEnd = await this.invites.renewLeaseForTenantStep(invite.id, claim.claimToken, userId, INVITE_P3_MIN_REMAINING_SECONDS, INVITE_CLAIM_LEASE_SECONDS);
        if (!leaseEnd) throw authErrors.acceptInProgress();

        try {
            return issueTenantReceipt(await withTenantTransaction(tx => this.run(tx, input, userId, user, hooks), TX));   // R4.1.2C: the receipt P4 requires
        } catch (err) {
            const code = err instanceof AppError ? err.code : undefined;
            if (code && TERMINAL_CODES.has(code)) await this.recordQuietly(claim, code);
            throw err;
        }
    }

    // ── the tenant transaction ───────────────────────────────────────────────────────────────────────────────────────────────
    private async run(
        tx: TenantTransactionClient, input: TenantAcceptanceInput, userId: string,
        user: { firstName: string | null; lastName: string | null; email: string | null; phone: string | null }, hooks: TenantAcceptanceHooks,
    ): Promise<TenantAcceptanceResult> {
        const { invite, role } = input;
        const membershipId = inviteMembershipId(invite.id);

        try {
            // Serialise every attempt on this invite (retry, takeover, a stale owner finishing late): the second one waits, then finds the committed Membership.
            await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, `invite-accept:${invite.id}`);
            await hooks.afterLock?.();

            // (a) Already committed by an earlier attempt: verify it is OURS, then skip. Never overwrite, never re-link, never enqueue again.
            const existing = await tx.membership.findUnique({ where: { id: membershipId }, include: { roles: { select: { roleId: true } } } });
            if (existing) return await this.verifyExisting(tx, existing, input, userId);

            // The role must still exist (it was resolved before the claim).
            const liveRole = await tx.schoolRole.findFirst({ where: { id: role.id, deletedAt: null }, select: { id: true } });
            if (!liveRole) throw authErrors.badRequest("The role for this invitation no longer exists. Ask for a new invite");

            // (b) persona: lock, D13 eligibility re-check, idempotent link (or founding Staff creation)
            const personaEntityId = await this.resolvePersona(tx, input, userId, user, hooks);
            await hooks.afterPersonaLink?.();

            // (c) "already a member" must look only at OTHER memberships (the deterministic one does not exist yet on this path)
            const sameLogin = await tx.membership.findFirst({ where: { userId, persona: invite.persona, id: { not: membershipId } }, select: { id: true } });
            if (sameLogin) throw authErrors.alreadyMember();
            const sameEntity = await tx.membership.findFirst({ where: { persona: invite.persona, personaEntityId, id: { not: membershipId } }, select: { userId: true } });
            if (sameEntity) throw sameEntity.userId === userId ? authErrors.alreadyMember() : authErrors.personaLinkedElsewhere();

            await tx.membership.create({ data: { id: membershipId, userId, persona: invite.persona, personaEntityId, status: "active" } });
            await hooks.afterMembership?.();
            await tx.membershipRole.create({ data: { membershipId, roleId: role.id, assignedById: invite.sentById } });
            await hooks.afterMembershipRole?.();

            // (d) the audit event, INSIDE this transaction. AuditService.log only enqueues when it sees an open transaction AND has an outbox; otherwise it silently
            // falls back to a best-effort public write. That fallback would hide a lost event, so the row is proved to be in this transaction.
            if (!TenantContext.getTransaction()) throw new Error("P3 audit enqueue requires the open tenant transaction");
            if (!this.audit.enqueuesInTransaction) throw new Error("P3 audit enqueue requires an AuditService wired with the tenant outbox: refusing the best-effort public fallback");
            const auditKey = inviteAcceptedAuditKey(invite.id);
            await this.audit.log({
                action: "auth.invite_accepted", userId, schoolId: invite.schoolId, actorMembershipId: membershipId,
                entity: "Invite", entityId: invite.id, idempotencyKey: auditKey,
                ipAddress: input.meta?.ip, userAgent: input.meta?.userAgent,
                metadata: { persona: invite.persona, ...(input.newAccount === undefined ? {} : { newAccount: input.newAccount }) },
            });
            const queued = await tx.auditOutbox.findUnique({ where: { id: auditEventId(auditKey) }, select: { id: true } });
            if (!queued) throw new Error("auth.invite_accepted was not enqueued in the tenant AuditOutbox (audit service has no outbox?): rolling back");
            await hooks.afterAudit?.();

            return { membershipId, personaEntityId, invitePersonaEntityId: invite.personaEntityId ?? null, userId, alreadyCommitted: false };
        } catch (err) {
            // A concurrent writer won a unique race despite the lock (for example the same login linked through another route): transient, retry converges.
            if (isUniqueViolation(err)) throw authErrors.acceptConflict();
            throw err;
        }
    }

    // ── committed earlier: verify, never trust ───────────────────────────────────────────────────────────────────────────────
    private async verifyExisting(
        tx: TenantTransactionClient,
        m: { id: string; userId: string; persona: string; personaEntityId: string; roles: { roleId: string }[] },
        input: TenantAcceptanceInput, userId: string,
    ): Promise<TenantAcceptanceResult> {
        const { invite, role } = input;
        let expectedEntity = invite.personaEntityId;
        if (!expectedEntity && invite.persona === "STAFF") {
            // Founding administrator: the record P3 created is the one linked to this login
            expectedEntity = (await tx.staff.findUnique({ where: { userId }, select: { id: true } }))?.id ?? null;
        }
        const matches = m.userId === userId && m.persona === invite.persona && !!expectedEntity && m.personaEntityId === expectedEntity
            && m.roles.some(r => r.roleId === role.id);
        // Mismatch means data this invite did not write sits on its deterministic id: integrity conflict, never silently accepted or overwritten.
        if (!matches) throw authErrors.acceptMembershipConflict();
        // Status is NOT compared: a deactivation after P3 suspends the membership through the staff lifecycle (D13); that must not block completion.
        return { membershipId: m.id, personaEntityId: m.personaEntityId, invitePersonaEntityId: invite.personaEntityId ?? null, userId, alreadyCommitted: true };
    }

    // ── persona record: lock, eligibility (D13), idempotent link ─────────────────────────────────────────────────────────────
    private async resolvePersona(
        tx: TenantTransactionClient, input: TenantAcceptanceInput, userId: string,
        user: { firstName: string | null; lastName: string | null; email: string | null; phone: string | null }, hooks: TenantAcceptanceHooks,
    ): Promise<string> {
        const { invite, role } = input;

        if (invite.persona === "STAFF" && !invite.personaEntityId) {
            // Founding administrator: reuse this login's Staff row if one exists (it must still be eligible), else create it here, in this transaction.
            const found = (await tx.$queryRawUnsafe<PersonaRow[]>(
                `SELECT "id", "userId", "isActive", "deletedAt" FROM "Staff" WHERE "userId" = $1 FOR UPDATE`, userId))[0];
            if (found) { this.assertEligible(found); return found.id; }
            const created = await createFoundingStaffRecord(tx, userId, user, role.sourceTemplateKey);
            await hooks.afterFoundingStaff?.();
            return created.id;
        }
        if (!invite.personaEntityId) throw authErrors.acceptStateInconsistent();   // guardian/student invites always name a record

        const table = TABLE[invite.persona];
        const row = (await tx.$queryRawUnsafe<PersonaRow[]>(
            `SELECT "id", "userId", "isActive", ${table === "Staff" ? `"deletedAt"` : `NULL::timestamp AS "deletedAt"`} FROM "${table}" WHERE "id" = $1 FOR UPDATE`, invite.personaEntityId))[0];
        if (!row) throw authErrors.acceptStateInconsistent();

        this.assertEligible(row);                                    // D13: eligibility first, before any link decision
        if (row.userId === userId) return row.id;                    // already linked to this login: no-op
        if (row.userId) throw authErrors.personaLinkedElsewhere();   // linked to a different login: conflict

        if (invite.persona === "STAFF") {                            // one login = one staff record per school (legacy rule)
            const other = await tx.staff.findUnique({ where: { userId }, select: { id: true } });
            if (other && other.id !== row.id) throw authErrors.alreadyMember();
        }
        switch (invite.persona) {
            case "STAFF":    await tx.staff.update({    where: { id: row.id }, data: { userId } }); break;
            case "GUARDIAN": await tx.guardian.update({ where: { id: row.id }, data: { userId } }); break;
            case "STUDENT":  await tx.student.update({  where: { id: row.id }, data: { userId } }); break;
        }
        return row.id;
    }

    /** D13: a deactivated or deleted person is never linked and never gets access. Fail closed, no tenant writes (the transaction rolls back). */
    private assertEligible(row: PersonaRow): void {
        if (row.deletedAt || !row.isActive) throw authErrors.personaInactive();
    }

    /** Sanitised, fenced, never throws: only a machine code reaches the invite, and the phase / user / lease stay as they are. */
    private async recordQuietly(claim: ClaimHandle, code: string): Promise<void> {
        try { await this.invites.recordClaimError(claim.inviteId, claim.claimToken, code); }
        catch (err) {
            const text = String((err as Error)?.message ?? err).split(claim.claimToken).join("[redacted]").slice(0, 300);
            console.error(`⚠️  Could not record invite error code (invite ${claim.inviteId}): ${text}`);
        }
    }
}

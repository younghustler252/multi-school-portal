import { PrismaClient } from "../../../generated/public/client";
import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import { SweepGate } from "../../../infrastructure/jobs/sweep/sweep-gate";
import { PressureProbe, poolPressure, waitForRelief, isSqueezed } from "../../../infrastructure/jobs/sweep/sweep-pressure";
import { TenantPoolCapacityError } from "../../../infrastructure/database/prisma/pool/managed-pg-adapter";
import { AppError } from "../../../shared/errors/domain.errors";
import { AbandonedInvite, IInviteRepository } from "../repositories/invite.repository";
import { InviteClaimService } from "./invite-claim.service";
import { MembershipService } from "./membership.service";
import { InviteTenantAcceptanceService } from "./invite-tenant-acceptance.service";
import { InvitePublicFinalizationService } from "./invite-public-finalization.service";
import { INVITE_SWEEP_BATCH_SIZE } from "../domain/invite-recovery.constants";

/*
|--------------------------------------------------------------------------
| INVITATION RECONCILIATION SWEEP (R4.1.2F), R4.1.1 design section 6.5
|
| Recovers acceptances that were abandoned (claim lease expired):
|   CLAIMED    -> PENDING. No user was decided, so there is nothing to undo.
|   USER_READY -> take the lease, run P3 then P4 for the RECORDED user.
|
| It never creates or resolves a user, checks a password, issues a session (P5) or sends a welcome mail (P6): it has no dependency that could.
| P4 hands the completing call a winner authority; this class drops that result at once and never passes it on.
| Pool-capacity pressure is deferred, not failed: the candidate lease expires and the one-minute recurring sweep rediscovers it. Other failures are reported. Nothing is ever compensated after P3.
| Reports and logs carry counts and machine codes only: no ids, tokens, addresses or error messages.
|--------------------------------------------------------------------------
*/
export interface InviteReconciliationReport {
    released:         number;
    /** CLAIMED candidates that changed after they were read (renewed, taken over, revoked, advanced). Left alone. */
    releaseSkipped:   number;
    completed:        number;
    alreadyCompleted: number;
    /** USER_READY candidates not acquired: the school stopped being serviceable, or the row changed. Left alone. */
    takeoverSkipped:  number;
    /** Deferred for temporary tenant-pool capacity pressure; the recurring sweep retries after lease expiry. */
    deferredCapacity: number;
    failed:           number;
    failures:         Record<string, number>;
    interrupted:      boolean;
}

export interface InviteReconciliationOptions {
    gate:        SweepGate;
    batchSize?:  number;
    shouldStop?: () => boolean;
    pressure?:   PressureProbe;
    /** Test seams only. */
    pressureMaxWaitMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    afterDiscovery?: (claimed: AbandonedInvite[], userReady: AbandonedInvite[]) => Promise<void>;
    afterTakeover?:  (inviteId: string) => Promise<void>;
}

const category = (err: unknown): string =>
    err instanceof AppError && typeof err.code === "string" && /^[A-Z0-9_]{1,64}$/.test(err.code) ? err.code : "UNEXPECTED";

export class InviteReconciliationService {
    private readonly prisma:      PrismaClient;
    private readonly invites:     IInviteRepository;
    private readonly claims:      InviteClaimService;
    private readonly memberships: MembershipService;
    private readonly tenantStep:  InviteTenantAcceptanceService;
    private readonly publicStep:  InvitePublicFinalizationService;

    constructor(d: {
        prismaClient: PrismaClient; inviteRepository: IInviteRepository; inviteClaimService: InviteClaimService; membershipService: MembershipService;
        inviteTenantAcceptanceService: InviteTenantAcceptanceService; invitePublicFinalizationService: InvitePublicFinalizationService;
    }) {
        this.prisma = d.prismaClient; this.invites = d.inviteRepository; this.claims = d.inviteClaimService; this.memberships = d.membershipService;
        this.tenantStep = d.inviteTenantAcceptanceService; this.publicStep = d.invitePublicFinalizationService;
    }

    async run(o: InviteReconciliationOptions): Promise<InviteReconciliationReport> {
        const limit = o.batchSize ?? INVITE_SWEEP_BATCH_SIZE;
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError("batchSize must be an integer from 1 to 500");
        const report: InviteReconciliationReport = {
            released: 0, releaseSkipped: 0, completed: 0, alreadyCompleted: 0, takeoverSkipped: 0, deferredCapacity: 0, failed: 0, failures: {}, interrupted: false,
        };
        const stopping = () => { if (o.shouldStop?.()) report.interrupted = true; return report.interrupted; };
        const fail = (err: unknown) => { report.failed++; const c = category(err); report.failures[c] = (report.failures[c] ?? 0) + 1; };
        const pressure = o.pressure ?? poolPressure;
        const pressureMaxWaitMs = o.pressureMaxWaitMs ?? 2_000;
        const fallbackOwner = {};
        let fallbackActive = false;

        const beforeDispatch = async (): Promise<void> => {
            if (fallbackActive) {
                if (!isSqueezed(pressure())) {
                    o.gate.leaveFallback(fallbackOwner);
                    fallbackActive = false;
                }
                return;
            }
            const relief = await waitForRelief(pressure, pressureMaxWaitMs, o.sleep, o.now);
            if (relief.timedOut && o.gate.enterFallback(fallbackOwner)) fallbackActive = true;
        };

        try {
            const claimed   = await this.invites.findAbandonedClaimed(limit);
            const userReady = await this.invites.findAbandonedUserReady(limit);
            await o.afterDiscovery?.(claimed, userReady);

            // Public database only.
            for (const c of claimed) {
                if (stopping()) return report;
                try {
                    if (await this.invites.releaseAbandonedClaim(c.id, c.claimToken)) report.released++;
                    else report.releaseSkipped++;
                } catch (err) { fail(err); }
            }

            // One at a time, each through the gate shared with the all-school sweeps. The lease is taken only once a slot is held.
            for (const c of userReady) {
                if (stopping()) return report;
                try {
                    await beforeDispatch();
                    await o.gate.run(async () => {
                        // Shutdown may begin while this candidate is waiting for a shared sweep slot.
                        if (stopping()) return;
                        const outcome = await this.rollForward(c, o);
                        report[outcome]++;
                    });
                } catch (err) {
                    // The pool manager enforces the hard process-wide bound. Temporary capacity pressure is deferred:
                    // the takeover lease expires and the recurring one-minute sweep rediscovers the candidate.
                    if (err instanceof TenantPoolCapacityError) report.deferredCapacity++;
                    else fail(err);
                }
            }
            return report;
        } finally {
            // This run must never leave the process-wide sweep gate in one-at-a-time fallback mode.
            o.gate.leaveFallback(fallbackOwner);
        }
    }

    private async rollForward(c: AbandonedInvite, o: InviteReconciliationOptions): Promise<"completed" | "alreadyCompleted" | "takeoverSkipped"> {
        const school = await this.prisma.school.findFirst({
            where:  { id: c.schoolId, status: "active", isActive: true, deletedAt: null, schemaProvisionedAt: { not: null } },
            select: { schemaName: true },
        });
        if (!school?.schemaName) return "takeoverSkipped";

        const claim = await this.claims.takeOverAbandoned(c.id, c.claimToken);
        if (!claim) return "takeoverSkipped";
        await o.afterTakeover?.(c.id);

        const invite = await this.invites.findById(c.id, c.schoolId);       // re-read: the facts P3 and P4 require
        if (!invite) return "takeoverSkipped";
        const facts = { id: invite.id, schoolId: invite.schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId ?? null };

        // Only the tenant step runs in the school's context; no public transaction is open around it.
        const receipt = await TenantContext.run({ tenantSchema: school.schemaName, schoolId: c.schoolId }, async () => {
            const found = invite.roleId
                ? await this.memberships.getRole(invite.roleId)
                : await this.memberships.getDefaultRoleForPersona(invite.persona);
            // A named role that was deleted after P3 committed must not block completion: P3 verifies the committed membership by role id,
            // and itself refuses to create one for a role that no longer exists.
            const role = found ?? (invite.roleId ? { id: invite.roleId, sourceTemplateKey: null } : null);
            if (!role) throw new AppError("No role for this invitation", 400, true, "ROLE_UNAVAILABLE");
            return this.tenantStep.execute({ claim, invite: { ...facts, sentById: invite.sentById }, role });
        });

        const result = await this.publicStep.execute({ claim, invite: facts, receipt });
        return result.completedByThisCall ? "completed" : "alreadyCompleted";
    }
}

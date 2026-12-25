import { IUserRepository }   from "../repositories/user.repository";
import { PasswordService }   from "../../../shared/services/password.service";
import { AppError }          from "../../../shared/errors/domain.errors";
import { UserMapper }        from "../mappers/user.mapper";
import { InviteService }     from "../services/invite.service";
import { MembershipService } from "../services/membership.service";
import { AuthPolicyService } from "../services/auth-policy.service";
import { InviteClaim, InviteClaimService } from "../services/invite-claim.service";
import { InviteUserResolutionService, NewAccountInput } from "../services/invite-user-resolution.service";
import { InviteTenantAcceptanceService }   from "../services/invite-tenant-acceptance.service";
import { InvitePublicFinalizationService } from "../services/invite-public-finalization.service";
import { InviteSessionIssuanceService }    from "../services/invite-session-issuance.service";
import { InviteWelcomeDispatchService }    from "../services/invite-welcome-dispatch.service";
import { authErrors }        from "../domain/auth.errors";
import { AcceptInviteDtoType } from "../dtos/invite.dto";
import { AuthenticatedResult, RequestMeta } from "../types/auth.types";

interface Dependencies {
    userRepository:                  IUserRepository;
    passwordService:                 PasswordService;
    userMapper:                      UserMapper;
    inviteService:                   InviteService;
    membershipService:               MembershipService;
    authPolicyService:               AuthPolicyService;
    inviteClaimService:              InviteClaimService;
    inviteUserResolutionService:     InviteUserResolutionService;
    inviteTenantAcceptanceService:   InviteTenantAcceptanceService;
    invitePublicFinalizationService: InvitePublicFinalizationService;
    inviteSessionIssuanceService:    InviteSessionIssuanceService;
    inviteWelcomeDispatchService:    InviteWelcomeDispatchService;
}

/*
|--------------------------------------------------------------------------
| ACCEPT INVITE (R4.1.2G): orchestration only. Every rule lives in the step it calls (R4.1.1 design 6.3).
|   P0 checks that need no state -> P1 claim -> P2 user + USER_READY -> P3 tenant -> P4 public -> P5 session -> P6 welcome
|
| Nothing is compensated. P2 releases its own claim when it fails; after P2 the invite only rolls forward (the person retries
| once the lease ends, or the reconciliation sweep completes it). A created user is never deleted.
| Only the call P4 reports as the winner gets a session and dispatches the welcome mail.
| Must run on the school's own host (tenant context active). No transaction is opened here.
|--------------------------------------------------------------------------
*/
export class AcceptInviteUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(dto: AcceptInviteDtoType, hostSchoolId: string, meta: RequestMeta): Promise<AuthenticatedResult> {
        const d      = this.d;
        // ── P0: read-only checks ──
        const invite = await d.inviteService.loadUsable(dto.token, hostSchoolId, { allowStartedAfterExpiry: true });
        const role = invite.roleId
            ? await d.membershipService.getRole(invite.roleId)
            : await d.membershipService.getDefaultRoleForPersona(invite.persona);
        if (!role) throw authErrors.badRequest("The role for this invitation no longer exists. Ask for a new invite");

        const ip = meta.ip ?? "";
        let newAccount: NewAccountInput | undefined;
        let existing = undefined as Awaited<ReturnType<InviteUserResolutionService["proveExistingAccount"]>> | undefined;

        if (await d.userRepository.findByEmail(invite.email)) {
            // Existing account: the password proves ownership. An email match alone never does.
            existing = await d.inviteUserResolutionService.proveExistingAccount(invite.email, dto.password, ip);
            if (!existing) throw authErrors.invalidCredentials();
        } else {
            // Past expiry only a proven existing account may continue (a started acceptance); never a new one.
            if (invite.expiresAt < new Date()) throw authErrors.inviteExpired();
            // A staff member invited from an existing staff record can skip typing their name: it comes from that record
            if ((!dto.firstName || !dto.lastName) && invite.persona === "STAFF" && invite.personaEntityId) {
                const c = await d.membershipService.getStaffContact(invite.personaEntityId);
                if (c) { dto = { ...dto, firstName: dto.firstName || c.firstName, lastName: dto.lastName || c.lastName, phone: dto.phone || c.phone || undefined }; }
            }
            if (!dto.firstName || !dto.lastName) throw authErrors.badRequest("First name and last name are required");
            if (dto.password !== dto.confirmPassword) throw authErrors.badRequest("Passwords do not match");
            await d.authPolicyService.assertPasswordAllowed(dto.password, true);
            // Hashed before the claim so that the slow step does not use up the lease.
            newAccount = { passwordHash: await d.passwordService.hash(dto.password), firstName: dto.firstName, lastName: dto.lastName, phone: dto.phone };
        }

        // ── P1: claim ──
        const claim = await d.inviteClaimService.claim(invite.id);
        if (!claim) throw authErrors.acceptInProgress();

        // ── P2: decide the user (skipped by P2 itself when an earlier attempt already recorded one) ──
        const resolved = await d.inviteUserResolutionService.resolveUser({
            claim, inviteEmail: invite.email, password: dto.password, ip, newAccount,
            existing: existing ?? undefined,
            beforeBind: async account => {
                if (await d.membershipService.findByUserPersona(account.id, invite.persona)) throw authErrors.alreadyMember();
            },
        });
        // The P1 handle predates P2. This is the same claim, now naming the recorded user; P3 and P4 re-check it in the database.
        const ready = new InviteClaim(claim.inviteId, claim.claimToken, "USER_READY", claim.claimExpiresAt, claim.claimAttempts, resolved.userId);
        const facts = { id: invite.id, schoolId: invite.schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId ?? null };

        // ── P3 (tenant transaction), then P4 (public transaction) ──
        const receipt = await d.inviteTenantAcceptanceService.execute({
            claim: ready, invite: { ...facts, sentById: invite.sentById }, role,
            ...(resolved.resumed ? {} : { newAccount: Boolean(newAccount) }),
            meta: { ip: meta.ip ?? undefined, userAgent: meta.userAgent ?? undefined },
        });
        const finalization = await d.invitePublicFinalizationService.execute({ claim: ready, invite: facts, receipt });

        // The account is ready from here on: every failure means "sign in normally", never a rollback.
        if (!finalization.completedByThisCall) throw authErrors.sessionAuthorityLost();
        try {
            const tokens = await d.inviteSessionIssuanceService.execute({ finalization, meta: { ip, userAgent: meta.userAgent ?? null } });
            const user = await d.userRepository.findById(finalization.userId);
            if (!user) throw authErrors.acceptStateInconsistent();
            return {
                status:  "AUTHENTICATED",
                user:    d.userMapper.toResponse(user),
                session: { kind: "school", schoolId: invite.schoolId, membershipId: finalization.membershipId, persona: invite.persona },
                tokens,
            };
        } catch (err) {
            console.error(`[invite-accept] completed without a session (invite ${invite.id}): ${err instanceof AppError ? err.code : "UNEXPECTED"}`);
            throw authErrors.sessionAuthorityLost();
        } finally {
            // P6: winner only, after P4 committed. It never throws.
            await d.inviteWelcomeDispatchService.dispatch(finalization);
        }
    }
}

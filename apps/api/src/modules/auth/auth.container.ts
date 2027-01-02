import { MfaService } from "./mfa/mfa.service";
import { MfaChallengeStore } from "./mfa/mfa-challenge.store";
import { MfaSignInUseCase } from "./mfa/mfa-sign-in.usecase";
import { MfaController } from "./mfa/mfa.controller";
import { asClass, asFunction } from "awilix";
import type { AwilixContainer } from "awilix";

import { UserMapper }                   from "./mappers/user.mapper";
import { UserRepositoryImpl }           from "./repositories/user.repository.impl";
import { OtpRepositoryImpl }            from "./repositories/otp.repository.impl";
import { RefreshTokenRepositoryImpl }   from "./repositories/refresh-token.repository.impl";
import { InviteRepositoryImpl }         from "./repositories/invite.repository.impl";

import { TokenHashService }    from "./services/token-hash.service";
import { AuthSessionService }  from "./services/auth-session.service";
import { LoginAttemptService } from "./services/login-attempt.service";
import { InviteClaimService }          from "./services/invite-claim.service";
import { InviteUserResolutionService } from "./services/invite-user-resolution.service";
import { InviteTenantAcceptanceService } from "./services/invite-tenant-acceptance.service";
import { InvitePublicFinalizationService } from "./services/invite-public-finalization.service";
import { InviteSessionIssuanceService } from "./services/invite-session-issuance.service";
import { InviteReconciliationService }     from "./services/invite-reconciliation.service";
import { InviteWelcomeDispatchService, WelcomeQueuePort } from "./services/invite-welcome-dispatch.service";
import { InviteWelcomeDeliveryService } from "./services/invite-welcome-delivery.service";
import { AuthPolicyService }   from "./services/auth-policy.service";
import { AuthAuditService }    from "./services/auth-audit.service";
import { AuthMessageService }  from "./services/auth-message.service";
import { OtpService }          from "./services/otp.service";
import { MembershipService }   from "./services/membership.service";
import { InviteService }       from "./services/invite.service";
import { UrlService }          from "../../shared/services/url.service";

import { RegisterUseCase }       from "./usecases/register.usecase";
import { VerifyEmailUseCase }    from "./usecases/verify-email.usecase";
import { LoginUseCase }          from "./usecases/login.usecase";
import { RefreshTokenUseCase }   from "./usecases/refresh-token.usecase";
import { LogoutUseCase }         from "./usecases/logout.usecase";
import { ForgotPasswordUseCase } from "./usecases/forgot-password.usecase";
import { ResetPasswordUseCase }  from "./usecases/reset-password.usecase";
import { ResendOtpUseCase }      from "./usecases/resend-otp.usecase";
import { SwitchPersonaUseCase }  from "./usecases/switch-persona.usecase";
import { ValidateInviteUseCase } from "./usecases/validate-invite.usecase";
import { AcceptInviteUseCase }   from "./usecases/accept-invite.usecase";
import { SendInviteUseCase }     from "./usecases/send-invite.usecase";
import { ManageInvitesUseCase }  from "./usecases/manage-invites.usecase";
import { ExchangeImpersonationTokenUseCase } from "./usecases/exchange-impersonation-token.usecase";

import { AuthController } from "./controllers/auth.controller";

/*
|--------------------------------------------------------------------------
| AUTH CONTAINER
| Requires from registerShared: prismaClient, tokenService, passwordService,
| mailService. Requires planRepository (plans module) for the free plan.
| urlService is registered here for now; move it to registerShared when convenient.
| Services that hold no per-request state are singletons; anything that reads
| the tenant context (membership, policy) or request data is scoped.
|--------------------------------------------------------------------------
*/

export const registerAuth = (container: AwilixContainer): void => {
    container.register({
        // Mapper + shared helpers
        userMapper:          asClass(UserMapper).singleton(),
        tokenHashService:    asClass(TokenHashService).singleton(),
        urlService:          asClass(UrlService).singleton(),

        // Repositories
        userRepository:         asClass(UserRepositoryImpl).scoped(),
        otpRepository:          asClass(OtpRepositoryImpl).scoped(),
        refreshTokenRepository: asClass(RefreshTokenRepositoryImpl).scoped(),
        inviteRepository:       asClass(InviteRepositoryImpl).scoped(),

        // Services
        authSessionService:  asClass(AuthSessionService).scoped(),
        mfaService:          asClass(MfaService).scoped(),
        mfaChallengeStore:   asClass(MfaChallengeStore).singleton(),
        mfaSignInUseCase:    asClass(MfaSignInUseCase).scoped(),
        mfaController:       asClass(MfaController).scoped(),
        loginAttemptService: asClass(LoginAttemptService).scoped(),
        authPolicyService:   asClass(AuthPolicyService).scoped(),
        authAuditService:    asClass(AuthAuditService).scoped(),
        authMessageService:  asClass(AuthMessageService).scoped(),
        otpService:          asClass(OtpService).scoped(),
        membershipService:   asClass(MembershipService).scoped(),
        inviteService:       asClass(InviteService).scoped(),
        // R4.1.2A: durable invitation state (P1 claim, P2 user resolution). Called by AcceptInviteUseCase; P1 also backs the reconciliation sweep's takeover.
        inviteClaimService:          asClass(InviteClaimService).scoped(),
        inviteUserResolutionService: asClass(InviteUserResolutionService).scoped(),
        // R4.1.2B: P3 tenant acceptance transaction. Needs auditService (registerAudit). Called by AcceptInviteUseCase and the reconciliation sweep.
        inviteTenantAcceptanceService: asClass(InviteTenantAcceptanceService).scoped(),
        // R4.1.2C: P4 public finalization transaction. Called by AcceptInviteUseCase and the reconciliation sweep.
        invitePublicFinalizationService: asClass(InvitePublicFinalizationService).scoped(),
        // R4.1.2D: P5 winner-only session issuance. Called by AcceptInviteUseCase only.
        inviteSessionIssuanceService: asClass(InviteSessionIssuanceService).scoped(),
        // R4.1.2E: P6 winner-only welcome email. The queue is imported on first use (like the notification queue), so building the container opens no Redis
        // connection. Dispatched by AcceptInviteUseCase for the winner; delivered by the auth-welcome worker.
        welcomeQueue: asFunction((): WelcomeQueuePort => ({
            add: async (name, data, opts) => (await import("../../infrastructure/jobs/queues/auth-welcome.queue")).authWelcomeQueue.add(name, data, opts),
        })).singleton(),
        inviteWelcomeDispatchService: asClass(InviteWelcomeDispatchService).scoped(),
        inviteWelcomeDeliveryService: asClass(InviteWelcomeDeliveryService).scoped(),

        // R4.1.2F: scheduled recovery of abandoned acceptances (worker only). Has no session or mail dependency, on purpose.
        inviteReconciliationService: asClass(InviteReconciliationService).scoped(),

        // Use cases
        registerUseCase:       asClass(RegisterUseCase).scoped(),
        verifyEmailUseCase:    asClass(VerifyEmailUseCase).scoped(),
        loginUseCase:          asClass(LoginUseCase).scoped(),
        refreshTokenUseCase:   asClass(RefreshTokenUseCase).scoped(),
        logoutUseCase:         asClass(LogoutUseCase).scoped(),
        forgotPasswordUseCase: asClass(ForgotPasswordUseCase).scoped(),
        resetPasswordUseCase:  asClass(ResetPasswordUseCase).scoped(),
        resendOtpUseCase:      asClass(ResendOtpUseCase).scoped(),
        switchPersonaUseCase:  asClass(SwitchPersonaUseCase).scoped(),
        validateInviteUseCase: asClass(ValidateInviteUseCase).scoped(),
        acceptInviteUseCase:   asClass(AcceptInviteUseCase).scoped(),
        sendInviteUseCase:     asClass(SendInviteUseCase).scoped(),
        manageInvitesUseCase:  asClass(ManageInvitesUseCase).scoped(),
        exchangeImpersonationTokenUseCase: asClass(ExchangeImpersonationTokenUseCase).scoped(),

        // Controller
        authController: asClass(AuthController).scoped(),
    });
};

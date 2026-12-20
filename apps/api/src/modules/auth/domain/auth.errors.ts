import {
    UnauthorizedError,
    ForbiddenError,
    BadRequestError,
    ConflictError,
    NotFoundError,
    AppError,
} from "../../../shared/errors/domain.errors";
import { AuthCodes } from "./auth.enums";

/*
|--------------------------------------------------------------------------
| AUTH ERROR FACTORIES
| The ONLY place the auth module builds domain errors.
| Verified against domain.errors.ts: UnauthorizedError(message, code), ForbiddenError(message, code, details),
| BadRequest/Conflict/NotFound take one argument with fixed codes. Codes without a dedicated class
| (429 login limit, 503 registration) use AppError directly.
|--------------------------------------------------------------------------
*/

export const authErrors = {
    invalidCredentials: () => new UnauthorizedError("Invalid email or password", AuthCodes.INVALID_CREDENTIALS),
    accountInactive:    () => new ForbiddenError("Your account has been deactivated", AuthCodes.ACCOUNT_INACTIVE),
    accountLocked:      () => new ForbiddenError("Account temporarily locked. Try again later or reset your password", AuthCodes.ACCOUNT_LOCKED),
    emailNotVerified:   () => new ForbiddenError("Please verify your email before logging in", AuthCodes.EMAIL_NOT_VERIFIED),
    registrationLimited: () => new AppError("Too many registrations from this network. Please try again tomorrow", 429, true, "REGISTRATION_RATE_LIMITED"),
    loginRateLimited:   () => new AppError("Too many attempts. Please wait a few minutes and try again", 429, true, AuthCodes.LOGIN_RATE_LIMITED),

    invalidOtp:         () => new ForbiddenError("Invalid or expired verification code", AuthCodes.INVALID_OTP),
    otpMaxAttempts:     () => new ForbiddenError("Too many incorrect attempts. Please request a new code", AuthCodes.OTP_MAX_ATTEMPTS),

    refreshInvalid:     () => new UnauthorizedError("Session is no longer valid. Please log in again", AuthCodes.REFRESH_TOKEN_INVALID),
    refreshReused:      () => new UnauthorizedError("Session was revoked. Please log in again", AuthCodes.REFRESH_TOKEN_REUSED),
    refreshInProgress:  () => new UnauthorizedError("Session is being refreshed. Retry the request", AuthCodes.REFRESH_IN_PROGRESS),
    tenantMismatch:     () => new ForbiddenError("This session does not belong to this school", AuthCodes.TENANT_MISMATCH),

    inviteInvalid:      () => new NotFoundError("Invite"),
    inviteExpired:      () => new ForbiddenError("This invite has expired. Ask your administrator to send a new one", AuthCodes.INVITE_EXPIRED),
    inviteUsed:         () => new ForbiddenError("This invite has already been accepted", AuthCodes.INVITE_ALREADY_USED),
    inviteRevoked:      () => new ForbiddenError("This invite is no longer valid", AuthCodes.INVITE_REVOKED),
    alreadyMember:      () => new ConflictError("This person already has access to this school in that capacity"),

    // R4.1.2A: invitation acceptance recovery. All 409: the request is well formed but conflicts with the invite's current state.
    acceptInProgress:   () => new AppError("This invitation is being accepted right now. Please wait a moment and try again", 409, true, AuthCodes.ACCEPT_IN_PROGRESS),
    acceptConflict:     () => new AppError("We could not complete this invitation right now. Please try again", 409, true, AuthCodes.ACCEPT_CONFLICT),
    acceptAccountChanged: () => new AppError("Your account changed while the invitation was being accepted. Please try again", 409, true, AuthCodes.ACCEPT_ACCOUNT_CHANGED),
    accountExistsSignInRequired: () => new AppError(
        "An account already exists for this email. Use that account's existing password to accept this invitation, or sign in or reset your password first",
        409, true, AuthCodes.ACCOUNT_EXISTS_SIGN_IN_REQUIRED),
    acceptStateInconsistent: () => new AppError("This invitation cannot be completed automatically. Ask your administrator to send a new one", 409, true, AuthCodes.ACCEPT_STATE_INCONSISTENT),
    // R4.1.2B (P3). Terminal: retrying the same invite cannot succeed until an administrator acts.
    personaLinkedElsewhere: () => new AppError("This person's record is already linked to a different account. Ask your administrator for help", 409, true, AuthCodes.PERSONA_LINKED_ELSEWHERE),
    personaInactive:    () => new AppError("This person is no longer active at this school, so the invitation cannot be completed. Ask your administrator for help", 409, true, AuthCodes.PERSONA_INACTIVE),
    // R4.1.2D (P5). Terminal: the invitation's single session already exists; sign in normally.
    // R4.1.2D (P5). Terminal and NOT retryable: the invitation is already completed, so repeating it cannot sign the person in. Points to sign-in / recovery / admin.
    sessionAuthorityLost: () => new AppError("Your account is ready, but we couldn't sign you in automatically. Please sign in with your email and password, use \"Forgot password\" if you need to, or contact your school administrator for help", 409, true, AuthCodes.SESSION_AUTHORITY_LOST),
    sessionAlreadyIssued: () => new AppError("This invitation has already been used to sign in. Please sign in with your email and password", 409, true, AuthCodes.SESSION_ALREADY_ISSUED),
    acceptMembershipConflict: () => new AppError("This invitation cannot be completed automatically. Ask your administrator to send a new one", 409, true, AuthCodes.ACCEPT_MEMBERSHIP_CONFLICT),
    roleNotAllowed:     () => new ForbiddenError("You cannot grant a role with more access than you hold", AuthCodes.ROLE_NOT_ALLOWED),
    personaUnavailable: () => new ForbiddenError("That profile is not available for this account", AuthCodes.PERSONA_NOT_AVAILABLE),
    impersonationInvalid: () => new UnauthorizedError("Invalid or expired impersonation link", AuthCodes.IMPERSONATION_INVALID),

    emailExists:        () => new ConflictError("An account with this email already exists"),
    subdomainTaken:     () => new ConflictError("This subdomain is already taken. Please choose another"),
    subdomainReserved:  () => new ConflictError("This subdomain is not available. Please choose another"),
    schoolEmailTaken:   () => new ConflictError("A school with this email already exists"),
    weakPassword:       (message: string) => new BadRequestError(message),
    badRequest:         (message: string) => new BadRequestError(message),
    notFound:           (what: string)    => new NotFoundError(what),
    registrationUnavailable: () => new AppError("Registration is temporarily unavailable", 503, true, "REGISTRATION_UNAVAILABLE"),
};

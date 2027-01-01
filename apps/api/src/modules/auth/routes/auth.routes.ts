import { MfaController } from "../mfa/mfa.controller";
import { MfaEnrolStartDto, MfaEnrolConfirmDto, MfaVerifyDto, MfaCodeDto } from "../mfa/mfa.dto";
import { Router }          from "express";
import { container }       from "../../../container";
import { AuthController }  from "../controllers/auth.controller";
import { validate }        from "../../../infrastructure/middleware/validate.middleware";
import { authenticate }    from "../../../infrastructure/middleware/auth.middleware";
import { requireTenant }   from "../../../infrastructure/middleware/tenant-resolver.middleware";
import { requirePermission } from "../../../infrastructure/middleware/rbac.middleware";
import { mfaLimiter, otpAccountLimiter, otpIpLimiter, loginLimiter, loginIpLimiter, inviteLimiter, inviteIpLimiter, refreshLimiter, registerLimiter, exchangeLimiter } from "../../../infrastructure/middleware/rate-limit.middleware";
import { LoginDto, SwitchPersonaDto, ImpersonationExchangeDto } from "../dtos/login.dto";
import { RegisterDto }     from "../dtos/register.dto";
import { VerifyEmailDto, ResendOtpDto } from "../dtos/otp.dto";
import { ForgotPasswordDto, ResetPasswordDto } from "../dtos/password.dto";
import { ValidateInviteDto, AcceptInviteDto, SendInviteDto } from "../dtos/invite.dto";

/*
|--------------------------------------------------------------------------
| AUTH ROUTES
| Each route group has its own counter (rate-limit.middleware.ts); OTP routes are limited per purpose + account, with a cap per address. Login
| and invite-accept additionally throttle per (email + IP) inside the use cases.
| Order on every route: limiter, authenticate, permission, validate, controller.
|--------------------------------------------------------------------------
*/

const router = Router();
const ctrl   = () => container.resolve<AuthController>("authController");

// ── Public: account lifecycle ─────────────────────────────────────────────
router.post("/register",        registerLimiter, validate(RegisterDto),       (q, s, n) => ctrl().register(q, s, n));
router.post("/verify-email",    otpAccountLimiter, otpIpLimiter,  validate(VerifyEmailDto),    (q, s, n) => ctrl().verifyEmail(q, s, n));
router.post("/resend-otp",      otpAccountLimiter, otpIpLimiter,  validate(ResendOtpDto),      (q, s, n) => ctrl().resendOtp(q, s, n));
router.post("/forgot-password", otpAccountLimiter, otpIpLimiter,  validate(ForgotPasswordDto),(q, s, n) => ctrl().forgotPassword(q, s, n));
router.post("/reset-password",  otpAccountLimiter, otpIpLimiter,  validate(ResetPasswordDto),  (q, s, n) => ctrl().resetPassword(q, s, n));

// ── Public: sessions ──────────────────────────────────────────────────────
router.post("/login",   loginLimiter, loginIpLimiter, validate(LoginDto), (q, s, n) => ctrl().login(q, s, n));
/*
| PLATFORM-ADMIN MFA. The first three continue a password sign-in (admin address only); the other two need a signed-in admin.
*/
const mfa = () => container.resolve<MfaController>("mfaController");
router.post("/mfa/enrol/start",   mfaLimiter, validate(MfaEnrolStartDto),   (q, s, n) => mfa().startEnrolment(q, s, n));
router.post("/mfa/enrol/confirm", mfaLimiter, validate(MfaEnrolConfirmDto), (q, s, n) => mfa().confirmEnrolment(q, s, n));
router.post("/mfa/verify",        mfaLimiter, validate(MfaVerifyDto),       (q, s, n) => mfa().verify(q, s, n));
router.post("/mfa/recovery-codes", mfaLimiter, authenticate, validate(MfaCodeDto), (q, s, n) => mfa().regenerateRecoveryCodes(q, s, n));
router.post("/mfa/admins/:userId/grant", mfaLimiter, authenticate, requirePermission("platform.users.manage"), validate(MfaCodeDto), (q, s, n) => mfa().issueAdminGrant(q, s, n));
router.post("/refresh", refreshLimiter,                  (q, s, n) => ctrl().refreshToken(q, s, n));
// Needs no access token: the refresh token identifies the session (works after the access token expired)
router.post("/logout",                                   (q, s, n) => ctrl().logout(q, s, n));

router.post("/exchange-impersonation-token",
    exchangeLimiter, requireTenant, validate(ImpersonationExchangeDto),
    (q, s, n) => ctrl().exchangeImpersonationToken(q, s, n),
);

// ── Authenticated ─────────────────────────────────────────────────────────
router.post("/logout-all", authenticate, (q, s, n) => ctrl().logoutAll(q, s, n));
router.post("/switch-persona",
    authenticate, requireTenant, validate(SwitchPersonaDto),
    (q, s, n) => ctrl().switchPersona(q, s, n),
);

// ── Invites: the invitee (public, on the school's own host) ───────────────
router.post("/invite/validate", inviteLimiter, inviteIpLimiter, requireTenant, validate(ValidateInviteDto), (q, s, n) => ctrl().validateInvite(q, s, n));
router.post("/invite/accept",   inviteLimiter, inviteIpLimiter, requireTenant, validate(AcceptInviteDto),   (q, s, n) => ctrl().acceptInvite(q, s, n));

// ── Invites: school staff (permission users.invite) ───────────────────────
router.post("/invite/send",
    authenticate, requireTenant, requirePermission("users.invite"), validate(SendInviteDto),
    (q, s, n) => ctrl().sendInvite(q, s, n),
);
router.get("/invites",
    authenticate, requireTenant, requirePermission("users.invite"),
    (q, s, n) => ctrl().listInvites(q, s, n),
);
router.post("/invites/:id/revoke",
    authenticate, requireTenant, requirePermission("users.invite"),
    (q, s, n) => ctrl().revokeInvite(q, s, n),
);
router.post("/invites/:id/resend",
    authenticate, requireTenant, requirePermission("users.invite"),
    (q, s, n) => ctrl().resendInvite(q, s, n),
);

export default router;

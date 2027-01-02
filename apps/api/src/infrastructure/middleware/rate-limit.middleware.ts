import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { Redis } from "ioredis";
import { createHash } from "node:crypto";
import type { Request } from "express";
import { RedisRateLimitStore } from "./redis-rate-limit.store";
import { verifiedUserId } from "./auth.middleware";

/* RATE_LIMIT_STORE=redis shares counters between API replicas (REM-115). Default: per-process memory (fine for a single instance).
   Its own Redis client with a short request timeout, so an outage fails OPEN (passOnStoreError) instead of hanging requests. */
let shared: Redis | undefined;
function storeFor(name: string): { store: any; passOnStoreError: boolean } | {} {
    if (process.env.RATE_LIMIT_STORE !== "redis") return {};
    shared ??= new Redis({ host: process.env.REDIS_HOST ?? "localhost", port: parseInt(process.env.REDIS_PORT ?? "6379"), maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
    shared.on("error", () => { /* logged by the limiter via passOnStoreError; avoid unhandled 'error' events */ });
    return { store: new RedisRateLimitStore(shared as any, `rl:${name}:`), passOnStoreError: true };
}

/*
|--------------------------------------------------------------------------
| RATE LIMITERS
| Different limits for different route sensitivity levels
|--------------------------------------------------------------------------
*/

/*
| R4.1.3 B2. Many people (a whole school) can share one address, and one failing flow must not block another.
| The numbers are owner-approved initial defaults, to be monitored and tuned; those read from the environment can be changed without a release.
*/
const FIFTEEN_MINUTES = 15 * 60 * 1000;
export const limitFromEnv = (name: string, fallback: number): number => {
    const n = Number(process.env[name]);
    return Number.isInteger(n) && n > 0 ? n : fallback;
};
export const RATE_LIMITS = {
    globalPerUser:   limitFromEnv("RATE_LIMIT_GLOBAL_USER_MAX", 1000), // signed-in requests, per user
    globalPerIp:     limitFromEnv("RATE_LIMIT_GLOBAL_IP_MAX", 600),    // requests without a valid token, per address
    credential:      10,  // failures per address + email, or address + invitation
    credentialPerIp: limitFromEnv("RATE_LIMIT_CREDENTIAL_IP_MAX", 100), // failures per address across all emails/invitations
    refreshPerIp:    100,
    sensitive:       10,  // register, impersonation exchange, billing actions: failures per address
    otpPerAccount:   limitFromEnv("RATE_LIMIT_OTP_ACCOUNT_MAX", 5),  // all requests per purpose + address + email
    otpPerIp:        limitFromEnv("RATE_LIMIT_OTP_IP_MAX", 60),      // all OTP requests per address
};

const ipOf = (req: { ip?: string }) => ipKeyGenerator(req.ip ?? "0.0.0.0");
/** Emails and invitation tokens never appear in limiter keys (the keys may live in Redis). */
const digest = (value: unknown) =>
    typeof value === "string" && value ? createHash("sha256").update(value.trim().toLowerCase()).digest("hex").slice(0, 32) : "none";

// ── Global ────────────────────────────────────────────────────────────────
// Keyed by the user of a VALID access token; anything else (absent, forged, expired) counts against the address.
export const globalKey = (req: Request): string => {
    const userId = verifiedUserId(req);
    return userId ? `user:${userId}` : `ip:${ipOf(req)}`;
};

export const globalLimiter = rateLimit({
    ...storeFor("globalLimiter"),
    windowMs:        FIFTEEN_MINUTES,
    max:             (req) => (verifiedUserId(req as Request) ? RATE_LIMITS.globalPerUser : RATE_LIMITS.globalPerIp),
    keyGenerator:    globalKey as any,
    message: { success: false, code: "RATE_LIMITED", message: "Too many requests, please try again later" },
    standardHeaders: true,
    legacyHeaders:   false,
});

// ── Failed-attempt limiters: one counter per route group ──────────────────
const failures = (name: string, max: number, key: (req: Request) => string, message = "Too many authentication attempts. Please try again in 15 minutes.") =>
    rateLimit({
        ...storeFor(name),
        windowMs:               FIFTEEN_MINUTES,
        max,
        keyGenerator:           key as any,
        message:                { success: false, code: "RATE_LIMITED", message },
        standardHeaders:        true,
        legacyHeaders:          false,
        skipSuccessfulRequests: true,
    });

export const loginIpLimiter  = failures("loginIp",  RATE_LIMITS.credentialPerIp, req => ipOf(req));
export const loginLimiter    = failures("login",    RATE_LIMITS.credential,      req => `${ipOf(req)}:${digest(req.body?.email)}`);
export const inviteIpLimiter = failures("inviteIp", RATE_LIMITS.credentialPerIp, req => ipOf(req));
export const inviteLimiter   = failures("invite",   RATE_LIMITS.credential,      req => `${ipOf(req)}:${digest(req.body?.token)}`);
export const refreshLimiter  = failures("refresh",  RATE_LIMITS.refreshPerIp,    req => ipOf(req));
export const registerLimiter = failures("register", RATE_LIMITS.sensitive,       req => ipOf(req));
export const exchangeLimiter = failures("exchange", RATE_LIMITS.sensitive,       req => ipOf(req));
export const mfaLimiter      = failures("mfa",      RATE_LIMITS.sensitive,       req => ipOf(req)); // its own counter: never shared with password login
export const billingLimiter  = failures("billing",  RATE_LIMITS.sensitive,       req => ipOf(req), "Too many failed attempts. Please try again in 15 minutes.");

// ── OTP ───────────────────────────────────────────────────────────────────
// Every request counts, successful ones too: asking for a code answers 200 and sends mail. One counter per purpose + address + account,
// so people sharing an address cannot use up each other's allowance, and a cap per address so that changing the email does not evade it.
/** "Forgot password" and "resend a reset code" send the same thing, so they share one purpose. */
export const otpPurpose = (req: Request): string => {
    if (req.path === "/verify-email")   return "check-verification";
    if (req.path === "/reset-password") return "check-reset";
    if (req.path === "/forgot-password" || req.body?.type === "password_reset") return "send-reset";
    return "send-verification";
};

const otp = (name: string, max: number, key: (req: Request) => string) => rateLimit({
    ...storeFor(name),
    windowMs:        FIFTEEN_MINUTES,
    max,
    keyGenerator:    key as any,
    message:         { success: false, code: "RATE_LIMITED", message: "Too many OTP requests. Please wait 15 minutes before trying again." },
    standardHeaders: true,
    legacyHeaders:   false,
});

export const otpAccountLimiter = otp("otpAccount", RATE_LIMITS.otpPerAccount, req => `${otpPurpose(req)}:${ipOf(req)}:${digest(req.body?.email)}`);
export const otpIpLimiter      = otp("otpIp",      RATE_LIMITS.otpPerIp,      req => ipOf(req));

// ── Webhook — no limit ────────────────────────────────────────────────────
// Paystack/Flutterwave webhooks should never be rate limited
export const webhookLimiter = rateLimit({
    ...storeFor("webhookLimiter"),
    windowMs: 1 * 60 * 1000,
    max:      1000,
});

// ── File upload — 20 req per hour ────────────────────────────────────────
export const uploadLimiter = rateLimit({
    ...storeFor("uploadLimiter"),
    windowMs: 60 * 60 * 1000,
    max:      20,
    message: {
        success: false,
        code: "RATE_LIMITED",
        message: "Too many file uploads. Please try again later.",
    },
    standardHeaders: true,
    legacyHeaders:   false,
});

// ── Bank lookups (school payment setup) — keyed by the signed-in user, not the IP ─────────────
// Place AFTER authenticate. Each lookup is a paid-for call to the payment provider; the numbers are
// 20 account verifications and 60 bank-list reads per user per minute.
export const perUserKey = (req: { auth?: { userId?: string }; ip?: string }): string =>
    req.auth?.userId ? `user:${req.auth.userId}` : ipKeyGenerator(req.ip ?? "0.0.0.0");

export const bankVerifyLimiter = rateLimit({
    ...storeFor("bankVerifyLimiter"),
    windowMs: 60 * 1000,
    max:      20,
    keyGenerator: perUserKey as any,
    message: { success: false, code: "RATE_LIMITED", message: "Too many bank verification attempts. Please wait a minute and try again." },
    standardHeaders: true,
    legacyHeaders:   false,
});

export const bankListLimiter = rateLimit({
    ...storeFor("bankListLimiter"),
    windowMs: 60 * 1000,
    max:      60,
    keyGenerator: perUserKey as any,
    message: { success: false, code: "RATE_LIMITED", message: "Too many requests. Please wait a minute and try again." },
    standardHeaders: true,
    legacyHeaders:   false,
});

// ── Analytics CSV exports — keyed by the signed-in user, 10 per minute. Each export runs the full report queries.
// Place AFTER authenticate and the analytics guard. Same store switch (RATE_LIMIT_STORE=redis) and the same RATE_LIMITED body as the others.
export const analyticsExportLimiter = rateLimit({
    ...storeFor("analyticsExportLimiter"),
    windowMs: 60 * 1000,
    max:      10,
    keyGenerator: perUserKey as any,
    message: { success: false, code: "RATE_LIMITED", message: "Too many exports. Please wait a minute and try again." },
    standardHeaders: true,
    legacyHeaders:   false,
});

import { env } from "../../config/env";
import { Sentry } from "../monitoring/sentry";
import { Request, Response, NextFunction } from "express";
import { AppError, ValidationError } from "../../shared/errors/domain.errors";

/*
|--------------------------------------------------------------------------
| GLOBAL ERROR HANDLER
| Every error response has the same shape:
|   { success: false, message, code?, details?, errors? }
| Only genuine server faults go to Sentry; client mistakes (validation,
| bad tokens, duplicate keys, 4xx AppErrors) do not.
|--------------------------------------------------------------------------
*/

const PRISMA_CLIENT_ERRORS: Record<string, { status: number; code: string; message: string }> = {
    P2002: { status: 409, code: "CONFLICT",          message: "A record with this value already exists" },
    P2025: { status: 404, code: "NOT_FOUND",         message: "Record not found" },
    P2003: { status: 400, code: "INVALID_REFERENCE", message: "Related record not found" },
};

// Database pool pressure (see docs/backend/DATABASE_CONNECTIONS.md). Raised by the pool manager and kept as `code` by Prisma.
// These are server-side overload or restart conditions, so they stay visible to Sentry (not in the client-error list) and are retryable.
const POOL_ERRORS: Record<string, { code: string; message: string }> = {
    TENANT_POOL_CAPACITY:      { code: "SERVICE_BUSY",        message: "The service is busy right now. Please try again in a moment." },
    TENANT_POOL_SHUTTING_DOWN: { code: "SERVICE_UNAVAILABLE", message: "The service is restarting. Please try again in a moment." },
};

// body-parser failures (R3.2): a body that is not valid JSON or is too large is the CALLER's mistake. It used to fall through to the default 500 (and Sentry).
const BODY_ERRORS = new Set(["entity.parse.failed", "entity.too.large"]);

const isClientError = (err: any): boolean =>
    err?.name === "ZodError" ||
    err?.name === "JsonWebTokenError" ||
    err?.name === "TokenExpiredError" ||
    err?.message === "Not allowed by CORS" ||
    BODY_ERRORS.has(err?.type) ||
    Boolean(PRISMA_CLIENT_ERRORS[err?.code]) ||
    (err instanceof AppError && err.statusCode < 500);

export const errorHandler = (
    err:  any,
    req:  Request,
    res:  Response,
    _next: NextFunction,
): Response => {
    const unexpected = !isClientError(err);

    if (unexpected) {
        console.error("❌ Error:", err);
        Sentry.captureException(err, { extra: { path: req.originalUrl, method: req.method } });
    } else {
        console.warn(`⚠️  ${req.method} ${req.originalUrl} -> ${err?.code ?? err?.name}: ${err?.message}`);
    }

    // ── Zod (v3 exposes .errors, v4 exposes .issues) ─────────────────────
    if (err?.name === "ZodError") {
        const issues: any[] = err.issues ?? err.errors ?? [];
        const fields = issues.reduce((acc: Record<string, string>, e: any) => {
            acc[(e.path ?? []).join(".")] = e.message;
            return acc;
        }, {});

        return res.status(400).json({ success: false, message: "Validation failed", code: "VALIDATION_ERROR", errors: fields });
    }

    // ── Our own errors ───────────────────────────────────────────────────
    if (err instanceof AppError) {
        const serverFault = err.statusCode >= 500;
        const hideMessage = serverFault && !err.isOperational;       // never leak internals from non-operational 5xx errors
        const code        = err.code ?? (serverFault ? "INTERNAL_ERROR" : undefined);

        // An error may say how long a client should wait (e.g. TenantAggregationUnavailableError). Only a positive number is sent.
        const retryAfter = (err as { retryAfterSeconds?: unknown }).retryAfterSeconds;
        if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) res.setHeader("Retry-After", String(Math.ceil(retryAfter)));

        return res.status(err.statusCode).json({
            success: false,
            message: hideMessage ? "Internal server error" : err.message,
            ...(code        && { code }),
            ...(err.details && { details: err.details }),
            ...(err instanceof ValidationError && err.fields && { errors: err.fields }),
        });
    }

    // ── Request body that cannot be read ─────────────────────────────────
    if (err?.type === "entity.parse.failed") return res.status(400).json({ success: false, message: "The request body is not valid JSON", code: "INVALID_JSON" });
    if (err?.type === "entity.too.large")    return res.status(413).json({ success: false, message: "The request body is too large", code: "PAYLOAD_TOO_LARGE" });

    // ── Database pool pressure ───────────────────────────────────────────
    const poolError = POOL_ERRORS[err?.code];
    if (poolError) {
        res.setHeader("Retry-After", "2");
        return res.status(503).json({ success: false, message: poolError.message, code: poolError.code });
    }

    // ── Prisma ───────────────────────────────────────────────────────────
    const prismaError = PRISMA_CLIENT_ERRORS[err?.code];
    if (prismaError) {
        return res.status(prismaError.status).json({ success: false, message: prismaError.message, code: prismaError.code });
    }

    // ── CORS ─────────────────────────────────────────────────────────────
    if (err?.message === "Not allowed by CORS") {
        return res.status(403).json({ success: false, message: "CORS policy violation", code: "CORS_FORBIDDEN" });
    }

    // ── JWT (safety net; authenticate() normally converts these first) ───
    if (err?.name === "JsonWebTokenError") {
        return res.status(401).json({ success: false, message: "Invalid token", code: "TOKEN_INVALID" });
    }
    if (err?.name === "TokenExpiredError") {
        return res.status(401).json({ success: false, message: "Token expired", code: "TOKEN_EXPIRED" });
    }

    // ── Default 500 ──────────────────────────────────────────────────────
    return res.status(500).json({
        success: false,
        message: "Internal server error",
        code:    "INTERNAL_ERROR",
        ...(env.NODE_ENV === "development" && { stack: err?.stack }),
    });
};
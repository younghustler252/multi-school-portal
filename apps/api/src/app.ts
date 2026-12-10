import express, { Request, Response, NextFunction } from "express";
import cors                                          from "cors";
import helmet                                        from "helmet";
import morgan                                        from "morgan";
import cookieParser                                  from "cookie-parser";
import { env }                                       from "./config/env";
import { prisma, getDatabasePoolMetrics } from "./infrastructure/database/prisma/prisma.client";
import { redisConnection }                               from "./infrastructure/jobs/connection";
import { requestContext }                              from "./infrastructure/middleware/request-context.middleware";
import { errorHandler }                              from "./infrastructure/middleware/error-handler.middleware";
import { globalLimiter } from "./infrastructure/middleware/rate-limit.middleware";
import { resolveTenant, validateTenantOwnership }    from "./infrastructure/middleware/tenant-resolver.middleware";
import { requirePermission } from "./infrastructure/middleware/rbac.middleware";
import { optionalAuthenticate, authenticate }                      from "./infrastructure/middleware/auth.middleware";
import { createBullBoardRouter } from "./infrastructure/jobs/bull-board";
import { webhookEntryRouter } from "./modules/webhooks/routes/webhook.routes";
import routes                                        from "./routes";
import { join } from "node:path";
import { isAllowedOrigin } from "./infrastructure/middleware/cors-origin";
import { describeTrustProxy } from "./shared/utils/trust-proxy";
const app = express();

// ── Client IP behind our reverse proxy ────────────────────────────────────
// Off unless TRUST_PROXY names our proxy (address, CIDR, hop count). Never "trust everyone": see shared/utils/trust-proxy.ts.
// Must be set before any middleware that reads req.ip (rate limits, login lockout, audit).
app.set("trust proxy", env.trustProxy);
if (env.NODE_ENV !== "test") console.log(`🌐 trust proxy: ${describeTrustProxy(env.trustProxy)}`);

// ── Request context: FIRST ────────────────────────────────────────────────
// Gives every request (webhooks and public routes included) an id, returned as the x-request-id header, and the store the audit log reads
// (request id, IP, user agent; authenticate() adds the person). Nothing before this line may log or audit.
app.use(requestContext);

// ── Security ──────────────────────────────────────────────────────────────
app.use(
	helmet({
		crossOriginResourcePolicy: {
			policy: "cross-origin",
		},
	}),
);
app.use(cors({
    origin: (origin, callback) => {
        if (isAllowedOrigin(origin, env.BASE_DOMAIN, env.NODE_ENV)) callback(null, true);
        else callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    exposedHeaders: ["x-request-id"],       // so the web app can show the id to quote to support
}));

// Provider webhooks come BEFORE the global rate limit and the JSON parser (own higher limit, raw body for the signature).
app.use("/api/v1/webhooks", webhookEntryRouter);

app.use(globalLimiter);
// ── Static assets (no auth/tenant context needed at all) ───────────────────
app.use("/api/v1/report-cards/template-previews", express.static(
    join(__dirname, "..", "public", "template-previews"),
));


// ── Body Parsing ──────────────────────────────────────────────────────────
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(cookieParser());

// ── Logging ───────────────────────────────────────────────────────────────
if (env.NODE_ENV !== "test") {
    app.use(morgan(env.NODE_ENV === "production" ? "combined" : "dev"));
}

// ── Optional Auth ─────────────────────────────────────────────────────────
app.use(optionalAuthenticate);

// ── Tenant Resolution ─────────────────────────────────────────────────────
app.use(resolveTenant);

// ── Tenant Ownership Validation ───────────────────────────────────────────
app.use(validateTenantOwnership);

app.get("/api/v1/health", async (req: Request, res: Response) => {
    const checks: Record<string, boolean> = {};

    try {
        await prisma.$queryRaw`SELECT 1`;
        checks.database = true;
    } catch { checks.database = false; }

    try {
        await redisConnection.ping();
        checks.redis = true;
    } catch { checks.redis = false; }

    const healthy = Object.values(checks).every(Boolean);
    const pools   = getDatabasePoolMetrics();      // aggregate numbers only: no school names

    res.status(healthy ? 200 : 503).json({
        success:     healthy,
        checks,
        databasePools: {
            tenantPools: pools.tenant.pools, maxTenantPools: pools.tenant.maxPools, capacityWaiters: pools.tenant.capacityWaiters,
            tenantConnections: { total: pools.tenant.connections.total, active: pools.tenant.connections.active, waiting: pools.tenant.connections.waiting },
            publicConnections: { total: pools.public.connections.total, active: pools.public.connections.active, waiting: pools.public.connections.waiting },
        },
        environment: env.NODE_ENV,
        timestamp:   new Date().toISOString(),
    });
});

// ── API Routes ────────────────────────────────────────────────────────────
app.use("/api/v1", routes);
app.use(
    "/admin/queues",
    authenticate,
    requirePermission("platform.queues.view"),
    createBullBoardRouter(),
);

// ── 404 Handler ───────────────────────────────────────────────────────────
app.use((req: Request, res: Response) => {
    res.status(404).json({
        success: false,
        message: `Route ${req.method} ${req.originalUrl} not found`,
        code:    "ROUTE_NOT_FOUND",
    });
});

// ── Global Error Handler ──────────────────────────────────────────────────
app.use(errorHandler);

export default app;
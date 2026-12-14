import dotenv from "dotenv";
import path   from "path";
import { z }  from "zod";
import { parseTrustProxy } from "../shared/utils/trust-proxy";

/*
|--------------------------------------------------------------------------
| LOAD ENV FILE
|--------------------------------------------------------------------------
*/
const NODE_ENV = process.env.NODE_ENV || "development";
const envFile  = NODE_ENV === "production" ? ".env.production" : ".env.development";

dotenv.config({
    path: path.resolve(process.cwd(), envFile),
});

/*
|--------------------------------------------------------------------------
| ENV SCHEMA VALIDATION
| App won't start if any required variable is missing
|--------------------------------------------------------------------------
*/
const envSchema = z.object({

    // ── App ──────────────────────────────────────────────────────────────
    NODE_ENV:         z.enum(["development", "production", "test"]).default("development"),
    PORT:             z.string().default("5000"),
    BASE_DOMAIN:     z.string().min(3),          
    COOKIE_DOMAIN:   z.string().optional(),     
    PUBLIC_URL_PORT: z.string().optional(),  
    ADMIN_SUBDOMAIN:  z.string().default("admin"),
    TRUST_PROXY:     z.string().optional(),   // which proxy hops to trust for the client IP; see shared/utils/trust-proxy.ts
    RESERVED_SUBDOMAINS_EXTRA: z.string().optional(),   // extra labels no school may take, comma separated

    // ── Database ─────────────────────────────────────────────────────────
    DATABASE_URL:     z.string().url(),

    // ── JWT ──────────────────────────────────────────────────────────────
    JWT_ACCESS_SECRET:      z.string().min(32),
    JWT_REFRESH_SECRET:     z.string().min(32),
    JWT_ACCESS_EXPIRES_IN:  z.string().default("15m"),
    JWT_REFRESH_EXPIRES_IN: z.string().default("7d"),

    //encryption key
    ENCRYPTION_KEY: z.string().min(32).max(64),

    // ── Supabase ─────────────────────────────────────────────────────────
    SUPABASE_URL:         z.string().url(),
    SUPABASE_SERVICE_KEY: z.string(),
    SUPABASE_BUCKET:      z.string(),
    SUPABASE_PUBLIC_BUCKET: z.string(),

    // ── Email ────────────────────────────────────────────────────────────
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.string().default("587").optional(),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().default("noreply@hotspotportal.local").optional(),

    // ── SMS ──────────────────────────────────────────────────────────────
    TERMII_API_KEY:   z.string(),
    TERMII_SENDER_ID: z.string(),

    // ── Paystack ─────────────────────────────────────────────────────────
    PAYSTACK_SECRET_KEY: z.string(),
    PAYSTACK_PUBLIC_KEY: z.string(),
    // Salary transfers spend the balance behind the secret key above. Leave "false" until it is decided whose balance funds them.
    PAYSTACK_TRANSFERS_ENABLED: z.enum(["true", "false"]).default("false"),

    // ── Redis ────────────────────────────────────────────────────────────
    REDIS_HOST: z.string().default("localhost"),
    REDIS_PORT: z.string().default("6379"),

    // ── Database connection pools (see docs/backend/DATABASE_CONNECTIONS.md) ─────────────────────────────────
    // Defaults keep today's pool sizes (public 20, tenant 5) and add bounds. Check changes with connection-budget.ts.
    DB_PUBLIC_POOL_MAX:               z.coerce.number().int().min(1).default(20),
    DB_TENANT_POOL_CONNECTIONS:       z.coerce.number().int().min(1).default(5),    // per tenant pool: lower it, do not raise it
    DB_TENANT_POOL_MAX_TENANTS:       z.coerce.number().int().min(1).default(10),   // tenant pools one process may hold at once
    DB_TENANT_CLIENT_CACHE_MAX:       z.coerce.number().int().min(1).default(100),
    DB_TENANT_POOL_IDLE_TTL_MS:       z.coerce.number().int().min(1).default(60_000),
    DB_TENANT_POOL_SWEEP_MS:          z.coerce.number().int().min(1).default(15_000),
    DB_TENANT_POOL_CAPACITY_WAIT_MS:  z.coerce.number().int().min(1).default(5_000),
    DB_POOL_CONNECTION_TIMEOUT_MS:    z.coerce.number().int().min(1).default(10_000),
    DB_POOL_CLOSE_GUARD_MS:           z.coerce.number().int().min(1).default(10_000), // how long callers wait for a closing pool; the slot stays counted until it really closes
    DB_APPLICATION_NAME:              z.string().min(1).default("schoolos-api"),
    // Budget guards (R0.5). The budget is what ONE process of this kind may hold at most; startup fails if the pools below would exceed it.
    DB_PROCESS_CONNECTION_BUDGET:     z.coerce.number().int().min(1).optional(),
    DB_EXTRA_CONNECTIONS:             z.coerce.number().int().min(0).default(0),    // connections this process opens outside the managed pools (see unmanaged pools below)
    DB_PROVISION_POOL_MAX:            z.coerce.number().int().min(1).default(2),    // pool of ONE schema-provisioning job (the worker runs 2 jobs at once)
    DB_SCRIPT_POOL_MAX:               z.coerce.number().int().min(1).default(3),    // pool of a maintenance script (scripts/*.ts)

    // ── Worker lifecycle (R0.7; see docs/architecture/background-processing.md) ──────────────────────────────
    // Whole shutdown budget, from the signal to exit. Keep it BELOW the platform's kill timeout (Kubernetes terminationGracePeriodSeconds, default 30 s).
    WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(2_000).max(120_000).default(25_000),
    // Part of that budget in which running jobs may finish. The rest is kept for closing workers, queues, Redis, the databases and Sentry.
    WORKER_DRAIN_TIMEOUT_MS:    z.coerce.number().int().min(0).max(117_000).default(15_000),
    // Start-up (workers ready + schedulers registered) must finish within this, or the process fails and cleans up.
    WORKER_STARTUP_TIMEOUT_MS:  z.coerce.number().int().min(1_000).max(300_000).default(30_000),

    // ── All-school sweeps (R0.6; see docs/backend/ALL_SCHOOL_JOBS_R0_6.md) ───────────────────────────────────
    // How many schools the sweeps (automation, audit-outbox, ledger-integrity) work on at once, in total. Must be at most half of DB_TENANT_POOL_MAX_TENANTS (checked at worker start-up).
    WORKER_SWEEP_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
    // Schools read per page (keyset pages; at most this many schools are held in memory).
    WORKER_SWEEP_PAGE_SIZE:          z.coerce.number().int().min(1).max(500).default(50),

    //brevo 
    BREVO_API_KEY:      z.string().min(1).optional(),
    BREVO_SENDER_EMAIL: z.string().email().optional(),
    BREVO_SENDER_NAME:  z.string().min(1).default("Hotspot Support").optional(),

    //sentry
    SENTRY_DSN: z.string().optional(),

    // ── QoreID (government ID verification; the manual review provider is used until these are set and the provider is switched in shared.container) ──
    QOREID_BASE_URL:  z.string().url().default("https://api.qoreid.com"),
    QOREID_CLIENT_ID: z.string().optional(),
    QOREID_SECRET:    z.string().optional(),
});

/*
|--------------------------------------------------------------------------
| PARSE + VALIDATE
|--------------------------------------------------------------------------
*/
const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
    console.error("❌ Invalid environment variables:");
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
}

// Production must run with a hard per-process connection ceiling (docs/backend/DATABASE_CONNECTIONS.md, section 4). Fail closed.
if (parsed.data.NODE_ENV === "production" && parsed.data.DB_PROCESS_CONNECTION_BUDGET === undefined) {
    console.error("❌ DB_PROCESS_CONNECTION_BUDGET is required in production (the most database connections one process of this kind may hold). See docs/backend/DATABASE_CONNECTIONS.md.");
    process.exit(1);
}

/*
|--------------------------------------------------------------------------
| EXPORT
|--------------------------------------------------------------------------
*/
export const env = {
    // ── App ──────────────────────────────────────────────────────────────
    NODE_ENV:        parsed.data.NODE_ENV,
    PORT:            parsed.data.PORT,
    BASE_DOMAIN: parsed.data.BASE_DOMAIN,
    COOKIE_DOMAIN:   parsed.data.COOKIE_DOMAIN,
    PUBLIC_URL_PORT: parsed.data.PUBLIC_URL_PORT,
    ADMIN_SUBDOMAIN: parsed.data.ADMIN_SUBDOMAIN,
    RESERVED_SUBDOMAINS_EXTRA: parsed.data.RESERVED_SUBDOMAINS_EXTRA,
    // Already validated: a bad value stops startup with a clear message
    trustProxy: parseTrustProxy(parsed.data.TRUST_PROXY, parsed.data.NODE_ENV),

    // ── Database ─────────────────────────────────────────────────────────
    DATABASE_URL:    parsed.data.DATABASE_URL,
    databasePool: {
        applicationName:     parsed.data.DB_APPLICATION_NAME,
        publicPoolMax:       parsed.data.DB_PUBLIC_POOL_MAX,
        tenantPoolMax:       parsed.data.DB_TENANT_POOL_CONNECTIONS,
        maxTenantPools:      parsed.data.DB_TENANT_POOL_MAX_TENANTS,
        maxCachedClients:    parsed.data.DB_TENANT_CLIENT_CACHE_MAX,
        idleTtlMs:           parsed.data.DB_TENANT_POOL_IDLE_TTL_MS,
        sweepIntervalMs:     parsed.data.DB_TENANT_POOL_SWEEP_MS,
        capacityWaitMs:      parsed.data.DB_TENANT_POOL_CAPACITY_WAIT_MS,
        connectionTimeoutMs: parsed.data.DB_POOL_CONNECTION_TIMEOUT_MS,
        closeGuardMs:        parsed.data.DB_POOL_CLOSE_GUARD_MS,
        extraConnections:    parsed.data.DB_EXTRA_CONNECTIONS,
        processConnectionBudget: parsed.data.DB_PROCESS_CONNECTION_BUDGET,
    },
    // Pools that are NOT part of the managed tenant pools. Each is bounded and counted in DB_EXTRA_CONNECTIONS (documented in docs/backend/DATABASE_CONNECTIONS.md).
    unmanagedPools: {
        provisionPoolMax: parsed.data.DB_PROVISION_POOL_MAX,
        scriptPoolMax:    parsed.data.DB_SCRIPT_POOL_MAX,
    },

    // ── JWT ──────────────────────────────────────────────────────────────
    jwt: {
        accessSecret:     parsed.data.JWT_ACCESS_SECRET,
        refreshSecret:    parsed.data.JWT_REFRESH_SECRET,
        accessExpiresIn:  parsed.data.JWT_ACCESS_EXPIRES_IN,
        refreshExpiresIn: parsed.data.JWT_REFRESH_EXPIRES_IN,
    },

    encryptionKey: parsed.data.ENCRYPTION_KEY,

    // ── Supabase ─────────────────────────────────────────────────────────
    supabase: {
        url:        parsed.data.SUPABASE_URL,
        serviceKey: parsed.data.SUPABASE_SERVICE_KEY,
        bucket:     parsed.data.SUPABASE_BUCKET,
        publicBucket: parsed.data.SUPABASE_PUBLIC_BUCKET,
    },

    // ── Email ────────────────────────────────────────────────────────────
    smtp: {
        host: parsed.data.SMTP_HOST || "",
        port: parseInt(parsed.data.SMTP_PORT || "587"),
        user: parsed.data.SMTP_USER || "",
        pass: parsed.data.SMTP_PASS || "",
        from: parsed.data.SMTP_FROM || "noreply@hotspotportal.local",
    },


    // ── SMS ──────────────────────────────────────────────────────────────
    termii: {
        apiKey:   parsed.data.TERMII_API_KEY,
        senderId: parsed.data.TERMII_SENDER_ID,
    },

    // ── Paystack ─────────────────────────────────────────────────────────
    paystack: {
        secretKey: parsed.data.PAYSTACK_SECRET_KEY,
        publicKey: parsed.data.PAYSTACK_PUBLIC_KEY,
        transfersEnabled: parsed.data.PAYSTACK_TRANSFERS_ENABLED === "true",
    },

    // ── Redis ────────────────────────────────────────────────────────────
    redis: {
        host: parsed.data.REDIS_HOST,
        port: parseInt(parsed.data.REDIS_PORT),
    },

     brevo: {
        apiKey:      parsed.data.BREVO_API_KEY || "",
        senderEmail: parsed.data.BREVO_SENDER_EMAIL || "",
        senderName:  parsed.data.BREVO_SENDER_NAME || "Hotspot Support",
    },

    sentryDsn: parsed.data.SENTRY_DSN,

    workerLifecycle: {
        shutdownTimeoutMs: parsed.data.WORKER_SHUTDOWN_TIMEOUT_MS,
        drainTimeoutMs:    parsed.data.WORKER_DRAIN_TIMEOUT_MS,
        startupTimeoutMs:  parsed.data.WORKER_STARTUP_TIMEOUT_MS,
    },

    sweep: {
        tenantConcurrency: parsed.data.WORKER_SWEEP_TENANT_CONCURRENCY,
        pageSize:          parsed.data.WORKER_SWEEP_PAGE_SIZE,
    },

    qoreId: {
        baseUrl:  parsed.data.QOREID_BASE_URL,
        clientId: parsed.data.QOREID_CLIENT_ID || "",
        secret:   parsed.data.QOREID_SECRET || "",
    },

} as const;
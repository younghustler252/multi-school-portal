/*
|--------------------------------------------------------------------------
| TENANT AGGREGATION EVIDENCE HARNESS (R5.2.2 / S2). A script, NOT an HTTP endpoint.
|
| Provisions N synthetic tenant schemas in a DISPOSABLE TEST database, runs the TenantAggregator against them R times,
| and prints raw measurements as JSON. It then drops every schema it created.
|
| SAFETY (fail closed; all checks run BEFORE any connection or schema operation: scripts/lib/disposable-database.ts)
|  - The target must be an approved disposable database: loopback host (localhost, 127.0.0.1, ::1) AND an approved name
|    (schoolos_test, core_test) on port 5432, as one explicit host/port/database tuple. There is no suffix: `schoolos_test_prod`
|    and `core_test_live` are refused, as are other ports and any name that merely contains "test" (`contest`, `production_test`).
|    No URL override (host=, hostaddr=, options=, ...) is accepted.
|  - You must confirm the database by name: --confirm-database <name> (must equal the URL's database).
|  - The application's own DATABASE_URL (what the tenant pools use) must be the SAME approved target; the harness never rewrites it.
|    Run it through the npm script, which loads tests/setup/env.ts so DATABASE_URL = TEST_DATABASE_URL.
|  - It only ever creates, analyses and drops schemas named harness_s2_<runId>_<n> that it created itself, and labels them
|    SYNTHETIC (COMMENT ON SCHEMA). A schema becomes "owned" (and so droppable) ONLY after its CREATE SCHEMA succeeded, so a name
|    collision with a pre-existing schema can never lead to that schema being dropped. The DROP re-checks the name pattern.
|  - The admin pool is always closed. A schema that could not be dropped makes the run FAIL (HarnessCleanupError); the harness
|    never returns a result while an owned schema is still there, and never hides the original error behind a cleanup failure.
|  - It writes nothing to the public schema and never calls production, staging or any other live database.
|
| USAGE (from apps/api; the D15 target population is NOT set by the owner yet, so N is whatever you pass):
|   TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/schoolos_test npm run harness:tenant-aggregation -w apps/api -- \
|       --confirm-database schoolos_test --schools 50 --students 2000 --concurrency 3 --runs 30 --school-timeout-ms 2000 --deadline-ms 5000 [--out result.json]
|
| D15 / Issue #178 EXTENSION (same harness, same guard, same cleanup): add `--load` to run concurrent school traffic and concurrent
| aggregation requests as paired CONTROL (school traffic only) and TREATMENT (school traffic + aggregation) phases on the same database
| and the same workload, a saturation phase, and the fault scenarios (stuck tenant, partial unreadability, all-unreadable 503, request
| deadline). Row-size profiles (`--profile light|medium|heavy`) are documented synthetic assumptions, not customer data.
|   npm run harness:tenant-aggregation -w apps/api -- --confirm-database schoolos_test --schools 120 --profile medium --load \
|       --concurrency 5 --aggregation-clients 2 --school-clients 20 --duration-s 60 --warmup-s 10 --pairs 2 --out raw.json --summary-out summary.md
| Pool limits are the application's own settings (DB_TENANT_POOL_* env names); the harness records them and never changes them.
|
| The sequential part still only MEASURES. The D15 evaluation in the output compares measurements with the owner's thresholds and says
| `all_thresholds_met` only when EVERY threshold was measured and met at the 120-school target; otherwise `threshold_failed` or `not_proven`.
|--------------------------------------------------------------------------
*/
import { Pool } from "pg";
import os from "os";
import { monitorEventLoopDelay, performance } from "perf_hooks";
import { randomBytes } from "crypto";
import { readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { assertDisposableTarget, assertSameDisposableTarget } from "./lib/disposable-database";
import {
    D15_THRESHOLDS, analysePoolPressure, checkAggregationSemantics, checkUnavailableError, errorRateDelta, evaluateD15, latencyStats, percentile, renderSummary, seededRandom,
    type PoolSample, type D15Measurements,
} from "./lib/harness-stats";
import type { DeploymentManifest } from "../src/infrastructure/database/prisma/pool/connection-budget";
import { candidateFromEnv, evaluateCandidateBudget, type BudgetVerdict } from "./lib/budget-preflight";
import { DEFAULT_POOL_SETTINGS } from "../src/infrastructure/database/prisma/pool/pool.settings";

/** Documented SYNTHETIC row-size profiles. They are planning assumptions chosen by this harness, not customer measurements. */
export interface RowProfileDef { students: number; studentPadBytes: number; auditOutboxRows: number; auditPayloadBytes: number; staff?: number; memberships?: number; payments?: number }
export const ROW_PROFILES: Record<"light" | "medium" | "heavy" | "wide", RowProfileDef> = {
    light:  { students: 300,  studentPadBytes: 100, auditOutboxRows: 200,  auditPayloadBytes: 200 },
    medium: { students: 1000, studentPadBytes: 300, auditOutboxRows: 1000, auditPayloadBytes: 500 },
    heavy:  { students: 3000, studentPadBytes: 500, auditOutboxRows: 5000, auditPayloadBytes: 1000 },
    /** The tables the S5 metrics T-1..T-4 would read (Student, Staff, Membership, Payment), all synthetic. Assumed per-school cardinalities: 1,000 students, 60 staff, one membership per student and staff member (every 10th suspended), 3 payments per student. */
    wide:   { students: 1000, studentPadBytes: 300, auditOutboxRows: 0,    auditPayloadBytes: 0, staff: 60, memberships: 1060, payments: 3000 },
};
export type RowProfile = keyof typeof ROW_PROFILES;

export interface LoadOptions {
    /** Closed-loop clients calling aggregate() in the treatment arm. */
    aggregationClients: number;
    /** Closed-loop clients issuing one small read-only request on one school each (the "school requests"). Same in control and treatment. */
    schoolClients: number;
    durationMs: number; warmupMs: number;
    aggregationThinkMs?: number; schoolThinkMs?: number; schoolRequestTimeoutMs?: number;
    /** How many schools the school traffic touches (the first N, excluding fault schools). Default 6: an assumption, recorded in the output. */
    activeSchools?: number;
    /** Control/treatment pairs; the order alternates so slow drift cannot favour one arm. Default 2. */
    pairs?: number;
    /** Saturation phase: both client counts are multiplied by this. 0 skips it. Default 4. */
    saturationFactor?: number; saturationDurationMs?: number;
    /** Run the fault scenarios (stuck tenant, partial unreadability, all-unreadable 503, request deadline). Default true. */
    faultScenarios?: boolean; faultSchools?: number;
    poolSampleEveryMs?: number;
    /** Treatment windows continue past `durationMs` until this many aggregation requests were counted (capped by `maxDurationMs`). Needed for p99 (100). */
    minAggregationRequests?: number; maxDurationMs?: number;
    /** Control windows use this length (default `durationMs`). */
    controlDurationMs?: number;
    /** What each school read touches. `students` (default, the S2 read) or `s5shape` (Student, Staff, Membership, Payment counts modelled on T-1..T-4; measurement only, not an S5 implementation). */
    readShape?: "students" | "s5shape";
}

export interface HarnessOptions {
    /** Judge the pool settings in the environment against the committed budget manifest before anything is created (default: on whenever --load is used). */
    budgetPreflight?: boolean;
    budgetManifestPath?: string;
    schools: number; studentsPerSchool: number; concurrency: number; runs: number;
    schoolTimeoutMs: number; deadlineMs: number; sampleEveryMs?: number; databaseUrl: string;
    /** Must equal the database name in `databaseUrl`. */
    confirmDatabase: string;
    /** Test seams only. `runId` must be 8 hex characters. The pool factory is called AFTER every safety check has passed. */
    runId?: string;
    createPool?: (url: string) => Pool;
    migrationsDir?: string;
    /** Synthetic row-size profile. When set it replaces `studentsPerSchool` and also fills the AuditOutbox table. */
    profile?: RowProfile;
    load?: LoadOptions;
}

/** Thrown when the run itself succeeded but an owned schema (or the pool) could not be cleaned up. Never silently a success. */
/** The candidate pool configuration does not fit the committed connection budget. Raised BEFORE any schema is created; the arm is not run. */
export class HarnessBudgetRejectedError extends Error {
    constructor(public readonly verdict: BudgetVerdict) { super(`Pool configuration rejected by the connection budget: ${verdict.errors.join("; ")}`); this.name = "HarnessBudgetRejectedError"; }
}

export class HarnessCleanupError extends Error {
    readonly code = "HARNESS_CLEANUP_FAILED";
    constructor(readonly failures: { target: string; message: string }[]) {
        super(`Harness cleanup failed for ${failures.length} item(s): ${failures.map(f => f.target).join(", ")}. Schemas listed may still exist and must be dropped by hand.`);
        this.name = "HarnessCleanupError";
    }
}
const MAX_SCHOOLS_WITHOUT_FLAG = 500;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const POOL_ENV_KEYS = ["DB_PUBLIC_POOL_MAX", "DB_TENANT_POOL_CONNECTIONS", "DB_TENANT_POOL_MAX_TENANTS", "DB_TENANT_CLIENT_CACHE_MAX", "DB_TENANT_POOL_IDLE_TTL_MS", "DB_TENANT_POOL_SWEEP_MS", "DB_TENANT_POOL_CAPACITY_WAIT_MS", "DB_POOL_CONNECTION_TIMEOUT_MS"] as const;

const HARNESS_SCHEMA = /^harness_s2_[0-9a-f]{8}_[0-9]{4}$/;

export async function runHarness(o: HarnessOptions) {
    // 1. Identity checks first: no connection, no import of the app's pools, nothing touched until all of these pass.
    const target = assertDisposableTarget(o.databaseUrl, { confirmDatabase: o.confirmDatabase, requireConfirm: true });
    assertSameDisposableTarget(o.databaseUrl, process.env.DATABASE_URL);
    if (o.schools > 9_999) throw new Error("--schools must be at most 9999 (schema names carry a 4-digit index)");
    for (const [k, v] of Object.entries({ schools: o.schools, studentsPerSchool: o.studentsPerSchool, concurrency: o.concurrency, runs: o.runs, schoolTimeoutMs: o.schoolTimeoutMs, deadlineMs: o.deadlineMs }))
        if (!Number.isInteger(v) || v < 1) throw new Error(`--${k} must be a whole number of at least 1`);

    if (o.load) for (const [k, v] of Object.entries({ aggregationClients: o.load.aggregationClients, schoolClients: o.load.schoolClients, durationMs: o.load.durationMs, warmupMs: o.load.warmupMs }))
        if (!Number.isInteger(v) || v < 1) throw new Error(`load.${k} must be a whole number of at least 1`);
    const prof = o.profile ? ROW_PROFILES[o.profile] : undefined;
    if (o.profile && !prof) throw new Error("unknown --profile");
    const studentsPerSchool = prof ? prof.students : o.studentsPerSchool;

    const runId = o.runId ?? randomBytes(4).toString("hex");
    if (!/^[0-9a-f]{8}$/.test(runId)) throw new Error("runId must be 8 lowercase hex characters");

    // From here on a pool exists: EVERYTHING below runs inside one scope whose cleanup always closes it.
    const admin = (o.createPool ?? ((url: string) => new Pool({ connectionString: url, max: 2 })))(o.databaseUrl);
    const owned: string[] = [];                                          // only schemas whose CREATE SCHEMA succeeded in THIS run
    let result: Awaited<ReturnType<typeof measure>> | undefined; let failed = false; let failure: unknown;
    try {
        result = await measure();
    } catch (e) { failed = true; failure = e; }

    const cleanupFailures: { target: string; message: string }[] = [];
    for (const s of owned) {
        if (!HARNESS_SCHEMA.test(s)) { cleanupFailures.push({ target: "(name outside the harness pattern)", message: "cleanup refused" }); continue; }
        try { await admin.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`); } catch (e) { cleanupFailures.push({ target: s, message: (e as Error).message }); }
    }
    let schemasRemaining: number | null = null;                          // proof, not assumption: ask the database what is left of THIS run
    if (owned.length) {
        try {
            schemasRemaining = Number((await admin.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname ~ $1`, [`^harness_s2_${runId}_[0-9]{4}$`])).rows[0].n);
            if (schemasRemaining > 0 && cleanupFailures.length === 0) cleanupFailures.push(   // a failed DROP is already reported by name; this catches a DROP that succeeded but left something
                { target: `(${schemasRemaining} schema(s) of this run still exist)`, message: "cleanup verification failed" });
        } catch (e) { cleanupFailures.push({ target: "(cleanup verification)", message: (e as Error).message }); }
    }
    try { await admin.end(); } catch (e) { cleanupFailures.push({ target: "(admin pool)", message: (e as Error).message }); }
    try { const { disconnectPrisma } = await import("../src/infrastructure/database/prisma/prisma.client"); await disconnectPrisma(); } catch { /* never imported or already closed: not a harness resource */ }

    for (const f of cleanupFailures) console.error(`cleanup failed for ${f.target}: ${f.message}`);
    if (failed) {                                                         // the original error always wins; cleanup problems ride along
        if (cleanupFailures.length && failure && typeof failure === "object") { try { (failure as { cleanupFailures?: unknown }).cleanupFailures = cleanupFailures; } catch { /* frozen error object: already logged above */ } }
        throw failure;
    }
    if (cleanupFailures.length) throw new HarnessCleanupError(cleanupFailures);
    const cleanup = { schoolsCreated: owned.length, schemasRemaining };
    const report = result!;
    return { ...report, cleanup, summaryMarkdown: renderSummary({ runId, label: report.label, environment: report.environment, inputs: report.inputs, data: report.data, evaluation: report.evaluation, limitations: report.limitations, cleanup }) };

    async function measure() {
        const confirmed = (await admin.query("SELECT current_database() AS db")).rows[0].db;     // a read-only identity check before any schema operation
        if (confirmed !== target.database) throw new Error("Refusing to continue: the connected database is not the confirmed one.");
        // Budget preflight: judged BEFORE any schema exists. A rejected configuration stops here and is reported, never worked around.
        let budget: BudgetVerdict | null = null;
        if (o.budgetPreflight ?? Boolean(o.load)) {
            const manifest = JSON.parse(readFileSync(o.budgetManifestPath ?? join(process.cwd(), "config", "db-connection-budget.json"), "utf8")) as DeploymentManifest;
            const liveMax = Number((await admin.query("SELECT current_setting('max_connections') AS m")).rows[0].m);
            budget = evaluateCandidateBudget(manifest, candidateFromEnv(process.env, { publicPoolMax: DEFAULT_POOL_SETTINGS.publicPoolMax, maxTenantPools: DEFAULT_POOL_SETTINGS.maxTenantPools, tenantPoolMax: DEFAULT_POOL_SETTINGS.tenantPoolMax }), { liveMaxConnections: liveMax, harnessAdminConnections: 2 });
            if (!budget.accepted) throw new HarnessBudgetRejectedError(budget);
        }
        const migrationsDir = o.migrationsDir ?? join(process.cwd(), "prisma", "tenant-migrations");
        const migrations = readdirSync(migrationsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort().map(n => readFileSync(join(migrationsDir, n, "migration.sql"), "utf8"));
        const { getDatabasePoolMetrics, withTenantTransaction } = await import("../src/infrastructure/database/prisma/prisma.client");
        const { TenantAggregator } = await import("../src/modules/analytics/tenant-aggregation/tenant-aggregator");
        const { PrismaTenantReadRunner } = await import("../src/modules/analytics/tenant-aggregation/prisma-tenant-read.runner");
        const { tenantPoolPressureProbe } = await import("../src/modules/analytics/tenant-aggregation/create-tenant-aggregator");
        const { ACTIVE_STUDENT_WHERE } = await import("../src/modules/students/domain/student-eligibility");

        const t0 = Date.now();
        for (let i = 0; i < o.schools; i++) {
            const schema = `harness_s2_${runId}_${String(i).padStart(4, "0")}`;
            if (!HARNESS_SCHEMA.test(schema)) throw new Error("internal: harness schema name outside its pattern");
            const c = await admin.connect();
            try {
                await c.query(`CREATE SCHEMA "${schema}"`);              // fails on a name collision: nothing is owned, so nothing will be dropped
                owned.push(schema);                                      // ownership starts HERE, never before
                await c.query(`COMMENT ON SCHEMA "${schema}" IS 'SYNTHETIC: tenant-aggregation harness run ${runId}; safe to drop'`);
                await c.query(`SET search_path TO "${schema}"`);
                for (const sql of migrations) await c.query(sql);
                await c.query(`INSERT INTO "Branch"(id, name, code, "isMain", "updatedAt") VALUES ('b-${schema}', 'Synthetic Main', 'SYN', true, now())`);
                await c.query(`INSERT INTO "Student"(id, "firstName", "lastName", "address", "branchId", "isActive", "graduatedAt", "graduatedTermId", "updatedAt")
                               SELECT gen_random_uuid()::text, 'Synthetic', 'S' || g, repeat('x', $2::int), 'b-${schema}', (g % 10 <> 0), CASE WHEN g % 20 = 0 THEN now() END, CASE WHEN g % 20 = 0 THEN 'synthetic-term' END, now()
                               FROM generate_series(1, $1) g`, [studentsPerSchool, prof?.studentPadBytes ?? 0]);
                await c.query(`ANALYZE "${schema}"."Student"`);
                if (prof?.staff) {
                    await c.query(`INSERT INTO "LedgerAccount"(id, code, name, type, "updatedAt") VALUES ('la-${schema}', 'SYN-1000', 'Synthetic cash', 'ASSET', now())`);
                    await c.query(`INSERT INTO "Staff"(id, "userId", "firstName", "lastName", "isActive", "updatedAt") SELECT 'st-' || g, 'u-staff-' || g, 'Synthetic', 'T' || g, (g % 10 <> 0), now() FROM generate_series(1, $1) g`, [prof.staff]);
                    await c.query(`INSERT INTO "Membership"(id, "userId", persona, "personaEntityId", status, "updatedAt")
                                   SELECT 'm-s-' || g, 'u-stu-' || g, 'STUDENT', 'pe-stu-' || g, CASE WHEN g % 10 = 0 THEN 'suspended'::"MembershipStatus" ELSE 'active'::"MembershipStatus" END, now() FROM generate_series(1, $1) g`, [prof.students]);
                    await c.query(`INSERT INTO "Membership"(id, "userId", persona, "personaEntityId", status, "updatedAt")
                                   SELECT 'm-t-' || g, 'u-staff-' || g, 'STAFF', 'pe-staff-' || g, CASE WHEN g % 10 = 0 THEN 'suspended'::"MembershipStatus" ELSE 'active'::"MembershipStatus" END, now() FROM generate_series(1, $1) g`, [prof.staff]);
                    await c.query(`INSERT INTO "Payment"(id, method, "amountKobo", "unallocatedKobo", "accountId", status, "paidAt", "updatedAt")
                                   SELECT 'p-' || g, 'cash', 500000, 0, 'la-${schema}', 'CONFIRMED', now(), now() FROM generate_series(1, $1) g`, [prof.payments]);
                    for (const t of ["Staff", "Membership", "Payment"]) await c.query(`ANALYZE "${schema}"."${t}"`);
                }
                if (prof && prof.auditOutboxRows > 0) {
                    await c.query(`INSERT INTO "AuditOutbox"(id, payload) SELECT gen_random_uuid()::text, jsonb_build_object('synthetic', true, 'n', g, 'pad', repeat('x', $2::int)) FROM generate_series(1, $1) g`, [prof.auditOutboxRows, prof.auditPayloadBytes]);
                    await c.query(`ANALYZE "${schema}"."AuditOutbox"`);
                }                    // this table only: a bare ANALYZE would scan every schema in the database
            } finally { try { await c.query("RESET search_path"); } catch { /* released below */ } c.release(); }
        }
        const provisionMs = Date.now() - t0;

        const sizes = (await admin.query(
            `SELECT pg_total_relation_size(format('%I.%I', $1::text, 'Student')::regclass)::float8 AS student_bytes,
                    pg_total_relation_size(format('%I.%I', $1::text, 'AuditOutbox')::regclass)::float8 AS outbox_bytes,
                    pg_total_relation_size(format('%I.%I', $1::text, 'Staff')::regclass)::float8 AS staff_bytes,
                    pg_total_relation_size(format('%I.%I', $1::text, 'Membership')::regclass)::float8 AS membership_bytes,
                    pg_total_relation_size(format('%I.%I', $1::text, 'Payment')::regclass)::float8 AS payment_bytes,
                    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname ~ ('^harness_s2_' || $2::text || '_[0-9]{4}$') AND c.relkind = 'r')::int AS tables_total,
                    pg_database_size(current_database())::float8 AS database_bytes,
                    (SELECT sum(pg_total_relation_size(c.oid))::float8 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r') AS schema_bytes`, [owned[0], runId])).rows[0];

        // Actual row counts of the first school (what was really inserted, not what the profile asked for); every school gets the same counts.
        const rowCounts = (await admin.query(`SELECT (SELECT count(*)::int FROM "${owned[0]}"."Student") AS students, (SELECT count(*)::int FROM "${owned[0]}"."Staff") AS staff,
                    (SELECT count(*)::int FROM "${owned[0]}"."Membership") AS memberships, (SELECT count(*)::int FROM "${owned[0]}"."Payment") AS payments, (SELECT count(*)::int FROM "${owned[0]}"."AuditOutbox") AS audit_outbox`)).rows[0] as Record<string, number>;
        const candidates = owned.map(schema => ({ id: schema.replace("harness_s2_", "hid-"), schemaName: schema, provisioned: true }));
        // Per-school timing, observed from OUTSIDE the runtime: the transaction wrapper below only measures when the callback starts and ends
        // (start = pool admission + connection + BEGIN, body = the school's statements incl. the runner's control statements, end = COMMIT + release).
        interface TimingSink { start: number[]; body: number[]; end: number[]; total: number[]; statements: number[]; failedBeforeStart: number }
        const newSink = (): TimingSink => ({ start: [], body: [], end: [], total: [], statements: [], failedBeforeStart: 0 });
        let sink: TimingSink | null = null;
        const timedTx = <T>(fn: (tx: any) => Promise<T>, options: { maxWait: number; timeout: number }): Promise<T> => {
            const t0 = performance.now(); let bodyStart = 0, bodyEnd = 0;
            return withTenantTransaction(async (tx) => { bodyStart = performance.now(); try { return await fn(tx); } finally { bodyEnd = performance.now(); } }, options)
                .finally(() => {
                    const t3 = performance.now(); const sk = sink; if (!sk) return;
                    if (!bodyStart) { sk.failedBeforeStart++; return; }
                    sk.start.push(bodyStart - t0); sk.body.push(bodyEnd - bodyStart); sk.end.push(t3 - bodyEnd); sk.total.push(t3 - t0);
                });
        };
        const shape = o.load?.readShape ?? "students";
        const metricKeys = (shape === "s5shape" ? ["students", "staff", "memberships", "payments", "branches"] : ["students", "branches"]) as readonly string[];
        const mkRunner = () => new PrismaTenantReadRunner((fn, options) => timedTx(fn, options));
        const aggregator = new TenantAggregator({
            population: { listCandidates: async () => candidates, stillUnchanged: async cs => new Set(cs.map(c => c.id)) },
            runner: mkRunner(),
            pressure: tenantPoolPressureProbe,
            log: { schoolUnreadable: () => undefined, summary: () => undefined },
            config: { maxConcurrency: o.concurrency, perSchoolTimeoutMs: o.schoolTimeoutMs, requestDeadlineMs: o.deadlineMs },
        });
        const spec = { metricKeys, read: async (s: { run<T>(f: (db: any) => Promise<T>): Promise<T> }) => {
            let stmtMs = 0;
            const run = <T>(f: (db: any) => Promise<T>) => { const t = performance.now(); return s.run(f).finally(() => { stmtMs += performance.now() - t; }); };
            const out: Record<string, number> = { students: await run(db => db.student.count({ where: ACTIVE_STUDENT_WHERE })) };
            if (shape === "s5shape") {
                out.staff = await run(db => db.staff.count({ where: { isActive: true, deletedAt: null } }));
                out.memberships = await run(db => db.membership.count({ where: { status: "active" } }));
                out.payments = await run(db => db.payment.count());
            }
            out.branches = await run(db => db.branch.count());
            sink?.statements.push(stmtMs);
            return out;
        } };
        const activeOf = (n: number) => n - Math.floor(n / 10);
        const expectedPerSchool: Record<string, number> = shape === "s5shape"
            ? { students: activeOf(studentsPerSchool), staff: activeOf(prof?.staff ?? 0), memberships: activeOf(prof?.students ?? 0) + activeOf(prof?.staff ?? 0), payments: prof?.payments ?? 0, branches: 1 }
            : { students: activeOf(studentsPerSchool), branches: 1 };

        const samples = { maxCapacityWaiters: 0, maxConnectionsWaiting: 0, maxPools: 0, maxActiveConnections: 0 };
        const sampler = setInterval(() => {
            try {
            const t = getDatabasePoolMetrics().tenant;
            samples.maxCapacityWaiters = Math.max(samples.maxCapacityWaiters, t.capacityWaiters);
            samples.maxConnectionsWaiting = Math.max(samples.maxConnectionsWaiting, t.connections.waiting);
            samples.maxPools = Math.max(samples.maxPools, t.pools);
            samples.maxActiveConnections = Math.max(samples.maxActiveConnections, t.connections.active);
            } catch { /* a failed sample is skipped; it must never crash the run */ }
        }, o.sampleEveryMs ?? 10);

        const perRun: Record<string, unknown>[] = []; const latencies: number[] = []; let unavailable = 0;
        const sem = { responsesChecked: 0, invariantViolations: 0, examples: [] as string[] };
        const noteViolations = (v: string[]) => { sem.responsesChecked++; sem.invariantViolations += v.length; for (const m of v) if (sem.examples.length < 10 && !sem.examples.includes(m)) sem.examples.push(m); };
        try {
            for (let r = 0; r < o.runs; r++) {
                const s = Date.now();
                try {
                    const res = await aggregator.aggregate(spec);
                    const ms = Date.now() - s; latencies.push(ms);
                    noteViolations(checkAggregationSemantics(res, candidates.length, expectedPerSchool));
                    perRun.push({ run: r, ms, complete: res.coverage.complete, read: res.coverage.readSchools, unreadable: res.coverage.unreadableSchools, byReason: res.coverage.unreadableByReason, peakConcurrent: res.diagnostics.peakConcurrent, pressureLimitedLaunches: res.diagnostics.pressureLimitedLaunches, deadlineReached: res.diagnostics.deadlineReached, students: res.observed.students });
                } catch (e) { unavailable++; const ms = Date.now() - s; latencies.push(ms); noteViolations(checkUnavailableError(e)); perRun.push({ run: r, ms, error: (e as { code?: string }).code ?? "error" }); }
            }
        } finally {
            clearInterval(sampler);          // always: a failed run must not leave a live timer (and so a live process) behind
        }
        const sorted = [...latencies].sort((a, b) => a - b);
        const poolSettings = getDatabasePoolMetrics().tenant;

        // ── D15 load phases (only with --load) ───────────────────────────────────────────────────────────────────────────
        const load = o.load ? await runLoadScenarios(o.load) : undefined;

        const dbInfo = (await admin.query(`SELECT version() AS version, current_setting('max_connections') AS max_connections, current_setting('shared_buffers') AS shared_buffers, current_setting('work_mem') AS work_mem`)).rows[0];
        const environment = {
            node: process.version, platform: `${os.platform()} ${os.arch()}`, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemGb: Math.round(os.totalmem() / 1e9 * 10) / 10,
            ci: Boolean(process.env.CI), runnerNote: "load generator, application pools and PostgreSQL share this host unless stated otherwise",
            postgres: { version: String(dbInfo.version), maxConnections: Number(dbInfo.max_connections), sharedBuffers: String(dbInfo.shared_buffers), workMem: String(dbInfo.work_mem) },
            pool: { maxTenantPools: poolSettings.maxPools, maxConnectionsPerPool: poolSettings.connections.maxPerPool, maxCachedClients: poolSettings.maxCachedClients },
            poolEnvOverrides: Object.fromEntries(POOL_ENV_KEYS.map(k => [k, process.env[k] ?? "default"])),
            aggregator: { maxConcurrencyRequested: o.concurrency, perSchoolTimeoutMs: o.schoolTimeoutMs, requestDeadlineMs: o.deadlineMs },
            budgetPreflight: budget,
            database: "disposable test database (name withheld)",
        };
        const treatment = load?.treatment;
        const evaluation = evaluateD15({
            schools: o.schools, deadlineMs: o.deadlineMs,
            aggregation: treatment ? { ...latencyStats(treatment.latencies), deadlineViolations: treatment.deadlineViolations, maxOvershootMs: treatment.maxOvershootMs } : null,
            pool: treatment ? treatment.poolAnalysis : null,
            errorRate: load ? load.errorRate : null,
            semantics: load ? { responsesChecked: sem.responsesChecked, invariantViolations: sem.invariantViolations, saturation: load.saturation, ...load.scenarios } : null,
        });
        const limitations = [
            `Single process, one PostgreSQL host${environment.ci ? " (a CI service container on the same runner as the load generator)" : ""}, default server settings unless listed above. Results describe THIS environment and say nothing about production capacity.`,
            `Synthetic data only. Row sizes come from the documented "${o.profile ?? "legacy"}" profile (a planning assumption, not a customer measurement); ${prof?.staff ? "Student, Staff, Membership, Payment (and one LedgerAccount) are populated" : "only Student and AuditOutbox are populated"}, all other tenant tables are empty.`,
            "School traffic is a closed-loop simulation of small read-only requests on a fixed set of active schools; real traffic mixes differ.",
            o.load ? `Control and treatment use the same database, seed, client counts and active schools; ${load!.pairs} pair(s), order alternating. Error rates are counted over requests started inside the measured window.` : "No load phases were run (no --load): only sequential measurements exist, so no D15 threshold can be evaluated.",
            `The 120-school target is the owner's planning figure, not a customer count. Schools provisioned in this run: ${o.schools}.`,
            "A latency percentile over fewer requests than the thresholds table requires is reported as inconclusive, never as met.",
        ];

        return {
            label: "SYNTHETIC MEASUREMENT. Not production data. Measured on a disposable test database; not a production-capacity claim.",
            runId, generatedAt: new Date().toISOString(),
            inputs: { schools: o.schools, profile: o.profile ?? null, studentsPerSchool, concurrencyRequested: o.concurrency, runs: o.runs, schoolTimeoutMs: o.schoolTimeoutMs, deadlineMs: o.deadlineMs, load: o.load ?? null, thresholds: D15_THRESHOLDS },
            environment,
            data: { provisionMs, studentRowsPerSchool: studentsPerSchool, auditOutboxRowsPerSchool: prof?.auditOutboxRows ?? 0, studentPadBytes: prof?.studentPadBytes ?? 0, auditPayloadBytes: prof?.auditPayloadBytes ?? 0,
                    studentTableBytes: sizes.student_bytes, auditOutboxTableBytes: sizes.outbox_bytes, schemaBytesPerSchool: sizes.schema_bytes, tablesTotal: sizes.tables_total, databaseBytesAfterProvisioning: sizes.database_bytes,
                    rowCountsPerSchool: { student: rowCounts.students, staff: rowCounts.staff, membership: rowCounts.memberships, payment: rowCounts.payments, auditOutbox: rowCounts.audit_outbox },
                    staffTableBytes: sizes.staff_bytes, membershipTableBytes: sizes.membership_bytes, paymentTableBytes: sizes.payment_bytes,
                    note: prof ? (prof.staff ? "synthetic wide profile: Student, Staff, Membership, Payment (+ one LedgerAccount) populated; other tenant tables empty" : "Student and AuditOutbox scaled per profile; other tenant tables empty") : "one table scaled; other tenant tables empty" },
            latencyMs: { n: sorted.length, min: sorted[0] ?? null, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99), max: sorted[sorted.length - 1] ?? null, all: latencies },
            poolPressure: samples, unavailableRuns: unavailable, perRun,
            semantics: { ...sem, ...(load ? { scenarios: load.scenarios, saturation: load.saturationDetail } : {}) },
            load: load ? { pairs: load.pairs, repetitions: load.repetitions, effectiveConcurrency: load.effectiveConcurrency, phases: load.phases, errorRate: load.errorRate, treatmentAggregation: { ...latencyStats(load.treatment.latencies), deadlineViolations: load.treatment.deadlineViolations, maxOvershootMs: load.treatment.maxOvershootMs }, treatmentPool: load.treatment.poolAnalysis, controlPool: load.control.poolAnalysis } : null,
            evaluation, limitations,
            confidence: `${o.runs} sequential runs plus ${load ? `${load.pairs} control/treatment pair(s)` : "no load phases"}. See limitations; p99 needs at least 100 requests to count.`,
        };

        // ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────
        async function runLoadScenarios(l: LoadOptions) {
            const { TenantContext } = await import("../src/infrastructure/database/prisma/tenant.context");
            const { classifyTenantError } = await import("../src/modules/analytics/tenant-aggregation/classify-tenant-error");
            const faultCount = Math.min(l.faultSchools ?? 3, Math.max(1, Math.floor(o.schools / 4)));
            const faultSchemas = owned.slice(owned.length - faultCount);                 // the LAST schools: school traffic never touches them
            const trafficPool = owned.slice(0, owned.length - faultCount);
            const active = trafficPool.slice(0, Math.max(1, Math.min(l.activeSchools ?? 6, trafficPool.length)));
            const schoolTimeout = l.schoolRequestTimeoutMs ?? 2_000;
            const mkAggregator = (cands: typeof candidates, deadlineMs: number, perSchoolMs: number) => new TenantAggregator({
                population: { listCandidates: async () => cands, stillUnchanged: async cs => new Set(cs.map(c => c.id)) },
                runner: mkRunner(), pressure: tenantPoolPressureProbe,
                log: { schoolUnreadable: () => undefined, summary: () => undefined },
                config: { maxConcurrency: o.concurrency, perSchoolTimeoutMs: perSchoolMs, requestDeadlineMs: deadlineMs },
            });
            const full = mkAggregator(candidates, o.deadlineMs, o.schoolTimeoutMs);

            const schoolRequest = (schema: string) => TenantContext.run({ tenantSchema: schema, schoolId: schema.replace("harness_s2_", "hid-") }, () =>
                withTenantTransaction(async (tx) => {
                    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
                    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(schoolTimeout)}, true)`;
                    const db = tx as any;
                    const n = await db.student.count({ where: ACTIVE_STUDENT_WHERE });
                    const rows = await db.student.findMany({ take: 20, orderBy: { id: "asc" }, select: { id: true } });
                    return n + rows.length;
                }, { maxWait: schoolTimeout, timeout: schoolTimeout + 1_000 }));

            interface Phase { kind: "control" | "treatment" | "saturation"; pair: number | null; schoolClients: number; aggregationClients: number; durationMs: number; minRequests?: number; maxDurationMs?: number }
            const CTR = ["poolsOpened", "poolsClosed", "idleEvictions", "capacityEvictions", "capacityWaits", "capacityWaitMsTotal", "capacityTimeouts", "acquisitions", "acquisitionMsTotal", "acquisitionTimeouts", "connectionErrors", "closeTimeouts", "closeFailures"] as const;
            const counters = () => { const c = getDatabasePoolMetrics().tenant.counters as unknown as Record<string, number>; return { ...Object.fromEntries(CTR.map(k => [k, c[k] ?? 0])), capacityWaitMsMax: c.capacityWaitMsMax ?? 0, acquisitionMsMax: c.acquisitionMsMax ?? 0 } as Record<string, number>; };
            const pgSnap = async () => { try { return (await admin.query(`SELECT sessions::float8 AS sessions, sessions_abandoned::float8 AS abandoned, sessions_fatal::float8 AS fatal, numbackends::int AS numbackends, xact_commit::float8 AS xact_commit, blks_read::float8 AS blks_read, blks_hit::float8 AS blks_hit FROM pg_stat_database WHERE datname = current_database()`)).rows[0] as Record<string, number>; } catch { return null; } };
            const summ = (xs: number[]) => { const st = latencyStats(xs); return { n: st.n, p50: st.p50 === null ? null : r2(st.p50), p95: st.p95 === null ? null : r2(st.p95), max: st.max === null ? null : r2(st.max), sum: r2(xs.reduce((a, b) => a + b, 0)) }; };
            const r2 = (x: number) => Math.round(x * 100) / 100;
            const pick = (st: ReturnType<typeof latencyStats>) => ({ n: st.n, p50: st.p50, p95: st.p95, p99: st.p99, max: st.max });
            const cpuTimes = () => os.cpus().reduce((a, c) => ({ busy: a.busy + c.times.user + c.times.nice + c.times.sys + c.times.irq, idle: a.idle + c.times.idle }), { busy: 0, idle: 0 });
            const runPhase = async (ph: Phase) => {
                let recording = false, stop = false, t0 = 0;
                const school = { requests: 0, errors: 0, byReason: {} as Record<string, number>, latencies: [] as number[] };
                const agg = { requests: 0, unavailable: 0, complete: 0, incomplete: 0, latencies: [] as number[], elapsed: [] as number[], deadlineViolations: 0, maxOvershootMs: 0 as number, peakConcurrent: 0 };
                const poolSamples: PoolSample[] = [];
                const pgSamples: { total: number; active: number; lockWait: number; tenantBackends: number }[] = [];
                const sampler2 = setInterval(() => {
                    if (!recording) return;
                    try { const t = getDatabasePoolMetrics().tenant; poolSamples.push({ tMs: Date.now() - t0, capacityWaiters: t.capacityWaiters, connectionsWaiting: t.connections.waiting, connectionsActive: t.connections.active, pools: t.pools }); } catch { /* skipped sample */ }
                }, l.poolSampleEveryMs ?? 100);
                const pgSampler = setInterval(() => {
                    if (!recording) return;
                    admin.query(`SELECT count(*)::int AS total, (count(*) FILTER (WHERE state = 'active'))::int AS active, (count(*) FILTER (WHERE wait_event_type = 'Lock'))::int AS lock_wait,
                                        (count(*) FILTER (WHERE application_name LIKE '%:tenant'))::int AS tenant_backends FROM pg_stat_activity WHERE datname = current_database()`)
                        .then(r => { const x = r.rows[0]; pgSamples.push({ total: x.total, active: x.active, lockWait: x.lock_wait, tenantBackends: x.tenant_backends }); }, () => undefined);
                }, 1_000);
                const clients: Promise<void>[] = [];
                const phaseSink = newSink();
                const loopDelay = monitorEventLoopDelay({ resolution: 10 });
                let c0: Record<string, number> | null = null, pg0: Record<string, number> | null = null, cpu0 = process.cpuUsage(), host0 = cpuTimes();
                try {
                    for (let i = 0; i < ph.schoolClients; i++) clients.push((async () => {
                        const rnd = seededRandom(runId, i + 1);                                   // same sequence in every arm of every pair
                        while (!stop) {
                            const schema = active[Math.floor(rnd() * active.length)]; const counted = recording; const s = Date.now();
                            try { await schoolRequest(schema); if (counted) { school.requests++; school.latencies.push(Date.now() - s); } }
                            catch (e) { if (counted) { school.requests++; school.errors++; school.latencies.push(Date.now() - s); const r = classifyTenantError(e); school.byReason[r] = (school.byReason[r] ?? 0) + 1; } }
                            if (l.schoolThinkMs) await sleep(l.schoolThinkMs);
                        }
                    })());
                    if (ph.kind !== "control") for (let i = 0; i < ph.aggregationClients; i++) clients.push((async () => {
                        while (!stop) {
                            const counted = recording; const s = Date.now();
                            try {
                                const res = await full.aggregate(spec); const ms = Date.now() - s;
                                if (counted) {
                                    agg.requests++; agg.latencies.push(ms); agg.elapsed.push(res.diagnostics.elapsedMs); agg.peakConcurrent = Math.max(agg.peakConcurrent, res.diagnostics.peakConcurrent); res.coverage.complete ? agg.complete++ : agg.incomplete++;
                                    if (ms > o.deadlineMs) { agg.deadlineViolations++; agg.maxOvershootMs = Math.max(agg.maxOvershootMs, ms - o.deadlineMs); }
                                    noteViolations(checkAggregationSemantics(res, candidates.length, expectedPerSchool));
                                }
                            } catch (e) {
                                const ms = Date.now() - s;
                                if (counted) {
                                    agg.requests++; agg.unavailable++; agg.latencies.push(ms);
                                    if (ms > o.deadlineMs) { agg.deadlineViolations++; agg.maxOvershootMs = Math.max(agg.maxOvershootMs, ms - o.deadlineMs); }
                                    noteViolations(checkUnavailableError(e));
                                }
                            }
                            if (l.aggregationThinkMs) await sleep(l.aggregationThinkMs);
                        }
                    })());
                    await sleep(l.warmupMs);
                    // measured window starts here: counters, CPU, event loop and PostgreSQL session counters are all taken at this instant
                    c0 = counters(); pg0 = await pgSnap(); cpu0 = process.cpuUsage(); host0 = cpuTimes(); loopDelay.enable();
                    t0 = Date.now(); recording = true; sink = phaseSink;
                    for (;;) {                                                                    // fixed window, or longer until the minimum request count is reached (capped)
                        await sleep(250);
                        const elapsed = Date.now() - t0;
                        if (elapsed >= ph.durationMs && (!ph.minRequests || agg.requests >= ph.minRequests)) break;
                        if (elapsed >= (ph.maxDurationMs ?? ph.durationMs)) break;
                    }
                    const windowMs = Date.now() - t0;
                    recording = false; stop = true; sink = null; loopDelay.disable();
                    const c1 = counters(); const pg1 = await pgSnap(); const cpu = process.cpuUsage(cpu0); const host1 = cpuTimes();
                    await Promise.all(clients);
                    const delta = Object.fromEntries(Object.keys(c1).map(k => [k, /Max$/.test(k) ? c1[k] : r2(c1[k] - (c0![k] ?? 0))]));
                    const hostBusy = host1.busy - host0.busy, hostIdle = host1.idle - host0.idle;
                    const wall = agg.latencies.length === agg.elapsed.length ? agg.latencies : null;
                    const diagnostics = {
                        windowMs, peakConcurrentSchools: agg.peakConcurrent,
                        poolCounterDelta: delta,
                        eventLoopDelayMs: { mean: r2(loopDelay.mean / 1e6), p50: r2(loopDelay.percentile(50) / 1e6), p99: r2(loopDelay.percentile(99) / 1e6), max: r2(loopDelay.max / 1e6) },
                        processCpu: { userMs: r2(cpu.user / 1e3), systemMs: r2(cpu.system / 1e3), coresUsed: r2((cpu.user + cpu.system) / 1e3 / windowMs) },
                        hostCpuBusyPct: hostBusy + hostIdle > 0 ? r2(100 * hostBusy / (hostBusy + hostIdle)) : null,
                        postgres: pg0 && pg1 ? { sessionsOpened: pg1.sessions - pg0.sessions, sessionsAbandoned: pg1.abandoned - pg0.abandoned, sessionsFatal: pg1.fatal - pg0.fatal, xactCommit: pg1.xact_commit - pg0.xact_commit, blocksRead: pg1.blks_read - pg0.blks_read, blocksHit: pg1.blks_hit - pg0.blks_hit, numbackendsStart: pg0.numbackends, numbackendsEnd: pg1.numbackends } : null,
                        pgActivity: { samples: pgSamples.length, maxBackends: Math.max(0, ...pgSamples.map(x => x.total)), maxActive: Math.max(0, ...pgSamples.map(x => x.active)), maxLockWaiting: Math.max(0, ...pgSamples.map(x => x.lockWait)), maxTenantBackends: Math.max(0, ...pgSamples.map(x => x.tenantBackends)) },
                        aggregationPerSchoolMs: ph.kind === "control" ? null : { schoolsTimed: phaseSink.total.length, failedBeforeStart: phaseSink.failedBeforeStart, startAcquireAndBegin: summ(phaseSink.start), body: summ(phaseSink.body), statements: summ(phaseSink.statements), endCommitAndRelease: summ(phaseSink.end), total: summ(phaseSink.total) },
                        callerWallVsAggregatorElapsedMs: wall && wall.length ? { n: wall.length, aggregatorElapsedP50: latencyStats(agg.elapsed).p50, aggregatorElapsedP95: latencyStats(agg.elapsed).p95, aggregatorElapsedMax: latencyStats(agg.elapsed).max, callerMinusElapsedMax: Math.max(...wall.map((w, i) => w - agg.elapsed[i])), callerMinusElapsedP50: latencyStats(wall.map((w, i) => w - agg.elapsed[i])).p50 } : null,
                    };
                    return { ph, windowMs, school, agg, poolSamples, diagnostics, poolAnalysis: analysePoolPressure(poolSamples, windowMs) };
                } finally { stop = true; sink = null; loopDelay.disable(); clearInterval(sampler2); clearInterval(pgSampler); await Promise.allSettled(clients); }
            };

            const pairs = l.pairs ?? 2;
            type Done = Awaited<ReturnType<typeof runPhase>>;
            const done: Done[] = [];
            for (let i = 0; i < pairs; i++) {
                const order: ("control" | "treatment")[] = i % 2 === 0 ? ["control", "treatment"] : ["treatment", "control"];
                for (const kind of order) {
                    done.push(await runPhase(kind === "control"
                        ? { kind, pair: i, schoolClients: l.schoolClients, aggregationClients: l.aggregationClients, durationMs: l.controlDurationMs ?? l.durationMs }
                        : { kind, pair: i, schoolClients: l.schoolClients, aggregationClients: l.aggregationClients, durationMs: l.durationMs, minRequests: l.minAggregationRequests, maxDurationMs: l.maxDurationMs }));
                    await sleep(1_000);
                }
            }
            const armOf = (ps: Done[]) => {
                const worst = ps.map(p => p.poolAnalysis);
                const merged = {
                    samples: worst.reduce((a, w) => a + w.samples, 0), peakCapacityWaiters: Math.max(0, ...worst.map(w => w.peakCapacityWaiters)), peakConnectionsWaiting: Math.max(0, ...worst.map(w => w.peakConnectionsWaiting)),
                    peakConnectionsActive: Math.max(0, ...worst.map(w => w.peakConnectionsActive)), peakPools: Math.max(0, ...worst.map(w => w.peakPools)),
                    // every phase must be clean for the arm to be clean: take the worst phase
                    steadyStateMaxCapacityWaiters: worst.some(w => w.steadyStateMaxCapacityWaiters === null) ? null : Math.max(...worst.map(w => w.steadyStateMaxCapacityWaiters!)),
                    steadyStateMaxConnectionsWaiting: worst.some(w => w.steadyStateMaxConnectionsWaiting === null) ? null : Math.max(...worst.map(w => w.steadyStateMaxConnectionsWaiting!)),
                    steadyStateMaxConnectionsActive: worst.some(w => w.steadyStateMaxConnectionsActive === null) ? null : Math.max(...worst.map(w => w.steadyStateMaxConnectionsActive!)),
                    capacityWaitersGrows: worst.some(w => w.capacityWaitersGrows === null) ? null : worst.some(w => w.capacityWaitersGrows),
                    connectionsWaitingGrows: worst.some(w => w.connectionsWaitingGrows === null) ? null : worst.some(w => w.connectionsWaitingGrows),
                    capacityWaitersSlopePerMin: worst.every(w => w.capacityWaitersSlopePerMin !== null) ? Math.max(...worst.map(w => w.capacityWaitersSlopePerMin!)) : null,
                };
                return {
                    requests: ps.reduce((a, p) => a + p.school.requests, 0), errors: ps.reduce((a, p) => a + p.school.errors, 0), schoolLatencies: ps.flatMap(p => p.school.latencies),
                    latencies: ps.flatMap(p => p.agg.latencies), deadlineViolations: ps.reduce((a, p) => a + p.agg.deadlineViolations, 0), maxOvershootMs: ps.some(p => p.agg.deadlineViolations) ? Math.max(...ps.map(p => p.agg.maxOvershootMs)) : null as number | null,
                    poolAnalysis: merged,
                };
            };
            const arm = (kind: "control" | "treatment") => armOf(done.filter(d => d.ph.kind === kind));
            const control = arm("control"), treatment = arm("treatment");
            const errorRate = errorRateDelta({ requests: control.requests, errors: control.errors }, { requests: treatment.requests, errors: treatment.errors });

            // Per repetition (one control/treatment pair): each pair is judged on its own, so a single lucky or unlucky pair cannot decide the arm.
            // The fault scenarios and saturation phase run once per arm, after these pairs, so they are shared by every repetition's evaluation below.
            const repetitionPairs = Array.from({ length: pairs }, (_, i) => ({ i, c: done.find(d => d.ph.kind === "control" && d.ph.pair === i)!, t: done.find(d => d.ph.kind === "treatment" && d.ph.pair === i)! }));

            // saturation: more clients than the pools can serve, treatment only; semantics and deadline are what matter here
            let saturation: { ran: boolean; deadlineViolations: number } | null = null; let saturationDetail: unknown = null;
            const factor = l.saturationFactor ?? 4;
            if (factor > 0) {
                const sat = await runPhase({ kind: "saturation", pair: null, schoolClients: l.schoolClients * factor, aggregationClients: l.aggregationClients * factor, durationMs: l.saturationDurationMs ?? Math.min(l.durationMs, 30_000) });
                saturation = { ran: true, deadlineViolations: sat.agg.deadlineViolations };
                saturationDetail = { factor, schoolClients: sat.ph.schoolClients, aggregationClients: sat.ph.aggregationClients, windowMs: sat.windowMs, aggregation: { ...latencyStats(sat.agg.latencies), requests: sat.agg.requests, complete: sat.agg.complete, incomplete: sat.agg.incomplete, unavailable503: sat.agg.unavailable, deadlineViolations: sat.agg.deadlineViolations },
                                    schoolRequests: { requests: sat.school.requests, errors: sat.school.errors, byReason: sat.school.byReason }, pool: sat.poolAnalysis };
            }

            // fault scenarios: no school traffic, so the outcome is attributable to the fault alone
            const scenarios: { stuckTenant: boolean | null; partialUnreadable: boolean | null; allUnreadable503: boolean | null; deadline: boolean | null } = { stuckTenant: null, partialUnreadable: null, allUnreadable503: null, deadline: null };
            const scenarioDetail: Record<string, unknown> = {};
            if (l.faultScenarios !== false) {
                const repeat = 3;
                // 1. stuck tenant: one school's Student table is locked for the whole scenario; its read must end by timeout, the rest must be read
                const stuck = owned[owned.length - 1];
                const locker = await admin.connect();
                try {
                    await locker.query("BEGIN"); await locker.query(`LOCK TABLE "${stuck}"."Student" IN ACCESS EXCLUSIVE MODE`);
                    let ok = true; const seen: unknown[] = [];
                    for (let i = 0; i < repeat; i++) {
                        const s = Date.now();
                        try {
                            const res = await full.aggregate(spec); const ms = Date.now() - s; const v = checkAggregationSemantics(res, candidates.length, expectedPerSchool);
                            noteViolations(v);
                            const good = v.length === 0 && res.coverage.unreadableByReason.timeout >= 1 && !res.coverage.complete && res.total === null && ms <= o.deadlineMs;
                            ok = ok && good; seen.push({ ms, read: res.coverage.readSchools, timeout: res.coverage.unreadableByReason.timeout, complete: res.coverage.complete, totalNull: res.total === null, ok: good });
                        } catch (e) { ok = false; seen.push({ error: (e as { code?: string }).code ?? "error" }); }
                    }
                    scenarios.stuckTenant = ok; scenarioDetail.stuckTenant = seen;
                } finally { try { await locker.query("ROLLBACK"); } catch { /* connection released below */ } locker.release(); }

                // 2 + 3. unreadable schools: rename Student in the fault schools (restored below), then read everything / only those schools
                const hidden = faultSchemas.filter(sc => sc !== stuck);
                const renamed: string[] = [];
                if (hidden.length > 0) try {
                    for (const sc of hidden) { await admin.query(`ALTER TABLE "${sc}"."Student" RENAME TO "Student_hidden"`); renamed.push(sc); }
                    let ok = true; const seen: unknown[] = [];
                    for (let i = 0; i < repeat; i++) {
                        try {
                            const res = await full.aggregate(spec); const v = checkAggregationSemantics(res, candidates.length, expectedPerSchool); noteViolations(v);
                            const good = v.length === 0 && res.coverage.unreadableByReason.schema_error === hidden.length && !res.coverage.complete && res.total === null;
                            ok = ok && good; seen.push({ read: res.coverage.readSchools, schemaError: res.coverage.unreadableByReason.schema_error, complete: res.coverage.complete, totalNull: res.total === null, ok: good });
                        } catch (e) { ok = false; seen.push({ error: (e as { code?: string }).code ?? "error" }); }
                    }
                    scenarios.partialUnreadable = ok; scenarioDetail.partialUnreadable = seen;

                    const onlyHidden = mkAggregator(candidates.filter(c => hidden.includes(c.schemaName)), o.deadlineMs, o.schoolTimeoutMs);
                    ok = true; const seen503: unknown[] = [];
                    for (let i = 0; i < repeat; i++) {
                        try { await onlyHidden.aggregate(spec); ok = false; seen503.push({ unexpected: "a result was returned" }); }
                        catch (e) { const v = checkUnavailableError(e); noteViolations(v); ok = ok && v.length === 0; seen503.push({ code: (e as { code?: string }).code ?? "error", ok: v.length === 0 }); }
                    }
                    scenarios.allUnreadable503 = ok; scenarioDetail.allUnreadable503 = seen503;
                } finally {
                    for (const sc of renamed) { try { await admin.query(`ALTER TABLE "${sc}"."Student_hidden" RENAME TO "Student"`); } catch { /* schema is dropped by cleanup anyway */ } }
                }

                // 4. request deadline far below what 120 schools need: the result must stay honest (partial => null total) or be the 503
                // The deadline is lowered step by step until the aggregator really hits it (a small population can finish within 25 ms).
                let ok = true; let exercised = false; const seenD: unknown[] = [];
                for (let i = 0; i < repeat; i++) {
                    for (const deadline of [25, 10, 5, 2, 1]) {
                        const tight = mkAggregator(candidates, deadline, o.schoolTimeoutMs);
                        const s = Date.now(); let hit = false;
                        try {
                            const res = await tight.aggregate(spec); const ms = Date.now() - s; const v = checkAggregationSemantics(res, candidates.length, expectedPerSchool); noteViolations(v);
                            hit = res.diagnostics.deadlineReached;
                            const good = v.length === 0 && (!hit || (!res.coverage.complete && res.total === null));
                            ok = ok && good; seenD.push({ deadlineMs: deadline, ms, deadlineReached: hit, read: res.coverage.readSchools, complete: res.coverage.complete, totalNull: res.total === null, ok: good });
                        } catch (e) { const v = checkUnavailableError(e); noteViolations(v); hit = true; ok = ok && v.length === 0; seenD.push({ deadlineMs: deadline, code: (e as { code?: string }).code ?? "error", ok: v.length === 0 }); }
                        if (hit) { exercised = true; break; }
                    }
                }
                scenarios.deadline = ok && exercised; scenarioDetail.deadline = seenD;
            }
            const repetitions = repetitionPairs.map(({ i, c, t }) => {
                const er = errorRateDelta({ requests: c.school.requests, errors: c.school.errors }, { requests: t.school.requests, errors: t.school.errors });
                const ev = evaluateD15({
                    schools: o.schools, deadlineMs: o.deadlineMs,
                    aggregation: { ...latencyStats(t.agg.latencies), deadlineViolations: t.agg.deadlineViolations, maxOvershootMs: t.agg.deadlineViolations ? t.agg.maxOvershootMs : null },
                    pool: t.poolAnalysis, errorRate: er,
                    semantics: { responsesChecked: sem.responsesChecked, invariantViolations: sem.invariantViolations, saturation, ...scenarios },
                });
                return {
                    repetition: i + 1, order: done.filter(d => d.ph.pair === i).map(d => d.ph.kind),
                    treatment: { ...latencyStats(t.agg.latencies), requests: t.agg.requests, complete: t.agg.complete, incomplete: t.agg.incomplete, unavailable503: t.agg.unavailable, deadlineViolations: t.agg.deadlineViolations, maxOvershootMs: t.agg.deadlineViolations ? t.agg.maxOvershootMs : null, windowMs: t.windowMs },
                    schoolRequestsControl: { requests: c.school.requests, errors: c.school.errors, ...pick(latencyStats(c.school.latencies)) },
                    schoolRequestsTreatment: { requests: t.school.requests, errors: t.school.errors, ...pick(latencyStats(t.school.latencies)) },
                    errorRate: er, pool: t.poolAnalysis, verdict: ev.verdict, checks: ev.checks.map(k => ({ id: k.id, status: k.status, measured: k.measured })),
                };
            });
            return { pairs, phases: done.map(d => ({ kind: d.ph.kind, pair: d.ph.pair, windowMs: d.windowMs, schoolRequests: { requests: d.school.requests, errors: d.school.errors, byReason: d.school.byReason, latencyMs: latencyStats(d.school.latencies) },
                         aggregation: { ...latencyStats(d.agg.latencies), requests: d.agg.requests, complete: d.agg.complete, incomplete: d.agg.incomplete, unavailable503: d.agg.unavailable, deadlineViolations: d.agg.deadlineViolations }, pool: d.poolAnalysis, diagnostics: d.diagnostics, poolSamples: d.poolSamples })),
                     repetitions, effectiveConcurrency: full.concurrencyLimit ?? null, activeSchools: active.length, control, treatment, errorRate, saturation, saturationDetail, scenarios: { ...scenarios, detail: scenarioDetail } as typeof scenarios & { detail: Record<string, unknown> } };
        }
    }
}

/** Drops the bulky raw arrays (every latency, every pool sample); percentiles, counts and verdicts stay. */
export function trimEvidence<T extends Record<string, unknown>>(raw: T): Record<string, unknown> {
    const out: Record<string, unknown> = { ...raw, trimmed: "raw latency arrays and pool samples removed; the full file is attached to the CI run as an artifact" };
    if (out.latencyMs && typeof out.latencyMs === "object") { const { all, ...rest } = out.latencyMs as Record<string, unknown>; const a = Array.isArray(all) ? all as number[] : []; out.latencyMs = { ...rest, coldFirstRunMs: a[0] ?? null, warmRunsMs: a.slice(1) }; }
    delete out.poolPressure; delete out.perRun;
    const load = out.load as { phases?: Record<string, unknown>[] } | null | undefined;
    if (load?.phases) out.load = { ...load, phases: load.phases.map(({ poolSamples, ...rest }) => ({ ...rest, poolSampleCount: Array.isArray(poolSamples) ? poolSamples.length : 0 })) };
    return out;
}

const arg = (name: string, fallback: number) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? Number(process.argv[i + 1]) : fallback; };
const str = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : undefined; };
if (require.main === module) {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) { console.error("TEST_DATABASE_URL is required (an approved disposable test database on this machine, see the header of this script)."); process.exit(2); }
    const schools = arg("schools", 10);
    if (schools > MAX_SCHOOLS_WITHOUT_FLAG && !process.argv.includes("--allow-large")) { console.error(`--schools above ${MAX_SCHOOLS_WITHOUT_FLAG} needs --allow-large`); process.exit(2); }
    const ci = process.argv.indexOf("--confirm-database");
    const load: LoadOptions | undefined = process.argv.includes("--load") ? {
        aggregationClients: arg("aggregation-clients", 2), schoolClients: arg("school-clients", 20), durationMs: arg("duration-s", 60) * 1000, warmupMs: arg("warmup-s", 10) * 1000,
        aggregationThinkMs: arg("aggregation-think-ms", 500), schoolThinkMs: arg("school-think-ms", 50), schoolRequestTimeoutMs: arg("school-request-timeout-ms", 2_000),
        activeSchools: arg("active-schools", 6), pairs: arg("pairs", 2), saturationFactor: arg("saturation-factor", 4), saturationDurationMs: arg("saturation-duration-s", 30) * 1000,
        faultScenarios: !process.argv.includes("--no-fault-scenarios"), faultSchools: arg("fault-schools", 3),
        readShape: (str("read-shape") ?? "students") as "students" | "s5shape",
        minAggregationRequests: process.argv.includes("--min-agg-requests") ? arg("min-agg-requests", 0) : undefined,
        maxDurationMs: process.argv.includes("--max-duration-s") ? arg("max-duration-s", 0) * 1000 : undefined,
        controlDurationMs: process.argv.includes("--control-duration-s") ? arg("control-duration-s", 0) * 1000 : undefined,
    } : undefined;
    if (load && load.readShape !== "students" && load.readShape !== "s5shape") { console.error("--read-shape must be students or s5shape"); process.exit(2); }
    const profile = str("profile") as RowProfile | undefined;
    runHarness({ databaseUrl: url, confirmDatabase: ci > -1 ? String(process.argv[ci + 1] ?? "") : "", schools, studentsPerSchool: arg("students", 500), concurrency: arg("concurrency", 2), runs: arg("runs", 10), schoolTimeoutMs: arg("school-timeout-ms", 2_000), deadlineMs: arg("deadline-ms", 5_000), profile, load, runId: str("run-id") })
        .then(out => {
            const { summaryMarkdown, ...raw } = out;
            const json = JSON.stringify(raw, null, 2); const f = str("out"); if (f) writeFileSync(f, json); else console.log(json);
            const tf = str("trimmed-out");                    // the committed form: no raw per-sample arrays (the full file is kept as a CI artifact)
            if (tf) writeFileSync(tf, JSON.stringify(trimEvidence(raw), null, 2));
            const sf = str("summary-out"); if (sf) writeFileSync(sf, summaryMarkdown); else if (load) console.log(summaryMarkdown);
        })
        .catch(e => {
            if (e instanceof HarnessBudgetRejectedError) {                  // a rejection is a RESULT: recorded, exit 3, nothing was created or run
                const doc = { label: "SYNTHETIC MEASUREMENT. Not production data.", outcome: "rejected_by_connection_budget", generatedAt: new Date().toISOString(), poolEnvOverrides: Object.fromEntries(POOL_ENV_KEYS.map(k => [k, process.env[k] ?? "default"])), verdict: e.verdict, note: "The arm was NOT run. The budget checker was not bypassed and the manifest was not edited." };
                const f = str("out"); const text = JSON.stringify(doc, null, 2); if (f) writeFileSync(f, text); else console.log(text);
                const tf = str("trimmed-out"); if (tf) writeFileSync(tf, text);
                console.error(e.message); process.exit(3);
            }
            console.error(e instanceof Error ? e.message : e); process.exit(1);
        });
}

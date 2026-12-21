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
| This produces MEASUREMENTS. It does not decide D15 pass/fail; the harness prints no verdict.
|--------------------------------------------------------------------------
*/
import { Pool } from "pg";
import os from "os";
import { randomBytes } from "crypto";
import { readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { assertDisposableTarget, assertSameDisposableTarget } from "./lib/disposable-database";

export interface HarnessOptions {
    schools: number; studentsPerSchool: number; concurrency: number; runs: number;
    schoolTimeoutMs: number; deadlineMs: number; sampleEveryMs?: number; databaseUrl: string;
    /** Must equal the database name in `databaseUrl`. */
    confirmDatabase: string;
    /** Test seams only. `runId` must be 8 hex characters. The pool factory is called AFTER every safety check has passed. */
    runId?: string;
    createPool?: (url: string) => Pool;
    migrationsDir?: string;
}

/** Thrown when the run itself succeeded but an owned schema (or the pool) could not be cleaned up. Never silently a success. */
export class HarnessCleanupError extends Error {
    readonly code = "HARNESS_CLEANUP_FAILED";
    constructor(readonly failures: { target: string; message: string }[]) {
        super(`Harness cleanup failed for ${failures.length} item(s): ${failures.map(f => f.target).join(", ")}. Schemas listed may still exist and must be dropped by hand.`);
        this.name = "HarnessCleanupError";
    }
}
const MAX_SCHOOLS_WITHOUT_FLAG = 500;
const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : null;

const HARNESS_SCHEMA = /^harness_s2_[0-9a-f]{8}_[0-9]{4}$/;

export async function runHarness(o: HarnessOptions) {
    // 1. Identity checks first: no connection, no import of the app's pools, nothing touched until all of these pass.
    const target = assertDisposableTarget(o.databaseUrl, { confirmDatabase: o.confirmDatabase, requireConfirm: true });
    assertSameDisposableTarget(o.databaseUrl, process.env.DATABASE_URL);
    if (o.schools > 9_999) throw new Error("--schools must be at most 9999 (schema names carry a 4-digit index)");
    for (const [k, v] of Object.entries({ schools: o.schools, studentsPerSchool: o.studentsPerSchool, concurrency: o.concurrency, runs: o.runs, schoolTimeoutMs: o.schoolTimeoutMs, deadlineMs: o.deadlineMs }))
        if (!Number.isInteger(v) || v < 1) throw new Error(`--${k} must be a whole number of at least 1`);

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
    try { await admin.end(); } catch (e) { cleanupFailures.push({ target: "(admin pool)", message: (e as Error).message }); }
    try { const { disconnectPrisma } = await import("../src/infrastructure/database/prisma/prisma.client"); await disconnectPrisma(); } catch { /* never imported or already closed: not a harness resource */ }

    for (const f of cleanupFailures) console.error(`cleanup failed for ${f.target}: ${f.message}`);
    if (failed) {                                                         // the original error always wins; cleanup problems ride along
        if (cleanupFailures.length && failure && typeof failure === "object") { try { (failure as { cleanupFailures?: unknown }).cleanupFailures = cleanupFailures; } catch { /* frozen error object: already logged above */ } }
        throw failure;
    }
    if (cleanupFailures.length) throw new HarnessCleanupError(cleanupFailures);
    return result!;

    async function measure() {
        const confirmed = (await admin.query("SELECT current_database() AS db")).rows[0].db;     // a read-only identity check before any schema operation
        if (confirmed !== target.database) throw new Error("Refusing to continue: the connected database is not the confirmed one.");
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
                await c.query(`INSERT INTO "Student"(id, "firstName", "lastName", "branchId", "isActive", "graduatedAt", "graduatedTermId", "updatedAt")
                               SELECT gen_random_uuid()::text, 'Synthetic', 'S' || g, 'b-${schema}', (g % 10 <> 0), CASE WHEN g % 20 = 0 THEN now() END, CASE WHEN g % 20 = 0 THEN 'synthetic-term' END, now()
                               FROM generate_series(1, $1) g`, [o.studentsPerSchool]);
                await c.query(`ANALYZE "${schema}"."Student"`);                    // this table only: a bare ANALYZE would scan every schema in the database
            } finally { try { await c.query("RESET search_path"); } catch { /* released below */ } c.release(); }
        }
        const provisionMs = Date.now() - t0;

        const sizes = (await admin.query(
            `SELECT pg_total_relation_size(format('%I.%I', $1::text, 'Student')::regclass)::float8 AS student_bytes,
                    (SELECT sum(pg_total_relation_size(c.oid))::float8 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r') AS schema_bytes`, [owned[0]])).rows[0];

        const candidates = owned.map(schema => ({ id: schema.replace("harness_s2_", "hid-"), schemaName: schema, provisioned: true }));
        const aggregator = new TenantAggregator({
            population: { listCandidates: async () => candidates, stillUnchanged: async cs => new Set(cs.map(c => c.id)) },
            runner: new PrismaTenantReadRunner((fn, options) => withTenantTransaction(fn, options)),
            pressure: tenantPoolPressureProbe,
            log: { schoolUnreadable: () => undefined, summary: () => undefined },
            config: { maxConcurrency: o.concurrency, perSchoolTimeoutMs: o.schoolTimeoutMs, requestDeadlineMs: o.deadlineMs },
        });
        const spec = { metricKeys: ["students", "branches"] as const, read: async (s: { run<T>(f: (db: any) => Promise<T>): Promise<T> }) =>
            ({ students: await s.run(db => db.student.count({ where: ACTIVE_STUDENT_WHERE })), branches: await s.run(db => db.branch.count()) }) };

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
        try {
            for (let r = 0; r < o.runs; r++) {
                const s = Date.now();
                try {
                    const res = await aggregator.aggregate(spec);
                    const ms = Date.now() - s; latencies.push(ms);
                    perRun.push({ run: r, ms, complete: res.coverage.complete, read: res.coverage.readSchools, unreadable: res.coverage.unreadableSchools, byReason: res.coverage.unreadableByReason, peakConcurrent: res.diagnostics.peakConcurrent, pressureLimitedLaunches: res.diagnostics.pressureLimitedLaunches, deadlineReached: res.diagnostics.deadlineReached, students: res.observed.students });
                } catch (e) { unavailable++; const ms = Date.now() - s; latencies.push(ms); perRun.push({ run: r, ms, error: (e as { code?: string }).code ?? "error" }); }
            }
        } finally {
            clearInterval(sampler);          // always: a failed run must not leave a live timer (and so a live process) behind
        }
        const sorted = [...latencies].sort((a, b) => a - b);
        const poolSettings = getDatabasePoolMetrics().tenant;

        return {
            label: "SYNTHETIC MEASUREMENT. Not production data. Not a D15 verdict: no target population has been set.",
            runId, generatedAt: new Date().toISOString(),
            inputs: { schools: o.schools, studentsPerSchool: o.studentsPerSchool, concurrencyRequested: o.concurrency, runs: o.runs, schoolTimeoutMs: o.schoolTimeoutMs, deadlineMs: o.deadlineMs },
            environment: { node: process.version, platform: `${os.platform()} ${os.arch()}`, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemGb: Math.round(os.totalmem() / 1e9 * 10) / 10,
                           pool: { maxTenantPools: poolSettings.maxPools, maxConnectionsPerPool: poolSettings.connections.maxPerPool, maxCachedClients: poolSettings.maxCachedClients }, database: "disposable test database (name withheld)" },
            data: { provisionMs, studentRowsPerSchool: o.studentsPerSchool, studentTableBytes: sizes.student_bytes, schemaBytes: sizes.schema_bytes, note: "one table scaled; other tenant tables empty" },
            latencyMs: { n: sorted.length, min: sorted[0] ?? null, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99), max: sorted[sorted.length - 1] ?? null, all: latencies },
            poolPressure: samples, unavailableRuns: unavailable, perRun,
            confidence: `Single process, single database host, ${o.runs} sequential runs, no concurrent school traffic and no control group. p99 over ${o.runs} runs is not meaningful below ~100 runs. Say nothing about production capacity from this.`,
        };
    }
}

const arg = (name: string, fallback: number) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? Number(process.argv[i + 1]) : fallback; };
if (require.main === module) {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) { console.error("TEST_DATABASE_URL is required (an approved disposable test database on this machine, see the header of this script)."); process.exit(2); }
    const schools = arg("schools", 10);
    if (schools > MAX_SCHOOLS_WITHOUT_FLAG && !process.argv.includes("--allow-large")) { console.error(`--schools above ${MAX_SCHOOLS_WITHOUT_FLAG} needs --allow-large`); process.exit(2); }
    const ci = process.argv.indexOf("--confirm-database");
    runHarness({ databaseUrl: url, confirmDatabase: ci > -1 ? String(process.argv[ci + 1] ?? "") : "", schools, studentsPerSchool: arg("students", 500), concurrency: arg("concurrency", 2), runs: arg("runs", 10), schoolTimeoutMs: arg("school-timeout-ms", 2_000), deadlineMs: arg("deadline-ms", 5_000) })
        .then(out => { const json = JSON.stringify(out, null, 2); const f = process.argv.indexOf("--out"); if (f > -1) writeFileSync(process.argv[f + 1], json); else console.log(json); })
        .catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}

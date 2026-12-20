/*
|--------------------------------------------------------------------------
| TENANT AGGREGATION EVIDENCE HARNESS (R5.2.2 / S2). A script, NOT an HTTP endpoint.
|
| Provisions N synthetic tenant schemas in a DISPOSABLE TEST database, runs the TenantAggregator against them R times,
| and prints raw measurements as JSON. It then drops every schema it created.
|
| SAFETY
|  - Needs TEST_DATABASE_URL, and the database name must contain "test". Anything else is refused. It never reads DATABASE_URL.
|  - It only ever touches schemas named harness_s2_<runId>_<n> that it created itself, and labels them SYNTHETIC (COMMENT ON SCHEMA).
|  - It writes nothing to the public schema and never calls production, staging or any other live database.
|
| USAGE (from apps/api; the target population is NOT set by the owner yet, so N is whatever you pass):
|   TEST_DATABASE_URL=postgresql://.../schoolos_test npx tsx scripts/tenant-aggregation-harness.ts \
|       --schools 50 --students 2000 --concurrency 3 --runs 30 --school-timeout-ms 2000 --deadline-ms 5000 [--out result.json]
|
| This produces MEASUREMENTS. It does not decide D15 pass/fail; the harness prints no verdict.
|--------------------------------------------------------------------------
*/
import { Pool } from "pg";
import os from "os";
import { randomBytes } from "crypto";
import { readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

export interface HarnessOptions {
    schools: number; studentsPerSchool: number; concurrency: number; runs: number;
    schoolTimeoutMs: number; deadlineMs: number; sampleEveryMs?: number; databaseUrl: string;
}
const MAX_SCHOOLS_WITHOUT_FLAG = 500;
const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : null;

function assertSafe(url: string): void {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
    if (!/test/i.test(name)) throw new Error(`Refusing to run: database "${name}" must contain the word "test". The harness creates and drops schemas.`);
}

export async function runHarness(o: HarnessOptions) {
    assertSafe(o.databaseUrl);
    for (const [k, v] of Object.entries({ schools: o.schools, studentsPerSchool: o.studentsPerSchool, concurrency: o.concurrency, runs: o.runs, schoolTimeoutMs: o.schoolTimeoutMs, deadlineMs: o.deadlineMs }))
        if (!Number.isInteger(v) || v < 1) throw new Error(`--${k} must be a whole number of at least 1`);

    process.env.DATABASE_URL = o.databaseUrl;                         // the app's pools must point at the TEST database, never anything else
    const { getDatabasePoolMetrics, withTenantTransaction, disconnectPrisma } = await import("../src/infrastructure/database/prisma/prisma.client");
    const { TenantAggregator } = await import("../src/modules/analytics/tenant-aggregation/tenant-aggregator");
    const { PrismaTenantReadRunner } = await import("../src/modules/analytics/tenant-aggregation/prisma-tenant-read.runner");
    const { tenantPoolPressureProbe } = await import("../src/modules/analytics/tenant-aggregation/create-tenant-aggregator");
    const { ACTIVE_STUDENT_WHERE } = await import("../src/modules/students/domain/student-eligibility");

    const runId = randomBytes(4).toString("hex");
    const admin = new Pool({ connectionString: o.databaseUrl, max: 2 });
    const created: string[] = [];
    const migrationsDir = join(process.cwd(), "prisma", "tenant-migrations");
    const migrations = readdirSync(migrationsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort().map(n => readFileSync(join(migrationsDir, n, "migration.sql"), "utf8"));

    try {
        const t0 = Date.now();
        for (let i = 0; i < o.schools; i++) {
            const schema = `harness_s2_${runId}_${String(i).padStart(4, "0")}`;
            created.push(schema);
            const c = await admin.connect();
            try {
                await c.query(`CREATE SCHEMA "${schema}"`);
                await c.query(`COMMENT ON SCHEMA "${schema}" IS 'SYNTHETIC: tenant-aggregation harness run ${runId}; safe to drop'`);
                await c.query(`SET search_path TO "${schema}"`);
                for (const sql of migrations) await c.query(sql);
                await c.query(`INSERT INTO "Branch"(id, name, code, "isMain", "updatedAt") VALUES ('b-${schema}', 'Synthetic Main', 'SYN', true, now())`);
                await c.query(`INSERT INTO "Student"(id, "firstName", "lastName", "branchId", "isActive", "graduatedAt", "graduatedTermId", "updatedAt")
                               SELECT gen_random_uuid()::text, 'Synthetic', 'S' || g, 'b-${schema}', (g % 10 <> 0), CASE WHEN g % 20 = 0 THEN now() END, CASE WHEN g % 20 = 0 THEN 'synthetic-term' END, now()
                               FROM generate_series(1, $1) g`, [o.studentsPerSchool]);
                await c.query("ANALYZE");
            } finally { try { await c.query("RESET search_path"); } catch { /* released below */ } c.release(); }
        }
        const provisionMs = Date.now() - t0;

        const sizes = (await admin.query(
            `SELECT pg_total_relation_size(format('%I.%I', $1::text, 'Student')::regclass)::float8 AS student_bytes,
                    (SELECT sum(pg_total_relation_size(c.oid))::float8 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r') AS schema_bytes`, [created[0]])).rows[0];

        const candidates = created.map(schema => ({ id: schema.replace("harness_s2_", "hid-"), schemaName: schema, provisioned: true }));
        const failedIds: string[] = [];
        const aggregator = new TenantAggregator({
            population: { listCandidates: async () => candidates, stillUnchanged: async cs => new Set(cs.map(c => c.id)) },
            runner: new PrismaTenantReadRunner((fn, options) => withTenantTransaction(fn, options)),
            pressure: tenantPoolPressureProbe,
            log: { schoolUnreadable: e => failedIds.push(e.reason), summary: () => undefined },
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
    } finally {
        for (const s of created) { try { await admin.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`); } catch (e) { console.error(`cleanup failed for ${s}:`, (e as Error).message); } }
        await admin.end();
        const { disconnectPrisma: d } = await import("../src/infrastructure/database/prisma/prisma.client");
        await d();
    }
}

const arg = (name: string, fallback: number) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? Number(process.argv[i + 1]) : fallback; };
if (require.main === module) {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) { console.error("TEST_DATABASE_URL is required (a disposable database whose name contains \"test\")."); process.exit(2); }
    const schools = arg("schools", 10);
    if (schools > MAX_SCHOOLS_WITHOUT_FLAG && !process.argv.includes("--allow-large")) { console.error(`--schools above ${MAX_SCHOOLS_WITHOUT_FLAG} needs --allow-large`); process.exit(2); }
    runHarness({ databaseUrl: url, schools, studentsPerSchool: arg("students", 500), concurrency: arg("concurrency", 2), runs: arg("runs", 10), schoolTimeoutMs: arg("school-timeout-ms", 2_000), deadlineMs: arg("deadline-ms", 5_000) })
        .then(out => { const json = JSON.stringify(out, null, 2); const f = process.argv.indexOf("--out"); if (f > -1) writeFileSync(process.argv[f + 1], json); else console.log(json); })
        .catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}

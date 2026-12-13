/*
| R0.6 LOAD TEST: the bounded all-school sweep against the pre-R0.6 sequential loop, on real PostgreSQL and real Redis/BullMQ.
|
|   TEST_DATABASE_URL=postgresql://.../schoolos_test  npm run load:sweep      (SWEEP_LOAD_SCHOOLS=40 SWEEP_LOAD_REPEATS=3 are the defaults)
|
| What is real: N tenant schemas (every tenant table, built from the tenant migrations), their public."School" rows, the real keyset query, the real
| tenant pool manager (R0.5 limits), the real ledger-integrity per-school check, a real BullMQ queue + worker for the "other queue" probe.
| What is shaped: the per-school work of the profile "heavy" adds a real database wait (pg_sleep) inside the school's own tenant connection to stand in
| for a school with a lot of data; the profile "one stuck school" makes one school hold its connection for a long time. Both are stated in the output.
| The baseline is the loop the sweeps had before R0.6 (every school read in memory, one after the other), calling the SAME per-school function.
| This is a SANDBOX profile of the design, NOT production capacity. Refuses to run unless the database name contains "test". Writes JSON evidence.
*/
import { randomBytes } from "crypto";
import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import os from "os";
import { monitorEventLoopDelay } from "perf_hooks";

const SCHOOLS = parseInt(process.env.SWEEP_LOAD_SCHOOLS ?? "40", 10);
const REPEATS = parseInt(process.env.SWEEP_LOAD_REPEATS ?? "3", 10);
const HEAVY_MS = parseInt(process.env.SWEEP_LOAD_HEAVY_MS ?? "100", 10);
const STUCK_MS = parseInt(process.env.SWEEP_LOAD_STUCK_MS ?? "6000", 10);
const CANARY_EVERY_MS = 100;
const APP = `r06load-${process.pid}`;
process.env.DB_APPLICATION_NAME = APP;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const pct = (xs: number[], p: number) => xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(p / 100 * xs.length) - 1)] : 0;
const median = (xs: number[]) => pct(xs, 50);
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

type Mode = "sequential" | "bounded";
interface RunResult {
    profile: string; mode: Mode; repeat: number; schools: number; durationMs: number; timeToLastHealthyMs: number;
    peakConcurrentSchools: number; peakTenantPools: number; peakPgTenantConnections: number; peakPgPublicConnections: number;
    peakRssMb: number; peakHeapMb: number; eventLoopDelayP99Ms: number; eventLoopDelayMaxMs: number;
    canary: { jobs: number; p50Ms: number; p95Ms: number; maxMs: number };
}

async function main() {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL is required");
    const dbName = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
    if (!/test/i.test(dbName)) throw new Error(`Refusing to run: database "${dbName}" must contain "test"`);

    const { Pool } = await import("pg");
    const { Redis } = await import("ioredis");
    const { Queue, Worker } = await import("bullmq");
    const { createTestSchool } = await import("../../tests/helpers/test-database");
    const { RESERVED, sid, LOW } = await import("../../tests/helpers/sweep-world");
    const { prisma, getTenantClient, getDatabasePoolMetrics, disconnectPrisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
    const { TenantContext } = await import("../../src/infrastructure/database/prisma/tenant.context");
    const { container, initContainer } = await import("../../src/container");
    const { runSchoolSweep } = await import("../../src/infrastructure/jobs/sweep/school-sweep");
    const { SweepGate } = await import("../../src/infrastructure/jobs/sweep/sweep-gate");
    const { env } = await import("../../src/config/env");
    const S = await import("../../src/infrastructure/jobs/sweep/sweep-settings");
    initContainer();

    const K = S.DEFAULT_SWEEP_TENANT_CONCURRENCY, PAGE = S.DEFAULT_SWEEP_PAGE_SIZE;
    const maxTenantPools = (env as any).db?.maxTenantPools ?? getDatabasePoolMetrics().tenant.maxPools;
    const ledgerCheck = container.resolve<any>("runLedgerIntegrityCheckUseCase");
    const realRepo = container.resolve<any>("schoolRepository");
    const admin = new Pool({ connectionString: url, max: 2 });

    // ── Build N real schools ────────────────────────────────────────────────────────────────────────────────────────────────────────────
    console.log(`Building ${SCHOOLS} real tenant schemas ...`);
    const t0 = Date.now();
    const made: Array<{ id: string; schemaName: string }> = [];
    for (let i = 1; i <= SCHOOLS; i++) {
        const s = await createTestSchool();
        const id = sid(i * 0x10);
        await prisma.school.create({ data: { id, name: `Load ${i}`, subdomain: `load-${randomBytes(4).toString("hex")}-${i}`, email: `load-${i}-${randomBytes(3).toString("hex")}@school.test`, schemaName: s.schemaName, schemaProvisionedAt: new Date(), isActive: true } as any });
        made.push({ id, schemaName: s.schemaName });
    }
    console.log(`  built in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const high = sid((SCHOOLS + 1) * 0x10);
    const windowed = { async findSweepPage(p: { after?: string; limit: number }) {
        const rows = await realRepo.findSweepPage({ after: p.after && p.after > LOW ? p.after : LOW, limit: p.limit });
        return rows.filter((r: any) => r.id <= high);
    } };
    const stuckId = made[Math.floor(SCHOOLS / 2)].id;

    // ── The "other queue" probe: a real BullMQ queue + worker whose job does a tenant query, like the other tenant jobs do ─────────────────
    const prefix = `r06load-${process.pid}`;
    const mk = () => new Redis({ host: process.env.REDIS_HOST ?? "localhost", port: parseInt(process.env.REDIS_PORT ?? "6379", 10), maxRetriesPerRequest: null });
    const qc = mk(), wc = mk();
    const canaryQueue = new Queue("canary", { connection: qc, prefix });
    let canaryLatencies: number[] = [];
    const probeSchool = made[0];
    const canaryWorker = new Worker("canary", async () => {
        await TenantContext.run({ tenantSchema: probeSchool.schemaName, schoolId: probeSchool.id }, async () => { await (getTenantClient() as any).$queryRawUnsafe("select 1"); });
    }, { connection: wc, prefix, concurrency: 1 });
    canaryWorker.on("completed", job => { if (job.finishedOn) canaryLatencies.push(job.finishedOn - job.timestamp); });
    await canaryWorker.waitUntilReady();

    // ── The per-school work (the same function for both modes) ──────────────────────────────────────────────────────────────────────────
    const work = (profile: string) => async (school: { id: string; schemaName: string }) => {
        await ledgerCheck.execute();
        const extra = profile === "heavy" ? HEAVY_MS : profile === "one-stuck" ? (school.id === stuckId ? STUCK_MS : HEAVY_MS) : 0;
        if (extra) await (getTenantClient() as any).$queryRawUnsafe(`select pg_sleep(${extra / 1000})::text`);
    };

    async function run(profile: string, mode: Mode, repeat: number): Promise<RunResult> {
        S.resetSweepRuntimeForTests();
        const gate = new SweepGate(K);
        const fn = work(profile);
        const loop = monitorEventLoopDelay({ resolution: 5 }); loop.enable();
        const peak = { active: 0, pools: 0, pgTenant: 0, pgPublic: 0, rss: 0, heap: 0 };
        let active = 0, lastHealthy = 0, sampling = true;
        canaryLatencies = [];
        const sampler = (async () => {
            while (sampling) {
                const m = getDatabasePoolMetrics();
                peak.pools = Math.max(peak.pools, m.tenant.pools);
                const mem = process.memoryUsage(); peak.rss = Math.max(peak.rss, mem.rss); peak.heap = Math.max(peak.heap, mem.heapUsed);
                const rows: any[] = (await admin.query(`SELECT application_name n, count(*)::int c FROM pg_stat_activity WHERE application_name LIKE $1 GROUP BY 1`, [`${APP}:%`])).rows;
                for (const r of rows) { if (r.n.endsWith(":tenant")) peak.pgTenant = Math.max(peak.pgTenant, r.c); else peak.pgPublic = Math.max(peak.pgPublic, r.c); }
                await sleep(10);
            }
        })();
        let canaryOn = true;
        const canary = (async () => { while (canaryOn) { await canaryQueue.add("c", {}, { removeOnComplete: true }); await sleep(CANARY_EVERY_MS); } })();
        await sleep(300);                                     // let the probe settle before the sweep starts
        canaryLatencies = [];

        const one = async (school: any) => {
            active++; peak.active = Math.max(peak.active, active);
            try { await TenantContext.run({ tenantSchema: school.schemaName, schoolId: school.id }, () => fn(school)); }
            finally { active--; if (school.id !== stuckId || profile !== "one-stuck") lastHealthy = Date.now(); }
        };
        const start = Date.now();
        if (mode === "sequential") {
            // the pre-R0.6 loop: every school in memory at once, one after the other, a failure never stops the rest
            const all = (await admin.query(`SELECT id, name, "schemaName" FROM public."School" WHERE "isActive" = true AND "schemaProvisionedAt" IS NOT NULL AND "schemaName" IS NOT NULL AND id > $1 AND id <= $2 ORDER BY id`, [LOW, high])).rows;
            let failed = 0;
            for (const school of all) { try { await one({ id: school.id, schemaName: school.schemaName }); } catch { failed++; } }
            if (failed) throw new Error(`${failed} schools failed in the sequential baseline`);
        } else {
            const report = await runSchoolSweep({ sweep: "load-test", source: windowed as any, gate, pageSize: PAGE, log: () => {}, runSchool: (school) => one(school) });
            if (report.failed) throw new Error(`${report.failed} schools failed in the load test: ${JSON.stringify(report.failures.slice(0, 2))}`);
            peak.active = Math.max(peak.active, gate.snapshot().peak);
        }
        const durationMs = Date.now() - start;
        const toLastHealthy = lastHealthy - start;
        sampling = false; canaryOn = false; loop.disable(); await sampler; await canary;
        await sleep(400);                                     // let the probe's last jobs finish
        const lat = [...canaryLatencies];
        return {
            profile, mode, repeat, schools: SCHOOLS, durationMs, timeToLastHealthyMs: toLastHealthy,
            peakConcurrentSchools: peak.active, peakTenantPools: peak.pools, peakPgTenantConnections: peak.pgTenant, peakPgPublicConnections: peak.pgPublic,
            peakRssMb: round(peak.rss / 2 ** 20), peakHeapMb: round(peak.heap / 2 ** 20),
            eventLoopDelayP99Ms: round(loop.percentile(99) / 1e6), eventLoopDelayMaxMs: round(loop.max / 1e6),
            canary: { jobs: lat.length, p50Ms: pct(lat, 50), p95Ms: pct(lat, 95), maxMs: Math.max(0, ...lat) },
        };
    }

    // idle reference for the probe
    const idle = await (async () => { canaryLatencies = []; let on = true; const t = (async () => { while (on) { await canaryQueue.add("c", {}, { removeOnComplete: true }); await sleep(CANARY_EVERY_MS); } })(); await sleep(3000); on = false; await t; await sleep(300); return { jobs: canaryLatencies.length, p50Ms: pct(canaryLatencies, 50), p95Ms: pct(canaryLatencies, 95), maxMs: Math.max(0, ...canaryLatencies) }; })();
    console.log(`Other-queue probe while idle: ${JSON.stringify(idle)}`);

    const plan: Array<[string, number]> = [["light", REPEATS], ["heavy", REPEATS], ["one-stuck", 1]];
    const results: RunResult[] = [];
    await run("light", "bounded", 0);                         // warm-up (pools, plans), not recorded
    for (const [profile, repeats] of plan) {
        for (let r = 1; r <= repeats; r++) for (const mode of ["sequential", "bounded"] as Mode[]) {
            const res = await run(profile, mode, r); results.push(res);
            console.log(`  ${profile.padEnd(9)} ${mode.padEnd(10)} #${r}: ${String(res.durationMs).padStart(6)} ms, last healthy ${String(res.timeToLastHealthyMs).padStart(6)} ms, peak schools ${res.peakConcurrentSchools}, pools ${res.peakTenantPools}, pg tenant conns ${res.peakPgTenantConnections}, probe p95 ${res.canary.p95Ms} ms`);
        }
    }

    // ── Summary: median per profile and mode ─────────────────────────────────────────────────────────────────────────────────────────────
    const summary: any[] = [];
    for (const [profile] of plan) for (const mode of ["sequential", "bounded"] as Mode[]) {
        const rs = results.filter(r => r.profile === profile && r.mode === mode); if (!rs.length) continue;
        const col = (f: (r: RunResult) => number) => rs.map(f);
        summary.push({
            profile, mode, runs: rs.length,
            durationMsMedian: median(col(r => r.durationMs)), durationMsMin: Math.min(...col(r => r.durationMs)), durationMsMax: Math.max(...col(r => r.durationMs)),
            timeToLastHealthyMsMedian: median(col(r => r.timeToLastHealthyMs)),
            peakConcurrentSchools: Math.max(...col(r => r.peakConcurrentSchools)), peakTenantPools: Math.max(...col(r => r.peakTenantPools)),
            peakPgTenantConnections: Math.max(...col(r => r.peakPgTenantConnections)), peakPgPublicConnections: Math.max(...col(r => r.peakPgPublicConnections)),
            peakRssMb: Math.max(...col(r => r.peakRssMb)), peakHeapMb: Math.max(...col(r => r.peakHeapMb)),
            eventLoopDelayP99Ms: Math.max(...col(r => r.eventLoopDelayP99Ms)), eventLoopDelayMaxMs: Math.max(...col(r => r.eventLoopDelayMaxMs)),
            probeP50Ms: median(col(r => r.canary.p50Ms)), probeP95Ms: Math.max(...col(r => r.canary.p95Ms)), probeMaxMs: Math.max(...col(r => r.canary.maxMs)),
        });
    }
    const evidence = {
        generatedAt: new Date().toISOString(),
        note: "Sandbox profile of the R0.6 design. NOT production capacity. Heavy/one-stuck add a real pg_sleep inside each school's own tenant connection.",
        command: `TEST_DATABASE_URL=... SWEEP_LOAD_SCHOOLS=${SCHOOLS} SWEEP_LOAD_REPEATS=${REPEATS} npm run load:sweep -w apps/api`,
        profile: { schools: SCHOOLS, tenantSchemaTables: "every tenant table (tenant migrations)", perSchoolWork: "real ledger-integrity check", heavyExtraMs: HEAVY_MS, stuckSchoolMs: STUCK_MS, stuckSchoolPosition: `${Math.floor(SCHOOLS / 2) + 1} of ${SCHOOLS}`, probe: `BullMQ job (concurrency 1) every ${CANARY_EVERY_MS} ms doing one tenant query` },
        settings: { sweepTenantConcurrencyK: K, sweepPageSize: PAGE, maxTenantPools, warmup: "one bounded run before measuring" },
        environment: { node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemGb: round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.release()}`, postgres: (await admin.query("show server_version")).rows[0].server_version, redis: (await qc.info("server")).match(/redis_version:(\S+)/)?.[1] },
        idleProbe: idle, summary, runs: results,
    };
    mkdirSync(join(process.cwd(), "..", "..", "docs", "backend", "evidence"), { recursive: true });
    const out = join(process.cwd(), "..", "..", "docs", "backend", "evidence", "r0.6-sweep-load-test.json");
    writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
    console.log(`Evidence written to ${out}`);

    // ── Cleanup (everything this script created) ─────────────────────────────────────────────────────────────────────────────────────────
    await canaryWorker.close(); await canaryQueue.close(); qc.disconnect(); wc.disconnect();
    await disconnectPrisma();
    for (const s of made) await admin.query(`DROP SCHEMA IF EXISTS "${s.schemaName}" CASCADE`);
    await admin.query(`DELETE FROM public."School" WHERE id > $1 AND id <= $2`, [LOW, high]);
    await admin.end();
}

main().then(() => process.exit(0), async (e) => {
    console.error(e);
    // a failed run must not leave its schools behind
    try {
        const { Pool } = await import("pg");
        const p = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
        const { RESERVED } = await import("../../tests/helpers/sweep-world");
        const rows = (await p.query(`SELECT "schemaName" n FROM public."School" WHERE id LIKE $1 AND name LIKE 'Load %'`, [`${RESERVED}%`])).rows;
        for (const r of rows) await p.query(`DROP SCHEMA IF EXISTS "${r.n}" CASCADE`);
        await p.query(`DELETE FROM public."School" WHERE id LIKE $1 AND name LIKE 'Load %'`, [`${RESERVED}%`]);
        await p.end();
    } catch (c) { console.error("cleanup failed", c); }
    process.exit(1);
});

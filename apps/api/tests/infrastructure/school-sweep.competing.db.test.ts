/* R0.6 (re-review point 2) — do the sweeps starve the OTHER tenant jobs? Real PostgreSQL, real Redis/BullMQ, real tenant pool manager.

   The claim being tested (docs/backend/ALL_SCHOOL_JOBS_R0_6.md, sections 2 and 8): while all three sweeps overlap, tenant jobs of the other queues that run at the
   same time keep getting tenant pools and connections, at the worker manifest's pool limit. It is NOT a production capacity claim.

   What runs here is production code and production limits:
     * the three real sweep processors (automation, audit-outbox, ledger-integrity) over real tenant schemas, through the shared gate, K = 4 (the default);
     * the real tenant pool manager at the WORKER manifest's limit: 16 tenant pools x 5 connections (config/db-connection-budget.json), not the API group's 10;
     * real BullMQ queues and workers that stand in for the other queues of the worker process, with the SAME concurrency shape the worker code declares:
       notification 5 + ten queues at 1 = 15 jobs at once. (Provisioning, 2 more jobs, builds its schema through its own plain pools, outside the managed tenant pools,
       so it cannot compete for them; school-sweep.test.ts pins this arithmetic against the worker files.)
   Each competing job works inside ITS OWN school's tenant context and holds a tenant connection for the length of a short query loop, so 15 jobs need 15 different
   tenant pools at once, and with up to K = 4 sweep schools that is 19 against a limit of 16: the pool limit is genuinely contended.
   Two phases run the same competing load: first alone (baseline), then with the three sweeps overlapping. Nothing is shaped except the jobs' own work (a pg_sleep loop).
   Needs TEST_DATABASE_URL and Redis (both in CI, where a missing one FAILS the run instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Redis } from "ioredis";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { workerArithmetic } from "../helpers/worker-inventory";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R0.6 integration tests must not be skipped there");

// Must be set before anything imports the database client
const APP = `r06c-${process.pid}-${Date.now() % 100000}`;
process.env.DB_APPLICATION_NAME = APP;
const manifest = JSON.parse(readFileSync(join(process.cwd(), "config", "db-connection-budget.json"), "utf8"));
const WORKER_GROUP = manifest.groups.find((g: any) => g.kind === "worker");
process.env.DB_TENANT_POOL_MAX_TENANTS = String(WORKER_GROUP.maxTenantPools);      // 16: the limit the worker process really runs with
process.env.DB_TENANT_POOL_CONNECTIONS = String(WORKER_GROUP.tenantPoolMax);       // 5

const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = parseInt(process.env.REDIS_PORT ?? "6379", 10);
const PREFIX = `r06c-${process.pid}-${Date.now() % 100000}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 60_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(20); } assert.fail(`timed out waiting for ${what}`); };
const pct = (xs: number[], p: number) => xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(p / 100 * xs.length) - 1)] : 0;

/** The other queues of the worker process that work inside tenant schools, with the concurrency their workers declare. */
const COMPETING_QUEUES: Array<[string, number]> = [
    ["notification", 5], ["billing", 1], ["class-pdf", 1], ["webhook-retry", 1], ["payment-reconciliation", 1], ["event-reminders", 1], ["school-lifecycle", 1], ["term-lifecycle", 1], ["recurring-expenses", 1],
    ["analytics-refresh", 1], ["report-document", 1],
];
const COMPETING_AT_ONCE = COMPETING_QUEUES.reduce((n, [, c]) => n + c, 0);            // 15
const ROUNDS = 4;                                                                      // jobs per concurrency slot, so every queue has a backlog for the whole phase
const QUERIES_PER_JOB = 8, QUERY_MS = 40, STUCK_MS = 6_000;                                              // about 0.35 s of work per job

interface PhaseResult {
    jobs: number; completed: number; failed: number; errors: string[];
    handlerMs: { p50: number; p95: number; max: number }; endToEndMs: { p50: number; p95: number; max: number };
    peakCompeting: number; peakCompetingDuringSweeps: number;
    capacityTimeoutsDelta: number; acquisitionTimeoutsDelta: number; capacityWaitsDelta: number; capacityWaitMsMax: number;
    peakPools: number; peakPgTenant: number; peakPgPublic: number; wallMs: number;
    sweeps?: { windowMs: number; gatePeak: number; maxGateActive: number; maxGateWaiting: number; competingJobsRunningDuringSweeps: number; reports: any[]; settled: Array<{ ok: boolean; name?: string }> };
}

describe("R0.6: competing tenant jobs while all three sweeps overlap (real PostgreSQL + Redis, worker pool limits)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: import("../helpers/sweep-world").SweepWorld;
    let sw: typeof import("../helpers/sweep-world");
    let th: typeof import("../helpers/test-database");
    let P: typeof import("../../src/infrastructure/jobs/sweep/sweep-processors");
    let S: typeof import("../../src/infrastructure/jobs/sweep/sweep-settings");
    let L: typeof import("../../src/infrastructure/jobs/lifecycle/resource-registry");
    let conf: typeof import("../../src/config/env");
    let pg: typeof import("../../src/infrastructure/database/prisma/prisma.client");
    let tenant: typeof import("../../src/infrastructure/database/prisma/tenant.context");
    let connection: Redis;
    let registry: InstanceType<typeof L.JobResourceRegistry>;
    const competitors: Array<{ id: string; schemaName: string; drop: () => Promise<void> }> = [];
    const K = 4;

    before(async () => {
        sw = await import("../helpers/sweep-world");
        th = await import("../helpers/test-database");
        P = await import("../../src/infrastructure/jobs/sweep/sweep-processors");
        S = await import("../../src/infrastructure/jobs/sweep/sweep-settings");
        L = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        conf = await import("../../src/config/env");
        pg = await import("../../src/infrastructure/database/prisma/prisma.client");
        tenant = await import("../../src/infrastructure/database/prisma/tenant.context");
        connection = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null }); connection.on("error", () => {});
        registry = new L.JobResourceRegistry();

        // The sweeps' schools: their own window of ids (test files run in parallel against one database)
        w = await sw.buildSweepWorld({ healthy: 6, outboxRowsPerSchool: 2, idWindow: 1 });
        await sw.useSchoolRepository(w.windowed(w.sid(0x80)));
        // The competing jobs' schools: real schemas, one per job that can run at the same time. They are not registered as schools, so the sweeps never walk them.
        for (let i = 0; i < COMPETING_AT_ONCE; i++) { const s = await th.createTestSchool(); competitors.push({ id: `competitor-${i}`, schemaName: s.schemaName, drop: () => s.drop() }); }
        S.resetSweepRuntimeForTests(); (conf.env as any).sweep.tenantConcurrency = K; (conf.env as any).sweep.pageSize = 2;
    });
    after(async () => {
        await registry?.closeAll({ force: false, perCloseTimeoutMs: 3000 });
        const keys = await connection.keys(`${PREFIX}:*`).catch(() => [] as string[]);
        if (keys.length) await connection.del(...keys).catch(() => undefined);
        connection?.disconnect();
        await w?.cleanup();
        for (const c of competitors) await c.drop().catch(() => undefined);
        await L.jobResources.closeAll({ force: false, perCloseTimeoutMs: 3000 });
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        redisConnection.disconnect();
        await pg.disconnectPrisma();
    });

    /** Runs the competing load once: alone, with the three real sweeps overlapping it, or with K sweep schools deliberately stuck (see the second test). */
    async function phase(label: string, mode: "alone" | "sweeps" | "stuck"): Promise<PhaseResult> {
        const withSweeps = mode !== "alone";
        const m0 = pg.getDatabasePoolMetrics().tenant;
        const c0 = { timeouts: m0.counters.capacityTimeouts, waits: m0.counters.capacityWaits, acq: m0.acquisition.timeouts };

        const total = COMPETING_AT_ONCE * ROUNDS;
        const timings: Array<{ enqueuedAt: number; startedAt: number; finishedAt: number }> = [];
        const errors: string[] = [];
        let competing = 0, peakCompeting = 0, peakDuring = 0, sweepsOn = false, finished = 0, nextIndex = 0;

        // One real queue and worker per competing queue, at that queue's real concurrency (names carry the phase so the two phases never share jobs)
        const queues: Array<{ q: any; n: number }> = [];
        for (const [name, concurrency] of COMPETING_QUEUES) {
            const qn = `c-${label}-${name}`;
            queues.push({ n: concurrency * ROUNDS, q: registry.createQueue(qn, { connection: connection as any, prefix: PREFIX, defaultJobOptions: { removeOnComplete: true, removeOnFail: true } }) });
            const worker = registry.createWorker(qn, async (job: any) => {
                const school = competitors[job.data.i % competitors.length];
                const startedAt = Date.now(); competing++; peakCompeting = Math.max(peakCompeting, competing); if (sweepsOn) peakDuring = Math.max(peakDuring, competing);
                try {
                    await tenant.TenantContext.run({ tenantSchema: school.schemaName, schoolId: school.id }, async () => {
                        for (let q = 0; q < QUERIES_PER_JOB; q++) {
                            const rows: any[] = await (pg.getTenantClient() as any).$queryRawUnsafe(`select pg_sleep(${QUERY_MS / 1000})::text as slept, current_schema() as s`);
                            if (rows[0].s !== school.schemaName) throw new Error(`tenant isolation broken: expected ${school.schemaName}, saw ${rows[0].s}`);
                        }
                    });
                } catch (e: any) { errors.push(String(e?.code ?? e?.message ?? e).slice(0, 120)); throw e; }
                finally { competing--; timings.push({ enqueuedAt: job.data.enqueuedAt, startedAt, finishedAt: Date.now() }); finished++; }
            }, { connection: connection as any, prefix: PREFIX, concurrency });
            worker.on("error", () => {});
        }
        await registry.waitUntilWorkersReady();

        // Samplers: gate and pools (aggregate numbers only) and the process's own PostgreSQL connections
        const peaks = { pools: 0, pgTenant: 0, pgPublic: 0, gateActive: 0, gateWaiting: 0, competingDuring: 0 };
        let sampling = true;
        const gate = S.getSweepRuntime().gate;
        const sampler = (async () => {
            while (sampling) {
                const m = pg.getDatabasePoolMetrics(); const g = gate.snapshot();
                peaks.pools = Math.max(peaks.pools, m.tenant.pools); peaks.gateActive = Math.max(peaks.gateActive, g.active); peaks.gateWaiting = Math.max(peaks.gateWaiting, g.waiting);
                const rows: any[] = await w.prisma.$queryRawUnsafe(`SELECT application_name n, count(*)::int c FROM pg_stat_activity WHERE application_name LIKE $1 GROUP BY 1`, `${APP}:%`);
                for (const r of rows) { if (r.n.endsWith(":tenant")) peaks.pgTenant = Math.max(peaks.pgTenant, r.c); else peaks.pgPublic = Math.max(peaks.pgPublic, r.c); }
                await sleep(5);
            }
        })();

        const started = Date.now();
        for (const { q, n } of queues) for (let k = 0; k < n; k++) await q.add("work", { i: nextIndex++, enqueuedAt: Date.now() });

        let sweepResult: PhaseResult["sweeps"];
        if (withSweeps) {
            await until("the competing jobs to ramp up", () => competing >= COMPETING_AT_ONCE - 2, 10_000);
            const reports: any[] = []; const realLog = console.log;
            console.log = (line?: any, data?: any, ...rest: any[]) => { if (typeof line === "string" && line.includes("📊 Sweep") && typeof data === "string") { try { reports.push(JSON.parse(data)); } catch { /* not a report */ } } else realLog(line, data, ...rest); };
            const settled: Array<{ ok: boolean; name?: string }> = [];
            const sweepStart = Date.now(); sweepsOn = true;
            try {
                if (mode === "stuck") {
                    // The real runner, gate (K = 4) and pools; only the per-school work is shaped: every sweep school holds its tenant connection for STUCK_MS,
                    // longer than the pool manager's give-up time. Page size K, so K schools are stuck at the same moment.
                    const R = await import("../../src/infrastructure/jobs/sweep/school-sweep");
                    const rep = await R.runSchoolSweep({ sweep: "stuck-probe", source: w.windowed(w.sid(0x80)) as any, gate, pageSize: K, log: () => {},
                        runSchool: async () => { await (pg.getTenantClient() as any).$queryRawUnsafe(`select pg_sleep(${STUCK_MS / 1000})::text`); } });
                    settled.push({ ok: rep.outcome === "completed" });
                }
                // three rounds of all three sweeps at once, back to back, so they overlap the competing load for as long as it runs
                for (let r = 0; mode === "sweeps" && r < 3 && finished < total; r++) {
                    const res = await Promise.allSettled([
                        P.processLedgerIntegritySweep(sw.memoryJob(`cmp-${label}-ledger-${r}`) as any),
                        P.processAuditOutboxSweep(sw.memoryJob(`cmp-${label}-audit-${r}`) as any),
                        P.processAutomationSweep(sw.memoryJob(`cmp-${label}-auto-${r}`) as any),
                    ]);
                    for (const x of res) settled.push({ ok: x.status === "fulfilled", name: x.status === "rejected" ? (x.reason as Error).name : undefined });
                }
            } finally { sweepsOn = false; console.log = realLog; }
            const windowMs = Date.now() - sweepStart;
            const during = timings.filter(t => t.startedAt <= sweepStart + windowMs && t.finishedAt >= sweepStart).length;
            sweepResult = { windowMs, gatePeak: gate.snapshot().peak, maxGateActive: peaks.gateActive, maxGateWaiting: peaks.gateWaiting, competingJobsRunningDuringSweeps: during, reports, settled };
        }

        await until("every competing job to finish", () => finished >= total, 60_000);
        sampling = false; await sampler;
        const wallMs = Date.now() - started;
        const m1 = pg.getDatabasePoolMetrics().tenant;

        const handler = timings.map(t => t.finishedAt - t.startedAt), e2e = timings.map(t => t.finishedAt - t.enqueuedAt);
        const stat = (xs: number[]) => ({ p50: pct(xs, 50), p95: pct(xs, 95), max: Math.max(0, ...xs) });
        return {
            jobs: total, completed: timings.length - errors.length, failed: errors.length, errors,
            handlerMs: stat(handler), endToEndMs: stat(e2e), peakCompeting, peakCompetingDuringSweeps: peakDuring,
            capacityTimeoutsDelta: m1.counters.capacityTimeouts - c0.timeouts, acquisitionTimeoutsDelta: m1.acquisition.timeouts - c0.acq,
            capacityWaitsDelta: m1.counters.capacityWaits - c0.waits, capacityWaitMsMax: Math.round(m1.counters.capacityWaitMsMax),
            peakPools: peaks.pools, peakPgTenant: peaks.pgTenant, peakPgPublic: peaks.pgPublic, wallMs, sweeps: sweepResult,
        };
    }

    it("the worker's tenant-pool limit really is 16 here, and the sweeps are configured at the default K = 4", () => {
        const m = pg.getDatabasePoolMetrics().tenant;
        assert.equal(m.maxPools, 16, "the manifest's worker value, not the API group's 10");
        assert.equal(S.getSweepRuntime().gate.capacity, K);
        assert.equal(COMPETING_AT_ONCE, 15);
        const real = workerArithmetic();
        assert.equal(real.competingAtOnce, COMPETING_AT_ONCE, "the competing queues of this test are exactly the non-sweep, non-provisioning workers the worker files declare");
        assert.deepEqual(real.competing.map(e => e.concurrency).sort(), COMPETING_QUEUES.map(([, c]) => c).sort(), "same concurrency shape as the real workers");
        assert.ok(COMPETING_AT_ONCE + K > m.maxPools, `${COMPETING_AT_ONCE} competing jobs + K = ${K} sweep schools is ${COMPETING_AT_ONCE + K} tenant pools wanted at once against a limit of ${m.maxPools}: the limit is genuinely contended`);
    });

    it("15 competing tenant jobs alone, then the same 15 with all three sweeps overlapping: every job finishes in its own tenant, none is refused a pool, none waits as long as the pool's own give-up time, and the sweeps stay inside K", async () => {
        const base = await phase("base", "alone");
        const load = await phase("load", "sweeps");
        const sw1 = load.sweeps!;
        const giveUpMs = (conf.env as any).databasePool.capacityWaitMs;
        const summary = (r: PhaseResult) => `jobs ${r.completed}/${r.jobs} (failed ${r.failed}), handler p50/p95/max ${r.handlerMs.p50}/${r.handlerMs.p95}/${r.handlerMs.max} ms, end-to-end p95/max ${r.endToEndMs.p95}/${r.endToEndMs.max} ms, peak competing ${r.peakCompeting}, pool capacity waits ${r.capacityWaitsDelta} (max ${r.capacityWaitMsMax} ms), capacity timeouts ${r.capacityTimeoutsDelta}, peak pools ${r.peakPools}/16, peak pg tenant/public ${r.peakPgTenant}/${r.peakPgPublic}, wall ${r.wallMs} ms`;
        console.log(`   baseline (competing jobs alone):     ${summary(base)}`);
        console.log(`   with the three sweeps overlapping:   ${summary(load)}`);
        console.log(`   sweeps: ${sw1.windowMs} ms window, gate peak ${sw1.gatePeak}/${K}, sampled max active ${sw1.maxGateActive}, max waiting ${sw1.maxGateWaiting}, competing jobs running during the sweeps ${sw1.competingJobsRunningDuringSweeps}, peak competing at once during them ${load.peakCompetingDuringSweeps}, backpressure fallbacks ${sw1.reports.reduce((n, r) => n + (r.pressureFallbacks ?? 0), 0)}, pressure timeouts ${sw1.reports.reduce((n, r) => n + (r.pressureTimeouts ?? 0), 0)}`);

        // the competing jobs all ran, in their own tenant, in both phases
        for (const r of [base, load]) { assert.deepEqual(r.errors, []); assert.equal(r.completed, r.jobs); assert.equal(r.failed, 0); }
        // the stated competing workload really was concurrent, and really overlapped the sweeps
        assert.ok(load.peakCompetingDuringSweeps >= 10, `at least 10 of the ${COMPETING_AT_ONCE} competing jobs were running together while the sweeps ran (saw ${load.peakCompetingDuringSweeps})`);
        assert.ok(sw1.competingJobsRunningDuringSweeps >= COMPETING_AT_ONCE, `a full wave of competing jobs overlapped the sweeps (${sw1.competingJobsRunningDuringSweeps})`);
        assert.equal(sw1.settled.length % 3, 0); assert.ok(sw1.settled.length >= 3);
        for (const s of sw1.settled) assert.ok(s.ok || s.name === "SweepIncompleteError", `a sweep may only end done or as 'schools not done' (the late school has no schema), not ${s.name}`);
        // no competing job was refused a tenant pool or connection, and none waited as long as the pool manager's own give-up time
        assert.equal(load.capacityTimeoutsDelta, 0, "no tenant-pool capacity timeout (TENANT_POOL_CAPACITY) while the sweeps ran");
        assert.equal(load.acquisitionTimeoutsDelta, 0, "no connection acquisition timeout");
        assert.ok(load.handlerMs.max < giveUpMs, `the slowest competing job took ${load.handlerMs.max} ms, under the pool manager's ${giveUpMs} ms give-up time`);
        assert.ok(load.capacityWaitMsMax < giveUpMs, `the longest wait for a tenant pool was ${load.capacityWaitMsMax} ms, under ${giveUpMs} ms`);
        // the sweeps stayed inside their share
        assert.ok(sw1.gatePeak <= K && sw1.maxGateActive <= K, `at most K = ${K} sweep schools at once (gate peak ${sw1.gatePeak}, sampled ${sw1.maxGateActive})`);
        assert.ok(sw1.maxGateWaiting > 0, "the sweeps really queued behind each other at the gate, so the bound was exercised");
        // and the R0.5 limits hold with everything running
        assert.ok(load.peakPools <= 16, `tenant pools ${load.peakPools} <= 16`);
        assert.ok(load.peakPgTenant <= 16 * 5, `tenant connections ${load.peakPgTenant} <= 16 x 5`);
        assert.ok(load.peakPgPublic <= pg.getDatabasePoolMetrics().public.connections.max, `public connections ${load.peakPgPublic}`);
        // the sweeps did not make the competing jobs meaningfully slower than they already were without them (a very loose bound: this is a shared CI machine)
        assert.ok(load.handlerMs.p95 <= base.handlerMs.p95 * 4 + 1500, `p95 of a competing job with the sweeps (${load.handlerMs.p95} ms) is within 4x + 1.5 s of the baseline (${base.handlerMs.p95} ms)`);
    });

    it("worst case for the pool limit: K = 4 sweep schools all stuck for 6 s (longer than the pool manager's give-up time) while the 15 competing jobs run: still no job is refused a pool", async () => {
        const run = await phase("stuck", "stuck");
        const s2 = run.sweeps!; const giveUpMs = (conf.env as any).databasePool.capacityWaitMs;
        console.log(`   K = ${K} sweep schools stuck for ${STUCK_MS} ms: jobs ${run.completed}/${run.jobs}, handler p50/p95/max ${run.handlerMs.p50}/${run.handlerMs.p95}/${run.handlerMs.max} ms, end-to-end p95/max ${run.endToEndMs.p95}/${run.endToEndMs.max} ms, pool capacity waits ${run.capacityWaitsDelta} (max ${run.capacityWaitMsMax} ms), capacity timeouts ${run.capacityTimeoutsDelta}, gate peak ${s2.gatePeak}/${K}, peak pools ${run.peakPools}/16, peak pg tenant/public ${run.peakPgTenant}/${run.peakPgPublic}, sweep window ${s2.windowMs} ms`);
        assert.deepEqual(run.errors, []); assert.equal(run.completed, run.jobs);
        assert.equal(s2.maxGateActive, K, `all ${K} gate slots really were held by stuck schools at the same time`);
        assert.ok(s2.windowMs >= STUCK_MS, `the stuck schools outlasted the pool manager's ${giveUpMs} ms give-up time (${s2.windowMs} ms)`);
        assert.equal(run.capacityTimeoutsDelta, 0); assert.equal(run.acquisitionTimeoutsDelta, 0);
        assert.ok(run.handlerMs.max < giveUpMs, `the slowest competing job took ${run.handlerMs.max} ms`);
        assert.ok(run.peakPools <= 16);
    });
});

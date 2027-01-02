/* R0.6 — the all-school sweeps against REAL PostgreSQL and REAL Redis/BullMQ.
   What runs here is production code: the real school repository and its keyset query, the real DI container, the real automation / audit-outbox /
   ledger-integrity use cases and job processors, real tenant schemas (every tenant table), a real BullMQ queue and worker with the queues' real retry
   policy. Only two things are shaped by the test: ids are in a reserved window (many test files share one database) and shutdown is requested by a flag.
   Needs TEST_DATABASE_URL and Redis (both provided in CI, where a missing one FAILS the run instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R0.6 integration tests must not be skipped there");

// Must be set before anything imports the database client
const APP = `r06-${process.pid}-${Date.now() % 100000}`;
process.env.DB_APPLICATION_NAME = APP;
const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = parseInt(process.env.REDIS_PORT ?? "6379", 10);
const PREFIX = `r06-${process.pid}-${Date.now() % 100000}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 30_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(25); } assert.fail(`timed out waiting for ${what}`); };

type World = import("../helpers/sweep-world").SweepWorld;

describe("R0.6 sweeps against real PostgreSQL + Redis", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: World;
    let sw: typeof import("../helpers/sweep-world");
    let P: typeof import("../../src/infrastructure/jobs/sweep/sweep-processors");
    let R: typeof import("../../src/infrastructure/jobs/sweep/school-sweep");
    let W: typeof import("../../src/infrastructure/jobs/sweep/worker-sweep");
    let S: typeof import("../../src/infrastructure/jobs/sweep/sweep-settings");
    let L: typeof import("../../src/infrastructure/jobs/lifecycle/resource-registry");
    let C: typeof import("../../src/infrastructure/jobs/lifecycle/worker-lifecycle");
    let conf: typeof import("../../src/config/env");
    let pg: typeof import("../../src/infrastructure/database/prisma/prisma.client");
    let tenant: typeof import("../../src/infrastructure/database/prisma/tenant.context");
    let observer: Redis;
    const configure = (k: number, pageSize: number) => { S.resetSweepRuntimeForTests(); (conf.env as any).sweep.tenantConcurrency = k; (conf.env as any).sweep.pageSize = pageSize; };
    const auditCount = (where: object) => w.prisma.auditLog.count({ where });
    const failedEntries = (ids: string[], action = "finance.integrity.failed") => auditCount({ action, entityId: { in: ids } });

    before(async () => {
        sw = await import("../helpers/sweep-world");
        P = await import("../../src/infrastructure/jobs/sweep/sweep-processors");
        R = await import("../../src/infrastructure/jobs/sweep/school-sweep");
        W = await import("../../src/infrastructure/jobs/sweep/worker-sweep");
        S = await import("../../src/infrastructure/jobs/sweep/sweep-settings");
        L = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        C = await import("../../src/infrastructure/jobs/lifecycle/worker-lifecycle");
        conf = await import("../../src/config/env");
        pg = await import("../../src/infrastructure/database/prisma/prisma.client");
        tenant = await import("../../src/infrastructure/database/prisma/tenant.context");
        observer = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null }); observer.on("error", () => {});
        w = await sw.buildSweepWorld({ healthy: 5, outboxRowsPerSchool: 3 });
        configure(2, 2);
    });
    after(async () => {
        await w?.cleanup();
        const keys = await observer.keys(`${PREFIX}:*`); if (keys.length) await observer.del(...keys);
        observer.disconnect();
        await L.jobResources.closeAll({ force: false, perCloseTimeoutMs: 3000 });
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        redisConnection.disconnect();
        await pg.disconnectPrisma();
    });

    /* ───────────────────────────── the real keyset query ───────────────────────────── */
    describe("school repository keyset query (real PostgreSQL)", () => {
        const walk = async (limit: number, high = sw?.sid(0x90)) => {
            const src = w.windowed(high); const pages: string[][] = []; let after: string | undefined;
            for (;;) { const p = await src.findSweepPage({ ...(after ? { after } : {}), limit }); if (!p.length) break; pages.push(p.map((r: any) => r.id)); after = p[p.length - 1].id; if (p.length < limit) break; }
            return pages;
        };
        it("returns exactly the eligible schools (active, schema built, schema name set), in id order, in exact pages; switched-off and unbuilt schools never appear", async () => {
            const eligible = [...w.ids.healthy, w.ids.late];                         // 0x10..0x50 and the late one 0x60
            assert.deepEqual(await walk(4), [eligible.slice(0, 4), eligible.slice(4)]);
            assert.deepEqual(await walk(1), eligible.map(i => [i]));
            assert.deepEqual((await walk(3)).flat(), eligible);
            assert.deepEqual(await walk(6), [eligible], "exactly one full page: the walk ends on the empty page after it");
            for (const bad of w.ids.ineligible) assert.ok(!(await walk(2)).flat().includes(bad), `${bad} must not be swept`);
        });
        it("`after` is exclusive, rows carry only id, name and schemaName, and the result equals the pre-R0.6 eligibility (isActive, schema built, schema name)", async () => {
            const page = await w.windowed(sw.sid(0x90)).findSweepPage({ after: w.ids.healthy[1], limit: 2 });
            assert.deepEqual(page.map((r: any) => r.id), [w.ids.healthy[2], w.ids.healthy[3]]);
            assert.deepEqual(Object.keys(page[0]).sort(), ["id", "name", "schemaName"]);
            const legacy = (await w.realRepo.findMany({ isActive: true, schemaProvisionedAt: { not: null } })).filter((s: any) => !!s.schemaName && s.id >= sw.sid(1) && s.id <= sw.sid(0x90)).map((s: any) => s.id).sort();
            assert.deepEqual((await walk(2)).flat(), legacy);
        });
        it("schools added or switched off while a walk is in progress: rows behind the cursor are not revisited, rows ahead are seen, nothing is seen twice", async () => {
            const src = w.windowed(sw.sid(0x90)); const seen: string[] = [];
            const first = await src.findSweepPage({ limit: 2 }); seen.push(...first.map((r: any) => r.id));       // 0x10, 0x20
            const mk = (id: string, n: string) => w.prisma.school.create({ data: { id, name: `mid ${n}`, subdomain: `mid-${n}-${Date.now()}`, email: `mid-${n}-${Date.now()}@school.test`, schemaName: `test_school_mid_${n}`, schemaProvisionedAt: new Date(), isActive: true } });
            await mk(sw.sid(0x15), "behind"); await mk(sw.sid(0x35), "ahead");
            await w.prisma.school.update({ where: { id: w.ids.healthy[3] }, data: { isActive: false } });          // 0x40 switched off before the walk reaches it
            try {
                let after = first[1].id;
                for (;;) { const p = await src.findSweepPage({ after, limit: 2 }); if (!p.length) break; seen.push(...p.map((r: any) => r.id)); after = p[p.length - 1].id; if (p.length < 2) break; }
            } finally {
                await w.prisma.school.deleteMany({ where: { id: { in: [sw.sid(0x15), sw.sid(0x35)] } } });
                await w.prisma.school.update({ where: { id: w.ids.healthy[3] }, data: { isActive: true } });
            }
            assert.deepEqual(seen, [sw.sid(0x10), sw.sid(0x20), sw.sid(0x30), sw.sid(0x35), sw.sid(0x50), sw.sid(0x60)]);
            assert.equal(new Set(seen).size, seen.length);
        });
    });

    /* ───────────────────────────── the three real sweeps, one by one ───────────────────────────── */
    describe("the three sweeps over real tenant schemas", () => {
        before(async () => { await sw.useSchoolRepository(w.windowed(sw.sid(0x50))); configure(2, 2); });

        it("ledger-integrity: every school is checked in keyset pages; one audit entry per failing school; the checkpoint ends at the last school", async () => {
            const job = sw.memoryJob("db-ledger-1", { attempts: 2 });
            const summary = await P.processLedgerIntegritySweep(job as any);
            assert.equal(summary.schools, 5); assert.equal(summary.crashed.length, 0);
            assert.equal(summary.clean + summary.failing.length, 5);
            assert.equal(job.progress.pages, 3, "5 schools in pages of 2");
            assert.equal(job.progress.after, sw.sid(0x50)); assert.deepEqual(job.progress.pending, []);
            assert.equal(await failedEntries(w.ids.healthy), summary.failing.length, "exactly one audit entry for each failing school");
            assert.ok(summary.failing.length > 0, "fresh schools have no system accounts, so the audit path is really exercised");
        });

        it("audit-outbox: each school's events reach the public log exactly once and only under THAT school; every outbox is empty afterwards (tenant isolation)", async () => {
            const summary = await P.processAuditOutboxSweep(sw.memoryJob("db-audit-1") as any);
            assert.deepEqual({ schools: summary.schools, delivered: summary.delivered, failed: summary.failed, crashed: summary.crashedSchools.length }, { schools: 5, delivered: 15, failed: 0, crashed: 0 });
            for (const h of w.healthy) {
                const rows = await w.prisma.auditLog.findMany({ where: { action: "sweep.test.marker", entityId: { startsWith: `${h.id}:` } }, select: { schoolId: true, entityId: true, newValue: true } });
                assert.equal(rows.length, 3, `${h.name}: 3 events delivered, no duplicates`);
                for (const r of rows) { assert.equal(r.schoolId, h.id); assert.equal((r.newValue as any).school, h.id, "the payload came from this school's own outbox"); }
                const left = await h.school.run(() => (pg.getTenantClient() as any).auditOutbox.count());
                assert.equal(left, 0, `${h.name}: outbox drained`);
            }
        });

        it("automation: every school is visited and none crashes", async () => {
            const summary = await P.processAutomationSweep(sw.memoryJob("db-auto-1") as any);
            assert.equal(summary.schools, 5); assert.equal(summary.crashed.length, 0);
        });

        it("the tenant context seen by each school's work is that school's own schema, also while several run at once, and nothing leaks out afterwards", async () => {
            configure(3, 2);
            const wrong: string[] = []; let ran = 0;
            for (let round = 0; round < 6; round++) {
                await R.runSchoolSweep({ sweep: "isolation", source: w.windowed(sw.sid(0x50)), gate: new (await import("../../src/infrastructure/jobs/sweep/sweep-gate")).SweepGate(3), pageSize: 2, log: () => {},
                    runSchool: async (school) => {
                        const before = (await (pg.getTenantClient() as any).$queryRawUnsafe(`select current_schema() as s`))[0].s;
                        await sleep(Math.random() * 10);
                        const after = (await (pg.getTenantClient() as any).$queryRawUnsafe(`select current_schema() as s`))[0].s;
                        const own = tenant.TenantContext.getSafe()?.tenantSchema;
                        ran++;
                        if (before !== school.schemaName || after !== school.schemaName || (own && own !== school.schemaName)) wrong.push(school.id);
                    } });
            }
            assert.equal(ran, 30); assert.deepEqual(wrong, []);
            assert.equal(tenant.TenantContext.getSafe(), null, "no context is left behind after the sweep");
            configure(2, 2);
        });
    });

    /* ───────────────────────── duplicate and re-delivered occurrences (real DB) ───────────────────────── */
    describe("duplicate or re-delivered occurrence", () => {
        before(async () => { await sw.useSchoolRepository(w.windowed(sw.sid(0x60))); configure(2, 2); });   // now includes the late school, whose schema does not exist yet

        it("ledger-integrity: the same occurrence delivered twice writes ONE audit entry per failing school; a new occurrence writes a new one", async () => {
            const base = await failedEntries(w.ids.healthy);
            await assert.rejects(P.processLedgerIntegritySweep(sw.memoryJob("db-dup-ledger-A") as any), R.SweepIncompleteError);   // the late school's schema is missing
            const afterFirst = await failedEntries(w.ids.healthy);
            assert.equal(afterFirst - base, 5, "first delivery: one entry per healthy school");
            await assert.rejects(P.processLedgerIntegritySweep(sw.memoryJob("db-dup-ledger-A") as any), R.SweepIncompleteError);   // redelivery of the same occurrence, no checkpoint kept
            assert.equal(await failedEntries(w.ids.healthy), afterFirst, "redelivery added nothing");
            await assert.rejects(P.processLedgerIntegritySweep(sw.memoryJob("db-dup-ledger-B") as any), R.SweepIncompleteError);
            assert.equal(await failedEntries(w.ids.healthy), afterFirst + 5, "the next occurrence is a new tick and records again");
        });

        it("automation: the crash of a school is recorded ONCE per occurrence however often it is delivered, and the job fails (never completes) while that school is not done", async () => {
            const count = () => auditCount({ action: "automation.tick_failed", entityId: w.ids.late });
            const base = await count();
            for (let i = 0; i < 2; i++) await assert.rejects(P.processAutomationSweep(sw.memoryJob("db-dup-auto-A") as any), (e: any) => e instanceof R.SweepIncompleteError && e.report.pendingSchoolIds.includes(w.ids.late));
            assert.equal(await count() - base, 1);
            await assert.rejects(P.processAutomationSweep(sw.memoryJob("db-dup-auto-B") as any), R.SweepIncompleteError);
            assert.equal(await count() - base, 2);
        });

        it("audit-outbox: events already delivered are not delivered again by a replay", async () => {
            for (const [i, h] of w.healthy.entries()) await h.school.run(() => (pg.getTenantClient() as any).auditOutbox.create({ data: { id: w.outbox(i).ids[0], payload: { userId: null, schoolId: h.id, actorType: "system", action: "sweep.test.marker", entity: "SweepTest", entityId: `${h.id}:0`, createdAt: new Date().toISOString(), newValue: { school: h.id, n: 0 } } } }));   // the same event ids come back (a crash before the outbox delete)
            await assert.rejects(P.processAuditOutboxSweep(sw.memoryJob("db-dup-audit-A") as any), R.SweepIncompleteError);
            for (const h of w.healthy) assert.equal(await auditCount({ action: "sweep.test.marker", entityId: `${h.id}:0` }), 1, "still exactly one public entry per event id");
        });
    });

    /* ───────────── partial failure, retry and restart recovery with a REAL BullMQ job ───────────── */
    describe("partial failure and restart recovery (real BullMQ job, real retry policy, real PostgreSQL)", () => {
        let connection: Redis, registry: InstanceType<typeof L.JobResourceRegistry>;
        before(async () => {
            await sw.useSchoolRepository(w.windowed(sw.sid(0x60))); configure(2, 2);
            connection = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null }); connection.on("error", () => {});
            registry = new L.JobResourceRegistry();
        });
        after(async () => { await registry.closeAll({ force: false, perCloseTimeoutMs: 3000 }); connection.disconnect(); });

        const harness = (name: string, attempts: number) => {
            const queue = registry.createQueue(name, { connection: connection as any, prefix: PREFIX, defaultJobOptions: { attempts, backoff: { type: "fixed", delay: 1_200 }, removeOnComplete: false, removeOnFail: false } });
            const state = { stop: false, afterAttempt: undefined as undefined | (() => Promise<void>), failures: [] as Array<{ name: string; attemptsMade: number; retry: boolean; line?: string }>, completed: [] as any[] };
            const worker = registry.createWorker(name, (job: any) => P.processLedgerIntegritySweep(job, { shouldStop: () => state.stop }).finally(() => state.afterAttempt?.()), { connection: connection as any, prefix: PREFIX, concurrency: 1 });
            worker.on("error", () => {});
            worker.on("failed", (job, err) => {
                state.stop = false;                                           // the replacement run is not shutting down
                state.failures.push({ name: err.name, attemptsMade: job!.attemptsMade, retry: W.willBeRetried(job as any), line: W.describeSweepFailure("Ledger integrity", job as any, err)?.line });
            });
            worker.on("completed", (job, value) => { state.completed.push({ id: job.id, value }); });
            return { queue, state, worker };
        };
        const outsideJob = async (name: string, id: string) => (await new Queue(name, { connection: connection as any, prefix: PREFIX }).getJob(id))!;

        it("a school whose work fails is NOT skipped: the job fails, the checkpoint in Redis keeps it, and attempt 2 (the queue's real policy) runs only that school and completes", async () => {
            const h = harness("it-ledger-retry", 2);
            await registry.waitUntilWorkersReady();
            // The retry must not start until the school is repaired, however long that takes: pause the queue while attempt 1 is still active.
            // The queue's retry policy (attempts, backoff) is untouched; a delayed job that becomes due on a paused queue waits.
            h.state.afterAttempt = async () => { h.state.afterAttempt = undefined; await h.queue.pause(); };
            await h.queue.add("run", {}, { jobId: "occ-retry-1" });
            await until("attempt 1 to fail", () => h.state.failures.length === 1);

            assert.equal(h.state.failures[0].name, "SweepIncompleteError");
            assert.equal(h.state.failures[0].attemptsMade, 1); assert.equal(h.state.failures[0].retry, true);
            assert.match(h.state.failures[0].line!, /attempt 2 of 2 will resume this occurrence from its checkpoint/);
            const checkpoint: any = (await outsideJob("it-ledger-retry", "occ-retry-1")).progress;
            assert.equal(checkpoint.after, sw.sid(0x60), "the cursor reached the end, past the failed school ...");
            assert.deepEqual(checkpoint.pending.map((s: any) => [s.id, s.schemaName]), [[w.late.id, w.late.schemaName]], "... but the failed school is recorded in the same durable checkpoint");

            await sleep(1_500);                                              // longer than the 1.2 s backoff, as a slow schema build can be (the CI failure)
            assert.equal(h.state.failures.length, 1, "attempt 2 has not started"); assert.equal(h.state.completed.length, 0);
            await w.createLateSchema();                                      // the cause is fixed before the retry is allowed to start
            await h.queue.resume();
            await until("attempt 2 to finish", () => h.state.completed.length === 1 || h.state.failures.length > 1);
            assert.equal(h.state.failures.length, 1, `attempt 2 failed: ${h.state.failures[1]?.line}`);
            const summary = h.state.completed[0].value;
            assert.equal(summary.schools, 1, "attempt 2 ran ONLY the pending school: the five healthy schools were not run again");
            assert.equal(summary.crashed.length, 0);
            assert.equal(summary.clean + summary.failing.length, 1);
            const done = await outsideJob("it-ledger-retry", "occ-retry-1");
            assert.equal(await done.getState(), "completed"); assert.equal(done.attemptsMade, 2);
            assert.deepEqual((done.progress as any).pending, [], "the recovered school left the checkpoint");
            assert.equal(await auditCount({ action: "finance.integrity.failed", entityId: w.late.id }), 1, "the recovered school was audited exactly once");
        });

        it("shutdown during attempt 1: the job fails as interrupted, attempt 2 resumes after the saved cursor and runs only the rest", async () => {
            const h = harness("it-ledger-restart", 2);
            await registry.waitUntilWorkersReady();
            // Shutdown is requested when the second page is asked for, i.e. after page 1 has been finished and saved
            let pagesAsked = 0;
            await sw.useSchoolRepository({ async findSweepPage(p: any) { const rows = await w.windowed(sw.sid(0x60)).findSweepPage(p); if (++pagesAsked === 2) h.state.stop = true; return rows; } });
            await h.queue.add("run", {}, { jobId: "occ-restart-1" });
            await until("attempt 1 to fail", () => h.state.failures.length === 1);
            assert.equal(h.state.failures[0].name, "SweepInterruptedError"); assert.equal(h.state.failures[0].retry, true);
            assert.match(h.state.failures[0].line!, /attempt 2 of 2 will resume this occurrence from its checkpoint/);
            assert.equal(((await outsideJob("it-ledger-restart", "occ-restart-1")).progress as any).after, sw.sid(0x20), "page 1 (two schools) was saved before the stop");

            await sw.useSchoolRepository(w.windowed(sw.sid(0x60)));
            await until("attempt 2 to complete", () => h.state.completed.length === 1);
            assert.equal(h.state.completed[0].value.schools, 4, "attempt 2 resumed after the cursor: only the four schools that had not been done");
            const done = await outsideJob("it-ledger-restart", "occ-restart-1");
            assert.equal(await done.getState(), "completed"); assert.equal(done.attemptsMade, 2);
        });

        it("with attempts: 1 (automation and audit-outbox are configured this way) a shutdown-interrupted job is FAILED and not retried; the next occurrence starts from the beginning", async () => {
            const h = harness("it-ledger-once", 1);
            await registry.waitUntilWorkersReady();
            let pagesAsked = 0;
            await sw.useSchoolRepository({ async findSweepPage(p: any) { const rows = await w.windowed(sw.sid(0x60)).findSweepPage(p); if (++pagesAsked === 2) h.state.stop = true; return rows; } });
            await h.queue.add("run", {}, { jobId: "occ-once-1" });
            await until("the job to fail", () => h.state.failures.length === 1);
            assert.equal(h.state.failures[0].retry, false);
            assert.match(h.state.failures[0].line!, /will not be retried.*next scheduled run starts a new occurrence/);
            await sleep(2_000);                                              // longer than the retry backoff: nothing may run it again
            const job = await outsideJob("it-ledger-once", "occ-once-1");
            assert.equal(await job.getState(), "failed"); assert.equal(job.attemptsMade, 1); assert.equal(h.state.completed.length, 0);

            await sw.useSchoolRepository(w.windowed(sw.sid(0x60)));
            await h.queue.add("run", {}, { jobId: "occ-once-2" });          // the next scheduler tick
            await until("the next occurrence to complete", () => h.state.completed.length === 1);
            assert.equal(h.state.completed[0].value.schools, 6, "a new occurrence walks every school from the start");
        });
    });

    /* ───────────── all three sweeps at once: bounded together, inside the R0.5 pool limits ───────────── */
    describe("overlap of the three sweeps", () => {
        before(async () => { await sw.useSchoolRepository(w.windowed(sw.sid(0x60))); });
        it("run together over the same schools, at most K schools are worked on at once IN TOTAL, tenant pools stay inside maxTenantPools, and the connections of this process stay inside the R0.5 worst case", async () => {
            configure(2, 2);
            const K = 2;
            const gate = S.getSweepRuntime().gate;
            const samples = { pools: 0, active: 0, waiting: 0, pgTenant: 0, pgPublic: 0 };
            let sampling = true;
            const sampler = (async () => {
                while (sampling) {
                    const m = pg.getDatabasePoolMetrics(); const g = gate.snapshot();
                    samples.pools = Math.max(samples.pools, m.tenant.pools); samples.active = Math.max(samples.active, g.active); samples.waiting = Math.max(samples.waiting, g.waiting);
                    const rows: any[] = await w.prisma.$queryRawUnsafe(`SELECT application_name n, count(*)::int c FROM pg_stat_activity WHERE application_name LIKE $1 GROUP BY 1`, `${APP}:%`);
                    for (const r of rows) { if (r.n.endsWith(":tenant")) samples.pgTenant = Math.max(samples.pgTenant, r.c); else samples.pgPublic = Math.max(samples.pgPublic, r.c); }
                    await sleep(5);
                }
            })();
            const started = Date.now();
            const settled = await Promise.allSettled([
                P.processLedgerIntegritySweep(sw.memoryJob("ov-ledger") as any),
                P.processAuditOutboxSweep(sw.memoryJob("ov-audit") as any),
                P.processAutomationSweep(sw.memoryJob("ov-auto") as any),
            ]);
            sampling = false; await sampler;
            for (const r of settled) assert.ok(r.status === "fulfilled" || r.reason instanceof R.SweepIncompleteError, "a sweep may only end done or as 'schools not done' (the late school has no schema): " + String((r as any).reason));
            const snap = pg.getDatabasePoolMetrics(); const m = snap.tenant;
            assert.ok(samples.active <= K && samples.active >= 1, `at most ${K} schools at once across all three sweeps (saw ${samples.active})`);
            assert.ok(gate.snapshot().peak <= K, `gate peak ${gate.snapshot().peak}`);
            assert.ok(samples.waiting > 0, "the sweeps really contended for the gate (they queued behind each other), so the bound was exercised");
            assert.ok(samples.pools <= m.maxPools, `tenant pools ${samples.pools} <= maxTenantPools ${m.maxPools}`);
            assert.ok(samples.pgTenant <= m.maxPools * m.connections.maxPerPool, `tenant connections ${samples.pgTenant} <= ${m.maxPools} x ${m.connections.maxPerPool}`);
            assert.ok(samples.pgPublic <= snap.public.connections.max, `public connections ${samples.pgPublic} <= ${snap.public.connections.max}`);
            console.log(`   overlap: ${Date.now() - started} ms, gate peak ${gate.snapshot().peak}/${K}, max waiting ${samples.waiting}, tenant pools ${samples.pools}/${m.maxPools}, pg tenant connections ${samples.pgTenant}, pg public ${samples.pgPublic}`);
        });
    });
});

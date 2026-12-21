/* TenantAggregator through the REAL runner, REAL transactions and REAL tenant pools, on disposable schemas (R5.2.2 / S2).
   CORRECTNESS ONLY. This is not the D15 performance acceptance: that is the evidence harness (scripts/tenant-aggregation-harness.ts).
   Runs only when TEST_DATABASE_URL is set; the helper refuses any database whose name does not contain "test".
   Schemas (all created and dropped by this file): three healthy (n1, n2, n3), one with the Student table dropped, one with a Student column dropped. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, testDatabaseUrl, type TestSchool } from "../helpers/test-database";
import { getDatabasePoolMetrics, getTenantClient, prisma, withTenantTransaction } from "../../src/infrastructure/database/prisma/prisma.client";
import { TenantContext } from "../../src/infrastructure/database/prisma/tenant.context";
import { TenantAggregator } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregator";
import { PrismaTenantPopulationSource } from "../../src/modules/analytics/tenant-aggregation/prisma-tenant-population.source";
import { runBoundedPlatformRead, type PlatformTransactionRunner } from "../../src/modules/analytics/tenant-aggregation/platform-bounded-read";
import { PrismaTenantReadRunner } from "../../src/modules/analytics/tenant-aggregation/prisma-tenant-read.runner";
import { tenantPoolPressureProbe } from "../../src/modules/analytics/tenant-aggregation/create-tenant-aggregator";
import { TenantAggregationUnavailableError, TenantReadFailure } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";
import type { PoolPressureProbe, TenantCandidate } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.ports";
import type { TenantAggregationResult, TenantReadSession, TenantReadSpec } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";
import { ACTIVE_STUDENT_WHERE } from "../../src/modules/students/domain/student-eligibility";
import { FakePopulation, RecordingLog, sleep } from "./tenant-aggregation.helpers";

const KEYS = ["students", "branches"] as const;
type Res = TenantAggregationResult<typeof KEYS[number]>;
const asCandidate = (s: TestSchool): TenantCandidate => ({ id: s.schoolId, schemaName: s.schemaName, provisioned: true });

/** The reader every test uses: active students and branches, through session.run so the time budget applies. `hook` runs first, inside the school. */
const counting = (hook?: (session: TenantReadSession, schema: string) => Promise<void>): TenantReadSpec<typeof KEYS[number]> => ({
    metricKeys: KEYS,
    read: async (session) => {
        if (hook) await hook(session, TenantContext.getSchema());
        const students = await session.run(db => db.student.count({ where: ACTIVE_STUDENT_WHERE }));
        const branches = await session.run(db => db.branch.count());
        return { students, branches };
    },
});

describe("TenantAggregator on real tenant schemas (correctness; not the D15 performance gate)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let n1: TestSchool, n2: TestSchool, n3: TestSchool, brokenTable: TestSchool, brokenColumn: TestSchool;
    let admin: Pool; let baselineStatementTimeout = "";
    const everyResult: unknown[] = [];

    const build = (pop: FakePopulation, over: { k?: number; school?: number; deadline?: number; pressure?: PoolPressureProbe } = {}) => {
        const log = new RecordingLog();
        const aggregator = new TenantAggregator({
            population: pop, log, pressure: over.pressure ?? tenantPoolPressureProbe,
            runner: new PrismaTenantReadRunner((fn, options) => withTenantTransaction(fn, options)),
            config: { maxConcurrency: over.k ?? 2, perSchoolTimeoutMs: over.school ?? 2_000, requestDeadlineMs: over.deadline ?? 15_000 },
        });
        return { aggregator, log };
    };
    const run = async (pop: FakePopulation, over: Parameters<typeof build>[1] = {}, spec = counting()) => {
        const { aggregator, log } = build(pop, over);
        const result = await aggregator.aggregate(spec) as Res;
        everyResult.push(result);
        return { result, log };
    };
    const waitFor = async (check: () => Promise<boolean> | boolean, ms = 4_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await sleep(50); } return check(); };
    const connectionsActive = () => getDatabasePoolMetrics().tenant.connections.active;

    /** Eight parallel statements on the school's pool touch every pooled connection: none may still carry the aggregator's settings. */
    const assertNoSettingLeak = async (school: TestSchool) => {
        const seen = await school.run(() => Promise.all(Array.from({ length: 8 }, async () => {
            const db = getTenantClient();
            const [t] = await db.$queryRaw<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v`;
            const [r] = await db.$queryRaw<{ v: string }[]>`SELECT current_setting('transaction_read_only') AS v`;
            return { timeout: t.v, readOnly: r.v };
        })));
        for (const s of seen) { assert.equal(s.timeout, baselineStatementTimeout, "statement_timeout leaked onto a pooled connection"); assert.equal(s.readOnly, "off", "read-only leaked onto a pooled connection"); }
    };

    before(async () => {
        admin = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        baselineStatementTimeout = (await admin.query("SELECT current_setting('statement_timeout') AS v")).rows[0].v;
        [n1, n2, n3, brokenTable, brokenColumn] = [await createTestSchool(), await createTestSchool(), await createTestSchool(), await createTestSchool(), await createTestSchool()];
        const seed = (school: TestSchool, active: number, inactive: number, graduated: number) => school.run(async () => {
            const db: any = getTenantClient(); const branchId = await mainBranchId(db);
            const mk = (n: number, extra: object) => Array.from({ length: n }, (_, i) => ({ firstName: "Synthetic", lastName: `S${i}`, branchId, ...extra }));
            await db.student.createMany({ data: [...mk(active, {}), ...mk(inactive, { isActive: false }), ...mk(graduated, { graduatedAt: new Date("2026-07-01T00:00:00Z"), graduatedTermId: "synthetic-term" })] });
        });
        await seed(n1, 3, 1, 1);          // active students: 3
        await seed(n2, 2, 0, 0);          // active students: 2
        await seed(n3, 4, 0, 2);          // active students: 4
        await seed(brokenTable, 1, 0, 0); await seed(brokenColumn, 1, 0, 0);
        await admin.query(`DROP TABLE "${brokenTable.schemaName}"."Student" CASCADE`);                       // a lagging/failed tenant migration: relation missing
        await admin.query(`ALTER TABLE "${brokenColumn.schemaName}"."Student" DROP COLUMN "graduatedAt"`);   // ... column missing
    });
    after(async () => {
        for (const s of [n1, n2, n3, brokenTable, brokenColumn]) await s?.drop();
        await admin?.end();
    });

    it("sums per-school numbers across schools, in a read-only transaction with a database-side timeout that is gone after the transaction", async () => {
        const inside: { readOnly: string; timeoutMs: number[] }[] = [];
        const spec = counting(async (session) => {
            const ro = await session.run(db => db.$queryRaw<{ v: string }[]>`SELECT current_setting('transaction_read_only') AS v`);
            const first = await session.run(db => db.$queryRaw<{ ms: number }[]>`SELECT (extract(epoch from current_setting('statement_timeout')::interval) * 1000)::float8 AS ms`);
            await sleep(120);
            const second = await session.run(db => db.$queryRaw<{ ms: number }[]>`SELECT (extract(epoch from current_setting('statement_timeout')::interval) * 1000)::float8 AS ms`);
            inside.push({ readOnly: ro[0].v, timeoutMs: [first[0].ms, second[0].ms] });
        });
        const { result } = await run(new FakePopulation([n1, n2, n3].map(asCandidate)), { k: 2, school: 2_000 }, spec);

        assert.equal(result.coverage.complete, true);
        assert.deepEqual(result.total, { students: 3 + 2 + 4, branches: 3 }, "graduated and inactive students are excluded by ACTIVE_STUDENT_WHERE, per school");
        assert.equal(inside.length, 3);
        for (const i of inside) {
            assert.equal(i.readOnly, "on", "SET TRANSACTION READ ONLY took effect");
            assert.ok(i.timeoutMs[0] > 1_500 && i.timeoutMs[0] <= 2_000, `first statement budget ${i.timeoutMs[0]}`);
            assert.ok(i.timeoutMs[1] < i.timeoutMs[0] - 100, `second statement gets only the remaining budget (${i.timeoutMs[1]} vs ${i.timeoutMs[0]})`);
        }
        await waitFor(() => connectionsActive() === 0);
        for (const s of [n1, n2, n3]) await assertNoSettingLeak(s);
        process.stdout.write(`S2_ADAPTER_EVIDENCE ${JSON.stringify({ baselineStatementTimeout, insideTransaction: inside, afterTransaction: { statement_timeout: baselineStatementTimeout, transaction_read_only: "off" } })}\n`);
    });

    it("three schemas: a healthy one is read, a missing relation and a missing column are `schema_error`, the request is incomplete with a null total", async () => {
        const { result, log } = await run(new FakePopulation([n1, brokenTable, brokenColumn].map(asCandidate)), { k: 3 });
        assert.equal(result.coverage.candidateSchools, 3);
        assert.equal(result.coverage.readSchools, 1);
        assert.equal(result.coverage.unreadableByReason.schema_error, 2);
        assert.equal(result.coverage.complete, false);
        assert.equal(result.total, null);
        assert.deepEqual(result.observed, { students: 3, branches: 1 }, "only the healthy school's numbers; the broken schools contributed nothing");
        assert.deepEqual(log.unreadable.map(u => u.schoolId).sort(), [brokenTable.schoolId, brokenColumn.schoolId].sort(), "failed ids are in the server log only");
        await waitFor(() => connectionsActive() === 0);
        await assertNoSettingLeak(brokenTable);
    });

    it("a deliberately slow query (pg_sleep) is cancelled BY THE DATABASE at the budget: others are read, the request is not held for the sleep, and no query or connection is left behind", async () => {
        const SLEEP_MARK = "pg_sleep(37)";
        const spec = counting(async (session, schema) => { if (schema === n3.schemaName) await session.run(db => db.$queryRaw`SELECT 1 FROM pg_sleep(37)`); });
        const t0 = Date.now();
        const { result } = await run(new FakePopulation([n1, n2, n3].map(asCandidate)), { k: 3, school: 1_000, deadline: 15_000 }, spec);
        const elapsed = Date.now() - t0;

        assert.ok(elapsed < 8_000, `request took ${elapsed} ms: the 37 s sleep must have been cancelled, not waited for`);
        assert.equal(result.coverage.unreadableByReason.timeout, 1);
        assert.equal(result.coverage.readSchools, 2);
        assert.deepEqual(result.observed, { students: 3 + 2, branches: 2 });
        assert.equal(result.total, null);

        const gone = await waitFor(async () => (await admin.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle' AND query LIKE $1`, [`%${SLEEP_MARK}%`])).rows[0].n === 0);
        assert.ok(gone, "pg_stat_activity still shows the sleeping statement: it was abandoned, not cancelled");
        assert.ok(await waitFor(() => connectionsActive() === 0), "a pooled connection is still checked out after the timeout");
        assert.equal(getDatabasePoolMetrics().tenant.capacityWaiters, 0);
        await assertNoSettingLeak(n3);
        process.stdout.write(`S2_TIMEOUT_EVIDENCE ${JSON.stringify({ requestedSleepSeconds: 37, perSchoolTimeoutMs: 1000, elapsedMs: elapsed, unreadableByReason: result.coverage.unreadableByReason, activeConnectionsAfter: connectionsActive(), sleepingStatementsAfter: 0 })}\n`);
    });

    it("the per-school budget is TOTAL across statements, not per statement", async () => {
        const spec = counting(async (session, schema) => {
            if (schema !== n1.schemaName) return;
            await session.run(db => db.$queryRaw`SELECT 1 FROM pg_sleep(0.35)`);     // each fits the 600 ms budget on its own ...
            await session.run(db => db.$queryRaw`SELECT 1 FROM pg_sleep(0.35)`);     // ... together they do not
        });
        const { result } = await run(new FakePopulation([n1, n2].map(asCandidate)), { k: 2, school: 600 }, spec);
        assert.equal(result.coverage.unreadableByReason.timeout, 1);
        assert.equal(result.coverage.readSchools, 1);
    });

    it("a school that is not in the population any more is `changed_during_request`; a still-valid broken school stays `schema_error`", async () => {
        const pop = new FakePopulation([n1, brokenTable, brokenColumn].map(asCandidate), new Set([brokenTable.schoolId]));
        const { result } = await run(pop, { k: 3 });
        assert.equal(result.coverage.unreadableByReason.changed_during_request, 1);
        assert.equal(result.coverage.unreadableByReason.schema_error, 1);
    });

    it("every eligible school unreadable: TENANT_AGGREGATION_UNAVAILABLE 503 with counts only; unprovisioned schools are never queried", async () => {
        const pop = new FakePopulation([asCandidate(brokenTable), asCandidate(brokenColumn), { id: "unprovisioned-1", schemaName: null, provisioned: false }]);
        const { aggregator } = build(pop, { k: 2 });
        await assert.rejects(aggregator.aggregate(counting()), (e: unknown) => {
            assert.ok(e instanceof TenantAggregationUnavailableError);
            assert.equal(e.statusCode, 503); assert.ok(e.retryAfterSeconds > 0);
            assert.deepEqual((e.details as any).unreadableByReason.schema_error, 2);
            assert.equal((e.details as any).notProvisionedSchools, 1);
            assert.doesNotMatch(JSON.stringify({ m: e.message, d: e.details }), new RegExp(`${brokenTable.schemaName}|${brokenTable.schoolId}|unprovisioned-1`));
            return true;
        });
        const only = await run(new FakePopulation([{ id: "u1", schemaName: null, provisioned: false }]));
        assert.equal(only.result.coverage.complete, false); assert.equal(only.result.coverage.notProvisionedSchools, 1); assert.equal(only.result.total, null);
    });

    it("peak concurrency never exceeds K on the real pools, and starts follow stable school-id order", async () => {
        const order: string[] = []; let live = 0, peak = 0;
        const spec = counting(async (session) => {
            order.push(TenantContext.getSchoolId()); live++; peak = Math.max(peak, live);
            try { await session.run(db => db.$queryRaw`SELECT 1 FROM pg_sleep(0.15)`); } finally { live--; }
        });
        const all = [n1, n2, n3, brokenTable, brokenColumn];
        const k2 = await run(new FakePopulation(all.map(asCandidate).reverse()), { k: 2 }, spec);
        assert.ok(peak <= 2, `reader saw ${peak} schools at once`);
        assert.equal(k2.result.diagnostics.peakConcurrent, 2);
        const pools = getDatabasePoolMetrics().tenant;
        assert.ok(pools.pools <= pools.maxPools);

        order.length = 0;
        await run(new FakePopulation(all.map(asCandidate)), { k: 1 }, spec);
        assert.deepEqual(order, all.map(s => s.schoolId).sort(), "K = 1: schools start strictly in id order");
        await waitFor(() => connectionsActive() === 0);
    });

    it("under pool pressure the gate drops to one school at a time (real runner; pressure signal from the probe)", async () => {
        let live = 0, peak = 0;
        const spec = counting(async (session) => { live++; peak = Math.max(peak, live); try { await session.run(db => db.$queryRaw`SELECT 1 FROM pg_sleep(0.1)`); } finally { live--; } });
        const squeezed: PoolPressureProbe = { maxTenantPools: tenantPoolPressureProbe.maxTenantPools, sample: () => ({ capacityWaiters: 1, connectionsWaiting: 0 }) };
        const { result } = await run(new FakePopulation([n1, n2, n3].map(asCandidate)), { k: 3, pressure: squeezed }, spec);
        assert.equal(peak, 1);
        assert.equal(result.coverage.complete, true);
        const real = tenantPoolPressureProbe.sample();
        assert.ok(Number.isInteger(real.capacityWaiters) && Number.isInteger(real.connectionsWaiting), "the real probe reads the pool manager's counters");
    });

    it("read-only is enforced: neither an ORM write nor a raw DELETE inside the aggregator changes anything", async () => {
        await n2.run(() => (getTenantClient() as any).schoolSettingValue.create({ data: { key: "s2-probe-keep", value: {} } }));
        const spec = counting(async (session, schema) => {
            if (schema === n1.schemaName) await session.run((db: any) => db.schoolSettingValue.create({ data: { key: "s2-probe-write", value: {} } }));
            if (schema === n2.schemaName) await session.run(db => db.$executeRawUnsafe(`DELETE FROM "SchoolSettingValue" WHERE key = 's2-probe-keep'`));
        });
        const { result } = await run(new FakePopulation([n1, n2, n3].map(asCandidate)), { k: 3 }, spec);
        assert.equal(result.coverage.readSchools, 1);
        assert.equal(result.coverage.unreadableByReason.unknown, 2, "a write attempt is a failed read (PostgreSQL 25006), never a silent success");
        const wrote = await n1.run(() => (getTenantClient() as any).schoolSettingValue.count({ where: { key: "s2-probe-write" } }));
        const kept  = await n2.run(() => (getTenantClient() as any).schoolSettingValue.count({ where: { key: "s2-probe-keep" } }));
        assert.equal(wrote, 0); assert.equal(kept, 1);
        await assertNoSettingLeak(n1);
    });

    it("nothing the aggregator returned in this file contains a school id, a schema name or a row value", () => {
        const wire = JSON.stringify(everyResult);
        assert.ok(everyResult.length >= 8);
        for (const s of [n1, n2, n3, brokenTable, brokenColumn]) { assert.ok(!wire.includes(s.schoolId)); assert.ok(!wire.includes(s.schemaName)); }
        assert.doesNotMatch(wire, /Synthetic|firstName|lastName|test_school_/);
    });
});

/* Item 4: the platform (public database) reads run through the SAME read-only + database-side timeout mechanism, on the REAL public client.
   Nothing here locks or writes platform tables: it uses pg_sleep and a refused CREATE SCHEMA only. */
describe("platform population reads on the real public client: read-only, database-side timeout, nothing left behind", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let admin: Pool;
    const realTransaction: PlatformTransactionRunner = (fn, options) => prisma.$transaction(fn as any, options);
    const waitFor = async (check: () => Promise<boolean>, ms = 4_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await sleep(50); } return check(); };

    before(() => { admin = new Pool({ connectionString: testDatabaseUrl, max: 2 }); });
    after(async () => { await admin.end(); });

    it("a slow platform statement (pg_sleep 37 s) is cancelled BY THE DATABASE at the budget, classified `timeout`, and no statement stays in pg_stat_activity", async () => {
        const t0 = Date.now();
        await assert.rejects(
            runBoundedPlatformRead<any, unknown>(realTransaction, { timeoutMs: 800 }, (tx) => tx.$queryRaw`SELECT 1 FROM pg_sleep(37)`),
            (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 6_000, `took ${elapsed} ms: the 37 s sleep must have been cancelled, not waited for`);
        const gone = await waitFor(async () => (await admin.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle' AND query LIKE '%pg_sleep(37)%'`)).rows[0].n === 0);
        assert.ok(gone, "pg_stat_activity still shows the sleeping platform statement");
        process.stdout.write(`S2_PLATFORM_TIMEOUT_EVIDENCE ${JSON.stringify({ requestedSleepSeconds: 37, budgetMs: 800, elapsedMs: elapsed, sleepingStatementsAfter: 0 })}\n`);
    });

    it("the statement timeout does not outlive the transaction: no pooled public connection keeps it", async () => {
        const seen = await Promise.all(Array.from({ length: 8 }, async () => (await prisma.$queryRaw<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v`)[0].v));
        for (const v of seen) assert.equal(v, "0", "baseline statement_timeout on the public pool");
    });

    it("platform reads are READ ONLY: a write attempt inside the bounded read is refused by PostgreSQL (25006) and changes nothing", async () => {
        const probe = `s2_ro_probe_${Date.now().toString(36)}`;
        await assert.rejects(
            runBoundedPlatformRead<any, unknown>(realTransaction, { timeoutMs: 3_000 }, (tx) => tx.$executeRawUnsafe(`CREATE SCHEMA ${probe}`)),
            (e: unknown) => e instanceof TenantReadFailure && e.reason === "unknown");
        const exists = (await admin.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1`, [probe])).rows[0].n;
        assert.equal(exists, 0);
    });

    it("the real source: listCandidates and stillUnchanged run bounded and return platform School facts only", async () => {
        const src = new PrismaTenantPopulationSource(realTransaction);
        const list = await src.listCandidates({ timeoutMs: 5_000 });
        assert.ok(Array.isArray(list));
        for (const c of list) assert.deepEqual(Object.keys(c).sort(), ["id", "provisioned", "schemaName"]);
        const unchanged = await src.stillUnchanged(list.slice(0, 5), { timeoutMs: 5_000 });
        assert.ok(unchanged instanceof Set);
        await assert.rejects(src.listCandidates({ timeoutMs: 0 }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
    });
});

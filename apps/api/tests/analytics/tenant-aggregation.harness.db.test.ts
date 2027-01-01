/* Smoke test of the evidence harness on a TINY synthetic population (CI database only). It proves the harness provisions, measures,
   reports and CLEANS UP. The numbers it prints are a smoke run, not a measurement and not a D15 result. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { HarnessCleanupError } from "../../scripts/tenant-aggregation-harness";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";

describe("tenant aggregation evidence harness (smoke, tiny N)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    it("provisions synthetic schemas, reports numbers only, and drops every schema it created", async () => {
        const { runHarness } = await import("../../scripts/tenant-aggregation-harness");
        const out = await runHarness({ databaseUrl: testDatabaseUrl!, confirmDatabase: new URL(testDatabaseUrl!).pathname.slice(1), schools: 4, studentsPerSchool: 40, concurrency: 2, runs: 3, schoolTimeoutMs: 3_000, deadlineMs: 10_000 });
        assert.match(out.label, /SYNTHETIC/);
        assert.equal(out.latencyMs.n, 3);
        assert.equal(out.unavailableRuns, 0);
        for (const r of out.perRun as any[]) { assert.equal(r.complete, true); assert.equal(r.read, 4); assert.equal(r.students, 4 * 36, "40 students, every 10th inactive, every 20th graduated => 36 active"); assert.ok(r.peakConcurrent <= 2); }
        assert.doesNotMatch(JSON.stringify(out), /harness_s2_|hid-/, "the report carries no schema name or school id");
        const admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        try { assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE $1`, [`harness_s2_${out.runId}_%`])).rows[0].n, 0, "all harness schemas were dropped"); }
        finally { await admin.end(); }
        process.stdout.write(`S2_HARNESS_SMOKE ${JSON.stringify({ inputs: out.inputs, latencyMs: out.latencyMs, poolPressure: out.poolPressure, data: out.data })}\n`);
    });

    it("leaves no sampling timer and no schema behind, on a normal run and on a run whose aggregations fail", async () => {
        const { runHarness } = await import("../../scripts/tenant-aggregation-harness");
        const timers = () => (process as any).getActiveResourcesInfo().filter((r: string) => r === "Timeout").length;
        const admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        try {
            for (const [label, over] of [["normal", {}], ["failing (1 ms budgets)", { schoolTimeoutMs: 1, deadlineMs: 1 }]] as const) {
                const before = timers();
                const out = await runHarness({ databaseUrl: testDatabaseUrl!, confirmDatabase: new URL(testDatabaseUrl!).pathname.slice(1), schools: 2, studentsPerSchool: 10, concurrency: 2, runs: 3, schoolTimeoutMs: 3_000, deadlineMs: 10_000, ...over });
                await new Promise(r => setTimeout(r, 50));
                assert.ok(timers() <= before, `${label}: ${timers() - before} timer(s) left running`);
                assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE $1`, [`harness_s2_${out.runId}_%`])).rows[0].n, 0, `${label}: schemas dropped`);
                process.stdout.write(`S2_HARNESS_CLEANUP ${JSON.stringify({ case: label, unavailableRuns: out.unavailableRuns, completeRuns: (out.perRun as any[]).filter(r => r.complete).length })}\n`);
            }
        } finally { await admin.end(); }
    });

    /* Items 2 and 3 against the real database. */
    const dbName = () => new URL(testDatabaseUrl!).pathname.slice(1);
    const exists = async (admin: Pool, schema: string) => (await admin.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1`, [schema])).rows[0].n === 1;
    const dropOwnedBy = async (admin: Pool, runId: string) => { for (const r of (await admin.query(`SELECT nspname FROM pg_namespace WHERE nspname LIKE $1`, [`harness_s2_${runId}_%`])).rows) await admin.query(`DROP SCHEMA "${r.nspname}" CASCADE`); };
    const opts = (runId: string, over: object = {}) => ({ databaseUrl: testDatabaseUrl!, confirmDatabase: dbName(), runId, schools: 2, studentsPerSchool: 5, concurrency: 2, runs: 1, schoolTimeoutMs: 3_000, deadlineMs: 10_000, ...over });

    it("a schema-name COLLISION never drops the pre-existing schema (nothing is owned until CREATE SCHEMA succeeds)", async () => {
        const { runHarness } = await import("../../scripts/tenant-aggregation-harness");
        const admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        try {
            for (const [label, collideIndex] of [["first schema collides", "0000"], ["second schema collides, first was created by this run", "0001"]] as const) {
                const runId = collideIndex === "0000" ? "c0111de0" : "c0111de1";
                const victim = `harness_s2_${runId}_${collideIndex}`;
                await admin.query(`CREATE SCHEMA "${victim}"`);
                await admin.query(`CREATE TABLE "${victim}"."precious" (v int)`);
                await admin.query(`INSERT INTO "${victim}"."precious" VALUES (42)`);
                try {
                    await assert.rejects(runHarness(opts(runId)), (e: any) => e.code === "42P06" || /already exists/.test(e.message), label);
                    assert.ok(await exists(admin, victim), `${label}: the pre-existing schema was dropped`);
                    assert.equal((await admin.query(`SELECT v FROM "${victim}"."precious"`)).rows[0].v, 42, `${label}: its data is intact`);
                    if (collideIndex === "0001") assert.ok(!(await exists(admin, `harness_s2_${runId}_0000`)), "the schema this run DID create was dropped");
                    process.stdout.write(`S2_HARNESS_COLLISION ${JSON.stringify({ case: label, preExistingSchemaSurvived: true, preExistingRowSurvived: true, ownSchemaDropped: collideIndex === "0001" ? true : null })}\n`);
                } finally { await dropOwnedBy(admin, runId); }
            }
        } finally { await admin.end(); }
    });

    /** A real pool whose DROP SCHEMA is refused: the schemas the run created really stay behind. */
    const poolRefusingDrops = () => {
        const pool = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        const original = pool.query.bind(pool) as (...a: any[]) => Promise<any>;
        (pool as any).query = (text: any, ...rest: any[]) => /^\s*DROP SCHEMA/i.test(String(typeof text === "string" ? text : text?.text)) ? Promise.reject(new Error("drop refused (test)")) : original(text, ...rest);
        return pool;
    };

    it("a DROP that fails makes the run FAIL (HarnessCleanupError), never a success result; the pool is still closed", async () => {
        const { runHarness } = await import("../../scripts/tenant-aggregation-harness");
        const admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        const runId = "c1ea0001"; let pool!: Pool;
        try {
            await assert.rejects(runHarness(opts(runId, { createPool: () => (pool = poolRefusingDrops()) })), (e: unknown) => {
                assert.ok(e instanceof HarnessCleanupError);
                assert.deepEqual(e.failures.map(f => f.target).sort(), [`harness_s2_${runId}_0000`, `harness_s2_${runId}_0001`]);
                return true;
            });
            assert.equal((pool as any).ended, true, "the admin pool was closed even though cleanup failed");
            assert.ok(await exists(admin, `harness_s2_${runId}_0000`), "the orphan is still there, which is exactly why the run must not report success");
            process.stdout.write(`S2_HARNESS_CLEANUP_FAILURE ${JSON.stringify({ outcome: "HarnessCleanupError", orphanedSchemasReported: 2, poolClosed: true })}\n`);
        } finally { await dropOwnedBy(admin, runId); await admin.end(); }
    });

    it("a failed run plus a failed cleanup: the ORIGINAL error is thrown, with the cleanup failures attached", async () => {
        const { runHarness } = await import("../../scripts/tenant-aggregation-harness");
        const admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        const runId = "c1ea0002"; const victim = `harness_s2_${runId}_0001`; let pool!: Pool;
        await admin.query(`CREATE SCHEMA "${victim}"`);
        try {
            await assert.rejects(runHarness(opts(runId, { createPool: () => (pool = poolRefusingDrops()) })), (e: any) => {
                assert.ok(!(e instanceof HarnessCleanupError), "the primary error must not be replaced by the cleanup error");
                assert.match(e.message, /already exists/);
                assert.deepEqual(e.cleanupFailures.map((f: any) => f.target), [`harness_s2_${runId}_0000`]);
                return true;
            });
            assert.equal((pool as any).ended, true);
            assert.ok(await exists(admin, victim), "the colliding pre-existing schema was never touched");
        } finally { await dropOwnedBy(admin, runId); await admin.end(); }
    });

    it("D15 extension on a tiny population: control/treatment, saturation, fault scenarios, JSON + summary, cleanup proof", async () => {
        const { runHarness } = await import("../../scripts/tenant-aggregation-harness");
        const out = await runHarness({
            databaseUrl: testDatabaseUrl!, confirmDatabase: new URL(testDatabaseUrl!).pathname.slice(1), schools: 8, studentsPerSchool: 1, profile: "light", concurrency: 2, runs: 2, schoolTimeoutMs: 800, deadlineMs: 4_000,
            load: { aggregationClients: 1, schoolClients: 2, durationMs: 800, warmupMs: 200, aggregationThinkMs: 50, schoolThinkMs: 20, activeSchools: 2, pairs: 1, saturationFactor: 2, saturationDurationMs: 600, faultSchools: 3 },
        });
        process.stdout.write(`S2_HARNESS_D15_CHECKS ${JSON.stringify(out.evaluation.checks)}\n`);
        assert.notEqual(out.evaluation.verdict, "all_thresholds_met", "8 schools can never be a D15 pass");
        assert.ok(out.evaluation.conditions.some(c => /target is 120/.test(c)));
        assert.equal(out.semantics.invariantViolations, 0, JSON.stringify(out.semantics.examples));
        assert.deepEqual(out.load!.phases.map(p => p.kind).sort(), ["control", "treatment"]);
        const control = out.load!.phases.find(p => p.kind === "control")!, treatment = out.load!.phases.find(p => p.kind === "treatment")!;
        assert.ok(control.schoolRequests.requests > 0 && treatment.schoolRequests.requests > 0);
        assert.equal(control.aggregation.requests, 0, "the control arm makes no aggregation requests");
        assert.ok(treatment.aggregation.requests > 0);
        assert.notEqual(out.load!.errorRate.deltaPp, null);
        const sc = (out.semantics as any).scenarios;
        assert.deepEqual([sc.stuckTenant, sc.partialUnreadable, sc.allUnreadable503, sc.deadline], [true, true, true, true], JSON.stringify(sc.detail));
        assert.match(String(out.environment.postgres.version), /PostgreSQL/);
        assert.deepEqual(out.cleanup, { schoolsCreated: 8, schemasRemaining: 0 });
        assert.match(out.summaryMarkdown, /## Verdict/);
        assert.doesNotMatch(JSON.stringify(out) + out.summaryMarkdown, /harness_s2_|hid-|postgresql:\/\/|schoolos_ci/, "no schema name, school id or connection string in the evidence");
        const admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        try {
            assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE $1`, [`harness_s2_${out.runId}_%`])).rows[0].n, 0);
            assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname LIKE $1`, [`harness_s2_${out.runId}_%`])).rows[0].n, 0);
        } finally { await admin.end(); }
        process.stdout.write(`S2_HARNESS_D15_SMOKE ${JSON.stringify({ verdict: out.evaluation.verdict, errorRate: out.load!.errorRate, scenarios: sc })}\n`);
    });
    it("wide profile + S5-shaped read + diagnostics on a tiny population: row counts, per-school timing, repetitions, cleanup", async () => {
        const { runHarness, ROW_PROFILES } = await import("../../scripts/tenant-aggregation-harness");
        const out = await runHarness({
            databaseUrl: testDatabaseUrl!, confirmDatabase: new URL(testDatabaseUrl!).pathname.slice(1), schools: 4, studentsPerSchool: 1, profile: "wide", concurrency: 2, runs: 1, schoolTimeoutMs: 3_000, deadlineMs: 10_000,
            load: { aggregationClients: 1, schoolClients: 2, durationMs: 600, warmupMs: 200, aggregationThinkMs: 50, schoolThinkMs: 20, activeSchools: 2, pairs: 2, saturationFactor: 0, faultSchools: 1, faultScenarios: false, readShape: "s5shape", minAggregationRequests: 3, maxDurationMs: 4_000 },
        });
        const w = ROW_PROFILES.wide;
        assert.deepEqual((out.data as any).rowCountsPerSchool, { student: w.students, staff: w.staff, membership: w.memberships, payment: w.payments, auditOutbox: 0 });
        assert.equal(out.semantics.invariantViolations, 0, JSON.stringify(out.semantics.examples));
        const reps = (out.load as any).repetitions as any[];
        assert.equal(reps.length, 2);
        assert.deepEqual(reps.map(r => r.order[0]), ["control", "treatment"], "order alternates between repetitions");
        const t = out.load!.phases.filter(p => p.kind === "treatment") as any[];
        for (const ph of t) {
            assert.ok(ph.aggregation.requests >= 3, "the window was extended until the minimum request count");
            assert.ok(ph.diagnostics.aggregationPerSchoolMs.schoolsTimed > 0);
            assert.ok(ph.diagnostics.poolCounterDelta.acquisitions >= 0);
            assert.ok(ph.diagnostics.eventLoopDelayMs.max >= 0);
            assert.ok(ph.diagnostics.callerWallVsAggregatorElapsedMs.n > 0);
        }
        assert.equal((out.environment as any).budgetPreflight.accepted, true);
        assert.deepEqual(out.cleanup, { schoolsCreated: 4, schemasRemaining: 0 });
        assert.doesNotMatch(JSON.stringify(out), /harness_s2_|hid-|postgresql:\/\//);
    });
});

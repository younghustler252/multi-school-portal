/* Smoke test of the evidence harness on a TINY synthetic population (CI database only). It proves the harness provisions, measures,
   reports and CLEANS UP. The numbers it prints are a smoke run, not a measurement and not a D15 result. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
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
});

/* The evidence harness must refuse an unsafe database BEFORE any connection or schema operation. Needs no database: if a connection were
   attempted, the spies below would count it. Runs in CI with the pg package; the pure rules are in tests/infrastructure/disposable-database-guard.test.ts. */
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { Pool } from "pg";
import { HarnessCleanupError, runHarness, type HarnessOptions } from "../../scripts/tenant-aggregation-harness";
import { UnsafeDatabaseTargetError } from "../../scripts/lib/disposable-database";

const CI = "postgresql://schoolos_ci:schoolos_ci@localhost:5432/schoolos_test";
const base = (over: Partial<HarnessOptions>): HarnessOptions => ({ databaseUrl: CI, confirmDatabase: "schoolos_test", schools: 1, studentsPerSchool: 1, concurrency: 2, runs: 1, schoolTimeoutMs: 1_000, deadlineMs: 2_000, ...over });

describe("evidence harness: unsafe database targets are refused before anything is opened", () => {
    let calls: { poolConnect: number; poolQuery: number; socket: number };
    let savedDatabaseUrl: string | undefined;
    beforeEach(() => {
        calls = { poolConnect: 0, poolQuery: 0, socket: 0 };
        savedDatabaseUrl = process.env.DATABASE_URL;
        process.env.DATABASE_URL = CI;                                              // the application's URL is the approved CI target in every case below
        mock.method(Pool.prototype, "connect", (() => { calls.poolConnect++; return Promise.reject(new Error("must not connect")); }) as any);
        mock.method(Pool.prototype, "query", (() => { calls.poolQuery++; return Promise.reject(new Error("must not query")); }) as any);
        mock.method(net.Socket.prototype, "connect", (() => { calls.socket++; throw new Error("must not open a socket"); }) as any);
    });
    afterEach(() => { mock.restoreAll(); if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedDatabaseUrl; });

    const cases: [string, Partial<HarnessOptions>][] = [
        ["ambiguous name `contest`", { databaseUrl: "postgresql://u:p@localhost:5432/contest", confirmDatabase: "contest" }],
        ["ambiguous name `production_test`", { databaseUrl: "postgresql://u:p@localhost:5432/production_test", confirmDatabase: "production_test" }],
        ["name that only contains test", { databaseUrl: "postgresql://u:p@localhost:5432/mytest", confirmDatabase: "mytest" }],
        ["remote host with an approved name", { databaseUrl: "postgresql://u:p@db.example.com:5432/schoolos_test" }],
        ["private-network host with an approved name", { databaseUrl: "postgresql://u:p@10.0.0.5:5432/schoolos_test" }],
        ["hosted provider host", { databaseUrl: "postgresql://u:p@db.abcdef.supabase.co:5432/schoolos_test" }],
        ["host overridden by the query string", { databaseUrl: `${CI}?host=db.example.com` }],
        ["no host (unix socket)", { databaseUrl: "postgresql:///schoolos_test" }],
        ["no URL at all", { databaseUrl: undefined as unknown as string }],
        ["valid-but-unapproved port 5433", { databaseUrl: "postgresql://schoolos_ci:schoolos_ci@localhost:5433/schoolos_test" }],
        ["valid-but-unapproved port 5544 on 127.0.0.1", { databaseUrl: "postgresql://u:p@127.0.0.1:5544/core_test", confirmDatabase: "core_test" }],
        ["suffixed name `schoolos_test_prod`", { databaseUrl: "postgresql://u:p@localhost:5432/schoolos_test_prod", confirmDatabase: "schoolos_test_prod" }],
        ["suffixed name `core_test_live`", { databaseUrl: "postgresql://u:p@localhost:5432/core_test_live", confirmDatabase: "core_test_live" }],
        ["confirmation missing", { confirmDatabase: "" }],
        ["confirmation for a different database", { confirmDatabase: "core_test" }],
        ["confirmation in the wrong case", { confirmDatabase: "SCHOOLOS_TEST" }],
    ];
    for (const [name, over] of cases) {
        it(`refuses: ${name}`, async () => {
            await assert.rejects(runHarness(base(over)), (e: unknown) => e instanceof UnsafeDatabaseTargetError);
            assert.deepEqual(calls, { poolConnect: 0, poolQuery: 0, socket: 0 }, "a connection or query was attempted before the safety check refused");
        });
    }

    it("refuses when the application's DATABASE_URL is a different target (the tenant pools would not match the harness)", async () => {
        for (const other of ["postgresql://u:p@localhost:5432/core_test", "postgresql://u:p@db.example.com:5432/schoolos_test", "postgresql://nobody:nobody@127.0.0.1:1/none", ""]) {
            if (other === "") delete process.env.DATABASE_URL; else process.env.DATABASE_URL = other;
            await assert.rejects(runHarness(base({})), (e: unknown) => e instanceof UnsafeDatabaseTargetError, other);
        }
        assert.deepEqual(calls, { poolConnect: 0, poolQuery: 0, socket: 0 });
    });

    it("the harness never rewrites DATABASE_URL", async () => {
        await assert.rejects(runHarness(base({ databaseUrl: "postgresql://u:p@db.example.com:5432/schoolos_test" })));
        assert.equal(process.env.DATABASE_URL, CI);
    });
});

/* Items 2 and 3 without a database: a fake pool records what the harness does with it. */
describe("evidence harness: the pool is always closed, and cleanup problems are never silent (no database)", () => {
    let savedDatabaseUrl: string | undefined;
    beforeEach(() => { savedDatabaseUrl = process.env.DATABASE_URL; process.env.DATABASE_URL = CI; });
    afterEach(() => { if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedDatabaseUrl; });

    const fakePool = (identity: () => Promise<unknown>) => {
        const f = { queries: [] as string[], ended: 0, endFails: false,
            query: async (text: string) => { f.queries.push(text); return identity(); },
            connect: async () => { throw new Error("connect must not be reached"); },
            end: async () => { f.ended++; if (f.endFails) throw new Error("end failed"); } };
        return f;
    };
    const run = (pool: ReturnType<typeof fakePool>, over: Partial<HarnessOptions> = {}) => runHarness(base({ createPool: () => pool as unknown as Pool, ...over }));

    it("the identity query fails: that error is thrown, the pool is closed once, nothing else was sent", async () => {
        const pool = fakePool(async () => { throw new Error("identity query failed"); });
        await assert.rejects(run(pool), /identity query failed/);
        assert.equal(pool.ended, 1);
        assert.deepEqual(pool.queries, ["SELECT current_database() AS db"]);
    });

    it("the connected database is not the confirmed one: refused, pool closed, no DDL", async () => {
        const pool = fakePool(async () => ({ rows: [{ db: "something_else" }] }));
        await assert.rejects(run(pool), /not the confirmed one/);
        assert.equal(pool.ended, 1);
        assert.equal(pool.queries.length, 1);
    });

    it("migrations cannot be loaded: that error is thrown, the pool is closed, no schema was created", async () => {
        const pool = fakePool(async () => ({ rows: [{ db: "schoolos_test" }] }));
        await assert.rejects(run(pool, { migrationsDir: "/nonexistent/tenant-migrations-dir" }), /ENOENT/);
        assert.equal(pool.ended, 1);
        assert.ok(pool.queries.every(q => !/SCHEMA/i.test(q)), "no schema operation before the migrations were loaded");
    });

    it("a pool that fails to close is reported as a cleanup failure, never as success", async () => {
        const pool = fakePool(async () => ({ rows: [{ db: "schoolos_test" }] }));
        pool.endFails = true;
        await assert.rejects(run(pool, { migrationsDir: "/nonexistent/tenant-migrations-dir" }), (e: any) => /ENOENT/.test(e.message) && e.cleanupFailures?.[0]?.target === "(admin pool)");
    });

    it("a bad run id is refused before any pool exists", async () => {
        let created = 0;
        await assert.rejects(runHarness(base({ runId: "../../x", createPool: () => { created++; return {} as Pool; } })), /runId/);
        assert.equal(created, 0);
    });

    it("HarnessCleanupError names what is left and carries no connection details", () => {
        const e = new HarnessCleanupError([{ target: "harness_s2_0123abcd_0000", message: "boom" }]);
        assert.equal(e.code, "HARNESS_CLEANUP_FAILED");
        assert.match(e.message, /harness_s2_0123abcd_0000/);
        assert.doesNotMatch(e.message, /schoolos_ci|postgresql:/);
    });
});

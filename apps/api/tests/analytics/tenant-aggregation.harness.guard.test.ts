/* The evidence harness must refuse an unsafe database BEFORE any connection or schema operation. Needs no database: if a connection were
   attempted, the spies below would count it. Runs in CI with the pg package; the pure rules are in tests/infrastructure/disposable-database-guard.test.ts. */
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { Pool } from "pg";
import { runHarness, type HarnessOptions } from "../../scripts/tenant-aggregation-harness";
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

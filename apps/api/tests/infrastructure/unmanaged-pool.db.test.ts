/* R0.5 — plain pg pools used by provisioning and scripts are bounded, named and closed (real PostgreSQL). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { acquireClientOrEnd, createBoundedPool } from "../../src/infrastructure/database/prisma/pool/unmanaged-pool";

describe("bounded plain pg pool (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    it("never holds more connections than max, even with many concurrent queries; they are named; end() leaves none", async () => {
        const app = `unmanaged-test-${process.pid}-${Date.now() % 100000}`;
        const admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        const count = async () => (await admin.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE application_name = $1`, [`${app}:script`])).rows[0].n as number;
        const pool = createBoundedPool({ connectionString: testDatabaseUrl!, purpose: "script", max: 2, applicationName: app });
        let peak = 0, sampling = true;
        const sampler = (async () => { while (sampling) { peak = Math.max(peak, await count()); await new Promise(r => setTimeout(r, 5)); } })();
        await Promise.all(Array.from({ length: 30 }, () => pool.query("SELECT pg_sleep(0.05)")));   // 30 queries, 2 connections
        sampling = false; await sampler;
        assert.ok(peak >= 1 && peak <= 2, `peak server connections ${peak} must be within max 2`);
        await pool.end();
        assert.equal(pool.ended, true, "the pool reports itself closed as soon as end() returns");
        assert.equal(pool.totalCount, 0, "and holds no client-side connection (checked immediately, no waiting)");
        // pool.end() resolves when the client side is closed; the server needs a moment to drop the sessions, so poll instead of checking once
        const deadline = Date.now() + 5_000;
        while (await count() !== 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
        assert.equal(await count(), 0, "no connection survives end()");
        await admin.end();
    });
    it("a query that cannot get a connection fails at the connection timeout instead of waiting forever", async () => {
        const pool = createBoundedPool({ connectionString: testDatabaseUrl!, purpose: "script", max: 1, connectionTimeoutMs: 300 });
        const held = await pool.connect();
        const started = Date.now();
        await assert.rejects(pool.query("SELECT 1"), /timeout/i);
        assert.ok(Date.now() - started < 3_000);
        held.release(); await pool.end();
    });
    it("refuses a missing or invalid max (no hidden default)", () => {
        assert.throws(() => createBoundedPool({ connectionString: "postgresql://x/y", purpose: "t", max: 0 }), /max must be/);
        assert.throws(() => createBoundedPool({ connectionString: "postgresql://x/y", purpose: "t", max: undefined as unknown as number }), /max must be/);
    });
    it("acquireClientOrEnd: a failed first connection ends the pool before the error is rethrown (no pool left behind)", async () => {
        const pool = createBoundedPool({ connectionString: "postgresql://nobody:x@127.0.0.1:1/none", purpose: "provision", max: 2, connectionTimeoutMs: 300 });
        assert.equal(pool.ended, false);
        await assert.rejects(acquireClientOrEnd(pool));
        assert.equal(pool.ended, true, "pool.end() ran in the failure path");
        assert.equal(pool.totalCount, 0);
    });
    it("acquireClientOrEnd: on success the caller gets a usable client and ends the pool itself", async () => {
        const pool = createBoundedPool({ connectionString: testDatabaseUrl!, purpose: "provision", max: 2 });
        const client = await acquireClientOrEnd(pool);
        try { assert.equal((await client.query("SELECT 1 AS n")).rows[0].n, 1); } finally { client.release(); await pool.end(); }
        assert.equal(pool.ended, true);
    });
});

/* R0.5 — plain pg pools used by provisioning and scripts are bounded, named and closed (real PostgreSQL). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { createBoundedPool } from "../../src/infrastructure/database/prisma/pool/unmanaged-pool";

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
});

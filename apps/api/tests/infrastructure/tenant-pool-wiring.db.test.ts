/* R0.5 — the REAL wiring (prisma.client.ts: getTenantClient + TenantContext + withTenantTransaction + disconnectPrisma),
   not just the manager on its own. Isolation and bounds are checked through the same entry points the application uses. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";

const APP = `wiring-${process.pid}-${Date.now() % 100000}`;
process.env.DB_APPLICATION_NAME = APP;               // this process's connections are the only ones with this name
process.env.DB_TENANT_POOL_MAX_TENANTS = "3";
process.env.DB_TENANT_POOL_CONNECTIONS = "2";
process.env.DB_TENANT_POOL_CAPACITY_WAIT_MS = "20000";

const SCHEMAS = Array.from({ length: 8 }, (_, i) => `school_wiring_${process.pid}_${i}`);

describe("tenant pools through the real client wiring", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let admin: Pool;
    let mod: typeof import("../../src/infrastructure/database/prisma/prisma.client");
    let ctx: typeof import("../../src/infrastructure/database/prisma/tenant.context");
    const connections = async (kind: "tenant" | "public") =>
        (await admin.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE application_name = $1`, [`${APP}:${kind}`])).rows[0].n as number;
    const inSchema = <T>(i: number, fn: () => Promise<T>) => ctx.TenantContext.run({ tenantSchema: SCHEMAS[i], schoolId: `s${i}` }, fn);

    before(async () => {
        admin = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        for (const s of SCHEMAS) await admin.query(`CREATE SCHEMA "${s}"; CREATE TABLE "${s}".marker(v text); INSERT INTO "${s}".marker VALUES ('${s}')`);
        mod = await import("../../src/infrastructure/database/prisma/prisma.client");
        ctx = await import("../../src/infrastructure/database/prisma/tenant.context");
    });
    after(async () => {
        await mod.disconnectPrisma({ drainTimeoutMs: 2_000 });
        for (const s of SCHEMAS) await admin.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
        await admin.end();
    });

    it("concurrent requests for 8 schools over 3 pools: each request sees only its own school, and pools and server connections stay within the bound", async () => {
        let peakPools = 0, peakConn = 0, sampling = true;
        const sampler = (async () => { while (sampling) {
            peakPools = Math.max(peakPools, mod.getDatabasePoolMetrics().tenant.pools); peakConn = Math.max(peakConn, await connections("tenant"));
            await new Promise(r => setTimeout(r, 4)); } })();
        let next = 0;
        await Promise.all(Array.from({ length: 12 }, async () => { while (next < 160) {
            const i = (next++ * 5) % 8;
            const row = await inSchema(i, async () => (await mod.getTenantClient().$queryRawUnsafe<Array<{ s: string; v: string }>>(`SELECT current_schema() s, (SELECT v FROM marker) v`))[0]);
            assert.deepEqual(row, { s: SCHEMAS[i], v: SCHEMAS[i] });
        } }));
        sampling = false; await sampler;
        assert.ok(peakPools >= 2 && peakPools <= 3, `pools peaked at ${peakPools}`);
        assert.ok(peakConn >= 1 && peakConn <= 3 * 2, `server connections peaked at ${peakConn}`);
        assert.ok(mod.getDatabasePoolMetrics().tenant.counters.poolsOpened > 3, "schools must have churned through the 3 slots");
    });

    it("withTenantTransaction writes land in the right school only, and a rollback leaves nothing behind", async () => {
        await inSchema(1, () => mod.withTenantTransaction(async (tx) => { await tx.$executeRawUnsafe(`INSERT INTO marker VALUES ('committed-in-1')`); }));
        await assert.rejects(inSchema(2, () => mod.withTenantTransaction(async (tx) => { await tx.$executeRawUnsafe(`INSERT INTO marker VALUES ('rolled-back')`); throw new Error("boom"); })), /boom/);
        const rows = async (s: string) => (await admin.query(`SELECT v FROM "${s}".marker ORDER BY v`)).rows.map(r => r.v);
        assert.deepEqual(await rows(SCHEMAS[1]), ["committed-in-1", SCHEMAS[1]].sort());
        assert.deepEqual(await rows(SCHEMAS[2]), [SCHEMAS[2]]);
        assert.deepEqual(await rows(SCHEMAS[0]), [SCHEMAS[0]], "no other school was touched");
    });

    it("disconnectPrisma closes the tenant pools AND the public pool, and the client can be used again afterwards", async () => {
        await mod.prisma.$queryRawUnsafe(`SELECT 1`);
        assert.ok(await connections("public") >= 1);
        await mod.disconnectPrisma({ drainTimeoutMs: 2_000 });
        for (const kind of ["tenant", "public"] as const) {           // the server needs a moment to drop closed sessions: poll instead of checking once
            const deadline = Date.now() + 5_000;
            while (await connections(kind) !== 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
            assert.equal(await connections(kind), 0, `no ${kind} connection survives disconnectPrisma`);
        }
        assert.equal(mod.getDatabasePoolMetrics().tenant.pools, 0);
        assert.deepEqual((await inSchema(3, () => mod.getTenantClient().$queryRawUnsafe<any[]>(`SELECT current_schema() s`)))[0], { s: SCHEMAS[3] });
    });
});

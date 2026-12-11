/* R0.5 — bounded tenant pool lifecycle, proved against a real PostgreSQL.
   Each acceptance criterion has its own test. Ordering is decided by gates and an injectable clock, never by sleeping:
   the only timers are the ones under test (capacity wait, connection timeout) and deadlock guards. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg, { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { PrismaClient as TenantPrismaClient } from "../../src/generated/tenant/client";
import { TenantPoolManager } from "../../src/infrastructure/database/prisma/pool/tenant-pool-manager";
import { PoolSettings, resolvePoolSettings } from "../../src/infrastructure/database/prisma/pool/pool.settings";

const RUN = `${process.pid}_${Date.now() % 100000}`;
const schemaOf = (n: number) => `school_pooltest_${RUN}_${n}`;
const SCHEMAS = Array.from({ length: 12 }, (_, i) => schemaOf(i));

let admin: Pool;
let appCounter = 0;
const managers: Array<TenantPoolManager<TenantPrismaClient>> = [];

function makeManager(over: Partial<PoolSettings> = {}, clock?: () => number) {
    const applicationName = `pooltest-${RUN}-${appCounter++}`;
    const manager = new TenantPoolManager<TenantPrismaClient>(
        resolvePoolSettings({ databaseUrl: testDatabaseUrl!, applicationName, sweepIntervalMs: 3_600_000, capacityWaitMs: 20_000, ...over }),
        (adapter) => new TenantPrismaClient({ adapter }), clock);
    managers.push(manager);
    return { manager, tenantApp: `${applicationName}:tenant`, publicApp: `${applicationName}:public` };
}
const connectionsOf = async (app: string) => (await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()`, [app])).rows[0].n as number;
const whoAmI = (c: TenantPrismaClient) => c.$queryRawUnsafe<Array<{ s: string; v: string }>>(`SELECT current_schema() AS s, (SELECT v FROM marker WHERE v LIKE 'school_%' LIMIT 1) AS v`).then(r => r[0]);
/** Prisma queries are lazy: they start only when awaited or then()-ed. Use this to start one and keep the promise. */
// NOTE: never select a void column (pg_sleep(), pg_advisory_xact_lock()) through $queryRaw; use FROM pg_sleep(n) or $executeRaw.
const start = <T>(query: PromiseLike<T>): Promise<T> => Promise.resolve(query);
const gate = () => { let open!: () => void; const opened = new Promise<void>(r => { open = r; }); return { opened, open }; };
const guarded = <T>(p: Promise<T>, what: string, ms = 20_000): Promise<T> => {
    let t: NodeJS.Timeout;
    return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`timed out: ${what}`)), ms); })]).finally(() => clearTimeout(t));
};
/** Runs `count` jobs with at most `limit` running at once. */
async function runLimited(count: number, limit: number, job: (i: number) => Promise<void>) {
    let next = 0;
    await Promise.all(Array.from({ length: limit }, async () => { while (next < count) { const i = next++; await job(i); } }));
}
/** Waits (by looking at the manager's own state) until `predicate` holds. */
async function until(predicate: () => boolean | Promise<boolean>, what: string) {
    await guarded((async () => { while (!(await predicate())) await new Promise(r => setImmediate(r)); })(), what);
}

describe("tenant pool lifecycle (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    before(async () => {
        admin = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        for (const [i, s] of SCHEMAS.entries()) {
            await admin.query(`CREATE SCHEMA "${s}"; CREATE TABLE "${s}".marker(v text); INSERT INTO "${s}".marker VALUES ('${s}');`);
            await admin.query(`CREATE TABLE "${s}".only_here_${i}(id int)`);
        }
    });
    after(async () => {
        for (const m of managers) await m.shutdown({ drainTimeoutMs: 2_000 }).catch(() => undefined);
        for (const s of SCHEMAS) await admin.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
        await admin.end();
    });

    it("ISOLATION: under concurrent, interleaved access every client sees only its own schema; another schema's tables are not reachable by name", async () => {
        const { manager } = makeManager({ maxTenantPools: 4 });
        await runLimited(240, 16, async (i) => {
            const s = SCHEMAS[i % 8];
            const me = await whoAmI(manager.getClient(s));
            assert.deepEqual(me, { s, v: s });                                                   // right schema, right data, every time
        });
        // search_path is the routing: a table that exists only in schema 5 must not resolve from schema 0 (or after pools were recycled)
        await assert.rejects(manager.getClient(SCHEMAS[0]).$queryRawUnsafe(`SELECT * FROM only_here_5`), /only_here_5|does not exist/i);
        assert.equal((await manager.getClient(SCHEMAS[5]).$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM only_here_5`))[0].n, 0);
        // honest limit, pinned so nobody assumes more: a fully qualified name is a different matter (same database user); isolation here is by routing, not by privilege
        assert.equal((await manager.getClient(SCHEMAS[0]).$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM "${SCHEMAS[5]}".only_here_5`))[0].n, 0);
        await manager.shutdown();
    });

    it("BOUND: under tenant churn the pool count never exceeds the configured bound, and neither do real server connections", async () => {
        const MAX = 3, PER_POOL = 2;
        const { manager, tenantApp } = makeManager({ maxTenantPools: MAX, tenantPoolMax: PER_POOL });
        let peakPools = 0, peakConnections = 0, peakAllowed = 0, sampling = true;
        const sample = async () => {
            const before = manager.snapshot().tenant.pools;
            const connections = await connectionsOf(tenantApp);
            const after = manager.snapshot().tenant.pools;
            peakPools = Math.max(peakPools, before, after); peakConnections = Math.max(peakConnections, connections);
            peakAllowed = Math.max(peakAllowed, Math.max(before, after) * PER_POOL);
            assert.ok(before <= MAX && after <= MAX, `pools ${before}/${after} exceeded bound ${MAX}`);
            assert.ok(connections <= Math.max(before, after) * PER_POOL, `${connections} server connections for ${Math.max(before, after)} pools of ${PER_POOL}`);
        };
        const sampler = (async () => { while (sampling) { await sample(); await new Promise(r => setTimeout(r, 4)); } })();
        let seed = 7; const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
        await runLimited(400, 12, async () => {
            const s = SCHEMAS[rnd(12)];
            assert.equal((await whoAmI(manager.getClient(s))).s, s);                              // every request succeeds (waits for a slot rather than failing)
            await sample();
        });
        sampling = false; await sampler;
        const snap = manager.snapshot().tenant;
        assert.equal(peakPools, MAX, "the test must actually reach the bound");
        assert.ok(peakConnections > 0 && peakConnections <= MAX * PER_POOL);
        assert.ok(snap.counters.poolsOpened > MAX && snap.counters.capacityEvictions > 0, "12 tenants over 3 slots must have churned");
        assert.equal(snap.counters.capacityTimeouts, 0);
        await manager.shutdown();
    });

    it("SAFE EVICTION: a query that is running is never cut off; only an idle pool is evicted to make room", async () => {
        const { manager } = makeManager({ maxTenantPools: 2 });
        const a = manager.getClient(SCHEMAS[0]), b = manager.getClient(SCHEMAS[1]), c = manager.getClient(SCHEMAS[2]);
        const aRunning = start(a.$queryRawUnsafe<any[]>(`SELECT 'a-finished' AS v FROM pg_sleep(1.2)`));        // in flight on A
        await until(() => manager.snapshot().tenant.connections.active >= 1, "A's query to be running");
        await whoAmI(b);                                                                             // B takes the second slot, then goes idle
        const cResult = await guarded(whoAmI(c), "C's query (must evict idle B, not busy A)");      // needs a slot: B is the only idle pool
        assert.equal(cResult.s, SCHEMAS[2]);
        assert.equal((await aRunning)[0].v, "a-finished");                                           // A was untouched
        assert.ok(manager.snapshot().tenant.counters.capacityEvictions >= 1);
        await manager.shutdown();
    });

    it("SAFE EVICTION: an open transaction is not evicted, by idle sweep or by capacity pressure, and commits its work", async () => {
        let now = 1_000_000; const { manager } = makeManager({ maxTenantPools: 1, idleTtlMs: 1_000, capacityWaitMs: 20_000 }, () => now);
        const a = manager.getClient(SCHEMAS[0]), b = manager.getClient(SCHEMAS[1]);
        const hold = gate(), entered = gate();
        const tx = a.$transaction(async (t) => {
            await t.$executeRawUnsafe(`INSERT INTO marker VALUES ('written-in-tx')`);
            entered.open(); await hold.opened;                                                        // the transaction stays open until the test says so
            return (await t.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM marker`))[0].n;
        });
        await guarded(entered.opened, "transaction to start");
        now += 10 * 60_000; manager.sweep(); manager.sweep();                                        // long past the TTL
        assert.equal(manager.snapshot().tenant.openPools, 1, "sweep must not close the pool of an open transaction");
        const bQuery = whoAmI(b);                                                                    // needs the only slot -> queues behind the transaction
        await until(() => manager.snapshot().tenant.capacityWaiters === 1, "B to queue for a slot");
        assert.equal(manager.snapshot().tenant.openPools, 1, "capacity pressure must not close the pool of an open transaction");
        hold.open();
        assert.equal(await guarded(tx, "transaction"), 2);                                           // committed with both rows visible inside it
        assert.equal((await guarded(bQuery, "B after the transaction")).s, SCHEMAS[1]);              // and only then did B get the slot
        assert.equal((await admin.query(`SELECT count(*)::int AS n FROM "${SCHEMAS[0]}".marker WHERE v = 'written-in-tx'`)).rows[0].n, 1);
        await manager.shutdown();
    });

    it("IDLE EVICTION: an idle pool is closed after the TTL and its client dropped; a client someone still holds keeps working", async () => {
        let now = 5_000_000; const { manager, tenantApp } = makeManager({ maxTenantPools: 3, idleTtlMs: 1_000 }, () => now);
        const held = manager.getClient(SCHEMAS[3]);
        await whoAmI(held);
        assert.ok(manager.snapshot().tenant.openPools === 1 && await connectionsOf(tenantApp) >= 1);
        now += 500;  manager.sweep();  assert.equal(manager.snapshot().tenant.openPools, 1, "not idle long enough");
        now += 2_000; manager.sweep(); await until(() => manager.snapshot().tenant.pools === 0, "idle pool to be closed");
        await until(async () => await connectionsOf(tenantApp) === 0, "its connections to disappear from the server");
        manager.sweep();                                                                             // drops the now pool-less client from the cache
        assert.equal(manager.snapshot().tenant.cachedClients, 0);
        assert.deepEqual(await whoAmI(held), { s: SCHEMAS[3], v: SCHEMAS[3] });                      // stale reference: reopens through admission, still the right schema
        assert.equal(manager.snapshot().tenant.pools, 1);
        await manager.shutdown();
    });

    it("IDLE EVICTION (orphaned): a client dropped from the cache but still held by a caller reopens a pool that is STILL closed when idle, and never exceeds the bound", async () => {
        let now = 7_000_000; const { manager, tenantApp } = makeManager({ maxTenantPools: 2, idleTtlMs: 1_000 }, () => now);
        const held = manager.getClient(SCHEMAS[4]);
        await whoAmI(held);
        now += 2_000; manager.sweep(); await until(() => manager.snapshot().tenant.pools === 0, "idle pool to close");
        manager.sweep();                                                          // client dropped from the cache: the slot is now unreachable through the cache
        assert.equal(manager.snapshot().tenant.cachedClients, 0);
        assert.deepEqual(await whoAmI(held), { s: SCHEMAS[4], v: SCHEMAS[4] });  // stale reference reopens a pool
        assert.equal(manager.snapshot().tenant.pools, 1);
        const fresh = manager.getClient(SCHEMAS[4]);                              // the same school asked for again gets a second slot: both count against the bound
        await whoAmI(fresh);
        assert.ok(manager.snapshot().tenant.pools <= 2, "bound holds with an orphan and a fresh pool for one school");
        now += 5_000; manager.sweep();                                            // BOTH must be closed by idle time, orphan included
        await until(() => manager.snapshot().tenant.pools === 0, "orphaned pool to be closed by the idle sweep");
        await until(async () => await connectionsOf(tenantApp) === 0, "all its connections to disappear from the server");
        await manager.shutdown();
    });

    it("CLOSE LIFECYCLE (slow close): a close that outlasts the guard keeps its slot counted; a replacement pool cannot push real connections over the bound", async () => {
        const PER_POOL = 2;
        const { manager, tenantApp } = makeManager({ maxTenantPools: 1, tenantPoolMax: PER_POOL, closeGuardMs: 200 });
        const original = pg.Pool.prototype.end;
        pg.Pool.prototype.end = function (this: any, ...args: any[]) {                      // only this manager's pools close slowly: 1.5 s, far past the 200 ms guard
            if (this.options?.application_name !== tenantApp) return (original as any).apply(this, args);
            return new Promise(r => setTimeout(r, 1_500)).then(() => (original as any).apply(this, args));
        } as any;
        try {
            const a = manager.getClient(SCHEMAS[0]);
            await Promise.all([a.$queryRawUnsafe(`SELECT 1 AS n FROM pg_sleep(0.3)`), a.$queryRawUnsafe(`SELECT 1 AS n FROM pg_sleep(0.3)`)]);
            assert.equal(await connectionsOf(tenantApp), PER_POOL, "A holds its full set of connections");
            let peakConnections = 0, peakPools = 0, sawClosing = false, sampling = true;
            const sampler = (async () => { while (sampling) {
                peakConnections = Math.max(peakConnections, await connectionsOf(tenantApp));
                const t = manager.snapshot().tenant; peakPools = Math.max(peakPools, t.pools); sawClosing ||= t.closingPools > 0;
                await new Promise(r => setTimeout(r, 10)); } })();
            const started = Date.now();
            const me = await whoAmI(manager.getClient(SCHEMAS[1]));                          // needs A's slot: must wait for A to REALLY close
            const waited = Date.now() - started;
            sampling = false; await sampler;
            assert.equal(me.s, SCHEMAS[1]);
            assert.ok(waited >= 1_300, `the replacement waited for the real close (${waited} ms), not for the 200 ms guard`);
            assert.ok(sawClosing, "the closing pool was counted while it closed");
            assert.ok(peakPools <= 1, `live pools peaked at ${peakPools}`);
            assert.ok(peakConnections <= PER_POOL, `real server connections peaked at ${peakConnections}; the bound is ${PER_POOL}`);
            assert.ok(manager.snapshot().tenant.counters.closeTimeouts >= 1, "the guard did expire (callers stopped waiting) but the slot stayed counted");
        } finally { pg.Pool.prototype.end = original; await manager.shutdown({ drainTimeoutMs: 2_000 }); }
    });

    it("CLOSE LIFECYCLE (hung close): a pool that never finishes closing keeps its slot, new work fails with a retryable capacity error instead of hanging, and shutdown still returns", async () => {
        const { manager, tenantApp } = makeManager({ maxTenantPools: 1, tenantPoolMax: 2, closeGuardMs: 200, capacityWaitMs: 400 });
        const original = pg.Pool.prototype.end;
        const hung: Array<() => void> = [];
        pg.Pool.prototype.end = function (this: any, ...args: any[]) {                      // never finishes until the test releases it (dispose() calls end(), so this hangs the whole disposal)
            if (this.options?.application_name !== tenantApp) return (original as any).apply(this, args);
            return new Promise<void>(resolve => hung.push(() => (original as any).apply(this, args).then(resolve)));
        } as any;
        try {
            const a = manager.getClient(SCHEMAS[0]);
            await whoAmI(a);
            const connectionsBefore = await connectionsOf(tenantApp);
            const started = Date.now();
            const refused = await manager.getClient(SCHEMAS[1]).$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);
            assert.equal(refused?.code, "TENANT_POOL_CAPACITY", "a replacement is refused, retryably, while the old pool is still closing");
            assert.ok(Date.now() - started < 3_000, "and it does not hang");
            const stale = await a.$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);     // the same school again: its slot is still closing
            assert.equal(stale?.code, "TENANT_POOL_CAPACITY");
            const t = manager.snapshot().tenant;
            assert.equal(t.pools, 1, "the hung pool still counts against the bound"); assert.equal(t.closingPools, 1);
            assert.ok(await connectionsOf(tenantApp) <= connectionsBefore, "no new connection was opened while the old pool was not closed");
            const t0 = Date.now(); await manager.shutdown({ drainTimeoutMs: 300 });
            assert.ok(Date.now() - t0 < 3_000, "shutdown is bounded even though a pool will not close");
        } finally {
            pg.Pool.prototype.end = original;
            hung.forEach(release => release());                                                // let the test's own connections go
            await until(async () => await connectionsOf(tenantApp) === 0, "the released pool to close");
            await manager.shutdown({ drainTimeoutMs: 2_000 });
        }
    });

    it("CLOSE LIFECYCLE (rejected end): a pool.end() that rejects is NOT a confirmed close: the slot stays counted, no replacement is admitted, the close is retried, and the slot is released only once the pool really ended", async () => {
        const PER_POOL = 2;
        const { manager, tenantApp } = makeManager({ maxTenantPools: 1, tenantPoolMax: PER_POOL, closeGuardMs: 100, capacityWaitMs: 400 });
        const original = pg.Pool.prototype.end;
        let failEnd = true;
        pg.Pool.prototype.end = function (this: any, ...args: any[]) {
            if (this.options?.application_name !== tenantApp || !failEnd) return (original as any).apply(this, args);
            return Promise.reject(new Error("injected pool.end() failure"));                // the pool is NOT closed: its connections stay open
        } as any;
        let peakConnections = 0, peakPools = 0, sampling = true;
        const sampler = (async () => { while (sampling) {
            peakConnections = Math.max(peakConnections, await connectionsOf(tenantApp)); peakPools = Math.max(peakPools, manager.snapshot().tenant.pools);
            await new Promise(r => setTimeout(r, 10)); } })();
        try {
            const a = manager.getClient(SCHEMAS[0]);
            await Promise.all([a.$queryRawUnsafe(`SELECT 1 AS n FROM pg_sleep(0.3)`), a.$queryRawUnsafe(`SELECT 1 AS n FROM pg_sleep(0.3)`)]);
            const refused = await manager.getClient(SCHEMAS[1]).$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);
            assert.equal(refused?.code, "TENANT_POOL_CAPACITY", "no replacement while the old pool is not confirmed closed");
            const t = manager.snapshot().tenant;
            assert.equal(t.pools, 1); assert.equal(t.closingPools, 1);
            assert.equal(t.counters.poolsClosed, 0, "a rejected close is not counted as closed");
            assert.ok(t.counters.closeFailures >= 1 && t.counters.closeErrors >= 1);
            assert.equal(await connectionsOf(tenantApp), PER_POOL, "the old pool's connections really are still open");
            failEnd = false;                                                                   // the failure clears: the retry now closes it for real
            assert.equal((await whoAmI(manager.getClient(SCHEMAS[1]))).s, SCHEMAS[1], "the replacement is admitted only after that");
            assert.equal(manager.snapshot().tenant.counters.poolsClosed, 1);
        } finally {
            sampling = false; await sampler; pg.Pool.prototype.end = original;
            await manager.shutdown({ drainTimeoutMs: 2_000 });
        }
        assert.ok(peakPools <= 1, `live pools peaked at ${peakPools}`);
        assert.ok(peakConnections <= PER_POOL, `real server connections peaked at ${peakConnections}; the bound is ${PER_POOL}`);
    });

    for (const mode of ["hangs", "rejects"] as const) {
        it(`CLOSE LIFECYCLE (failed open, cleanup ${mode}): when the adapter cannot connect and cleaning up the new pool ${mode}, its slot stays counted until the pool is confirmed closed`, async () => {
            const { manager, tenantApp } = makeManager({ maxTenantPools: 1, tenantPoolMax: 2, closeGuardMs: 100, capacityWaitMs: 400 });
            const originalEnd = pg.Pool.prototype.end, originalConnect = PrismaPg.prototype.connect;
            let failConnect = true, cleanupWorks = false;
            const hung: Array<() => void> = [];
            PrismaPg.prototype.connect = async function (this: any, ...args: any[]) {
                if (failConnect) throw new Error("injected adapter connect failure");
                return (originalConnect as any).apply(this, args);
            } as any;
            pg.Pool.prototype.end = function (this: any, ...args: any[]) {
                if (this.options?.application_name !== tenantApp || cleanupWorks) return (originalEnd as any).apply(this, args);
                if (mode === "rejects") return Promise.reject(new Error("injected pool.end() failure"));
                return new Promise<void>(resolve => hung.push(() => (originalEnd as any).apply(this, args).then(resolve)));
            } as any;
            let peakPools = 0, sampling = true;
            const sampler = (async () => { while (sampling) { peakPools = Math.max(peakPools, manager.snapshot().tenant.pools); await new Promise(r => setTimeout(r, 5)); } })();
            try {
                const failed = await manager.getClient(SCHEMAS[0]).$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);
                assert.ok(failed, "the first request fails because the adapter could not connect");
                let t = manager.snapshot().tenant;
                assert.equal(t.pools, 1, "the failed pool still holds its slot"); assert.equal(t.closingPools, 1);
                assert.equal(t.counters.poolsClosed, 0, "nothing is counted as closed before it is confirmed");
                const other = await manager.getClient(SCHEMAS[1]).$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);
                assert.equal(other?.code, "TENANT_POOL_CAPACITY", "no replacement is admitted while the failed pool is unconfirmed");
                const same = await manager.getClient(SCHEMAS[0]).$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);
                assert.equal(same?.code, "TENANT_POOL_CAPACITY", "and the same school cannot open a second pool beside it");
                assert.equal(manager.snapshot().tenant.pools, 1);
                failConnect = false; cleanupWorks = true; hung.splice(0).forEach(release => release());     // cleanup can now finish (each hung end() is released once)
                assert.equal((await whoAmI(manager.getClient(SCHEMAS[1]))).s, SCHEMAS[1], "after confirmed closure the slot is free again");
                t = manager.snapshot().tenant;
                assert.equal(t.pools, 1); assert.ok(t.counters.closeFailures >= (mode === "rejects" ? 1 : 0));
            } finally {
                sampling = false; await sampler;
                pg.Pool.prototype.end = originalEnd; PrismaPg.prototype.connect = originalConnect; hung.splice(0).forEach(release => release());
                await manager.shutdown({ drainTimeoutMs: 2_000 });
            }
            assert.ok(peakPools <= 1, `live pools peaked at ${peakPools}; the bound is 1`);
        });
    }

    it("PRESSURE: when every slot is busy a new request waits in arrival order and fails predictably after the capacity wait", async () => {
        const { manager } = makeManager({ maxTenantPools: 1, capacityWaitMs: 400 });
        const hold = gate(), entered = gate();
        const busy = manager.getClient(SCHEMAS[0]).$transaction(async (t) => { await t.$queryRawUnsafe(`SELECT 1`); entered.open(); await hold.opened; });
        await guarded(entered.opened, "A's transaction to start");
        const started = Date.now();
        const refused = await manager.getClient(SCHEMAS[1]).$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);
        const waited = Date.now() - started;
        assert.ok(refused, "the request must fail, not hang");
        assert.match(String(refused.message ?? refused), /tenant database pools are busy|TENANT_POOL_CAPACITY/i);
        assert.ok(waited >= 350 && waited < 5_000, `waited ${waited} ms, expected about the configured 400`);
        assert.equal(manager.snapshot().tenant.counters.capacityTimeouts, 1);
        assert.equal(manager.snapshot().tenant.capacityWaiters, 0, "a timed-out waiter must leave the queue");
        hold.open(); await guarded(busy, "A's transaction");
        assert.equal((await whoAmI(manager.getClient(SCHEMAS[1]))).s, SCHEMAS[1]);                  // the slot is usable again afterwards
        await manager.shutdown();
    });

    it("PRESSURE: waiters are served first-in, first-out as slots free up", async () => {
        const { manager } = makeManager({ maxTenantPools: 1, capacityWaitMs: 20_000 });
        const hold = gate(), entered = gate(), order: number[] = [];
        const busy = manager.getClient(SCHEMAS[0]).$transaction(async (t) => { await t.$queryRawUnsafe(`SELECT 1`); entered.open(); await hold.opened; });
        await guarded(entered.opened, "A's transaction to start");
        const waiting: Array<Promise<void>> = [];
        for (const n of [1, 2, 3]) {
            waiting.push(whoAmI(manager.getClient(SCHEMAS[n])).then(() => { order.push(n); }));
            await until(() => manager.snapshot().tenant.capacityWaiters === n, `waiter ${n} to queue`);   // queue them one at a time so arrival order is known
        }
        hold.open(); await guarded(busy, "A"); await guarded(Promise.all(waiting), "the waiters");
        assert.deepEqual(order, [1, 2, 3]);
        assert.ok(manager.snapshot().tenant.counters.capacityWaits >= 3);
        await manager.shutdown();
    });

    it("PRESSURE: a query that cannot get a connection inside its pool fails after the connection timeout instead of waiting forever", async () => {
        const { manager } = makeManager({ maxTenantPools: 2, tenantPoolMax: 1, connectionTimeoutMs: 300 });
        const client = manager.getClient(SCHEMAS[0]);
        const hold = gate(), entered = gate();
        const busy = client.$transaction(async (t) => { await t.$queryRawUnsafe(`SELECT 1`); entered.open(); await hold.opened; });   // holds the pool's only connection
        await guarded(entered.opened, "transaction to start");
        const started = Date.now();
        const failed = await client.$queryRawUnsafe(`SELECT 1`).then(() => null, (e) => e);
        const waited = Date.now() - started;
        assert.ok(failed, "must fail, not hang");
        assert.match(String(failed.message ?? failed), /timeout exceeded when trying to connect/i);
        assert.ok(waited >= 250 && waited < 5_000, `waited ${waited} ms, expected about the configured 300`);
        const m = manager.snapshot().tenant;
        assert.equal(m.counters.acquisitionTimeouts, 1);
        assert.ok(m.acquisition.maxMs >= 250, "the acquisition wait must be measured");
        hold.open(); await guarded(busy, "the holding transaction");
        await manager.shutdown();
    });

    it("SHUTDOWN: running work finishes first, then every pool and connection is closed, and the manager is usable again", async () => {
        const { manager, tenantApp, publicApp } = makeManager({ maxTenantPools: 4 });
        for (const s of SCHEMAS.slice(0, 4)) await whoAmI(manager.getClient(s));
        const pub = manager.createPublicClient((adapter) => new TenantPrismaClient({ adapter }));    // a client on the public pool, so it is part of the shutdown too
        await pub.$queryRawUnsafe(`SELECT 1`);
        assert.ok(await connectionsOf(tenantApp) >= 1 && await connectionsOf(publicApp) >= 1);

        const running = start(manager.getClient(SCHEMAS[0]).$queryRawUnsafe<any[]>(`SELECT 'finished' AS v FROM pg_sleep(0.8)`));
        await until(() => manager.snapshot().tenant.connections.active >= 1, "the query to be running");
        await guarded(manager.shutdown({ drainTimeoutMs: 10_000 }), "shutdown");
        assert.equal((await running)[0].v, "finished", "shutdown must let running work finish");
        const s = manager.snapshot();
        assert.deepEqual([s.tenant.pools, s.tenant.openPools, s.tenant.cachedClients, s.tenant.connections.total, s.public.open], [0, 0, 0, 0, false]);
        await until(async () => await connectionsOf(tenantApp) === 0 && await connectionsOf(publicApp) === 0, "the server to report no connections");

        assert.equal((await whoAmI(manager.getClient(SCHEMAS[1]))).s, SCHEMAS[1]);                  // usable again
        await guarded(manager.shutdown(), "second shutdown");
        await until(async () => await connectionsOf(tenantApp) === 0, "connections gone again");
    });

    it("SHUTDOWN: work that will not finish within the drain time does not block shutdown; the pool is detached and its connections close when that work ends", async () => {
        const { manager, tenantApp } = makeManager({ maxTenantPools: 2 });
        const slow = start(manager.getClient(SCHEMAS[0]).$queryRawUnsafe(`SELECT 1 AS one FROM pg_sleep(3)`)).then(() => "finished", () => "failed");
        await until(() => manager.snapshot().tenant.connections.active >= 1, "the slow query to be running");
        const started = Date.now();
        await guarded(manager.shutdown({ drainTimeoutMs: 150 }), "shutdown with a tiny drain time", 15_000);
        assert.ok(Date.now() - started < 2_900, "shutdown must return after the drain time plus a short guard, not wait for the query");
        // the pool is detached but NOT yet closed (its query is still running), so it keeps counting against the bound
        assert.equal(manager.snapshot().tenant.pools, 1); assert.equal(manager.snapshot().tenant.closingPools, 1);
        assert.equal(manager.snapshot().tenant.counters.forcedCloses, 1);
        await slow;                                                                                 // outcome of work that outlived the drain time is not promised (it may finish or fail)
        await until(async () => await connectionsOf(tenantApp) === 0, "the server to report no connections once that work ended");
        await until(() => manager.snapshot().tenant.pools === 0, "the slot to be released only after the pool really closed");
    });

    it("METRICS: counts pools, connections, acquisition waits and connection errors", async () => {
        const { manager } = makeManager({ maxTenantPools: 2 });
        await whoAmI(manager.getClient(SCHEMAS[0])); await whoAmI(manager.getClient(SCHEMAS[1]));
        const t = manager.snapshot().tenant;
        assert.equal(t.pools, 2); assert.equal(t.maxPools, 2); assert.equal(t.connections.maxPerPool, 5);
        assert.ok(t.connections.total >= 2 && t.connections.total === t.connections.idle + t.connections.active);
        assert.ok(t.acquisition.count >= 2 && t.acquisition.avgMs >= 0 && t.acquisition.maxMs >= t.acquisition.avgMs);
        assert.equal(t.counters.poolsOpened, 2);
        assert.equal(t.connections.worstCase, 2 * 5);
        await manager.shutdown();

        // a database that cannot be reached is a connection error, counted, and it does not leak a pool slot
        const dead = new TenantPoolManager<TenantPrismaClient>(
            resolvePoolSettings({ databaseUrl: "postgresql://nobody:none@127.0.0.1:1/none", maxTenantPools: 1, connectionTimeoutMs: 500 }),
            (adapter) => new TenantPrismaClient({ adapter }));
        managers.push(dead);
        await assert.rejects(dead.getClient(SCHEMAS[0]).$queryRawUnsafe(`SELECT 1`));
        assert.ok(dead.snapshot().tenant.counters.connectionErrors >= 1);
        assert.ok(dead.snapshot().tenant.acquisition.connectionErrors >= 1);
        await dead.shutdown();
        assert.equal(dead.snapshot().tenant.pools, 0);
    });
});

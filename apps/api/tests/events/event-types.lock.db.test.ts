/* Regression: the per-school event-type creation lock works through the real repository, the configured Prisma pg adapter and PostgreSQL.
   Before the fix, lockForCreate() used $queryRaw on pg_advisory_xact_lock (returns void) and threw. Runs only when TEST_DATABASE_URL is set.

   Ordering is established by explicit signals, never by sleeping: transaction A signals once it HOLDS the lock and then waits for a promise the test
   controls; transaction B is started only after that signal; "B is blocked" is observed in the database itself (pg_locks) before A is released.
   The timeouts below are deadlock guards only (they turn a hang into a clear failure); they never decide the order. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { createTestSchool, dbTestsEnabled, skipReason, testDatabaseUrl, TestSchool } from "../helpers/test-database";

const GUARD_MS = 15_000;

/** Fails with `what` if `p` has not settled within the guard time. */
function guarded<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out (possible deadlock): ${what}`)), GUARD_MS); });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
/** A promise plus the function that settles it, so the test (not the clock) decides when something proceeds. open() is safe to call more than once (a promise settles only once), which the cleanup below relies on. */
function gate() {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { opened, open };
}

/** Cleanup: always let held transactions finish (so no transaction stays open while the schema is dropped) and wait for them, bounded by the guard.
    Never throws: it must not hide the failure that brought us here. */
async function release(gateToOpen: { open: () => void }, ...running: Array<Promise<unknown> | undefined>): Promise<void> {
    gateToOpen.open();
    try { await guarded(Promise.allSettled(running.filter(Boolean)), "cleanup: letting the held transactions finish"); }
    catch (e) { console.error(e); }
}

describe("event type creation lock (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let a: TestSchool, b: TestSchool;
    let observer: Pool;   // a separate connection that only looks at pg_locks
    const repo = () => {
        const { EventTypeRepositoryImpl } = require("../../src/modules/events/repositories/event-type.repository.impl");
        const { EventTypeMapper } = require("../../src/modules/events/mappers/event-type.mapper");
        return new EventTypeRepositoryImpl({ eventTypeMapper: new EventTypeMapper() });
    };

    /** Resolves once some session is WAITING (not granted) for this school's event-type advisory lock. The key is the one lockForCreate() takes: hashtext('evtypes:' || schema). */
    async function waitUntilSomeoneWaitsFor(school: TestSchool): Promise<void> {
        const sql = `SELECT count(*)::int AS n FROM pg_locks
                      WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                        AND ((classid::bigint << 32) | objid::bigint) = hashtext('evtypes:' || $1::text)::bigint`;
        await guarded((async () => {
            for (;;) {
                if ((await observer.query(sql, [school.schemaName])).rows[0].n >= 1) return;
                await new Promise(r => setImmediate(r));   // yield between looks at the database; the state we wait for is in PostgreSQL, not on a clock
            }
        })(), "waiting to see the second transaction queue for the lock");
    }

    before(async () => {
        a = await createTestSchool(); b = await createTestSchool();
        observer = new Pool({ connectionString: testDatabaseUrl, max: 1 });
    });
    after(async () => { await observer.end(); await a.drop(); await b.drop(); });

    it("lockForCreate resolves inside a transaction (no void deserialization error)", async () => {
        const r = repo();
        await a.run(() => r.transaction(async () => { await r.lockForCreate(); }));
    });

    it("a second transaction in the SAME school waits until the first one ends", async () => {
        const r = repo();
        const log: string[] = [];
        const aHasLock = gate(), releaseA = gate();
        let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
        try {
            first = a.run(() => r.transaction(async () => {
                await r.lockForCreate(); log.push("A:locked");
                aHasLock.open();                 // B may start now
                await releaseA.opened;           // A holds the lock until the test says so
                log.push("A:done");
            }));
            await guarded(aHasLock.opened, "transaction A acquiring the lock");

            second = a.run(() => r.transaction(async () => { await r.lockForCreate(); log.push("B:locked"); }));
            await waitUntilSomeoneWaitsFor(a);   // PostgreSQL itself shows B queued behind A
            assert.deepEqual(log, ["A:locked"], "B must not hold the lock while A still does");

            releaseA.open();
            await guarded(Promise.all([first, second]), "both transactions finishing");
            assert.deepEqual(log, ["A:locked", "A:done", "B:locked"]);
        } finally {
            await release(releaseA, first, second);   // also runs when a wait or assertion above failed
        }
    });

    it("a different school is not blocked (the school's schema is part of the lock key)", async () => {
        const r = repo();
        const log: string[] = [];
        const aHasLock = gate(), releaseA = gate();
        let first: Promise<unknown> | undefined;
        try {
            first = a.run(() => r.transaction(async () => {
                await r.lockForCreate();
                aHasLock.open();
                await releaseA.opened;
                log.push("a:done");
            }));
            await guarded(aHasLock.opened, "school A acquiring the lock");

            // School B must get its own lock and finish while A still holds school A's lock. If it were blocked, this would never settle and the guard fails the test.
            await guarded(b.run(() => r.transaction(async () => { await r.lockForCreate(); log.push("b:locked"); })), "school B's lock request (it must not wait for school A)");
            assert.deepEqual(log, ["b:locked"], "A is still holding its lock");

            releaseA.open();
            await guarded(first, "school A finishing");
            assert.deepEqual(log, ["b:locked", "a:done"]);
        } finally {
            await release(releaseA, first);   // also runs when a wait or assertion above failed
        }
    });

    it("the lock is released when the transaction rolls back", async () => {
        const r = repo();
        await assert.rejects(a.run(() => r.transaction(async () => { await r.lockForCreate(); throw new Error("boom"); })), { message: "boom" });
        await guarded(a.run(() => r.transaction(async () => { await r.lockForCreate(); })), "taking the lock again after a rollback");
    });
});

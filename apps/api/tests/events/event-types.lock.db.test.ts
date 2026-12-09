/* Regression: the per-school event-type creation lock works through the real repository, the configured Prisma pg adapter and PostgreSQL.
   Before the fix, lockForCreate() used $queryRaw on pg_advisory_xact_lock (returns void) and threw. Runs only when TEST_DATABASE_URL is set. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, skipReason, TestSchool } from "../helpers/test-database";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe("event type creation lock (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let a: TestSchool, b: TestSchool;
    const repo = () => {
        const { EventTypeRepositoryImpl } = require("../../src/modules/events/repositories/event-type.repository.impl");
        const { EventTypeMapper } = require("../../src/modules/events/mappers/event-type.mapper");
        return new EventTypeRepositoryImpl({ eventTypeMapper: new EventTypeMapper() });
    };
    before(async () => { a = await createTestSchool(); b = await createTestSchool(); });
    after(async () => { await a.drop(); await b.drop(); });

    it("lockForCreate resolves inside a transaction (no void deserialization error)", async () => {
        const r = repo();
        await a.run(() => r.transaction(async () => { await r.lockForCreate(); }));
    });

    it("a second transaction in the SAME school waits until the first one ends", async () => {
        const r = repo();
        const log: string[] = [];
        const first = a.run(() => r.transaction(async () => {
            await r.lockForCreate(); log.push("first:locked");
            await sleep(700); log.push("first:done");
        }));
        await sleep(200);   // let the first transaction take the lock
        const second = a.run(() => r.transaction(async () => { await r.lockForCreate(); log.push("second:locked"); }));
        await Promise.all([first, second]);
        assert.deepEqual(log, ["first:locked", "first:done", "second:locked"]);
    });

    it("a different school is not blocked (the school's schema is part of the lock key)", async () => {
        const r = repo();
        const log: string[] = [];
        const first = a.run(() => r.transaction(async () => { await r.lockForCreate(); await sleep(700); log.push("a:done"); }));
        await sleep(200);
        await b.run(() => r.transaction(async () => { await r.lockForCreate(); log.push("b:locked"); }));
        await first;
        assert.deepEqual(log, ["b:locked", "a:done"]);
    });

    it("the lock is released when the transaction rolls back", async () => {
        const r = repo();
        await assert.rejects(a.run(() => r.transaction(async () => { await r.lockForCreate(); throw new Error("boom"); })), { message: "boom" });
        await a.run(() => r.transaction(async () => { await r.lockForCreate(); }));
    });
});

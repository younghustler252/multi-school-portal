/* R3.1 — Payroll advisory locks on REAL PostgreSQL through the REAL Prisma adapter (the managed adapter-pg setup the app runs with).

   What is under test is production code, unchanged by the test:
     lockStaff(staffId)        PayProfileRepositoryImpl   key  hashtextextended('payprofile:' || staffId, 0)   taken first in SetPayProfileUseCase's transaction
     lockLiability(accountId)  RemittanceRepositoryImpl   key  hashtextextended('remit:'      || accountId, 0)  taken first in CreateRemittanceUseCase's transaction
   Both are pg_advisory_xact_lock(...): transaction-scoped, and the function returns void.

   Part 1  the lock itself: two independent transactions (two pool connections of the app, plus a third, separate connection that only looks at pg_locks).
           Resolves without error; mutual exclusion; unrelated keys and unrelated schools do not block; released on commit and on rollback;
           taken on the SAME connection as the rest of the transaction's work.
   Part 2  what the locks protect, through the real use cases on real repositories: two concurrent profile changes for one staff member, and two concurrent
           remittances that each try to pay the whole liability. Only the audit log is stubbed (it writes to the platform schema and is not what is being proved).

   Ordering is established by explicit signals, never by sleeping: A signals once it HOLDS the lock and then waits for a promise the test controls; B is started only
   after that signal; "B is blocked" is observed in PostgreSQL itself (pg_locks, granted = false) before A is released. The timeouts are deadlock guards only.
   Runs only when TEST_DATABASE_URL is set (CI fails instead of skipping: see the check below). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { asValue } from "awilix";
import { createTestSchool, dbTestsEnabled, skipReason, testDatabaseUrl, TestSchool } from "../helpers/test-database";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R3.1 PostgreSQL lock tests must not be skipped there");

const GUARD_MS = 15_000;

function guarded<T>(p: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out (possible deadlock): ${what}`)), GUARD_MS); });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
function gate() {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { opened, open };
}
/** Cleanup that never throws and never hides the failure that brought us here: let held transactions finish, bounded by the guard. */
async function release(g: { open: () => void }, ...running: Array<Promise<unknown> | undefined>): Promise<void> {
    g.open();
    try { await guarded(Promise.allSettled(running.filter(Boolean)), "cleanup: letting held transactions finish"); } catch (e) { console.error(e); }
}

/** pg_advisory_xact_lock(bigint) shows in pg_locks as two unsigned 32-bit halves: classid = high, objid = low, objsubid = 1. The key is computed by PostgreSQL itself with the production expression. */
const KEY_MATCH = `l.locktype = 'advisory' AND l.objsubid = 1
                   AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
                   AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`;
const KEY = (prefix: string) => `(SELECT hashtextextended('${prefix}:' || $1::text, 0) AS key) k`;

describe("R3.1 Payroll advisory locks (real PostgreSQL, real Prisma adapter)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let a: TestSchool, b: TestSchool;
    let observer: Pool;                                    // a separate connection that only looks at pg_locks
    let pgc: typeof import("../../src/infrastructure/database/prisma/prisma.client");

    const profileRepo = () => { const { PayProfileRepositoryImpl } = require("../../src/modules/payroll/repositories/payroll.repositories.impl"); return new PayProfileRepositoryImpl({ profileMapper: {} }); };
    const remitRepo = () => { const { RemittanceRepositoryImpl } = require("../../src/modules/payroll/repositories/payroll.repositories.impl"); return new RemittanceRepositoryImpl({ remittanceMapper: {} }); };
    /** The same wrapper the Payroll use cases use for "one transaction" (defaultTransaction = withTenantTransaction), inside a school's context. */
    const inTx = <T>(school: TestSchool, fn: () => Promise<T>): Promise<T> => school.run(() => pgc.withTenantTransaction(async () => fn()));
    const myPid = async (): Promise<number> => (await pgc.getTenantClient().$queryRawUnsafe<any[]>(`SELECT pg_backend_pid()::int AS pid`))[0].pid;

    const LOCKS = [
        { name: "lockStaff", prefix: "payprofile", take: (id: string) => profileRepo().lockStaff(id) },
        { name: "lockLiability", prefix: "remit", take: (id: string) => remitRepo().lockLiability(id) },
    ] as const;

    const rows = async (prefix: string, id: string, granted: boolean): Promise<number> =>
        (await observer.query(`SELECT count(*)::int AS n FROM ${KEY(prefix)}, pg_locks l WHERE ${KEY_MATCH} AND l.granted = $2::boolean`, [id, granted])).rows[0].n;
    const holders = async (prefix: string, id: string): Promise<number[]> =>
        (await observer.query(`SELECT l.pid::int AS pid FROM ${KEY(prefix)}, pg_locks l WHERE ${KEY_MATCH} AND l.granted ORDER BY 1`, [id])).rows.map(r => r.pid);
    async function waitUntilSomeoneWaits(prefix: string, id: string): Promise<void> {
        await guarded((async () => { for (;;) { if (await rows(prefix, id, false) >= 1) return; await new Promise(r => setImmediate(r)); } })(), "seeing the second transaction queue for the lock in pg_locks");
    }

    before(async () => {
        pgc = await import("../../src/infrastructure/database/prisma/prisma.client");
        a = await createTestSchool(); b = await createTestSchool();
        observer = new Pool({ connectionString: testDatabaseUrl, max: 1 });
    });
    after(async () => {
        await observer.end(); await a.drop(); await b.drop();
        // Part 2 loads the real DI container, which opens job resources and a Redis connection: close them so the process can exit
        const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        await jobResources.closeAll({ force: false, perCloseTimeoutMs: 3000 });
        (await import("../../src/infrastructure/jobs/connection")).redisConnection.disconnect();
        await pgc.disconnectPrisma();
    });

    /* ───────────────────────────── Part 1: the lock itself ───────────────────────────── */
    for (const L of LOCKS) {
        describe(`${L.name} ('${L.prefix}:<id>')`, () => {
            it("resolves inside a transaction: the void-returning function does not break the adapter", async () => {
                const id = randomUUID();
                await inTx(a, async () => { await L.take(id); });
            });

            it("the pg_locks observer sees the lock while the transaction is open and nothing afterwards (so the later assertions mean something)", async () => {
                const id = randomUUID();
                await inTx(a, async () => {
                    await L.take(id);
                    assert.deepEqual(await rows(L.prefix, id, true), 1, "the key is granted to the open transaction");
                    assert.equal(await rows(L.prefix, randomUUID(), true), 0, "another key is not");
                });
                assert.equal(await rows(L.prefix, id, true), 0, "gone once the transaction has ended");
            });

            it("is taken on the SAME connection the rest of the transaction's work runs on", async () => {
                const id = randomUUID();
                await inTx(a, async () => {
                    await L.take(id);
                    const first = await myPid(), second = await myPid();        // two later statements of the protected operation
                    assert.equal(first, second, "the transaction runs on one connection");
                    assert.deepEqual(await holders(L.prefix, id), [first], "and that connection is the one holding the lock");
                });
            });

            it("a second transaction for the SAME key waits until the first one commits, and runs on a different connection", async () => {
                const id = randomUUID(); const log: string[] = []; const pids: Record<string, number> = {};
                const aHas = gate(), releaseA = gate();
                let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
                try {
                    first = inTx(a, async () => { await L.take(id); pids.A = await myPid(); log.push("A:locked"); aHas.open(); await releaseA.opened; log.push("A:done"); });
                    await guarded(aHas.opened, "transaction A taking the lock");
                    second = inTx(a, async () => { await L.take(id); pids.B = await myPid(); log.push("B:locked"); });
                    await waitUntilSomeoneWaits(L.prefix, id);                      // PostgreSQL itself shows B queued behind A
                    assert.deepEqual(log, ["A:locked"], "B must not hold the lock while A still does");
                    assert.deepEqual(await holders(L.prefix, id), [pids.A], "only A holds it");

                    releaseA.open();
                    await guarded(Promise.all([first, second]), "both transactions finishing");
                    assert.deepEqual(log, ["A:locked", "A:done", "B:locked"], "B got the lock only after A's COMMIT");
                    assert.notEqual(pids.A, pids.B, "two independent database connections");
                    assert.equal(await rows(L.prefix, id, true) + await rows(L.prefix, id, false), 0, "nothing is left held or waiting");
                } finally { await release(releaseA, first, second); }
            });

            it("is released when the holder ROLLS BACK: a waiting transaction then proceeds", async () => {
                const id = randomUUID(); const log: string[] = [];
                const aHas = gate(), failA = gate();
                let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
                try {
                    first = inTx(a, async () => { await L.take(id); aHas.open(); await failA.opened; log.push("A:throwing"); throw new Error("boom"); });
                    const firstOutcome = first.then(() => "committed", (e: Error) => e.message);
                    await guarded(aHas.opened, "transaction A taking the lock");
                    second = inTx(a, async () => { await L.take(id); log.push("B:locked"); });
                    await waitUntilSomeoneWaits(L.prefix, id);
                    assert.deepEqual(log, [], "B is still waiting");

                    failA.open();
                    assert.equal(await guarded(firstOutcome, "A rolling back"), "boom");
                    await guarded(second, "B proceeding after A's rollback");
                    assert.deepEqual(log, ["A:throwing", "B:locked"]);
                    assert.equal(await rows(L.prefix, id, true), 0, "nothing is left held");
                } finally { await release(failA, first?.catch(() => undefined), second); }
            });

            it("a different key in the SAME school is not blocked", async () => {
                const held = randomUUID(), other = randomUUID(); const aHas = gate(), releaseA = gate();
                let first: Promise<unknown> | undefined;
                try {
                    first = inTx(a, async () => { await L.take(held); aHas.open(); await releaseA.opened; });
                    await guarded(aHas.opened, "transaction A taking the lock");
                    await guarded(inTx(a, async () => { await L.take(other); }), "a different key must not wait for A");
                    assert.deepEqual(await rows(L.prefix, held, true), 1, "A still holds its own key");
                } finally { await release(releaseA, first); }
            });

            it("a different SCHOOL (another schema, another id) is not blocked", async () => {
                const held = randomUUID(), other = randomUUID(); const aHas = gate(), releaseA = gate();
                let first: Promise<unknown> | undefined;
                try {
                    first = inTx(a, async () => { await L.take(held); aHas.open(); await releaseA.opened; });
                    await guarded(aHas.opened, "school A taking the lock");
                    await guarded(inTx(b, async () => { await L.take(other); }), "school B must not wait for school A");
                    assert.deepEqual(await rows(L.prefix, held, true), 1, "school A still holds its own key");
                } finally { await release(releaseA, first); }
            });
        });
    }

    describe("the two locks use separate key spaces", () => {
        it("lockStaff and lockLiability for the same id do not block one another", async () => {
            const id = randomUUID(); const aHas = gate(), releaseA = gate();
            let first: Promise<unknown> | undefined;
            try {
                first = inTx(a, async () => { await profileRepo().lockStaff(id); aHas.open(); await releaseA.opened; });
                await guarded(aHas.opened, "lockStaff");
                await guarded(inTx(a, async () => { await remitRepo().lockLiability(id); }), "lockLiability must not wait for lockStaff");
            } finally { await release(releaseA, first); }
        });
    });

    /* ───────────────────────────── Part 2: what the locks protect ───────────────────────────── */
    describe("through the real use cases (real repositories, real PostgreSQL)", () => {
        let scope: any;
        let W: { staffId: string; liabilityId: string; moneyId: string; owed: bigint };
        const today = () => require("../../src/modules/ledger/domain/ledger.dates").todayInFinanceZone(new Date()) as string;
        const run = <T>(fn: () => Promise<T>) => a.run(fn);

        before(async () => {
            const { container, initContainer } = await import("../../src/container");
            initContainer();
            scope = container.createScope();
            scope.register({ auditService: asValue({ log: async () => undefined }) });          // the audit log lives in the platform schema and is not what is proved here

            W = await run(async () => {
                const d: any = pgc.getTenantClient();
                const staff = await d.staff.create({ data: { firstName: "Ada", lastName: "Teacher" } });
                const liability = await d.ledgerAccount.create({ data: { code: "2100", name: "PAYE payable", type: "LIABILITY", subtype: "PAYROLL_LIABILITY" } });
                const money = await d.ledgerAccount.create({ data: { code: "1000", name: "Cash", type: "ASSET", isMoneyAccount: true } });
                const expense = await d.ledgerAccount.create({ data: { code: "5000", name: "Salaries", type: "EXPENSE" } });
                const t = today(); const [y, m] = t.split("-").map(Number);
                await d.financePeriod.create({ data: { name: `${y}-${String(m).padStart(2, "0")}`, startDate: new Date(Date.UTC(y, m - 1, 1)), endDate: new Date(Date.UTC(y, m, 0)) } });
                const owed = 100_000n;
                await scope.resolve("postingService").post({
                    entryDate: t, description: "PAYE withheld", sourceType: "MANUAL", sourceId: `seed-${randomUUID()}`, purpose: "SEED", actorUserId: "test-actor",
                    lines: [{ accountId: expense.id, debitKobo: owed }, { accountId: liability.id, creditKobo: owed }],
                });
                return { staffId: staff.id as string, liabilityId: liability.id as string, moneyId: money.id as string, owed };
            });
        });

        const setProfile = (effectiveFrom: string, salary = 150_000n) => run(() => scope.resolve("setPayProfileUseCase").execute("school-1", "test-actor", { staffId: W.staffId, effectiveFrom, basicSalaryKobo: salary, components: [] }));
        const remit = (requestId: string, amount: bigint) => run(() => scope.resolve("createRemittanceUseCase").execute("school-1", "test-actor", {
            liabilityAccountId: W.liabilityId, periodYear: Number(today().slice(0, 4)), periodMonth: Number(today().slice(5, 7)), amountKobo: amount, fromAccountId: W.moneyId, requestId,
        }));
        const owedNow = async () => run(async () => (await scope.resolve("ledgerReportRepository").balancesAsOf(today(), false)).find((r: any) => r.accountId === W.liabilityId).balanceKobo as bigint);

        it("profile: a pay profile can be set on a real database, then superseded by a later one (history kept, the earlier one closed the day before)", async () => {
            const first = await setProfile("2026-01-01");
            assert.ok(first.id);
            const second = await setProfile("2026-03-01", 200_000n);
            assert.notEqual(second.id, first.id);
            const history = await run(() => pgc.getTenantClient().staffPayProfile.findMany({ where: { staffId: W.staffId }, orderBy: { effectiveFrom: "asc" } }));
            assert.equal(history.length, 2);
            assert.equal(history[0].effectiveTo?.toISOString().slice(0, 10), "2026-02-28", "the first profile ends the day before the second starts");
            assert.equal(history[1].effectiveTo, null);
        });

        /** Wraps `real` so that the FIRST call of `method` returns normally and then pauses (signalling `onRead`) until `until` settles.
            The caller has by then read the state it is about to act on; whatever starts in that window races it deterministically, with no timing involved. */
        const pauseAfterFirst = (real: any, method: string, onRead: () => void, until: Promise<void>) => {
            let done = false;
            return new Proxy(real, { get(t, prop) {
                const v = Reflect.get(t, prop, t);
                if (prop !== method) return typeof v === "function" ? v.bind(t) : v;
                return async (...args: unknown[]) => { const out = await v.apply(t, args); if (!done) { done = true; onRead(); await until; } return out; };
            } });
        };
        /** Runs `slow` (paused after its read, lock already taken) and then `fast` in that window. A working lock makes `fast` queue in pg_locks; no lock lets it run to the end. */
        async function raceInsideTheWindow(prefix: string, id: string, slow: (read: () => void, until: Promise<void>) => Promise<unknown>, fast: () => Promise<unknown>) {
            const aRead = gate(), releaseA = gate();
            let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
            try {
                first = slow(aRead.open, releaseA.opened);
                const firstOutcome = first.then(() => "fulfilled", (e: Error) => e);
                await guarded(Promise.race([aRead.opened, firstOutcome.then(o => { throw o instanceof Error ? o : new Error("A finished before reading"); })]), "A reading its state");
                second = fast();
                const secondOutcome = second.then(() => "finished", () => "finished");
                const seen = await guarded(Promise.race([waitUntilSomeoneWaits(prefix, id).then(() => "queued behind A"), secondOutcome]), "the second request either queueing or finishing");
                assert.equal(seen, "queued behind A", "the second request must be held by the lock while the first one is between its read and its write");
                releaseA.open();
                return { a: await guarded(firstOutcome, "A finishing"), b: await guarded(second.then(() => "fulfilled", (e: Error) => e), "B finishing") };
            } finally { await release(releaseA, first?.catch(() => undefined), second?.catch(() => undefined)); }
        }
        const deps = (extra: object) => ({ ...Object.fromEntries(["payProfileRepository", "payComponentRepository", "payrollContextRepository", "profileMapper", "encryptionService", "auditService"].map(k => [k, scope.resolve(k)])), ...extra });
        const message = (e: unknown) => String((e as Error)?.message ?? e);

        it("profile: a second change for the same staff member, started while the first is between reading the current profile and saving the new one, waits for it and is then refused; one profile is saved", async () => {
            const { SetPayProfileUseCase } = await import("../../src/modules/payroll/usecases/profile.usecases");
            const staff = await run(() => (pgc.getTenantClient() as any).staff.create({ data: { firstName: "Bola", lastName: "Race" } }));
            const dto = (salary: bigint) => ({ staffId: staff.id, effectiveFrom: "2026-06-01", basicSalaryKobo: salary, components: [] });
            const out = await raceInsideTheWindow("payprofile", staff.id,
                (read, until) => run(() => new SetPayProfileUseCase(deps({ payProfileRepository: pauseAfterFirst(scope.resolve("payProfileRepository"), "latest", read, until) })).execute("school-1", "test-actor", dto(120_000n))),
                () => run(() => scope.resolve("setPayProfileUseCase").execute("school-1", "test-actor", dto(130_000n))));
            assert.equal(out.a, "fulfilled", "the first change is saved");
            assert.match(message(out.b), /must start after the current one/, "the second saw the first's profile after waiting, and was refused by the business rule, not by a database error");
            const saved = await run(() => (pgc.getTenantClient() as any).staffPayProfile.findMany({ where: { staffId: staff.id } }));
            assert.equal(saved.length, 1, "no duplicate or overlapping profile");
            assert.equal(saved[0].basicSalaryKobo, 120_000n);
        });

        it("remittance: a second remittance for the whole liability, started while the first is between reading the balance and paying, waits for it and is then refused; paid once, never negative", async () => {
            const { CreateRemittanceUseCase } = await import("../../src/modules/payroll/usecases/remittance.usecases");
            assert.equal(await owedNow(), W.owed, "the books owe the full amount before the race");
            const dto = (requestId: string) => ({ liabilityAccountId: W.liabilityId, periodYear: Number(today().slice(0, 4)), periodMonth: Number(today().slice(5, 7)), amountKobo: W.owed, fromAccountId: W.moneyId, requestId });
            const remitDeps = ["ledgerAccountRepository", "remittanceRepository", "ledgerReportRepository", "postingService", "remittanceMapper", "auditService"];
            const mk = (extra: object) => new CreateRemittanceUseCase({ ...Object.fromEntries(remitDeps.map(k => [k, scope.resolve(k)])), ...extra } as any);
            const out = await raceInsideTheWindow("remit", W.liabilityId,
                (read, until) => run(() => mk({ ledgerReportRepository: pauseAfterFirst(scope.resolve("ledgerReportRepository"), "balancesAsOf", read, until) }).execute("school-1", "test-actor", dto(`req-${randomUUID()}`))),
                () => run(() => scope.resolve("createRemittanceUseCase").execute("school-1", "test-actor", dto(`req-${randomUUID()}`))));
            assert.equal(out.a, "fulfilled", "the first remittance is paid");
            assert.match(message(out.b), /Only 0 kobo is owed/, "the second read the balance AFTER the lock and saw it already paid (REM-041)");
            assert.equal(await owedNow(), 0n, "paid once: owed is exactly zero, not negative");
            assert.equal(await run(() => (pgc.getTenantClient() as any).payrollRemittance.count({ where: { liabilityAccountId: W.liabilityId } })), 1);
        });

        it("remittance: asking for more than is owed is refused with the real balance (nothing is owed after the race above)", async () => {
            await assert.rejects(remit(`req-${randomUUID()}`, 1n), /Only 0 kobo is owed/);
            assert.equal(await owedNow(), 0n);
        });
    });
});

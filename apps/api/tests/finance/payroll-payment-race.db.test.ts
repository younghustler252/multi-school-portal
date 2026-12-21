/* R3.2 final review: whole-run payment and per-payslip manual payment must never pay the same payslip twice, whichever wins the run lock.
   Real PostgreSQL, real Express app, no sleeps. A payment that takes the run lock is STOPPED at a known point (its journal write, by a table lock held on a separate
   connection); the competing request is then fired, and PostgreSQL itself must show it queued on the run's row lock (pg_stat_activity, "FOR UPDATE" on PayrollRun) before the
   first one is released. Both orders are covered, and the review's exact interleaving: the whole-run payment loads its run (payslips still unpaid) while a manual payment
   is in flight, then continues with that stale list unless it re-reads under the lock.
   Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult } from "../helpers/finance-http-world";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the payment race tests must not be skipped there");

describe("whole-run payment vs per-payslip manual payment: one payment per payslip, whichever takes the run lock first (real PostgreSQL + Express)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: FinanceWorld; let admin: Persona, creator: Persona, approver: Persona, payer: Persona;
    let nb1: { staffId: string }, nb2: { staffId: string }, bk: { staffId: string };       // nb1/nb2: no bank details (can be paid by hand); bk: has bank details
    const Y = new Date().getUTCFullYear() - 1;
    const j = (r: HttpResult) => r.body?.data; const code = (r: HttpResult) => r.body?.code;
    const ok = (r: HttpResult, status = 200) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.raw.slice(0, 300)}`); return r; };
    const q = <T = any>(sql: string, ...a: unknown[]) => w.run(async () => (await w.db().$queryRawUnsafe(sql, ...a)) as T);
    const table = (name: string) => `"${w.schemaName}"."${name}"`;
    const until = async (what: string, condition: () => Promise<boolean>) => {
        const deadline = Date.now() + 8_000;
        while (!(await condition())) { if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 20)); }
    };
    async function whileWritesBlocked(name: string, fn: (observer: Pool, blocked: () => Promise<boolean>, release: () => Promise<void>) => Promise<void>) {
        const observer = new Pool({ connectionString: testDatabaseUrl, max: 2 }); const holder = await observer.connect(); let held = false;
        const release = async () => { if (held) { held = false; await holder.query("ROLLBACK"); } };
        try {
            await holder.query("BEGIN"); held = true; await holder.query(`LOCK TABLE ${table(name)} IN SHARE MODE`);
            await fn(observer, async () => (await observer.query(`SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND NOT granted`, [table(name)])).rows.length > 0, release);
        } finally { await release(); holder.release(); await observer.end(); }
    }
    /** A backend waiting for a row lock taken by lockRun: SELECT id FROM "PayrollRun" WHERE id = $1 FOR UPDATE */
    const queuedOnRunLock = async (observer: Pool) => (await observer.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid','tuple') AND query LIKE '%"PayrollRun"%FOR UPDATE%'`)).rows.length > 0;

    const openPeriod = (m: number) => w.run(() => w.db().financePeriod.upsert({ where: { name: `${Y}-${String(m).padStart(2, "0")}` }, update: {}, create: { name: `${Y}-${String(m).padStart(2, "0")}`, startDate: new Date(Date.UTC(Y, m - 1, 1)), endDate: new Date(Date.UTC(Y, m, 0)) } }));
    async function approvedRun(month: number): Promise<string> {
        await openPeriod(month);
        const id = j(ok(await w.request("POST", "/payroll/runs", { token: creator.token, body: { periodYear: Y, periodMonth: month, payDate: `${Y}-${String(month).padStart(2, "0")}-28` } }), 201)).id;
        ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token })); ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token }));
        ok(await w.request("POST", `/payroll/runs/${id}/approve`, { token: approver.token, body: {} }));
        return id;
    }
    const payslips = async (run: string) => Object.fromEntries((await q(`SELECT id, "staffId", "netKobo"::text AS net FROM "Payslip" WHERE "runId" = $1`, run)).map((p: any) => [p.staffId, p])) as Record<string, { id: string; net: string }>;
    const wholeRun = (run: string, reference: string) => w.request("POST", `/payroll/runs/${run}/pay`, { token: payer.token, body: { accountId: w.accounts.cash, reference } });
    const byHand = (run: string, ids: string[], reference: string) => w.request("POST", `/payroll/transfers/runs/${run}/manual-payments`, { token: payer.token, body: { payslipIds: ids, accountId: w.accounts.cash, reference } });
    const journalsFor = async (sourceId: string) => (await q(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_PAYMENT' AND "sourceId" = $1`, sourceId))[0].n as number;
    /** Everything the books paid out of the cash account for this run: whole-run journal + any per-payslip journals. */
    const cashPaidOut = async (run: string, slipIds: string[]) => BigInt((await q(
        `SELECT coalesce(sum(l."creditKobo"), 0)::text AS s FROM "JournalLine" l JOIN "JournalEntry" e ON e.id = l."journalId"
          WHERE e."sourceType" = 'PAYROLL_PAYMENT' AND (e."sourceId" = $1 OR e."sourceId" = ANY($2::text[])) AND l."ledgerAccountId" = $3`, run, slipIds, w.accounts.cash))[0].s);
    const total = (s: Record<string, { net: string }>) => Object.values(s).reduce((sum, p) => sum + BigInt(p.net), 0n);

    before(async () => {
        w = await buildFinanceWorld();
        admin = await w.addPersona({ label: "admin", grantsAll: true });
        creator = await w.addPersona({ label: "creator", permissions: ["payroll.runs.view", "payroll.runs.create"] });
        approver = await w.addPersona({ label: "approver", permissions: ["payroll.runs.view", "payroll.runs.approve"] });
        payer = await w.addPersona({ label: "payer", permissions: ["payroll.runs.view", "payroll.runs.pay"] });
        await w.setSetting("finance.second_approval_threshold_kobo", 0);
        nb1 = await w.addPaidStaff({ first: "NoBankOne", basicKobo: 50_000n, bank: false }); nb2 = await w.addPaidStaff({ first: "NoBankTwo", basicKobo: 60_000n, bank: false });
        bk = await w.addPaidStaff({ first: "HasBank", basicKobo: 90_000n });
    });
    after(async () => { await w.cleanup(); });

    it("order 1: a manual payment holds the run lock; a whole-run payment started meanwhile (its run was loaded with the payslip still unpaid) WAITS, re-reads, and pays only the rest", async () => {
        const run = await approvedRun(1); const s = await payslips(run);
        let manual!: Promise<HttpResult>, whole!: Promise<HttpResult>, wholeSettled = false;
        await whileWritesBlocked("JournalEntry", async (observer, blocked, release) => {
            manual = byHand(run, [s[nb1.staffId].id], "RCPT-HAND");
            await until("the manual payment to stop at its journal write, holding the run lock", blocked);
            whole = wholeRun(run, "BULK-1"); void whole.then(() => { wholeSettled = true; });
            await until("the whole-run payment to queue on the run's row lock", async () => { assert.equal(wholeSettled, false, "the whole-run payment went ahead while the manual payment held the run lock"); return queuedOnRunLock(observer); });
            await release();
        });
        ok(await manual); ok(await whole);

        const rows = await q(`SELECT "staffId", status::text AS status, "paymentReference" AS ref FROM "Payslip" WHERE "runId" = $1`, run);
        assert.ok(rows.every((r: any) => r.status === "PAID"), "every payslip is paid");
        assert.equal(rows.find((r: any) => r.staffId === nb1.staffId).ref, "RCPT-HAND", "the payslip paid by hand keeps ITS reference");
        for (const sid of [nb2.staffId, bk.staffId]) assert.equal(rows.find((r: any) => r.staffId === sid).ref, "BULK-1");
        assert.equal(await journalsFor(s[nb1.staffId].id), 1, "one journal for the payslip paid by hand");
        assert.equal(await journalsFor(run), 1, "one whole-run journal");
        assert.equal(await cashPaidOut(run, Object.values(s).map(p => p.id)), total(s), "the cash paid out equals the run's net pay exactly: the hand-paid payslip was NOT paid again by the whole-run journal");
        assert.equal(j(ok(await w.request("GET", `/payroll/runs/${run}`, { token: admin.token }))).status, "PAID");
    });

    it("order 2: a whole-run payment holds the run lock; a manual payment started meanwhile WAITS, re-reads, and is refused because the run is paid. The payslip is paid exactly once", async () => {
        const run = await approvedRun(2); const s = await payslips(run);
        let whole!: Promise<HttpResult>, manual!: Promise<HttpResult>, manualSettled = false;
        await whileWritesBlocked("JournalEntry", async (observer, blocked, release) => {
            whole = wholeRun(run, "BULK-2");
            await until("the whole-run payment to stop at its journal write, holding the run lock", blocked);
            manual = byHand(run, [s[nb1.staffId].id], "RCPT-LATE"); void manual.then(() => { manualSettled = true; });
            await until("the manual payment to queue on the run's row lock", async () => { assert.equal(manualSettled, false, "the manual payment went ahead while the whole-run payment held the run lock"); return queuedOnRunLock(observer); });
            await release();
        });
        ok(await whole);
        const late = await manual; assert.equal(late.status, 409, late.raw.slice(0, 300)); assert.equal(code(late), "RUN_NOT_APPROVED");

        const rows = await q(`SELECT status::text AS status, "paymentReference" AS ref FROM "Payslip" WHERE "runId" = $1`, run);
        assert.ok(rows.every((r: any) => r.status === "PAID" && r.ref === "BULK-2"), "every payslip is paid by the whole-run payment, with its reference");
        assert.equal(await journalsFor(s[nb1.staffId].id), 0, "no per-payslip journal: the manual request paid nothing");
        assert.equal(await journalsFor(run), 1);
        assert.equal(await cashPaidOut(run, Object.values(s).map(p => p.id)), total(s), "the cash paid out equals the run's net pay exactly");
    });

    it("the same payslip requested twice by hand while the first holds the run lock: the second WAITS, re-reads, and is refused (ALREADY_PAID); one journal", async () => {
        const run = await approvedRun(3); const s = await payslips(run); const target = s[nb1.staffId].id;
        let first!: Promise<HttpResult>, second!: Promise<HttpResult>, secondSettled = false;
        await whileWritesBlocked("JournalEntry", async (observer, blocked, release) => {
            first = byHand(run, [target], "RCPT-FIRST");
            await until("the first payment to stop at its journal write", blocked);
            second = byHand(run, [target], "RCPT-SECOND"); void second.then(() => { secondSettled = true; });
            await until("the second payment to queue on the run's row lock", async () => { assert.equal(secondSettled, false, "the second payment went ahead"); return queuedOnRunLock(observer); });
            await release();
        });
        ok(await first);
        const dup = await second; assert.equal(dup.status, 409); assert.equal(code(dup), "MANUAL_PAYMENT_NOT_ALLOWED"); assert.equal(dup.body.details.problems[0].reason, "ALREADY_PAID");
        assert.equal(await journalsFor(target), 1);
        assert.equal((await q(`SELECT "paymentReference" AS r FROM "Payslip" WHERE id = $1`, target))[0].r, "RCPT-FIRST", "the evidence of the first payment was not replaced");
        assert.equal(await cashPaidOut(run, [target]), BigInt(s[nb1.staffId].net));
    });
});

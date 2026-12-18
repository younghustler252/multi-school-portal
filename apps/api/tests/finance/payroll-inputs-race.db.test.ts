/* REM-040: payroll approval against EVERY input that can change what a run is calculated from, on real PostgreSQL and the real Express app.
   (Pay-profile changes are covered in payroll-r32.db.test.ts; this file covers the rest: loan creation, pay-component changes and staff activation.)

   Each test FORCES the interleaving, no sleeps: a separate connection holds a table lock that stops ONE request at a known point; the other request's state is read from
   pg_locks (queued for the school's pay-inputs advisory lock) before the stopped one is released. Two directions per input:
     A  the approval has validated its inputs and is stopped before it freezes the payslips; the change is fired and must WAIT. The approved payslips are exactly the
        validated state, and the change lands afterwards.
     B  the change is uncommitted (stopped before it commits); the approval is fired and must WAIT, then refuses with 409 PAYROLL_STALE_INPUTS naming who and why, and
        records nothing (no payslip numbered or frozen, run still waiting).
   Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult } from "../helpers/finance-http-world";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the REM-040 concurrency tests must not be skipped there");

describe("REM-040: approval cannot interleave with a loan, a pay component or staff activation (real PostgreSQL + real Express)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: FinanceWorld; let admin: Persona, creator: Persona, approver: Persona; let dues: string;
    const Y = new Date().getUTCFullYear() - 1;
    const j = (r: HttpResult) => r.body?.data; const code = (r: HttpResult) => r.body?.code;
    const ok = (r: HttpResult, status = 200) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.raw.slice(0, 300)}`); return r; };
    const q = <T = any>(sql: string, ...a: unknown[]) => w.run(async () => (await w.db().$queryRawUnsafe(sql, ...a)) as T);
    const table = (name: string) => `"${w.schemaName}"."${name}"`;
    const until = async (what: string, condition: () => Promise<boolean>) => {
        const deadline = Date.now() + 8_000;
        while (!(await condition())) { if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 20)); }
    };
    /** Holds a SHARE lock (reads pass, writes wait) on one tenant table for as long as `fn` needs it. */
    async function whileWritesBlocked(name: string, fn: (observer: Pool, blocked: () => Promise<boolean>, release: () => Promise<void>) => Promise<void>) {
        const observer = new Pool({ connectionString: testDatabaseUrl, max: 2 }); const holder = await observer.connect(); let held = false;
        const release = async () => { if (held) { held = false; await holder.query("ROLLBACK"); } };
        try {
            await holder.query("BEGIN"); held = true; await holder.query(`LOCK TABLE ${table(name)} IN SHARE MODE`);
            await fn(observer, async () => (await observer.query(`SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND NOT granted`, [table(name)])).rows.length > 0, release);
        } finally { await release(); holder.release(); await observer.end(); }
    }
    const queuedForPayInputs = async (observer: Pool) => (await observer.query(
        `SELECT 1 FROM pg_locks l, (SELECT hashtextextended($1::text, 0) AS key) k WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND NOT l.granted
          AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`, [`payinputs:${w.schoolId}`])).rows.length > 0;

    const openPeriod = (m: number) => w.run(() => w.db().financePeriod.upsert({ where: { name: `${Y}-${String(m).padStart(2, "0")}` }, update: {}, create: { name: `${Y}-${String(m).padStart(2, "0")}`, startDate: new Date(Date.UTC(Y, m - 1, 1)), endDate: new Date(Date.UTC(Y, m, 0)) } }));
    async function submittedRun(month: number): Promise<string> {
        await openPeriod(month);
        const id = j(ok(await w.request("POST", "/payroll/runs", { token: creator.token, body: { periodYear: Y, periodMonth: month, payDate: `${Y}-${String(month).padStart(2, "0")}-28` } }), 201)).id;
        ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token })); ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token }));
        return id;
    }
    const approve = (id: string) => w.request("POST", `/payroll/runs/${id}/approve`, { token: approver.token, body: {} });
    const status = async (id: string) => j(ok(await w.request("GET", `/payroll/runs/${id}`, { token: admin.token }))).status;
    const untouched = (id: string) => q(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND ("payslipNumber" IS NOT NULL OR snapshot IS NOT NULL)`, id).then(r => r[0].n);
    const newLoan = (staffId: string, month: number) => w.request("POST", "/payroll/loans", { token: admin.token, body: { staffId, principalKobo: 50_000, monthlyRepaymentKobo: 3_000, startMonth: `${Y}-${String(month).padStart(2, "0")}`, accountId: w.accounts.cash, requestId: `loan-${randomUUID()}` } });
    const payslip = async (runId: string, staffId: string) => (await q(`SELECT id, "netKobo"::text AS net FROM "Payslip" WHERE "runId" = $1 AND "staffId" = $2`, runId, staffId))[0];
    const withDues = async (staffId: string) => ok(await w.request("POST", "/payroll/profiles", { token: admin.token, body: { staffId, effectiveFrom: `${Y}-01-02`, basicSalaryKobo: 80_000, accountNumber: "0123456789", bankCode: "058", bankName: "Test Bank", accountName: "Staff", components: [{ componentId: dues }] } }), 201);

    /** Runs a race. `stopper` stops one request at a known point (it returns once that request is stopped); `other` is then fired and must queue. */
    async function race(o: { blockTable: string; first: () => Promise<HttpResult>; other: () => Promise<HttpResult>; firstIsApproval: boolean }) {
        let first!: Promise<HttpResult>, other!: Promise<HttpResult>, otherSettled = false;
        await whileWritesBlocked(o.blockTable, async (observer, blocked, release) => {
            first = o.first();
            await until("the first request to stop at its write", blocked);
            other = o.other(); void other.then(() => { otherSettled = true; });
            await until("the second request to queue behind it", async () => { assert.equal(otherSettled, false, o.firstIsApproval ? "the change went ahead while an approval was in progress" : "the approval went ahead while the change was in progress"); return queuedForPayInputs(observer); });
            await release();
        });
        return { first: await first, other: await other };
    }

    before(async () => {
        w = await buildFinanceWorld();
        admin = await w.addPersona({ label: "admin", grantsAll: true });
        creator = await w.addPersona({ label: "creator", permissions: ["payroll.runs.view", "payroll.runs.create"] });
        approver = await w.addPersona({ label: "approver", permissions: ["payroll.runs.view", "payroll.runs.approve"] });
        await w.setSetting("finance.second_approval_threshold_kobo", 0);
        dues = j(ok(await w.request("POST", "/payroll/components", { token: admin.token, body: { code: "UNION", name: "Union dues", type: "DEDUCTION", calcType: "FIXED", defaultValue: 2_000, liabilityAccountId: w.accounts.generalLiability } }), 201)).id;
    });
    after(async () => { await w.cleanup(); });

    /* ───────────────────────── loans ───────────────────────── */
    describe("loan creation", () => {
        it("A: a loan created after the approval validated waits; the approved payslip is exactly the validated state, and the loan is untouched (never half repaid)", async () => {
            const s = await w.addPaidStaff({ first: "LoanA", basicKobo: 70_000n }); const month = 1, run = await submittedRun(month);
            const before = await payslip(run, s.staffId);
            const r = await race({ blockTable: "JournalEntry", firstIsApproval: true, first: () => approve(run), other: () => newLoan(s.staffId, month) });
            ok(r.first); ok(r.other, 201);
            const after = await payslip(run, s.staffId);
            assert.equal(after.net, before.net, "net pay is the validated one");
            assert.equal(await q(`SELECT count(*)::int AS n FROM "PayslipLine" WHERE "payslipId" = $1 AND kind = 'LOAN'`, after.id).then(x => x[0].n), 0, "no repayment line for a loan that did not exist when it was validated");
            const loan = (await q(`SELECT "balanceKobo"::text AS b FROM "StaffLoan" WHERE "staffId" = $1`, s.staffId))[0]; assert.equal(loan.b, "50000", "the loan was not repaid by this run");
        });
        it("B: an approval fired while a loan creation is uncommitted waits for it, then refuses with 409 PAYROLL_STALE_INPUTS (LOAN_ADDED) and records nothing", async () => {
            const s = await w.addPaidStaff({ first: "LoanB", basicKobo: 70_000n }); const month = 2, run = await submittedRun(month);
            const r = await race({ blockTable: "StaffLoan", firstIsApproval: false, first: () => newLoan(s.staffId, month), other: () => approve(run) });
            ok(r.first, 201);
            assert.equal(r.other.status, 409, r.other.raw.slice(0, 300)); assert.equal(code(r.other), "PAYROLL_STALE_INPUTS");
            assert.ok(r.other.body.details.changes.some((c: any) => c.staffId === s.staffId && c.reason === "LOAN_ADDED"), JSON.stringify(r.other.body.details));
            assert.equal(await status(run), "PENDING_APPROVAL"); assert.equal(await untouched(run), 0, "nothing was numbered or frozen");
        });
    });

    /* ───────────────────────── pay components ───────────────────────── */
    describe("pay-component changes", () => {
        const setValue = (v: number) => w.request("PUT", `/payroll/components/${dues}`, { token: admin.token, body: { defaultValue: v } });
        const duesLine = async (runId: string, staffId: string) => { const p = await payslip(runId, staffId); return (await q(`SELECT "amountKobo"::text AS a FROM "PayslipLine" WHERE "payslipId" = $1 AND "componentId" = $2`, p.id, dues))[0]?.a; };

        it("A: a component value changed after the approval validated waits; the payslip carries the validated value, the new value applies afterwards", async () => {
            const s = await w.addPaidStaff({ first: "CompA", basicKobo: 80_000n }); await withDues(s.staffId); const month = 3, run = await submittedRun(month);
            assert.equal(await duesLine(run, s.staffId), "2000");
            const r = await race({ blockTable: "JournalEntry", firstIsApproval: true, first: () => approve(run), other: () => setValue(3_000) });
            ok(r.first); ok(r.other);
            assert.equal(await duesLine(run, s.staffId), "2000", "the approved payslip has the value that was validated");
            assert.equal((await q(`SELECT "defaultValue"::text AS v FROM "PayComponent" WHERE id = $1`, dues))[0].v, "3000", "and the change applied afterwards");
        });
        it("B: an approval fired while a component change is uncommitted waits for it, then refuses with 409 PAYROLL_STALE_INPUTS (PAY_CHANGED) and records nothing", async () => {
            const s = await w.addPaidStaff({ first: "CompB", basicKobo: 80_000n }); await withDues(s.staffId); const month = 4, run = await submittedRun(month);   // calculated with the value 3000
            const r = await race({ blockTable: "PayComponent", firstIsApproval: false, first: () => setValue(4_000), other: () => approve(run) });
            ok(r.first);
            assert.equal(r.other.status, 409, r.other.raw.slice(0, 300)); assert.equal(code(r.other), "PAYROLL_STALE_INPUTS");
            assert.ok(r.other.body.details.changes.some((c: any) => c.staffId === s.staffId && c.reason === "PAY_CHANGED"), JSON.stringify(r.other.body.details));
            assert.equal(await status(run), "PENDING_APPROVAL"); assert.equal(await untouched(run), 0);
        });
        it("B: switching a component OFF while it is uncommitted is the same: the approval waits, then refuses (the run must be calculated again)", async () => {
            const s = await w.addPaidStaff({ first: "CompC", basicKobo: 80_000n }); await withDues(s.staffId); const month = 5, run = await submittedRun(month);
            const r = await race({ blockTable: "PayComponent", firstIsApproval: false, first: () => w.request("POST", `/payroll/components/${dues}/deactivate`, { token: admin.token, body: {} }), other: () => approve(run) });
            ok(r.first);
            assert.equal(r.other.status, 409, r.other.raw.slice(0, 300)); assert.equal(code(r.other), "PAYROLL_STALE_INPUTS");
            assert.equal(await status(run), "PENDING_APPROVAL"); assert.equal(await untouched(run), 0);
        });
    });

    /* ───────────────────────── staff activation ───────────────────────── */
    describe("staff activation", () => {
        const deactivate = (staffId: string) => w.request("POST", `/staff/${staffId}/deactivate`, { token: admin.token, body: {} });
        it("A: a staff member deactivated after the approval validated waits; they are in the approved run (validated as active), and are deactivated afterwards", async () => {
            const s = await w.addPaidStaff({ first: "StaffA", basicKobo: 70_000n }); const month = 6, run = await submittedRun(month);
            const r = await race({ blockTable: "JournalEntry", firstIsApproval: true, first: () => approve(run), other: () => deactivate(s.staffId) });
            ok(r.first); ok(r.other);
            assert.ok((await payslip(run, s.staffId)), "their payslip is in the approved run");
            assert.equal((await q(`SELECT "isActive" AS a FROM "Staff" WHERE id = $1`, s.staffId))[0].a, false, "and the deactivation applied afterwards");
        });
        it("B: an approval fired while a deactivation is uncommitted waits for it, then refuses with 409 PAYROLL_STALE_INPUTS (NO_LONGER_PAID) and records nothing", async () => {
            const s = await w.addPaidStaff({ first: "StaffB", basicKobo: 70_000n }); const month = 7, run = await submittedRun(month);
            const r = await race({ blockTable: "Staff", firstIsApproval: false, first: () => deactivate(s.staffId), other: () => approve(run) });
            ok(r.first);
            assert.equal(r.other.status, 409, r.other.raw.slice(0, 300)); assert.equal(code(r.other), "PAYROLL_STALE_INPUTS");
            assert.ok(r.other.body.details.changes.some((c: any) => c.staffId === s.staffId && c.reason === "NO_LONGER_PAID"), JSON.stringify(r.other.body.details));
            assert.equal(await status(run), "PENDING_APPROVAL"); assert.equal(await untouched(run), 0);
        });
    });

    /* ───────────────────────── run reversal (it restores loan repayments, so it changes what another run would deduct) ───────────────────────── */
    describe("run reversal", () => {
        it("A: reversing another run while an approval is in progress waits for it, then reverses; both end consistent", async () => {
            const first = await submittedRun(10); ok(await approve(first));                    // an approved, unpaid run that will be reversed
            const second = await submittedRun(9);
            const reverse = () => w.request("POST", `/payroll/runs/${first}/reverse`, { token: approver.token, body: { reason: "wrong figures" } });
            const r = await race({ blockTable: "JournalEntry", firstIsApproval: true, first: () => approve(second), other: reverse });
            ok(r.first); ok(r.other);
            assert.equal(await status(second), "APPROVED"); assert.equal(await status(first), "CANCELLED");
        });
    });
});

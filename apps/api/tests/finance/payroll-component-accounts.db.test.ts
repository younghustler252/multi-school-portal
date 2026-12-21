/* REM-040 (final review finding): approval must refuse a run whose pay-component POSTING ACCOUNTS changed after it was calculated, on real PostgreSQL and the real Express app.

   The accrual an approval posts is booked to the accounts stored on the payslip lines (accrualLines), which are copied from the component at calculation time. A component's
   expense and liability accounts can be changed under the shared pay-inputs lock (PUT /payroll/components/:id), so the stale-input check has to compare them too, otherwise an
   approval books the accrual to the OLD account from the stored payslip.

   Part 1 (sequential, nothing to interleave): calculate and submit a run, change a component's account, then approve. Expected: 409 PAYROLL_STALE_INPUTS (PAY_CHANGED) naming the
   staff member, and NOTHING recorded: run still waiting, no payslip numbered or frozen, no accrual journal. After reject + calculate again the approval succeeds and the accrual is
   booked to the NEW account (old account untouched). Covers every component type and account field that can apply:
        EARNING                 expense account (changed, and cleared back to the default Salaries expense)
        DEDUCTION               liability account
        EMPLOYER_CONTRIBUTION   expense account, and liability account (each on its own)
   plus a control (a change that does not alter any posting field is NOT stale).
   Part 2 (forced interleavings, no sleeps: a table lock stops one request at a known point and pg_locks shows the other queued on the school's pay-inputs lock, exactly as in
   payroll-inputs-race.db.test.ts, which is unchanged): an account change fired after the approval validated WAITS (the approval books the validated account, the change lands
   afterwards), and an approval fired during an uncommitted account change waits, then refuses.
   Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult } from "../helpers/finance-http-world";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the REM-040 account tests must not be skipped there");

describe("REM-040: approval refuses a run whose pay-component posting accounts changed (real PostgreSQL + real Express)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: FinanceWorld; let admin: Persona, creator: Persona, approver: Persona;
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
    /** Runs a race: `first` is stopped at its write on `blockTable`; `other` is then fired and must queue behind it on the pay-inputs lock. */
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

    const openPeriod = (m: number) => w.run(() => w.db().financePeriod.upsert({ where: { name: `${Y}-${String(m).padStart(2, "0")}` }, update: {}, create: { name: `${Y}-${String(m).padStart(2, "0")}`, startDate: new Date(Date.UTC(Y, m - 1, 1)), endDate: new Date(Date.UTC(Y, m, 0)) } }));
    async function createRun(month: number): Promise<string> {
        await openPeriod(month);
        return j(ok(await w.request("POST", "/payroll/runs", { token: creator.token, body: { periodYear: Y, periodMonth: month, payDate: `${Y}-${String(month).padStart(2, "0")}-28` } }), 201)).id;
    }
    const calculateAndSubmit = async (id: string) => { ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token })); ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token })); };
    const submittedRun = async (month: number) => { const id = await createRun(month); await calculateAndSubmit(id); return id; };
    const approve = (id: string) => w.request("POST", `/payroll/runs/${id}/approve`, { token: approver.token, body: {} });
    const reject = async (id: string) => ok(await w.request("POST", `/payroll/runs/${id}/reject`, { token: approver.token, body: { reason: "component accounts changed" } }));
    const runRow = async (id: string) => (await q(`SELECT status, "accrualJournalId" FROM "PayrollRun" WHERE id = $1`, id))[0];
    const untouched = (id: string) => q(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND ("payslipNumber" IS NOT NULL OR snapshot IS NOT NULL)`, id).then(r => r[0].n);
    const accruals = (id: string) => q(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_ACCRUAL' AND "sourceId" = $1`, id).then(r => r[0].n);
    const moved = async (accountId: string) => { const r = (await q(`SELECT COALESCE(sum("debitKobo"), 0)::text AS d, COALESCE(sum("creditKobo"), 0)::text AS c FROM "JournalLine" WHERE "ledgerAccountId" = $1`, accountId))[0]; return { debit: r.d as string, credit: r.c as string }; };

    let seq = 0;
    const account = (type: "EXPENSE" | "LIABILITY", name: string) => w.run(async () => (await w.db().ledgerAccount.create({ data: { code: `9${String(++seq).padStart(3, "0")}`, name, type, subtype: "GENERAL" } })).id as string);
    type Kind = "EARNING" | "DEDUCTION" | "EMPLOYER_CONTRIBUTION";
    const AMOUNT: Record<Kind, number> = { EARNING: 5_000, DEDUCTION: 1_000, EMPLOYER_CONTRIBUTION: 2_000 };
    /** One component of the given kind, one staff member who has it, fresh OLD / NEW accounts, so every journal total below belongs to this test alone. */
    async function scenario(kind: Kind, label: string) {
        const oldExpense = await account("EXPENSE", `${label} expense (old)`), newExpense = await account("EXPENSE", `${label} expense (new)`);
        const oldLiability = await account("LIABILITY", `${label} liability (old)`), newLiability = await account("LIABILITY", `${label} liability (new)`);
        const component = j(ok(await w.request("POST", "/payroll/components", { token: admin.token, body: {
            code: `ACC_${label.toUpperCase()}`, name: `${label} component`, type: kind, calcType: "FIXED", defaultValue: AMOUNT[kind],
            ...(kind !== "DEDUCTION" && { expenseAccountId: oldExpense }), ...(kind !== "EARNING" && { liabilityAccountId: oldLiability }),
        } }), 201)).id as string;
        const s = await w.addPaidStaff({ first: label, basicKobo: 80_000n });
        ok(await w.request("POST", "/payroll/profiles", { token: admin.token, body: { staffId: s.staffId, effectiveFrom: `${Y}-01-02`, basicSalaryKobo: 80_000, accountNumber: "0123456789", bankCode: "058", bankName: "Test Bank", accountName: "Staff", components: [{ componentId: component }] } }), 201);
        const update = (body: Record<string, unknown>) => w.request("PUT", `/payroll/components/${component}`, { token: admin.token, body });
        return { staffId: s.staffId, component, oldExpense, newExpense, oldLiability, newLiability, update };
    }
    const assertRefusedAndNothingRecorded = async (r: HttpResult, run: string, staffId: string) => {
        assert.equal(r.status, 409, r.raw.slice(0, 300)); assert.equal(code(r), "PAYROLL_STALE_INPUTS");
        assert.ok(r.body.details.changes.some((c: any) => c.staffId === staffId && c.reason === "PAY_CHANGED"), JSON.stringify(r.body.details));
        const row = await runRow(run);
        assert.equal(row.status, "PENDING_APPROVAL", "the run is still waiting"); assert.equal(row.accrualJournalId, null, "no accrual journal is linked");
        assert.equal(await accruals(run), 0, "no accrual was posted"); assert.equal(await untouched(run), 0, "no payslip was numbered or frozen");
    };
    /** After a refusal: reject, calculate again, submit, approve. The accrual must now follow the component's CURRENT account. */
    const recalculateAndApprove = async (run: string) => { await reject(run); await calculateAndSubmit(run); ok(await approve(run)); assert.equal((await runRow(run)).status, "APPROVED"); assert.equal(await accruals(run), 1); };

    before(async () => {
        w = await buildFinanceWorld();
        admin = await w.addPersona({ label: "admin", grantsAll: true });
        creator = await w.addPersona({ label: "creator", permissions: ["payroll.runs.view", "payroll.runs.create"] });
        approver = await w.addPersona({ label: "approver", permissions: ["payroll.runs.view", "payroll.runs.approve"] });
        await w.setSetting("finance.second_approval_threshold_kobo", 0);
    });
    after(async () => { await w.cleanup(); });

    describe("an account changed after the calculation is a stale input (sequential)", () => {
        it("EARNING, expense account changed: 409 PAYROLL_STALE_INPUTS, nothing recorded; recalculated, the expense is booked to the new account", async () => {
            const s = await scenario("EARNING", "EarnExp"); const run = await submittedRun(1);
            ok(await s.update({ expenseAccountId: s.newExpense }));
            await assertRefusedAndNothingRecorded(await approve(run), run, s.staffId);
            await recalculateAndApprove(run);
            assert.deepEqual(await moved(s.newExpense), { debit: "5000", credit: "0" }, "the earning is booked to the new expense account");
            assert.deepEqual(await moved(s.oldExpense), { debit: "0", credit: "0" }, "and nothing to the old one");
        });
        it("EARNING, expense account cleared (back to the default Salaries expense): also stale", async () => {
            const s = await scenario("EARNING", "EarnClr"); const run = await submittedRun(2);
            ok(await s.update({ expenseAccountId: null }));
            await assertRefusedAndNothingRecorded(await approve(run), run, s.staffId);
            await recalculateAndApprove(run);
            assert.deepEqual(await moved(s.oldExpense), { debit: "0", credit: "0" }, "the cleared account receives nothing from the recalculated run");
        });
        it("DEDUCTION, liability account changed: 409 PAYROLL_STALE_INPUTS, nothing recorded; recalculated, the amount owed is booked to the new account", async () => {
            const s = await scenario("DEDUCTION", "DedLia"); const run = await submittedRun(3);
            ok(await s.update({ liabilityAccountId: s.newLiability }));
            await assertRefusedAndNothingRecorded(await approve(run), run, s.staffId);
            await recalculateAndApprove(run);
            assert.deepEqual(await moved(s.newLiability), { debit: "0", credit: "1000" }, "the deduction is owed to the new liability account");
            assert.deepEqual(await moved(s.oldLiability), { debit: "0", credit: "0" }, "and nothing to the old one");
        });
        it("EMPLOYER_CONTRIBUTION, expense account changed (liability unchanged): 409 PAYROLL_STALE_INPUTS, nothing recorded; recalculated, booked to the new expense account", async () => {
            const s = await scenario("EMPLOYER_CONTRIBUTION", "EmpExp"); const run = await submittedRun(4);
            ok(await s.update({ expenseAccountId: s.newExpense }));
            await assertRefusedAndNothingRecorded(await approve(run), run, s.staffId);
            await recalculateAndApprove(run);
            assert.deepEqual(await moved(s.newExpense), { debit: "2000", credit: "0" });
            assert.deepEqual(await moved(s.oldExpense), { debit: "0", credit: "0" });
            assert.deepEqual(await moved(s.oldLiability), { debit: "0", credit: "2000" }, "the liability account was not changed and still receives the contribution");
        });
        it("EMPLOYER_CONTRIBUTION, liability account changed (expense unchanged): 409 PAYROLL_STALE_INPUTS, nothing recorded; recalculated, owed to the new liability account", async () => {
            const s = await scenario("EMPLOYER_CONTRIBUTION", "EmpLia"); const run = await submittedRun(5);
            ok(await s.update({ liabilityAccountId: s.newLiability }));
            await assertRefusedAndNothingRecorded(await approve(run), run, s.staffId);
            await recalculateAndApprove(run);
            assert.deepEqual(await moved(s.newLiability), { debit: "0", credit: "2000" });
            assert.deepEqual(await moved(s.oldLiability), { debit: "0", credit: "0" });
            assert.deepEqual(await moved(s.oldExpense), { debit: "2000", credit: "0" }, "the expense account was not changed and still receives the contribution");
        });
        it("control: a change that alters no posting field (a rename, the same accounts sent again) is NOT stale; the accrual goes to the original accounts", async () => {
            const s = await scenario("EMPLOYER_CONTRIBUTION", "Ctrl"); const run = await submittedRun(6);
            ok(await s.update({ name: "Renamed contribution", expenseAccountId: s.oldExpense, liabilityAccountId: s.oldLiability }));
            ok(await approve(run)); assert.equal((await runRow(run)).status, "APPROVED");
            assert.deepEqual(await moved(s.oldExpense), { debit: "2000", credit: "0" }); assert.deepEqual(await moved(s.oldLiability), { debit: "0", credit: "2000" });
            assert.deepEqual(await moved(s.newExpense), { debit: "0", credit: "0" });
        });
    });

    describe("an account change and an approval cannot interleave (forced, no sleeps)", () => {
        it("A: a liability-account change fired after the approval validated WAITS; the accrual is booked to the validated account and the change lands afterwards", async () => {
            const s = await scenario("DEDUCTION", "RaceA"); const run = await submittedRun(7);
            const r = await race({ blockTable: "JournalEntry", firstIsApproval: true, first: () => approve(run), other: () => s.update({ liabilityAccountId: s.newLiability }) });
            ok(r.first); ok(r.other);
            assert.equal((await runRow(run)).status, "APPROVED");
            assert.deepEqual(await moved(s.oldLiability), { debit: "0", credit: "1000" }, "the approved accrual uses the account that was validated");
            assert.deepEqual(await moved(s.newLiability), { debit: "0", credit: "0" });
            assert.equal((await q(`SELECT "liabilityAccountId" AS a FROM "PayComponent" WHERE id = $1`, s.component))[0].a, s.newLiability, "and the change applied afterwards");
        });
        it("B: an approval fired while an expense-account change is uncommitted waits for it, then refuses with 409 PAYROLL_STALE_INPUTS (PAY_CHANGED) and records nothing", async () => {
            const s = await scenario("EARNING", "RaceB"); const run = await submittedRun(8);
            const r = await race({ blockTable: "PayComponent", firstIsApproval: false, first: () => s.update({ expenseAccountId: s.newExpense }), other: () => approve(run) });
            ok(r.first);
            await assertRefusedAndNothingRecorded(r.other, run, s.staffId);
        });
    });
});

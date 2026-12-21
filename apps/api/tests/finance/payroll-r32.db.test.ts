/* R3.2 Part 1 — PAYROLL on real PostgreSQL AND the real Express app (REM-037 to REM-043).

   Not in-memory: a real tenant schema (every tenant migration applied), the exact app the server runs (src/app.ts) on a real socket, the real adapter-pg
   pools, real roles/permissions/plan rows behind the middleware. Only the salary-transfer provider is replaced (see helpers/finance-http-world.ts).
   PR #119 already proves the Payroll advisory-lock adapter path (tests/finance/payroll-advisory-locks.db.test.ts): this file does not repeat it. It
   checks the same invariants one level up, through HTTP, where the route, the middleware and the use case's transaction all take part.
   Runs only when TEST_DATABASE_URL is set; in CI a missing database FAILS the run instead of skipping. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult } from "../helpers/finance-http-world";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R3.2 payroll tests must not be skipped there");

describe("R3.2 Part 1: Payroll (real PostgreSQL + real Express)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: FinanceWorld;
    let admin: Persona, creator: Persona, approver: Persona, approver2: Persona, payer: Persona, nobody: Persona, viewer: Persona;
    let S1: { staffId: string }, S2: { staffId: string };
    let comp: { tax: string; pension: string; dues: string };
    const Y = new Date().getUTCFullYear() - 1;                 // scenario months live in last year: each needs an open finance period (opened below)
    const j = (r: HttpResult) => r.body?.data;
    const code = (r: HttpResult) => r.body?.code;
    const ok = (r: HttpResult, status = 200) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.raw.slice(0, 300)}`); return r; };

    const openPeriod = (y: number, m: number) => w.run(() => w.db().financePeriod.upsert({ where: { name: `${y}-${String(m).padStart(2, "0")}` }, update: {}, create: { name: `${y}-${String(m).padStart(2, "0")}`, startDate: new Date(Date.UTC(y, m - 1, 1)), endDate: new Date(Date.UTC(y, m, 0)) } }));
    const createRun = (month: number, t = creator, year = Y) => w.request("POST", "/payroll/runs", { token: t.token, body: { periodYear: year, periodMonth: month, payDate: `${year}-${String(month).padStart(2, "0")}-28` } });
    /** create -> calculate -> submit (not yet approved) */
    async function submittedRun(month: number): Promise<string> {
        await openPeriod(Y, month);
        const id = j(ok(await createRun(month), 201)).id;
        ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token }));
        ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token }));
        return id;
    }
    async function approvedRun(month: number): Promise<string> {
        const id = await submittedRun(month);
        ok(await w.request("POST", `/payroll/runs/${id}/approve`, { token: approver.token, body: {} }));
        return id;
    }
    const approve = (id: string, t = approver) => w.request("POST", `/payroll/runs/${id}/approve`, { token: t.token, body: {} });
    const dueList = async (): Promise<Array<{ account: { id: string; name: string }; owedKobo: string }>> => j(ok(await w.request("GET", "/payroll/remittances/due", { token: admin.token })));
    const balanceOf = (accountId: string) => w.run(async () => BigInt((await w.resolve<any>("ledgerReportRepository").balancesAsOf(w.period.today, false)).find((r: any) => r.accountId === accountId)?.balanceKobo ?? 0n));
    const count = (sql: string, ...args: unknown[]) => w.run(async () => Number((await w.db().$queryRawUnsafe(sql, ...args))[0].n));

    before(async () => {
        w = await buildFinanceWorld();
        admin = await w.addPersona({ label: "admin", grantsAll: true });
        creator = await w.addPersona({ label: "creator", permissions: ["payroll.runs.view", "payroll.runs.create"] });
        approver = await w.addPersona({ label: "approver", permissions: ["payroll.runs.view", "payroll.runs.approve"] });
        approver2 = await w.addPersona({ label: "approver2", permissions: ["payroll.runs.view", "payroll.runs.approve"] });
        payer = await w.addPersona({ label: "payer", permissions: ["payroll.runs.view", "payroll.runs.pay"] });
        viewer = await w.addPersona({ label: "viewer", permissions: ["payroll.runs.view"] });
        nobody = await w.addPersona({ label: "nobody" });

        // components through the real route (this is also how REM-042's "accepted by component setup" is established)
        const mk = async (codeName: string, type: string, value: number, liabilityAccountId: string) =>
            j(ok(await w.request("POST", "/payroll/components", { token: admin.token, body: { code: codeName, name: codeName, type, calcType: "FIXED", defaultValue: value, liabilityAccountId } }), 201)).id as string;
        comp = { tax: await mk("PAYE", "DEDUCTION", 10_000, w.accounts.taxPayable), pension: await mk("PENSION_ER", "EMPLOYER_CONTRIBUTION", 5_000, w.accounts.pensionPayable), dues: await mk("UNION", "DEDUCTION", 2_000, w.accounts.generalLiability) };
        S1 = await w.addPaidStaff({ first: "Ada", basicKobo: 100_000n }); S2 = await w.addPaidStaff({ first: "Bola", basicKobo: 150_000n });
        for (const [s, basic] of [[S1, 100_000], [S2, 150_000]] as const) {
            ok(await w.request("POST", "/payroll/profiles", { token: admin.token, body: { staffId: s.staffId, effectiveFrom: `${Y}-01-02`, basicSalaryKobo: basic, accountNumber: "0123456789", bankCode: "058", bankName: "Test Bank", accountName: "Staff", components: [{ componentId: comp.tax }, { componentId: comp.pension }, { componentId: comp.dues }] } }), 201);
        }
    });
    after(async () => { await w.cleanup(); });

    /* ───────────────────────── REM-037: one live run per month ───────────────────────── */
    describe("REM-037 payroll run uniqueness", () => {
        it("the database itself holds a partial unique index: one run per month that is not cancelled", async () => {
            const [ix] = await w.run(() => w.db().$queryRawUnsafe(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'PayrollRun_one_live_per_month'`));
            assert.ok(ix, "the index exists in the tenant schema built from the real migrations");
            assert.match(ix.indexdef, /UNIQUE INDEX/); assert.match(ix.indexdef, /\("periodYear", "periodMonth"\)/); assert.match(ix.indexdef, /WHERE \(status <> 'CANCELLED'::"PayrollRunStatus"\)/);
        });

        it("six concurrent create requests for one month over HTTP: exactly one run is created, the others get 409 PAYROLL_RUN_EXISTS", async () => {
            const month = 1;
            const res = await Promise.all(Array.from({ length: 6 }, () => createRun(month, creator, Y - 2)));
            assert.equal(res.filter(r => r.status === 201).length, 1, `statuses: ${res.map(r => r.status)}`);
            for (const r of res.filter(r => r.status !== 201)) { assert.equal(r.status, 409); assert.equal(code(r), "PAYROLL_RUN_EXISTS"); }
            assert.equal(await count(`SELECT count(*)::int AS n FROM "PayrollRun" WHERE "periodYear" = $1 AND "periodMonth" = $2 AND status <> 'CANCELLED'`, Y - 2, month), 1);
        });

        it("a cancelled run is replaced by a new one for the same month, and the cancelled run stays in history", async () => {
            const month = 2, year = Y - 2;
            const first = j(ok(await createRun(month, creator, year), 201)).id;
            ok(await w.request("POST", `/payroll/runs/${first}/cancel`, { token: creator.token, body: { reason: "wrong month" } }));
            const second = j(ok(await createRun(month, creator, year), 201)).id;
            assert.notEqual(first, second);
            assert.equal(await count(`SELECT count(*)::int AS n FROM "PayrollRun" WHERE "periodYear" = $1 AND "periodMonth" = $2`, year, month), 2, "history kept");
            assert.equal(await count(`SELECT count(*)::int AS n FROM "PayrollRun" WHERE "periodYear" = $1 AND "periodMonth" = $2 AND status = 'CANCELLED'`, year, month), 1);
            assert.equal((await createRun(month, creator, year)).status, 409, "and the month is taken again");
        });

    });

    /* ───────────────────────── REM-038: second-approval threshold ───────────────────────── */
    describe("REM-038 second-approval threshold counts the run's total cost once", () => {
        // the two staff: gross 250000, employer pension 2 x 5000 -> employer cost 260000. The old rule compared gross + employer cost = 510000.
        const withThreshold = async (kobo: number, month: number) => { await w.setSetting("finance.second_approval_threshold_kobo", kobo); return submittedRun(month); };
        it("cost exactly at the threshold needs TWO different approvers; one approval only records who", async () => {
            const id = await withThreshold(260_000, 3);
            const first = ok(await approve(id)); assert.equal(j(first).status, "PENDING_APPROVAL"); assert.equal(j(first).approvalsRequired, 2); assert.equal(j(first).approvalsReceived, 1);
            const again = await approve(id); assert.equal(again.status, 403); assert.equal(code(again), "SECOND_APPROVER_MUST_DIFFER");
            assert.equal(j(ok(await approve(id, approver2))).status, "APPROVED");
        });
        it("one kobo below the threshold: a single approval is enough", async () => {
            const id = await withThreshold(260_001, 4);
            assert.equal(j(ok(await approve(id))).status, "APPROVED");
        });
        it("a threshold between the run's cost (260000) and the old double-counted figure (510000) no longer demands two approvals", async () => {
            const id = await withThreshold(400_000, 5);
            assert.equal(j(ok(await approve(id))).status, "APPROVED", "the old gross + employer-cost arithmetic would have asked for a second approver here");
        });
        it("maker-checker: the person who created a run cannot approve it (403 SELF_APPROVAL_NOT_ALLOWED) unless the school allows self approval", async () => {
            await w.setSetting("finance.second_approval_threshold_kobo", 0);
            const both = await w.addPersona({ label: "both", permissions: ["payroll.runs.view", "payroll.runs.create", "payroll.runs.approve"] });
            await openPeriod(Y, 1);
            const mine = j(ok(await createRun(1, both), 201)).id;
            ok(await w.request("POST", `/payroll/runs/${mine}/calculate`, { token: both.token })); ok(await w.request("POST", `/payroll/runs/${mine}/submit`, { token: both.token }));
            const denied = await approve(mine, both); assert.equal(denied.status, 403); assert.equal(code(denied), "SELF_APPROVAL_NOT_ALLOWED");
            await w.setSetting("finance.allow_self_approval", true);
            try { assert.equal(j(ok(await approve(mine, both))).status, "APPROVED", "allowed once the school switches it on"); }
            finally { await w.setSetting("finance.allow_self_approval", false); }
        });
    });

    /* ───────────────────────── REM-039: pay profile replacement ───────────────────────── */
    describe("REM-039 effective-dated pay profile replacement", () => {
        const profile = (staffId: string, effectiveFrom: string, extra: object = {}) => w.request("POST", "/payroll/profiles", { token: admin.token, body: { staffId, effectiveFrom, basicSalaryKobo: 120_000, components: [], ...extra } });
        const rows = (staffId: string) => w.run(() => w.db().staffPayProfile.findMany({ where: { staffId }, orderBy: { effectiveFrom: "asc" } }));

        it("a change that FAILS part-way leaves the previous profile exactly as it was (no closed profile without a replacement)", async () => {
            const s = await w.addPaidStaff({ first: "Rollback", basicKobo: 90_000n });
            const before = await rows(s.staffId); assert.equal(before.length, 1); assert.equal(before[0].effectiveTo, null);
            // the same component twice: validation passes per id, the second INSERT of (profile, component) violates a unique key AFTER the old profile was closed and the new one created
            const failed = await profile(s.staffId, `${Y}-06-01`, { components: [{ componentId: comp.tax }, { componentId: comp.tax }] });
            assert.ok(failed.status >= 400, `the change must fail (got ${failed.status})`);
            const after = await rows(s.staffId);
            assert.equal(after.length, 1, "no half-created profile");
            assert.equal(after[0].effectiveTo, null, "the previous profile was NOT closed");
            assert.equal(after[0].id, before[0].id);
        });

        it("five simultaneous changes over HTTP with different dates never leave overlapping or several open profiles", async () => {
            const s = await w.addPaidStaff({ first: "Race", basicKobo: 80_000n });
            const dates = ["03-01", "04-01", "05-01", "06-01", "07-01"].map(d => `${Y}-${d}`);
            const res = await Promise.all(dates.map(d => profile(s.staffId, d)));
            assert.ok(res.some(r => r.status === 201), "at least one succeeds");
            for (const r of res.filter(r => r.status !== 201)) assert.ok([400, 409].includes(r.status) && code(r) === "PROFILE_DATE_INVALID", `a loser is refused by the date rule, not a database error: ${r.status} ${r.raw.slice(0, 200)}`);
            const all = await rows(s.staffId);
            assert.equal(all.filter(p => p.effectiveTo === null).length, 1, "exactly one open profile");
            for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].effectiveTo && all[i - 1].effectiveTo < all[i].effectiveFrom, `range ${i - 1} ends before range ${i} starts`);
        });
    });

    /* ───────────────────────── REM-040: calculation inputs vs approval ───────────────────────── */
    describe("REM-040 stale inputs cannot be approved (product decision 1: approved)", () => {
        const reject = (id: string) => w.request("POST", `/payroll/runs/${id}/reject`, { token: approver.token, body: { reason: "inputs changed" } });
        const recalc = async (id: string) => { ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token })); ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token })); };
        const slipsNumbered = (id: string) => count(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND "payslipNumber" IS NOT NULL`, id);
        const accruals = (id: string) => count(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_ACCRUAL' AND "sourceId" = $1`, id);

        it("a replaced pay profile (here only the bank account changed), or a newly paid person, blocks approval with 409 PAYROLL_STALE_INPUTS naming who and why; nothing is approved; calculating again makes it approvable; unchanged inputs approve", async () => {
            const s = await w.addPaidStaff({ first: "Stale", basicKobo: 70_000n });
            const month = 8; await openPeriod(Y, month);
            const run = j(ok(await createRun(month), 201)).id;
            await recalc(run);

            // (1) same salary, different bank account: a new pay profile version
            ok(await w.request("POST", "/payroll/profiles", { token: admin.token, body: { staffId: s.staffId, effectiveFrom: `${Y}-${String(month).padStart(2, "0")}-10`, basicSalaryKobo: 70_000, accountNumber: "9876543210", bankCode: "044", bankName: "Other Bank", accountName: "Changed", components: [] } }), 201);
            let r = await approve(run); assert.equal(r.status, 409, r.raw.slice(0, 300)); assert.equal(code(r), "PAYROLL_STALE_INPUTS");
            assert.ok(r.body.details.changes.some((c: any) => c.staffId === s.staffId && c.reason === "PAY_PROFILE_REPLACED"), JSON.stringify(r.body.details));
            assert.equal(j(ok(await w.request("GET", `/payroll/runs/${run}`, { token: admin.token }))).status, "PENDING_APPROVAL", "still waiting: nothing was approved");
            assert.equal(await accruals(run), 0, "no accrual was posted"); assert.equal(await slipsNumbered(run), 0, "no payslip was numbered or frozen");

            // reject, calculate again, and the SAME inputs now approve: but first (2) a new person becomes payable after the calculation
            ok(await reject(run)); await recalc(run);
            const late = await w.addPaidStaff({ first: "Late", basicKobo: 10_000n });
            r = await approve(run); assert.equal(r.status, 409); assert.equal(code(r), "PAYROLL_STALE_INPUTS");
            assert.ok(r.body.details.changes.some((c: any) => c.staffId === late.staffId && c.reason === "NOT_IN_RUN"), JSON.stringify(r.body.details));

            ok(await reject(run)); await recalc(run);
            const approved = j(ok(await approve(run))); assert.equal(approved.status, "APPROVED", "unchanged inputs can be approved");
            assert.ok(approved.payslips.some((p: any) => p.staff.id === late.staffId), "the newly paid person is in the run");
            const slip = approved.payslips.find((p: any) => p.staff.id === s.staffId);
            const [row] = await w.run(() => w.db().$queryRawUnsafe(`SELECT snapshot FROM "Payslip" WHERE id = $1`, slip.id));
            assert.equal(row.snapshot.bank.last4, "3210", "the frozen payslip uses the bank details the run was calculated with, which were confirmed by this approval");
        });
    });

    /* REM-040 under concurrency. Each test FORCES the interleaving: a separate connection holds a table lock that stops one request at a known point, and the other
       request's state is read from pg_locks before it is released. No sleeps decide the outcome. */
    describe("REM-040 approval and a pay-profile change cannot interleave", () => {
        const table = (name: string) => `"${w.schemaName}"."${name}"`;
        const until = async (what: string, condition: () => Promise<boolean>) => {
            const deadline = Date.now() + 8_000;
            while (!(await condition())) { if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 20)); }
        };
        /** Holds a SHARE lock (reads pass, writes wait) on one tenant table for as long as `fn` needs it. */
        async function whileWritesBlocked(name: string, fn: (observer: Pool, blocked: () => Promise<boolean>, release: () => Promise<void>) => Promise<void>) {
            const observer = new Pool({ connectionString: testDatabaseUrl, max: 2 });
            const holder = await observer.connect();
            let held = false;
            const release = async () => { if (held) { held = false; await holder.query("ROLLBACK"); } };
            try {
                await holder.query("BEGIN"); held = true;
                await holder.query(`LOCK TABLE ${table(name)} IN SHARE MODE`);
                await fn(observer, async () => (await observer.query(`SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND NOT granted`, [table(name)])).rows.length > 0, release);
            } finally { await release(); holder.release(); await observer.end(); }
        }
        /** Is some transaction queued for this school's pay-inputs advisory lock? */
        const queuedForPayInputs = async (observer: Pool) => (await observer.query(
            `SELECT 1 FROM pg_locks l, (SELECT hashtextextended($1::text, 0) AS key) k WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND NOT l.granted
              AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`, [`payinputs:${w.schoolId}`])).rows.length > 0;
        const newProfile = (staffId: string, month: number, extra: object = {}) => w.request("POST", "/payroll/profiles", { token: admin.token, body: {
            staffId, effectiveFrom: `${Y}-${String(month).padStart(2, "0")}-10`, basicSalaryKobo: 90_000, accountNumber: "9876543210", bankCode: "044", bankName: "Other Bank", accountName: "Changed", components: [], ...extra } });
        const slipOf = async (runId: string, staffId: string) => (await w.run(() => w.db().$queryRawUnsafe(`SELECT "netKobo"::text AS net, snapshot FROM "Payslip" WHERE "runId" = $1 AND "staffId" = $2`, runId, staffId)))[0];
        const runStatus = async (id: string) => j(ok(await w.request("GET", `/payroll/runs/${id}`, { token: admin.token }))).status;

        it("a profile change fired after approval validated its inputs WAITS: the frozen payslip has the validated amounts and bank details, never a mix", async () => {
            const s = await w.addPaidStaff({ first: "Mixed", basicKobo: 70_000n });
            const month = 6, run = await submittedRun(month);
            const calculated = (await slipOf(run, s.staffId)).net;
            let approval!: Promise<HttpResult>, change!: Promise<HttpResult>, changeSettled = false;
            // posting the accrual is after validation and before the payslips are frozen
            await whileWritesBlocked("JournalEntry", async (observer, blocked, release) => {
                approval = approve(run);
                await until("the approval to stop at the accrual", blocked);
                change = newProfile(s.staffId, month);
                void change.then(() => { changeSettled = true; });
                await until("the profile change to queue behind the approval", async () => { assert.equal(changeSettled, false, "the pay profile changed while an approval was in progress"); return queuedForPayInputs(observer); });
                await release();
            });
            ok(await approval); ok(await change, 201);
            const slip = await slipOf(run, s.staffId);
            assert.equal(slip.net, calculated);
            assert.equal(slip.snapshot.netKobo, calculated);
            assert.equal(slip.snapshot.bank.last4, "6789", "bank details of the profile the amounts came from, not of the one added during approval");
        });

        it("an approval fired while a profile change is uncommitted WAITS for it, then refuses with 409 PAYROLL_STALE_INPUTS and records nothing", async () => {
            const s = await w.addPaidStaff({ first: "InFlight", basicKobo: 70_000n });
            const month = 7, run = await submittedRun(month);
            let approval!: Promise<HttpResult>, change!: Promise<HttpResult>, approvalSettled = false;
            // the change has closed the old profile and written the new one, and stops at its component rows: nothing is committed
            await whileWritesBlocked("StaffPayComponent", async (observer, blocked, release) => {
                change = newProfile(s.staffId, month, { components: [{ componentId: comp.dues }] });
                await until("the profile change to stop before committing", blocked);
                approval = approve(run);
                void approval.then(() => { approvalSettled = true; });
                await until("the approval to queue behind the profile change", async () => { assert.equal(approvalSettled, false, "approval went ahead while the pay profile was changing"); return queuedForPayInputs(observer); });
                await release();
            });
            ok(await change, 201);
            const r = await approval;
            assert.equal(r.status, 409, r.raw.slice(0, 300)); assert.equal(code(r), "PAYROLL_STALE_INPUTS");
            assert.ok(r.body.details.changes.some((c: any) => c.staffId === s.staffId && c.reason === "PAY_PROFILE_REPLACED"), JSON.stringify(r.body.details));
            assert.equal(await runStatus(run), "PENDING_APPROVAL");
            assert.equal(await count(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND ("payslipNumber" IS NOT NULL OR snapshot IS NOT NULL)`, run), 0, "nothing was numbered or frozen");
            assert.equal(await count(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_ACCRUAL' AND "sourceId" = $1`, run), 0, "no accrual was posted");
        });

        /* Every other writer of an approval input, in both orders. Each case has its own person, and retires its run so the month is free again. */
        const Y2 = Y + 1, month = 1;                              // January of this year is never in the future
        async function newRun(): Promise<string> {
            await openPeriod(Y2, month);
            const id = j(ok(await createRun(month, creator, Y2), 201)).id;
            ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token }));
            ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token }));
            return id;
        }
        async function retire(id: string) {
            const status = await runStatus(id);
            if (status === "APPROVED") ok(await w.request("POST", `/payroll/runs/${id}/reverse`, { token: admin.token, body: { reason: "test clean up" } }));
            else if (status !== "CANCELLED") ok(await w.request("POST", `/payroll/runs/${id}/cancel`, { token: admin.token, body: { reason: "test clean up" } }));
        }
        const post = (path: string, body: object = {}) => w.request("POST", path, { token: admin.token, body });
        const lend = (staffId: string, startMonth: string, monthlyKobo = 6_000) => post("/payroll/loans", { staffId, principalKobo: 10_000, monthlyRepaymentKobo: monthlyKobo, startMonth, accountId: w.accounts.bank });
        /** A new person with one deduction of their own, so changing it touches nobody else. */
        let seq = 0;
        async function person() {
            const n = ++seq;
            const componentId = j(ok(await post("/payroll/components", { code: `RACE_${n}`, name: `Race ${n}`, type: "DEDUCTION", calcType: "FIXED", defaultValue: 1_000, liabilityAccountId: w.accounts.generalLiability }), 201)).id as string;
            const s = await w.addPaidStaff({ first: `Race${n}`, basicKobo: 70_000n });
            ok(await post("/payroll/profiles", { staffId: s.staffId, effectiveFrom: `${Y}-02-01`, basicSalaryKobo: 70_000, accountNumber: "0123456789", bankCode: "058", bankName: "Test Bank", accountName: "Staff", components: [{ componentId }] }), 201);
            return { staffId: s.staffId, componentId };
        }
        type Person = Awaited<ReturnType<typeof person>>;
        const writers: { name: string; table: string; reason: string; success: number; fire: (p: Person) => Promise<HttpResult> }[] = [
            { name: "a new loan", table: "StaffLoan", reason: "NEW_LOAN", success: 201, fire: p => lend(p.staffId, `${Y2}-01`) },
            { name: "a pay-component value change", table: "PayComponent", reason: "PAY_CHANGED", success: 200, fire: p => w.request("PUT", `/payroll/components/${p.componentId}`, { token: admin.token, body: { defaultValue: 3_000 } }) },
            { name: "a pay-component deactivation", table: "PayComponent", reason: "PAY_CHANGED", success: 200, fire: p => post(`/payroll/components/${p.componentId}/deactivate`) },
            { name: "a staff deactivation", table: "Staff", reason: "NO_LONGER_PAID", success: 200, fire: p => post(`/staff/${p.staffId}/deactivate`) },
        ];

        for (const writer of writers) {
            it(`${writer.name} uncommitted when approval starts: approval WAITS, then 409 PAYROLL_STALE_INPUTS and records nothing`, async () => {
                const p = await person(), run = await newRun();
                let approval: Promise<HttpResult> | undefined, change: Promise<HttpResult> | undefined, approvalSettled = false;
                try {
                    await whileWritesBlocked(writer.table, async (observer, blocked, release) => {
                        change = writer.fire(p);
                        await until(`${writer.name} to stop before committing`, blocked);
                        approval = approve(run);
                        void approval.then(() => { approvalSettled = true; });
                        await until("the approval to queue behind the change", async () => { assert.equal(approvalSettled, false, `approval went ahead during ${writer.name}`); return queuedForPayInputs(observer); });
                        await release();
                    });
                    ok(await change!, writer.success);
                    const r = await approval!;
                    assert.equal(r.status, 409, r.raw.slice(0, 300)); assert.equal(code(r), "PAYROLL_STALE_INPUTS");
                    assert.ok(r.body.details.changes.some((c: any) => c.staffId === p.staffId && c.reason === writer.reason), JSON.stringify(r.body.details));
                    assert.equal(await count(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND ("payslipNumber" IS NOT NULL OR snapshot IS NOT NULL)`, run), 0);
                    assert.equal(await count(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_ACCRUAL' AND "sourceId" = $1`, run), 0);
                } finally { await Promise.allSettled([approval, change]); await retire(run); }
            });

            it(`${writer.name} fired during an approval: it WAITS, and the approved payslip is the calculated one`, async () => {
                const p = await person(), run = await newRun();
                const calculated = (await slipOf(run, p.staffId)).net;
                let approval: Promise<HttpResult> | undefined, change: Promise<HttpResult> | undefined, changeSettled = false;
                try {
                    await whileWritesBlocked("JournalEntry", async (observer, blocked, release) => {
                        approval = approve(run);
                        await until("the approval to stop at the accrual", blocked);
                        change = writer.fire(p);
                        void change.then(() => { changeSettled = true; });
                        await until(`${writer.name} to queue behind the approval`, async () => { assert.equal(changeSettled, false, `${writer.name} committed while an approval was in progress`); return queuedForPayInputs(observer); });
                        await release();
                    });
                    ok(await approval!); ok(await change!, writer.success);
                    const slip = await slipOf(run, p.staffId);
                    assert.equal(slip.net, calculated); assert.equal(slip.snapshot.netKobo, calculated);
                } finally { await Promise.allSettled([approval, change]); await retire(run); }
            });
        }

        it("a profile change fired during a calculation waits for it, so approval sees it as a change made after the calculation", async () => {
            const p = await person();
            await openPeriod(Y2, month);
            const run = j(ok(await createRun(month, creator, Y2), 201)).id;
            let calculation: Promise<HttpResult> | undefined, change: Promise<HttpResult> | undefined, changeSettled = false;
            try {
                // writing the payslips is after every input has been read
                await whileWritesBlocked("Payslip", async (observer, blocked, release) => {
                    calculation = w.request("POST", `/payroll/runs/${run}/calculate`, { token: creator.token });
                    await until("the calculation to stop at its payslips", blocked);
                    // same pay, different bank account
                    change = post("/payroll/profiles", { staffId: p.staffId, effectiveFrom: `${Y}-03-01`, basicSalaryKobo: 70_000, accountNumber: "9876543210", bankCode: "044", bankName: "Other Bank", accountName: "Changed", components: [{ componentId: p.componentId }] });
                    void change.then(() => { changeSettled = true; });
                    await until("the profile change to queue behind the calculation", async () => { assert.equal(changeSettled, false, "the pay profile changed while a calculation was in progress"); return queuedForPayInputs(observer); });
                    await release();
                });
                ok(await calculation!); ok(await change!, 201);
                ok(await w.request("POST", `/payroll/runs/${run}/submit`, { token: creator.token }));
                const r = await approve(run);
                assert.equal(r.status, 409, r.raw.slice(0, 300)); assert.equal(code(r), "PAYROLL_STALE_INPUTS");
                assert.ok(r.body.details.changes.some((c: any) => c.staffId === p.staffId && c.reason === "PAY_PROFILE_REPLACED"), JSON.stringify(r.body.details));
            } finally { await Promise.allSettled([calculation, change]); await retire(run); }
        });

        it("a reversal that gives a loan its balance back makes a smaller calculated instalment stale", async () => {
            const p = await person();
            ok(await lend(p.staffId, `${Y}-07`), 201);                          // 10,000 lent, 6,000 a month
            for (const r of await w.run(() => w.db().$queryRawUnsafe(`SELECT id FROM "PayrollRun" WHERE "periodYear" = $1 AND "periodMonth" = 7 AND status <> 'CANCELLED'`, Y))) await retire((r as any).id);
            const first = await newRun();
            ok(await approve(first));                                           // takes 6,000: 4,000 left
            await openPeriod(Y, 7);
            const second = j(ok(await createRun(7), 201)).id;
            ok(await w.request("POST", `/payroll/runs/${second}/calculate`, { token: creator.token }));   // takes the last 4,000
            ok(await w.request("POST", `/payroll/runs/${second}/submit`, { token: creator.token }));
            await retire(first);                                                // reversed: 10,000 owed again, so this month should take 6,000
            const r = await approve(second);
            assert.equal(r.status, 409, r.raw.slice(0, 300)); assert.equal(code(r), "PAYROLL_STALE_INPUTS");
            assert.ok(r.body.details.changes.some((c: any) => c.staffId === p.staffId && c.reason === "LOAN_CHANGED"), JSON.stringify(r.body.details));
            await retire(second);
        });
    });

    /* ───────────────────────── REM-041 / REM-042: remittances ───────────────────────── */
    describe("REM-041 remittance under concurrency, through HTTP", () => {
        it("two simultaneous POST /remittances for the whole owed amount: one is paid (201), the other refused (400 REMITTANCE_ACCOUNT_INVALID); owed ends at exactly 0", async () => {
            await approvedRun(9);
            const owedOf = async () => BigInt((await dueList()).find(d => d.account.id === w.accounts.pensionPayable)?.owedKobo ?? "0");
            const owed = await owedOf(); assert.ok(owed > 0n, "pension payable has a balance");
            const body = () => ({ liabilityAccountId: w.accounts.pensionPayable, periodYear: Y, periodMonth: 9, amountKobo: owed.toString(), fromAccountId: w.accounts.cash, requestId: `req-${randomUUID()}` });
            const res = await Promise.all([w.request("POST", "/payroll/remittances", { token: admin.token, body: body() }), w.request("POST", "/payroll/remittances", { token: admin.token, body: body() })]);
            assert.deepEqual(res.map(r => r.status).sort(), [201, 400], res.map(r => r.raw.slice(0, 160)).join(" | "));
            assert.equal(code(res.find(r => r.status === 400)!), "REMITTANCE_ACCOUNT_INVALID");
            assert.equal(await owedOf(), 0n, "paid once, never negative");
        });
    });

    describe("REM-042 remittances due vs the liability accounts payroll components accept", () => {
        it("component setup accepted a TAX_LIABILITY account and a general LIABILITY account (done in before()); every account a component accrues to must be due when it has a balance", async () => {
            await approvedRun(10);
            const due = await dueList(); const ids = new Set(due.map(d => d.account.id));
            for (const [name, id] of [["Staff tax payable (TAX_LIABILITY)", w.accounts.taxPayable], ["Union dues payable (general LIABILITY)", w.accounts.generalLiability], ["Pension payable (PAYROLL_LIABILITY)", w.accounts.pensionPayable]] as const)
                assert.ok(ids.has(id), `${name} accrues payroll deductions but is missing from the remittances-due list`);
        });
        it("net pay still owed to staff (Salaries payable) is NOT a remittance and must not be offered as one", async () => {
            const due = await dueList();
            assert.ok(!due.some(d => d.account.id === w.accounts.salariesPayable), "Salaries payable cannot be remitted (the remittance route refuses it), so it must not be listed as due");
            const refused = await w.request("POST", "/payroll/remittances", { token: admin.token, body: { liabilityAccountId: w.accounts.salariesPayable, periodYear: Y, periodMonth: 10, amountKobo: 1, fromAccountId: w.accounts.cash, requestId: `req-${randomUUID()}` } });
            assert.equal(refused.status, 400); assert.equal(code(refused), "REMITTANCE_ACCOUNT_INVALID");
        });
    });

    /* ───────────────────────── run lifecycle under concurrency ───────────────────────── */
    describe("run lifecycle: approval, reversal and payment under concurrency", () => {
        it("two simultaneous approvals of one run: exactly one wins, the accrual is posted once and loan repayments are taken once", async () => {
            const month = 11; await openPeriod(Y, month);
            const loan = j(ok(await w.request("POST", "/payroll/loans", { token: admin.token, body: { staffId: S1.staffId, principalKobo: 50_000, monthlyRepaymentKobo: 3_000, startMonth: `${Y}-${String(month).padStart(2, "0")}`, accountId: w.accounts.cash, requestId: `loan-${randomUUID()}` } }), 201));
            const run = j(ok(await createRun(month), 201)).id;
            ok(await w.request("POST", `/payroll/runs/${run}/calculate`, { token: creator.token })); ok(await w.request("POST", `/payroll/runs/${run}/submit`, { token: creator.token }));
            await w.setSetting("finance.second_approval_threshold_kobo", 0);
            const res = await Promise.all([approve(run, approver), approve(run, approver2)]);
            assert.equal(res.filter(r => r.status === 200).length, 1, res.map(r => `${r.status} ${code(r) ?? ""}`).join(", "));
            const loser = res.find(r => r.status !== 200)!; console.log("   approval race loser:", loser.status, loser.raw.slice(0, 200)); assert.equal(loser.status, 409); assert.ok(["STALE_VERSION", "PAYROLL_RUN_STATE", "PAYROLL_STALE_LOAN"].includes(code(loser)), code(loser));
            assert.equal(await count(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_ACCRUAL' AND "sourceId" = $1`, run), 1, "one accrual journal");
            const l = await w.run(() => w.db().staffLoan.findUnique({ where: { id: loan.id } }));
            assert.equal(l.balanceKobo, 47_000n, "the repayment of 3000 was taken exactly once");
            assert.equal(await count(`SELECT count(*)::int AS n FROM "StaffLoanRepayment" WHERE "loanId" = $1`, loan.id), 1);
        });

        it("reversing an approved, unpaid run cancels it, voids payslips, reverses the accrual in the books and frees the month for a new run", async () => {
            const taxBefore = await balanceOf(w.accounts.taxPayable);
            const run = await approvedRun(12);
            assert.ok(await balanceOf(w.accounts.taxPayable) > taxBefore, "the approval accrued tax payable");
            const r = j(ok(await w.request("POST", `/payroll/runs/${run}/reverse`, { token: approver.token, body: { reason: "wrong figures" } })));
            assert.equal(r.status, "CANCELLED");
            assert.equal(await count(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND status <> 'VOID'`, run), 0, "every payslip is void");
            assert.equal(await balanceOf(w.accounts.taxPayable), taxBefore, "the accrual was reversed: tax payable is back where it was");
            const again = j(ok(await createRun(12), 201)).id;
            ok(await w.request("POST", `/payroll/runs/${again}/cancel`, { token: creator.token, body: { reason: "test tidy-up" } }));
        });

        it("two simultaneous manual payments of one approved run: one succeeds, the other is refused with 409, and exactly one payment journal exists", async () => {
            const run = await approvedRun(12);
            const body = { accountId: w.accounts.cash, paidOn: w.period.today, reference: "BANK-1" };
            const res = await Promise.all([w.request("POST", `/payroll/runs/${run}/pay`, { token: payer.token, body }), w.request("POST", `/payroll/runs/${run}/pay`, { token: payer.token, body })]);
            assert.deepEqual(res.map(r => r.status).sort(), [200, 409], res.map(r => `${r.status} ${code(r) ?? ""}`).join(", "));
            const lose = res.find(r => r.status === 409)!; console.log("   payment race loser:", lose.status, code(lose));
            assert.ok(["STALE_VERSION", "PAYROLL_NOT_APPROVED", "PAYROLL_RUN_STATE"].includes(code(lose)) && code(lose) !== "DUPLICATE_POSTING", `the loser gets a precise business answer, not a raw database conflict (got ${code(lose)})`);
            assert.equal(await count(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_PAYMENT' AND "sourceId" = $1`, run), 1);
            assert.equal(j(ok(await w.request("GET", `/payroll/runs/${run}`, { token: admin.token }))).status, "PAID");
            const slips = await count(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1`, run);
            assert.ok(slips >= 2); assert.equal(await count(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND status = 'PAID'`, run), slips, "every payslip of the run is paid");
        });
    });

    /* ───────────────────────── REM-043: HTTP contract ───────────────────────── */
    describe("REM-043 HTTP: personas, tenant isolation, feature switch, validation and contracts", () => {
        const ROUTES: Array<[string, string]> = [["GET", "/payroll/runs"], ["POST", "/payroll/runs"], ["GET", "/payroll/profiles"], ["POST", "/payroll/profiles"], ["GET", "/payroll/components"], ["POST", "/payroll/components"],
            ["GET", "/payroll/payslips"], ["GET", "/payroll/loans"], ["POST", "/payroll/loans"], ["GET", "/payroll/remittances"], ["GET", "/payroll/remittances/due"], ["POST", "/payroll/remittances"], ["GET", "/my/payslips"]];

        it("no token: every payroll route answers 401 TOKEN_MISSING", async () => {
            for (const [m, p] of ROUTES) { const r = await w.request(m, p, m === "POST" ? { body: {} } : {}); assert.equal(r.status, 401, `${m} ${p}`); assert.equal(code(r), "TOKEN_MISSING"); }
        });
        it("a member with no payroll permission gets 403 PERMISSION_DENIED naming the permission", async () => {
            for (const [m, p] of ROUTES.filter(r => r[1] !== "/my/payslips")) { const r = await w.request(m, p, { token: nobody.token, ...(m === "POST" ? { body: {} } : {}) }); assert.equal(r.status, 403, `${m} ${p}`); assert.equal(code(r), "PERMISSION_DENIED"); assert.match(r.body.details.permission, /^payroll\./); }
        });
        it("the permission each action needs is the one enforced: view != create != approve != pay; profiles, loans and remittances are separate", async () => {
            assert.equal((await w.request("GET", "/payroll/runs", { token: viewer.token })).status, 200);
            assert.equal((await w.request("POST", "/payroll/runs", { token: viewer.token, body: {} })).status, 403);
            const anyRun = await submittedRun(2);
            for (const t of [creator, payer, viewer]) { const r = await approve(anyRun, t); assert.equal(r.status, 403, `${t.label} may not approve`); assert.equal(r.body.details.permission, "payroll.runs.approve"); }
            assert.equal((await w.request("POST", `/payroll/runs/${anyRun}/pay`, { token: approver.token, body: { accountId: w.accounts.cash } })).status, 403);
            assert.equal((await w.request("GET", "/payroll/loans", { token: approver.token })).status, 403);
            assert.equal((await w.request("GET", "/payroll/remittances/due", { token: creator.token })).status, 403);
        });
        it("tenant isolation: a token for school A is refused on school B's host (403 TENANT_MISMATCH) and an unknown school is 404", async () => {
            const other = await w.addSchool();
            try {
                const crossed = await w.request("GET", "/payroll/runs", { token: admin.token, host: `${other.subdomain}.localhost` });
                assert.equal(crossed.status, 403); assert.equal(code(crossed), "TENANT_MISMATCH");
                const own = await w.request("GET", "/payroll/runs", { token: other.admin.token, host: `${other.subdomain}.localhost` });
                assert.equal(own.status, 200); assert.deepEqual(j(own), [], "school B sees none of school A's runs");
                assert.equal((await w.request("GET", "/payroll/runs", { token: admin.token, host: "no-such-school.localhost" })).status, 404);
                assert.equal((await w.request("GET", "/payroll/runs", { token: admin.token, host: "localhost" })).status, 400, "the platform host has no school context");
            } finally { await other.cleanup(); }
        });
        it("feature switch: with modules.payroll off for the plan, every payroll route answers 403 FEATURE_NOT_AVAILABLE; back on, it works", async () => {
            await w.setPayrollFeature(false);
            try { for (const [m, p] of ROUTES.slice(0, 6)) { const r = await w.request(m, p, { token: admin.token, ...(m === "POST" ? { body: {} } : {}) }); assert.equal(r.status, 403, `${m} ${p}`); assert.equal(code(r), "FEATURE_NOT_AVAILABLE"); } }
            finally { await w.setPayrollFeature(true); }
            assert.equal((await w.request("GET", "/payroll/runs", { token: admin.token })).status, 200);
        });
        it("validation: bad bodies are 400 with the standard error shape; unknown fields are refused", async () => {
            for (const body of [{}, { periodYear: 2026, periodMonth: 13, payDate: "2026-01-01" }, { periodYear: 2026, periodMonth: 1, payDate: "01/01/2026" }, { periodYear: 2026, periodMonth: 1, payDate: "2026-01-01", extra: true }]) {
                const r = await w.request("POST", "/payroll/runs", { token: admin.token, body }); assert.equal(r.status, 400, JSON.stringify(body)); assert.equal(r.body.success, false); assert.ok(r.body.code); assert.ok(r.body.message);
            }
            assert.equal((await w.request("POST", "/payroll/runs", { token: admin.token, rawBody: "{not json" })).status, 400);
            assert.equal((await w.request("POST", "/payroll/remittances", { token: admin.token, body: { liabilityAccountId: w.accounts.taxPayable, periodYear: 2026, periodMonth: 1, amountKobo: -5, fromAccountId: w.accounts.cash } })).status, 400);
            assert.equal((await w.request("GET", "/payroll/runs/" + randomUUID(), { token: admin.token })).status, 404);
            const future = await w.request("POST", "/payroll/runs", { token: admin.token, body: { periodYear: new Date().getUTCFullYear() + 1, periodMonth: 1, payDate: w.period.today } }); assert.equal(future.status, 400, future.raw.slice(0, 200)); assert.equal(code(future), "PAYROLL_PERIOD_IN_FUTURE");
        });
        it("money contract: whole kobo, a JSON number while it is a safe integer (koboOut); never a float, never negative zero, never formatted", async () => {
            const run = j(ok(await w.request("GET", "/payroll/runs?limit=1", { token: admin.token })))[0];
            for (const f of ["grossKobo", "deductionsKobo", "employerCostKobo", "netKobo"]) { assert.ok(typeof run[f] === "number" ? Number.isSafeInteger(run[f]) : /^\d+$/.test(run[f]), `${f}: ${run[f]}`); }
        });
        it("payslips: ALL scope sees every payslip; OWN scope sees only the signed-in staff member's, and cannot open someone else's by id", async () => {
            const own = await w.addPersona({ label: "ada", staffId: S1.staffId, permissions: [{ key: "payroll.payslips.view", scope: "OWN" }] });
            const all = await w.addPersona({ label: "hr", permissions: [{ key: "payroll.payslips.view", scope: "ALL" }] });
            const everyone = j(ok(await w.request("GET", "/payroll/payslips?limit=100", { token: all.token })));
            assert.ok(everyone.some((p: any) => p.staff.id === S1.staffId) && everyone.some((p: any) => p.staff.id === S2.staffId), "ALL sees both staff");
            const mine = j(ok(await w.request("GET", "/payroll/payslips?limit=100", { token: own.token })));
            assert.ok(mine.length > 0 && mine.every((p: any) => p.staff.id === S1.staffId), "OWN sees only their own payslips");
            const others = everyone.find((p: any) => p.staff.id === S2.staffId);
            const peek = await w.request("GET", `/payroll/payslips/${others.id}`, { token: own.token });
            assert.ok([403, 404].includes(peek.status), `OWN must not read another person's payslip (got ${peek.status})`);
            const viaMy = j(ok(await w.request("GET", "/my/payslips?limit=100", { token: all.token })));
            assert.ok(viaMy.every((p: any) => p.staff.id === all.staffId), "/my/payslips is always just the caller's, even with ALL scope");
        });
    });

    /* ───────────────────────── REM-037 migration safety (last: it briefly removes the index in this test school's schema and restores it) ───────────────────────── */
    describe("REM-037 migration safety", () => {
        it("the migration refuses to run over existing duplicate live runs (naming the months), changes nothing, and succeeds once a person cancels the extra run", async () => {
            const sql = readFileSync(join(process.cwd(), "prisma/tenant-migrations/20261115090000_payroll_run_one_live_per_month/migration.sql"), "utf8");
            const pool = new Pool({ connectionString: testDatabaseUrl, max: 1 }); const c = await pool.connect();
            const ids = [randomUUID(), randomUUID()];
            const idx = async () => (await c.query(`SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'PayrollRun_one_live_per_month'`)).rowCount;
            try {
                await c.query(`SET search_path TO "${w.schemaName}"`);
                await c.query(`DROP INDEX "PayrollRun_one_live_per_month"`);                     // the situation of a school whose data pre-dates the migration
                const insert = (id: string, status: string) => c.query(`INSERT INTO "PayrollRun" (id, "runNumber", "periodYear", "periodMonth", "payDate", status, "createdById", "updatedAt") VALUES ($1,$2,2001,3,'2001-03-28',$3::"PayrollRunStatus",'u', now())`, [id, `R-${id.slice(0, 8)}`, status]);
                await insert(ids[0], "APPROVED"); await insert(ids[1], "DRAFT");
                await assert.rejects(c.query(sql), /Cannot enforce one live payroll run per month: duplicates exist for 2001-03 \(2 runs\)/);
                assert.equal(await idx(), 0, "the refused migration created no index");
                assert.equal((await c.query(`SELECT count(*)::int AS n FROM "PayrollRun" WHERE "periodYear" = 2001`)).rows[0].n, 2, "and changed no data");
                await c.query(`UPDATE "PayrollRun" SET status = 'CANCELLED' WHERE id = $1`, [ids[1]]);   // the person's decision, not the migration's
                await c.query(sql);
                assert.equal(await idx(), 1, "re-run after the cancel: the index is built");
                await assert.rejects(insert(randomUUID(), "CALCULATED"), /PayrollRun_one_live_per_month/);
            } finally {
                await c.query(`DELETE FROM "PayrollRun" WHERE "periodYear" = 2001`).catch(() => undefined);
                if (!(await idx())) await c.query(`CREATE UNIQUE INDEX "PayrollRun_one_live_per_month" ON "PayrollRun"("periodYear", "periodMonth") WHERE "status" <> 'CANCELLED'`);
                c.release(); await pool.end();
            }
        });
    });
});

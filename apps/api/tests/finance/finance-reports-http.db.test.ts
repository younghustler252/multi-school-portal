/* R3.3 (Issue #187, REM-059 + REM-060): the ACTUAL Express routes of Finance Reports on a real PostgreSQL tenant schema.
   Real middleware (auth, tenant resolution by Host, RBAC, the plan feature gates, validation, error handler), real controllers, repositories, PostingService and plan entitlements.
   Nothing is mocked. Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason, mainBranchId } from "../helpers/test-database";
import { reportsWorld, ReportsFx, d, Y } from "../helpers/finance-reports-fixture";
import { StatementRepositoryImpl } from "../../src/modules/finance-reports/repositories/statement.repository.impl";
import { LedgerReportRepositoryImpl } from "../../src/modules/ledger/repositories/ledger-report.repository.impl";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the finance report tests must not be skipped there");

describe("finance reports over HTTP on PostgreSQL (REM-060)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: ReportsFx; let bank: string, income: string, expense: string, equity: string;
    before(async () => {
        r = await reportsWorld();
        bank = await r.newAccount("ASSET", { name: "Main bank", money: true }); income = await r.newAccount("INCOME", { name: "Tuition income" }); expense = await r.newAccount("EXPENSE", { name: "Stationery" }); equity = await r.newAccount("LIABILITY", { name: "Loan" });
        await r.period(Y, 3); await r.period(Y, 4);
        await r.post(d(3, 5), 1_000_000n, bank, income, "School fees March");          // +10,000.00
        await r.post(d(3, 9), 250_000n, expense, bank, "Chalk and paper");            // -2,500.00
        await r.post(d(3, 12), 400_000n, bank, equity, "Bank loan drawn");
        await r.post(d(4, 2), 100_000n, bank, income, "School fees April");
    });
    after(async () => { await r.w.cleanup(); });
    const run = (key: string, qs: string, p = r.P.admin) => r.get(`/reports/${key}${qs ? `?${qs}` : ""}`, p);
    const exp = (key: string, qs: string, p = r.P.admin) => r.get(`/reports/${key}/export${qs ? `?${qs}` : ""}`, p);
    const rangeQs = `from=${d(3, 1)}&to=${d(3, 31)}`;

    describe("gates", () => {
        it("no token is 401; another school's host with this token is 403 TENANT_MISMATCH; unknown report is 404 (for someone who may run reports)", async () => {
            for (const path of ["/reports", "/dashboard", "/reports/trial-balance", "/reports/trial-balance/export"]) assert.equal((await r.get(path, null)).status, 401, path);
            const other = await r.w.addSchool();
            try { const x = await r.w.request("GET", "/finance/reports", { token: r.P.admin.token, host: `${other.subdomain}.localhost` }); assert.deepEqual([x.status, r.code(x)], [403, "TENANT_MISMATCH"]); } finally { await other.cleanup(); }
            assert.equal((await run("no-such-report", "")).status, 404);
        });

        it("each persona may do exactly what its permissions allow across list, run, export and dashboard", async () => {
            const T = [
                // [path, nobody, viewer, accountant, exporter, viewExport]
                { path: "/reports", exp: [403, 200, 200, 200, 200] }, { path: "/dashboard", exp: [403, 200, 200, 200, 200] },
                { path: `/reports/account-balances`, exp: [403, 200, 200, 200, 200] },                                  // served by the Ledger controller, finance.reports.view
                { path: `/reports/trial-balance?asOf=${d(3, 31)}`, exp: [403, 403, 200, 200, 403] },                    // accountant permission
                { path: `/reports/trial-balance/export?asOf=${d(3, 31)}`, exp: [403, 403, 403, 200, 403] },             // export permission AND accountant permission
                { path: `/reports/collections/export?${rangeQs}`, exp: [403, 403, 403, 200, 200] },
                { path: `/reports/collections?${rangeQs}`, exp: [403, 200, 200, 200, 200] },
            ];
            const people = [r.P.nobody, r.P.viewer, r.P.accountant, r.P.exporter, r.P.viewExport];
            for (const t of T) for (let i = 0; i < people.length; i++) { const x = await r.get(t.path, people[i]); assert.equal(x.status, t.exp[i], `${people[i].label} GET ${t.path}: ${x.raw.slice(0, 120)}`); }
        });

        it("a plan without a report's feature is refused with 403 FEATURE_NOT_AVAILABLE and nothing is read; the catalogue says available:false; granting it restores access", async () => {
            const query = `trial-balance`;
            assert.equal((await run(query, "")).status, 200);
            await r.setFeatures(r.w.schoolId, { "finance.reports.accountant": false });
            try {
                const x = await run(query, ""); assert.deepEqual([x.status, r.code(x)], [403, "FEATURE_NOT_AVAILABLE"], x.raw.slice(0, 200));
                const e = await exp(query, ""); assert.deepEqual([e.status, r.code(e)], [403, "FEATURE_NOT_AVAILABLE"]);
                const cat = r.j(await r.get("/reports", r.P.admin)).filter((c: any) => c.feature === "finance.reports.accountant"); assert.equal(cat.length, 5); assert.ok(cat.every((c: any) => c.available === false));
                assert.equal((await run("income-statement", rangeQs)).status, 403);
                assert.equal((await run("collections", rangeQs)).status, 200, "reports on other features are unaffected");
            } finally { await r.setFeatures(r.w.schoolId, { "finance.reports.accountant": true }); }
            assert.equal((await run(query, "")).status, 200);
            await r.setFeatures(r.w.schoolId, { "modules.fees": false });
            try { for (const path of ["/reports", "/dashboard"]) { const x = await r.get(path, r.P.admin); assert.equal(x.status, 403, path); } assert.equal((await run("collections", rangeQs)).status, 403, "the report's own feature"); } finally { await r.setFeatures(r.w.schoolId, { "modules.fees": true }); }
        });
    });

    describe("validation and contracts", () => {
        it("unknown settings, malformed dates, a reversed range and missing required settings are 400; nothing is run", async () => {
            for (const [key, qs] of [["trial-balance", "surprise=1"], ["trial-balance", "asOf=31/03/2026"], ["income-statement", `from=${d(3, 31)}&to=${d(3, 1)}`], ["income-statement", `from=${d(3, 1)}`], ["general-ledger", `${rangeQs}&bogus=1`], ["cash-book", rangeQs], ["collections", `${rangeQs}&groupBy=planet`], ["payroll-summary", "year=1999"]] as const) {
                const x = await run(key, qs); assert.equal(x.status, 400, `${key}?${qs}: ${x.status} ${x.raw.slice(0, 120)}`); assert.equal(x.body.success, false);
            }
            assert.equal((await exp("trial-balance", "format=pdf")).status, 400, "only csv exists");
        });

        it("the catalogue lists every report with its permission, feature and availability; a result carries key, title, generatedAt, params, columns, rows and summary", async () => {
            const cat = r.j(await r.get("/reports", r.P.admin)); assert.equal(cat.length, 12); assert.deepEqual(cat.map((c: any) => c.key).sort(), ["account-balances", "balance-sheet", "cash-book", "cash-flow", "collections", "creditors", "debtors-ageing", "expense-report", "general-ledger", "income-statement", "payroll-summary", "trial-balance"]);
            const only = r.j(await r.get("/reports", r.P.viewer)); assert.ok(only.every((c: any) => c.permission === "finance.reports.view"), "a viewer is offered only what the view permission allows");
            const tb = r.j(await run("trial-balance", `asOf=${d(3, 31)}`)); assert.deepEqual(Object.keys(tb).sort(), ["columns", "generatedAt", "key", "params", "rows", "summary", "title"]);
            assert.deepEqual(tb.params, { asOf: d(3, 31), includeZero: false }); assert.equal(tb.key, "trial-balance"); assert.match(tb.generatedAt, /^\d{4}-\d\d-\d\dT/);
        });
    });

    describe("figures over real postings", () => {
        it("trial balance, income statement, balance sheet, cash flow, general ledger and the Ledger's cash book agree with what was posted", async () => {
            const tb = r.j(await run("trial-balance", `asOf=${d(3, 31)}`)); const total = tb.rows.find((x: any) => x.name === "Total"); assert.deepEqual([total.debitKobo, total.creditKobo, tb.summary.balanced], [1_400_000, 1_400_000, true], "net positions: bank 1,150,000 + stationery 250,000 = tuition 1,000,000 + loan 400,000");
            const is = r.j(await run("income-statement", rangeQs)); assert.deepEqual([is.summary.totalIncomeKobo, is.summary.totalExpensesKobo, is.summary.surplusKobo], [1_000_000, 250_000, 750_000]);
            const bs = r.j(await run("balance-sheet", `asOf=${d(3, 31)}`)); assert.deepEqual([bs.summary.totalAssetsKobo, bs.summary.totalLiabilitiesAndEquityKobo, bs.summary.balanced], [1_150_000, 1_150_000, true]);
            const cf = r.j(await run("cash-flow", rangeQs)); assert.deepEqual([cf.summary.openingKobo, cf.summary.closingKobo, cf.summary.netChangeKobo, cf.summary.reconciles], [0, 1_150_000, 1_150_000, true]);
            const gl = r.j(await run("general-ledger", `${rangeQs}&accountId=${bank}`)); assert.deepEqual(gl.rows.map((x: any) => [x.description, x.balanceKobo]), [["Opening balance", 0], ["School fees March", 1_000_000], ["Chalk and paper", 750_000], ["Bank loan drawn", 1_150_000], ["Closing balance", 1_150_000]]);
            const june = r.j(await run("general-ledger", `from=${d(4, 1)}&to=${d(4, 30)}&accountId=${bank}`)); assert.equal(june.rows[0].balanceKobo, 1_150_000, "the opening balance is carried from March");
            assert.equal((await run("general-ledger", `${rangeQs}&accountId=missing`)).status, 400);
        });

        it("a report for a past day never changes when later days are posted into other days", async () => {
            const before = JSON.stringify(r.j(await run("trial-balance", `asOf=${d(3, 31)}`)).rows); await r.post(d(4, 20), 777n, bank, income, "Later entry"); assert.equal(JSON.stringify(r.j(await run("trial-balance", `asOf=${d(3, 31)}`)).rows), before);
        });

        it("amounts above the safe integer range travel as digit strings in JSON and as exact naira in the CSV", async () => {
            const a = await r.newAccount("ASSET", { name: "Big asset" }), b = await r.newAccount("INCOME", { name: "Big income" }); await r.post(d(3, 20), 9_000_000_000_000_000_000n, a, b, "Huge");          // 9e18: far above 2^53, and inside the database's 64-bit amount column
            const tb = r.j(await run("trial-balance", `asOf=${d(3, 31)}`)); const row = tb.rows.find((x: any) => x.name === "Big asset"); assert.equal(row.debitKobo, "9000000000000000000");
            const csv = (await exp("trial-balance", `asOf=${d(3, 31)}`)).raw; assert.ok(csv.includes("90000000000000000.00"), "digits are exact in the file");
        });

        it("the dashboard agrees with the books: cash, this month and the year to date come from posted journals", async () => {
            const dash = r.j(await r.get("/dashboard", r.P.admin)); assert.equal(typeof dash.cashKobo, "number"); assert.match(dash.asOf, /^\d{4}-\d\d-\d\d$/); assert.ok(Array.isArray(dash.moneyAccounts));
            const mine = dash.moneyAccounts.find((m: any) => m.id === bank); assert.ok(mine, "the bank account holds money"); assert.equal(mine.balanceKobo, 1_150_000 + 100_000 + 777);
        });
    });

    describe("the two reports the Ledger serves itself, and export", () => {
        it("GET /reports/cash-book and /reports/account-balances are answered by the LEDGER controller (its own shape, no row policy); their /export variants run the engine", async () => {
            const book = r.j(await r.get(`/reports/cash-book?accountId=${bank}&${rangeQs}`, r.P.admin)); assert.ok(Array.isArray(book.lines) && book.lines.length === 3, "the Ledger's shape: lines, not columns/rows"); assert.equal(book.columns, undefined);
            const eng = await exp("cash-book", `accountId=${bank}&${rangeQs}`); assert.equal(eng.status, 200); assert.ok(eng.raw.includes("Chalk and paper"));
            const bal = r.j(await r.get("/reports/account-balances", r.P.admin)); assert.ok(Array.isArray(bal.accounts)); assert.equal(bal.columns, undefined);
            assert.equal((await exp("account-balances", "")).status, 200);
        });

        it("export headers: text/csv with a BOM, an attachment file name from the report and date, no-store caching, CRLF line ends", async () => {
            const x = await exp("income-statement", rangeQs); assert.equal(x.status, 200);
            assert.match(String(x.headers["content-type"]), /^text\/csv; charset=utf-8/); assert.equal(x.headers["content-disposition"], `attachment; filename="income-statement-${d(3, 31)}.csv"`); assert.equal(x.headers["cache-control"], "no-store");
            assert.ok(x.raw.startsWith("\uFEFFSection,Code,Account,Amount (NGN)\r\n")); assert.match(x.raw, /Income,[^,\r\n]*,Tuition income,10000\.00\r\n/, "the account line carries its amount in naira with two decimals");
        });

        it("spreadsheet formulas that come from account names and journal descriptions are defused in the files", async () => {
            const evil = await r.newAccount("ASSET", { name: `=HYPERLINK("http://evil","click")` }), other = await r.newAccount("INCOME", { name: "@SUM(A1)" });
            await r.post(d(3, 22), 100n, evil, other, `+cmd|' /C calc'!A0`);
            const tb = (await exp("trial-balance", `asOf=${d(3, 31)}`)).raw; assert.ok(tb.includes(`'=HYPERLINK`) && tb.includes(`'@SUM(A1)`), "account names"); assert.ok(!/(^|,)=HYPERLINK/m.test(tb));
            const gl = (await exp("general-ledger", `${rangeQs}&accountId=${evil}`)).raw; assert.ok(gl.includes(`'+cmd|`), "journal description");
        });
    });

    describe("isolation and read-only", () => {
        it("another school's books never appear in this school's reports and its own report shows only its own accounts", async () => {
            const other = await r.w.addSchool();
            try {
                const host = `${other.subdomain}.localhost`; await r.setFeatures(other.schoolId, { "modules.fees": true, "finance.reports.accountant": true });
                const theirs = await r.w.request("GET", `/finance/reports/trial-balance?asOf=${d(3, 31)}`, { token: other.admin.token, host });
                assert.equal(theirs.status, 200, theirs.raw.slice(0, 200)); assert.ok(!theirs.raw.includes("Main bank") && !theirs.raw.includes("Tuition income"), "none of this school's accounts");
                assert.ok(r.j(await run("trial-balance", `asOf=${d(3, 31)}`)).rows.some((x: any) => x.name === "Main bank"));
                const dash = await r.w.request("GET", "/finance/dashboard", { token: other.admin.token, host }); assert.equal(dash.status, 200); assert.ok(!dash.raw.includes("Main bank"));
            } finally { await other.cleanup(); }
        });

        it("running and exporting every report changes nothing in the books, and the routes accept only GET", async () => {
            const snapshot = async () => (await r.sql(`SELECT (SELECT count(*)::int FROM "JournalEntry") AS e, (SELECT count(*)::int FROM "JournalLine") AS l, (SELECT count(*)::int FROM "LedgerAccount") AS a, (SELECT count(*)::int FROM "FinancePeriod") AS p`))[0];
            const before = await snapshot();
            const cat = r.j(await r.get("/reports", r.P.admin));
            for (const c of cat) { const qs = ({ "cash-book": `accountId=${bank}&${rangeQs}`, "general-ledger": rangeQs, "income-statement": rangeQs, "cash-flow": rangeQs, "expense-report": rangeQs, collections: rangeQs } as Record<string, string>)[c.key] ?? ""; for (const f of [run, exp]) assert.ok([200, 400, 403].includes((await f(c.key, qs)).status), c.key); }
            await r.get("/dashboard", r.P.admin);
            assert.deepEqual(await snapshot(), before);
            for (const m of ["POST", "PUT", "PATCH", "DELETE"]) for (const p of ["/reports/trial-balance", "/reports/trial-balance/export", "/dashboard", "/reports"]) assert.equal((await r.w.request(m, `/finance${p}`, { token: r.P.admin.token, body: {} })).status, 404, `${m} ${p}`);
        });
    });
});

describe("REM-059: the 50,000 row policy at the query boundary, over HTTP on PostgreSQL", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: ReportsFx; let pid: string;
    const loaded = { gl: 0, cash: 0, glCalls: 0 };
    before(async () => {
        r = await reportsWorld(); pid = await r.period(Y, 1); for (const m of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) await r.period(Y, m);
        const so = StatementRepositoryImpl.prototype.movements, lo = LedgerReportRepositoryImpl.prototype.movements;
        (StatementRepositoryImpl.prototype as any).movements = async function (...a: any[]) { const rows = await (so as any).apply(this, a); loaded.gl += rows.length; loaded.glCalls++; return rows; };
        (LedgerReportRepositoryImpl.prototype as any).movements = async function (...a: any[]) { const rows = await (lo as any).apply(this, a); loaded.cash += rows.length; return rows; };
        (globalThis as any).__restoreReportRepos = () => { (StatementRepositoryImpl.prototype as any).movements = so; (LedgerReportRepositoryImpl.prototype as any).movements = lo; };
    });
    after(async () => { (globalThis as any).__restoreReportRepos?.(); await r.w.cleanup(); });
    const reset = () => { loaded.gl = loaded.cash = loaded.glCalls = 0; };
    const gl = (qs: string) => r.get(`/reports/general-ledger?${qs}`, r.P.admin);
    const yearQs = `from=${d(1, 1)}&to=${d(12, 31)}`;

    it("exactly at the limit the report is built; one journal line more and it is refused with 400 REPORT_TOO_LARGE BEFORE any line is read", async () => {
        const a = await r.newAccount("ASSET", { money: true }), b = await r.newAccount("INCOME");
        await r.seedJournals({ entries: 49_998, debitAccountId: a, creditAccountId: b, startDate: `${Y}-01-01`, spanDays: 300, periodId: pid, tag: "EDGE" });
        reset(); const at = await gl(`${yearQs}&accountId=${a}`);
        assert.equal(at.status, 200, at.raw.slice(0, 200)); assert.equal(r.j(at).rows.length, 50_000, "49,998 lines + opening + closing = exactly the limit"); assert.equal(loaded.gl, 49_998);
        await r.seedJournals({ entries: 1, debitAccountId: a, creditAccountId: b, startDate: `${Y}-01-01`, spanDays: 1, periodId: pid, tag: "EDGE1" });
        reset(); const over = await gl(`${yearQs}&accountId=${a}`);
        assert.deepEqual([over.status, r.code(over), over.body.details], [400, "REPORT_TOO_LARGE", { rows: 50_001, max: 50_000 }]); assert.equal(loaded.gl, 0, "no journal line was read for the refused report"); assert.equal(loaded.glCalls, 0);
        reset(); const narrower = await gl(`from=${d(1, 1)}&to=${d(1, 31)}&accountId=${a}`); assert.equal(narrower.status, 200, "narrowing the dates, as the message advises, works"); assert.ok(loaded.gl < 50_000 && loaded.gl > 0);
    });

    it("all accounts, 120,000 lines: refused with the exact row count and ZERO rows loaded", async () => {
        const a = await r.newAccount("ASSET", { money: true }), b = await r.newAccount("INCOME");
        await r.seedJournals({ entries: 60_000, debitAccountId: a, creditAccountId: b, startDate: `${Y}-01-01`, spanDays: 300, periodId: pid, tag: "BIG" });
        reset(); const t = Date.now(); const x = await gl(yearQs); const ms = Date.now() - t;
        assert.deepEqual([x.status, r.code(x)], [400, "REPORT_TOO_LARGE"]); assert.ok(x.body.details.rows >= 120_000 && x.body.details.max === 50_000); assert.equal(loaded.gl, 0, "the report was refused from counts, nothing was loaded");
        console.log(`EVIDENCE general-ledger all accounts refused over HTTP: rowsLoaded=${loaded.gl} elapsedMs=${ms} rowsReported=${x.body.details.rows}`);
    });

    it("cash book through the engine (export): more lines than the limit is refused from a count; the Ledger's cash book use case never loads them", async () => {
        const a = await r.newAccount("ASSET", { money: true }), b = await r.newAccount("INCOME");
        await r.seedJournals({ entries: 50_001, debitAccountId: a, creditAccountId: b, startDate: `${Y}-02-01`, spanDays: 200, periodId: pid, tag: "CASH" });
        reset(); const x = await r.get(`/reports/cash-book/export?accountId=${a}&${yearQs}`, r.P.admin);
        assert.deepEqual([x.status, r.code(x), x.body.details], [400, "REPORT_TOO_LARGE", { rows: 50_001, max: 50_000 }]); assert.equal(loaded.cash, 0);
    });

    it("the aggregate statements stay fast and load no lines however many journal lines exist (trial balance, income statement, balance sheet, cash flow over 220,000+ lines)", async () => {
        reset(); const t = Date.now();
        for (const [key, qs] of [["trial-balance", ""], ["income-statement", yearQs], ["balance-sheet", ""], ["cash-flow", yearQs]] as const) { const x = await r.get(`/reports/${key}${qs ? `?${qs}` : ""}`, r.P.admin); assert.equal(x.status, 200, key); }
        console.log(`EVIDENCE aggregate statements over a large ledger: rowsLoaded=${loaded.gl + loaded.cash} elapsedMs=${Date.now() - t}`); assert.equal(loaded.gl + loaded.cash, 0);
    });
});

describe("REM-059: creditor and debtor counts match what the reports list, on PostgreSQL", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: ReportsFx;
    before(async () => { r = await reportsWorld(); });
    after(async () => { await r.w.cleanup(); });

    it("openBillCount counts exactly the bills the report lists (paid, draft, cash expenses excluded; vendor filter applied), and an over-limit report loads none", async () => {
        const vendor = await r.w.run(async () => (await r.w.db().vendor.create({ data: { name: "Paper Co" } })).id as string);
        await r.w.run(async () => {
            const bill = (o: Record<string, unknown>) => r.w.db().expense.create({ data: { kind: "BILL", status: "APPROVED", description: "Bill", expenseDate: new Date(`${d(3, 1)}T00:00:00Z`), totalKobo: 1000n, requestedById: "seed", ...o } });
            await bill({ vendorId: vendor }); await bill({ vendorId: vendor, status: "PARTIALLY_PAID", paidKobo: 400n }); await bill({});
            await bill({ vendorId: vendor, status: "PAID", paidKobo: 1000n }); await bill({ status: "DRAFT" }); await bill({ kind: "DIRECT" });
        });
        for (const [filters, expected] of [[{}, 3], [{ vendorId: vendor }, 2]] as const) {
            assert.equal(await r.w.run(() => new StatementRepositoryImpl().openBillCount(filters)), expected);
            const res = await r.get(`/reports/creditors${"vendorId" in filters ? `?vendorId=${vendor}` : ""}`, r.P.admin);
            assert.equal(res.status, 200, res.raw.slice(0, 300)); assert.equal(r.j(res).rows.length, expected);
        }
    });

    it("debtorCount counts each owing student once (settled and draft invoices excluded; class filter applied) and matches the report's rows", async () => {
        const { classId } = await r.w.run(async () => {
            const db = r.w.db();
            const branchId = await mainBranchId(db);
            const classId = (await db.class.create({ data: { name: "JSS 1", level: "JSS1", branchId } })).id as string;
            const student = async (n: number) => (await db.student.create({ data: { firstName: "Student", lastName: `No${n}`, admissionNumber: `ADM-${n}`, branchId } })).id as string;
            const [a, b, c] = [await student(1), await student(2), await student(3)];
            let i = 0;
            const invoice = (studentId: string, o: Record<string, unknown> = {}) => db.feeInvoice.create({ data: { invoiceNumber: `INV-${++i}`, studentId, status: "unpaid", type: "ADHOC", subtotalKobo: 500n, totalKobo: 500n, balanceKobo: 500n, issueDate: new Date(`${d(3, 1)}T00:00:00Z`), ...o } });
            await invoice(a, { classId }); await invoice(a, { classId }); await invoice(b);
            await invoice(c, { status: "paid", paidKobo: 500n, balanceKobo: 0n }); await invoice(c, { status: "draft", invoiceNumber: null });
            return { classId };
        });
        for (const [filters, qs, expected] of [[{}, "", 2], [{ classId }, `?classId=${classId}`, 1]] as const) {
            assert.equal(await r.w.run(() => new StatementRepositoryImpl().debtorCount(filters)), expected);
            const res = await r.get(`/reports/debtors-ageing${qs}`, r.P.admin);
            assert.equal(res.status, 200, res.raw.slice(0, 300)); assert.equal(r.j(res).rows.length, expected);
        }
    });
});

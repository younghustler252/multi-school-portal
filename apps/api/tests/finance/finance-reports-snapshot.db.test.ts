/* R3.3 (REM-059): the reports that count before they read do both in ONE database snapshot. Rows committed by another connection between the
   count and the read must not reach the read, so it can never load more than the count that was checked. Real PostgreSQL, real repositories
   and use cases; only the count is wrapped, to commit the extra rows at exactly that moment. Runs only with TEST_DATABASE_URL. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason, mainBranchId } from "../helpers/test-database";
import { reportsWorld, ReportsFx, d, Y } from "../helpers/finance-reports-fixture";
import { ReportEngine } from "../../src/modules/finance-reports/services/report-engine.service";
import { CashBookUseCase } from "../../src/modules/ledger/usecases/ledger-report.usecases";
import { CreditorsReportUseCase } from "../../src/modules/expenses/usecases/expense-report.usecases";
import { AgeingReportUseCase } from "../../src/modules/fees/usecases/fee-report.usecases";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the finance report tests must not be skipped there");

const MAX = 3;
const everyone = { can: () => true, hasFeature: async () => true };

describe("count and read share one snapshot (REM-059)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: ReportsFx;
    let bank: string, income: string, periodId: string, branchId: string;
    let other: () => any;                       // a client that is never inside the report's transaction
    const day = new Date(`${d(3, 1)}T00:00:00.000Z`);
    let n = 0;

    const addBills = async (count: number) => {
        for (let i = 0; i < count; i++) await other().expense.create({ data: { kind: "BILL", status: "APPROVED", description: `bill ${++n}`, expenseDate: day, totalKobo: 100n, requestedById: "seed" } });
    };
    const addDebtors = async (count: number) => {
        for (let i = 0; i < count; i++) {
            const student = await other().student.create({ data: { firstName: "S", lastName: `${++n}`, branchId } });
            await other().feeInvoice.create({ data: { invoiceNumber: `SNAP-${n}`, studentId: student.id, status: "unpaid", issueDate: day, subtotalKobo: 100n, totalKobo: 100n, balanceKobo: 100n } });
        }
    };
    const addMovements = (count: number, month = 3, period = periodId) => r.seedJournals({ entries: count, debitAccountId: bank, creditAccountId: income, startDate: d(month, 1), spanDays: 1, periodId: period });
    let april: string;
    const MARCH = { from: d(3, 1), to: d(3, 31) };                  // the February entry below is the opening balance

    before(async () => {
        r = await reportsWorld();
        bank = await r.newAccount("ASSET", { name: "Bank", money: true });
        income = await r.newAccount("INCOME");
        periodId = await r.period(Y, 3);
        const { tenantPoolManager } = await import("../../src/infrastructure/database/prisma/prisma.client");
        other = () => tenantPoolManager.getClient(r.w.schemaName);
        branchId = await r.w.run(async () => mainBranchId(r.w.db()));
        await r.period(Y, 2);
        await r.post(d(2, 10), 500n, bank, income, "Opening money");
        april = await r.period(Y, 4);
        await addMovements(MAX); await addMovements(MAX, 4, april); await addBills(MAX); await addDebtors(MAX);
    });
    after(async () => { await r.w.cleanup(); });

    /** Runs a report with `extra` committed between its count and its read, and records how many rows each read loaded. */
    async function race(key: string, params: object, countMethod: "movementCounts" | "openBillCount" | "debtorCount", extra: () => Promise<unknown>) {
        const loaded: number[] = [];
        const watch = (repo: any, method: string) => new Proxy(repo, { get: (t, p) => p !== method ? t[p]?.bind?.(t) ?? t[p]
            : async (...a: unknown[]) => { const rows = await t[method](...a); loaded.push(rows.length); return rows; } });
        let commit = true;
        const run = () => r.w.run(async () => {
            const repo = (name: string) => r.w.resolve<any>(name);
            const statements = repo("statementRepository");
            const engine = new ReportEngine({
                statementRepository: new Proxy(statements, { get: (t, p) => async (...a: unknown[]) => {
                    const result = await t[p](...a);
                    if (p === countMethod && commit) { commit = false; await extra(); }
                    return result;
                } }),
                cashBookUseCase: new CashBookUseCase({ ledgerAccountRepository: repo("ledgerAccountRepository"), ledgerReportMapper: repo("ledgerReportMapper"), ledgerReportRepository: watch(repo("ledgerReportRepository"), "movements") }),
                creditorsReportUseCase: new CreditorsReportUseCase({ expenseReportRepository: watch(repo("expenseReportRepository"), "openBills") }),
                ageingReportUseCase: new AgeingReportUseCase({ feeReportRepository: watch(repo("feeReportRepository"), "openInvoices") }),
            } as any, { maxRows: MAX });
            return engine.run(key, params, everyone);
        });
        const report = await run();
        assert.equal(commit, false, "the extra rows were committed between the count and the read");
        assert.deepEqual(loaded, [MAX], "the read saw only the rows that were counted");
        assert.equal(report.rows.length, MAX);
        await assert.rejects(run(), (e: any) => e.code === "REPORT_TOO_LARGE");
        assert.deepEqual(loaded, [MAX], "an oversized report is refused before anything is read");
    }

    it("general ledger: 3 journals are 6 lines, plus an opening and a closing row for each of 2 accounts", async () => {
        const loaded: number[] = [];
        let commit = true;
        const run = () => r.w.run(async () => {
            const statements = r.w.resolve<any>("statementRepository");
            const engine = new ReportEngine({
                ledgerReportRepository: r.w.resolve<any>("ledgerReportRepository"),
                statementRepository: {
                    movementCounts: async (...a: any[]) => {
                        const counts = await statements.movementCounts(...a);
                        if (commit) { commit = false; await addMovements(5); }
                        return counts;
                    },
                    movements: async (...a: any[]) => { const rows = await statements.movements(...a); loaded.push(rows.length); return rows; },
                },
            } as any, { maxRows: 10 });
            return engine.run("general-ledger", MARCH, everyone);
        });
        const report = await run();
        assert.equal(commit, false);
        assert.deepEqual(loaded, [6], "the 10 lines committed after the count are not read");
        assert.equal(report.rows.length, 10);
        const named = (label: string) => report.rows.filter((x: any) => x.description === label).map((x: any) => x.balanceKobo);
        assert.deepEqual(named("Opening balance"), [500, 500]);
        assert.deepEqual(named("Closing balance"), [3500, 3500]);
        await assert.rejects(run(), (e: any) => e.code === "REPORT_TOO_LARGE" && e.details.rows === 20);
        assert.deepEqual(loaded, [6], "an oversized ledger is refused before its lines are read");
        await other().journalLine.count();      // the connection is usable after the refusal rolled back
    });

    it("cash book", () => race("cash-book", { accountId: bank, from: d(4, 1), to: d(4, 30) }, "movementCounts", () => addMovements(5, 4, april)));
    it("creditors", () => race("creditors", {}, "openBillCount", () => addBills(5)));
    it("debtors ageing", () => race("debtors-ageing", {}, "debtorCount", () => addDebtors(5)));

    it("creditors: bills with nothing left to pay are neither counted nor loaded, so they cannot get past the limit", async () => {
        const extra = (status: string, paidKobo: bigint) => Array.from({ length: 5 }, () => ({ kind: "BILL" as const, status: status as any, description: "settled", expenseDate: day, totalKobo: 100n, paidKobo, requestedById: "seed" }));
        await other().expense.deleteMany({});
        await addBills(MAX);
        await other().expense.createMany({ data: [...extra("APPROVED", 100n), ...extra("PARTIALLY_PAID", 100n)] });
        const over = await other().expense.createMany({ data: extra("APPROVED", 150n) }).then(() => true, () => false);     // if the database allows overpaid rows at all
        const total = await other().expense.count();
        assert.equal(total, over ? MAX + 15 : MAX + 10);
        await r.w.run(async () => {
            const repo = r.w.resolve<any>("expenseReportRepository");
            assert.equal((await repo.openBills({})).length, MAX);
            assert.equal(await r.w.resolve<any>("statementRepository").openBillCount({}), MAX);
            const engine = new ReportEngine({ statementRepository: r.w.resolve<any>("statementRepository"), creditorsReportUseCase: new CreditorsReportUseCase({ expenseReportRepository: repo }) } as any, { maxRows: MAX });
            assert.equal((await engine.run("creditors", {}, everyone)).rows.length, MAX);
        });
    });

    it("debtors ageing read in pages gives the same figures as one read", async () => {
        const student = await other().student.create({ data: { firstName: "Many", lastName: "Invoices", branchId } });
        const cls = await other().class.create({ data: { name: "JSS 1", branchId } });
        const base = (i: number) => ({ studentId: student.id, status: "partial" as const, issueDate: new Date(Date.UTC(Y, i % 12, 1)), dueDate: i % 3 ? new Date(Date.UTC(Y, i % 12, 15)) : null, classId: i % 12 === 0 ? cls.id : null, subtotalKobo: 1_000n, totalKobo: 1_000n, paidKobo: 250n, balanceKobo: 750n });
        await other().feeInvoice.createMany({ data: Array.from({ length: 2_500 }, (_, i) => ({ invoiceNumber: `PAGE-${i}`, ...base(i) })) });
        const first = await other().feeInvoice.findFirstOrThrow({ where: { invoiceNumber: "PAGE-7" } });
        await other().instalmentPlan.create({ data: { invoiceId: first.id, status: "ACTIVE", createdById: "seed", lines: { create: [{ lineNumber: 1, dueDate: new Date(Date.UTC(Y, 0, 1)), amountKobo: 400n }, { lineNumber: 2, dueDate: new Date(Date.UTC(Y, 11, 31)), amountKobo: 600n }] } } });

        const pages: number[] = [];
        await r.w.run(async () => {
            const repo = r.w.resolve<any>("feeReportRepository");
            const useCase = new AgeingReportUseCase({ feeReportRepository: { openInvoices: async (f: any) => { const rows = await repo.openInvoices(f); pages.push(rows.length); return rows; } } as any });
            const q = { asOf: d(12, 31) };
            const whole = await useCase.execute(q);
            const open = pages.pop()!;
            for (const pageSize of [7, 1_000]) {
                pages.length = 0;
                assert.deepEqual(await useCase.execute(q, { pageSize }), whole);
                assert.ok(Math.max(...pages) <= pageSize);
                assert.equal(pages.reduce((a, b) => a + b, 0), open);
            }
            const many = whole.students.find((s: any) => s.studentId === student.id)!;
            assert.equal(many.invoices, 2_500); assert.equal(many.totalKobo, 2_500 * 750); assert.equal(many.class?.name, "JSS 1");

            // and through the report engine, which pages in one snapshot: far more invoices than the row limit, but few students
            pages.length = 0;
            const engine = new ReportEngine({ statementRepository: r.w.resolve<any>("statementRepository"), ageingReportUseCase: useCase } as any, { maxRows: 10 });
            const report = await engine.run("debtors-ageing", q, everyone);
            assert.equal(report.summary.totalKobo, whole.totalKobo);
            assert.ok(pages.length >= 3 && Math.max(...pages) <= 1_000, `pages: ${pages}`);
        });
    });
});

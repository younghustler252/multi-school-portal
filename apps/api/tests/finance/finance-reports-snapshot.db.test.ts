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
    const addMovements = (count: number) => r.seedJournals({ entries: count, debitAccountId: bank, creditAccountId: income, startDate: d(3, 1), spanDays: 1, periodId });

    before(async () => {
        r = await reportsWorld();
        bank = await r.newAccount("ASSET", { name: "Bank", money: true });
        income = await r.newAccount("INCOME");
        periodId = await r.period(Y, 3);
        const { tenantPoolManager } = await import("../../src/infrastructure/database/prisma/prisma.client");
        other = () => tenantPoolManager.getClient(r.w.schemaName);
        branchId = await r.w.run(async () => mainBranchId(r.w.db()));
        await addMovements(MAX); await addBills(MAX); await addDebtors(MAX);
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

    it("cash book", () => race("cash-book", { accountId: bank, from: d(1, 1), to: d(12, 31) }, "movementCounts", () => addMovements(5)));
    it("creditors", () => race("creditors", {}, "openBillCount", () => addBills(5)));
    it("debtors ageing", () => race("debtors-ageing", {}, "debtorCount", () => addDebtors(5)));
});

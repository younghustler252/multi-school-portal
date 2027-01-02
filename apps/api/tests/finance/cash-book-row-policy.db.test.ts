/* Issue #227: the Ledger JSON cash book has the report row limit, enforced before lines are read, with count and read in one snapshot.
   Real PostgreSQL, repositories and use case. Runs only with TEST_DATABASE_URL. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { reportsWorld, ReportsFx, d, Y } from "../helpers/finance-reports-fixture";
import { CashBookUseCase } from "../../src/modules/ledger/usecases/ledger-report.usecases";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the cash book tests must not be skipped there");

describe("cash book row policy (#227)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: ReportsFx;
    let bank: string, income: string, periodId: string;
    const add = (entries: number) => r.seedJournals({ entries, debitAccountId: bank, creditAccountId: income, startDate: d(3, 1), spanDays: 1, periodId });

    before(async () => {
        r = await reportsWorld();
        bank = await r.newAccount("ASSET", { name: "Bank", money: true });
        income = await r.newAccount("INCOME");
        periodId = await r.period(Y, 3);
        await add(3);
    });
    after(async () => { await r.w.cleanup(); });

    it("reads only counted lines when more are committed after the count, then refuses the larger book without reading", async () => {
        const loaded: number[] = [];
        let commit = true;
        const run = () => r.w.run(async () => {
            const repo = r.w.resolve<any>("ledgerReportRepository");
            const useCase = new CashBookUseCase({
                ledgerAccountRepository: r.w.resolve<any>("ledgerAccountRepository"),
                ledgerReportMapper: r.w.resolve<any>("ledgerReportMapper"),
                ledgerReportRepository: {
                    balancesAsOf: (...a: [string, boolean]) => repo.balancesAsOf(...a),
                    totalsBefore: (a: string, b: string) => repo.totalsBefore(a, b),
                    movementCount: async (a: string, f: string, t: string) => {
                        const n = await repo.movementCount(a, f, t);
                        if (commit) { commit = false; await add(5); }         // another connection, committed
                        return n;
                    },
                    movements: async (a: string, f: string, t: string, limit?: number) => { const rows = await repo.movements(a, f, t, limit); loaded.push(rows.length); return rows; },
                },
            }, { maxRows: 3 });
            return useCase.execute(bank, d(3, 1), d(3, 31));
        });

        const book = await run();
        assert.equal(commit, false);
        assert.equal(book.lines.length, 3);
        assert.equal(book.closingKobo, 3_000);
        await assert.rejects(run(), (e: any) => e.code === "REPORT_TOO_LARGE" && e.details.rows === 8 && e.details.max === 3);
        assert.deepEqual(loaded, [3]);
    });
});

/* Repeatable before/after measurement for REM-059 (Issue #187), over the real Express app on a disposable PostgreSQL database. Not part of `npm test`.
   Run it twice, once with the baseline Finance Reports source checked out and once with the current one, and compare the EVIDENCE lines:
       cd apps/api && npx tsx --import ./tests/setup/env.ts tests/evidence/finance-reports-measure.ts
   It seeds 60,000 journals (120,000 lines), then asks for reports that exceed the 50,000 row policy, counting the journal lines each request loads into Node. */
import { reportsWorld, d, Y } from "../helpers/finance-reports-fixture";
import { StatementRepositoryImpl } from "../../src/modules/finance-reports/repositories/statement.repository.impl";
import { LedgerReportRepositoryImpl } from "../../src/modules/ledger/repositories/ledger-report.repository.impl";

async function main() {
    const r = await reportsWorld();
    let loaded = 0, heapAtLoad = 0;
    for (const proto of [StatementRepositoryImpl.prototype, LedgerReportRepositoryImpl.prototype] as any[]) {
        const original = proto.movements;
        proto.movements = async function (...a: unknown[]) { const rows = await original.apply(this, a); loaded += rows.length; heapAtLoad = Math.max(heapAtLoad, process.memoryUsage().heapUsed); return rows; };
    }
    try {
        const bank = await r.newAccount("ASSET", { money: true }), income = await r.newAccount("INCOME");
        const periodId = await r.period(Y, 1); for (let m = 2; m <= 12; m++) await r.period(Y, m);
        await r.seedJournals({ entries: 60_000, debitAccountId: bank, creditAccountId: income, startDate: `${Y}-01-01`, spanDays: 300, periodId, tag: "M" });
        const range = `from=${d(1, 1)}&to=${d(12, 31)}`;
        for (const [label, path] of [["general-ledger", `/reports/general-ledger?${range}`], ["cash-book-export", `/reports/cash-book/export?accountId=${bank}&${range}`]]) {
            for (let run = 1; run <= 3; run++) {
                loaded = 0; (globalThis as any).gc?.(); const heap = process.memoryUsage().heapUsed; heapAtLoad = heap; const t = performance.now();
                const res = await r.get(path, r.P.admin);
                console.log(`EVIDENCE ${label} run=${run} status=${res.status} code=${res.body?.code ?? "-"} rowsLoaded=${loaded} ms=${Math.round(performance.now() - t)} heapGrowthAtLoadMB=${Math.round((heapAtLoad - heap) / 1048576)}`);
            }
        }
    } finally { await r.w.cleanup(); }
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });

import { ILedgerReportRepository } from "../repositories/ledger-report.repository";
import { ILedgerAccountRepository } from "../repositories/ledger-account.repository";
import { LedgerReportMapper } from "../mappers/ledger-report.mapper";
import { buildCashBook } from "../domain/cash-book";
import { ledgerErrors } from "../domain/ledger.errors";
import { parseDay, todayInFinanceZone } from "../domain/ledger.dates";
import { MAX_REPORT_ROWS, reportTooLarge } from "../../finance-reports/domain/report.types";

interface Dependencies {
    ledgerReportRepository: ILedgerReportRepository; ledgerAccountRepository: ILedgerAccountRepository; ledgerReportMapper: LedgerReportMapper;
}

/* Every account with its debits, credits and balance up to a date (today when none is given). */
export class AccountBalancesUseCase {
    constructor(private readonly d: Dependencies, private readonly now: () => Date = () => new Date()) {}

    async execute(asOf: string | undefined, moneyOnly: boolean) {
        const date = asOf ?? todayInFinanceZone(this.now());
        parseDay(date);
        const rows = await this.d.ledgerReportRepository.balancesAsOf(date, moneyOnly);
        return { asOf: date, accounts: rows.map(r => this.d.ledgerReportMapper.balanceRow(r)) };
    }
}

type Snapshot = <T>(fn: () => Promise<T>) => Promise<T>;

/* One REPEATABLE READ transaction (joins one already open): the count, the opening totals and the lines all see the same data. */
const repeatableRead: Snapshot = async fn => {
    const { withTenantTransaction } = await import("../../../infrastructure/database/prisma/prisma.client");
    return withTenantTransaction(async () => fn(), { isolationLevel: "RepeatableRead", timeout: 120_000 });
};

/* One money account over a date range: opening balance, each movement with a running balance, closing balance.
   More than maxRows lines is refused with REPORT_TOO_LARGE before any line is read (REM-059, Issue #227): a partial book would show wrong totals. */
export class CashBookUseCase {
    private readonly maxRows: number;
    private readonly snapshot: Snapshot;
    constructor(private readonly d: Dependencies, options: { maxRows?: number; snapshot?: Snapshot } = {}) {
        this.maxRows = options.maxRows ?? MAX_REPORT_ROWS; this.snapshot = options.snapshot ?? repeatableRead;
    }

    async execute(accountId: string, from: string, to: string) {
        parseDay(from); parseDay(to);
        if (from > to) throw ledgerErrors.invalidJournal("The start date is after the end date");

        const account = await this.d.ledgerAccountRepository.findById(accountId);
        if (!account) throw ledgerErrors.accountNotFound(accountId);
        if (!account.isMoneyAccount) throw ledgerErrors.notMoneyAccount(account.name);

        const { before, moves } = await this.snapshot(async () => {
            const lines = await this.d.ledgerReportRepository.movementCount(accountId, from, to);
            if (lines > this.maxRows) throw reportTooLarge(lines, this.maxRows);
            return {
                before: await this.d.ledgerReportRepository.totalsBefore(accountId, from),
                moves:  await this.d.ledgerReportRepository.movements(accountId, from, to, this.maxRows + 1),
            };
        });
        const book = buildCashBook({ id: account.id, code: account.code, name: account.name, type: account.type }, from, to, before.debit, before.credit, moves);
        return this.d.ledgerReportMapper.cashBook(book);
    }
}

import { AccountBalanceRow, RawMovement } from "../domain/cash-book";

export interface ILedgerReportRepository {
    balancesAsOf(asOf: string, moneyOnly: boolean): Promise<AccountBalanceRow[]>;
    totalsBefore(accountId: string, before: string): Promise<{ debit: bigint; credit: bigint }>;
    /** How many lines `movements` would return, without loading them. */
    movementCount(accountId: string, from: string, to: string): Promise<number>;
    /** With `limit`, at most that many lines are read. */
    movements(accountId: string, from: string, to: string, limit?: number): Promise<RawMovement[]>;
}

import { AccountBalanceRow } from "../../ledger/domain/cash-book";
import { LedgerMovement, MoneyBySource } from "../domain/statements";

export interface DebtorFilters { branchId?: string; classId?: string; termId?: string }

export interface IStatementRepository {
    /** Each account's debits and credits dated between two days (not a running balance). Every account is returned, quiet ones with zeros. */
    activityBetween(from: string, to: string): Promise<AccountBalanceRow[]>;
    /** Debits and credits on money accounts between two days, by the kind of event that made them. */
    moneyMovementsBySource(from: string, to: string): Promise<MoneyBySource[]>;
    /** Every line on every account (or one) between two days, in date order. With `limit`, at most that many lines (the report row policy is applied before the rows are loaded; see movementCounts). */
    movements(from: string, to: string, accountId?: string, limit?: number): Promise<LedgerMovement[]>;
    /** How many journal lines each account has between two days (one small row per account with activity): lets a report refuse before loading a huge result. */
    movementCounts(from: string, to: string, accountId?: string): Promise<{ accountId: string; lines: number }[]>;
    /** How many bills the creditors report would list (one row each): open bills with something still owed. Must filter exactly as the expense report repository's openBills does. */
    openBillCount(filters: { vendorId?: string }): Promise<number>;
    /** How many students the debtors report would list (one row each). Must filter exactly as the fee report repository's openInvoices does. */
    debtorCount(filters: DebtorFilters): Promise<number>;
}

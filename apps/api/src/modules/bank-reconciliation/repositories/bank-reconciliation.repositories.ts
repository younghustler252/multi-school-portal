import {
    AccountOverview, BankLineEntity, BankStatementEntity, BookLineEntity, MatchGroupEntity, MatchKind,
    NewBankLine, NewBankStatement, ReconciliationEntity,
} from "../domain/reconciliation.entity";

export type LineStatus = "unmatched" | "matched" | "all";

export interface BankLineFilter { accountId: string; status: LineStatus; from?: string; to?: string; statementId?: string; page: number; limit: number }
export interface BookLineFilter { accountId: string; status: LineStatus; from?: string; to?: string; page: number; limit: number }
export interface Page<T> { rows: T[]; total: number }

export interface IBankStatementRepository {
    /** Which of these keys already exist for the account (an overlapping upload). */
    /** REM-056: every stored line of the account dated on one of `days` (the fields the identity is built from, and the key it is stored under), so identical rows can be COUNTED exactly. */
    storedLinesOnDays(accountId: string, days: string[]): Promise<{ date: string; amountKobo: bigint; reference: string | null; description: string; dedupeKey: string }[]>;
    findByFileHash(accountId: string, fileHash: string): Promise<BankStatementEntity | null>;
    /** Saves the statement and its lines together (call inside a transaction). */
    insert(statement: NewBankStatement, lines: NewBankLine[]): Promise<void>;
    findStatement(id: string): Promise<BankStatementEntity | null>;
    listStatements(accountId: string | null, page: number, limit: number): Promise<Page<BankStatementEntity>>;
    matchedLineCount(statementId: string): Promise<number>;
    deleteStatement(id: string): Promise<void>;
    listLines(f: BankLineFilter): Promise<Page<BankLineEntity>>;
    findLines(ids: string[]): Promise<BankLineEntity[]>;
    /** Unmatched lines dated on or before the day, oldest first. */
    unmatchedUpTo(accountId: string, toDay: string): Promise<BankLineEntity[]>;
    /** Running balances printed by the bank, oldest first, up to the day. */
    /** REM-054: the closing balance printed in a statement header, usable as the balance at `asOf` only when that statement is the latest word on the account up to that day:
     *  its end date is the latest bank line date on or before `asOf` (no later line from another statement). The latest such statement is selected FIRST (ties: most recently imported); if it has no
     *  closing balance the answer is null, never an older statement's header. A statement's end date is the latest date in its uploaded file, including rows that were already stored. */
    closingBalanceAsOf(accountId: string, asOf: string): Promise<{ statementId: string; endDate: string; balanceKobo: bigint } | null>;
    balancesUpTo(accountId: string, toDay: string): Promise<{ date: string; balanceKobo: bigint | null }[]>;
}

export interface IBookLineRepository {
    list(f: BookLineFilter): Promise<Page<BookLineEntity>>;
    findByIds(ids: string[]): Promise<BookLineEntity[]>;
    /** Unmatched journal lines of the account dated on or before the day, oldest first. Reversal pairs are NOT removed here. */
    unmatchedUpTo(accountId: string, toDay: string): Promise<BookLineEntity[]>;
    /** Ledger balance of the account (debits minus credits) on the day. */
    balanceAsOf(accountId: string, day: string): Promise<bigint>;
}

export interface IMatchRepository {
    /** Creates the group and claims the lines. False when any line was claimed by someone else first (nothing is saved). */
    createGroup(g: { id: string; ledgerAccountId: string; kind: MatchKind; note: string | null; createdById: string | null }, bankLineIds: string[], journalLineIds: string[]): Promise<boolean>;
    findGroup(id: string): Promise<MatchGroupEntity | null>;
    deleteGroup(id: string): Promise<void>;
}

export interface IReconciliationRepository {
    find(accountId: string, periodId: string): Promise<ReconciliationEntity | null>;
    findById(id: string): Promise<ReconciliationEntity | null>;
    create(r: { id: string; ledgerAccountId: string; periodId: string; statementBalanceKobo: bigint; bookBalanceKobo: bigint; outstandingBookKobo: bigint; note: string | null; completedById: string | null }): Promise<void>;
    delete(id: string): Promise<void>;
    list(accountId: string | null): Promise<ReconciliationEntity[]>;
    /**
     * Take the bank account's lock until the surrounding transaction ends (REM-053). "shared": for anything that changes the account's statement
     * lines or matches (many may run together). "exclusive": for signing a month off or reopening it, which waits for every one of those in flight
     * and holds new ones back, so the sign-off is computed from, and committed against, state nobody can change underneath it.
     */
    lockAccount(accountId: string, mode: "shared" | "exclusive"): Promise<void>;
    /** The latest month end this account has been signed off through, or null. Everything dated up to it is locked. */
    lockedThrough(accountId: string): Promise<string | null>;
    latest(accountId: string): Promise<ReconciliationEntity | null>;
    overview(): Promise<AccountOverview[]>;
}

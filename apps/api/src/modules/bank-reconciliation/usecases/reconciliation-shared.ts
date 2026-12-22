import { ILedgerAccountRepository } from "../../ledger/repositories/ledger-account.repository";
import { LedgerAccountEntity } from "../../ledger/domain/ledger.entity";
import { IReconciliationRepository } from "../repositories/bank-reconciliation.repositories";
import { reconciliationErrors } from "../domain/reconciliation.errors";
import { ledgerErrors } from "../../ledger/domain/ledger.errors";

export interface ReconciliationOptions {
    now?: () => Date;
    transaction?: <T>(fn: () => Promise<T>) => Promise<T>;
}

// Loaded on first use so that importing this file never needs a database connection
export const defaultTransaction = async <T>(fn: () => Promise<T>): Promise<T> => {
    const { withTenantTransaction } = await import("../../../infrastructure/database/prisma/prisma.client");
    return withTenantTransaction(async () => fn());
};

/* A unique-index violation as Prisma reports it: P2002 from the query builder, but P2010 with the PostgreSQL code 23505 from the raw SQL these repositories use (found by the real-PostgreSQL
   concurrency tests: two identical uploads at once made the loser answer 500 because only P2002 was recognised). */
export const isUniqueViolation = (e: unknown): boolean => {
    const x = e as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string; kind?: string } } } } | null | undefined;
    const cause = x?.meta?.driverAdapterError?.cause;       // the shape the pg driver adapter gives raw-SQL failures: P2010 with the PostgreSQL code in meta.driverAdapterError.cause
    return x?.code === "P2002" || (x?.code === "P2010" && (x?.meta?.code === "23505" || cause?.originalCode === "23505" || cause?.kind === "UniqueConstraintViolation"));
};

export const FAR_FUTURE = "9999-12-31";

/* Only bank-type money accounts (a bank account, or the online payments clearing account) have a statement to reconcile. */
export const RECONCILABLE_SUBTYPES: ReadonlySet<string> = new Set(["BANK", "ONLINE_CLEARING"]);

export async function loadBankAccount(repo: ILedgerAccountRepository, accountId: string): Promise<LedgerAccountEntity> {
    const a = (await repo.findByIds([accountId]))[0];
    if (!a) throw ledgerErrors.accountNotFound(accountId);
    if (!a.isMoneyAccount || !RECONCILABLE_SUBTYPES.has(a.subtype)) {
        throw reconciliationErrors.accountInvalid(`${a.name} is not a bank account, so there is no bank statement to reconcile it with`);
    }
    return a;
}

/* Once a month is signed off, everything dated up to its end is frozen: nothing may be matched, unmatched, imported or deleted there. */
/**
 * First thing inside every transaction that changes a bank account's statement lines or matches (REM-053): share the account's lock, then check
 * the lock date AGAIN. The check before the transaction only gives a quick answer; this is the one that cannot be raced by a sign-off.
 */
export async function lockAccountAndCheck(repo: IReconciliationRepository, accountId: string, days: string[]): Promise<void> {
    await repo.lockAccount(accountId, "shared");
    await assertUnlocked(repo, accountId, days);
}

export async function assertUnlocked(repo: IReconciliationRepository, accountId: string, days: string[]): Promise<void> {
    const through = await repo.lockedThrough(accountId);
    if (through && days.some(d => d <= through)) throw reconciliationErrors.locked(through);
}

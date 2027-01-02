import { ExpenseGroup, ExpenseGroupBy, OpenBillRow } from "../repositories/expense-report.repository";
import { BUCKETS, bucketOf, daysOverdue } from "../../fees/domain/report.policy";
import type { AgeingBucket } from "../../fees/domain/report.entity";

/* What the school spent, by group: months in date order, everything else biggest first. The database does the summing. */
export function orderExpenseGroups(groups: ExpenseGroup[], groupBy: ExpenseGroupBy): ExpenseGroup[] {
    return [...groups].sort((a, b) => (groupBy === "month" ? a.key.localeCompare(b.key) : a.totalKobo === b.totalKobo ? a.label.localeCompare(b.label) : a.totalKobo > b.totalKobo ? -1 : 1));
}

export interface CreditorBill {
    id: string; expenseNumber: string | null; description: string; expenseDate: Date; dueDate: Date | null; totalKobo: bigint; paidKobo: bigint; balanceKobo: bigint;
    daysOverdue: number; bucket: AgeingBucket;
}
export interface Creditor { vendorId: string | null; vendorName: string; totalKobo: bigint; buckets: Record<AgeingBucket, bigint>; bills: CreditorBill[] }

const emptyBuckets = (): Record<AgeingBucket, bigint> => Object.fromEntries(BUCKETS.map(b => [b, 0n])) as Record<AgeingBucket, bigint>;

/* What the school owes suppliers: open bills by supplier, aged from the due date (the bill date when there is none). Biggest debt first. */
export function buildCreditors(rows: OpenBillRow[], asOf: string): { creditors: Creditor[]; totalKobo: bigint; buckets: Record<AgeingBucket, bigint> } {
    const byVendor = new Map<string, Creditor>();
    const totals = emptyBuckets();
    for (const r of rows) {
        const balance = r.totalKobo - r.paidKobo;
        if (balance <= 0n) continue;
        const days = daysOverdue(asOf, r.dueDate, r.expenseDate);
        const bucket = bucketOf(days);
        const key = r.vendorId ?? "NONE";
        const c = byVendor.get(key) ?? { vendorId: r.vendorId, vendorName: r.vendorName ?? "No supplier", totalKobo: 0n, buckets: emptyBuckets(), bills: [] };
        c.totalKobo += balance; c.buckets[bucket] += balance; totals[bucket] += balance;
        c.bills.push({ id: r.id, expenseNumber: r.expenseNumber, description: r.description, expenseDate: r.expenseDate, dueDate: r.dueDate, totalKobo: r.totalKobo, paidKobo: r.paidKobo, balanceKobo: balance, daysOverdue: days, bucket });
        byVendor.set(key, c);
    }
    const creditors = [...byVendor.values()].sort((a, b) => (a.totalKobo === b.totalKobo ? a.vendorName.localeCompare(b.vendorName) : a.totalKobo > b.totalKobo ? -1 : 1));
    return { creditors, totalKobo: creditors.reduce((s, c) => s + c.totalKobo, 0n), buckets: totals };
}

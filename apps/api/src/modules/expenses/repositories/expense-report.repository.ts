export type ExpenseGroupBy = "account" | "vendor" | "month" | "term";

export interface ExpenseGroup { key: string; label: string; totalKobo: bigint; lines: number; expenses: number }

export interface ExpenseTotals { groups: ExpenseGroup[]; totalKobo: bigint; expenses: number }

export interface OpenBillRow {
    id: string; expenseNumber: string | null; vendorId: string | null; vendorName: string | null; description: string;
    expenseDate: Date; dueDate: Date | null; totalKobo: bigint; paidKobo: bigint;
}

export interface IExpenseReportRepository {
    /** Lines of approved (so owed or paid) expenses dated in the range, summed in the database. Drafts, pending, rejected and void ones are not included. Groups are unordered. */
    expenseTotals(from: string, to: string, groupBy: ExpenseGroupBy, filters: { vendorId?: string; termId?: string }): Promise<ExpenseTotals>;
    /** Approved bills that still owe money. */
    openBills(filters: { vendorId?: string }): Promise<OpenBillRow[]>;
}

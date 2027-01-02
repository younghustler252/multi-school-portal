import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { ExpenseGroupBy, ExpenseTotals, IExpenseReportRepository, OpenBillRow } from "./expense-report.repository";

/* The group key and label of each grouping. Fixed SQL text only: every value from the caller is a parameter. */
const GROUPING_SQL: Record<ExpenseGroupBy, { key: string; label: string }> = {
    account: { key: 'l."ledgerAccountId"',           label: `a.code || ' ' || a.name` },
    vendor:  { key: `COALESCE(e."vendorId", 'NONE')`, label: `COALESCE(v.name, 'No supplier')` },
    month:   { key: `to_char(e."expenseDate", 'YYYY-MM')`, label: `to_char(e."expenseDate", 'YYYY-MM')` },
    term:    { key: `COALESCE(e."termId", 'NONE')`,   label: `CASE WHEN e."termId" IS NULL THEN 'No term' ELSE COALESCE(t.name::text, 'Unknown term') END` },
};

/* Read-only queries for the expense reports. Days are YYYY-MM-DD strings cast to date in SQL. */
export class ExpenseReportRepositoryImpl implements IExpenseReportRepository {
    private get db() { return getTenantClient(); }

    /* One statement, so the groups and the grand total come from the same snapshot. The () grouping set is the grand total and exists even with no rows. */
    async expenseTotals(from: string, to: string, groupBy: ExpenseGroupBy, filters: { vendorId?: string; termId?: string }): Promise<ExpenseTotals> {
        const values: string[] = [from, to];
        const where = (["vendorId", "termId"] as const)
            .flatMap(column => { const v = filters[column]; return v ? [`AND e."${column}" = $${values.push(v)}`] : []; }).join(" ");
        const { key, label } = GROUPING_SQL[groupBy];
        const rows = await this.db.$queryRawUnsafe<{ isTotal: boolean; key: string; label: string; total: string; lines: number; expenses: number }[]>(
            `WITH picked AS (
                 SELECT l."expenseId", l."amountKobo", ${key} AS key, ${label} AS label
                   FROM "ExpenseLine" l
                   JOIN "Expense" e ON e.id = l."expenseId"
                   JOIN "LedgerAccount" a ON a.id = l."ledgerAccountId"
                   LEFT JOIN "Vendor" v ON v.id = e."vendorId"
                   LEFT JOIN "Term" t ON t.id = e."termId"
                  WHERE e.status IN ('APPROVED', 'PARTIALLY_PAID', 'PAID') AND e."expenseDate" BETWEEN $1::date AND $2::date ${where}
             )
             SELECT GROUPING(key) = 1 AS "isTotal", key, MIN(label) AS label, COALESCE(SUM("amountKobo"), 0)::text AS total,
                    COUNT(*)::int AS lines, COUNT(DISTINCT "expenseId")::int AS expenses
               FROM picked
              GROUP BY GROUPING SETS ((key), ())`, ...values);
        const total = rows.find(r => r.isTotal)!;
        return {
            groups: rows.filter(r => !r.isTotal).map(r => ({ key: r.key, label: r.label, totalKobo: BigInt(r.total), lines: r.lines, expenses: r.expenses })),
            totalKobo: BigInt(total.total), expenses: total.expenses,
        };
    }

    async openBills(filters: { vendorId?: string }): Promise<OpenBillRow[]> {
        const db = this.db;
        const rows = await db.expense.findMany({
            // only bills with something still owed are loaded, exactly what openBillCount counts (REM-059)
            where: { kind: "BILL", status: { in: ["APPROVED", "PARTIALLY_PAID"] }, paidKobo: { lt: db.expense.fields.totalKobo }, ...(filters.vendorId && { vendorId: filters.vendorId }) },
            select: { id: true, expenseNumber: true, vendorId: true, description: true, expenseDate: true, dueDate: true, totalKobo: true, paidKobo: true, vendor: { select: { name: true } } },
            orderBy: [{ dueDate: "asc" }, { expenseDate: "asc" }, { id: "asc" }],
        });
        return (rows as any[]).map(r => ({
            id: r.id, expenseNumber: r.expenseNumber, vendorId: r.vendorId, vendorName: r.vendor?.name ?? null, description: r.description,
            expenseDate: r.expenseDate, dueDate: r.dueDate, totalKobo: r.totalKobo, paidKobo: r.paidKobo,
        }));
    }
}

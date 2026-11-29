import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { AnalyticsFinanceRepository, DayAmountRow, InvoicedRow, ReceivedRow } from "./analytics-finance.repository";

/*
| FINANCE AGGREGATES: database-side sums, never rows loaded into memory (unlike the existing collections report).
| DATES. A payment's day is its JOURNAL ENTRY DATE, the date the ledger, period close and bank reconciliation already use.
| For a manual payment that is the date the user entered; for a gateway payment it is the UTC calendar day of the provider's
| timestamp (so a payment in the first hour after midnight in Lagos is booked to the previous day). It is a date, so it is
| never converted between time zones. Half-open ranges: from <= day < to.
| WHAT COUNTS. Only CONFIRMED (or since REVERSED) payments have a journal, so pending, awaiting and failed payments can never
| be counted. Invoices: draft and void are excluded. A reversal is counted on the day its reversal journal is posted.
*/
const BIG = (v: unknown): bigint => (v === null || v === undefined ? 0n : BigInt(v as never));
const D = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export class AnalyticsFinanceRepositoryImpl implements AnalyticsFinanceRepository {
    private get db() { return getTenantClient(); }

    async invoiced(from: string, to: string): Promise<InvoicedRow[]> {
        const rows: any[] = await this.db.$queryRawUnsafe(
            `SELECT i.status::text AS status, i.type::text AS type, COUNT(*)::int AS count, COALESCE(SUM(i."totalKobo"), 0)::bigint AS total
               FROM "FeeInvoice" i
              WHERE i.status IN ('unpaid','partial','paid','waived') AND i."issueDate" >= $1::date AND i."issueDate" < $2::date
              GROUP BY 1, 2`, from, to);
        return rows.map(r => ({ status: r.status, type: r.type, count: Number(r.count), totalKobo: BIG(r.total) }));
    }

    async cohortCollection(from: string, to: string) {
        const rows: any[] = await this.db.$queryRawUnsafe(
            `SELECT COALESCE(SUM(i."totalKobo"), 0)::bigint AS invoiced, COALESCE(SUM(c.collected), 0)::bigint AS collected
               FROM "FeeInvoice" i
               LEFT JOIN (SELECT a."invoiceId" AS invoice_id, SUM(a."amountKobo") AS collected
                            FROM "PaymentAllocation" a JOIN "Payment" p ON p.id = a."paymentId"
                           WHERE a."reversedAt" IS NULL AND a."invoiceId" IS NOT NULL AND p.status = 'CONFIRMED'
                           GROUP BY a."invoiceId") c ON c.invoice_id = i.id
              WHERE i.status IN ('unpaid','partial','paid') AND i."issueDate" >= $1::date AND i."issueDate" < $2::date`, from, to);
        return { invoicedKobo: BIG(rows[0]?.invoiced), collectedKobo: BIG(rows[0]?.collected) };
    }

    async received(from: string, to: string): Promise<ReceivedRow[]> {
        const rows: any[] = await this.db.$queryRawUnsafe(
            `SELECT e."entryDate" AS day, p.method::text AS method, COUNT(*)::int AS payments,
                    COALESCE(SUM(p."amountKobo"), 0)::bigint AS received,
                    COALESCE(SUM((SELECT SUM(a."amountKobo") FROM "PaymentAllocation" a WHERE a."paymentId" = p.id AND a."invoiceId" IS NOT NULL)), 0)::bigint AS applied
               FROM "Payment" p JOIN "JournalEntry" e ON e.id = p."journalId"
              WHERE p.status IN ('CONFIRMED','REVERSED') AND e."entryDate" >= $1::date AND e."entryDate" < $2::date
              GROUP BY 1, 2`, from, to);
        return rows.map(r => ({ day: D(r.day), method: r.method, payments: Number(r.payments), receivedKobo: BIG(r.received), appliedToInvoicesKobo: BIG(r.applied) }));
    }

    async reversed(from: string, to: string): Promise<DayAmountRow[]> {
        const rows: any[] = await this.db.$queryRawUnsafe(
            `SELECT r."entryDate" AS day, p.method::text AS method, COUNT(*)::int AS count, COALESCE(SUM(p."amountKobo"), 0)::bigint AS amount
               FROM "JournalEntry" r JOIN "Payment" p ON p."journalId" = r."reversalOfId"
              WHERE r."reversalOfId" IS NOT NULL AND p.status = 'REVERSED' AND r."entryDate" >= $1::date AND r."entryDate" < $2::date
              GROUP BY 1, 2`, from, to);
        return rows.map(r => ({ day: D(r.day), method: r.method, count: Number(r.count), amountKobo: BIG(r.amount) }));
    }

    async refunded(from: string, to: string): Promise<DayAmountRow[]> {
        const rows: any[] = await this.db.$queryRawUnsafe(
            `SELECT e."entryDate" AS day, COUNT(*)::int AS count, COALESCE(SUM(f."amountKobo"), 0)::bigint AS amount
               FROM "Refund" f JOIN "JournalEntry" e ON e.id = f."journalId"
              WHERE f.status = 'PAID' AND e."entryDate" >= $1::date AND e."entryDate" < $2::date
              GROUP BY 1`, from, to);
        return rows.map(r => ({ day: D(r.day), method: null, count: Number(r.count), amountKobo: BIG(r.amount) }));
    }

    async outstandingNow() {
        const rows: any[] = await this.db.$queryRawUnsafe(
            `SELECT COUNT(*)::int AS count, COALESCE(SUM("balanceKobo"), 0)::bigint AS balance FROM "FeeInvoice" WHERE status IN ('unpaid','partial') AND "balanceKobo" > 0`);
        return { count: Number(rows[0]?.count ?? 0), balanceKobo: BIG(rows[0]?.balance) };
    }
}

import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { AnalyticsFinanceRepository, DayAmountRow, InvoicedRow, ReceivedRow } from "./analytics-finance.repository";

/*
| FINANCE AGGREGATES: database-side sums, never rows loaded into memory (unlike the existing collections report).
| Every statement is a tagged template: the dates are bound parameters, never concatenated into SQL.
|
| DATES. A payment's day is its JOURNAL ENTRY DATE, the date the ledger, period close and bank reconciliation already use.
| For a manual payment that is the date the user entered; for a gateway payment it is the UTC calendar day of the provider's
| timestamp (so a payment in the first hour after midnight in Lagos is booked to the previous day). It is a date, so it is
| never converted between time zones. Half-open ranges: from <= day < to. `paidAt` and invoice dates are never used for received money.
|
| HOW THE BOOKS RECORD EACH EVENT (verified in payments/ and ledger/, see audit section 26):
|   received   payment-confirmation posts a PAYMENT / CONFIRM journal; Payment.journalId points at it.
|   reversed   the payments module does NOT edit that journal and does NOT use ledger reverse(): it posts a NEW journal with
|              sourceType PAYMENT, purpose REVERSE, sourceId = the payment id, dated when the reversal is made.
|              A ledger-level reversal of the payment's own journal (sourceType REVERSAL, reversalOfId = Payment.journalId) is
|              also a posted reversal and is counted too. (Linking only through reversalOfId would miss every reversal made by
|              the payments module.)
|   refunded   refund payout posts a REFUND / PAY journal; Refund.journalId points at it; only status PAID has one.
| Pending, awaiting-confirmation and failed payments have no journal, so they can never be counted.
*/
const BIG = (v: unknown): bigint => (v === null || v === undefined ? 0n : BigInt(String(v)));
const D = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export class AnalyticsFinanceRepositoryImpl implements AnalyticsFinanceRepository {
    private get db() { return getTenantClient(); }

    async invoiced(from: string, to: string): Promise<InvoicedRow[]> {
        const rows = await this.db.$queryRaw<Array<{ status: string; type: string; count: number; total: string }>>`
            SELECT i.status::text AS status, i.type::text AS type, COUNT(*)::int AS count, COALESCE(SUM(i."totalKobo"), 0)::text AS total
              FROM "FeeInvoice" i
             WHERE i.status IN ('unpaid','partial','paid','waived') AND i."issueDate" >= ${from}::date AND i."issueDate" < ${to}::date
             GROUP BY 1, 2`;
        return rows.map(r => ({ status: r.status, type: r.type, count: Number(r.count), totalKobo: BIG(r.total) }));
    }

    async cohortCollection(from: string, to: string) {
        // Collected = active allocations of CONFIRMED payments whose confirmation journal has NOT been reversed. The payments module marks its own
        // reversals (status REVERSED, allocations reversed), but a ledger reversal of the payment's journal leaves the payment CONFIRMED and the
        // allocation active, so it is excluded here by the reversal journal itself. This is "as of now", like the rest of the collection rate; the
        // received / reversed totals are unaffected and keep their journal dates.
        // LATERAL: look up the allocations of only THIS period's invoices through PaymentAllocation_invoiceId_idx, so the cost follows
        // the month's invoices, not every allocation ever made (the grouped-subquery form read them all; see analytics-query-plans.md).
        const rows = await this.db.$queryRaw<Array<{ invoiced: string; collected: string }>>`
            SELECT COALESCE(SUM(i."totalKobo"), 0)::text AS invoiced, COALESCE(SUM(c.collected), 0)::text AS collected
              FROM "FeeInvoice" i
              LEFT JOIN LATERAL (SELECT SUM(a."amountKobo") AS collected
                                   FROM "PaymentAllocation" a JOIN "Payment" p ON p.id = a."paymentId"
                                  WHERE a."invoiceId" = i.id AND a."reversedAt" IS NULL AND p.status = 'CONFIRMED'
                                    AND NOT EXISTS (SELECT 1 FROM "JournalEntry" r WHERE r."sourceType" = 'REVERSAL' AND r."reversalOfId" = p."journalId")) c ON TRUE
             WHERE i.status IN ('unpaid','partial','paid') AND i."issueDate" >= ${from}::date AND i."issueDate" < ${to}::date`;
        return { invoicedKobo: BIG(rows[0]?.invoiced), collectedKobo: BIG(rows[0]?.collected) };
    }

    async received(from: string, to: string): Promise<ReceivedRow[]> {
        const rows = await this.db.$queryRaw<Array<{ day: Date | string; method: string; payments: number; received: string }>>`
            SELECT e."entryDate" AS day, p.method::text AS method, COUNT(*)::int AS payments, COALESCE(SUM(p."amountKobo"), 0)::text AS received
              FROM "Payment" p JOIN "JournalEntry" e ON e.id = p."journalId"
             WHERE p.status IN ('CONFIRMED','REVERSED') AND e."entryDate" >= ${from}::date AND e."entryDate" < ${to}::date
             GROUP BY 1, 2`;
        return rows.map(r => ({ day: D(r.day), method: r.method, payments: Number(r.payments), receivedKobo: BIG(r.received) }));
    }

    async reversed(from: string, to: string): Promise<DayAmountRow[]> {
        const rows = await this.db.$queryRaw<Array<{ day: Date | string; method: string; count: number; amount: string }>>`
            SELECT x.day, x.method, COUNT(*)::int AS count, COALESCE(SUM(x.total), 0)::text AS amount
              FROM (
                SELECT r."entryDate" AS day, p.method::text AS method, r."totalKobo" AS total
                  FROM "JournalEntry" r JOIN "Payment" p ON p.id = r."sourceId"
                 WHERE r."sourceType" = 'PAYMENT' AND r.purpose = 'REVERSE' AND r."entryDate" >= ${from}::date AND r."entryDate" < ${to}::date
                UNION ALL
                SELECT r."entryDate" AS day, p.method::text AS method, r."totalKobo" AS total
                  FROM "JournalEntry" r JOIN "Payment" p ON p."journalId" = r."reversalOfId"
                 WHERE r."sourceType" = 'REVERSAL' AND r."entryDate" >= ${from}::date AND r."entryDate" < ${to}::date
              ) x
             GROUP BY 1, 2`;
        return rows.map(r => ({ day: D(r.day), method: r.method, count: Number(r.count), amountKobo: BIG(r.amount) }));
    }

    async refunded(from: string, to: string): Promise<DayAmountRow[]> {
        const rows = await this.db.$queryRaw<Array<{ day: Date | string; count: number; amount: string }>>`
            SELECT e."entryDate" AS day, COUNT(*)::int AS count, COALESCE(SUM(f."amountKobo"), 0)::text AS amount
              FROM "Refund" f JOIN "JournalEntry" e ON e.id = f."journalId"
             WHERE f.status = 'PAID' AND e."entryDate" >= ${from}::date AND e."entryDate" < ${to}::date
             GROUP BY 1`;
        return rows.map(r => ({ day: D(r.day), method: null, count: Number(r.count), amountKobo: BIG(r.amount) }));
    }

    async outstandingNow() {
        const rows = await this.db.$queryRaw<Array<{ count: number; balance: string }>>`
            SELECT COUNT(*)::int AS count, COALESCE(SUM("balanceKobo"), 0)::text AS balance
              FROM "FeeInvoice" WHERE status IN ('unpaid','partial') AND "balanceKobo" > 0`;
        return { count: Number(rows[0]?.count ?? 0), balanceKobo: BIG(rows[0]?.balance) };
    }
}

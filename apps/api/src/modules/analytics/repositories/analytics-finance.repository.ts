/* READ-ONLY finance aggregates (school-wide: finance analytics has no branch scope in this version).
   Money is whole kobo as BigInt. Days are accounting days: the journal entry date, a calendar date with no time zone. */
export interface InvoicedRow { status: string; type: string; count: number; totalKobo: bigint }
export interface ReceivedRow { day: string; method: string; payments: number; receivedKobo: bigint }
export interface DayAmountRow { day: string; method: string | null; count: number; amountKobo: bigint }

export interface AnalyticsFinanceRepository {
    /** Invoices ISSUED in [from, to) (issue date), by status and type. Draft and void are never included. */
    invoiced(from: string, to: string): Promise<InvoicedRow[]>;
    /** Of the invoices issued in [from, to) that count as billed: what they total and how much has been paid against them so far. */
    cohortCollection(from: string, to: string): Promise<{ invoicedKobo: bigint; collectedKobo: bigint }>;
    /** Payments whose CONFIRM journal is dated in [from, to), by that date and method. A payment reversed later is still counted here; the reversal is its own row in `reversed`. */
    received(from: string, to: string): Promise<ReceivedRow[]>;
    /** Journals that reverse a payment, dated in [from, to): the payments module's reversal journal, or a ledger reversal of the payment's own journal. */
    reversed(from: string, to: string): Promise<DayAmountRow[]>;
    /** Refunds PAID whose refund journal is dated in [from, to). */
    refunded(from: string, to: string): Promise<DayAmountRow[]>;
    /** What is owed right now on open invoices. */
    outstandingNow(): Promise<{ count: number; balanceKobo: bigint }>;
}

/* READ-ONLY finance aggregates (school-wide: finance analytics has no branch scope in the first release).
   Money is whole kobo as BigInt. Days are accounting days: the journal entry date, a calendar date with no time zone. */
export interface InvoicedRow { status: string; type: string; count: number; totalKobo: bigint }
export interface ReceivedRow { day: string; method: string; payments: number; receivedKobo: bigint; appliedToInvoicesKobo: bigint }
export interface DayAmountRow { day: string; method: string | null; count: number; amountKobo: bigint }

export interface AnalyticsFinanceRepository {
    /** Invoices ISSUED in [from, to) (issue date), by status and type. Draft and void are never included. */
    invoiced(from: string, to: string): Promise<InvoicedRow[]>;
    /** Of the invoices issued in [from, to) that count as billed: what they total and how much has been paid against them so far. */
    cohortCollection(from: string, to: string): Promise<{ invoicedKobo: bigint; collectedKobo: bigint }>;
    /** Payments CONFIRMED in the period, by accounting day and method (includes payments reversed later: they are counted again as reversals in their own day). */
    received(from: string, to: string): Promise<ReceivedRow[]>;
    /** Payment reversals posted in the period (the reversal journal's date), with the full payment amount. */
    reversed(from: string, to: string): Promise<DayAmountRow[]>;
    /** Refunds paid in the period (the refund journal's date). */
    refunded(from: string, to: string): Promise<DayAmountRow[]>;
    /** What is owed right now on open invoices. */
    outstandingNow(): Promise<{ count: number; balanceKobo: bigint }>;
}

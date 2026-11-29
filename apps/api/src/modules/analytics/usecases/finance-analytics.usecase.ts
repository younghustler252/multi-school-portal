import type { Access } from "../../../foundation/access.service";
import { PermissionDeniedError } from "../../../shared/errors/domain.errors";
import { AnalyticsFinanceRepository } from "../repositories/analytics-finance.repository";
import { AnalyticsPeriodService } from "../services/analytics-period.service";
import { AnalyticsAccess } from "../services/analytics-access.service";
import { bucketsFor } from "../domain/reporting-period";
import { compareLocalDates } from "../domain/time-zone";
import { DataQualityNote, metric } from "../domain/metrics";
import { AnalyticsFinanceQueryType } from "../dtos/analytics.dto";
import { WEEK_START_DEFAULT } from "./get-capabilities.usecase";

/*
|--------------------------------------------------------------------------
| FINANCE ANALYTICS (Stage 3). School-wide only in the first release.
| ACCESS: the plan's finance analytics (checked by the route guard, with fee management), the person's explicit
| `analytics.finance.view` (school-wide), AND the fee-reports permission `fees.reports.view`, which is also school-wide only:
| a plan never grants a person finance data, and no one sees finance data through a branch scope.
|
| DEFINITIONS (all money is whole kobo, returned as digit strings):
|   invoiced        invoices ISSUED in the period (issue date); draft and void never count; waived is shown apart
|   received        payments CONFIRMED in the period, by the JOURNAL ENTRY DATE; pending, awaiting and failed never have a journal
|   reversed        payment reversals, on the day their reversal journal is posted
|   refunded        refunds PAID, on the day their refund journal is posted
|   netReceived     received - reversed - refunded
|   outstanding     the open balance on unpaid and partly paid invoices right now (a snapshot)
|   collectionRate  of the invoices issued in the period, the share already paid against them (active allocations of confirmed
|                   payments), as of now; null when nothing was invoiced
| A reversal is counted in the period it is POSTED, not in the period of the payment it undoes, so a closed period never changes.
|--------------------------------------------------------------------------
*/
interface Dependencies { analyticsFinanceRepository: AnalyticsFinanceRepository; analyticsPeriodService: AnalyticsPeriodService }

const STATUSES = ["unpaid", "partial", "paid", "waived"] as const;
const money = (n: bigint): string => n.toString();

/** Share in tenths of a percent, rounded half up, computed in whole numbers so huge amounts stay exact. */
function pct(part: bigint, whole: bigint): number | null {
    if (whole === 0n) return null;
    return Number((part * 2000n + whole) / (whole * 2n)) / 10;
}

export interface FinanceSeriesPoint { key: string; from: string; to: string; receivedKobo: string; reversedKobo: string; refundedKobo: string; netReceivedKobo: string }

export class FinanceAnalyticsUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(access: Access, grant: AnalyticsAccess, query: AnalyticsFinanceQueryType, nowMs: number = Date.now()) {
        if (!access.can("fees.reports.view") || access.scopeOf("fees.reports.view") !== "ALL") throw new PermissionDeniedError("fees.reports.view");
        if (grant.scope.level !== "ALL") throw new PermissionDeniedError("analytics.finance.view");

        const period = await this.d.analyticsPeriodService.resolve(grant.schoolId, { from: query.from, to: query.to },
            { lookbackDays: grant.entitlements.lookbackDays, maxRangeDays: grant.entitlements.maxRangeDays }, nowMs);
        const { from, to } = period.range;
        const repo = this.d.analyticsFinanceRepository;

        const [invoicedRows, cohort, receivedRows, reversedRows, refundedRows, outstanding] = await Promise.all([
            repo.invoiced(from, to), repo.cohortCollection(from, to), repo.received(from, to), repo.reversed(from, to), repo.refunded(from, to), repo.outstandingNow(),
        ]);

        const byStatus = Object.fromEntries(STATUSES.map(s => [s, { count: 0, totalKobo: 0n }])) as Record<typeof STATUSES[number], { count: number; totalKobo: bigint }>;
        const byType: Record<string, { count: number; totalKobo: bigint }> = {};
        for (const r of invoicedRows) {
            const st = byStatus[r.status as typeof STATUSES[number]];
            if (st) { st.count += r.count; st.totalKobo += r.totalKobo; }
            if (r.status !== "waived") { const t = (byType[r.type] ??= { count: 0, totalKobo: 0n }); t.count += r.count; t.totalKobo += r.totalKobo; }
        }
        const billed = byStatus.unpaid.totalKobo + byStatus.partial.totalKobo + byStatus.paid.totalKobo;
        const billedCount = byStatus.unpaid.count + byStatus.partial.count + byStatus.paid.count;

        let gross = 0n, applied = 0n, paymentCount = 0;
        const byMethod: Record<string, { count: number; receivedKobo: bigint }> = {};
        for (const r of receivedRows) {
            gross += r.receivedKobo; applied += r.appliedToInvoicesKobo; paymentCount += r.payments;
            const m = (byMethod[r.method] ??= { count: 0, receivedKobo: 0n }); m.count += r.payments; m.receivedKobo += r.receivedKobo;
        }
        const reversedTotal = reversedRows.reduce((a, r) => a + r.amountKobo, 0n), reversedCount = reversedRows.reduce((a, r) => a + r.count, 0);
        const refundedTotal = refundedRows.reduce((a, r) => a + r.amountKobo, 0n), refundedCount = refundedRows.reduce((a, r) => a + r.count, 0);
        const net = gross - reversedTotal - refundedTotal;

        let series: { available: true; granularity: string; segments: Array<{ timeZone: string; points: FinanceSeriesPoint[] }> } | undefined;
        if (query.granularity) {
            const perDay = new Map<string, { received: bigint; reversed: bigint; refunded: bigint }>();
            const slot = (day: string) => perDay.get(day) ?? perDay.set(day, { received: 0n, reversed: 0n, refunded: 0n }).get(day)!;
            for (const r of receivedRows) slot(r.day).received += r.receivedKobo;
            for (const r of reversedRows) slot(r.day).reversed += r.amountKobo;
            for (const r of refundedRows) slot(r.day).refunded += r.amountKobo;
            series = {
                available: true, granularity: query.granularity,
                segments: bucketsFor(period.segments, query.granularity, query.weekStart ?? WEEK_START_DEFAULT).map(({ segment, buckets }) => ({
                    timeZone: segment.timeZone,
                    points: buckets.map(b => {
                        let rc = 0n, rv = 0n, rf = 0n;
                        for (const [day, v] of perDay) if (compareLocalDates(day, b.fromDate) >= 0 && compareLocalDates(day, b.toDate) < 0) { rc += v.received; rv += v.reversed; rf += v.refunded; }
                        return { key: b.key, from: b.fromDate, to: b.toDate, receivedKobo: money(rc), reversedKobo: money(rv), refundedKobo: money(rf), netReceivedKobo: money(rc - rv - rf) };
                    }),
                })),
            };
        }

        const notes: DataQualityNote[] = [{
            code: "FINANCE_DATE_BASIS",
            message: "Days are accounting dates: the journal entry date the ledger and period close use. A manual payment is on the date entered; an online payment is on the UTC date of the provider's timestamp, so one made in the first hour after midnight in Lagos is booked to the previous day.",
        }];

        return {
            period: this.d.analyticsPeriodService.toDto(period),
            scope: { level: grant.scope.level, branchIds: [], branchFilter: null },
            generatedAt: new Date(nowMs).toISOString(),
            dateBasis: "journal_entry_date" as const,
            invoiced: {
                totalKobo: money(billed), count: billedCount,
                byStatus: Object.fromEntries(STATUSES.map(s => [s, { count: byStatus[s].count, totalKobo: money(byStatus[s].totalKobo) }])),
                byType: Object.fromEntries(Object.entries(byType).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, { count: v.count, totalKobo: money(v.totalKobo) }])),
            },
            received: {
                grossKobo: money(gross), paymentCount,
                appliedToInvoicesKobo: money(applied), advanceCreditKobo: money(gross - applied),
                byMethod: Object.fromEntries(Object.entries(byMethod).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, { count: v.count, receivedKobo: money(v.receivedKobo) }])),
            },
            reversals: { totalKobo: money(reversedTotal), count: reversedCount },
            refunds:   { totalKobo: money(refundedTotal), count: refundedCount },
            netReceivedKobo: money(net),
            outstanding: { balanceKobo: money(outstanding.balanceKobo), invoiceCount: outstanding.count, asOf: new Date(nowMs).toISOString() },
            collectionRate: { ...metric(pct(cohort.collectedKobo, cohort.invoicedKobo), cohort.invoicedKobo === 0n ? "nothing_invoiced" : undefined), invoicedKobo: money(cohort.invoicedKobo), collectedKobo: money(cohort.collectedKobo) },
            ...(series ? { series } : {}),
            dataQuality: notes,
            definition: "Received is money from payments confirmed in the period; reversals and refunds are taken off on the day they are posted. The collection rate is the share of what was invoiced in the period that has been paid so far. Pending and failed payments are never counted.",
        };
    }
}

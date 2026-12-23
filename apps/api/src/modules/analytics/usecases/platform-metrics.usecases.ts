import type { Access } from "../../../foundation/access.service";
import type { PlatformAnalyticsSettingsService } from "../services/platform-analytics-settings.service";
import type { InstantRange, PlatformMetricsRepository } from "../repositories/platform-metrics.repository";
import {
    SCHOOL_STATUSES, VERIFICATION_STATUSES, LIVE_SUBSCRIPTION_STATUSES, ATTEMPT_METHODS, UNATTRIBUTED_REASONS, EXCEPTION_KINDS, EXCEPTION_RESOLUTIONS,
    type MoneyCount,
} from "../repositories/platform-metrics.repository";
import { sumMoney } from "../domain/kobo-sum";
import { resolvePlatformPeriod, type PlatformPeriod } from "../domain/platform-period";
import { applyCohortThreshold, thresholdSingle } from "../domain/cohort-privacy";
import type { PlatformAnalyticsQueryType } from "../dtos/platform-analytics.dto";

/*
|--------------------------------------------------------------------------
| PLATFORM-OWNED METRICS (R5.2.3 / S3): P-1..P-5 on /overview, /schools and /users. R5.2.4 / S4 adds P-6, P-9, P-10, P-11 on /subscriptions
| (and the P-6 headline on /overview); P-7, P-8 and P-12 are returned as explicit `available:false`.
| PUBLIC database only, one read per figure group. This file and everything it imports has NO tenant dependency: no tenant client,
| no tenant context, no TenantAggregator (a test asserts the imports). Platform-owned sections are complete by construction: they
| carry no coverage or `complete` flag, and no `tenant` section exists in S3 responses.
|
| Snapshot versus flow (6.0): a SNAPSHOT is "now" (`generatedAt`) and ignores the requested period; a FLOW counts rows whose
| timestamp is in the platform-local half-open range [from, to), bucketed in the platform zone. Every figure group says which it is
| (`basis`), and `period.snapshotsIgnorePeriod` is true on every response.
|
| Privacy: counts only. No school id, user id, name, email, schema name or per-school row ever leaves here. Categorical breakdowns of
| SCHOOLS go through the D11 rule (cells of 1..4 schools are merged into `other`, withheld when still below 5; see cohort-privacy).
|
| Audit (D8): exactly one `platform.analytics.read` event per metric request that reached the data, written AFTER the read, with route,
| period and outcome only: never a metric value and never a personal field. The correlation id is NOT passed here: AuditService.log fills
| `requestId` from the existing RequestContext (the same id the caller gets in X-Request-Id), so there is no parallel mechanism. Best-effort, like every AuditService.log outside a
| transaction: a failed write is logged and reported, never fails the request. Limitation: an event can be lost (process stops between
| the read and the write, or the audit write fails), and a request refused for an invalid query (400) or by authorization (401/403)
| is not audited because no metric was read.
|--------------------------------------------------------------------------
*/
export type PlatformRouteKey = "overview" | "schools" | "users" | "subscriptions";

interface AuditLike { log(params: Record<string, unknown>): Promise<void> }
interface Dependencies {
    platformAnalyticsSettingsService: Pick<PlatformAnalyticsSettingsService, "reportingTimeZone">;
    platformMetricsRepository: PlatformMetricsRepository;
    auditService: AuditLike;
}
export interface RequestMeta { ipAddress?: string | undefined; userAgent?: string | undefined }

const range = (b: { startMs: number; endMs: number }): InstantRange => ({ startMs: b.startMs, endMs: b.endMs });
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const money = (m: MoneyCount) => ({ amountKobo: m.amountKobo, invoiceCount: m.count });
const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/* The permission that, together with platform.analytics.view, opens revenue (owner decision D2). */
export const SUBSCRIPTIONS_VIEW_KEY = "platform.subscriptions.view";

/** The bases a client must show next to every money figure. Fixed strings: the label cannot be dropped by a UI. */
export const SUBSCRIPTION_BASIS = {
    cashCollected: "cash_gross_refunds_not_modelled",
    billed: "invoice_value",
    methodSplit: "per_invoice_best_effort_unattributed_reported",
} as const;

export class PlatformMetricsUseCases {
    constructor(private readonly d: Dependencies) {}

    overview(access: Access, q: PlatformAnalyticsQueryType, meta: RequestMeta = {}, nowMs: number = Date.now()) {
        return this.run("overview", access, q, meta, nowMs, false, async () => {
            const s = await this.d.platformMetricsRepository.schoolSnapshot();
            const u = await this.d.platformMetricsRepository.userSnapshot();
            return {
                schools: {
                    basis: "snapshot" as const,
                    total: s.total,
                    byStatus: applyCohortThreshold(SCHOOL_STATUSES.map(k => ({ key: k, count: s.byStatus[k] }))),
                    notProvisioned: thresholdSingle(s.notProvisioned),
                },
                identities: { basis: "snapshot" as const, total: u.total },
                // S4 headline: P-6 counts only (no money). Visible to a caller who may also see revenue areas (D2); otherwise an explicit permission_missing.
                subscriptions: access.can(SUBSCRIPTIONS_VIEW_KEY)
                    ? await this.subscriptionHeadline()
                    : { available: false as const, reason: "permission_missing" as const },
            };
        });
    }

    private async subscriptionHeadline() {
        const d = await this.d.platformMetricsRepository.subscriptionDistribution();
        return {
            available: true as const,
            basis: "snapshot" as const,
            total: d.total,
            byStatus: applyCohortThreshold(LIVE_SUBSCRIPTION_STATUSES.map(k => ({ key: k, count: d.byStatus[k] }))),
        };
    }

    schools(access: Access, q: PlatformAnalyticsQueryType, meta: RequestMeta = {}, nowMs: number = Date.now()) {
        return this.run("schools", access, q, meta, nowMs, true, async (p) => {
            const s = await this.d.platformMetricsRepository.schoolSnapshot();
            const regs = await this.d.platformMetricsRepository.schoolRegistrations(p.buckets.map(range));
            return {
                snapshot: {
                    basis: "snapshot" as const,
                    total: s.total,
                    byStatus: applyCohortThreshold(SCHOOL_STATUSES.map(k => ({ key: k, count: s.byStatus[k] }))),
                    notProvisioned: thresholdSingle(s.notProvisioned),
                    limitations: ["includes_pending_schools", "deactivated_expected_zero_under_predicate", "platform_created_not_distinguishable"],
                },
                registrations: {
                    basis: "flow" as const,
                    total: { created: sum(regs.map(r => r.created)), stillPresent: sum(regs.map(r => r.stillPresent)) },
                    points: p.buckets.map((b, i) => ({ key: b.key, from: b.fromDate, to: b.toDate, created: regs[i].created, stillPresent: regs[i].stillPresent })),
                    limitations: ["created_includes_later_released", "platform_created_schools_included"],
                },
                verification: {
                    basis: "snapshot" as const,
                    total: s.total,
                    byStatus: applyCohortThreshold(VERIFICATION_STATUSES.map(k => ({ key: k, count: s.byVerification[k] }))),
                    conversionRate: { available: false as const, reason: "deferred" as const },
                    timeToVerify:   { available: false as const, reason: "deferred" as const },
                    limitations: ["no_transition_history", "platform_created_schools_verified_at_creation"],
                },
            };
        });
    }

    users(access: Access, q: PlatformAnalyticsQueryType, meta: RequestMeta = {}, nowMs: number = Date.now()) {
        return this.run("users", access, q, meta, nowMs, true, async (p) => {
            const u = await this.d.platformMetricsRepository.userSnapshot();
            const fresh = await this.d.platformMetricsRepository.newIdentities(p.buckets.map(range));
            return {
                identities: {
                    snapshot: {
                        basis: "snapshot" as const,
                        total: u.total,
                        byEmailVerification: { verified: u.emailVerified, unverified: u.emailUnverified },
                        byActive: { active: u.active, inactive: u.inactive },
                        platformMembers: u.platformMembers,
                        linkedToSchool: u.linkedToSchool,
                    },
                    newIdentities: {
                        basis: "flow" as const,
                        total: sum(fresh),
                        points: p.buckets.map((b, i) => ({ key: b.key, from: b.fromDate, to: b.toDate, count: fresh[i] })),
                    },
                    limitations: ["identities_are_global_not_memberships", "not_students_staff_or_guardians", "unconfirmed_registrations_are_deleted_after_a_delay", "platform_members_reported_separately"],
                },
            };
        });
    }

    /*
    | GET /platform/analytics/subscriptions: P-6, P-9, P-10, P-11 (public database only). The route guard already required BOTH
    | platform.analytics.view and platform.subscriptions.view (D2). P-7 (trials), P-8 (lifecycle trends) and P-12 (MRR, ARR, churn,
    | retention) are explicit `available:false`: nothing is computed, estimated or zero-filled for them.
    | Cash (P-9) is the invoice table's amountPaidKobo, once per invoice; the method split never changes it; exception amounts (P-11) are
    | never added to P-9 or P-10. Every money figure is a kobo STRING and the `basis` block names what it is.
    */
    subscriptions(access: Access, q: PlatformAnalyticsQueryType, meta: RequestMeta = {}, nowMs: number = Date.now()) {
        return this.run("subscriptions", access, q, meta, nowMs, true, async (p) => {
            const r = this.d.platformMetricsRepository;
            const ranges = p.buckets.map(range);
            const dist = await r.subscriptionDistribution();
            const cash = await r.cashCollected(ranges);
            const billed = await r.billed(ranges);
            const exc = await r.exceptions({ startMs: p.startMs, endMs: p.endMs });

            const cashTotal = sumMoney(cash.map(c => c.total));
            const methodTotals = Object.fromEntries(ATTEMPT_METHODS.map(m => [camel(m), money(sumMoney(cash.map(c => c.byMethod[m])))]));
            const reasonTotals = Object.fromEntries(UNATTRIBUTED_REASONS.map(k => [k, money(sumMoney(cash.map(c => c.unattributed[k])))]));
            const unattributedTotal = sumMoney(cash.flatMap(c => UNATTRIBUTED_REASONS.map(k => c.unattributed[k])));
            const total = (xs: MoneyCount[]) => sumMoney(xs);
            const sumKinds = (rec: Record<string, MoneyCount>) => total(Object.values(rec));

            return {
                basis: SUBSCRIPTION_BASIS,
                distribution: {
                    basis: "snapshot" as const,
                    total: dist.total,
                    byPlan: applyCohortThreshold(dist.byPlan.map(x => ({ key: x.plan, count: x.schools }))),
                    byStatus: applyCohortThreshold(LIVE_SUBSCRIPTION_STATUSES.map(k => ({ key: k, count: dist.byStatus[k] }))),
                    limitations: ["one_latest_live_subscription_per_school", "released_schools_excluded", "custom_plans_folded_into_custom", "only_active_and_past_due_are_ever_written"],
                },
                cashCollected: {
                    basis: "flow" as const,
                    cashCollectedKobo: cashTotal.amountKobo,
                    invoiceCount: cashTotal.count,
                    byMethod: methodTotals,
                    unattributed: { amountKobo: unattributedTotal.amountKobo, invoiceCount: unattributedTotal.count, byReason: reasonTotals },
                    points: p.buckets.map((b, i) => ({ key: b.key, from: b.fromDate, to: b.toDate, cashCollectedKobo: cash[i].total.amountKobo, invoiceCount: cash[i].total.count })),
                    limitations: [
                        "gross_of_unrecorded_provider_refunds", "paid_at_is_confirmation_time_in_our_system", "manual_payments_dated_by_staff_confirmation",
                        "released_schools_included", "zero_value_invoices_excluded", "not_a_provider_settlement_reconciliation", "no_journal_to_reconcile_to",
                    ],
                },
                billed: {
                    basis: "flow" as const,
                    billedKobo: sumMoney(billed.map(b => b.billed)).amountKobo,
                    voidedKobo: sumMoney(billed.map(b => b.voided)).amountKobo,
                    uncollectibleKobo: sumMoney(billed.map(b => b.uncollectible)).amountKobo,
                    invoiceCount: sumMoney(billed.map(b => b.billed)).count,
                    points: p.buckets.map((b, i) => ({ key: b.key, from: b.fromDate, to: b.toDate, billedKobo: billed[i].billed.amountKobo, voidedKobo: billed[i].voided.amountKobo, uncollectibleKobo: billed[i].uncollectible.amountKobo })),
                    limitations: ["invoice_value_not_revenue", "uncollectible_is_part_of_billed", "voided_is_not_part_of_billed", "reissued_invoices_appear_as_void_plus_new", "zero_value_invoices_excluded"],
                },
                exceptions: {
                    open: { basis: "snapshot" as const, count: sumKinds(exc.open).count, amountKobo: sumKinds(exc.open).amountKobo, byKind: Object.fromEntries(EXCEPTION_KINDS.map(k => [k, { count: exc.open[k].count, amountKobo: exc.open[k].amountKobo }])) },
                    created: { basis: "flow" as const, count: sumKinds(exc.created).count, amountKobo: sumKinds(exc.created).amountKobo, byKind: Object.fromEntries(EXCEPTION_KINDS.map(k => [k, { count: exc.created[k].count, amountKobo: exc.created[k].amountKobo }])) },
                    resolved: { basis: "flow" as const, count: sumKinds(exc.resolved).count, amountKobo: sumKinds(exc.resolved).amountKobo, byResolution: Object.fromEntries(EXCEPTION_RESOLUTIONS.map(k => [k, { count: exc.resolved[k].count, amountKobo: exc.resolved[k].amountKobo }])) },
                    limitations: ["captured_not_applied_never_in_cash_or_billed", "refunded_is_a_staff_statement_not_a_ledger_event", "may_describe_money_also_counted_in_cash_after_manual_payment_never_add"],
                },
                trials:                  { available: false as const, reason: "no_source_data" as const },
                lifecycleTrends:         { available: false as const, reason: "deferred" as const },
                recurringRevenueMetrics: { available: false as const, reason: "deferred" as const },
            };
        });
    }

    private async run<T>(route: PlatformRouteKey, access: Access, q: PlatformAnalyticsQueryType, meta: RequestMeta, nowMs: number, withBuckets: boolean, build: (p: PlatformPeriod) => Promise<T>) {
        const tz = await this.d.platformAnalyticsSettingsService.reportingTimeZone();
        const period = resolvePlatformPeriod(q, tz.effective, nowMs, withBuckets);        // invalid query: 400 here, before any metric read and unaudited
        let outcome: "success" | "error" = "error"; let errorCode: string | undefined;
        try {
            const platform = await build(period);
            outcome = "success";
            return {
                generatedAt: new Date(nowMs).toISOString(),
                period: { from: period.from, to: period.to, granularity: period.granularity, weekStart: period.weekStart, timezone: tz.effective, timezoneSource: tz.source, snapshotsIgnorePeriod: true as const },
                platform,
            };
        } catch (e) {
            errorCode = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "UNEXPECTED";
            throw e;
        } finally {
            await this.audit(route, access, period, tz.effective, outcome, errorCode, meta);
        }
    }

    private async audit(route: PlatformRouteKey, access: Access, p: PlatformPeriod, timezone: string, outcome: "success" | "error", errorCode: string | undefined, meta: RequestMeta) {
        try {
            await this.d.auditService.log({
                userId: access.userId, schoolId: null, action: "platform.analytics.read", entity: "PlatformAnalytics", entityId: null, module: "analytics",
                ipAddress: meta.ipAddress, userAgent: meta.userAgent,
                newValue: { route, period: { from: p.from, to: p.to, granularity: p.granularity, weekStart: p.weekStart, timezone }, snapshotsIgnorePeriod: true, outcome, ...(errorCode ? { errorCode } : {}) },
            });
        } catch { /* best-effort: the audit write must never turn a metric read into a failure */ }
    }
}

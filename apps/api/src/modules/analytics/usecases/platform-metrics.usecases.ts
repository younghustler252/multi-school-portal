import type { Access } from "../../../foundation/access.service";
import type { PlatformAnalyticsSettingsService } from "../services/platform-analytics-settings.service";
import type { InstantRange, PlatformMetricsRepository } from "../repositories/platform-metrics.repository";
import { SCHOOL_STATUSES, VERIFICATION_STATUSES } from "../repositories/platform-metrics.repository";
import { resolvePlatformPeriod, type PlatformPeriod } from "../domain/platform-period";
import { applyCohortThreshold, thresholdSingle } from "../domain/cohort-privacy";
import type { PlatformAnalyticsQueryType } from "../dtos/platform-analytics.dto";

/*
|--------------------------------------------------------------------------
| PLATFORM-OWNED METRICS (R5.2.3 / S3): P-1..P-5 on /overview, /schools and /users.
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
export type PlatformRouteKey = "overview" | "schools" | "users";

interface AuditLike { log(params: Record<string, unknown>): Promise<void> }
interface Dependencies {
    platformAnalyticsSettingsService: Pick<PlatformAnalyticsSettingsService, "reportingTimeZone">;
    platformMetricsRepository: PlatformMetricsRepository;
    auditService: AuditLike;
}
export interface RequestMeta { ipAddress?: string | undefined; userAgent?: string | undefined }

const range = (b: { startMs: number; endMs: number }): InstantRange => ({ startMs: b.startMs, endMs: b.endMs });
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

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
                // P-6 (plan and subscription distribution) is deferred entirely to S4 (owner decision, Issue #152): nothing is computed or guessed here.
                subscriptions: { available: false as const, reason: "not_released" as const },
            };
        });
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

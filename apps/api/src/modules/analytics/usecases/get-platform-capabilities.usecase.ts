import type { Access, Scope } from "../../../foundation/access.service";
import { PlatformAnalyticsSettingsService, PlatformReportingTimeZone } from "../services/platform-analytics-settings.service";

/*
| GET /platform/analytics/capabilities (R5.2.1 / S1): AVAILABILITY METADATA ONLY. It says what the platform analytics API offers this
| person and why something is not offered, so a console never links to a screen that does not exist. It returns NO metric value, count,
| total, amount, school, tenant or person data, and it reads no school database. The only data it reads is the platform reporting
| time zone (PlatformSettings.defaultTimezone, with the Africa/Lagos fallback).
|
| The platform reason vocabulary is CLOSED and separate from the school one (R5.1's AvailabilityReason is unchanged):
|   permission_missing  the person lacks a permission the area needs (revenue also needs platform.subscriptions.view, owner decision D2)
|   not_released        the area is planned but its endpoint is not built yet
|   deferred            the owner deferred it: no defensible definition yet (lifecycle trends, MRR/ARR/churn, engagement, distinct people)
|   no_source_data      the source data to compute it does not exist (trials: no trial is ever created)
| `not_requested` is NOT a capabilities reason; it is reserved for a later request-specific metric response (for example a tenant
| section that was not asked for with include=tenant).
|
| S1 released nothing. S3 (R5.2.3) releases overview, schools and users (the platform-owned metrics); S6.4 releases `tenant` (GET /platform/analytics/tenant, the persisted aggregate read model); S4 (R5.2.4) releases subscriptions and revenue (both
| behind platform.subscriptions.view, D2); every other area stays available:false. A later slice that ships an endpoint must change RELEASED here on purpose (and its tests); no area
| becomes available by accident.
*/
export const PLATFORM_AVAILABILITY_REASONS = ["permission_missing", "not_released", "deferred", "no_source_data"] as const;
export type PlatformAvailabilityReason = typeof PLATFORM_AVAILABILITY_REASONS[number];
export interface PlatformAreaAvailability { available: boolean; reason: PlatformAvailabilityReason | null }

export const PLATFORM_AREA_KEYS = [
    "overview", "schools", "users", "subscriptions", "revenue", "tenant",
    "trials", "lifecycleTrends", "mrrArrChurn", "engagement", "distinctPeople",
] as const;
export type PlatformAreaKey = typeof PLATFORM_AREA_KEYS[number];

/** Areas whose endpoint exists. S3: the platform-owned metric routes. S4: GET /platform/analytics/subscriptions serves both `subscriptions` and `revenue`. */
const RELEASED: ReadonlySet<PlatformAreaKey> = new Set<PlatformAreaKey>(["overview", "schools", "users", "subscriptions", "revenue", "tenant"]);
/** `subscriptions` and `revenue` also need platform.subscriptions.view (D2). Every other planned area is "not_released" in S1. */
const NEEDS_SUBSCRIPTIONS_VIEW: ReadonlySet<PlatformAreaKey> = new Set<PlatformAreaKey>(["subscriptions", "revenue"]);
/** Permanently not offered for now, with the reason from the R5.2 preparation report (P-7 trials; P-8, P-12, T-5, T-6 deferred). */
const FIXED: Readonly<Partial<Record<PlatformAreaKey, PlatformAvailabilityReason>>> = {
    trials: "no_source_data", lifecycleTrends: "deferred", mrrArrChurn: "deferred", engagement: "deferred", distinctPeople: "deferred",
};

export interface PlatformCapabilitiesData {
    generatedAt: string;
    timezone:    PlatformReportingTimeZone;
    permissions: { view: Scope | null; subscriptionsView: Scope | null };
    areas:       Record<PlatformAreaKey, PlatformAreaAvailability>;
}

interface Dependencies { platformAnalyticsSettingsService: PlatformAnalyticsSettingsService }

export class GetPlatformAnalyticsCapabilitiesUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(access: Access, nowMs: number = Date.now()): Promise<PlatformCapabilitiesData> {
        const timezone = await this.d.platformAnalyticsSettingsService.reportingTimeZone();
        const scopeOrNull = (key: string): Scope | null => (access.can(key) ? access.scopeOf(key) : null);
        const hasSubscriptions = access.can("platform.subscriptions.view");

        const areas = {} as Record<PlatformAreaKey, PlatformAreaAvailability>;
        for (const key of PLATFORM_AREA_KEYS) {
            const fixed = FIXED[key];
            if (fixed)                                                          areas[key] = { available: false, reason: fixed };
            else if (NEEDS_SUBSCRIPTIONS_VIEW.has(key) && !hasSubscriptions)    areas[key] = { available: false, reason: "permission_missing" };
            else if (RELEASED.has(key))                                         areas[key] = { available: true, reason: null };
            else                                                                areas[key] = { available: false, reason: "not_released" };
        }

        return {
            generatedAt: new Date(nowMs).toISOString(),
            timezone,
            permissions: { view: scopeOrNull("platform.analytics.view"), subscriptionsView: scopeOrNull("platform.subscriptions.view") },
            areas,
        };
    }
}

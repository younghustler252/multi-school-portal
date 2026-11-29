import type { Access, Scope } from "../../../foundation/access.service";
import { AnalyticsEntitlementsService, AnalyticsEntitlements } from "../services/analytics-entitlements.service";
import { SchoolTimeZoneService } from "../services/school-timezone.service";
import { AREA_RULES, AnalyticsArea } from "../services/analytics-access.service";
import { MAX_BUCKETS } from "../domain/reporting-period";
import { localDateAt, toIso, WeekStart } from "../domain/time-zone";

/*
| GET /analytics/capabilities: what this person can open for this school, so the web app can show, hide or upsell
| each screen without guessing. It is NOT gated by the plan (a school without analytics still gets an answer that says so).
| `/users/me/permissions` is unchanged; this endpoint carries the analytics-specific entitlements and limits.
*/
interface Dependencies { analyticsEntitlementsService: AnalyticsEntitlementsService; schoolTimeZoneService: SchoolTimeZoneService }

export const WEEK_START_DEFAULT: WeekStart = "monday";
export type AvailabilityReason = "permission_missing" | "plan_not_included" | "no_source_data" | "not_released" | null;

/** Areas whose endpoints exist. An area the person may use but that is not built yet is "not_released", so the web app never links to a missing screen. */
export const RELEASED_AREAS: ReadonlySet<AnalyticsArea> = new Set<AnalyticsArea>(["overview", "students", "enrolments", "staff", "attendance", "attendance_advanced", "academics", "finance", "export"]);
export interface AreaAvailability { available: boolean; reason: AvailabilityReason }

export interface CapabilitiesData {
    timezone:     { current: string; segments: Array<{ timeZone: string; effectiveFrom: string | null }> };
    today:        string;
    weekStart:    WeekStart;
    entitlements: AnalyticsEntitlements;
    limits:       { lookbackDays: number | null; maxDateRangeDays: number | null; maxExportRows: number | null; maxBuckets: number };
    permissions:  { view: Scope | null; financeView: Scope | null; export: Scope | null };
    areas:        Record<AnalyticsArea | "admissions", AreaAvailability>;
}

const AREAS = Object.keys(AREA_RULES) as AnalyticsArea[];

export class GetAnalyticsCapabilitiesUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(access: Access, schoolId: string, nowMs: number = Date.now()): Promise<CapabilitiesData> {
        const [entitlements, zones] = await Promise.all([this.d.analyticsEntitlementsService.resolve(schoolId), this.d.schoolTimeZoneService.context(schoolId)]);

        const areas = {} as CapabilitiesData["areas"];
        for (const area of AREAS) {
            const rule = AREA_RULES[area];
            if (!access.can(rule.permission) || access.scopeOf(rule.permission) === "OWN") areas[area] = { available: false, reason: "permission_missing" };
            else if (!rule.entitled(entitlements))                                         areas[area] = { available: false, reason: "plan_not_included" };
            else if (!RELEASED_AREAS.has(area))                                            areas[area] = { available: false, reason: "not_released" };
            else                                                                           areas[area] = { available: true,  reason: null };
        }
        areas.admissions = { available: false, reason: "no_source_data" };       // the platform has no applicant data; never approximated

        const scopeOrNull = (key: string): Scope | null => (access.can(key) ? access.scopeOf(key) : null);
        const today = localDateAt(nowMs, zones.current);

        return {
            timezone: { current: zones.current, segments: zones.rules.map(r => ({ timeZone: r.timeZone, effectiveFrom: r.effectiveFromMs > 0 ? toIso(r.effectiveFromMs) : null })) },
            today,
            weekStart: WEEK_START_DEFAULT,
            entitlements,
            limits: { lookbackDays: entitlements.lookbackDays, maxDateRangeDays: entitlements.maxRangeDays, maxExportRows: entitlements.maxExportRows, maxBuckets: MAX_BUCKETS },
            permissions: { view: scopeOrNull("analytics.view"), financeView: scopeOrNull("analytics.finance.view"), export: scopeOrNull("analytics.export") },
            areas,
        };
    }
}

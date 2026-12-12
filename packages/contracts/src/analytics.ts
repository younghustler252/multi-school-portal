import { z } from "zod";
import type { Scope } from "./me-permissions";

/*
| ANALYTICS (school realm, /analytics on the school's host).
|
| Dates are school-local calendar days, YYYY-MM-DD. A range is [from, to): `from` is the first day, `to` is the day AFTER the last.
| The school's own IANA time zone decides the day boundaries; the viewer's device zone never does.
| Omit both `from` and `to` for the month so far. Give both or neither.
| The server rejects a range before running any query when it breaks the plan's limits (see AnalyticsCapabilities.limits).
| Never send a school id: the school is the one the host resolves. A branch id only narrows what you may already see.
*/
const isLocalDate = (v: string): boolean => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
};
const localDate = z.string().refine(isLocalDate, { message: "Must be a real date written YYYY-MM-DD" });

export const AnalyticsRangeRequest = z.object({
    from:        localDate.optional(),
    to:          localDate.optional(),
    granularity: z.enum(["day", "week", "month"]).optional(),
    weekStart:   z.enum(["monday", "sunday", "saturday"]).optional(),
    branchId:    z.string().uuid().optional(),
});
export type AnalyticsRangeInput = z.infer<typeof AnalyticsRangeRequest>;

export type AnalyticsArea = "overview" | "students" | "staff" | "attendance" | "attendance_advanced" | "academics" | "finance" | "export";
export type AnalyticsAvailabilityReason = "permission_missing" | "plan_not_included" | "no_source_data" | "not_released" | null;

/** GET /analytics/capabilities */
export interface AnalyticsCapabilities {
    timezone: { current: string; segments: Array<{ timeZone: string; effectiveFrom: string | null }> };
    /** The school's local date now. Use it, not the device clock, to build date pickers. */
    today: string;
    weekStart: "monday" | "sunday" | "saturday";
    entitlements: {
        basic: boolean; advanced: boolean; attendance: boolean; academic: boolean; finance: boolean; exports: boolean;
        /** Days back a report may start / longest range / most export rows. null = unlimited, 0 = not available. */
        lookbackDays: number | null; maxRangeDays: number | null; maxExportRows: number | null;
    };
    limits: { lookbackDays: number | null; maxDateRangeDays: number | null; maxExportRows: number | null; maxBuckets: number };
    permissions: { view: Scope | null; financeView: Scope | null; export: Scope | null };
    /** Show, hide or upsell each screen from this. `reason` says why a screen is unavailable. */
    areas: Record<AnalyticsArea | "admissions", { available: boolean; reason: AnalyticsAvailabilityReason }>;
}

/** What every report response carries about its period (added with the report endpoints). */
export interface AnalyticsPeriod {
    from: string; to: string; timezone: string;
    /** One entry per time zone the school used during the range (usually one). Each segment is reported separately. */
    segments: Array<{ timeZone: string; fromDate: string; toDate: string; utcFrom: string; utcTo: string; boundaryAdjusted: boolean }>;
}

/** A metric the source cannot supply is `available: false` with a reason, never a made-up zero. */
export interface AnalyticsMetric<T = number> { value: T | null; available: boolean; reason?: string }

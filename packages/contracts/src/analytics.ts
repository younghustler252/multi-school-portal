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

export type AnalyticsArea = "overview" | "students" | "enrolments" | "staff" | "attendance" | "attendance_advanced" | "academics" | "finance" | "export";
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

/** What every report response carries about its period. */
export interface AnalyticsPeriod {
    from: string; to: string;
    /** The school's CURRENT zone; `today` is the school's local date now. */
    timezone: string; today: string;
    /** One entry per time zone the school used during the range (usually one). Each segment is reported separately; segments tile time exactly. */
    segments: Array<{ timeZone: string; fromDate: string; toDate: string; utcFrom: string; utcTo: string; boundaryAdjusted: boolean }>;
}

/** A metric the source cannot supply is `available: false` with a reason, never a made-up zero. A real zero is `{ value: 0, available: true }`. */
export interface AnalyticsMetric { value: number | null; available: boolean; reason?: string }

/** This period against the one of the same length just before it. `changePct` is null when the previous value was 0 (no baseline). */
export interface AnalyticsComparison {
    current: number | null; previous: number | null; delta: number | null; changePct: number | null;
    previousAvailable: boolean;
    /** Why there is no previous figure, e.g. "beyond_plan_lookback" (the previous period is older than the plan allows). */
    previousReason?: string;
    previousPeriod: { from: string; to: string };
}

export type AnalyticsGranularity = "day" | "week" | "month";
export interface AnalyticsSeriesPoint { key: string; from: string; to: string; value: number | null }
/** Present only when `granularity` was requested (an advanced feature: refused with FEATURE_NOT_AVAILABLE on plans without it). One entry per time zone segment. */
export type AnalyticsSeries =
    | { available: true; granularity: AnalyticsGranularity; segments: Array<{ timeZone: string; points: AnalyticsSeriesPoint[] }> }
    | { available: false; reason: string };

export interface AnalyticsBranchRow { branchId: string; name: string | null; value: number | null }

export type AnalyticsDataQualityCode =
    | "ENROLMENT_RECORDED_NOT_ADMISSION" | "ENROLMENT_BULK_RECORDING_DETECTED" | "ENROLMENT_STATUS_HAS_NO_HISTORY" | "ENROLMENT_RESULT_TRUNCATED"
    | "STAFF_JOIN_DATE_MISSING" | "ATTENDANCE_WITHOUT_CLASS" | "PREVIOUS_PERIOD_UNAVAILABLE"
    | "ACADEMICS_UNPUBLISHED_SHEETS_EXCLUDED" | "ACADEMICS_PASS_UNKNOWN" | "ACADEMICS_TREND_LIMITED_BY_PLAN" | "FINANCE_DATE_BASIS";
/** Honest limits of a figure. Show them next to the number they qualify. */
export interface AnalyticsDataQualityNote { code: AnalyticsDataQualityCode; message: string; details?: Record<string, unknown> }

/** Fields every report carries. */
export interface AnalyticsReportBase {
    period: AnalyticsPeriod;
    /** What the caller may see (never taken from the request) and the branch filter actually applied (null = none). */
    scope: { level: "ALL" | "BRANCH" | "ASSIGNED"; branchIds: string[]; branchFilter: string[] | null };
    generatedAt: string;
}

/** GET /analytics/students: a snapshot of now (the period does not change headcounts). */
export interface AnalyticsStudentsReport extends AnalyticsReportBase {
    asOf: string;
    headcount: { active: AnalyticsMetric; inactive: AnalyticsMetric; graduated: AnalyticsMetric };
    byBranch: AnalyticsBranchRow[];
    definition: string;
}

/**
 * GET /analytics/enrolments. RECORDED enrolment data, not a definitive admission or historical headcount:
 * `isDefinitiveAdmissionFigure` is always false. See `dataQuality` for what each figure can and cannot tell you.
 */
export interface AnalyticsEnrolmentsReport extends AnalyticsReportBase {
    basis: "first_recorded_enrolment";
    isDefinitiveAdmissionFigure: false;
    newEnrolments: AnalyticsComparison;
    currentTerm: { term: { id: string; name: string; session: string | null }; byStatus: { active: number; withdrawn: number; transferred: number; completed: number }; total: number } | { available: false; reason: string };
    series?: AnalyticsSeries;
    dataQuality: AnalyticsDataQualityNote[];
}

/** GET /analytics/staff */
export interface AnalyticsStaffReport extends AnalyticsReportBase {
    asOf: string;
    headcount: { active: AnalyticsMetric };
    newStaff: AnalyticsComparison;
    exitedInPeriod: AnalyticsMetric;
    byBranch: AnalyticsBranchRow[];
    series?: AnalyticsSeries;
    dataQuality: AnalyticsDataQualityNote[];
    definition: string;
}

/** GET /analytics/attendance. `rate` and `byBranch[].value` are percentages (excused marks are left out, as in the attendance module). */
export interface AnalyticsAttendanceReport extends AnalyticsReportBase {
    summary: { present: number; late: number; absent: number; excused: number; daysMarked: number; timesPresent: number; rate: number | null; lowAttendance: boolean };
    rate: AnalyticsComparison;
    byBranch?: AnalyticsBranchRow[];
    series?: AnalyticsSeries;
    dataQuality: AnalyticsDataQualityNote[];
    definition: string;
}

export interface AnalyticsSection<T> { available: boolean; reason?: string; metrics?: T }

/** GET /analytics/overview. Each section is shown only when the caller holds that module's permission; otherwise `available: false`. */
export interface AnalyticsOverviewReport extends AnalyticsReportBase {
    sections: {
        students:   AnalyticsSection<{ activeStudents: AnalyticsMetric; newEnrolments: AnalyticsComparison }>;
        staff:      AnalyticsSection<{ activeStaff: AnalyticsMetric; newStaff: AnalyticsComparison }>;
        attendance: AnalyticsSection<{ rate: AnalyticsComparison; daysMarked: AnalyticsMetric }>;
        /** NOT RELEASED in R5.1 Part 2: always `{ available: false, reason: "not_released" }`. No existing permission governs who may see a school's user accounts, so it is an owner decision, not a guess. */
        accounts:   AnalyticsSection<never>;
    };
}

// ── Part 3: academics, finance and exports ──────────────────────────────────────────────────────────────

/** GET /analytics/academics: one TERM (the school's academic calendar), not a date range. Omit `termId` for the current term. */
export const AnalyticsAcademicsRequest = z.object({
    termId:    z.string().uuid().optional(),
    branchId:  z.string().uuid().optional(),
    classId:   z.string().uuid().optional(),
    subjectId: z.string().uuid().optional(),
});
export type AnalyticsAcademicsInput = z.infer<typeof AnalyticsAcademicsRequest>;

export interface AnalyticsTerm { id: string; name: string; session: string | null; startDate: string; endDate: string; isCurrent: boolean }
export interface AnalyticsAcademicRow { id: string; name: string; branch?: { id: string; name: string | null } | null; average: AnalyticsMetric; passRate: AnalyticsMetric; gradedCount: number }

/** Only published or locked mark sheets count; `overall.sheetsNotPublished` says how many are left out. A pass is decided by the grading scale frozen on each sheet. */
export interface AnalyticsAcademicsReport {
    scope: { level: "ALL" | "BRANCH" | "ASSIGNED"; branchIds: string[]; branchFilter: string[] | null };
    generatedAt: string;
    /** null when the school has no current term (and none was asked for). */
    term: AnalyticsTerm | null;
    status?: { available: false; reason: string };
    filters?: { classId: string | null; subjectId: string | null };
    overall: { average: AnalyticsMetric; passRate: AnalyticsMetric; gradedCount: AnalyticsMetric; sheetsNotPublished: number } | null;
    byClass: AnalyticsAcademicRow[];
    bySubject: AnalyticsAcademicRow[];
    /** Average per term, oldest first. Terms older than the plan's history are left out and a data-quality note says so. */
    trend: Array<{ term: AnalyticsTerm; average: AnalyticsMetric; gradedCount: number }>;
    dataQuality: AnalyticsDataQualityNote[];
    definition?: string;
}

/** GET /analytics/finance. School-wide only: a branch filter is refused (the query is strict). All money is whole kobo as digit strings. */
export const AnalyticsFinanceRequest = z.object({
    from: localDate.optional(), to: localDate.optional(),
    granularity: z.enum(["day", "week", "month"]).optional(), weekStart: z.enum(["monday", "sunday", "saturday"]).optional(),
}).strict();
export type AnalyticsFinanceInput = z.infer<typeof AnalyticsFinanceRequest>;

export interface AnalyticsKoboCount { count: number; totalKobo: string }
export interface AnalyticsFinanceReport {
    period: AnalyticsPeriod;
    scope: { level: "ALL"; branchIds: string[]; branchFilter: null };
    generatedAt: string;
    /** What a "day" means here: the accounting (journal entry) date, a plain calendar date. */
    dateBasis: "journal_entry_date";
    invoiced: { totalKobo: string; count: number; byStatus: Record<"unpaid" | "partial" | "paid" | "waived", AnalyticsKoboCount>; byType: Record<string, AnalyticsKoboCount> };
    received: { grossKobo: string; paymentCount: number; byMethod: Record<string, { count: number; receivedKobo: string }> };
    reversals: AnalyticsKoboCount;
    refunds: AnalyticsKoboCount;
    /** received - reversals - refunds, each on the day it was posted. */
    netReceivedKobo: string;
    /** A snapshot of open invoices right now. */
    outstanding: { balanceKobo: string; invoiceCount: number; asOf: string };
    /** Of the invoices issued in the period, the share paid against them so far (null when nothing was invoiced). */
    collectionRate: AnalyticsMetric & { invoicedKobo: string; collectedKobo: string };
    series?: { available: true; granularity: AnalyticsGranularity; segments: Array<{ timeZone: string; points: Array<{ key: string; from: string; to: string; receivedKobo: string; reversedKobo: string; refundedKobo: string; netReceivedKobo: string }> }> };
    dataQuality: AnalyticsDataQualityNote[];
    definition: string;
}

/**
 * GET /analytics/exports/:key  -> a CSV file (not the usual JSON envelope), with headers
 * `Content-Disposition`, `X-Analytics-Generated-At`, `X-Analytics-Period`, `X-Analytics-Rows` and (when the report has one) `X-Analytics-Time-Zone`.
 * Needs the export permission and plan entitlement AND the access of the report it exports. Refused, never cut short, above the plan's row limit
 * (ANALYTICS_EXPORT_ROWS_EXCEEDED). Trend exports default to monthly grouping.
 */
export const ANALYTICS_EXPORT_KEYS = ["enrolments-trend", "staff-trend", "attendance-trend", "attendance-by-branch", "academics-by-class", "academics-by-subject", "finance-collections", "finance-summary"] as const;
export type AnalyticsExportKey = typeof ANALYTICS_EXPORT_KEYS[number];
export const AnalyticsExportRequest = z.object({
    from: localDate.optional(), to: localDate.optional(),
    granularity: z.enum(["day", "week", "month"]).optional(), weekStart: z.enum(["monday", "sunday", "saturday"]).optional(),
    branchId: z.string().uuid().optional(), termId: z.string().uuid().optional(), classId: z.string().uuid().optional(), subjectId: z.string().uuid().optional(),
});
export type AnalyticsExportInput = z.infer<typeof AnalyticsExportRequest>;

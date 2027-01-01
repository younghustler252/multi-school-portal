import { Bucket, RangeLimits, ResolvedRange } from "./reporting-period";
import { addDays, compareLocalDates, daysBetween } from "./time-zone";

/*
| METRIC HELPERS (pure).
| Zero and "not available" are different answers: a school with no new students has 0 new enrolments (available), a metric whose
| source data does not exist is `available: false` with a reason. A ratio with a zero denominator is null, never 0 or NaN.
*/
export interface Metric { value: number | null; available: boolean; reason?: string }
export const metric = (value: number | null, reason?: string): Metric =>
    value === null ? { value: null, available: false, ...(reason ? { reason } : {}) } : { value, available: true };

export interface Comparison {
    current:           number | null;
    previous:          number | null;
    delta:             number | null;          // current - previous
    changePct:         number | null;          // null when the previous period was 0 (no baseline) or unavailable
    previousAvailable: boolean;
    previousReason?:   string;
    previousPeriod:    { from: string; to: string };
}

export const compare = (current: number | null, previous: number | null, previousPeriod: { from: string; to: string }, previousReason?: string): Comparison => {
    const prevOk = previous !== null;
    const delta = current !== null && prevOk ? Math.round((current - previous!) * 10) / 10 : null;
    const changePct = current !== null && prevOk && previous !== 0 ? Math.round(((current - previous!) / previous!) * 1000) / 10 : null;
    return { current, previous, delta, changePct, previousAvailable: prevOk, ...(previousReason ? { previousReason } : {}), previousPeriod };
};

/** The period of the same length immediately before [from, to). */
export const previousPeriodOf = (r: Pick<ResolvedRange, "from" | "to" | "days">): { from: string; to: string } => ({ from: addDays(r.from, -r.days), to: r.from });

/** Can the previous period be shown? It must still be inside the plan's lookback. Never silently shown partly. */
export function previousPeriodAllowed(prev: { from: string }, today: string, limits: RangeLimits): { ok: true } | { ok: false; reason: string } {
    if (limits.lookbackDays === null) return { ok: true };
    const earliest = addDays(today, -limits.lookbackDays);
    return compareLocalDates(prev.from, earliest) < 0 ? { ok: false, reason: "beyond_plan_lookback" } : { ok: true };
}

/** Percentage to one decimal, null when the denominator is 0. */
export const ratioPct = (num: number, den: number): number | null => (den === 0 ? null : Math.round((num / den) * 1000) / 10);

/** Count sorted instants per bucket (buckets are contiguous and sorted). Instants outside every bucket are ignored. */
export function countPerBucket(sortedMs: number[], buckets: Bucket[]): number[] {
    const out: number[] = new Array(buckets.length).fill(0);
    let i = 0;
    buckets.forEach((b, k) => {
        while (i < sortedMs.length && sortedMs[i] < b.startMs) i++;
        let j = i;
        while (j < sortedMs.length && sortedMs[j] < b.endMs) j++;
        out[k] = j - i;
        i = j;
    });
    return out;
}

/** Sum per-day counts (days are YYYY-MM-DD, already grouped by the database) into buckets by date text. */
export function sumDaysPerBucket(days: Array<{ day: string; count: number }>, buckets: Bucket[]): number[] {
    return buckets.map(b => days.reduce((n, d) => (compareLocalDates(d.day, b.fromDate) >= 0 && compareLocalDates(d.day, b.toDate) < 0 ? n + d.count : n), 0));
}

/** Count local dates (YYYY-MM-DD) per bucket by date text. */
export function countDatesPerBucket(dates: string[], buckets: Bucket[]): number[] {
    return buckets.map(b => dates.filter(d => compareLocalDates(d, b.fromDate) >= 0 && compareLocalDates(d, b.toDate) < 0).length);
}

export type DataQualityCode =
    | "ENROLMENT_RECORDED_NOT_ADMISSION"        // new enrolments are counted on the date the first enrolment was RECORDED
    | "ENROLMENT_BULK_RECORDING_DETECTED"       // one day holds most of the period's records (an import or catch-up entry)
    | "ENROLMENT_STATUS_HAS_NO_HISTORY"         // withdrawals and transfers keep no date, so they are reported as of now only
    | "ENROLMENT_RESULT_TRUNCATED"              // too many records to inspect for bulk recording
    | "STAFF_JOIN_DATE_MISSING"                 // active staff with no join date cannot be counted as new
    | "ATTENDANCE_WITHOUT_CLASS"                // old attendance rows with no class cannot be attributed to a branch
    | "PREVIOUS_PERIOD_UNAVAILABLE"
    | "ACADEMICS_UNPUBLISHED_SHEETS_EXCLUDED"    // mark sheets of the term that are not published or locked are in no figure
    | "ACADEMICS_PASS_UNKNOWN"                   // a result whose grade is not in the sheet's frozen scale cannot be classed pass or fail
    | "ACADEMICS_TREND_LIMITED_BY_PLAN"          // earlier terms older than the plan's lookback are left out of the trend
    | "FINANCE_DATE_BASIS";
export interface DataQualityNote { code: DataQualityCode; message: string; details?: Record<string, unknown> }

/**
 * Did one local day hold a large share of the period's recorded enrolments? A bulk import or a catch-up entry stamps every
 * student with the day it was keyed in, so those students are not "new that day". Flag it; never silently adjust the count.
 * `recordedDates` are local dates of each new student's first enrolment.
 */
export function detectBulkRecording(recordedDates: string[], minRecords = 20, share = 0.5): { day: string; count: number; share: number } | null {
    if (recordedDates.length < minRecords) return null;
    const perDay = new Map<string, number>();
    for (const d of recordedDates) perDay.set(d, (perDay.get(d) ?? 0) + 1);
    let best: { day: string; count: number } | null = null;
    for (const [day, count] of perDay) if (!best || count > best.count || (count === best.count && day < best.day)) best = { day, count };
    if (!best || best.count / recordedDates.length < share) return null;
    return { day: best.day, count: best.count, share: Math.round((best.count / recordedDates.length) * 1000) / 1000 };
}

export const rangeDays = daysBetween;

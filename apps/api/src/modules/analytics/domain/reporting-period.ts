import {
    addDays, compareLocalDates, daysBetween, isLocalDate, localDateAt, startOfLocalDayUtc, startOfMonth, startOfNextMonth, startOfWeek, WeekStart,
} from "./time-zone";
import { analyticsErrors } from "./analytics.errors";

/*
|--------------------------------------------------------------------------
| REPORTING PERIODS (pure)
| A report covers school-local calendar days [from, to): `from` is the first day, `to` is the day AFTER the last day.
| Three jobs:
|   1. validate the requested range against the plan's lookback and maximum range (before any query runs);
|   2. split the range into SEGMENTS, one per time zone the school used during it (a school may change its zone);
|   3. cut a segment into day / week / month BUCKETS for trend charts.
|
| Segments partition time exactly: each one ends at the instant the next begins, so nothing is counted twice or
| dropped. A timezone change takes effect from the first local midnight, in the NEW zone, at or after the moment it
| was recorded; the last day of the old zone absorbs the difference (flagged `boundaryAdjusted`), because a local
| day is not always 24 hours.
|--------------------------------------------------------------------------
*/

/** The zone a school used from an instant onward. Rules are sorted by `effectiveFromMs`; the first rule applies from the beginning of time. */
export interface ZoneRule { timeZone: string; effectiveFromMs: number }

export interface PeriodSegment {
    timeZone:         string;
    fromDate:         string;      // first local day of the segment (inclusive)
    toDate:           string;      // local day after the last (exclusive)
    startMs:          number;      // UTC instant, inclusive
    endMs:            number;      // UTC instant, exclusive
    boundaryAdjusted: boolean;     // this segment ends where the next zone's first day begins, which is not its own local midnight
}

export type Granularity = "day" | "week" | "month";
export const MAX_BUCKETS = 400;

export interface Bucket { key: string; fromDate: string; toDate: string; startMs: number; endMs: number }

export interface RangeLimits {
    /** Earliest allowed `from` is today minus this many days. `null` = unlimited. A plan that grants nothing passes 0. */
    lookbackDays: number | null;
    /** Longest allowed range in days. `null` = unlimited. */
    maxRangeDays: number | null;
}

export interface RangeInput { from?: string | undefined; to?: string | undefined }
export interface ResolvedRange { from: string; to: string; days: number; today: string }

/**
 * Validate a requested range. Nothing here touches the database, so a rejected request never runs an expensive query.
 * `today` is the school's local date now (from its CURRENT zone). Omitted dates default to month-to-date.
 */
export function resolveRange(input: RangeInput, today: string, limits: RangeLimits): ResolvedRange {
    const { from: fromIn, to: toIn } = input;
    if ((fromIn === undefined) !== (toIn === undefined)) throw analyticsErrors.invalidRange("Give both `from` and `to`, or neither.");

    const from = fromIn ?? startOfMonth(today);
    const to   = toIn   ?? addDays(today, 1);

    if (!isLocalDate(from)) throw analyticsErrors.invalidRange("`from` must be a real date written YYYY-MM-DD.", { field: "from" });
    if (!isLocalDate(to))   throw analyticsErrors.invalidRange("`to` must be a real date written YYYY-MM-DD.", { field: "to" });
    if (compareLocalDates(from, to) >= 0) throw analyticsErrors.invalidRange("`from` must be before `to` (`to` is the day after the last day).");
    if (compareLocalDates(from, today) > 0) throw analyticsErrors.invalidRange("The period cannot start in the future.", { today });
    if (compareLocalDates(to, addDays(today, 1)) > 0) throw analyticsErrors.invalidRange("The period cannot extend past today.", { today, latestTo: addDays(today, 1) });

    if (limits.lookbackDays !== null) {
        const earliest = addDays(today, -limits.lookbackDays);
        if (compareLocalDates(from, earliest) < 0) throw analyticsErrors.lookbackExceeded(limits.lookbackDays, earliest);
    }

    const days = daysBetween(from, to);
    if (limits.maxRangeDays !== null && days > limits.maxRangeDays) throw analyticsErrors.rangeTooLarge(limits.maxRangeDays, days);

    return { from, to, days, today };
}

/** First local day on which a rule is in force: the first day whose start, in the rule's own zone, is at or after the change instant. */
function firstDayOf(rule: ZoneRule): string {
    const d = localDateAt(rule.effectiveFromMs, rule.timeZone);
    return startOfLocalDayUtc(d, rule.timeZone) >= rule.effectiveFromMs ? d : addDays(d, 1);
}

/** Split [from, to) into one segment per zone in force. A school that never changed zone gets exactly one segment. */
export function buildSegments(from: string, to: string, rules: ZoneRule[]): PeriodSegment[] {
    if (rules.length === 0) throw new Error("A school must have at least one timezone rule");
    const sorted = [...rules].sort((a, b) => a.effectiveFromMs - b.effectiveFromMs);

    // Day each rule begins to apply; never earlier than the rule before it, so segments cannot overlap.
    const starts: string[] = [];
    sorted.forEach((r, i) => {
        if (i === 0) { starts.push(""); return; }
        const own = firstDayOf(r);
        starts.push(compareLocalDates(own, starts[i - 1] || own) < 0 ? starts[i - 1] : own);
    });

    const pieces: Array<{ timeZone: string; fromDate: string; toDate: string }> = [];
    sorted.forEach((r, i) => {
        const begin = i === 0 ? from : (compareLocalDates(starts[i], from) > 0 ? starts[i] : from);
        const nextStart = i + 1 < sorted.length ? starts[i + 1] : to;
        const end = compareLocalDates(nextStart, to) < 0 ? nextStart : to;
        if (compareLocalDates(begin, end) < 0) pieces.push({ timeZone: r.timeZone, fromDate: begin, toDate: end });
    });

    return pieces.map((p, i) => {
        const startMs = startOfLocalDayUtc(p.fromDate, p.timeZone);
        const own     = startOfLocalDayUtc(p.toDate, p.timeZone);
        const next    = pieces[i + 1];
        const endMs   = next ? startOfLocalDayUtc(next.fromDate, next.timeZone) : own;
        return { ...p, startMs, endMs, boundaryAdjusted: !!next && endMs !== own };
    });
}

/**
 * The school-local calendar date of each instant, read in the zone that was IN FORCE at that instant (a school may change zone
 * inside a report range). Segments tile time exactly, so the segment holding an instant is the one with startMs <= t < endMs.
 *
 * The date is kept inside its own segment [fromDate, toDate), the same way the trend buckets are: when a school moves west, the old
 * zone's last day runs on until the new zone's first midnight (`boundaryAdjusted`), and an instant in that stretch is still the old
 * zone's last day, not the day the new zone begins. This keeps a date taken from here in step with the bucket the same instant is
 * counted in. An instant outside every segment (callers only pass instants inside the period) is read in the nearest one.
 */
export function localDatesInSegments(instants: number[], segments: PeriodSegment[]): string[] {
    if (segments.length === 0) throw new Error("At least one period segment is required");
    const last = segments[segments.length - 1];
    return instants.map(t => {
        const seg = segments.find(s => t >= s.startMs && t < s.endMs) ?? (t < segments[0].startMs ? segments[0] : last);
        const date = localDateAt(t, seg.timeZone);
        if (compareLocalDates(date, seg.fromDate) < 0) return seg.fromDate;
        if (compareLocalDates(date, seg.toDate) >= 0) return addDays(seg.toDate, -1);
        return date;
    });
}

const monthKey = (date: string): string => date.slice(0, 7);

/** Cut one segment into day, week or month buckets. The first and last bucket are clipped to the segment. */
export function buildBuckets(segment: PeriodSegment, granularity: Granularity, weekStart: WeekStart = "monday"): Bucket[] {
    const cuts: string[] = [segment.fromDate];
    if (granularity === "day") {
        for (let d = addDays(segment.fromDate, 1); compareLocalDates(d, segment.toDate) < 0; d = addDays(d, 1)) cuts.push(d);
    } else if (granularity === "week") {
        for (let d = addDays(startOfWeek(segment.fromDate, weekStart), 7); compareLocalDates(d, segment.toDate) < 0; d = addDays(d, 7)) cuts.push(d);
    } else {
        for (let d = startOfNextMonth(segment.fromDate); compareLocalDates(d, segment.toDate) < 0; d = startOfNextMonth(d)) cuts.push(d);
    }
    cuts.push(segment.toDate);

    const out: Bucket[] = [];
    for (let i = 0; i < cuts.length - 1; i++) {
        const fromDate = cuts[i], toDate = cuts[i + 1];
        out.push({
            key: granularity === "day" ? fromDate : granularity === "week" ? startOfWeek(fromDate, weekStart) : monthKey(fromDate),
            fromDate, toDate,
            startMs: i === 0 ? segment.startMs : startOfLocalDayUtc(fromDate, segment.timeZone),
            endMs:   i === cuts.length - 2 ? segment.endMs : startOfLocalDayUtc(toDate, segment.timeZone),
        });
    }
    return out;
}

/** Buckets for every segment, refusing a grouping that would return too many points. */
export function bucketsFor(segments: PeriodSegment[], granularity: Granularity, weekStart: WeekStart = "monday"): Array<{ segment: PeriodSegment; buckets: Bucket[] }> {
    const all = segments.map(segment => ({ segment, buckets: buildBuckets(segment, granularity, weekStart) }));
    const total = all.reduce((n, s) => n + s.buckets.length, 0);
    if (total > MAX_BUCKETS) throw analyticsErrors.tooManyBuckets(MAX_BUCKETS, total);
    return all;
}

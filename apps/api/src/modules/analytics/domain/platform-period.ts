import { addDays, compareLocalDates, isLocalDate, localDateAt, startOfMonth, startOfLocalDayUtc, type WeekStart } from "./time-zone";
import { bucketsFor, buildSegments, resolveRange, type Bucket, type Granularity } from "./reporting-period";

/*
|--------------------------------------------------------------------------
| PLATFORM REPORTING PERIOD (R5.2.3 / S3, owner decision D5). Pure: no database, no clock of its own.
| One reporting zone for the whole platform (PlatformSettings.defaultTimezone, Africa/Lagos fallback; resolved by the caller).
| `from` is the first platform-local day, `to` the day AFTER the last (half-open). Omitted dates mean month-to-date.
| The same validation as R5.1 (real dates, from < to, not in the future, at most today + 1) but NO plan lookback or maximum range:
| a platform operator is not a plan holder. Bucket count is still capped (MAX_BUCKETS) so a request cannot ask for unbounded points.
| Buckets carry the UTC instants [startMs, endMs) of each local range; those instants are what the database compares against
| (createdAt columns are UTC timestamps), so month/week/day boundaries follow the PLATFORM zone, never UTC and never the server zone.
|--------------------------------------------------------------------------
*/
export interface PlatformPeriodInput { from?: string | undefined; to?: string | undefined; granularity?: Granularity | undefined; weekStart?: WeekStart | undefined }

export interface PlatformPeriod {
    from: string; to: string; granularity: Granularity; weekStart: WeekStart; timezone: string;
    /** The platform-local date at `nowMs`. */
    today: string;
    /** UTC instants of the whole period, [startMs, endMs). */
    startMs: number; endMs: number;
    buckets: Bucket[];
}

export function resolvePlatformPeriod(input: PlatformPeriodInput, timezone: string, nowMs: number, withBuckets = true): PlatformPeriod {
    const today = localDateAt(nowMs, timezone);
    const range = resolveRange({ from: input.from, to: input.to }, today, { lookbackDays: null, maxRangeDays: null });
    const granularity: Granularity = input.granularity ?? "month";
    const weekStart: WeekStart = input.weekStart ?? "monday";
    const segments = buildSegments(range.from, range.to, [{ timeZone: timezone, effectiveFromMs: 0 }]);   // one zone: exactly one segment
    const buckets = withBuckets ? bucketsFor(segments, granularity, weekStart).flatMap(s => s.buckets) : [];
    return {
        from: range.from, to: range.to, granularity, weekStart, timezone, today,
        startMs: segments[0].startMs, endMs: segments[segments.length - 1].endMs, buckets,
    };
}

export { addDays, compareLocalDates, isLocalDate, startOfMonth, startOfLocalDayUtc };

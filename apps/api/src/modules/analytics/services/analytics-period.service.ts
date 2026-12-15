import { SchoolTimeZoneService, ZoneContext } from "./school-timezone.service";
import { buildSegments, PeriodSegment, RangeInput, RangeLimits, resolveRange, ResolvedRange } from "../domain/reporting-period";
import { localDateAt, toIso } from "../domain/time-zone";
import { previousPeriodAllowed, previousPeriodOf } from "../domain/metrics";

/*
| TURNS A REQUEST'S DATES INTO A REPORTING PERIOD for one school: validates against the plan (lookback, maximum range, future
| dates) BEFORE anything is queried, splits the range by the zone(s) the school used, and prepares the previous period of the
| same length for comparisons. Nothing here queries business data.
*/
export interface ResolvedPeriod {
    range:    ResolvedRange;
    zone:     ZoneContext;
    segments: PeriodSegment[];
    startMs:  number;          // UTC instant of the first segment's start
    endMs:    number;          // UTC instant of the last segment's end (exclusive)
    previous: { from: string; to: string; segments: PeriodSegment[]; startMs: number; endMs: number; allowed: { ok: true } | { ok: false; reason: string } };
}

export interface PeriodDto {
    from: string; to: string; timezone: string; today: string;
    segments: Array<{ timeZone: string; fromDate: string; toDate: string; utcFrom: string; utcTo: string; boundaryAdjusted: boolean }>;
}

export class AnalyticsPeriodService {
    constructor(private readonly d: { schoolTimeZoneService: SchoolTimeZoneService }) {}

    async resolve(schoolId: string, input: RangeInput, limits: RangeLimits, nowMs: number = Date.now()): Promise<ResolvedPeriod> {
        const zone  = await this.d.schoolTimeZoneService.context(schoolId);
        const today = localDateAt(nowMs, zone.current);
        const range = resolveRange(input, today, limits);                       // throws before any query runs

        const segments = buildSegments(range.from, range.to, zone.rules);
        const prev = previousPeriodOf(range);
        const prevSegments = buildSegments(prev.from, prev.to, zone.rules);
        return {
            range, zone, segments,
            startMs: segments[0].startMs, endMs: segments[segments.length - 1].endMs,
            previous: { ...prev, segments: prevSegments, startMs: prevSegments[0].startMs, endMs: prevSegments[prevSegments.length - 1].endMs, allowed: previousPeriodAllowed(prev, today, limits) },
        };
    }

    toDto(p: ResolvedPeriod): PeriodDto {
        return {
            from: p.range.from, to: p.range.to, timezone: p.zone.current, today: p.range.today,
            segments: p.segments.map(s => ({ timeZone: s.timeZone, fromDate: s.fromDate, toDate: s.toDate, utcFrom: toIso(s.startMs), utcTo: toIso(s.endMs), boundaryAdjusted: s.boundaryAdjusted })),
        };
    }
}

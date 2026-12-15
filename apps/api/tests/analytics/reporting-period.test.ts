import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildBuckets, buildSegments, bucketsFor, localDatesInSegments, MAX_BUCKETS, resolveRange, ZoneRule } from "../../src/modules/analytics/domain/reporting-period";
import { toIso } from "../../src/modules/analytics/domain/time-zone";

const TODAY = "2026-11-21";
const starter = { lookbackDays: 90, maxRangeDays: 31 };
const standard = { lookbackDays: 365, maxRangeDays: 366 };
const code = (fn: () => unknown) => { try { fn(); return "none"; } catch (e) { return (e as { code?: string }).code ?? "other"; } };

describe("resolveRange (checked before any query runs)", () => {
    it("defaults to the month so far, `to` being tomorrow", () => {
        assert.deepEqual(resolveRange({}, TODAY, standard), { from: "2026-11-01", to: "2026-11-22", days: 21, today: TODAY });
    });
    it("T13 rejects bad, reversed, empty and half-given ranges", () => {
        assert.equal(code(() => resolveRange({ from: "2026-02-30", to: "2026-03-05" }, TODAY, standard)), "ANALYTICS_INVALID_RANGE");
        assert.equal(code(() => resolveRange({ from: "2026-11-10", to: "2026-11-10" }, TODAY, standard)), "ANALYTICS_INVALID_RANGE");
        assert.equal(code(() => resolveRange({ from: "2026-11-10", to: "2026-11-01" }, TODAY, standard)), "ANALYTICS_INVALID_RANGE");
        assert.equal(code(() => resolveRange({ from: "2026-11-10" }, TODAY, standard)), "ANALYTICS_INVALID_RANGE");
    });
    it("T13 rejects future periods: nothing may start after today or extend past tomorrow", () => {
        assert.equal(code(() => resolveRange({ from: "2026-11-22", to: "2026-11-23" }, TODAY, standard)), "ANALYTICS_INVALID_RANGE");
        assert.equal(code(() => resolveRange({ from: "2026-11-01", to: "2026-12-01" }, TODAY, standard)), "ANALYTICS_INVALID_RANGE");
        assert.equal(code(() => resolveRange({ from: "2026-11-01", to: "2026-11-22" }, TODAY, standard)), "none");   // through today is fine
    });
    it("E5 lookback: the earliest start is today minus the limit, and the limit travels in the error", () => {
        assert.equal(code(() => resolveRange({ from: "2026-08-23", to: "2026-08-25" }, TODAY, starter)), "none");        // today - 90 days: allowed
        try { resolveRange({ from: "2026-08-22", to: "2026-08-25" }, TODAY, starter); assert.fail("should throw"); }
        catch (e) { const err = e as { code: string; details: { limitDays: number; earliestFrom: string } }; assert.equal(err.code, "ANALYTICS_LOOKBACK_EXCEEDED"); assert.equal(err.details.limitDays, 90); assert.equal(err.details.earliestFrom, "2026-08-23"); }
    });
    it("E6 maximum range is separate from lookback", () => {
        assert.equal(code(() => resolveRange({ from: "2026-10-21", to: "2026-11-21" }, TODAY, starter)), "none");        // 31 days
        try { resolveRange({ from: "2026-10-20", to: "2026-11-21" }, TODAY, starter); assert.fail("should throw"); }
        catch (e) { const err = e as { code: string; details: { limitDays: number; requestedDays: number } }; assert.equal(err.code, "ANALYTICS_RANGE_TOO_LARGE"); assert.equal(err.details.limitDays, 31); assert.equal(err.details.requestedDays, 32); }
    });
    it("a null limit is unlimited and a limit of 0 (not granted) refuses everything but today", () => {
        assert.equal(code(() => resolveRange({ from: "2020-01-01", to: "2026-11-22" }, TODAY, { lookbackDays: null, maxRangeDays: null })), "none");
        assert.equal(code(() => resolveRange({ from: "2026-11-20", to: "2026-11-21" }, TODAY, { lookbackDays: 0, maxRangeDays: 0 })), "ANALYTICS_LOOKBACK_EXCEEDED");
    });
});

describe("segments (decision 3: split a range by the zone in force)", () => {
    const lagos: ZoneRule[] = [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }];

    it("T4 one zone gives one segment with half-open UTC bounds (month boundary)", () => {
        const [s, ...rest] = buildSegments("2026-11-01", "2026-12-01", lagos);
        assert.equal(rest.length, 0);
        assert.equal(toIso(s.startMs), "2026-10-31T23:00:00.000Z");
        assert.equal(toIso(s.endMs), "2026-11-30T23:00:00.000Z");
        assert.equal(s.boundaryAdjusted, false);
    });

    it("T8/T9 a zone change splits the range; segments tile time exactly with no gap and no overlap", () => {
        // Lagos until 2026-11-10T10:00Z, then New York. The first NY midnight at/after that is 2026-11-11 (05:00Z).
        const rules: ZoneRule[] = [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }, { timeZone: "America/New_York", effectiveFromMs: Date.parse("2026-11-10T10:00:00Z") }];
        const segs = buildSegments("2026-11-01", "2026-11-21", rules);
        assert.equal(segs.length, 2);
        assert.deepEqual([segs[0].timeZone, segs[0].fromDate, segs[0].toDate], ["Africa/Lagos", "2026-11-01", "2026-11-11"]);
        assert.deepEqual([segs[1].timeZone, segs[1].fromDate, segs[1].toDate], ["America/New_York", "2026-11-11", "2026-11-21"]);
        assert.equal(segs[0].endMs, segs[1].startMs);                                   // exact partition
        assert.equal(toIso(segs[1].startMs), "2026-11-11T05:00:00.000Z");
        assert.equal(segs[0].boundaryAdjusted, true);                                   // Lagos' last day absorbed the difference
        assert.equal(toIso(segs[1].endMs), "2026-11-21T05:00:00.000Z");
    });

    it("T8 the history is not reinterpreted: a range wholly before the change uses only the old zone", () => {
        const rules: ZoneRule[] = [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }, { timeZone: "America/New_York", effectiveFromMs: Date.parse("2026-11-10T10:00:00Z") }];
        const segs = buildSegments("2026-11-01", "2026-11-10", rules);
        assert.equal(segs.length, 1);
        assert.equal(segs[0].timeZone, "Africa/Lagos");
        assert.equal(toIso(segs[0].startMs), "2026-10-31T23:00:00.000Z");
    });

    it("a range wholly after the change uses only the new zone", () => {
        const rules: ZoneRule[] = [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }, { timeZone: "America/New_York", effectiveFromMs: Date.parse("2026-11-10T10:00:00Z") }];
        const segs = buildSegments("2026-11-15", "2026-11-20", rules);
        assert.deepEqual(segs.map(s => s.timeZone), ["America/New_York"]);
    });

    it("two changes inside one range give three segments", () => {
        const rules: ZoneRule[] = [
            { timeZone: "Africa/Lagos", effectiveFromMs: 0 },
            { timeZone: "America/New_York", effectiveFromMs: Date.parse("2026-11-08T00:00:00Z") },
            { timeZone: "Pacific/Auckland", effectiveFromMs: Date.parse("2026-11-15T00:00:00Z") },
        ];
        const segs = buildSegments("2026-11-01", "2026-11-21", rules);
        assert.equal(segs.length, 3);
        for (let i = 0; i < segs.length - 1; i++) assert.equal(segs[i].endMs, segs[i + 1].startMs);
    });
});

describe("buckets", () => {
    const seg = (from: string, to: string, timeZone = "Africa/Lagos") => buildSegments(from, to, [{ timeZone, effectiveFromMs: 0 }])[0];

    it("T4 month buckets are clipped to the range and keyed YYYY-MM", () => {
        const b = buildBuckets(seg("2026-10-15", "2026-12-10"), "month");
        assert.deepEqual(b.map(x => [x.key, x.fromDate, x.toDate]), [["2026-10", "2026-10-15", "2026-11-01"], ["2026-11", "2026-11-01", "2026-12-01"], ["2026-12", "2026-12-01", "2026-12-10"]]);
        assert.equal(b[1].endMs, b[2].startMs);
    });
    it("T5 week buckets start on Monday and the first is clipped", () => {
        const b = buildBuckets(seg("2026-11-18", "2026-12-01"), "week");
        assert.deepEqual(b.map(x => [x.key, x.fromDate, x.toDate]), [["2026-11-16", "2026-11-18", "2026-11-23"], ["2026-11-23", "2026-11-23", "2026-11-30"], ["2026-11-30", "2026-11-30", "2026-12-01"]]);
    });
    it("T6 day buckets around daylight saving are 23 and 25 hours long, never assumed 24", () => {
        const spring = buildBuckets(seg("2026-03-07", "2026-03-10", "America/New_York"), "day");
        assert.deepEqual(spring.map(x => (x.endMs - x.startMs) / 3_600_000), [24, 23, 24]);
        const fall = buildBuckets(seg("2026-10-31", "2026-11-03", "America/New_York"), "day");
        assert.deepEqual(fall.map(x => (x.endMs - x.startMs) / 3_600_000), [24, 25, 24]);
    });
    it("buckets tile the segment exactly", () => {
        const s = seg("2026-01-01", "2026-12-01");
        const b = buildBuckets(s, "week");
        assert.equal(b[0].startMs, s.startMs);
        assert.equal(b[b.length - 1].endMs, s.endMs);
        for (let i = 0; i < b.length - 1; i++) assert.equal(b[i].endMs, b[i + 1].startMs);
    });
    it("refuses a grouping that would return too many points", () => {
        assert.equal(code(() => bucketsFor([seg("2025-01-01", "2026-11-01")], "day")), "ANALYTICS_TOO_MANY_BUCKETS");
        assert.ok(MAX_BUCKETS >= 366);
        assert.equal(code(() => bucketsFor([seg("2025-11-21", "2026-11-21")], "day")), "none");          // a year of days is allowed
    });
});

describe("localDatesInSegments (each instant read in the zone in force at that instant)", () => {
    // Lagos (UTC+1) until 2026-09-15T00:00Z, then New York (UTC-4). The new zone's first midnight at or after the change is
    // 2026-09-15T04:00Z, so the Lagos segment is [13 Sept, 15 Sept) and runs to that instant (boundaryAdjusted).
    const rules: ZoneRule[] = [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }, { timeZone: "America/New_York", effectiveFromMs: Date.parse("2026-09-15T00:00:00Z") }];
    const segs = buildSegments("2026-09-13", "2026-09-17", rules);
    const at = (iso: string) => Date.parse(iso);
    const dates = (...iso: string[]) => localDatesInSegments(iso.map(at), segs);

    it("the segments are the ones the test assumes", () => {
        assert.deepEqual(segs.map(s => [s.timeZone, s.fromDate, s.toDate]), [["Africa/Lagos", "2026-09-13", "2026-09-15"], ["America/New_York", "2026-09-15", "2026-09-17"]]);
        assert.equal(toIso(segs[0].endMs), "2026-09-15T04:00:00.000Z");
        assert.equal(segs[0].boundaryAdjusted, true);
    });
    it("an instant before the change is read in the OLD zone, near a local midnight (the current zone would give the day before)", () => {
        // Lagos 00:30 on the 14th = New York 19:30 on the 13th
        assert.deepEqual(dates("2026-09-13T23:30:00Z"), ["2026-09-14"]);
        // Lagos 23:30 on the 13th = New York 18:30 on the 13th: same day in both zones
        assert.deepEqual(dates("2026-09-13T22:30:00Z"), ["2026-09-13"]);
    });
    it("an instant after the change is read in the NEW zone (New York 00:30 on the 15th is 04:30Z; Lagos would say the 15th too, 05:30)", () => {
        assert.deepEqual(dates("2026-09-15T04:30:00Z"), ["2026-09-15"]);
        // New York 23:30 on the 16th = Lagos 04:30 on the 17th
        assert.deepEqual(dates("2026-09-17T03:30:00Z"), ["2026-09-16"]);
    });
    it("the boundary instant belongs to the new segment, the instant before it to the old one", () => {
        assert.deepEqual(dates("2026-09-15T04:00:00Z", "2026-09-15T03:59:59.999Z"), ["2026-09-15", "2026-09-14"]);
    });
    it("the old zone's last day absorbs the stretch up to the new zone's first midnight, as the trend buckets do", () => {
        // Lagos reads these as the 15th (00:00 to 05:00), but they are inside the Lagos segment [13th, 15th): the last day, the 14th.
        assert.deepEqual(dates("2026-09-14T23:00:00Z", "2026-09-15T02:00:00Z", "2026-09-15T03:59:59.999Z"), ["2026-09-14", "2026-09-14", "2026-09-14"]);
        const lastBucket = buildBuckets(segs[0], "day").pop()!;
        assert.equal(lastBucket.fromDate, "2026-09-14");
        assert.ok(at("2026-09-15T02:00:00Z") >= lastBucket.startMs && at("2026-09-15T02:00:00Z") < lastBucket.endMs, "the same instant is counted in the 14th's bucket");
    });
    it("with one zone it is plain local-date conversion", () => {
        const one = buildSegments("2026-09-13", "2026-09-17", [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }]);
        assert.deepEqual(localDatesInSegments([at("2026-09-14T22:59:59.999Z"), at("2026-09-14T23:00:00Z")], one), ["2026-09-14", "2026-09-15"]);
    });
    it("needs at least one segment", () => { assert.throws(() => localDatesInSegments([0], [])); });
});

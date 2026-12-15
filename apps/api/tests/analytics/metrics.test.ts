import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compare, countDatesPerBucket, countPerBucket, detectBulkRecording, metric, previousPeriodAllowed, previousPeriodOf, ratioPct } from "../../src/modules/analytics/domain/metrics";
import { buildBuckets, buildSegments } from "../../src/modules/analytics/domain/reporting-period";

const P = { from: "2026-08-02", to: "2026-09-01" };

describe("metric helpers", () => {
    it("M2 a zero denominator gives null, never 0 or NaN", () => {
        assert.equal(ratioPct(0, 0), null);
        assert.equal(ratioPct(1, 3), 33.3);
    });
    it("zero is a real answer; unavailable is a different one", () => {
        assert.deepEqual(metric(0), { value: 0, available: true });
        assert.deepEqual(metric(null, "no_source_data"), { value: null, available: false, reason: "no_source_data" });
    });
    it("M3 a previous period of zero gives no percentage change (no baseline)", () => {
        const c = compare(5, 0, P);
        assert.equal(c.changePct, null);
        assert.equal(c.delta, 5);
        assert.equal(c.previousAvailable, true);
    });
    it("changes are rounded to one decimal; a fall is negative", () => {
        assert.deepEqual([compare(55.6, 50, P).delta, compare(55.6, 50, P).changePct], [5.6, 11.2]);
        assert.deepEqual([compare(3, 4, P).delta, compare(3, 4, P).changePct], [-1, -25]);
    });
    it("an unavailable previous period gives no delta and says why", () => {
        const c = compare(5, null, P, "beyond_plan_lookback");
        assert.deepEqual([c.delta, c.changePct, c.previousAvailable, c.previousReason], [null, null, false, "beyond_plan_lookback"]);
    });
    it("the previous period is the one of the same length just before", () => {
        assert.deepEqual(previousPeriodOf({ from: "2026-09-01", to: "2026-10-01", days: 30 }), { from: "2026-08-02", to: "2026-09-01" });
        assert.deepEqual(previousPeriodOf({ from: "2026-11-21", to: "2026-11-22", days: 1 }), { from: "2026-11-20", to: "2026-11-21" });
    });
    it("E5 the previous period must itself be inside the plan's lookback", () => {
        assert.deepEqual(previousPeriodAllowed({ from: "2026-08-02" }, "2026-10-05", { lookbackDays: 90, maxRangeDays: 31 }), { ok: true });
        assert.deepEqual(previousPeriodAllowed({ from: "2026-08-02" }, "2026-10-05", { lookbackDays: 40, maxRangeDays: 31 }), { ok: false, reason: "beyond_plan_lookback" });
        assert.deepEqual(previousPeriodAllowed({ from: "2020-01-01" }, "2026-10-05", { lookbackDays: null, maxRangeDays: null }), { ok: true });
    });
});

describe("bucket counting", () => {
    const seg = buildSegments("2026-09-01", "2026-09-04", [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }])[0];
    const days = buildBuckets(seg, "day");
    it("counts instants per bucket by half-open bounds (start in, end out)", () => {
        const at = (iso: string) => Date.parse(iso);
        const counts = countPerBucket([at("2026-08-31T23:00:00Z"), at("2026-09-01T22:59:59.999Z"), at("2026-09-01T23:00:00Z"), at("2026-09-03T23:00:00Z")].sort((a, b) => a - b), days);
        assert.deepEqual(counts, [2, 1, 0]);               // the last instant is exactly the end of the range: out
    });
    it("ignores instants outside every bucket", () => {
        assert.deepEqual(countPerBucket([Date.parse("2026-01-01T00:00:00Z"), Date.parse("2027-01-01T00:00:00Z")], days), [0, 0, 0]);
    });
    it("counts date-only values by local date text, with no zone shift", () => {
        assert.deepEqual(countDatesPerBucket(["2026-09-01", "2026-09-01", "2026-09-03", "2026-09-04"], days), [2, 0, 1]);
    });
});

describe("bulk recording detection", () => {
    it("flags a day holding most of the period's records", () => {
        const dates = [...Array(25).fill("2026-09-14"), "2026-09-20", "2026-09-21", "2026-09-22"];
        const r = detectBulkRecording(dates);
        assert.equal(r?.day, "2026-09-14");
        assert.equal(r?.count, 25);
    });
    it("does not flag an even spread, a small sample, or no records", () => {
        assert.equal(detectBulkRecording(Array.from({ length: 30 }, (_, i) => `2026-09-${String(1 + (i % 28)).padStart(2, "0")}`)), null);
        assert.equal(detectBulkRecording(["2026-09-14", "2026-09-14", "2026-09-14"]), null);       // too few records to say
        assert.equal(detectBulkRecording([]), null);
    });
});

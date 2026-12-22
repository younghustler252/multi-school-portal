/* R5.2.3 / S3: the platform reporting period (pure; no database). Run: tsx --import ./tests/setup/env.ts --test tests/analytics/platform-period.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolvePlatformPeriod } from "../../src/modules/analytics/domain/platform-period";

const LAGOS = "Africa/Lagos";                                   // UTC+1, no DST
const at = (iso: string) => Date.parse(iso);

describe("platform period: half-open platform-local range", () => {
    it("defaults to month-to-date in the PLATFORM zone: at 23:30 UTC on 30 Nov it is already 1 Dec in Lagos", () => {
        const p = resolvePlatformPeriod({}, LAGOS, at("2026-11-30T23:30:00Z"));
        assert.equal(p.today, "2026-12-01");
        assert.deepEqual([p.from, p.to], ["2026-12-01", "2026-12-02"]);
        const utc = resolvePlatformPeriod({}, "UTC", at("2026-11-30T23:30:00Z"));
        assert.deepEqual([utc.from, utc.to], ["2026-11-01", "2026-12-01"]);
    });

    it("converts platform-local dates to UTC instants: December in Lagos starts at 23:00 UTC on 30 Nov", () => {
        const p = resolvePlatformPeriod({ from: "2026-12-01", to: "2027-01-01", granularity: "month" }, LAGOS, at("2027-01-05T10:00:00Z"));
        assert.equal(new Date(p.startMs).toISOString(), "2026-11-30T23:00:00.000Z");
        assert.equal(new Date(p.endMs).toISOString(), "2026-12-31T23:00:00.000Z");
        assert.equal(p.buckets.length, 1);
        assert.equal(p.buckets[0].key, "2026-12");
    });

    it("P-3 acceptance: instants 2026-11-30 23:30Z and 2026-12-01 00:30Z both fall in the December bucket; 22:59:59Z falls in November", () => {
        const p = resolvePlatformPeriod({ from: "2026-11-01", to: "2027-01-01", granularity: "month" }, LAGOS, at("2027-01-05T10:00:00Z"));
        const bucketOf = (iso: string) => p.buckets.find(b => at(iso) >= b.startMs && at(iso) < b.endMs)?.key;
        assert.equal(bucketOf("2026-11-30T23:30:00Z"), "2026-12");
        assert.equal(bucketOf("2026-12-01T00:30:00Z"), "2026-12");
        assert.equal(bucketOf("2026-11-30T22:59:59.999Z"), "2026-11");
        assert.equal(bucketOf("2026-11-30T23:00:00.000Z"), "2026-12", "the boundary instant belongs to the NEXT bucket (half-open)");
    });

    it("buckets tile the period exactly: contiguous, no gap, no overlap, first start = period start, last end = period end", () => {
        for (const g of ["day", "week", "month"] as const) for (const weekStart of ["monday", "sunday", "saturday"] as const) {
            const p = resolvePlatformPeriod({ from: "2026-10-15", to: "2027-01-10", granularity: g, weekStart }, LAGOS, at("2027-01-10T10:00:00Z"));
            assert.equal(p.buckets[0].startMs, p.startMs, `${g}/${weekStart}`);
            assert.equal(p.buckets[p.buckets.length - 1].endMs, p.endMs);
            p.buckets.forEach((b, i) => { if (i) assert.equal(b.startMs, p.buckets[i - 1].endMs, `${g}/${weekStart} bucket ${i}`); assert.ok(b.endMs > b.startMs); });
        }
    });

    it("week granularity: weeks start on Monday by default and Sunday/Saturday when asked; first and last weeks are clipped to the period", () => {
        const mon = resolvePlatformPeriod({ from: "2026-12-02", to: "2026-12-16", granularity: "week" }, LAGOS, at("2026-12-20T10:00:00Z"));   // 2 Dec 2026 is a Wednesday
        assert.deepEqual(mon.buckets.map(b => [b.key, b.fromDate, b.toDate]), [["2026-11-30", "2026-12-02", "2026-12-07"], ["2026-12-07", "2026-12-07", "2026-12-14"], ["2026-12-14", "2026-12-14", "2026-12-16"]]);
        const sun = resolvePlatformPeriod({ from: "2026-12-02", to: "2026-12-16", granularity: "week", weekStart: "sunday" }, LAGOS, at("2026-12-20T10:00:00Z"));
        assert.deepEqual(sun.buckets.map(b => b.key), ["2026-11-29", "2026-12-06", "2026-12-13"]);
        assert.equal(sun.weekStart, "sunday");
    });

    it("day granularity yields one bucket per local day; granularity defaults to month and weekStart to monday", () => {
        const d = resolvePlatformPeriod({ from: "2026-12-01", to: "2026-12-04", granularity: "day" }, LAGOS, at("2026-12-20T10:00:00Z"));
        assert.deepEqual(d.buckets.map(b => b.key), ["2026-12-01", "2026-12-02", "2026-12-03"]);
        const x = resolvePlatformPeriod({ from: "2026-12-01", to: "2026-12-04" }, LAGOS, at("2026-12-20T10:00:00Z"));
        assert.equal(x.granularity, "month"); assert.equal(x.weekStart, "monday"); assert.equal(x.timezone, LAGOS);
    });

    it("a configured zone changes the boundaries (Europe/London in winter = UTC; Pacific/Auckland is ahead)", () => {
        const lon = resolvePlatformPeriod({ from: "2026-12-01", to: "2027-01-01" }, "Europe/London", at("2027-01-05T00:00:00Z"));
        assert.equal(new Date(lon.startMs).toISOString(), "2026-12-01T00:00:00.000Z");
        const akl = resolvePlatformPeriod({ from: "2026-12-01", to: "2027-01-01" }, "Pacific/Auckland", at("2027-01-05T00:00:00Z"));
        assert.equal(new Date(akl.startMs).toISOString(), "2026-11-30T11:00:00.000Z");   // NZDT is UTC+13
    });

    it("rejects an invalid range before anything else: lone bound, impossible date, from >= to, future start, end past tomorrow", () => {
        const now = at("2026-12-20T10:00:00Z");
        for (const bad of [{ from: "2026-12-01" }, { to: "2026-12-01" }, { from: "2026-02-30", to: "2026-03-05" }, { from: "2026-12-05", to: "2026-12-05" }, { from: "2026-12-10", to: "2026-12-01" },
            { from: "2027-01-01", to: "2027-01-05" }, { from: "2026-12-01", to: "2026-12-25" }])
            assert.throws(() => resolvePlatformPeriod(bad, LAGOS, now), undefined, JSON.stringify(bad));
    });

    it("caps the number of buckets so one request cannot ask for unbounded points", () => {
        assert.throws(() => resolvePlatformPeriod({ from: "2020-01-01", to: "2026-12-01", granularity: "day" }, LAGOS, at("2026-12-20T10:00:00Z")));
        assert.doesNotThrow(() => resolvePlatformPeriod({ from: "2020-01-01", to: "2026-12-01", granularity: "month" }, LAGOS, at("2026-12-20T10:00:00Z")));
    });

    it("withBuckets=false still validates the range but builds no bucket", () => {
        assert.equal(resolvePlatformPeriod({}, LAGOS, at("2026-12-20T10:00:00Z"), false).buckets.length, 0);
        assert.throws(() => resolvePlatformPeriod({ from: "bad", to: "bad" }, LAGOS, at("2026-12-20T10:00:00Z"), false));
    });
});

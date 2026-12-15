/* R5.1 Part 2 review finding (P2): ENROLMENT_BULK_RECORDING_DETECTED must read each first-enrolment instant in the school zone that
   was in force THEN. A report range that spans a zone change used to read every instant in the school's CURRENT zone, which moved
   records across a local midnight (wrong bulk day) or split one real bulk day in two (warning hidden).
   Needs no database: the read repository is a stub, the zone history and the plan are fakes; everything else is the real code. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AnalyticsEntitlementsService } from "../../src/modules/analytics/services/analytics-entitlements.service";
import { AnalyticsAccessService } from "../../src/modules/analytics/services/analytics-access.service";
import { AnalyticsPeriodService } from "../../src/modules/analytics/services/analytics-period.service";
import { SchoolTimeZoneService } from "../../src/modules/analytics/services/school-timezone.service";
import { SchoolAnalyticsUseCases } from "../../src/modules/analytics/usecases/school-analytics.usecases";
import { fakeEntitlements, STANDARD_PLAN, staff } from "./helpers";

const NOW = Date.parse("2026-10-05T12:00:00Z");
const SCHOOL = "school-1";
const CHANGE = "2026-09-15T00:00:00Z";                  // Lagos (UTC+1) until here, then New York (UTC-4)

const zones = (history: "single" | "changed") => new SchoolTimeZoneService({ timezoneHistoryRepository: history === "single"
    ? { list: async () => [], currentZone: async () => ({ timezone: "Africa/Lagos", createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined }
    : {
        list: async () => [
            { timezone: "Africa/Lagos", effectiveFrom: new Date("2026-01-01T00:00:00Z"), effectiveTo: new Date(CHANGE) },
            { timezone: "America/New_York", effectiveFrom: new Date(CHANGE), effectiveTo: null },
        ] as never,
        currentZone: async () => ({ timezone: "America/New_York", createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined,
    } });

/** Runs GET /analytics/enrolments' use case against first-enrolment instants. The stub applies the requested [start, end) like the database would. */
async function run(history: "single" | "changed", instants: string[], query: Record<string, unknown>) {
    const all = instants.map(i => Date.parse(i)).sort((a, b) => a - b);
    const inRange = (s: number, e: number) => all.filter(t => t >= s && t < e);
    const repo = {
        currentTerm: async () => null, branchNames: async () => new Map(),
        newEnrolmentCount: async (_w: unknown, s: number, e: number) => inRange(s, e).length,
        newEnrolmentTimes: async (_w: unknown, s: number, e: number) => inRange(s, e),
    };
    const uc = new SchoolAnalyticsUseCases({ analyticsReadRepository: repo as never, analyticsPeriodService: new AnalyticsPeriodService({ schoolTimeZoneService: zones(history) }) });
    const gate = new AnalyticsAccessService({ analyticsEntitlementsService: new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(STANDARD_PLAN) }) });
    const admin = staff({}, [], true);
    return uc.enrolments(admin, await gate.authorize(admin, SCHOOL, "enrolments"), query as never, NOW);
}

/** n instants spread evenly across [from, to] (inclusive). */
const spread = (from: string, to: string, n: number): string[] =>
    Array.from({ length: n }, (_, i) => new Date(Date.parse(from) + Math.round((i * (Date.parse(to) - Date.parse(from))) / (n - 1))).toISOString());

const RANGE = { from: "2026-09-13", to: "2026-09-17" };
const bulk = (r: Awaited<ReturnType<typeof run>>) => r.dataQuality.find(n => n.code === "ENROLMENT_BULK_RECORDING_DETECTED");
const points = (r: Awaited<ReturnType<typeof run>>) => (r.series as { segments: Array<{ timeZone: string; points: Array<{ from: string; value: number | null }> }> }).segments;

describe("enrolment bulk-recording day across a school time zone change (P2 review finding)", () => {
    // Quiet days around the burst, so the burst is the only candidate: 13 Sept (Lagos), 15 and 16 Sept (New York).
    const quiet = ["2026-09-13T09:00:00Z", "2026-09-15T10:00:00Z", "2026-09-15T14:00:00Z", "2026-09-16T10:00:00Z", "2026-09-16T15:00:00Z"];

    it("reports the OLD zone's local day, not the day the current zone would give", async () => {
        // 24 first enrolments between 00:30 and 03:30 Lagos time on 14 Sept. In New York (the current zone) that is 19:30-22:30 on the 13th.
        const burst = spread("2026-09-13T23:30:00Z", "2026-09-14T02:30:00Z", 24);
        const r = await run("changed", [...burst, ...quiet], { ...RANGE, granularity: "day" });
        const note = bulk(r);
        assert.ok(note, "the bulk-recording warning is present");
        assert.deepEqual({ day: note!.details!.day, count: note!.details!.count }, { day: "2026-09-14", count: 24 });   // current-zone reading said 2026-09-13
        assert.match(note!.message, /24 of the 29 .* recorded on 2026-09-14/);

        // enrolment count semantics and the day series are unchanged: the burst is in the 14 Sept bucket of the Lagos segment
        assert.equal(r.newEnrolments.current, 29);
        const [lagos, newYork] = points(r);
        assert.equal(lagos.timeZone, "Africa/Lagos"); assert.equal(newYork.timeZone, "America/New_York");
        assert.equal(lagos.points.find(p => p.from === "2026-09-14")!.value, 24);
        assert.equal([...lagos.points, ...newYork.points].reduce((n, p) => n + (p.value ?? 0), 0), 29);
    });

    it("does NOT hide a real bulk day that the current zone would split across two days", async () => {
        // 20 enrolments on 14 Sept Lagos time: 10 at 01:10-02:30 (New York: the 13th, evening) and 10 at 11:00-20:00 (New York: the 14th).
        // Read in New York that is 10 + 10 of 25 (40% each, under the 50% threshold): no warning. In Lagos it is 20 of 25 (80%) on the 14th.
        const burst = [...spread("2026-09-14T00:10:00Z", "2026-09-14T01:30:00Z", 10), ...spread("2026-09-14T10:00:00Z", "2026-09-14T19:00:00Z", 10)];
        const r = await run("changed", [...burst, ...quiet], RANGE);
        const note = bulk(r);
        assert.ok(note, "the warning is not lost to the zone change");
        assert.deepEqual({ day: note!.details!.day, count: note!.details!.count, share: note!.details!.share }, { day: "2026-09-14", count: 20, share: 0.8 });
    });

    it("does NOT invent a bulk day: records that are spread over three Lagos days but bunch up in New York time stay unflagged", async () => {
        // 8 each on 13th, 14th (Lagos) and 8 + 4 on the 15th/16th (New York): no day reaches half of 28 in the right reading
        const even = [...spread("2026-09-13T08:00:00Z", "2026-09-13T16:00:00Z", 8), ...spread("2026-09-14T08:00:00Z", "2026-09-14T16:00:00Z", 8), ...spread("2026-09-15T12:00:00Z", "2026-09-15T20:00:00Z", 8), ...spread("2026-09-16T12:00:00Z", "2026-09-16T20:00:00Z", 4)];
        const r = await run("changed", even, RANGE);
        assert.equal(bulk(r), undefined);
    });

    it("an instant in the old zone's absorbed last stretch gets the same day as the trend bucket that counts it", async () => {
        // 22 enrolments at 00:10-04:50 Lagos time on the 15th (23:10Z on the 14th to 03:50Z on the 15th): before New York's first midnight
        // (04:00Z), so the trend puts them in the Lagos segment's last bucket, 14 Sept. The warning must name the same day.
        const burst = spread("2026-09-14T23:10:00Z", "2026-09-15T03:50:00Z", 22);
        const r = await run("changed", [...burst, "2026-09-13T09:00:00Z", "2026-09-16T10:00:00Z"], { ...RANGE, granularity: "day" });
        assert.deepEqual({ day: bulk(r)!.details!.day, count: bulk(r)!.details!.count }, { day: "2026-09-14", count: 22 });
        assert.equal(points(r)[0].points.find(p => p.from === "2026-09-14")!.value, 22);
    });

    it("a school that never changed zone is unaffected: Lagos midnight still moves the day", async () => {
        const burst = spread("2026-09-14T23:10:00Z", "2026-09-14T23:50:00Z", 21);       // 00:10-00:50 on the 15th in Lagos
        const r = await run("single", [...burst, "2026-09-13T09:00:00Z", "2026-09-16T10:00:00Z"], RANGE);
        assert.deepEqual({ day: bulk(r)!.details!.day, count: bulk(r)!.details!.count }, { day: "2026-09-15", count: 21 });
    });
});

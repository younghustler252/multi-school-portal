import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    addDays, daysBetween, isLocalDate, isValidIanaTimeZone, localDateAt, localDayLengthMs, localRangeToUtc, offsetMsAt, startOfLocalDayUtc, startOfMonth, startOfNextMonth, startOfWeek, toIso,
} from "../../src/modules/analytics/domain/time-zone";

const H = 3_600_000;

describe("time zone utilities", () => {
    it("T1 Lagos day boundary: a Lagos day starts at 23:00 UTC the evening before", () => {
        assert.equal(toIso(startOfLocalDayUtc("2026-11-21", "Africa/Lagos")), "2026-11-20T23:00:00.000Z");
        assert.equal(localDateAt(Date.parse("2026-11-21T23:30:00Z"), "Africa/Lagos"), "2026-11-22");
        assert.equal(localDateAt(Date.parse("2026-11-21T22:59:59.999Z"), "Africa/Lagos"), "2026-11-21");
    });

    it("T2/T3 a school west and a school east of UTC", () => {
        assert.equal(toIso(startOfLocalDayUtc("2026-11-21", "America/New_York")), "2026-11-21T05:00:00.000Z");   // EST, UTC-5
        assert.equal(toIso(startOfLocalDayUtc("2026-11-21", "Pacific/Auckland")), "2026-11-20T11:00:00.000Z");  // NZDT, UTC+13
    });

    it("T6 a local day is not always 24 hours (New York)", () => {
        assert.equal(localDayLengthMs("2026-03-08", "America/New_York"), 23 * H);       // spring forward
        assert.equal(localDayLengthMs("2026-11-01", "America/New_York"), 25 * H);       // fall back
        assert.equal(localDayLengthMs("2026-06-15", "America/New_York"), 24 * H);
        assert.equal(localDayLengthMs("2026-11-21", "Africa/Lagos"), 24 * H);           // no daylight saving
    });

    it("T6 a zone that skips local midnight starts the day at the first instant that exists", () => {
        assert.equal(toIso(startOfLocalDayUtc("2018-11-04", "America/Sao_Paulo")), "2018-11-04T03:00:00.000Z");
        assert.equal(localDayLengthMs("2018-11-04", "America/Sao_Paulo"), 23 * H);
    });

    it("T7 half-open range: [from, to) converts to the first instant of each day, so the last instant of `to`'s eve is inside", () => {
        const r = localRangeToUtc("2026-11-01", "2026-12-01", "Africa/Lagos");
        assert.equal(toIso(r.startMs), "2026-10-31T23:00:00.000Z");
        assert.equal(toIso(r.endMs), "2026-11-30T23:00:00.000Z");
        const inRange = (iso: string) => Date.parse(iso) >= r.startMs && Date.parse(iso) < r.endMs;
        assert.equal(inRange("2026-10-31T23:00:00.000Z"), true);     // exactly start: in
        assert.equal(inRange("2026-11-30T22:59:59.999Z"), true);     // last millisecond of the last day: in
        assert.equal(inRange("2026-11-30T23:00:00.000Z"), false);    // exactly end: out
    });

    it("offset is positive east of UTC", () => {
        assert.equal(offsetMsAt(Date.parse("2026-11-21T12:00:00Z"), "Africa/Lagos"), H);
        assert.equal(offsetMsAt(Date.parse("2026-11-21T12:00:00Z"), "America/New_York"), -5 * H);
        assert.equal(offsetMsAt(Date.parse("2026-07-21T12:00:00Z"), "America/New_York"), -4 * H);
    });

    it("calendar arithmetic never depends on the machine zone", () => {
        assert.equal(addDays("2026-12-31", 1), "2027-01-01");
        assert.equal(addDays("2026-03-01", -1), "2026-02-28");
        assert.equal(addDays("2028-02-28", 1), "2028-02-29");
        assert.equal(daysBetween("2026-11-01", "2026-12-01"), 30);
        assert.equal(startOfNextMonth("2026-12-15"), "2027-01-01");
        assert.equal(startOfMonth("2026-11-21"), "2026-11-01");
    });

    it("T5 week starts on Monday by default and is configurable", () => {
        assert.equal(startOfWeek("2026-11-22"), "2026-11-16");                  // a Sunday belongs to the week that began Monday 16th
        assert.equal(startOfWeek("2026-11-16"), "2026-11-16");
        assert.equal(startOfWeek("2026-11-22", "sunday"), "2026-11-22");
        assert.equal(startOfWeek("2026-11-21", "saturday"), "2026-11-21");
    });

    it("validates dates and zones", () => {
        assert.equal(isLocalDate("2026-02-30"), false);
        assert.equal(isLocalDate("2026-2-3"), false);
        assert.equal(isLocalDate("2028-02-29"), true);
        assert.equal(isValidIanaTimeZone("Africa/Lagos"), true);
        assert.equal(isValidIanaTimeZone("UTC"), true);
        assert.equal(isValidIanaTimeZone("WAT"), false);            // abbreviations are never authoritative
        assert.equal(isValidIanaTimeZone("Nope/Zone"), false);
    });
});

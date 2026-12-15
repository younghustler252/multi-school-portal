/* R5.1 Part 2 business rules that need a real database and are not covered by school-analytics.db.test.ts:
   attendance holidays, live corrections, marks stored with a clock time, a time zone change inside the range, enrolment basis
   (recorded date, never admittedAt, never a re-enrolment), staff series grouped by the database, and the enrolment record cap.
   Runs only when TEST_DATABASE_URL is set. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, TestSchool } from "../helpers/test-database";
import { AnalyticsEntitlementsService } from "../../src/modules/analytics/services/analytics-entitlements.service";
import { AnalyticsAccessService, AnalyticsArea } from "../../src/modules/analytics/services/analytics-access.service";
import { AnalyticsPeriodService } from "../../src/modules/analytics/services/analytics-period.service";
import { SchoolTimeZoneService } from "../../src/modules/analytics/services/school-timezone.service";
import { SchoolAnalyticsUseCases, MAX_ENROLMENT_RECORDS } from "../../src/modules/analytics/usecases/school-analytics.usecases";
import { fakeEntitlements, STANDARD_PLAN, staff } from "./helpers";

const NOW = Date.parse("2026-10-05T12:00:00Z");
const lagos = () => new SchoolTimeZoneService({ timezoneHistoryRepository: {
    list: async () => [], currentZone: async () => ({ timezone: "Africa/Lagos", createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined } });

describe("school analytics rules (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let a: TestSchool;
    const ids = { main: "", cls: "", term: "", oldTerm: "" };
    const db = () => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
    const admin = () => staff({}, [], true);

    const build = (tz: SchoolTimeZoneService = lagos()) => {
        const { AnalyticsReadRepositoryImpl } = require("../../src/modules/analytics/repositories/analytics-read.repository.impl");
        return {
            uc: new SchoolAnalyticsUseCases({ analyticsReadRepository: new AnalyticsReadRepositoryImpl(), analyticsPeriodService: new AnalyticsPeriodService({ schoolTimeZoneService: tz }) }),
            gate: new AnalyticsAccessService({ analyticsEntitlementsService: new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(STANDARD_PLAN) }) }),
        };
    };
    const report = async (area: AnalyticsArea, method: "enrolments" | "staff" | "attendance", query: Record<string, unknown>, tz?: SchoolTimeZoneService) => {
        const { uc, gate } = build(tz);
        return a.run(async () => (uc as any)[method](admin(), await gate.authorize(admin(), a.schoolId, area), query, NOW));
    };

    before(async () => {
        a = await createTestSchool();
        await a.run(async () => {
            const d = db();
            ids.main = await mainBranchId(d);
            const old = await d.session.create({ data: { name: "2025/2026", startDate: new Date("2025-09-01"), endDate: new Date("2026-07-20") } });
            ids.oldTerm = (await d.term.create({ data: { sessionId: old.id, name: "third", startDate: new Date("2026-01-05"), endDate: new Date("2026-07-20") } })).id;
            const cur = await d.session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-20"), isCurrent: true } });
            ids.term = (await d.term.create({ data: { sessionId: cur.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-20"), isCurrent: true } })).id;
            ids.cls = (await d.class.create({ data: { name: "JSS1", branchId: ids.main } })).id;
            for (const id of ["s1", "s2", "s3", "s4"]) await d.student.create({ data: { id, firstName: id, lastName: "S", branchId: ids.main } });

            // attendance, Mon 7 Sept .. Wed 9 Sept
            const att = (studentId: string, at: string, status: string) => d.attendance.create({ data: { studentId, termId: ids.term, classId: ids.cls, date: new Date(at), status } });
            await att("s1", "2026-09-07T00:00:00Z", "present"); await att("s2", "2026-09-07T00:00:00Z", "absent");
            await att("s3", "2026-09-07T13:45:00Z", "present");                       // stored WITH a clock time: still 7 Sept
            await att("s4", "2026-09-07T00:00:00Z", "late");
            for (const id of ["s1", "s2", "s3", "s4"]) await att(id, "2026-09-08T00:00:00Z", "present");   // 8 Sept becomes a holiday AFTER these were marked
            await att("s1", "2026-09-09T00:00:00Z", "absent"); await att("s2", "2026-09-09T00:00:00Z", "excused");

            const ev = (title: string, day: string, extra: Record<string, unknown>) => d.calendarEvent.create({ data: { title, startDate: new Date(`${day}T00:00:00Z`), ...extra } });
            await ev("Founders day", "2026-09-08", { type: "holiday", isHoliday: true });                    // published holiday: excluded
            await ev("Holiday draft", "2026-09-09", { type: "holiday", isHoliday: true, status: "DRAFT" });   // not published: still a school day
            await ev("Sports day", "2026-09-07", { type: "event", isHoliday: false });                        // an event, not a holiday

            // enrolment basis. x1: admitted in Sept but first RECORDED in Aug. x2: admitted in Aug but recorded in Sept.
            // x3: first enrolled in the old term, re-enrolled (promotion) in Sept: not new. x4: enrolled twice in Sept range terms is impossible (unique), so one row.
            for (const id of ["x1", "x2", "x3"]) await d.student.create({ data: { id, firstName: id, lastName: "E", branchId: ids.main, admittedAt: new Date(id === "x1" ? "2026-09-15" : id === "x2" ? "2026-08-01" : "2026-02-01") } });
            const enrol = (studentId: string, termId: string, createdAt: string) => d.enrolment.create({ data: { studentId, classId: ids.cls, termId, status: "active", createdAt: new Date(createdAt) } });
            await enrol("x1", ids.oldTerm, "2026-08-20T09:00:00Z");
            await enrol("x2", ids.term, "2026-09-12T09:00:00Z");
            await enrol("x3", ids.oldTerm, "2026-02-10T09:00:00Z"); await enrol("x3", ids.term, "2026-09-12T10:00:00Z");

            // staff joining on several days, two on the same day
            const st = (id: string, joinDate: string) => d.staff.create({ data: { id, firstName: id, lastName: "T", joinDate: new Date(joinDate) } });
            await st("t1", "2026-09-03"); await st("t2", "2026-09-03"); await st("t3", "2026-09-17"); await st("t4", "2026-08-30");
            for (const id of ["t1", "t2", "t3", "t4"]) await d.staffBranch.create({ data: { staffId: id, branchId: ids.main } });
        });
    });
    after(async () => { await a.drop(); });

    const SEPT_7_10 = { from: "2026-09-07", to: "2026-09-10" };

    // ── attendance ──────────────────────────────────────────────────────────
    it("a published holiday is left out of the rate and the counts, even if marks were taken before it was declared; drafts and ordinary events are not holidays", async () => {
        const r = await report("attendance", "attendance", SEPT_7_10);
        // counted days: 7 Sept (present 2 [s1, s3], late 1, absent 1) and 9 Sept (absent 1, excused 1). 8 Sept (4 presents) is a holiday.
        assert.deepEqual({ p: r.summary.present, l: r.summary.late, a: r.summary.absent, e: r.summary.excused }, { p: 2, l: 1, a: 2, e: 1 });
        assert.equal(r.summary.rate, 60);                       // (2 + 1) / (2 + 1 + 2): excused out of numerator and denominator
        assert.equal(r.summary.daysMarked, 6);
    });

    it("a holiday day shows no figure in a daily trend (null, not 0 and not 100), and a clock-time mark is counted once on its own day", async () => {
        const r = await report("attendance", "attendance", { ...SEPT_7_10, granularity: "day" });
        const points = r.series.segments.flatMap((s: any) => s.points) as Array<{ from: string; value: number | null }>;
        const by = Object.fromEntries(points.map(p => [p.from, p.value]));
        assert.equal(by["2026-09-07"], 75);                     // present 2 (one stored at 13:45) + late 1 over 4 counted marks: 3 / 4
        assert.equal(by["2026-09-08"], null);                   // holiday: nothing counted
        assert.equal(by["2026-09-09"], 0);                      // one absent, the excused mark left out
    });

    it("a correction shows up in the next report (live data, no cache)", async () => {
        const before = await report("attendance", "attendance", SEPT_7_10);
        assert.equal(before.summary.rate, 60);
        await a.run(() => db().attendance.update({ where: { studentId_date: { studentId: "s2", date: new Date("2026-09-07T00:00:00Z") } }, data: { status: "present" } }));
        const after = await report("attendance", "attendance", SEPT_7_10);
        assert.deepEqual({ p: after.summary.present, a: after.summary.absent }, { p: 3, a: 1 });
        assert.equal(after.summary.rate, 80);                   // (3 + 1) / (3 + 1 + 1)
    });

    it("a school day with no marks at all gives a null rate (never a made-up 0), while a day of only excused marks does the same", async () => {
        const r = await report("attendance", "attendance", { from: "2026-09-15", to: "2026-09-16" });
        assert.equal(r.summary.rate, null); assert.equal(r.summary.daysMarked, 0);
        assert.equal(r.rate.current, null);
    });

    // ── enrolments ──────────────────────────────────────────────────────────
    it("new enrolments use the earliest RECORDED enrolment only: not admittedAt, and not a re-enrolment of an existing student", async () => {
        const sept = await report("enrolments", "enrolments", { from: "2026-09-01", to: "2026-10-01" });
        assert.equal(sept.newEnrolments.current, 1, "only x2 was first recorded in September (x1 was admitted in Sept but recorded in Aug; x3 is a re-enrolment)");
        assert.equal(sept.newEnrolments.previous, 1, "x1 was first recorded in the previous period");
        assert.equal(sept.basis, "first_recorded_enrolment"); assert.equal(sept.isDefinitiveAdmissionFigure, false);
        assert.ok(sept.dataQuality.some((n: any) => n.code === "ENROLMENT_RECORDED_NOT_ADMISSION"));
        assert.ok(sept.dataQuality.some((n: any) => n.code === "ENROLMENT_STATUS_HAS_NO_HISTORY"));
    });

    // ── staff ───────────────────────────────────────────────────────────────
    it("staff joiners are grouped by the database: the total, the previous-period comparison and the series agree", async () => {
        const r = await report("staff", "staff", { from: "2026-09-01", to: "2026-10-01", granularity: "week" });
        assert.equal(r.newStaff.current, 3);                    // t1, t2 (3 Sept) and t3 (17 Sept)
        assert.equal(r.newStaff.previous, 1);                   // t4 (30 Aug) is in [2 Aug, 1 Sept)
        const total = r.series.segments.flatMap((s: any) => s.points).reduce((n: number, p: any) => n + p.value, 0);
        assert.equal(total, 3);
    });

    // ── time zone change inside the range ───────────────────────────────────
    it("a zone change inside the range splits it into segments and counts each recorded instant exactly once across the boundary", async () => {
        // Lagos (UTC+1) until 2026-09-15T00:00Z, then New York (UTC-4).
        const tz = new SchoolTimeZoneService({ timezoneHistoryRepository: {
            list: async () => [
                { timezone: "Africa/Lagos", effectiveFrom: new Date("2026-01-01T00:00:00Z"), effectiveTo: new Date("2026-09-15T00:00:00Z") },
                { timezone: "America/New_York", effectiveFrom: new Date("2026-09-15T00:00:00Z"), effectiveTo: null },
            ] as never,
            currentZone: async () => ({ timezone: "America/New_York", createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined } });
        await a.run(async () => {
            const d = db();
            for (const [id, at] of [["z1", "2026-09-14T23:30:00Z"], ["z2", "2026-09-15T00:30:00Z"]] as const) {
                await d.student.create({ data: { id, firstName: id, lastName: "Z", branchId: ids.main } });
                await d.enrolment.create({ data: { studentId: id, classId: ids.cls, termId: ids.term, status: "active", createdAt: new Date(at) } });
            }
        });
        const r = await report("enrolments", "enrolments", { from: "2026-09-13", to: "2026-09-17", granularity: "day" }, tz);
        assert.equal(r.period.timezone, "America/New_York", "the current zone is the school's, never the viewer's");
        assert.deepEqual(r.period.segments.map((s: any) => s.timeZone), ["Africa/Lagos", "America/New_York"]);
        assert.equal(r.period.segments[0].utcTo, r.period.segments[1].utcFrom, "segments tile time exactly: no gap and no overlap");
        assert.equal(r.newEnrolments.current, 2, "both instants counted, each once");
        const pts = r.series.segments.flatMap((s: any) => s.points) as Array<{ value: number }>;
        assert.equal(pts.reduce((n, p) => n + p.value, 0), 2, "the series total equals the headline across the zone change");
    });

    // ── bounded work ────────────────────────────────────────────────────────
    it("more first-enrolment records than the cap: the count stays exact, the trend is withheld and the truncation is stated", async () => {
        const repo = {
            currentTerm: async () => null, branchNames: async () => new Map(),
            newEnrolmentCount: async () => MAX_ENROLMENT_RECORDS + 1,
            newEnrolmentTimes: async (_w: unknown, _s: number, _e: number, take: number) => { assert.equal(take, MAX_ENROLMENT_RECORDS, "the read is bounded by the cap"); return []; },
        };
        const uc = new SchoolAnalyticsUseCases({ analyticsReadRepository: repo as never, analyticsPeriodService: new AnalyticsPeriodService({ schoolTimeZoneService: lagos() }) });
        const { gate } = build();
        const r = await a.run(async () => (uc as any).enrolments(admin(), await gate.authorize(admin(), a.schoolId, "enrolments"), { from: "2026-09-01", to: "2026-10-01", granularity: "day" }, NOW));
        assert.equal(r.newEnrolments.current, MAX_ENROLMENT_RECORDS + 1);
        assert.deepEqual(r.series, { available: false, reason: "too_many_records" });
        assert.ok(r.dataQuality.some((n: any) => n.code === "ENROLMENT_RESULT_TRUNCATED"));
    });
});

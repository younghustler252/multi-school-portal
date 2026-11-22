/* Stage 2 school analytics through the REAL repository and use cases on real tenant schemas (two schools).
   Runs only when TEST_DATABASE_URL is set (see tests/helpers/test-database.ts). Seed data is described next to each expectation. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, skipReason, TestSchool } from "../helpers/test-database";
import { AnalyticsEntitlementsService } from "../../src/modules/analytics/services/analytics-entitlements.service";
import { AnalyticsAccessService, AnalyticsArea } from "../../src/modules/analytics/services/analytics-access.service";
import { AnalyticsPeriodService } from "../../src/modules/analytics/services/analytics-period.service";
import { SchoolTimeZoneService } from "../../src/modules/analytics/services/school-timezone.service";
import { fakeEntitlements, STANDARD_PLAN, staff } from "./helpers";
import type { Access, Scope } from "../../src/foundation/access.service";

const NOW = Date.parse("2026-10-05T12:00:00Z");                // "today" is 2026-10-05 in Lagos and in UTC
const SEPT = { from: "2026-09-01", to: "2026-10-01" };         // 30 days; the previous period is [2026-08-02, 2026-09-01)

const zones = (zone: string) => new SchoolTimeZoneService({ timezoneHistoryRepository: {
    list: async () => [], currentZone: async () => ({ timezone: zone, createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined } });

describe("school analytics (real database, two schools)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let a: TestSchool, b: TestSchool;
    const ids = { main: "", north: "", jss1: "", jss2: "", term: "", oldTerm: "", teacher: "" };

    const db = () => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
    const build = (zone = "Africa/Lagos", plan: Record<string, { bool?: boolean; limit?: number | null }> = STANDARD_PLAN) => {
        const { SchoolAnalyticsUseCases } = require("../../src/modules/analytics/usecases/school-analytics.usecases");
        const { AnalyticsReadRepositoryImpl } = require("../../src/modules/analytics/repositories/analytics-read.repository.impl");
        const tz = zones(zone);
        const ent = new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(plan) });
        return {
            uc: new SchoolAnalyticsUseCases({ analyticsReadRepository: new AnalyticsReadRepositoryImpl(), analyticsPeriodService: new AnalyticsPeriodService({ schoolTimeZoneService: tz }) }),
            gate: new AnalyticsAccessService({ analyticsEntitlementsService: ent }),
        };
    };
    /** Run a report as `access` in `school`, going through the same authorization gate the route uses. */
    const report = async (school: TestSchool, access: Access, area: AnalyticsArea, method: "students" | "enrolments" | "staff" | "attendance" | "overview", query: Record<string, unknown> = SEPT, opts: { zone?: string; plan?: Record<string, { bool?: boolean; limit?: number | null }> } = {}) => {
        const { uc, gate } = build(opts.zone, opts.plan);
        return school.run(async () => uc[method](access, await gate.authorize(access, school.schoolId, area), query, NOW));
    };
    const perms = (analytics: Scope, mod: Scope, extra: Record<string, Scope> = {}): Record<string, Scope> => ({
        "analytics.view": analytics, "students.view": mod, "enrolment.view": mod, "staff.view": mod, "attendance.view": mod, ...extra });
    const code = async (p: Promise<unknown>) => { try { await p; return "none"; } catch (e) { return (e as { code?: string }).code ?? "other"; } };

    before(async () => {
        a = await createTestSchool(); b = await createTestSchool();
        await a.run(async () => {
            const d = db();
            const { mainBranchId } = require("../helpers/test-database");
            ids.main = await mainBranchId(d);
            ids.north = (await d.branch.create({ data: { name: "North Campus", code: "NORTH" } })).id;

            const oldSession = await d.session.create({ data: { name: "2025/2026", startDate: new Date("2025-09-01"), endDate: new Date("2026-07-20") } });
            ids.oldTerm = (await d.term.create({ data: { sessionId: oldSession.id, name: "third", startDate: new Date("2026-04-20"), endDate: new Date("2026-07-20") } })).id;
            const session = await d.session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-20"), isCurrent: true } });
            ids.term = (await d.term.create({ data: { sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-20"), isCurrent: true } })).id;

            // staff: S1 teaches/leads JSS1 (MAIN), S2 MAIN, S3 NORTH, S4 MAIN no join date, S5 inactive+exited, S6 deleted
            const mk = (id: string, first: string, extra: Record<string, unknown>) => d.staff.create({ data: { id, firstName: first, lastName: "T", ...extra } });
            await mk("s1", "One", { joinDate: new Date("2026-09-05") });  await mk("s2", "Two", { joinDate: new Date("2026-09-20") });
            await mk("s3", "Three", { joinDate: new Date("2026-10-01") }); await mk("s4", "Four", {});
            await mk("s5", "Five", { joinDate: new Date("2025-01-10"), isActive: false, exitDate: new Date("2026-09-12") });
            await mk("s6", "Six", { joinDate: new Date("2026-09-06"), deletedAt: new Date("2026-09-30") });
            for (const [s, br] of [["s1", ids.main], ["s2", ids.main], ["s3", ids.north], ["s4", ids.main], ["s5", ids.main], ["s6", ids.main]]) await d.staffBranch.create({ data: { staffId: s, branchId: br } });
            ids.teacher = "s1";

            ids.jss1 = (await d.class.create({ data: { name: "JSS1", branchId: ids.main, classTeacherId: "s1" } })).id;
            ids.jss2 = (await d.class.create({ data: { name: "JSS2", branchId: ids.north } })).id;

            // students: MAIN a1-a5 + b1 + b2 active, a6 inactive, a7 graduated; NORTH n1-n3 active
            const stu = (id: string, branchId: string, extra: Record<string, unknown> = {}) => d.student.create({ data: { id, firstName: id, lastName: "S", branchId, ...extra } });
            for (const id of ["a1", "a2", "a3", "a4", "a5", "b1", "b2"]) await stu(id, ids.main);
            await stu("a6", ids.main, { isActive: false }); await stu("a7", ids.main, { graduatedAt: new Date("2026-07-01"), graduatedTermId: ids.oldTerm });
            for (const id of ["n1", "n2", "n3"]) await stu(id, ids.north);

            // enrolments with their RECORDED instants. a4 was enrolled last year (this term's row is a carry-forward, not a new enrolment).
            const enrol = (studentId: string, classId: string, termId: string, createdAt: string, status = "active") => d.enrolment.create({ data: { studentId, classId, termId, status, createdAt: new Date(createdAt) } });
            await enrol("a1", ids.jss1, ids.term, "2026-09-02T10:00:00Z"); await enrol("a2", ids.jss1, ids.term, "2026-09-02T11:00:00Z");
            await enrol("a3", ids.jss1, ids.term, "2026-09-10T09:00:00Z"); await enrol("a5", ids.jss1, ids.term, "2026-09-15T09:00:00Z");
            await enrol("a4", ids.jss1, ids.oldTerm, "2025-12-01T09:00:00Z", "completed"); await enrol("a4", ids.jss1, ids.term, "2026-09-05T09:00:00Z");
            await enrol("b1", ids.jss1, ids.term, "2026-08-31T23:30:00Z");       // 00:30 on 1 Sept in Lagos, still 31 Aug in UTC
            await enrol("b2", ids.jss1, ids.term, "2026-09-30T23:30:00Z");       // 00:30 on 1 Oct in Lagos, still 30 Sept in UTC
            await enrol("n1", ids.jss2, ids.term, "2026-09-03T09:00:00Z"); await enrol("n2", ids.jss2, ids.term, "2026-11-10T09:00:00Z");
            await enrol("n3", ids.jss2, ids.term, "2026-11-12T09:00:00Z", "withdrawn");

            // attendance (calendar days). MAIN: 07 Sept a1 present, a2 present, a3 late, a5 absent, a4 excused; 08 Sept a1 present, a2 absent.
            // NORTH 07 Sept: n1 present, n2 absent. Orphan (no class) 09 Sept: a3 absent. Previous period 20 Aug: a4 present, a1 absent.
            const att = (studentId: string, date: string, status: string, classId: string | null) => d.attendance.create({ data: { studentId, termId: ids.term, classId, date: new Date(`${date}T00:00:00Z`), status } });
            await att("a1", "2026-09-07", "present", ids.jss1); await att("a2", "2026-09-07", "present", ids.jss1); await att("a3", "2026-09-07", "late", ids.jss1);
            await att("a5", "2026-09-07", "absent", ids.jss1); await att("a4", "2026-09-07", "excused", ids.jss1);
            await att("a1", "2026-09-08", "present", ids.jss1); await att("a2", "2026-09-08", "absent", ids.jss1);
            await att("n1", "2026-09-07", "present", ids.jss2); await att("n2", "2026-09-07", "absent", ids.jss2);
            await att("a3", "2026-09-09", "absent", null);
            await att("a4", "2026-08-20", "present", ids.jss1); await att("a1", "2026-08-20", "absent", ids.jss1);

            // login accounts: 3 staff + 2 students in September, 1 guardian in August
            const mem = (userId: string, persona: string, personaEntityId: string, createdAt: string) => d.membership.create({ data: { userId, persona, personaEntityId, createdAt: new Date(createdAt) } });
            await mem("u1", "STAFF", "s1", "2026-09-02T09:00:00Z"); await mem("u2", "STAFF", "s2", "2026-09-03T09:00:00Z"); await mem("u3", "STAFF", "s3", "2026-09-04T09:00:00Z");
            await mem("u4", "STUDENT", "a1", "2026-09-05T09:00:00Z"); await mem("u5", "STUDENT", "a2", "2026-09-06T09:00:00Z"); await mem("u6", "GUARDIAN", "g1", "2026-08-10T09:00:00Z");
        });
    });
    after(async () => { await a.drop(); await b.drop(); });

    const admin = () => staff(perms("ALL", "ALL"));
    const branchPerson = (branch: string) => staff(perms("BRANCH", "BRANCH"), [branch]);

    // ── students ──────────────────────────────────────────────────────────
    it("students: school-wide headcount follows the one active-student rule, and splits by branch", async () => {
        const r = await report(a, admin(), "students", "students");
        assert.deepEqual([r.headcount.active.value, r.headcount.inactive.value, r.headcount.graduated.value], [10, 1, 1]);
        assert.deepEqual(r.byBranch.map((x: any) => [x.name, x.value]), [["Main", 7], ["North Campus", 3]]);
        assert.equal(r.scope.level, "ALL");
    });

    it("A1 another school sees none of it", async () => {
        const r = await report(b, admin(), "students", "students");
        assert.deepEqual([r.headcount.active.value, r.headcount.inactive.value, r.headcount.graduated.value], [0, 0, 0]);
        assert.deepEqual(r.byBranch, []);
    });

    it("A3 a branch person sees only their branch and cannot ask for another", async () => {
        const r = await report(a, branchPerson(ids.main), "students", "students");
        assert.equal(r.headcount.active.value, 7);
        assert.deepEqual(r.byBranch.map((x: any) => x.name), ["Main"]);
        assert.equal(await code(report(a, branchPerson(ids.main), "students", "students", { ...SEPT, branchId: ids.north })), "ANALYTICS_BRANCH_FORBIDDEN");
    });

    it("A11 the caller sees the INTERSECTION of the analytics scope and the module scope, whichever is narrower", async () => {
        const wideAnalyticsNarrowModule = staff(perms("ALL", "BRANCH"), [ids.main]);
        const narrowAnalyticsWideModule = staff(perms("BRANCH", "ALL"), [ids.main]);
        assert.equal((await report(a, wideAnalyticsNarrowModule, "students", "students")).headcount.active.value, 7);
        assert.equal((await report(a, narrowAnalyticsWideModule, "students", "students")).headcount.active.value, 7);
    });

    it("A5 a teacher with assigned scope sees only the class they lead, and cannot pick a branch", async () => {
        const teacher = new (require("../../src/foundation/access.service").Access)("school", "user-t", "m-t", "STAFF", ids.teacher, new Set(), false,
            new Map(Object.entries(perms("ASSIGNED", "ASSIGNED"))) as never, new Set([ids.main]));
        const r = await report(a, teacher, "students", "students");
        assert.equal(r.headcount.active.value, 7);            // JSS1 this term: a1-a5, b1, b2
        assert.equal(r.scope.level, "ASSIGNED");
        assert.equal(await code(report(a, teacher, "students", "students", { ...SEPT, branchId: ids.main })), "ANALYTICS_BRANCH_FORBIDDEN");
    });

    it("the module permission is needed as well as the analytics one", async () => {
        const noStudents = staff({ "analytics.view": "ALL" });
        assert.equal(await code(report(a, noStudents, "students", "students")), "PERMISSION_DENIED");
    });

    // ── enrolments ────────────────────────────────────────────────────────
    it("new enrolments count a student once, on the date their FIRST enrolment was recorded (school-local September)", async () => {
        const r = await report(a, admin(), "enrolments", "enrolments");
        // a1, a2, a3, a5, n1 and b1 (00:30 on 1 Sept in Lagos). Not a4 (carried forward from last year), not b2 (1 Oct in Lagos), not n2/n3 (November).
        assert.equal(r.newEnrolments.current, 6);
        assert.equal(r.basis, "first_recorded_enrolment");
        assert.equal(r.isDefinitiveAdmissionFigure, false);
        assert.ok(r.dataQuality.some((n: any) => n.code === "ENROLMENT_RECORDED_NOT_ADMISSION"));
        assert.ok(r.dataQuality.some((n: any) => n.code === "ENROLMENT_STATUS_HAS_NO_HISTORY"));
    });

    it("T-boundary the school's zone decides the day: the same data under UTC moves b1 out and b2 in", async () => {
        const lagos = await report(a, admin(), "enrolments", "enrolments", { ...SEPT, granularity: "day" }, { zone: "Africa/Lagos" });
        const utc   = await report(a, admin(), "enrolments", "enrolments", { ...SEPT, granularity: "day" }, { zone: "UTC" });
        const point = (r: any, day: string) => r.series.segments[0].points.find((p: any) => p.key === day).value;
        assert.equal(point(lagos, "2026-09-01"), 1);   // b1
        assert.equal(point(lagos, "2026-09-30"), 0);
        assert.equal(point(utc, "2026-09-01"), 0);
        assert.equal(point(utc, "2026-09-30"), 1);     // b2
        assert.equal(lagos.newEnrolments.current, 6);
        assert.equal(utc.newEnrolments.current, 6);
    });

    it("previous period with a zero baseline gives no percentage, not infinity", async () => {
        const r = await report(a, admin(), "enrolments", "enrolments");   // 2 Aug - 1 Sept: nobody's first enrolment except b1's instant (31 Aug 23:30Z = 1 Sept Lagos) which is NOT before 1 Sept Lagos
        assert.equal(r.newEnrolments.previous, 0);
        assert.equal(r.newEnrolments.changePct, null);
        assert.equal(r.newEnrolments.previousAvailable, true);
    });

    it("current-term enrolment status is a snapshot of now", async () => {
        const r = await report(a, admin(), "enrolments", "enrolments");
        assert.deepEqual(r.currentTerm.byStatus, { active: 9, withdrawn: 1, transferred: 0, completed: 0 });
        assert.equal(r.currentTerm.total, 10);
        assert.equal(r.currentTerm.term.name, "first");
    });

    it("a branch person sees only their branch's new enrolments", async () => {
        const r = await report(a, branchPerson(ids.north), "enrolments", "enrolments");
        assert.equal(r.newEnrolments.current, 1);      // n1
    });

    it("trend series is an advanced feature: refused on a plan without it, never silently cut down", async () => {
        const starter = { "analytics.basic": { bool: true }, "analytics.lookback_days": { limit: 90 }, "analytics.max_date_range_days": { limit: 31 }, "modules.fees": { bool: true } };
        assert.equal(await code(report(a, admin(), "enrolments", "enrolments", { ...SEPT, granularity: "week" }, { plan: starter })), "FEATURE_NOT_AVAILABLE");
        const plain = await report(a, admin(), "enrolments", "enrolments", SEPT, { plan: starter });
        assert.equal(plain.newEnrolments.current, 6);
        assert.equal(plain.series, undefined);
    });

    it("a school with no new enrolments reports 0, not unavailable", async () => {
        const r = await report(b, admin(), "enrolments", "enrolments");
        assert.equal(r.newEnrolments.current, 0);
        assert.deepEqual(r.currentTerm, { available: false, reason: "no_current_term" });
    });

    // ── staff ─────────────────────────────────────────────────────────────
    it("staff: active excludes inactive and deleted; new staff use the recorded join date", async () => {
        const r = await report(a, admin(), "staff", "staff");
        assert.equal(r.headcount.active.value, 4);                  // s1 s2 s3 s4
        assert.equal(r.newStaff.current, 2);                        // s1 (5 Sept), s2 (20 Sept); s3 joined 1 Oct, s6 is deleted
        assert.equal(r.newStaff.previous, 0);
        assert.equal(r.newStaff.changePct, null);
        assert.equal(r.exitedInPeriod.value, 1);                    // s5
        assert.ok(r.dataQuality.some((n: any) => n.code === "STAFF_JOIN_DATE_MISSING" && n.details.count === 1));
        assert.deepEqual(r.byBranch.map((x: any) => [x.name, x.value]), [["Main", 3], ["North Campus", 1]]);
    });

    it("staff: a branch person sees only staff of their branch", async () => {
        const r = await report(a, branchPerson(ids.north), "staff", "staff");
        assert.equal(r.headcount.active.value, 1);
        assert.equal(r.newStaff.current, 0);
        assert.equal(await code(report(a, branchPerson(ids.north), "staff", "staff", { ...SEPT, branchId: ids.main })), "ANALYTICS_BRANCH_FORBIDDEN");
    });

    it("staff: staff.view at 'own' scope is not an analytics scope", async () => {
        assert.equal(await code(report(a, staff({ "analytics.view": "ALL", "staff.view": "OWN" }), "staff", "staff")), "PERMISSION_DENIED");
    });

    it("staff trend by month puts the October joiner in October (date-only, no zone shift)", async () => {
        const r = await report(a, admin(), "staff", "staff", { from: "2026-09-01", to: "2026-10-06", granularity: "month" });
        assert.deepEqual(r.series.segments[0].points.map((p: any) => [p.key, p.value]), [["2026-09", 2], ["2026-10", 1]]);
    });

    // ── attendance ────────────────────────────────────────────────────────
    it("attendance: rate leaves excused out and compares with the previous period", async () => {
        const r = await report(a, admin(), "attendance", "attendance");
        assert.deepEqual([r.summary.present, r.summary.late, r.summary.absent, r.summary.excused], [4, 1, 4, 1]);
        assert.equal(r.summary.rate, 55.6);                         // (4 + 1) / (4 + 1 + 4), excused not counted
        assert.equal(r.rate.previous, 50);                          // 20 Aug: one present, one absent
        assert.equal(r.rate.delta, 5.6);
        assert.equal(r.rate.changePct, 11.2);
        assert.deepEqual(r.byBranch.map((x: any) => [x.name, x.value]), [["Main", 66.7], ["North Campus", 50]]);
        assert.ok(r.dataQuality.some((n: any) => n.code === "ATTENDANCE_WITHOUT_CLASS" && n.details.count === 1));
    });

    it("attendance: a branch person sees only their branch's marks (the classless mark is not theirs)", async () => {
        const r = await report(a, branchPerson(ids.main), "attendance", "attendance");
        assert.deepEqual([r.summary.present, r.summary.late, r.summary.absent, r.summary.excused], [3, 1, 2, 1]);
        assert.equal(r.summary.rate, 66.7);
        assert.deepEqual(r.byBranch.map((x: any) => x.name), ["Main"]);
        assert.equal(r.dataQuality.some((n: any) => n.code === "ATTENDANCE_WITHOUT_CLASS"), false);
    });

    it("attendance: a teacher sees only the registers of the class they lead", async () => {
        const teacher = new (require("../../src/foundation/access.service").Access)("school", "user-t", "m-t", "STAFF", ids.teacher, new Set(), false,
            new Map(Object.entries(perms("ASSIGNED", "ASSIGNED"))) as never, new Set([ids.main]));
        const r = await report(a, teacher, "attendance", "attendance");
        assert.deepEqual([r.summary.present, r.summary.late, r.summary.absent, r.summary.excused], [3, 1, 2, 1]);
        assert.equal(r.byBranch, undefined);                        // no branch breakdown for a class-scoped teacher
    });

    it("attendance: a days-with-no-marks period is a valid empty answer (null rate, zero counts)", async () => {
        const r = await report(a, admin(), "attendance", "attendance", { from: "2026-10-02", to: "2026-10-04" });
        assert.equal(r.summary.rate, null);
        assert.equal(r.summary.daysMarked, 0);
    });

    it("attendance: weekly trend needs the attendance entitlement and sums to the same rate", async () => {
        const r = await report(a, admin(), "attendance", "attendance", { ...SEPT, granularity: "week" });
        const week = r.series.segments[0].points.find((p: any) => p.key === "2026-09-07");        // Monday 7 Sept covers 7-9 Sept
        assert.equal(week.value, 55.6);
        const noAdvanced = { "analytics.basic": { bool: true }, "analytics.lookback_days": { limit: 90 }, "analytics.max_date_range_days": { limit: 31 } };
        assert.equal(await code(report(a, admin(), "attendance", "attendance", { ...SEPT, granularity: "week" }, { plan: noAdvanced })), "FEATURE_NOT_AVAILABLE");
    });

    // ── limits and previous period ────────────────────────────────────────
    it("E5/E6 plan limits are enforced before any query (a 40-day range on a 31-day plan)", async () => {
        const starter = { "analytics.basic": { bool: true }, "analytics.lookback_days": { limit: 90 }, "analytics.max_date_range_days": { limit: 31 } };
        assert.equal(await code(report(a, admin(), "attendance", "attendance", { from: "2026-08-20", to: "2026-09-30" }, { plan: starter })), "ANALYTICS_RANGE_TOO_LARGE");
        assert.equal(await code(report(a, admin(), "attendance", "attendance", { from: "2026-06-01", to: "2026-06-10" }, { plan: starter })), "ANALYTICS_LOOKBACK_EXCEEDED");
    });

    it("a previous period older than the plan's lookback is not shown (and says why), never shown partly", async () => {
        const shortLookback = { ...STANDARD_PLAN, "analytics.lookback_days": { limit: 40 } };
        const r = await report(a, admin(), "attendance", "attendance", SEPT, { plan: shortLookback });
        assert.equal(r.rate.previousAvailable, false);
        assert.equal(r.rate.previousReason, "beyond_plan_lookback");
        assert.equal(r.rate.delta, null);
        assert.ok(r.dataQuality.some((n: any) => n.code === "PREVIOUS_PERIOD_UNAVAILABLE"));
    });

    // ── overview ──────────────────────────────────────────────────────────
    it("overview: school-wide caller gets every section, including login accounts (not enrolments)", async () => {
        const r = await report(a, admin(), "overview", "overview");
        assert.equal(r.sections.students.metrics.activeStudents.value, 10);
        assert.equal(r.sections.students.metrics.newEnrolments.current, 6);
        assert.equal(r.sections.staff.metrics.activeStaff.value, 4);
        assert.equal(r.sections.attendance.metrics.rate.current, 55.6);
        assert.equal(r.sections.accounts.metrics.total.value, 5);
        assert.deepEqual(r.sections.accounts.metrics.byPersona, { STAFF: 3, STUDENT: 2 });
    });

    it("overview: a section whose module permission is missing is unavailable, not an error", async () => {
        const r = await report(a, staff({ "analytics.view": "ALL", "attendance.view": "ALL" }), "overview", "overview");
        assert.deepEqual(r.sections.students, { available: false, reason: "permission_missing" });
        assert.deepEqual(r.sections.staff, { available: false, reason: "permission_missing" });
        assert.equal(r.sections.attendance.available, true);
    });

    it("overview: a branch person never sees school-wide login-account counts", async () => {
        const r = await report(a, branchPerson(ids.main), "overview", "overview");
        assert.deepEqual(r.sections.accounts, { available: false, reason: "school_wide_scope_required" });
        assert.equal(r.sections.students.metrics.activeStudents.value, 7);
    });

    it("an empty school returns a valid overview of zeros and unavailable parts", async () => {
        const r = await report(b, admin(), "overview", "overview");
        assert.equal(r.sections.students.metrics.activeStudents.value, 0);
        assert.equal(r.sections.attendance.metrics.rate.current, null);
        assert.equal(r.sections.accounts.metrics.total.value, 0);
    });

    // ── bulk recording ────────────────────────────────────────────────────
    it("a bulk import is flagged, not silently adjusted", async () => {
        await b.run(async () => {
            const d = db();
            const { mainBranchId } = require("../helpers/test-database");
            const main = await mainBranchId(d);
            const session = await d.session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-20"), isCurrent: true } });
            const term = await d.term.create({ data: { sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-20"), isCurrent: true } });
            const cls = await d.class.create({ data: { name: "Imported", branchId: main } });
            for (let i = 0; i < 25; i++) {
                await d.student.create({ data: { id: `imp${i}`, firstName: `Imp${i}`, lastName: "S", branchId: main } });
                await d.enrolment.create({ data: { studentId: `imp${i}`, classId: cls.id, termId: term.id, createdAt: new Date("2026-09-14T08:00:00Z") } });
            }
            await d.student.create({ data: { id: "solo", firstName: "Solo", lastName: "S", branchId: main } });
            await d.enrolment.create({ data: { studentId: "solo", classId: cls.id, termId: term.id, createdAt: new Date("2026-09-20T08:00:00Z") } });
        });
        const r = await report(b, admin(), "enrolments", "enrolments");
        assert.equal(r.newEnrolments.current, 26);
        const note = r.dataQuality.find((n: any) => n.code === "ENROLMENT_BULK_RECORDING_DETECTED");
        assert.ok(note);
        assert.equal(note.details.day, "2026-09-14");
        assert.equal(note.details.count, 25);
    });
});

import type { Access } from "../../../foundation/access.service";
import { FeatureNotAvailableError, PermissionDeniedError } from "../../../shared/errors/domain.errors";
import { studentScopeWhere } from "../../students/services/student-scope";
import { staffScopeWhere } from "../../staff/services/staff-scope";
import { attendanceViewWhere } from "../../attendance/services/attendance-scope";
import { summarize, Counts } from "../../attendance/domain/attendance.policy";
import { AnalyticsReadRepository, DayRange, EnrolmentStatusCounts, TermRef, Where } from "../repositories/analytics-read.repository";
import { AnalyticsPeriodService, PeriodDto, ResolvedPeriod } from "../services/analytics-period.service";
import { AnalyticsAccess } from "../services/analytics-access.service";
import { resolveBranchFilter } from "../domain/analytics-scope";
import { bucketsFor, Granularity, localDatesInSegments } from "../domain/reporting-period";
import {
    compare, Comparison, countPerBucket, DataQualityNote, detectBulkRecording, metric, Metric, sumDaysPerBucket,
} from "../domain/metrics";
import { WeekStart } from "../domain/time-zone";
import { WEEK_START_DEFAULT } from "./get-capabilities.usecase";
import { AnalyticsRangeQueryType } from "../dtos/analytics.dto";

/*
|--------------------------------------------------------------------------
| BASIC SCHOOL ANALYTICS (Stage 2): overview, students, enrolments, staff, attendance.
|
| Authorization, in the order the route runs it: analytics permission and plan entitlement (route guard) -> the underlying
| module's own permission and scope (here) -> branch filter. A person sees the INTERSECTION of the analytics scope and the
| module scope, so a branch principal never sees more than their branches whichever permission is narrower.
| Business rules are reused, not copied: active students (ACTIVE_STUDENT_WHERE), the attendance rate (summarize: excused are
| left out), and the student, staff and attendance scope helpers.
|--------------------------------------------------------------------------
*/
interface Dependencies { analyticsReadRepository: AnalyticsReadRepository; analyticsPeriodService: AnalyticsPeriodService }

export const MAX_ENROLMENT_RECORDS = 20_000;     // most first-enrolment records inspected for bulk detection and trend buckets (a count is always exact)

export interface SeriesPoint { key: string; from: string; to: string; value: number | null }
export type Series = { available: true; granularity: Granularity; segments: Array<{ timeZone: string; points: SeriesPoint[] }> } | { available: false; reason: string };
export interface BranchRow { branchId: string; name: string | null; value: number | null }

interface Section<T> { available: boolean; reason?: string; metrics?: T }
const unavailable = <T>(reason: string): Section<T> => ({ available: false, reason });

interface Ctx { access: Access; grant: AnalyticsAccess; period: ResolvedPeriod; periodDto: PeriodDto; branchIds: string[] | null; query: AnalyticsRangeQueryType; holidays?: DayRange[] }

/** Holds the module permission with a usable scope (school-wide, branch, or assigned classes; "own" is not an analytics scope). */
const holds = (access: Access, key: string): boolean => access.can(key) && access.scopeOf(key) !== "OWN";
const needs = (access: Access, key: string): void => { if (!holds(access, key)) throw new PermissionDeniedError(key); };

const branchWhere = (branchIds: string[] | null, field: "branchId" | "class" | "branches"): Where => {
    if (branchIds === null) return {};
    if (field === "branchId") return { branchId: { in: branchIds } };
    if (field === "class")    return { class: { branchId: { in: branchIds } } };
    return { branches: { some: { branchId: { in: branchIds } } } };
};
const both = (a: Where, b: Where): Where => ({ AND: [a, b].filter(x => Object.keys(x).length > 0) });

const studentWhere    = (c: Ctx): Where => both(studentScopeWhere(c.access), branchWhere(c.branchIds, "branchId"));
const staffWhere      = (c: Ctx): Where => both(staffScopeWhere(c.access, "staff.view"), branchWhere(c.branchIds, "branches"));
const attendanceWhere = (c: Ctx): Where => both(attendanceViewWhere(c.access), branchWhere(c.branchIds, "class"));

export class SchoolAnalyticsUseCases {
    constructor(private readonly d: Dependencies) {}

    // ── shared setup ──────────────────────────────────────────────────────
    private async context(access: Access, grant: AnalyticsAccess, query: AnalyticsRangeQueryType, nowMs: number): Promise<Ctx> {
        const period = await this.d.analyticsPeriodService.resolve(grant.schoolId, { from: query.from, to: query.to },
            { lookbackDays: grant.entitlements.lookbackDays, maxRangeDays: grant.entitlements.maxRangeDays }, nowMs);
        const branchIds = resolveBranchFilter(grant.scope, query.branchId);
        return { access, grant, period, periodDto: this.d.analyticsPeriodService.toDto(period), branchIds, query };
    }

    private base(c: Ctx, nowMs: number) {
        return { period: c.periodDto, scope: { level: c.grant.scope.level, branchIds: c.grant.scope.branchIds, branchFilter: c.branchIds }, generatedAt: new Date(nowMs).toISOString() };
    }

    private weekStart(c: Ctx): WeekStart { return c.query.weekStart ?? WEEK_START_DEFAULT; }

    /** A trend series is an advanced feature: refuse it plainly instead of returning a cut-down one. */
    private assertSeriesAllowed(c: Ctx, feature: "advanced" | "attendance"): void {
        if (c.query.granularity && !c.grant.entitlements[feature]) throw new FeatureNotAvailableError(`analytics.${feature}`);
    }

    private async branchRows(rows: Array<{ branchId: string; value: number | null }>): Promise<BranchRow[]> {
        const names = await this.d.analyticsReadRepository.branchNames(rows.map(r => r.branchId));
        return rows.map(r => ({ branchId: r.branchId, name: names.get(r.branchId) ?? null, value: r.value })).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
    }

    // ── building blocks (shared by the overview and the single reports) ───
    private async newEnrolments(c: Ctx): Promise<Comparison> {
        const repo = this.d.analyticsReadRepository, p = c.period, where = studentWhere(c);
        const current = await repo.newEnrolmentCount(where, p.startMs, p.endMs);
        return this.withPrevious(c, current, prev => repo.newEnrolmentCount(where, prev.startMs, prev.endMs));
    }

    private async withPrevious(c: Ctx, current: number | null, previousValue: (prev: ResolvedPeriod["previous"]) => Promise<number | null>): Promise<Comparison> {
        const prev = c.period.previous;
        const label = { from: prev.from, to: prev.to };
        if (!prev.allowed.ok) return compare(current, null, label, prev.allowed.reason);
        return compare(current, await previousValue(prev), label);
    }

    /** Calendar holidays across the current AND previous period, fetched once per request. Attendance on a holiday is left out of every figure. */
    private async holidays(c: Ctx): Promise<DayRange[]> {
        if (!c.holidays) c.holidays = await this.d.analyticsReadRepository.holidayRanges(c.period.previous.allowed.ok ? c.period.previous.from : c.period.range.from, c.period.range.to);
        return c.holidays;
    }

    private async attendanceBlock(c: Ctx) {
        const repo = this.d.analyticsReadRepository, where = attendanceWhere(c), r = c.period.range, holidays = await this.holidays(c);
        const summary = summarize(await repo.attendanceCounts(where, r.from, r.to, holidays));
        const rate = await this.withPrevious(c, summary.rate, async prev => summarize(await repo.attendanceCounts(where, prev.from, prev.to, holidays)).rate);
        return { summary, rate };
    }

    private async staffBlock(c: Ctx) {
        const repo = this.d.analyticsReadRepository, where = staffWhere(c), r = c.period.range;
        const total = (rows: Array<{ count: number }>) => rows.reduce((a, b) => a + b.count, 0);
        const [active, joined] = await Promise.all([repo.activeStaffCount(where), repo.staffJoinCountsByDay(where, r.from, r.to)]);
        const newStaff = await this.withPrevious(c, total(joined), async prev => total(await repo.staffJoinCountsByDay(where, prev.from, prev.to)));
        return { active, newStaff, joined };
    }

    // ── GET /analytics/students ───────────────────────────────────────────
    async students(access: Access, grant: AnalyticsAccess, query: AnalyticsRangeQueryType, nowMs: number = Date.now()) {
        needs(access, "students.view");
        const c = await this.context(access, grant, query, nowMs);
        const repo = this.d.analyticsReadRepository, where = studentWhere(c);

        const [headcount, byBranch] = await Promise.all([repo.studentHeadcount(where), repo.activeStudentsByBranch(where)]);
        return {
            ...this.base(c, nowMs),
            asOf: new Date(nowMs).toISOString(),                      // headcounts are a snapshot of now; the period does not change them
            headcount: { active: metric(headcount.active), inactive: metric(headcount.inactive), graduated: metric(headcount.graduated) },
            byBranch: await this.branchRows(byBranch.map(b => ({ branchId: b.branchId, value: b.count }))),
            definition: "Active students are those marked active and not graduated: the same rule as the plan's student limit and the school dashboard.",
        };
    }

    // ── GET /analytics/enrolments ─────────────────────────────────────────
    async enrolments(access: Access, grant: AnalyticsAccess, query: AnalyticsRangeQueryType, nowMs: number = Date.now()) {
        needs(access, "enrolment.view"); needs(access, "students.view");
        const c = await this.context(access, grant, query, nowMs);
        this.assertSeriesAllowed(c, "advanced");
        const repo = this.d.analyticsReadRepository, where = studentWhere(c), p = c.period;

        const [term, newEnrolments, times] = await Promise.all([
            repo.currentTerm(), this.newEnrolments(c), repo.newEnrolmentTimes(where, p.startMs, p.endMs, MAX_ENROLMENT_RECORDS),
        ]);
        const total = newEnrolments.current ?? 0;
        const complete = total <= MAX_ENROLMENT_RECORDS;

        const notes: DataQualityNote[] = [
            { code: "ENROLMENT_RECORDED_NOT_ADMISSION", message: "New enrolments are students whose FIRST enrolment was recorded in the period. This is the date it was entered, not a verified admission or start date: backdated admissions and bulk imports appear on the day they were keyed in." },
            { code: "ENROLMENT_STATUS_HAS_NO_HISTORY", message: "Withdrawals and transfers are not dated, so enrolment status is reported as of now only and cannot be traced back over time." },
        ];
        if (complete) {
            const bulk = detectBulkRecording(localDatesInSegments(times, p.segments));      // each instant in the zone in force THEN, not the current one
            if (bulk) notes.push({ code: "ENROLMENT_BULK_RECORDING_DETECTED", message: `${bulk.count} of the ${times.length} new enrolments (${Math.round(bulk.share * 100)}%) were recorded on ${bulk.day}. That is typical of an import or a catch-up entry, so the trend for this period may not reflect when students actually joined.`, details: bulk });
        } else notes.push({ code: "ENROLMENT_RESULT_TRUNCATED", message: `More than ${MAX_ENROLMENT_RECORDS} new enrolments: bulk-recording checks and the trend were not produced.` });
        if (!p.previous.allowed.ok) notes.push({ code: "PREVIOUS_PERIOD_UNAVAILABLE", message: "The previous period is outside your plan's historical range, so no comparison is shown." });

        let series: Series | undefined;
        if (c.query.granularity) {
            series = !complete ? { available: false, reason: "too_many_records" } : {
                available: true, granularity: c.query.granularity,
                segments: bucketsFor(p.segments, c.query.granularity, this.weekStart(c)).map(({ segment, buckets }) => {
                    const counts = countPerBucket(times, buckets);
                    return { timeZone: segment.timeZone, points: buckets.map((b, i) => ({ key: b.key, from: b.fromDate, to: b.toDate, value: counts[i] })) };
                }),
            };
        }

        const statuses = term ? await repo.enrolmentStatusCounts(term.id, where) : null;
        return {
            ...this.base(c, nowMs),
            basis: "first_recorded_enrolment" as const,
            isDefinitiveAdmissionFigure: false,
            newEnrolments,
            currentTerm: term && statuses ? { term: termDto(term), byStatus: statuses, total: sum(statuses) } : { available: false, reason: "no_current_term" },
            ...(series ? { series } : {}),
            dataQuality: notes,
        };
    }

    // ── GET /analytics/staff ──────────────────────────────────────────────
    async staff(access: Access, grant: AnalyticsAccess, query: AnalyticsRangeQueryType, nowMs: number = Date.now()) {
        needs(access, "staff.view");
        if (access.scopeOf("staff.view") !== "ALL" && access.scopeOf("staff.view") !== "BRANCH") throw new PermissionDeniedError("staff.view");
        const c = await this.context(access, grant, query, nowMs);
        this.assertSeriesAllowed(c, "advanced");
        const repo = this.d.analyticsReadRepository, where = staffWhere(c), r = c.period.range;

        const [block, byBranch, exited, noJoin] = await Promise.all([
            this.staffBlock(c), repo.activeStaffByBranch(where), repo.staffExitedCount(where, r.from, r.to), repo.activeStaffWithoutJoinDate(where),
        ]);
        const notes: DataQualityNote[] = [];
        if (noJoin > 0) notes.push({ code: "STAFF_JOIN_DATE_MISSING", message: `${noJoin} active staff have no join date, so they cannot be counted as new in any period.`, details: { count: noJoin } });
        if (!c.period.previous.allowed.ok) notes.push({ code: "PREVIOUS_PERIOD_UNAVAILABLE", message: "The previous period is outside your plan's historical range, so no comparison is shown." });

        const series: Series | undefined = c.query.granularity ? {
            available: true, granularity: c.query.granularity,
            segments: bucketsFor(c.period.segments, c.query.granularity, this.weekStart(c)).map(({ segment, buckets }) => {
                const counts = sumDaysPerBucket(block.joined, buckets);
                return { timeZone: segment.timeZone, points: buckets.map((b, i) => ({ key: b.key, from: b.fromDate, to: b.toDate, value: counts[i] })) };
            }),
        } : undefined;

        return {
            ...this.base(c, nowMs),
            asOf: new Date(nowMs).toISOString(),
            headcount: { active: metric(block.active) },
            newStaff: block.newStaff,
            exitedInPeriod: metric(exited),
            byBranch: await this.branchRows(byBranch.map(b => ({ branchId: b.branchId, value: b.count }))),
            ...(series ? { series } : {}),
            dataQuality: notes,
            definition: "Active staff are those marked active and not deleted. New staff are counted by their recorded join date; creating a login account does not make someone employed.",
        };
    }

    // ── GET /analytics/attendance ─────────────────────────────────────────
    async attendance(access: Access, grant: AnalyticsAccess, query: AnalyticsRangeQueryType, nowMs: number = Date.now()) {
        needs(access, "attendance.view");
        const c = await this.context(access, grant, query, nowMs);
        this.assertSeriesAllowed(c, "attendance");
        const repo = this.d.analyticsReadRepository, where = attendanceWhere(c), r = c.period.range;

        const block = await this.attendanceBlock(c);
        const holidays = await this.holidays(c);
        const notes: DataQualityNote[] = [];
        if (!c.period.previous.allowed.ok) notes.push({ code: "PREVIOUS_PERIOD_UNAVAILABLE", message: "The previous period is outside your plan's historical range, so no comparison is shown." });

        let byBranch: BranchRow[] | undefined;
        if (grant.scope.level !== "ASSIGNED") {
            const names = await repo.branchNames(c.branchIds ?? undefined);
            const ids = [...names.keys()];
            if (ids.length > 0) {
                const rows = await repo.attendanceCountsByBranch(attendanceViewWhere(access), ids, r.from, r.to, holidays);
                byBranch = await this.branchRows(rows.map(x => ({ branchId: x.branchId, value: summarize(x.counts).rate })));
            }
            if (grant.scope.level === "ALL" && !c.branchIds) {
                const orphan = await repo.attendanceWithoutClass(attendanceViewWhere(access), r.from, r.to, holidays);
                if (orphan > 0) notes.push({ code: "ATTENDANCE_WITHOUT_CLASS", message: `${orphan} attendance marks have no class recorded. They are in the school total but cannot be assigned to a branch.`, details: { count: orphan } });
            }
        }

        let series: Series | undefined;
        if (c.query.granularity) {
            const daily = await repo.attendanceDaily(where, r.from, r.to, holidays);
            series = {
                available: true, granularity: c.query.granularity,
                segments: bucketsFor(c.period.segments, c.query.granularity, this.weekStart(c)).map(({ segment, buckets }) => ({
                    timeZone: segment.timeZone,
                    points: buckets.map(b => {
                        const merged: Counts = {};
                        for (const day of daily) if (day.day >= b.fromDate && day.day < b.toDate) for (const [k, v] of Object.entries(day.counts)) merged[k as keyof Counts] = (merged[k as keyof Counts] ?? 0) + (v ?? 0);
                        return { key: b.key, from: b.fromDate, to: b.toDate, value: summarize(merged).rate };
                    }),
                })),
            };
        }

        return {
            ...this.base(c, nowMs),
            summary: block.summary,
            rate: block.rate,
            ...(byBranch ? { byBranch } : {}),
            ...(series ? { series } : {}),
            dataQuality: notes,
            definition: "Attendance rate is (present + late) / (present + late + absent). Excused marks are shown separately and left out of the rate (the attendance module's rule). Days nobody marked are not counted.",
        };
    }

    // ── GET /analytics/overview ───────────────────────────────────────────
    async overview(access: Access, grant: AnalyticsAccess, query: AnalyticsRangeQueryType, nowMs: number = Date.now()) {
        const c = await this.context(access, grant, query, nowMs);
        const repo = this.d.analyticsReadRepository;

        const students: Section<{ activeStudents: Metric; newEnrolments: Comparison }> = holds(access, "students.view") && holds(access, "enrolment.view")
            ? { available: true, metrics: { activeStudents: metric((await repo.studentHeadcount(studentWhere(c))).active), newEnrolments: await this.newEnrolments(c) } }
            : unavailable("permission_missing");

        const staffAllowed = holds(access, "staff.view") && ["ALL", "BRANCH"].includes(access.scopeOf("staff.view") as string);
        const staff: Section<{ activeStaff: Metric; newStaff: Comparison }> = staffAllowed
            ? await this.staffBlock(c).then(b => ({ available: true, metrics: { activeStaff: metric(b.active), newStaff: b.newStaff } }))
            : unavailable("permission_missing");

        const attendance: Section<{ rate: Comparison; daysMarked: Metric }> = holds(access, "attendance.view")
            ? await this.attendanceBlock(c).then(b => ({ available: true, metrics: { rate: b.rate, daysMarked: metric(b.summary.daysMarked) } }))
            : unavailable("permission_missing");

        // NOT RELEASED. The contract describes "new login accounts by kind of user" (tenant Membership.createdAt), but no existing
        // permission governs who may see a school's user accounts (there is users.invite and roles.view, no users.view), and the audit
        // records that provisioning writes the founding membership with a database-side time. Releasing it would mean inventing a
        // permission or widening access, so it stays explicitly unavailable until the owner decides. See the Part 2 PR.
        const accounts: Section<never> = unavailable("not_released");

        return { ...this.base(c, nowMs), sections: { students, staff, attendance, accounts } };
    }
}

const sum = (s: EnrolmentStatusCounts): number => s.active + s.withdrawn + s.transferred + s.completed;
const termDto = (t: TermRef) => ({ id: t.id, name: t.name, session: t.sessionName });

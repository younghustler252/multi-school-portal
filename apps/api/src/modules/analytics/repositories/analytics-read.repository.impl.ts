import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { ACTIVE_STUDENT_WHERE } from "../../students/domain/student-eligibility";
import type { Counts } from "../../attendance/domain/attendance.policy";
import { AnalyticsReadRepository, DayRange, EnrolmentStatusCounts, TermRef, Where } from "./analytics-read.repository";
import { addDays, compareLocalDates } from "../domain/time-zone";

const day = (d: string): Date => new Date(`${d}T00:00:00.000Z`);       // a calendar day stored as UTC midnight (the project's date-only convention)
const and = (...parts: Where[]): Where => ({ AND: parts.filter(p => p && Object.keys(p).length > 0) });
const dayKey = (d: Date): string => d.toISOString().slice(0, 10);

export class AnalyticsReadRepositoryImpl implements AnalyticsReadRepository {
    private get db() { return getTenantClient(); }

    async currentTerm(): Promise<TermRef | null> {
        const t = await this.db.term.findFirst({ where: { isCurrent: true }, select: { id: true, name: true, session: { select: { name: true } } } });
        return t ? { id: t.id, name: String(t.name), sessionName: t.session?.name ?? null } : null;
    }

    async branchNames(ids?: string[]): Promise<Map<string, string>> {
        const rows = await this.db.branch.findMany({ where: { deletedAt: null, ...(ids ? { id: { in: ids } } : {}) }, select: { id: true, name: true } });
        return new Map(rows.map(r => [r.id, r.name]));
    }

    // ── students and enrolments ───────────────────────────────────────────

    async studentHeadcount(studentWhere: Where) {
        const [active, inactive, graduated] = await Promise.all([
            this.db.student.count({ where: and(studentWhere, ACTIVE_STUDENT_WHERE as Where) as never }),
            this.db.student.count({ where: and(studentWhere, { isActive: false, graduatedAt: null }) as never }),
            this.db.student.count({ where: and(studentWhere, { graduatedAt: { not: null } }) as never }),
        ]);
        return { active, inactive, graduated };
    }

    async activeStudentsByBranch(studentWhere: Where) {
        const rows = await this.db.student.groupBy({ by: ["branchId"], where: and(studentWhere, ACTIVE_STUDENT_WHERE as Where) as never, _count: { _all: true } });
        return rows.map(r => ({ branchId: r.branchId, count: r._count._all }));
    }

    async enrolmentStatusCounts(termId: string, studentWhere: Where): Promise<EnrolmentStatusCounts> {
        const rows = await this.db.enrolment.groupBy({ by: ["status"], where: { termId, student: studentWhere } as never, _count: { _all: true } });
        const out: EnrolmentStatusCounts = { active: 0, withdrawn: 0, transferred: 0, completed: 0 };
        for (const r of rows) out[r.status as keyof EnrolmentStatusCounts] = r._count._all;
        return out;
    }

    // "First enrolment recorded in the range" = has an enrolment created in the range AND none before it. No raw SQL, and the
    // scope fragment composes straight into the student filter.
    private newlyEnrolled(studentWhere: Where, startMs: number, endMs: number): Where {
        return and(studentWhere,
            { enrolments: { some: { createdAt: { gte: new Date(startMs), lt: new Date(endMs) } } } },
            { enrolments: { none: { createdAt: { lt: new Date(startMs) } } } });
    }

    newEnrolmentCount(studentWhere: Where, startMs: number, endMs: number): Promise<number> {
        return this.db.student.count({ where: this.newlyEnrolled(studentWhere, startMs, endMs) as never });
    }

    async newEnrolmentTimes(studentWhere: Where, startMs: number, endMs: number, take: number): Promise<number[]> {
        const rows = await this.db.student.findMany({
            where: this.newlyEnrolled(studentWhere, startMs, endMs) as never,
            select: { enrolments: { orderBy: { createdAt: "asc" }, take: 1, select: { createdAt: true } } },
            take,
        });
        return rows.map(r => r.enrolments[0]?.createdAt.getTime()).filter((n): n is number => typeof n === "number").sort((a, b) => a - b);
    }

    // ── staff ─────────────────────────────────────────────────────────────

    activeStaffCount(staffWhere: Where): Promise<number> {
        return this.db.staff.count({ where: and(staffWhere, { isActive: true, deletedAt: null }) as never });
    }

    async activeStaffByBranch(staffWhere: Where) {
        const rows = await this.db.staffBranch.groupBy({ by: ["branchId"], where: { staff: and(staffWhere, { isActive: true, deletedAt: null }) } as never, _count: { _all: true } });
        return rows.map(r => ({ branchId: r.branchId, count: r._count._all }));
    }

    async staffJoinCountsByDay(staffWhere: Where, fromDate: string, toDate: string) {
        const rows = await this.db.staff.groupBy({
            by: ["joinDate"],
            where: and(staffWhere, { deletedAt: null, joinDate: { gte: day(fromDate), lt: day(toDate) } }) as never,
            _count: { _all: true },
        });
        return rows.filter(r => r.joinDate).map(r => ({ day: dayKey(r.joinDate as Date), count: r._count._all })).sort((a, b) => (a.day < b.day ? -1 : 1));
    }

    staffExitedCount(staffWhere: Where, fromDate: string, toDate: string): Promise<number> {
        return this.db.staff.count({ where: and(staffWhere, { deletedAt: null, exitDate: { gte: day(fromDate), lt: day(toDate) } }) as never });
    }

    activeStaffWithoutJoinDate(staffWhere: Where): Promise<number> {
        return this.db.staff.count({ where: and(staffWhere, { isActive: true, deletedAt: null, joinDate: null }) as never });
    }

    // ── attendance ────────────────────────────────────────────────────────

    /** Same rule as the attendance module (`holidayOn`): a PUBLISHED calendar event flagged as a holiday, start to end date inclusive. */
    async holidayRanges(fromDate: string, toDate: string): Promise<DayRange[]> {
        const events = await this.db.calendarEvent.findMany({
            where: { isHoliday: true, status: "PUBLISHED", startDate: { lt: day(toDate) }, OR: [{ endDate: { gte: day(fromDate) } }, { endDate: null, startDate: { gte: day(fromDate) } }] },
            select: { startDate: true, endDate: true },
        });
        const clipped = events.map(e => ({
            from: [dayKey(e.startDate), fromDate].sort()[1],
            to:   [addDays(dayKey(e.endDate ?? e.startDate), 1), toDate].sort()[0],
        })).filter(r => compareLocalDates(r.from, r.to) < 0).sort((a, b) => compareLocalDates(a.from, b.from));
        const merged: DayRange[] = [];
        for (const r of clipped) {
            const last = merged[merged.length - 1];
            if (last && compareLocalDates(r.from, last.to) <= 0) { if (compareLocalDates(r.to, last.to) > 0) last.to = r.to; } else merged.push({ ...r });
        }
        return merged;
    }

    /** [from, to) in school-local days, minus holidays. Marks stored with a clock time on a day are still inside that day. */
    private inRange(attendanceWhere: Where, fromDate: string, toDate: string, holidays: DayRange[]): Where {
        const notHoliday: Where = holidays.length ? { NOT: { OR: holidays.map(h => ({ date: { gte: day(h.from), lt: day(h.to) } })) } } : {};
        return and(attendanceWhere, { date: { gte: day(fromDate), lt: day(toDate) } }, notHoliday);
    }

    async attendanceCounts(attendanceWhere: Where, fromDate: string, toDate: string, holidays: DayRange[]): Promise<Counts> {
        const rows = await this.db.attendance.groupBy({ by: ["status"], where: this.inRange(attendanceWhere, fromDate, toDate, holidays) as never, _count: { _all: true } });
        const out: Counts = {};
        for (const r of rows) out[r.status as keyof Counts] = (out[r.status as keyof Counts] ?? 0) + r._count._all;
        return out;
    }

    async attendanceDaily(attendanceWhere: Where, fromDate: string, toDate: string, holidays: DayRange[]) {
        const rows = await this.db.attendance.groupBy({ by: ["date", "status"], where: this.inRange(attendanceWhere, fromDate, toDate, holidays) as never, _count: { _all: true } });
        const byDay = new Map<string, Counts>();
        for (const r of rows) {
            const k = dayKey(r.date as Date);
            const c = byDay.get(k) ?? {};
            c[r.status as keyof Counts] = (c[r.status as keyof Counts] ?? 0) + r._count._all;      // accumulate: two stored instants can fall on one day
            byDay.set(k, c);
        }
        return [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, counts]) => ({ day: d, counts }));
    }

    /**
     * Counts per branch in TWO queries however many branches there are (one grouped read by class and status, then a class -> branch
     * lookup), not one query per branch: a tenant pool has only a few connections, and a fan-out of one query per branch would hold
     * them all for the whole report. Marks with no class belong to no branch and are left out (the use case reports them separately).
     */
    async attendanceCountsByBranch(attendanceWhere: Where, branchIds: string[], fromDate: string, toDate: string, holidays: DayRange[]) {
        const out = new Map<string, Counts>(branchIds.map(id => [id, {}]));
        if (branchIds.length === 0) return [];
        const rows = await this.db.attendance.groupBy({
            by: ["classId", "status"],
            where: this.inRange(and(attendanceWhere, { class: { branchId: { in: branchIds } } }), fromDate, toDate, holidays) as never,
            _count: { _all: true },
        });
        const classIds = [...new Set(rows.map(r => r.classId).filter((c): c is string => !!c))];
        const classes = classIds.length ? await this.db.class.findMany({ where: { id: { in: classIds } }, select: { id: true, branchId: true } }) : [];
        const branchOf = new Map<string, string>(classes.map(c => [c.id, c.branchId]));
        for (const r of rows) {
            const counts = out.get(branchOf.get(r.classId as string) ?? "");
            if (counts) counts[r.status as keyof Counts] = (counts[r.status as keyof Counts] ?? 0) + r._count._all;
        }
        return branchIds.map(branchId => ({ branchId, counts: out.get(branchId)! }));
    }

    attendanceWithoutClass(attendanceWhere: Where, fromDate: string, toDate: string, holidays: DayRange[]): Promise<number> {
        return this.db.attendance.count({ where: this.inRange(and(attendanceWhere, { classId: null }), fromDate, toDate, holidays) as never });
    }
}

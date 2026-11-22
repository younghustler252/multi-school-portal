import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { ACTIVE_STUDENT_WHERE } from "../../students/domain/student-eligibility";
import type { Counts } from "../../attendance/domain/attendance.policy";
import { AnalyticsReadRepository, EnrolmentStatusCounts, TermRef, Where } from "./analytics-read.repository";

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

    async staffJoinDates(staffWhere: Where, fromDate: string, toDate: string): Promise<string[]> {
        const rows = await this.db.staff.findMany({
            where: and(staffWhere, { deletedAt: null, joinDate: { gte: day(fromDate), lt: day(toDate) } }) as never,
            select: { joinDate: true },
        });
        return rows.map(r => dayKey(r.joinDate as Date)).sort();
    }

    staffExitedCount(staffWhere: Where, fromDate: string, toDate: string): Promise<number> {
        return this.db.staff.count({ where: and(staffWhere, { deletedAt: null, exitDate: { gte: day(fromDate), lt: day(toDate) } }) as never });
    }

    activeStaffWithoutJoinDate(staffWhere: Where): Promise<number> {
        return this.db.staff.count({ where: and(staffWhere, { isActive: true, deletedAt: null, joinDate: null }) as never });
    }

    // ── attendance ────────────────────────────────────────────────────────

    private inRange(attendanceWhere: Where, fromDate: string, toDate: string): Where {
        return and(attendanceWhere, { date: { gte: day(fromDate), lt: day(toDate) } });
    }

    async attendanceCounts(attendanceWhere: Where, fromDate: string, toDate: string): Promise<Counts> {
        const rows = await this.db.attendance.groupBy({ by: ["status"], where: this.inRange(attendanceWhere, fromDate, toDate) as never, _count: { _all: true } });
        const out: Counts = {};
        for (const r of rows) out[r.status as keyof Counts] = r._count._all;
        return out;
    }

    async attendanceDaily(attendanceWhere: Where, fromDate: string, toDate: string) {
        const rows = await this.db.attendance.groupBy({ by: ["date", "status"], where: this.inRange(attendanceWhere, fromDate, toDate) as never, _count: { _all: true } });
        const byDay = new Map<string, Counts>();
        for (const r of rows) {
            const k = dayKey(r.date as Date);
            const c = byDay.get(k) ?? {};
            c[r.status as keyof Counts] = r._count._all;
            byDay.set(k, c);
        }
        return [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, counts]) => ({ day: d, counts }));
    }

    async attendanceCountsByBranch(attendanceWhere: Where, branchIds: string[], fromDate: string, toDate: string) {
        return Promise.all(branchIds.map(async branchId => ({
            branchId,
            counts: await this.attendanceCounts(and(attendanceWhere, { class: { branchId } }), fromDate, toDate),
        })));
    }

    attendanceWithoutClass(attendanceWhere: Where, fromDate: string, toDate: string): Promise<number> {
        return this.db.attendance.count({ where: this.inRange(and(attendanceWhere, { classId: null }), fromDate, toDate) as never });
    }

    // ── accounts ──────────────────────────────────────────────────────────

    async newMembershipsByPersona(startMs: number, endMs: number): Promise<Record<string, number>> {
        const rows = await this.db.membership.groupBy({ by: ["persona"], where: { createdAt: { gte: new Date(startMs), lt: new Date(endMs) } }, _count: { _all: true } });
        return Object.fromEntries(rows.map(r => [String(r.persona), r._count._all]));
    }
}

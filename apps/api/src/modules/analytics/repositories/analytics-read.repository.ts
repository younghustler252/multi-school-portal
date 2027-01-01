import type { Counts } from "../../attendance/domain/attendance.policy";

/*
| READ-ONLY QUERIES for school analytics. Every method receives a `where` fragment already limited to what the caller may see
| (built from the existing scope helpers plus the branch filter), so this file never decides authorization itself.
| All counting is done by the database (count / groupBy); no method loads a whole table.
*/
export type Where = Record<string, unknown>;
/** A half-open run of calendar days [from, to), YYYY-MM-DD. */
export interface DayRange { from: string; to: string }
export interface TermRef { id: string; name: string; sessionName: string | null }
export type EnrolmentStatusCounts = { active: number; withdrawn: number; transferred: number; completed: number };

export interface AnalyticsReadRepository {
    currentTerm(): Promise<TermRef | null>;
    branchNames(ids?: string[]): Promise<Map<string, string>>;

    // students and enrolments
    studentHeadcount(studentWhere: Where): Promise<{ active: number; inactive: number; graduated: number }>;
    activeStudentsByBranch(studentWhere: Where): Promise<Array<{ branchId: string; count: number }>>;
    enrolmentStatusCounts(termId: string, studentWhere: Where): Promise<EnrolmentStatusCounts>;
    /** Students whose FIRST enrolment was recorded in [startMs, endMs). */
    newEnrolmentCount(studentWhere: Where, startMs: number, endMs: number): Promise<number>;
    /** The recorded instants (ms) of those first enrolments, ascending, at most `take`. */
    newEnrolmentTimes(studentWhere: Where, startMs: number, endMs: number, take: number): Promise<number[]>;

    // staff (dates are local calendar days, YYYY-MM-DD, compared as dates)
    activeStaffCount(staffWhere: Where): Promise<number>;
    activeStaffByBranch(staffWhere: Where): Promise<Array<{ branchId: string; count: number }>>;
    /** New staff per recorded join DATE in [from, to): grouped by the database, so at most one row per day. */
    staffJoinCountsByDay(staffWhere: Where, fromDate: string, toDate: string): Promise<Array<{ day: string; count: number }>>;
    staffExitedCount(staffWhere: Where, fromDate: string, toDate: string): Promise<number>;
    activeStaffWithoutJoinDate(staffWhere: Where): Promise<number>;

    // attendance (rows are per student per day; `date` is a calendar day)
    /** Published calendar holidays inside [from, to), merged into day ranges. Attendance on these days is left out of every figure. */
    holidayRanges(fromDate: string, toDate: string): Promise<DayRange[]>;
    attendanceCounts(attendanceWhere: Where, fromDate: string, toDate: string, holidays: DayRange[]): Promise<Counts>;
    attendanceDaily(attendanceWhere: Where, fromDate: string, toDate: string, holidays: DayRange[]): Promise<Array<{ day: string; counts: Counts }>>;
    attendanceCountsByBranch(attendanceWhere: Where, branchIds: string[], fromDate: string, toDate: string, holidays: DayRange[]): Promise<Array<{ branchId: string; counts: Counts }>>;
    attendanceWithoutClass(attendanceWhere: Where, fromDate: string, toDate: string, holidays: DayRange[]): Promise<number>;
}

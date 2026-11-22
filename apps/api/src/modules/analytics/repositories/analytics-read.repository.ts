import type { Counts } from "../../attendance/domain/attendance.policy";

/*
| READ-ONLY QUERIES for school analytics. Every method receives a `where` fragment already limited to what the caller may see
| (built from the existing scope helpers plus the branch filter), so this file never decides authorization itself.
| All counting is done by the database (count / groupBy); no method loads a whole table.
*/
export type Where = Record<string, unknown>;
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
    staffJoinDates(staffWhere: Where, fromDate: string, toDate: string): Promise<string[]>;
    staffExitedCount(staffWhere: Where, fromDate: string, toDate: string): Promise<number>;
    activeStaffWithoutJoinDate(staffWhere: Where): Promise<number>;

    // attendance (rows are per student per day; `date` is a calendar day)
    attendanceCounts(attendanceWhere: Where, fromDate: string, toDate: string): Promise<Counts>;
    attendanceDaily(attendanceWhere: Where, fromDate: string, toDate: string): Promise<Array<{ day: string; counts: Counts }>>;
    attendanceCountsByBranch(attendanceWhere: Where, branchIds: string[], fromDate: string, toDate: string): Promise<Array<{ branchId: string; counts: Counts }>>;
    attendanceWithoutClass(attendanceWhere: Where, fromDate: string, toDate: string): Promise<number>;

    // accounts
    newMembershipsByPersona(startMs: number, endMs: number): Promise<Record<string, number>>;
}

import { lockReportSourcesShared } from "../../../infrastructure/database/report-source-lock";

/*
| REM-010: an enrolment puts a student on a class list, which is a report card source (positions, outOf, who gets a card).
| Before an enrolment is changed, its rows are locked (their class and term cannot change underneath) and the shared report-source
| lock is taken for every class and term it is in now and, when the change moves it, the class and term it moves to.
| Runs inside the caller's transaction.
*/
export interface EnrolmentSelector { id?: string; termId?: string; status?: string; studentIds?: string[] }

export async function lockEnrolmentSources(tx: any, which: EnrolmentSelector, next?: { classId?: unknown; termId?: unknown }): Promise<void> {
    const rows: Array<{ classId: string; termId: string }> = which.id
        ? await tx.$queryRaw`SELECT "classId", "termId" FROM "Enrolment" WHERE "id" = ${which.id} FOR UPDATE`
        : await tx.$queryRaw`SELECT "classId", "termId" FROM "Enrolment" WHERE "termId" = ${which.termId} AND "status"::text = ${which.status ?? "active"} AND "studentId" = ANY(${which.studentIds ?? []}::text[]) FOR UPDATE`;
    const moved = rows.map(r => ({ classId: typeof next?.classId === "string" ? next.classId : r.classId, termId: typeof next?.termId === "string" ? next.termId : r.termId }));
    await lockReportSourcesShared(tx, [...rows, ...moved]);
}

import type { Where } from "./analytics-read.repository";

/* READ-ONLY academic queries. Callers pass `where` fragments already limited to what the person may see and to published or locked
   sheets; this file never decides authorization or which results count. */
export interface TermInfo { id: string; name: string; sessionName: string | null; startDate: string; endDate: string; isCurrent: boolean }
export interface ScaleBand { minScore: number; grade: string; remark?: string; isPass: boolean }
export interface GradeGroup { classSubjectId: string; grade: string | null; count: number; sum: number }
export interface ClassSubjectInfo { id: string; classId: string; className: string; branchId: string | null; subjectId: string; subjectName: string }

export interface AnalyticsAcademicsRepository {
    /** The term with that id, or the current term when no id is given. null when there is none. */
    term(termId?: string): Promise<TermInfo | null>;
    /** The given term and the terms before it, oldest first, at most `limit`. */
    termsUpTo(term: TermInfo, limit: number): Promise<TermInfo[]>;
    /** Counted rows grouped by class-subject and grade letter, only rows with a total. */
    gradeGroups(gradeWhere: Where): Promise<GradeGroup[]>;
    /** Per term: how many graded rows and their summed totals. */
    termTotals(gradeWhere: Where, termIds: string[]): Promise<Array<{ termId: string; count: number; sum: number }>>;
    classSubjects(ids: string[]): Promise<ClassSubjectInfo[]>;
    /** The grading scale frozen on each class-subject's sheet when it was published. */
    scales(classSubjectIds: string[]): Promise<Map<string, ScaleBand[] | null>>;
    /** Mark sheets in scope that exist for the term but are not published or locked yet (so they are NOT in any figure). */
    unpublishedSheetCount(classSubjectWhere: Where, termId: string): Promise<number>;
}

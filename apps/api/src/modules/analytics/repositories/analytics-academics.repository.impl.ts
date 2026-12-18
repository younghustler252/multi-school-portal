import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { AnalyticsAcademicsRepository, ClassSubjectInfo, GradeGroup, ScaleBand, TermInfo } from "./analytics-academics.repository";
import type { Where } from "./analytics-read.repository";

const day = (d: Date): string => d.toISOString().slice(0, 10);
export const PUBLISHED_SHEET_STATUSES = ["published", "locked"] as const;

export class AnalyticsAcademicsRepositoryImpl implements AnalyticsAcademicsRepository {
    private get db() { return getTenantClient(); }

    private toTerm(t: { id: string; name: unknown; startDate: Date; endDate: Date; isCurrent: boolean; session: { name: string } | null }): TermInfo {
        return { id: t.id, name: String(t.name), sessionName: t.session?.name ?? null, startDate: day(t.startDate), endDate: day(t.endDate), isCurrent: t.isCurrent };
    }

    async term(termId?: string): Promise<TermInfo | null> {
        const t = await this.db.term.findFirst({
            where: termId ? { id: termId } : { isCurrent: true },
            select: { id: true, name: true, startDate: true, endDate: true, isCurrent: true, session: { select: { name: true } } },
        });
        return t ? this.toTerm(t as never) : null;
    }

    async termsUpTo(term: TermInfo, limit: number): Promise<TermInfo[]> {
        const rows = await this.db.term.findMany({
            where: { startDate: { lte: new Date(`${term.startDate}T00:00:00.000Z`) } },
            orderBy: { startDate: "desc" }, take: limit,
            select: { id: true, name: true, startDate: true, endDate: true, isCurrent: true, session: { select: { name: true } } },
        });
        return rows.map(r => this.toTerm(r as never)).reverse();
    }

    async gradeGroups(gradeWhere: Where): Promise<GradeGroup[]> {
        const rows = await this.db.grade.groupBy({ by: ["classSubjectId", "grade"], where: gradeWhere as never, _count: { _all: true }, _sum: { total: true } });
        return rows.map(r => ({ classSubjectId: r.classSubjectId, grade: r.grade, count: r._count._all, sum: r._sum.total ?? 0 }));
    }

    async termTotals(gradeWhere: Where, termIds: string[]) {
        if (termIds.length === 0) return [];
        const rows = await this.db.grade.groupBy({ by: ["termId"], where: { AND: [gradeWhere, { termId: { in: termIds } }] } as never, _count: { _all: true }, _sum: { total: true } });
        return rows.map(r => ({ termId: r.termId, count: r._count._all, sum: r._sum.total ?? 0 }));
    }

    async classSubjects(ids: string[]): Promise<ClassSubjectInfo[]> {
        if (ids.length === 0) return [];
        const rows = await this.db.classSubject.findMany({ where: { id: { in: ids } }, select: { id: true, classId: true, subjectId: true, class: { select: { name: true, branchId: true } }, subject: { select: { name: true } } } });
        return rows.map(r => ({ id: r.id, classId: r.classId, className: r.class.name, branchId: r.class.branchId ?? null, subjectId: r.subjectId, subjectName: r.subject.name }));
    }

    async scales(classSubjectIds: string[]): Promise<Map<string, ScaleBand[] | null>> {
        if (classSubjectIds.length === 0) return new Map();
        const rows = await this.db.resultSheet.findMany({ where: { classSubjectId: { in: classSubjectIds } }, select: { classSubjectId: true, scale: true } });
        return new Map(rows.map(r => [r.classSubjectId, Array.isArray(r.scale) ? (r.scale as unknown as ScaleBand[]) : null]));
    }

    unpublishedSheetCount(classSubjectWhere: Where, termId: string): Promise<number> {
        return this.db.resultSheet.count({ where: { status: { notIn: [...PUBLISHED_SHEET_STATUSES] }, classSubject: { AND: [classSubjectWhere, { termId }] } } as never });
    }
}

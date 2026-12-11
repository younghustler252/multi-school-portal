import { lockReportSourcesShared } from "../../../infrastructure/database/report-source-lock";
import { classUsage } from "../services/class-rules";
import { Prisma } from "../../../generated/tenant";
import { BaseTenantRepository } from "../../../infrastructure/repository/base.repository";
import {
    ClassMapper,
    SubjectMapper,
    ClassSubjectMapper,
    ClassProgressionMapper,
} from "../mappers/class.mapper";
import {
    ClassEntity,
    SubjectEntity,
    ClassSubjectEntity,
    ClassProgressionEntity,
} from "../domain/class.entity";
import { ClassProgressionResponseData } from "../types/class.types";
import { IClassRepository } from "./class.repository";
import { ClassSubjectAssignmentSource } from "../domain/class.enums";

import { classLedBy } from "../services/teaching-access";
/**
 * REM-010: a class subject is a report card source (the set of subjects decides what a card lists as missing). Lock the row first
 * (its class and term cannot change underneath), then take the shared report-source lock of its class and term, and of the new
 * class and term when the update moves it.
 */
async function lockClassSubjectSources(tx: any, id: string, next?: { classId?: unknown; termId?: unknown }): Promise<void> {
    const rows: Array<{ classId: string; termId: string }> = await tx.$queryRaw`SELECT "classId", "termId" FROM "ClassSubject" WHERE "id" = ${id} FOR UPDATE`;
    const moved = rows.map(r => ({ classId: typeof next?.classId === "string" ? next.classId : r.classId, termId: typeof next?.termId === "string" ? next.termId : r.termId }));
    await lockReportSourcesShared(tx, [...rows, ...moved]);
}

export class ClassRepositoryImpl
    extends BaseTenantRepository<ClassEntity>
    implements IClassRepository
{
    protected readonly modelName = "class";
    private readonly subjectMapper: SubjectMapper;
    private readonly classSubjectMapper: ClassSubjectMapper;
    private readonly classProgressionMapper: ClassProgressionMapper;

    constructor({
        classMapper,
        subjectMapper,
        classSubjectMapper,
        classProgressionMapper,
    }: {
        classMapper: ClassMapper;
        subjectMapper: SubjectMapper;
        classSubjectMapper: ClassSubjectMapper;
        classProgressionMapper: ClassProgressionMapper;
    }) {
        super(classMapper);
        this.subjectMapper = subjectMapper;
        this.classSubjectMapper = classSubjectMapper;
        this.classProgressionMapper = classProgressionMapper;
    }

    async findClassById(id: string): Promise<ClassEntity | null> {
        return this.findById(id);
    }

    async findClassByName(name: string): Promise<ClassEntity | null> {
        return this.findOne({ name });
    }

    async findAllClasses(): Promise<ClassEntity[]> {
        return this.findMany({}, undefined, { name: "asc" });
    }

    async createClass(data: Prisma.ClassUncheckedCreateInput): Promise<ClassEntity> {
        return this.create(data);
    }

    async updateClass(
        id: string,
        data: Prisma.ClassUncheckedUpdateInput,
    ): Promise<ClassEntity> {
        return this.update(id, data);
    }

    async deleteClass(id: string): Promise<ClassEntity> {
        return this.delete(id);
    }

    async findSubjectById(id: string): Promise<SubjectEntity | null> {
        const raw = await this.prisma.subject.findUnique({
            where: { id },
        });

        return raw ? this.subjectMapper.toDomain(raw) : null;
    }


    async setSubjectDefaultTeacher(subjectId: string, staffId: string | null): Promise<SubjectEntity> {
        const raw = await this.prisma.subject.update({
            where: { id: subjectId },
            data: { defaultTeacherId: staffId },
        });

        return this.subjectMapper.toDomain(raw);
    }


    async findSubjectByCode(code: string): Promise<SubjectEntity | null> {
        const raw = await this.prisma.subject.findFirst({
            where: { code },
        });

        return raw ? this.subjectMapper.toDomain(raw) : null;
    }

    async findAllSubjects(): Promise<SubjectEntity[]> {
        const raws = await this.prisma.subject.findMany({
            orderBy: { name: "asc" },
        });

        return raws.map(r => this.subjectMapper.toDomain(r));
    }

    async createSubject(
        data: Prisma.SubjectUncheckedCreateInput,
    ): Promise<SubjectEntity> {
        const raw = await this.prisma.subject.create({
            data,
        });

        return this.subjectMapper.toDomain(raw);
    }

    async updateSubject(
        id: string,
        data: Record<string, any>,
    ): Promise<SubjectEntity> {
        const raw = await this.prisma.subject.update({
            where: { id },
            data,
        });

        return this.subjectMapper.toDomain(raw);
    }

    async deleteSubject(id: string): Promise<SubjectEntity> {
        const raw = await this.prisma.subject.delete({
            where: { id },
        });

        return this.subjectMapper.toDomain(raw);
    }

    async findClassSubjects(
        classId: string,
        termId: string,
    ): Promise<ClassSubjectEntity[]> {
        const raws = await this.prisma.classSubject.findMany({
            where: { classId, termId },
        });

        return raws.map(r => this.classSubjectMapper.toDomain(r));
    }

    async findClassSubject(
        classId: string,
        subjectId: string,
        termId: string,
    ): Promise<ClassSubjectEntity | null> {
        const raw = await this.prisma.classSubject.findUnique({
            where: {
                classId_subjectId_termId: {
                    classId,
                    subjectId,
                    termId,
                },
            },
        });

        return raw ? this.classSubjectMapper.toDomain(raw) : null;
    }

    async findClassSubjectsByTerm(
        classId: string,
        termId: string,
    ): Promise<ClassSubjectEntity[]> {
        const raws = await this.prisma.classSubject.findMany({
            where: { classId, termId },
        });

        return raws.map(r => this.classSubjectMapper.toDomain(r));
    }

    async findClassSubjectsBySubjectAndTerm(
        subjectId: string,
        termId: string,
    ): Promise<ClassSubjectEntity[]> {
        const raws = await this.prisma.classSubject.findMany({
            where: { subjectId, termId },
        });

        return raws.map(r => this.classSubjectMapper.toDomain(r));
    }

    async assignSubject(data: {
        classId: string;
        subjectId: string;
        staffId: string;
        termId: string;
        assignedVia: ClassSubjectAssignmentSource;
    }): Promise<ClassSubjectEntity> {
        const raw = await this.prisma.$transaction(async tx => {
            await lockReportSourcesShared(tx, [data]);
            return tx.classSubject.create({ data });
        });

        return this.classSubjectMapper.toDomain(raw);
    }

    async updateClassSubject(
        id: string,
        data: Prisma.ClassSubjectUncheckedUpdateInput,
    ): Promise<ClassSubjectEntity> {
        const raw = await this.prisma.$transaction(async tx => {
            await lockClassSubjectSources(tx, id, data);
            return tx.classSubject.update({ where: { id }, data });
        });

        return this.classSubjectMapper.toDomain(raw);
    }

    async removeSubject(id: string): Promise<void> {
        await this.prisma.$transaction(async tx => {
            await lockClassSubjectSources(tx, id);
            await tx.classSubject.delete({ where: { id } });
        });
    }

    async findStaffAssignments(
        staffId: string,
        termId: string,
    ): Promise<Array<{
        classSubjectId: string;
        classId: string;
        className: string;
        subjectId: string;
        subjectName: string;
        subjectCode: string | null;
    }>> {
        const raws = await this.prisma.classSubject.findMany({
            where: { staffId, termId },
            include: {
                class: true,
                subject: true,
            },
            orderBy: {
                class: {
                    name: "asc",
                },
            },
        });

        return raws.map(r => ({
            classSubjectId: r.id,
            classId: r.classId,
            className: r.class.name,
            subjectId: r.subjectId,
            subjectName: r.subject.name,
            subjectCode: r.subject.code,
        }));
    }

    async findClassSubjectsEnriched(classId: string, termId: string): Promise<Array<{
        classSubjectId: string | null;
        classId:        string;
        className:      string;
        subjectId:      string;
        subjectName:    string;
        subjectCode:    string | null;
        staffId:        string | null;
        termId:         string;
        assignedVia:    ClassSubjectAssignmentSource | null;
    }>> {
        const cls = await this.prisma.class.findUnique({ where: { id: classId } });
        if (!cls) return [];

        const allSubjects = await this.prisma.subject.findMany({ orderBy: { name: "asc" } });
        const existingRows = await this.prisma.classSubject.findMany({ where: { classId, termId } });
        const rowBySubjectId = new Map(existingRows.map(r => [r.subjectId, r]));

        return allSubjects.map(subject => {
            const row = rowBySubjectId.get(subject.id);
            return {
                classSubjectId: row?.id ?? null,
                classId,
                className:   cls.name,
                subjectId:   subject.id,
                subjectName: subject.name,
                subjectCode: subject.code,
                staffId:     row?.staffId ?? null,
                termId,
                assignedVia: (row?.assignedVia as ClassSubjectAssignmentSource) ?? null,
            };
        });
    }
    async findSubjectNamesByClassSubjectIds(
        ids: string[],
    ): Promise<Map<string, string>> {
        const raws = await this.prisma.classSubject.findMany({
            where: { id: { in: ids } },
            include: { subject: true },
        });

        return new Map(
            raws.map(r => [r.id, r.subject.name]),
        );
    }

    async findAllClassesEnriched(
        termId: string | null,
        branchIds?: string[],
    ): Promise<Array<{
        id: string;
        name: string;
        level: string | null;
        capacity: number | null;
        classTeacherId: string | null;
        branchId: string;
        branchName: string | null;
        studentCount: number;
        createdAt: Date;
    }>> {
        const classes = await this.prisma.class.findMany({
            where: branchIds ? { branchId: { in: branchIds } } : {},
            include: { branch: { select: { name: true } } },
            orderBy: { name: "asc" },
        });

        if (classes.length === 0) return [];

        const counts = termId
            ? await this.prisma.enrolment.groupBy({
                by: ["classId"],
                where: {
                    classId: { in: classes.map(c => c.id) },
                    termId,
                    status: "active",
                },
                _count: { _all: true },
            })
            : [];

        const countMap = new Map(
            counts.map(c => [c.classId, c._count._all]),
        );

        return classes.map(c => ({
            id: c.id,
            name: c.name,
            level: c.level,
            capacity: c.capacity,
            classTeacherId: c.classTeacherId,
            branchId: c.branchId,
            branchName: c.branch.name,
            studentCount: countMap.get(c.id) ?? 0,
            createdAt: c.createdAt,
        }));
    }

    async findClassByIdEnriched(
        id: string,
        termId: string | null,
    ): Promise<{
        id: string;
        name: string;
        level: string | null;
        capacity: number | null;
        classTeacherId: string | null;
        branchId: string;
        branchName: string | null;
        studentCount: number;
        createdAt: Date;
    } | null> {
        const cls = await this.prisma.class.findUnique({
            where: { id },
            include: { branch: { select: { name: true } } },
        });

        if (!cls) return null;

        let studentCount = 0;

        if (termId) {
            studentCount = await this.prisma.enrolment.count({
                where: {
                    classId: id,
                    termId,
                    status: "active",
                },
            });
        }

        return {
            id: cls.id,
            name: cls.name,
            level: cls.level,
            capacity: cls.capacity,
            classTeacherId: cls.classTeacherId,
            branchId: cls.branchId,
            branchName: cls.branch.name,
            studentCount,
            createdAt: cls.createdAt,
        };
    }

    async findBranchById(id: string) {
        return this.prisma.branch.findUnique({ where: { id }, select: { id: true, name: true, isActive: true, deletedAt: true } });
    }

    async findMainBranch() {
        return this.prisma.branch.findFirst({ where: { isMain: true, deletedAt: null }, select: { id: true, name: true } });
    }

    async countEnrolmentsForMove(classId: string, termId: string | null): Promise<number> {
        return this.prisma.enrolment.count({ where: termId ? { classId, termId } : { classId, status: "active" } });
    }

    async findAllClassProgressions(): Promise<Array<{ fromClassId: string; toClassId: string | null }>> {
        return this.prisma.classProgression.findMany({ select: { fromClassId: true, toClassId: true } });
    }

    async findClassProgression(
        fromClassId: string,
    ): Promise<ClassProgressionEntity | null> {
        const raw = await this.prisma.classProgression.findUnique({
            where: { fromClassId },
        });

        return raw
            ? this.classProgressionMapper.toDomain(raw)
            : null;
    }

    async setClassProgression(
        data: Prisma.ClassProgressionUncheckedCreateInput,
    ): Promise<ClassProgressionEntity> {
        const raw = await this.prisma.classProgression.upsert({
            where: {
                fromClassId: data.fromClassId,
            },
            create: data,
            update: {
                toClassId: data.toClassId,
            },
        });

        return this.classProgressionMapper.toDomain(raw);
    }

    async findClassProgressionEnriched(
        fromClassId: string,
    ): Promise<ClassProgressionResponseData | null> {
        const raw = await this.prisma.classProgression.findUnique({
            where: { fromClassId },
            include: {
                fromClass: true,
                toClass: true,
            },
        });

        if (!raw) return null;

        return {
            id: raw.id,
            fromClassId: raw.fromClassId,
            fromClassName: raw.fromClass.name,
            toClassId: raw.toClassId,
            toClassName: raw.toClass?.name ?? null,
            createdAt: raw.createdAt,
            updatedAt: raw.updatedAt,
        };
    }

    async countActiveAssignmentsOf(staffId: string): Promise<number> {
        const [subjects, classes] = await Promise.all([
            this.prisma.classSubject.count({ where: { staffId, term: { isCurrent: true } } }),
            this.prisma.class.count({ where: classLedBy(staffId) as any }),
        ]);
        return subjects + classes;
    }

    async findClassesByClassTeacher(
        staffId: string,
    ): Promise<Array<{
        classId: string;
        className: string;
        studentCount: number;
    }>> {
        const classes = await this.prisma.class.findMany({
            where: { classTeacherId: staffId },
            orderBy: { name: "asc" },
        });

        if (classes.length === 0) return [];

        const currentTerm = await this.prisma.term.findFirst({
            where: { isCurrent: true },
        });

        const counts = currentTerm
            ? await this.prisma.enrolment.groupBy({
                by: ["classId"],
                where: {
                    classId: { in: classes.map(c => c.id) },
                    termId: currentTerm.id,
                    status: "active",
                },
                _count: { _all: true },
            })
            : [];

        const countMap = new Map(
            counts.map(c => [c.classId, c._count._all]),
        );

        return classes.map(c => ({
            classId: c.id,
            className: c.name,
            studentCount: countMap.get(c.id) ?? 0,
        }));
    }

    async findClassSubjectById(
        id: string,
    ): Promise<ClassSubjectEntity | null> {
        const raw = await this.prisma.classSubject.findUnique({
            where: { id },
        });

        return raw
            ? this.classSubjectMapper.toDomain(raw)
            : null;
    }

    // ClassRepositoryImpl — new method
    async clearManualOverride(id: string): Promise<void> {
        await this.prisma.$transaction(async tx => {
            await lockClassSubjectSources(tx, id);
            await tx.classSubject.delete({ where: { id } });
        });
    }

    async deleteClassIfUnused(id: string): Promise<Record<string, number> | null> {
        return this.prisma.$transaction(async tx => {
            const used = await classUsage(tx as any, id);
            if (Object.keys(used).length > 0) return used;
            await tx.classProgression.deleteMany({ where: { fromClassId: id } });
            await tx.class.delete({ where: { id } });
            return null;
        });
    }

    async createClassSubjects(rows: Array<{ classId: string; subjectId: string; staffId: string | null; termId: string; assignedVia: string }>): Promise<number> {
        if (!rows.length) return 0;
        return this.prisma.$transaction(async tx => {
            await lockReportSourcesShared(tx, rows);
            return (await tx.classSubject.createMany({ data: rows as any, skipDuplicates: true })).count;
        });
    }

    countGradesForAssignment(classSubjectId: string): Promise<number> {
        return this.prisma.grade.count({ where: { classSubjectId } });
    }

    async seedTermAssignments(termId: string, plan: (existing: Array<{ classId: string; subjectId: string }>) => Array<Record<string, any>>): Promise<number> {
        return this.prisma.$transaction(async tx => {
            const existing = await tx.classSubject.findMany({ where: { termId }, select: { classId: true, subjectId: true } });
            const rows = plan(existing).map(r => ({ ...r, termId }));
            if (!rows.length) return 0;
            await lockReportSourcesShared(tx, rows as Array<{ classId: string; termId: string }>);
            return (await tx.classSubject.createMany({ data: rows as any, skipDuplicates: true })).count;
        }, { maxWait: 5000, timeout: 30000 });
    }
}

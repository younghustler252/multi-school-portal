import { Prisma } from "../../../generated/tenant";
import { BaseTenantRepository } from "../../../infrastructure/repository/base.repository";
import { EnrolmentMapper } from "../mappers/enrolment.mapper";
import { EnrolmentEntity } from "../domain/enrolment.entity";
import { IEnrolmentRepository } from "./enrolment.repository";
import { StudentSummary, EnrolmentTx } from "./enrolment.repository";
import { lockClass, activeInClass } from "../services/class-seats";
import { lockReportSourcesShared, SourceKey } from "../../../infrastructure/database/report-source-lock";
import { lockEnrolmentSources } from "../services/enrolment-source-lock";


export class EnrolmentRepositoryImpl
    extends BaseTenantRepository<EnrolmentEntity>
    implements IEnrolmentRepository
{
    protected readonly modelName = "enrolment";

    constructor({ enrolmentMapper }: { enrolmentMapper: EnrolmentMapper }) {
        super(enrolmentMapper);
    }

    async bulkCreate(data: Prisma.EnrolmentUncheckedCreateInput[]): Promise<EnrolmentEntity[]> {
        const results = await this.prisma.$transaction(async tx => {
            await lockReportSourcesShared(tx, data as SourceKey[]);
            const out = [];
            for (const d of data) out.push(await tx.enrolment.create({ data: d }));
            return out;
        });
        return this.mapMany(results);
    }

    async update(id: string, data: Prisma.EnrolmentUncheckedUpdateInput): Promise<EnrolmentEntity> {
        const result = await this.prisma.$transaction(async tx => {
            await lockEnrolmentSources(tx, { id }, data);
            return tx.enrolment.update({ where: { id }, data });
        });
        const mapped = this.mapOne(result);
        if (!mapped) throw new Error("Failed to map updated enrolment");
        return mapped;
    }



    async findByStudentAndTerm(studentId: string, termId: string): Promise<EnrolmentEntity | null> {
        return this.findOne({ studentId, termId });
    }

    async findByClass(classId: string, termId: string): Promise<EnrolmentEntity[]> {
        return this.findMany({ classId, termId });
    }

    async findByStudent(studentId: string): Promise<EnrolmentEntity[]> {
        return this.findMany({ studentId });
    }

    async countByClass(classId: string, termId: string): Promise<number> {
        return this.count({ classId, termId, status: "active" });
    }


    async getStudentSummary(studentId: string): Promise<StudentSummary> {
        const student = await this.prisma.student.findUnique({
            where:  { id: studentId },
            select: { id: true, firstName: true, lastName: true },
        });

        return {
            id:        student?.id        ?? studentId,
            firstName: student?.firstName ?? "Unknown",
            lastName:  student?.lastName  ?? "",
        };
    }

    transaction<T>(work: (tx: EnrolmentTx) => Promise<T>): Promise<T> {
        return this.prisma.$transaction(async raw => work({
            lockAndCount: async (classId, termId) => { await lockClass(raw as any, classId); return activeInClass(raw as any, classId, termId); },
            create: async data => { await lockReportSourcesShared(raw, [data as SourceKey]); return raw.enrolment.create({ data }); },
            createMany: async rows => {
                await lockReportSourcesShared(raw, rows as SourceKey[]);
                await raw.enrolment.createMany({ data: rows.map(r => ({ ...r, status: "active" as const })), skipDuplicates: true });
            },
            update: async (id, data) => { await lockEnrolmentSources(raw, { id }, data); return raw.enrolment.update({ where: { id }, data: data as any }); },
            completeActive: async (termId, studentIds) => {
                await lockEnrolmentSources(raw, { termId, status: "active", studentIds });
                await raw.enrolment.updateMany({ where: { termId, status: "active", studentId: { in: studentIds } }, data: { status: "completed" } });
            },
            studentBranches: ids => raw.student.findMany({ where: { id: { in: ids } }, select: { id: true, branchId: true } }),
            graduate: async (ids, at, termId) => { await raw.student.updateMany({ where: { id: { in: ids }, graduatedAt: null }, data: { graduatedAt: at, graduatedTermId: termId } }); },
        }), { maxWait: 5000, timeout: 30000 });
    }
}

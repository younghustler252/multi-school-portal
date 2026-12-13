import type { Access } from "../../../foundation/access.service";
import { AuditService } from "../../audit/services/audit.service";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import type { ReportCardBuilder } from "../services/report-card-builder.service";
import { mayWorkOnClass } from "../services/report-card-scope";
import { reportCardErrors } from "../domain/report-cards.errors";
import { withTenantTransaction } from "../../../infrastructure/database/prisma/prisma.client";
import type { ReportCardLifecycleService, TxRunner } from "../services/report-card-lifecycle.service";
import { AppError } from "../../../shared/errors/domain.errors";
import { GenerateDtoType } from "../dtos/report-card.dto";

interface Dependencies { reportCardsRepository: ReportCardsRepository; reportCardBuilder: ReportCardBuilder; reportCardLifecycleService: ReportCardLifecycleService; auditService: AuditService }

export type SkipReason = "not_on_class_list" | "already_published" | "revision_locked" | "not_backfilled";

/*
| GENERATE (or rebuild) DRAFT REPORT CARDS for a class and term. Reads PUBLISHED mark sheets only.
|  - everyone on the class list is ranked, so the overall position is the real position in the class
|  - the content goes into a DRAFT REVISION of the card (never onto a released one). An open draft is rebuilt from the sheets as they are now and KEEPS its remarks
|  - a card that is released and has nothing open is never touched here (amend it or take it back first); one whose revision is in review is skipped too
|  - subjects whose sheet is not published yet show as "missing", they are not counted as 0
|  - the class teacher (ASSIGNED) or an administrator (ALL) may do this
*/
export class GenerateReportCardsUseCase {
    constructor(private readonly d: Dependencies, private readonly tx: TxRunner = withTenantTransaction) {}

    async execute(dto: GenerateDtoType, schoolId: string, access: Access, actor: { userId: string }, now: Date = new Date()) {
        const repo = this.d.reportCardsRepository;
        const termId = dto.termId ?? (await repo.currentTerm())?.id;
        if (!termId) throw reportCardErrors.termNotFound();
        const ctx = await this.d.reportCardBuilder.loadClass(dto.classId, termId);
        if (!ctx) throw reportCardErrors.classNotFound();
        if (!mayWorkOnClass(access, ctx.cls.classTeacherId)) throw reportCardErrors.notYourClass();
        if (!ctx.subjects.some(s => s.published)) throw reportCardErrors.nothingPublished();

        const onList = new Set(ctx.students.map(s => s.id));
        const wanted = dto.studentIds ? [...new Set(dto.studentIds)] : ctx.students.map(s => s.id);
        const skipped: Array<{ studentId: string; reason: SkipReason }> = wanted.filter(id => !onList.has(id)).map(id => ({ studentId: id, reason: "not_on_class_list" }));
        const targets = wanted.filter(id => onList.has(id));

        const attendance = await repo.attendanceByStudent(termId, targets);
        let created = 0, updated = 0;

        await this.tx(async () => {
            for (const studentId of targets) {
                const r = ctx.results.get(studentId)!;
                try {
                    const saved = await this.d.reportCardLifecycleService.saveDraft({
                        studentId, termId, classId: ctx.cls.id, actor, now,
                        content: {
                            snapshot: this.d.reportCardBuilder.snapshotFor(ctx, studentId, attendance.get(studentId) ?? [], now), sourceFingerprint: ctx.fingerprint,
                            totalScore: r.totalScore, averageScore: r.averageScore, position: r.position, totalStudents: r.outOf || null,
                        },
                    });
                    if (saved.outcome === "skipped_released") skipped.push({ studentId, reason: "already_published" });
                    else if (saved.slotCreated) created++; else updated++;
                } catch (e) {
                    const code = e instanceof AppError ? e.code : null;
                    if (code === "REPORT_CARD_REVISION_LOCKED") skipped.push({ studentId, reason: "revision_locked" });
                    else if (code === "REPORT_CARD_NOT_BACKFILLED") skipped.push({ studentId, reason: "not_backfilled" });
                    else throw e;
                }
            }
        });

        await this.d.auditService.log({
            userId: actor.userId, schoolId, action: "report_cards.generated", entity: "ReportCard", module: "report_cards",
            newValue: { classId: ctx.cls.id, termId, created, updated, skipped: skipped.length, subjectsPublished: ctx.subjects.filter(s => s.published).length, subjectsTotal: ctx.subjects.length },
        });
        return {
            classId: ctx.cls.id, termId, created, updated, skipped,
            subjects: { published: ctx.subjects.filter(s => s.published).length, total: ctx.subjects.length, missing: ctx.subjects.filter(s => !s.published).map(s => s.subjectName) },
        };
    }
}

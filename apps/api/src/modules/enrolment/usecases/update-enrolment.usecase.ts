import { AuditService } from "../../audit/services/audit.service";
import { IEnrolmentRepository } from "../repositories/enrolment.repository";
import { IStudentRepository } from "../../students/repositories/student.repository";
import { IClassRepository } from "../../classes/repositories/class.repository";
import { EnrolmentPresenter, EnrolmentResponse } from "../services/enrolment-presenter";
import { wouldOverflow } from "../services/class-seats";
import { sameBranch } from "../services/branch-rule";
import { enrolmentErrors } from "../domain/enrolment.errors";
import { EnrolmentActor } from "../domain/enrolment.types";
import { UpdateEnrolmentDtoType } from "../dtos/enrolment.dto";

interface Dependencies {
    enrolmentRepository: IEnrolmentRepository; studentRepository: IStudentRepository; classRepository: IClassRepository;
    enrolmentPresenter: EnrolmentPresenter; auditService: AuditService;
}


/*
| CHANGE AN ENROLMENT, one of two things per request:
|   status  an ACTIVE enrolment can become withdrawn / transferred / completed; a closed one can only go back to
|           active (the student must be active and the class must have room)
|   classId move an ACTIVE enrolment to another class in the same term (room is checked)
| Every change is audited with names and the optional reason.
*/
export class UpdateEnrolmentUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(schoolId: string, id: string, dto: UpdateEnrolmentDtoType, actor: EnrolmentActor): Promise<EnrolmentResponse> {
        const d = this.d;
        const enrolment = await d.enrolmentRepository.findById(id);
        if (!enrolment) throw enrolmentErrors.notFound();
        const before = await d.enrolmentPresenter.one(enrolment);

        let targetClassId = enrolment.classId;
        let data: Record<string, unknown> = {};
        let action = "enrolment.status_changed";

        if (dto.classId !== undefined) {
            if (enrolment.status !== "active") throw enrolmentErrors.notActive();
            if (dto.classId === enrolment.classId) throw enrolmentErrors.sameClass();
            const target = await d.classRepository.findClassById(dto.classId);
            if (!target) throw enrolmentErrors.classNotFound();
            const owner = await d.studentRepository.findById(enrolment.studentId);
            if (!sameBranch(owner?.branchId, target.branchId)) throw enrolmentErrors.studentBranchMismatch({ student: before.student?.name ?? null, class: target.name });
            targetClassId = dto.classId; data = { classId: dto.classId }; action = "enrolment.moved";
        } else if (dto.status !== undefined) {
            if (dto.status === enrolment.status) return before;                       // nothing to change
            const reopening = dto.status === "active";
            if (reopening ? enrolment.status === "active" : enrolment.status !== "active") throw enrolmentErrors.statusInvalid(enrolment.status, dto.status);
            if (reopening) {
                const student = await d.studentRepository.findById(enrolment.studentId);
                if (!student?.isActive) throw enrolmentErrors.studentInactive();
                if (student.graduatedAt) throw enrolmentErrors.studentGraduated();   // reopening a graduate's old enrolment is not a way back in
            }
            data = { status: dto.status };
        }

        const needsSeat = "classId" in data || data.status === "active";
        const cls = needsSeat ? await d.classRepository.findClassById(targetClassId) : null;
        const saved = await d.enrolmentRepository.transaction(async tx => {
            // The row first, with the destination: nothing else is locked or counted before this (P5-02). What was read above may be stale, so
            // the row as it is NOW decides: a changed class, term or status means someone else got there first.
            const row = await tx.lockEnrolment(id, "classId" in data ? targetClassId : undefined);
            if (row && (row.classId !== enrolment.classId || row.termId !== enrolment.termId || row.status !== enrolment.status)) throw enrolmentErrors.changedMeanwhile();
            if (needsSeat) {
                const enrolled = await tx.lockAndCount(targetClassId, enrolment.termId);
                if (wouldOverflow(cls?.capacity, enrolled, 1)) throw enrolmentErrors.classFull({ capacity: cls!.capacity!, enrolled, requested: 1 });
            }
            return tx.update(id, data);
        });

        const after = await d.enrolmentPresenter.one(saved);
        await d.auditService.log({
            userId: actor.userId, schoolId, action, entity: "Enrolment", entityId: id,
            oldValue: { student: before.student?.name ?? null, class: before.class?.name ?? null, status: before.status },
            newValue: { class: after.class?.name ?? null, status: after.status, ...(dto.reason ? { reason: dto.reason } : {}) },
        });
        return after;
    }
}

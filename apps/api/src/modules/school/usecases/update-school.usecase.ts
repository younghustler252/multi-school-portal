import { ISchoolRepository } from "../repositories/school.repository";
import { SchoolMapper, SchoolResponseData } from "../mappers/school.mapper";
import { AuditService } from "../../audit/services/audit.service";
import { schoolErrors } from "../domain/school.errors";
import { isVerified } from "../domain/school.policy";
import { UpdateSchoolDtoType } from "../dtos/school.dto";

/** Analytics hook: keeps the school's time zone effective-dated so old reports are never reinterpreted (see modules/analytics). */
interface TimeZoneHistoryRecorder {
    recordChange(input: { schoolId: string; previousZone: string; newZone: string; schoolCreatedAt: Date; changedById: string | null; at: Date }): Promise<void>;
}
interface Dependencies { schoolRepository: ISchoolRepository; schoolMapper: SchoolMapper; auditService: AuditService; schoolTimeZoneService?: TimeZoneHistoryRecorder }

// Verification was granted for a specific name, category and ownership type; those change only through the platform
const LOCKED_AFTER_VERIFICATION = ["name", "schoolCategory", "schoolOwnership"] as const;

export class UpdateSchoolUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(schoolId: string, actorUserId: string, dto: UpdateSchoolDtoType): Promise<SchoolResponseData> {
        const d = this.d;
        const school = await d.schoolRepository.findById(schoolId);
        if (!school) throw schoolErrors.notFound();

        if (isVerified(school)) {
            const locked = LOCKED_AFTER_VERIFICATION.filter(f => dto[f] !== undefined && dto[f] !== school[f]);
            if (locked.length) throw schoolErrors.fieldLocked([...locked]);
        }

        if (dto.email && dto.email !== school.email && await d.schoolRepository.findByEmail(dto.email)) {
            throw schoolErrors.emailTaken();
        }

        const before: Record<string, unknown> = {};
        const after:  Record<string, unknown> = {};
        for (const [key, value] of Object.entries(dto)) {
            const current = (school as unknown as Record<string, unknown>)[key];
            if (value !== undefined && value !== current) { before[key] = current; after[key] = value; }
        }
        if (!Object.keys(after).length) return d.schoolMapper.toResponse(school);

        const updated = await d.schoolRepository.update(schoolId, after);
        await d.auditService.log({
            userId: actorUserId, schoolId, action: "school.updated", entity: "School", entityId: schoolId,
            oldValue: before, newValue: after,
        });

        // The update above is already saved, so a failure here must not fail the request. Analytics falls back to treating the
        // new zone as starting now when its history has not caught up, so a missed record never rewrites the past.
        if (typeof after.timezone === "string" && typeof before.timezone === "string") {
            try {
                await d.schoolTimeZoneService?.recordChange({ schoolId, previousZone: before.timezone, newZone: after.timezone, schoolCreatedAt: school.createdAt, changedById: actorUserId, at: new Date() });
            } catch (err) {
                console.error("[analytics] could not record the school's time zone change", { schoolId, err });
            }
        }
        return d.schoolMapper.toResponse(updated);
    }
}

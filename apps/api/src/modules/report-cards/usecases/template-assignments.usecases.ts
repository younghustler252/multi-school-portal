import { z } from "zod";
import type { Access } from "../../../foundation/access.service";
import { AppError, NotFoundError } from "../../../shared/errors/domain.errors";
import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { TEMPLATE_CATALOG } from "../../../infrastructure/pdf/report-card.html";
import type { TemplateAssignmentsRepository } from "../repositories/template-assignments.repository";

export const MANAGE_TEMPLATES = "report_cards.templates.manage";
export const AssignmentDto = z.object({
	scopeType: z.enum(["branch", "level", "class"]),
	scopeId: z.string().min(1).max(120),
	termId: z.string().max(120).optional(),
	templateKey: z.string().min(1).max(60),
}).strict();
export const AssignmentParams = z.object({ id: z.string().uuid() });

interface Deps { templateAssignmentsRepository: TemplateAssignmentsRepository; auditService: { log(e: Record<string, unknown>): Promise<unknown> } }

/*
| W6: template assignments (branch, level or class, optionally for one term). Staff with report_cards.templates.manage at ALL scope only; the school-wide default stays in school settings.
| Changing an assignment affects reports released AFTER the change: released revisions keep the look they were frozen with (W2). Chosen ids and the template key are validated here.
*/
export class TemplateAssignmentsUseCases {
	constructor(private readonly d: Deps) {}
	private guard(access: Access) {
		if (access.persona !== "STAFF" || access.scopeOf(MANAGE_TEMPLATES) !== "ALL") throw new AppError("You do not have permission to manage report card templates", 403, true, "FORBIDDEN");
	}
	async list(access: Access) { this.guard(access); return this.d.templateAssignmentsRepository.list(); }

	async put(input: z.infer<typeof AssignmentDto>, schoolId: string, access: Access, actor: { userId: string }) {
		this.guard(access);
		if (!TEMPLATE_CATALOG.some(t => t.key === input.templateKey)) throw new AppError("Unknown report card template", 400, true, "REPORT_TEMPLATE_UNKNOWN");
		const db = getTenantClient();
		const found = input.scopeType === "branch" ? await db.branch.findUnique({ where: { id: input.scopeId }, select: { id: true } })
			: input.scopeType === "class" ? await db.class.findUnique({ where: { id: input.scopeId }, select: { id: true } })
			: await db.class.findFirst({ where: { level: input.scopeId }, select: { id: true } });
		if (!found) throw new NotFoundError(input.scopeType === "level" ? "Level" : input.scopeType === "branch" ? "Branch" : "Class");
		if (input.termId && !(await db.term.findUnique({ where: { id: input.termId }, select: { id: true } }))) throw new NotFoundError("Term");
		const row = await this.d.templateAssignmentsRepository.upsert({ scopeType: input.scopeType, scopeId: input.scopeId, termId: input.termId ?? "", templateKey: input.templateKey, actorId: actor.userId });
		await this.d.auditService.log({ userId: actor.userId, schoolId, action: "report_cards.template_assigned", entity: "ReportTemplateAssignment", entityId: row.id, module: "report_cards", newValue: { scopeType: row.scopeType, scopeId: row.scopeId, termId: row.termId, templateKey: row.templateKey } });
		return row;
	}

	async remove(id: string, schoolId: string, access: Access, actor: { userId: string }) {
		this.guard(access);
		if (!(await this.d.templateAssignmentsRepository.remove(id))) throw new NotFoundError("Template assignment");
		await this.d.auditService.log({ userId: actor.userId, schoolId, action: "report_cards.template_assignment_removed", entity: "ReportTemplateAssignment", entityId: id, module: "report_cards" });
	}
}

import { randomUUID } from "node:crypto";
import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";

export type AssignmentScope = "branch" | "level" | "class";
export interface TemplateAssignment { id: string; scopeType: AssignmentScope; scopeId: string; termId: string; templateKey: string; createdAt: Date; updatedAt: Date }

const COLUMNS = `"id", "scopeType", "scopeId", "termId", "templateKey", "createdAt", "updatedAt"`;

export class TemplateAssignmentsRepository {
	private get db() { return getTenantClient(); }

	list(): Promise<TemplateAssignment[]> {
		return this.db.$queryRawUnsafe<TemplateAssignment[]>(`SELECT ${COLUMNS} FROM "ReportTemplateAssignment" ORDER BY "scopeType", "scopeId", "termId"`);
	}
	async upsert(a: { scopeType: AssignmentScope; scopeId: string; termId: string; templateKey: string; actorId: string | null }): Promise<TemplateAssignment> {
		const [row] = await this.db.$queryRawUnsafe<TemplateAssignment[]>(
			`INSERT INTO "ReportTemplateAssignment" ("id", "scopeType", "scopeId", "termId", "templateKey", "createdById", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
			 ON CONFLICT ("scopeType", "scopeId", "termId") DO UPDATE SET "templateKey" = EXCLUDED."templateKey", "updatedAt" = EXCLUDED."updatedAt" RETURNING ${COLUMNS}`,
			randomUUID(), a.scopeType, a.scopeId, a.termId, a.templateKey, a.actorId, new Date());
		return row;
	}
	async remove(id: string): Promise<boolean> {
		return (await this.db.$executeRawUnsafe(`DELETE FROM "ReportTemplateAssignment" WHERE "id" = $1`, id)) === 1;
	}
}

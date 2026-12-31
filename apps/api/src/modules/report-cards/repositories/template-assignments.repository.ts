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
	/** Does the thing an assignment points at exist? A level exists when some class has it. */
	async targetExists(scopeType: AssignmentScope, scopeId: string): Promise<boolean> {
		const sql = scopeType === "branch" ? `SELECT 1 FROM "Branch" WHERE "id" = $1 LIMIT 1` : scopeType === "class" ? `SELECT 1 FROM "Class" WHERE "id" = $1 LIMIT 1` : `SELECT 1 FROM "Class" WHERE "level" = $1 LIMIT 1`;
		return (await this.db.$queryRawUnsafe<unknown[]>(sql, scopeId)).length > 0;
	}
	async termExists(termId: string): Promise<boolean> { return (await this.db.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "Term" WHERE "id" = $1 LIMIT 1`, termId)).length > 0; }
	async remove(id: string): Promise<boolean> {
		return (await this.db.$executeRawUnsafe(`DELETE FROM "ReportTemplateAssignment" WHERE "id" = $1`, id)) === 1;
	}
}

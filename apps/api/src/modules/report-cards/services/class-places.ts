import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import type { ClassPlace } from "../domain/template-resolution";

/** Where a class sits (its level and branch) for template resolution. */
export class ReportsClassPlaces {
	async placeOf(classId: string): Promise<ClassPlace> {
		const c = await getTenantClient().class.findUnique({ where: { id: classId }, select: { id: true, level: true, branchId: true } }) as { id: string; level?: string | null; branchId?: string | null } | null;
		return { classId, level: c?.level ?? null, branchId: c?.branchId ?? null };
	}
}

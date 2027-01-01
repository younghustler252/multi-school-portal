import type { TemplateAssignment } from "../repositories/template-assignments.repository";

/*
| WHICH TEMPLATE A CLASS USES (D3). Most specific wins: class, then level, then branch, then the school default. Inside one level of
| specificity an assignment restricted to the term beats an unrestricted one. Pure: no database, no entitlement check (the caller falls back
| to the school default when the chosen template is not available, exactly as printing always did).
*/
export interface ClassPlace { classId: string; level: string | null; branchId: string | null }

const RANK: Array<{ scopeType: TemplateAssignment["scopeType"]; of: (c: ClassPlace) => string | null }> = [
	{ scopeType: "class", of: c => c.classId }, { scopeType: "level", of: c => c.level }, { scopeType: "branch", of: c => c.branchId },
];

export function resolveTemplateKey(assignments: TemplateAssignment[], place: ClassPlace, termId: string, schoolDefault: string): { key: string; source: "class" | "level" | "branch" | "school" } {
	for (const { scopeType, of } of RANK) {
		const id = of(place);
		if (!id) continue;
		const mine = assignments.filter(a => a.scopeType === scopeType && a.scopeId === id);
		const hit = mine.find(a => a.termId === termId) ?? mine.find(a => a.termId === "");
		if (hit) return { key: hit.templateKey, source: scopeType };
	}
	return { key: schoolDefault, source: "school" };
}

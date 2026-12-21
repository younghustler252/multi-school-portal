/*
| THE FROZEN CONTENT OF A REVISION. `ReviewWorkspace.current.content.snapshot` is the card snapshot the API stored (CardSnapshot in
| apps/api/src/modules/report-cards/domain/report-card.policy.ts). The contract types it as unknown, so it is read defensively here and never changed:
| anything missing or of the wrong type is left out, and a snapshot that is not an object with a result is reported as unreadable instead of guessed.
*/
export interface SnapshotPart { position: number; name: string; kind: string; maxScore: number | null; score: number | null; absent: boolean }
export interface SnapshotSubject {
	subjectName: string; teacher: string | null; parts: SnapshotPart[]; ca: number | null; exam: number | null; total: number | null;
	grade: string | null; remark: string | null; isPass: boolean | null; position: number | null; outOf: number | null;
}
export interface FrozenContent {
	generatedAt: string | null; session: string | null; term: string | null; className: string | null; studentName: string | null;
	subjects: SnapshotSubject[]; missing: string[];
	totals: { totalScore: number | null; averageScore: number | null; subjectsCounted: number | null; position: number | null; outOf: number | null; overallGrade: string | null; overallRemark: string | null; overallIsPass: boolean | null };
	attendance: { marked: number; present: number; absent: number; late: number; excused: number } | null;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function readSnapshot(raw: unknown): FrozenContent | null {
	const s = obj(raw);
	const result = obj(s?.result);
	if (!s || !result) return null;
	const student = obj(s.student);
	const cls = obj(s.class);
	const grade = obj(result.overallGrade);
	const att = obj(s.attendance);
	return {
		generatedAt: str(s.generatedAt), session: str(s.session), term: str(s.term), className: str(cls?.name),
		studentName: student ? [str(student.firstName), str(student.lastName)].filter(Boolean).join(" ") || null : null,
		subjects: (Array.isArray(result.subjects) ? result.subjects : []).flatMap(item => {
			const o = obj(item);
			if (!o) return [];
			return [{
				subjectName: str(o.subjectName) ?? "Unnamed subject", teacher: str(o.teacher),
				parts: (Array.isArray(o.parts) ? o.parts : []).flatMap(p => { const q = obj(p); return q ? [{ position: num(q.position) ?? 0, name: str(q.name) ?? "Part", kind: str(q.kind) ?? "", maxScore: num(q.maxScore), score: num(q.score), absent: q.absent === true }] : []; }),
				ca: num(o.ca), exam: num(o.exam), total: num(o.total), grade: str(o.grade), remark: str(o.remark),
				isPass: typeof o.isPass === "boolean" ? o.isPass : null, position: num(o.position), outOf: num(o.outOf),
			}];
		}),
		missing: (Array.isArray(result.missing) ? result.missing : []).flatMap(m => { const n = str(obj(m)?.subjectName); return n ? [n] : []; }),
		totals: {
			totalScore: num(result.totalScore), averageScore: num(result.averageScore), subjectsCounted: num(result.subjectsCounted), position: num(result.position), outOf: num(result.outOf),
			overallGrade: str(grade?.grade), overallRemark: str(grade?.remark), overallIsPass: typeof grade?.isPass === "boolean" ? grade.isPass : null,
		},
		attendance: att ? { marked: num(att.marked) ?? 0, present: num(att.present) ?? 0, absent: num(att.absent) ?? 0, late: num(att.late) ?? 0, excused: num(att.excused) ?? 0 } : null,
	};
}

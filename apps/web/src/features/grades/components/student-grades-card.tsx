import { GradeResults } from "./grade-results";

export function StudentGradesCard({ studentId, termId }: { studentId: string; termId?: string }) {
	if (!termId) return null;
	return (
		<div className="rounded-xl border border-border bg-card/80 p-5 backdrop-blur-sm">
			<h3 className="mb-3 font-medium">Grades this term</h3>
			<GradeResults studentId={studentId} termId={termId} />
		</div>
	);
}

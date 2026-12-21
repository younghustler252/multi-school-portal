import { readSnapshot, type SnapshotPart } from "../lib/snapshot";

const passText = (v: boolean | null) => (v === null ? "Not set" : v ? "Pass" : "Fail");
const show = (n: number | null) => (n === null ? "Not set" : String(n));
const partText = (p: SnapshotPart) => (p.absent ? `${p.name}: absent` : `${p.name}: ${p.score === null ? "no score" : p.score}${p.maxScore !== null ? ` of ${p.maxScore}` : ""}`);

/** The frozen subject-level content the reviewer is asked to approve. Read-only: plain text, no inputs, nothing here can be edited. */
export function FrozenContent({ snapshot }: { snapshot: unknown }) {
	const content = readSnapshot(snapshot);
	if (!content) return <p className="text-sm text-muted-foreground">The frozen content of this revision could not be read, so it is not shown.</p>;
	const { totals, attendance } = content;
	return (
		<div className="space-y-4" aria-label="Frozen content">
			<p className="text-xs text-muted-foreground">
				Read-only copy as it was when this revision was prepared{content.generatedAt ? ` (${new Date(content.generatedAt).toLocaleString()})` : ""}.
			</p>
			{content.subjects.length === 0 ? <p className="text-sm">No subject results in this revision.</p> : (
				<div className="overflow-x-auto rounded-lg border border-border">
					<table className="w-full min-w-[40rem] text-left text-sm">
						<caption className="sr-only">Subject results</caption>
						<thead className="bg-muted/50 text-xs text-muted-foreground">
							<tr><th scope="col" className="p-2">Subject</th><th scope="col" className="p-2">Scores</th><th scope="col" className="p-2">CA</th><th scope="col" className="p-2">Exam</th><th scope="col" className="p-2">Total</th><th scope="col" className="p-2">Grade</th><th scope="col" className="p-2">Result</th><th scope="col" className="p-2">Position</th></tr>
						</thead>
						<tbody>
							{content.subjects.map(s => (
								<tr key={s.subjectName} className="border-t border-border align-top">
									<th scope="row" className="p-2 font-medium">{s.subjectName}{s.teacher && <span className="block text-xs font-normal text-muted-foreground">{s.teacher}</span>}</th>
									<td className="p-2 text-xs">{s.parts.length ? s.parts.map(p => <span key={p.position} className="block">{partText(p)}</span>) : "None"}</td>
									<td className="p-2">{show(s.ca)}</td><td className="p-2">{show(s.exam)}</td><td className="p-2">{show(s.total)}</td>
									<td className="p-2">{s.grade ?? "None"}{s.remark ? <span className="block text-xs text-muted-foreground">{s.remark}</span> : null}</td>
									<td className="p-2">{passText(s.isPass)}</td>
									<td className="p-2">{s.position !== null ? `${s.position}${s.outOf !== null ? ` of ${s.outOf}` : ""}` : "Not set"}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{content.missing.length > 0 && <p className="text-sm">Not available in this revision: {content.missing.join(", ")}</p>}
			<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
				<dt className="text-muted-foreground">Subjects counted</dt><dd>{show(totals.subjectsCounted)}</dd>
				<dt className="text-muted-foreground">Total score</dt><dd>{show(totals.totalScore)}</dd>
				<dt className="text-muted-foreground">Average</dt><dd>{show(totals.averageScore)}</dd>
				<dt className="text-muted-foreground">Overall grade</dt><dd>{totals.overallGrade ? `${totals.overallGrade}${totals.overallRemark ? `, ${totals.overallRemark}` : ""}` : "Not set"}</dd>
				<dt className="text-muted-foreground">Overall result</dt><dd>{passText(totals.overallIsPass)}</dd>
				<dt className="text-muted-foreground">Class position</dt><dd>{totals.position !== null ? `${totals.position}${totals.outOf !== null ? ` of ${totals.outOf}` : ""}` : "Not set"}</dd>
				<dt className="text-muted-foreground">Attendance</dt>
				<dd>{attendance ? `${attendance.present} present, ${attendance.absent} absent, ${attendance.late} late, ${attendance.excused} excused, out of ${attendance.marked} marked` : "No attendance recorded"}</dd>
			</dl>
		</div>
	);
}

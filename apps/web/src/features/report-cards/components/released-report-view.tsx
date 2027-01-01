import { AlertTriangle, History } from "lucide-react";
import type { ReportCardDetail } from "@schoolos/contracts";

const dash = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" ? "—" : String(v));
const date = (v: string | null | undefined) => (v ? new Date(v).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : null);

interface Props { report: ReportCardDetail; onOpenRevision?: (revision: number | undefined) => void }

export function ReleasedReportView({ report, onOpenRevision }: Props) {
	const snap = report.snapshot;
	const result = snap?.result;
	const rev = report.revision;
	const superseded = rev?.state === "superseded";
	const att = snap?.attendance;
	return (
		<article aria-labelledby="rc-title" className="mx-auto w-full max-w-4xl space-y-5">
			<header className="space-y-1">
				<h1 id="rc-title" className="text-xl font-semibold tracking-tight sm:text-2xl">{report.student.name}</h1>
				<p className="text-sm text-muted-foreground">
					{[report.class?.name, `${report.term.name} term`, report.term.session].filter(Boolean).join(" · ")}
				</p>
				{report.student.admissionNumber && <p className="text-xs text-muted-foreground">Admission no. {report.student.admissionNumber}</p>}
			</header>

			{superseded && (
				<div role="status" className="flex flex-wrap items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
					<AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
					<p className="flex-1">
						This is version {rev!.number} of this report card. It was replaced{rev!.supersededAt ? ` on ${date(rev!.supersededAt)}` : ""} and may be outdated.
					</p>
					{onOpenRevision && <button type="button" className="font-medium underline underline-offset-2" onClick={() => onOpenRevision(undefined)}>View the current version</button>}
				</div>
			)}
			{!superseded && report.amended && (
				<div role="status" className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm">
					<History className="mt-0.5 size-4 shrink-0" aria-hidden />
					<p className="flex-1">This report card was amended{report.amendedAt ? ` on ${date(report.amendedAt)}` : ""}. You are viewing the current version.</p>
					{onOpenRevision && rev && rev.number > 1 && (
						<button type="button" className="font-medium underline underline-offset-2" onClick={() => onOpenRevision(rev.number - 1)}>View the previous version</button>
					)}
				</div>
			)}

			{!snap || !result ? (
				<p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">The content of this report card is not available.</p>
			) : (
				<>
					<section aria-label="Summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
						{[["Total", report.totalScore], ["Average", report.averageScore], ["Position", report.position === null ? null : `${report.position}${report.outOf ? ` of ${report.outOf}` : ""}`], ["Overall grade", result.overallGrade?.grade]].map(([label, value]) => (
							<div key={String(label)} className="rounded-lg border border-border p-3">
								<dt className="text-xs text-muted-foreground">{label}</dt>
								<dd className="text-lg font-semibold">{dash(value as string | number | null)}</dd>
							</div>
						))}
					</section>

					<section aria-labelledby="rc-subjects">
						<h2 id="rc-subjects" className="mb-2 text-sm font-medium">Subjects</h2>
						<div className="hidden overflow-x-auto rounded-lg border border-border sm:block">
							<table className="w-full text-sm">
								<caption className="sr-only">Marks and grades by subject</caption>
								<thead className="bg-muted/40 text-left text-xs text-muted-foreground">
									<tr><th scope="col" className="p-2">Subject</th><th scope="col" className="p-2">CA</th><th scope="col" className="p-2">Exam</th><th scope="col" className="p-2">Total</th><th scope="col" className="p-2">Grade</th><th scope="col" className="p-2">Remark</th><th scope="col" className="p-2">Position</th></tr>
								</thead>
								<tbody>
									{result.subjects.map((s) => (
										<tr key={s.classSubjectId} className="border-t border-border">
											<th scope="row" className="p-2 text-left font-medium">{s.subjectName}</th>
											<td className="p-2">{dash(s.ca)}</td><td className="p-2">{dash(s.exam)}</td><td className="p-2">{dash(s.total)}</td>
											<td className="p-2">{dash(s.grade)}</td><td className="p-2">{dash(s.remark)}</td><td className="p-2">{dash(s.position)}</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
						<ul className="space-y-2 sm:hidden">
							{result.subjects.map((s) => (
								<li key={s.classSubjectId} className="rounded-lg border border-border p-3 text-sm">
									<div className="flex items-baseline justify-between gap-2"><span className="font-medium">{s.subjectName}</span><span>{dash(s.total)} · {dash(s.grade)}</span></div>
									<p className="mt-1 text-xs text-muted-foreground">CA {dash(s.ca)} · Exam {dash(s.exam)}{s.remark ? ` · ${s.remark}` : ""}</p>
								</li>
							))}
						</ul>
						{result.missing.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Not yet included: {result.missing.map((m) => m.subjectName).join(", ")}.</p>}
					</section>

					{att && (
						<section aria-labelledby="rc-att">
							<h2 id="rc-att" className="mb-2 text-sm font-medium">Attendance</h2>
							<p className="text-sm text-muted-foreground">Present {att.present} of {att.marked} days · Absent {att.absent} · Late {att.late} · Excused {att.excused}</p>
						</section>
					)}
				</>
			)}

			{(report.teacherRemark || report.principalRemark) && (
				<section aria-labelledby="rc-remarks" className="space-y-2">
					<h2 id="rc-remarks" className="text-sm font-medium">Remarks</h2>
					{report.teacherRemark && <p className="rounded-lg border border-border p-3 text-sm"><span className="block text-xs text-muted-foreground">Class teacher</span>{report.teacherRemark}</p>}
					{report.principalRemark && <p className="rounded-lg border border-border p-3 text-sm"><span className="block text-xs text-muted-foreground">Principal</span>{report.principalRemark}</p>}
				</section>
			)}

			{rev && <p className="text-xs text-muted-foreground">Version {rev.number}{date(rev.releasedAt) ? ` · released ${date(rev.releasedAt)}` : ""}</p>}
		</article>
	);
}

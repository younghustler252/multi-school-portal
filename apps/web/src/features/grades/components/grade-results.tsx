"use client";

import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useGradeResults } from "../hooks/use-grade-sheets";

/* Published results (GET /grades). The API limits students and guardians to their own published rows; staff get their scope. */
export function GradeResults({ studentId, termId }: { studentId?: string; termId?: string }) {
	const { data, isLoading, isError, error } = useGradeResults({ studentId, termId, limit: 100 }, !!termId);
	if (!termId) return <p className="text-sm text-muted-foreground">No current term.</p>;
	if (isLoading) return <Skeleton className="h-64 rounded-xl" />;
	if (isError) return <p role="alert" className="text-sm text-destructive">{(error as { message?: string }).message || "Couldn't load results."}</p>;
	const rows = (data?.data ?? []).filter((r) => r.status === "published" || r.status === "locked");
	if (rows.length === 0) return <div className="rounded-xl border border-dashed border-border py-10 text-center text-sm text-muted-foreground">No published grades yet.</div>;

	return (
		<div className="overflow-x-auto rounded-xl border border-border bg-card/60">
			<table className="w-full text-sm">
				<thead className="bg-muted/40 text-xs text-muted-foreground">
					<tr><th className="px-4 py-3 text-left">Subject</th><th className="px-2 py-3 text-left">Scores</th><th className="px-2 py-3">Total</th><th className="px-2 py-3">Grade</th><th className="px-2 py-3">Position</th></tr>
				</thead>
				<tbody>
					{rows.map((r) => (
						<tr key={r.id} className="border-t border-border">
							<td className="px-4 py-3 font-medium">{r.subject.name}</td>
							<td className="px-2 text-muted-foreground">{r.scores.map((s) => `${s.name} ${s.absent ? "Absent" : s.score ?? "—"}/${s.maxScore}`).join(" · ")}</td>
							<td className="px-2 text-center font-semibold">{r.total ?? "—"}</td>
							<td className="px-2 text-center"><Badge variant="secondary">{r.grade ?? "—"}</Badge></td>
							<td className="px-2 text-center text-muted-foreground">{r.position ? `${r.position}/${r.outOf ?? "—"}` : "—"}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

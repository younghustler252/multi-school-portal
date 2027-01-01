"use client";

import Link from "next/link";
import { FileText } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useReleasedReportCards } from "../hooks/use-report-card-portal";
import { viewerMessage } from "./report-card-viewer";

export function ReleasedReportList({ studentId, termId, basePath, enabled = true }: { studentId?: string; termId?: string; basePath: string; enabled?: boolean }) {
	const q = useReleasedReportCards({ studentId, termId }, enabled);
	if (!enabled) return null;
	if (q.isLoading) return <div role="status" aria-label="Loading report cards" className="space-y-3"><Skeleton className="h-16 rounded-xl" /><Skeleton className="h-16 rounded-xl" /></div>;
	if (q.isError) return <div role="alert" className="rounded-xl border border-border p-6 text-center text-sm text-muted-foreground">{viewerMessage(q.error).title} <button type="button" className="underline" onClick={() => q.refetch()}>Try again</button></div>;
	if (!q.data || q.data.length === 0) return <p className="rounded-xl border border-dashed border-border py-12 text-center text-sm text-muted-foreground">No report cards available yet.</p>;
	return (
		<ul className="space-y-3">
			{q.data.map((rc) => (
				<li key={rc.id}>
					<Link href={`${basePath}/${rc.id}`} className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card/80 p-4 outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring">
						<span className="flex items-center gap-3">
							<FileText className="size-5 text-primary" aria-hidden />
							<span>
								<span className="block font-medium">{rc.student.name} · {rc.term.name} term</span>
								<span className="block text-xs text-muted-foreground">{rc.term.session} · Average {rc.averageScore ?? "—"}{rc.position ? ` · Position ${rc.position}${rc.outOf ? `/${rc.outOf}` : ""}` : ""}</span>
							</span>
						</span>
						{(rc as { amended?: boolean }).amended && <Badge variant="secondary">Amended</Badge>}
					</Link>
				</li>
			))}
		</ul>
	);
}

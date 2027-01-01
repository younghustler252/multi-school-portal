"use client";

import { ReleasedReportList } from "./released-report-list";

export function ChildReportCardsList({ studentId, termId }: { studentId: string; termId?: string }) {
	return (
		<div className="rounded-xl border border-border bg-card/80 p-5 backdrop-blur-sm">
			<h3 className="mb-3 font-medium">Report cards</h3>
			<ReleasedReportList studentId={studentId} termId={termId} basePath="/family/report-cards" />
		</div>
	);
}

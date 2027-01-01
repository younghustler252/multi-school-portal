"use client";

import { useState } from "react";
import { Download, Loader2, AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api/api-error";
import { reportCardApi } from "../services/report-card.api";
import { useReleasedReport } from "../hooks/use-report-card-portal";
import { ReleasedReportView } from "./released-report-view";

export function viewerMessage(error: unknown): { title: string; retry: boolean } {
	const status = isApiError(error) ? error.status : null;
	if (status === 404) return { title: "This report card is not available.", retry: false };
	if (status === 403) return { title: "You do not have permission to view this report card.", retry: false };
	return { title: "We could not load this report card.", retry: true };
}

export function ReportCardViewer({ id, studentName, showPdf = true }: { id: string | null; studentName?: string; showPdf?: boolean }) {
	const [revision, setRevision] = useState<number | undefined>(undefined);
	const [downloading, setDownloading] = useState(false);
	const q = useReleasedReport(id, revision);

	async function download() {
		if (!id) return;
		setDownloading(true);
		try {
			const blob = await reportCardApi.downloadPdf(id, q.data?.revision?.number);
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url; a.download = `${studentName ?? "report-card"}.pdf`; a.click();
			URL.revokeObjectURL(url);
		} catch {
			toast.error("The PDF is not available right now. You can still read the report card on this page.");
		} finally { setDownloading(false); }
	}

	if (!id) return <p className="text-sm text-muted-foreground">Choose a report card to view.</p>;
	if (q.isLoading) return <div role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Loading report card…</div>;
	if (q.isError || !q.data) {
		const m = viewerMessage(q.error);
		return (
			<div role="alert" className="flex flex-col items-center gap-3 py-16 text-center text-sm text-muted-foreground">
				<AlertCircle className="size-5" aria-hidden />{m.title}
				{m.retry && <Button size="sm" variant="outline" onClick={() => q.refetch()}>Try again</Button>}
			</div>
		);
	}
	return (
		<div className="space-y-4">
			{showPdf && (
				<div className="flex justify-end">
					<Button size="sm" variant="outline" className="gap-1.5" onClick={download} disabled={downloading}>
						<Download className="size-3.5" aria-hidden /> {downloading ? "Preparing…" : "Download PDF"}
					</Button>
				</div>
			)}
			<ReleasedReportView report={q.data} onOpenRevision={setRevision} />
		</div>
	);
}

"use client";

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ReportCardViewer } from "./report-card-viewer";

interface ReportCardPreviewDialogProps {
	reportCardId: string | null;
	studentName?: string;
	onOpenChange: (open: boolean) => void;
	canDownload?: boolean;
}

export function ReportCardPreviewDialog({ reportCardId, studentName, onOpenChange, canDownload = true }: ReportCardPreviewDialogProps) {
	return (
		<Dialog open={!!reportCardId} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
				<DialogHeader><DialogTitle className="text-base">{studentName ? `${studentName}'s report card` : "Report card"}</DialogTitle></DialogHeader>
				<ReportCardViewer key={reportCardId ?? "none"} id={reportCardId} studentName={studentName} showPdf={canDownload} />
			</DialogContent>
		</Dialog>
	);
}

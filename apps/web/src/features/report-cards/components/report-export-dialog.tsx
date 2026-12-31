"use client";

import { useState } from "react";
import { Archive } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FeatureGate } from "@/components/feedback/feature-gate";
import { useAccess } from "@/lib/use-access";
import { ReportExportPanel } from "./report-export-panel";

/* The entry point on the report cards page. Shown only to someone who holds report_cards.export. */
export function ReportExportDialog() {
	const me = useAccess();
	const [open, setOpen] = useState(false);
	if (!me.can("report_cards.export")) return null;
	return (
		<>
			<Button variant="outline" className="w-full sm:w-auto" onClick={() => setOpen(true)}><Archive className="size-4" /> Export ZIP</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Export report cards</DialogTitle>
						<DialogDescription>One ZIP with a PDF of each class&apos;s published report cards. Files are kept for 24 hours.</DialogDescription>
					</DialogHeader>
					<FeatureGate feature="report_cards.pdf" featureName="Report card PDFs">
						<ReportExportPanel />
					</FeatureGate>
				</DialogContent>
			</Dialog>
		</>
	);
}

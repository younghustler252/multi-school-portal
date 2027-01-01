"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { ReportCardViewer } from "@/features/report-cards/components/report-card-viewer";
import { useReportCardScope } from "@/features/report-cards/hooks/use-report-card-portal";

export default function ReportCardPage() {
	const { id } = useParams<{ id: string }>();
	const scope = useReportCardScope();
	return (
		<>
			<Link href="/learning/report-cards" className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
				<ArrowLeft className="size-3.5" aria-hidden /> Back to report cards
			</Link>
			<ReportCardViewer key={`${scope}:${id}`} id={id} />
		</>
	);
}

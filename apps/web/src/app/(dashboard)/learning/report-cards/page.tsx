"use client";

import { PageHeader } from "@/components/layout/page-header";
import { ReleasedReportList } from "@/features/report-cards/components/released-report-list";
import { useReportCardScope } from "@/features/report-cards/hooks/use-report-card-portal";

export default function StudentReportCardsPage() {
	const scope = useReportCardScope();
	return (
		<>
			<PageHeader title="Report Cards" description="Your released report cards." />
			<ReleasedReportList key={scope} basePath="/learning/report-cards" />
		</>
	);
}

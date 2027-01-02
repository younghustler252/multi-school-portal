"use client";

import { PageHeader } from "@/components/layout/page-header";
import { MarkSheets } from "@/features/grades/components/mark-sheets";

export default function PrincipalGradesPage() {
	return (
		<>
			<PageHeader title="Grades" description="View only." />
			<MarkSheets readOnly />
		</>
	);
}

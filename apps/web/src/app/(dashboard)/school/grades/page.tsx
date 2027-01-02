"use client";

import { PageHeader } from "@/components/layout/page-header";
import { MarkSheets } from "@/features/grades/components/mark-sheets";

export default function GradesPage() {
	return (
		<>
			<PageHeader title="Grades" description="Mark sheets for the current term." />
			<MarkSheets />
		</>
	);
}

"use client";

import { PageHeader } from "@/components/layout/page-header";
import { MarkSheets } from "@/features/grades/components/mark-sheets";

export default function TeacherGradesPage() {
	return (
		<>
			<PageHeader title="Grades" description="Mark sheets for the classes and subjects you teach or lead." />
			<MarkSheets />
		</>
	);
}

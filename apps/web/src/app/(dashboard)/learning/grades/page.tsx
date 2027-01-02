"use client";

import { PageHeader } from "@/components/layout/page-header";
import { GradeResults } from "@/features/grades/components/grade-results";
import { useCurrentSession } from "@/features/school/hooks/use-sessions";

export default function StudentGradesPage() {
	const { data: currentSession } = useCurrentSession();
	return (
		<>
			<PageHeader title="My Grades" description="Published results for this term." />
			<GradeResults termId={currentSession?.currentTerm?.id} />
		</>
	);
}

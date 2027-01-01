"use client";

import { useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { useMyChildren } from "@/features/guardians/hooks/use-guardian-portal";
import { useReportCardScope } from "@/features/report-cards/hooks/use-report-card-portal";
import { ReleasedReportList } from "@/features/report-cards/components/released-report-list";

function Children({ scope }: { scope: string }) {
	const { data: children, isLoading, isError, refetch } = useMyChildren();
	const [picked, setPicked] = useState<string | null>(null);
	if (isLoading) return <Skeleton className="h-20 rounded-xl" />;
	if (isError) return <div role="alert" className="text-sm text-muted-foreground">We could not load your children. <button type="button" className="underline" onClick={() => refetch()}>Try again</button></div>;
	if (!children || children.length === 0) return <p className="rounded-xl border border-dashed border-border py-12 text-center text-sm text-muted-foreground">No children are linked to your account yet.</p>;
	const selected = children.find((c) => c.studentId === picked)?.studentId ?? children[0].studentId;
	return (
		<div key={scope} className="space-y-4">
			{children.length > 1 && (
				<div role="radiogroup" aria-label="Choose a child" className="flex flex-wrap gap-2">
					{children.map((c) => (
						<button key={c.studentId} type="button" role="radio" aria-checked={c.studentId === selected} onClick={() => setPicked(c.studentId)}
							className={`rounded-full border px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${c.studentId === selected ? "border-primary bg-primary/10 font-medium" : "border-border"}`}>
							{c.firstName} {c.lastName}
						</button>
					))}
				</div>
			)}
			<ReleasedReportList studentId={selected} basePath="/family/report-cards" />
		</div>
	);
}

export default function FamilyReportCardsPage() {
	const scope = useReportCardScope();
	return (
		<>
			<PageHeader title="Report Cards" description="Released report cards for your children." />
			<Children key={scope} scope={scope} />
		</>
	);
}

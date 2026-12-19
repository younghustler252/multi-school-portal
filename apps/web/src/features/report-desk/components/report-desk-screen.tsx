"use client";

import { useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { useDeskOverview, useDeskQueue } from "../hooks/use-report-desk";
import { failureOf, withFilter, type DeskFilters } from "../lib/desk-model";
import { DeskOverviewCounts } from "./desk-overview";
import { DeskFilterBar } from "./desk-filters";
import { DeskQueue } from "./desk-queue";
import { DeskError, DeskLoading } from "./desk-states";

interface Props { filters: DeskFilters; onFiltersChange: (next: DeskFilters) => void }

/** The Report Desk: overview counts, filters and the queue. The filters live in the address bar (the page wrapper), so a view can be shared and reloaded. */
export function ReportDeskScreen({ filters, onFiltersChange }: Props) {
	const overview = useDeskOverview(filters);
	const queue = useDeskQueue(filters);
	const [now] = useState(() => new Date());
	const change = (c: Partial<DeskFilters>) => onFiltersChange(withFilter(filters, c));
	const clear = () => onFiltersChange({ termId: filters.termId, page: 1 });
	const filtered = !!(filters.branchId || filters.classId || filters.teacherId || filters.reviewerId || filters.status || filters.attention);

	return (
		<>
			<PageHeader title="Report desk" description="Follow report cards from preparation to release. Counts and lists come from the school's records for the people and classes you may see." />
			{overview.isPending ? <DeskLoading label="Loading the report card overview" />
				: overview.isError ? <DeskError failure={failureOf(overview.error)} onRetry={() => overview.refetch()} />
				: (
					<div className="space-y-6">
						<DeskOverviewCounts overview={overview.data} activeStatus={filters.status} activeAttention={filters.attention}
							onStatus={status => change({ status })} onAttention={attention => change({ attention })} />
						<DeskFilterBar options={overview.data.filterOptions} filters={filters} onChange={change} onClear={clear} />
						{queue.isPending ? <DeskLoading label="Loading the queue" />
							: queue.isError ? <DeskError failure={failureOf(queue.error)} onRetry={() => queue.refetch()} />
							: <DeskQueue rows={queue.data.data} meta={queue.data.meta} now={now} filtered={filtered} onClear={clear} onPage={page => change({ page })} />}
					</div>
				)}
		</>
	);
}

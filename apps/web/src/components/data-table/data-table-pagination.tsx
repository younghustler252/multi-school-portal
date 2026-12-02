"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { pageItems, rangeSummary } from "@/lib/data-table";
import { cn } from "@/lib/utils";

export interface PaginationState {
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	onPageChange: (page: number) => void;
}

/** Range summary plus Previous / numbered pages / Next. Renders nothing when everything fits on one page. */
export function DataTablePagination({ page, limit, total, totalPages, onPageChange, noun = "results" }: PaginationState & { noun?: string }) {
	if (totalPages <= 1) return null;
	const summary = rangeSummary({ page, limit, total });

	return (
		<nav aria-label="Pagination" className="flex flex-col items-center justify-between gap-3 text-sm sm:flex-row">
			<p className="text-muted-foreground" aria-live="polite">
				{summary ? `${summary} ${noun}` : `Page ${page} of ${totalPages}`}
			</p>

			<div className="flex items-center gap-1">
				<Button variant="outline" size="sm" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
					<ChevronLeft aria-hidden="true" className="size-4" />
					<span className="sr-only sm:not-sr-only">Previous</span>
				</Button>

				{/* Numbers need room: from sm up; on a phone the summary and the two buttons are enough. */}
				<ul className="mx-1 hidden items-center gap-1 sm:flex">
					{pageItems(page, totalPages).map((item, i) =>
						item === "gap" ? (
							<li key={`gap-${i}`} aria-hidden="true" className="px-1 text-muted-foreground">
								…
							</li>
						) : (
							<li key={item}>
								<button
									type="button"
									onClick={() => onPageChange(item)}
									aria-label={`Page ${item}`}
									aria-current={item === page ? "page" : undefined}
									className={cn(
										"tabular grid h-8 min-w-8 place-items-center rounded-md px-2 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
										item === page ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
									)}
								>
									{item}
								</button>
							</li>
						),
					)}
				</ul>

				<Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>
					<span className="sr-only sm:not-sr-only">Next</span>
					<ChevronRight aria-hidden="true" className="size-4" />
				</Button>
			</div>
		</nav>
	);
}

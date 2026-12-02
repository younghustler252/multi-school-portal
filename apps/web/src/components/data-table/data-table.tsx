"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { MobileCard } from "@/components/ui/mobile-card";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/feedback/error-state";
import { EmptyState } from "@/components/feedback/empty-state";
import { DataTablePagination, type PaginationState } from "./data-table-pagination";
import { ariaSortFor, nextSort, type SortState } from "@/lib/data-table";
import { cn } from "@/lib/utils";

/*
| A controlled list table. It renders what it is given and reports what the person did (sort, page); it fetches nothing,
| checks no permissions and decides nothing about the server. The page owns the query, the filters and who may see the rows.
|
|   - Wide screens (md and up): a table. Narrow screens: one card per row, so nothing scrolls sideways.
|   - Sorting is opt-in per column and only changes the arrows and `onSortChange`; whether the server or the page does the sorting
|     is the page's decision. Do not mark a column sortable unless that is wired.
|   - States are exclusive and in this order: error, first load, empty, rows. A refetch keeps the old rows, dimmed and aria-busy.
*/

export interface DataTableColumn<T> {
	/** Stable id, also the sort key. */
	key: string;
	header: string;
	cell: (row: T) => ReactNode;
	sortable?: boolean;
	align?: "left" | "right";
	/** Extra classes for the header and body cells (widths, tabular numbers). */
	className?: string;
	/** Mobile card: show only the value under the card title (no "Header: value" line). Default false. */
	mobileValueOnly?: boolean;
	/** Leave this column out of the mobile card. */
	mobileHidden?: boolean;
}

interface DataTableProps<T> {
	columns: DataTableColumn<T>[];
	rows: T[] | undefined;
	getRowKey: (row: T) => string;
	/** Names the table for screen readers: "Students". */
	caption: string;
	/** Row destination. The first column becomes a link on wide screens and the whole card a link on narrow ones. */
	getRowHref?: (row: T) => string;
	/** Replace the default mobile card (it lists each column as "Header: value"). */
	renderMobileCard?: (row: T) => ReactNode;

	isLoading?: boolean;
	/** True while refetching with rows already on screen. */
	isRefreshing?: boolean;
	error?: { title?: string; description?: string; onRetry?: () => void; retrying?: boolean } | null;
	/** Shown when there are no rows. Pass a different one for "no results for this search" vs "nothing created yet". */
	empty: ReactNode;

	sort?: SortState | null;
	onSortChange?: (sort: SortState | null) => void;
	pagination?: PaginationState & { noun?: string };
	/** Skeleton rows shown on the first load. */
	loadingRows?: number;
	className?: string;
}

export function DataTable<T>({
	columns,
	rows,
	getRowKey,
	caption,
	getRowHref,
	renderMobileCard,
	isLoading = false,
	isRefreshing = false,
	error,
	empty,
	sort = null,
	onSortChange,
	pagination,
	loadingRows = 5,
	className,
}: DataTableProps<T>) {
	if (error) {
		return (
			<div className={cn("rounded-xl border border-border bg-card", className)}>
				<ErrorState title={error.title} description={error.description} onRetry={error.onRetry} retrying={error.retrying} />
			</div>
		);
	}

	const firstLoad = isLoading && !rows;
	const isEmpty = !firstLoad && (rows?.length ?? 0) === 0;
	const mobileColumns = columns.filter((c) => !c.mobileHidden);
	const [titleColumn, ...detailColumns] = mobileColumns;

	if (isEmpty) {
		return (
			<div className={cn("rounded-xl border border-border bg-card", className)}>
				{empty}
			</div>
		);
	}

	return (
		<div className={cn("space-y-4", className)}>
			{/* Wide screens: table */}
			<div aria-busy={isRefreshing || firstLoad} className={cn("hidden overflow-hidden rounded-xl border border-border bg-card transition-opacity md:block", isRefreshing && "opacity-60")}>
				<Table>
					<caption className="sr-only">{caption}</caption>
					<TableHeader className="bg-muted/40">
						<TableRow className="hover:bg-transparent">
							{columns.map((col) => {
								const sorted = ariaSortFor(sort, col.key);
								const canSort = col.sortable && onSortChange;
								return (
									<TableHead
										key={col.key}
										scope="col"
										aria-sort={col.sortable ? sorted : undefined}
										className={cn("h-11 px-4", col.align === "right" && "text-right", col.className)}
									>
										{canSort ? (
											<button
												type="button"
												onClick={() => onSortChange(nextSort(sort, col.key))}
												className={cn(
													"-mx-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-1 uppercase outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
													sorted !== "none" && "text-foreground",
												)}
											>
												{col.header}
												{sorted === "ascending" ? (
													<ArrowUp aria-hidden="true" className="size-3.5" />
												) : sorted === "descending" ? (
													<ArrowDown aria-hidden="true" className="size-3.5" />
												) : (
													<ChevronsUpDown aria-hidden="true" className="size-3.5 opacity-60" />
												)}
											</button>
										) : (
											col.header
										)}
									</TableHead>
								);
							})}
						</TableRow>
					</TableHeader>

					<TableBody>
						{firstLoad
							? Array.from({ length: loadingRows }).map((_, i) => (
									<TableRow key={i} className="hover:bg-transparent">
										<TableCell colSpan={columns.length} className="px-4 py-3">
											<Skeleton className="h-8 w-full" />
										</TableCell>
									</TableRow>
								))
							: rows?.map((row) => {
									const href = getRowHref?.(row);
									return (
										<TableRow key={getRowKey(row)}>
											{columns.map((col, i) => (
												<TableCell key={col.key} className={cn("px-4 py-3", col.align === "right" && "text-right", col.className)}>
													{i === 0 && href ? (
														<Link href={href} className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
															{col.cell(row)}
														</Link>
													) : (
														col.cell(row)
													)}
												</TableCell>
											))}
										</TableRow>
									);
								})}
					</TableBody>
				</Table>
			</div>

			{/* Narrow screens: cards */}
			<ul aria-busy={isRefreshing || firstLoad} aria-label={caption} className={cn("space-y-2 transition-opacity md:hidden", isRefreshing && "opacity-60")}>
				{firstLoad
					? Array.from({ length: loadingRows }).map((_, i) => (
							<li key={i}>
								<Skeleton className="h-20 rounded-xl" />
							</li>
						))
					: rows?.map((row) => {
							const href = getRowHref?.(row);
							const body = renderMobileCard ? (
								renderMobileCard(row)
							) : (
								<MobileCard className={cn(href && "transition-colors hover:bg-muted/40")}>
									{titleColumn && <div className="font-medium">{titleColumn.cell(row)}</div>}
									{detailColumns.length > 0 && (
										<dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
											{detailColumns.map((col) => (
												<div key={col.key} className="contents">
													{!col.mobileValueOnly && <dt className="text-muted-foreground">{col.header}</dt>}
													<dd className={cn("min-w-0", col.mobileValueOnly && "col-span-2")}>{col.cell(row)}</dd>
												</div>
											))}
										</dl>
									)}
								</MobileCard>
							);
							return (
								<li key={getRowKey(row)}>
									{href && !renderMobileCard ? (
										<Link href={href} className="block rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring">
											{body}
										</Link>
									) : (
										body
									)}
								</li>
							);
						})}
			</ul>

			{pagination && <DataTablePagination {...pagination} />}
		</div>
	);
}

/*
| Pure logic behind the DataTable: sort state, page summary and the page-number window.
| No React and no data fetching, so a native app can reuse it and it is tested without a DOM.
| The table is controlled: the caller owns `sort` and `page` and decides whether the server or the client applies them.
*/

export type SortDirection = "asc" | "desc";

export interface SortState {
	key: string;
	direction: SortDirection;
}

/** Click cycle for one column: none -> ascending -> descending -> none. Clicking another column starts at ascending. */
export function nextSort(current: SortState | null, key: string): SortState | null {
	if (!current || current.key !== key) return { key, direction: "asc" };
	if (current.direction === "asc") return { key, direction: "desc" };
	return null;
}

export type AriaSort = "ascending" | "descending" | "none";

export function ariaSortFor(current: SortState | null, key: string): AriaSort {
	if (!current || current.key !== key) return "none";
	return current.direction === "asc" ? "ascending" : "descending";
}

/** "1–20 of 134". Null when there is nothing to describe (no rows). */
export function rangeSummary(input: { page: number; limit: number; total: number }): string | null {
	const { page, limit, total } = input;
	if (total <= 0 || limit <= 0 || page < 1) return null;
	const start = (page - 1) * limit + 1;
	if (start > total) return null;
	const end = Math.min(page * limit, total);
	return `${start}–${end} of ${total}`;
}

export type PageItem = number | "gap";

/**
 * Page numbers to show: always the first and last page, the current page and `siblings` pages either side,
 * with "gap" where pages are skipped. A gap that would hide a single page shows that page instead.
 */
export function pageItems(page: number, totalPages: number, siblings = 1): PageItem[] {
	if (totalPages < 1) return [];
	const current = Math.min(Math.max(1, Math.floor(page)), totalPages);
	const wanted = new Set<number>([1, totalPages]);
	for (let p = current - siblings; p <= current + siblings; p++) {
		if (p >= 1 && p <= totalPages) wanted.add(p);
	}
	const sorted = [...wanted].sort((a, b) => a - b);

	const items: PageItem[] = [];
	for (let i = 0; i < sorted.length; i++) {
		const p = sorted[i];
		const prev = sorted[i - 1];
		if (prev !== undefined) {
			const missing = p - prev - 1;
			if (missing === 1) items.push(prev + 1);
			else if (missing > 1) items.push("gap");
		}
		items.push(p);
	}
	return items;
}

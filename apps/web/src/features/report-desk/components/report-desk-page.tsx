"use client";

import { useCallback, useMemo } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { filtersFromSearch, filtersToSearch, type DeskFilters } from "../lib/desk-model";
import { ReportDeskScreen } from "./report-desk-screen";

/** Reads the filters from the address bar and writes them back (replace, so Back does not step through every filter click). */
export function ReportDeskPage() {
	const router = useRouter();
	const pathname = usePathname();
	const search = useSearchParams();
	const filters = useMemo(() => filtersFromSearch(new URLSearchParams(search.toString())), [search]);
	const card = search.get("card");
	const go = useCallback((next: DeskFilters, selected: string | null) => {
		const params = filtersToSearch(next);
		if (selected) params.set("card", selected);
		const q = params.toString();
		router.replace(q ? `${pathname}?${q}` : pathname);
	}, [router, pathname]);
	return <ReportDeskScreen filters={filters} onFiltersChange={next => go(next, card)} selectedCard={card} onSelectCard={id => go(filters, id)} />;
}

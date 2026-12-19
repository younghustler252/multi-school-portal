import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { reportDeskApi } from "../services/report-desk.api";
import { DEFAULT_LIMIT, type DeskFilters } from "../lib/desk-model";

/*
| REPORT DESK QUERIES. Keys start with "report-desk" and carry every filter, so one school's or one filter's data is never shown for another.
| Cached data is cleared with the rest of the query cache when the session or the school changes (auth store: queryClient.clear()).
*/
export const deskKeys = {
	all: ["report-desk"] as const,
	overview: (f: Omit<DeskFilters, "status" | "attention" | "page">) => ["report-desk", "overview", f] as const,
	queue: (f: DeskFilters) => ["report-desk", "queue", f] as const,
};

/** Counts honour the scope filters (term, branch, class, teacher, reviewer) but not status, attention or page: they are the breakdown. */
export function useDeskOverview(f: DeskFilters) {
	const scope = { termId: f.termId, branchId: f.branchId, classId: f.classId, teacherId: f.teacherId, reviewerId: f.reviewerId };
	return useQuery({ queryKey: deskKeys.overview(scope), queryFn: () => reportDeskApi.overview(scope) });
}

export function useDeskQueue(f: DeskFilters) {
	return useQuery({
		queryKey: deskKeys.queue(f),
		queryFn: () => reportDeskApi.queue({ termId: f.termId, branchId: f.branchId, classId: f.classId, teacherId: f.teacherId, reviewerId: f.reviewerId, status: f.status, attention: f.attention, page: f.page, limit: DEFAULT_LIMIT }),
		placeholderData: keepPreviousData,
	});
}

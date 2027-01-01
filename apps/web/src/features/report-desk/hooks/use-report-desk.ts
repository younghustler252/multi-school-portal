import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

export const workspaceKey = (cardId: string) => ["report-desk", "workspace", cardId] as const;
export const clarificationsKey = (cardId: string) => ["report-desk", "clarifications", cardId] as const;

export function useDeskWorkspace(cardId: string | null) {
	return useQuery({ queryKey: workspaceKey(cardId ?? ""), queryFn: () => reportDeskApi.workspace(cardId!), enabled: !!cardId, retry: false });
}

export function useDeskClarifications(cardId: string | null) {
	return useQuery({ queryKey: clarificationsKey(cardId ?? ""), queryFn: () => reportDeskApi.clarifications(cardId!), enabled: !!cardId, retry: false });
}

export type DeskActionInput =
	| { cardId: string; action: "submit" | "correct" | "recall" | "claim" | "approve" }
	| { cardId: string; action: "return" | "return-approved"; reason: string }
	| { cardId: string; action: "reassign"; reason: string; reviewerUserId: string }
	| { cardId: string; action: "clarify"; message: string };

function run(input: DeskActionInput) {
	switch (input.action) {
		case "submit": return reportDeskApi.submit(input.cardId);
		case "correct": return reportDeskApi.correct(input.cardId);
		case "recall": return reportDeskApi.recall(input.cardId);
		case "claim": return reportDeskApi.claim(input.cardId);
		case "approve": return reportDeskApi.approve(input.cardId);
		case "return": return reportDeskApi.return(input.cardId, { reason: input.reason });
		case "return-approved": return reportDeskApi.returnApproved(input.cardId, { reason: input.reason });
		case "reassign": return reportDeskApi.reassign(input.cardId, { reviewerUserId: input.reviewerUserId, reason: input.reason });
		case "clarify": return reportDeskApi.clarify(input.cardId, { message: input.message });
	}
}

/** Every lifecycle action. Afterwards (success or failure, so a 409 shows the card as it now is) all Desk data is read again. */
export function useDeskAction() {
	const qc = useQueryClient();
	return useMutation({ mutationFn: run, onSettled: () => qc.invalidateQueries({ queryKey: deskKeys.all }) });
}

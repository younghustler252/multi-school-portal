import { apiCall } from "@/lib/api/api-client";
import {
	DESK_ROUTES,
	type ApproveReviewResult, type ClarifyReviewRequest, type ClarifyReviewResult, type CorrectReviewResult, type DeskOverview, type DeskOverviewQueryRequest,
	type DeskQueuePage, type DeskQueueQueryRequest, type ReassignReviewRequest, type ReassignReviewResult, type ReviewActionResult, type ReviewClarifications,
	type ReviewReturnRequest, type ReturnReviewResult, type ReviewWorkspace, type SubmitReviewResult,
} from "@schoolos/contracts";

/*
| REPORT DESK API: only the Piece 3, 4 and 5 routes listed in DESK_ROUTES (packages/contracts/src/report-desk.ts). Nothing legacy, no /publish.
| Every call throws ApiError on failure, with the HTTP status and the API's stable code, so the screens can tell 403, 404, 409 and 422 apart.
*/

/** The queue answers { data, meta }; apiCall only returns `data`, so keep the pagination meta beside the rows. Error bodies pass through untouched. */
function keepMeta(raw: unknown): unknown {
	let body: unknown = raw;
	if (typeof raw === "string") { try { body = JSON.parse(raw); } catch { return raw; } }
	if (body && typeof body === "object" && (body as { success?: unknown }).success === true && "meta" in body) {
		const b = body as { data: unknown; meta: unknown };
		return { ...b, data: { data: b.data, meta: b.meta } };
	}
	return body;
}

const clean = <T extends object>(params: T) => Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== ""));

export const reportDeskApi = {
	overview: (params: DeskOverviewQueryRequest) => apiCall<DeskOverview>({ method: "GET", url: DESK_ROUTES.overview, params: clean(params) }),
	queue: (params: Partial<DeskQueueQueryRequest>) => apiCall<DeskQueuePage>({ method: "GET", url: DESK_ROUTES.queue, params: clean(params), transformResponse: [keepMeta] }),
	workspace: (cardId: string) => apiCall<ReviewWorkspace>({ method: "GET", url: DESK_ROUTES.workspace(cardId) }),
	clarifications: (cardId: string) => apiCall<ReviewClarifications>({ method: "GET", url: DESK_ROUTES.clarifications(cardId) }),

	submit: (cardId: string) => apiCall<SubmitReviewResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "submit"), data: {} }),
	correct: (cardId: string) => apiCall<CorrectReviewResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "correct"), data: {} }),
	recall: (cardId: string) => apiCall<ReviewActionResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "recall"), data: {} }),
	claim: (cardId: string) => apiCall<ReviewActionResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "claim"), data: {} }),
	approve: (cardId: string) => apiCall<ApproveReviewResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "approve"), data: {} }),
	return: (cardId: string, body: ReviewReturnRequest) => apiCall<ReturnReviewResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "return"), data: body }),
	returnApproved: (cardId: string, body: ReviewReturnRequest) => apiCall<ReturnReviewResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "return-approved"), data: body }),
	reassign: (cardId: string, body: ReassignReviewRequest) => apiCall<ReassignReviewResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "reassign"), data: body }),
	clarify: (cardId: string, body: ClarifyReviewRequest) => apiCall<ClarifyReviewResult>({ method: "POST", url: DESK_ROUTES.action(cardId, "clarify"), data: body }),
};

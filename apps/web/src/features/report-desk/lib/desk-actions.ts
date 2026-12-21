import type { DeskStage, ReviewWorkspace } from "@schoolos/contracts";

/*
| WHICH CONTROLS TO OFFER. Presentation only: the API checks the grant, scope, claim and state again on every call, and a 403, 409 or 422 is shown
| as the server's answer. Queue rows only have a stage, so what they offer is what that stage allows for the people who prepare the report cards; it is
| not a promise that the caller may do it. The review workspace has the server's own `can` fields, and reviewer controls come from those.
*/
export type RowAction = "submit" | "correct" | "recall" | "clarify";

export const ROW_ACTIONS: Record<DeskStage, RowAction[]> = {
	expected: [], draft: ["submit"], submitted: ["recall", "clarify"], under_review: ["clarify"], returned: ["correct", "clarify"], approved: [], published: [],
};

export const ROW_ACTION_LABELS: Record<RowAction, string> = { submit: "Submit for review", correct: "Open correction", recall: "Recall", clarify: "Send clarification" };
export const ROW_ACTION_DONE: Record<Exclude<RowAction, "clarify">, string> = {
	submit: "Submitted for review.", correct: "Correction opened. The report card is a draft again.", recall: "Recalled. The report card is a draft again.",
};

export interface WorkspaceControls { claim: boolean; approve: boolean; return: boolean; returnApproved: boolean; reassign: boolean; clarify: boolean }

/** Reviewer controls for one workspace: the server's `can` flags decide who, the workflow status decides which step. */
export function workspaceControls(ws: Pick<ReviewWorkspace, "can" | "workflow">): WorkspaceControls {
	const status = ws.workflow.status;
	const review = ws.can.review;
	return {
		claim: review && status === "submitted",
		approve: review && status === "under_review",
		return: review && (status === "submitted" || status === "under_review"),
		returnApproved: review && status === "approved",
		reassign: ws.can.reassign && status === "under_review",
		clarify: review && (status === "submitted" || status === "under_review" || status === "returned"),
	};
}

export const SELF_APPROVAL_NOTICE = "You also submitted this report card. Approving your own submission is allowed, and it is recorded in the audit trail.";

export const ACTION_LABELS: Record<string, string> = {
	submit: "Submitted", correct: "Correction opened", recall: "Recalled", claim: "Claimed for review", approve: "Approved", return: "Returned",
	return_approved: "Returned after approval", "return-approved": "Returned after approval", reassign: "Reassigned", clarify: "Clarification", release: "Released",
};
export const actionLabel = (action: string): string => ACTION_LABELS[action] ?? action.replace(/_/g, " ");

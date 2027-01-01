import { z } from "zod";

/*
| REPORT DESK (R2.3 pieces 3 to 5): the staff review queue, the review workspace and the review actions.
| Request schemas mirror the API DTOs (apps/api/tests/contracts/parity.test.ts fails when they drift); response types describe what comes back.
| Everything here is staff only. Families keep the report-cards shapes and never see any of it.
*/
const id = z.string().uuid();

export const DESK_STAGES = ["expected", "draft", "submitted", "under_review", "returned", "approved", "published"] as const;
export type DeskStage = (typeof DESK_STAGES)[number];
export const DESK_STATUSES = ["expected", "draft", "submitted", "under_review", "returned", "approved", "ready_for_publication", "published"] as const;
export type DeskStatus = (typeof DESK_STATUSES)[number];
export const DESK_ATTENTION = ["returned_awaiting_correction", "submitted_awaiting_claim", "under_review", "stale_source", "incomplete_required_content", "approved_awaiting_release"] as const;
export type DeskAttention = (typeof DESK_ATTENTION)[number];

export const REVIEW_REASON_MAX = 500;
export const CLARIFICATION_MAX = 2000;

const deskFilters = { termId: id.optional(), branchId: id.optional(), classId: id.optional(), teacherId: id.optional(), reviewerId: id.optional() };
/** GET /report-cards/desk/overview */
export const DeskOverviewQueryRequest = z.object(deskFilters).strict();
export type DeskOverviewQueryRequest = z.infer<typeof DeskOverviewQueryRequest>;
/** GET /report-cards/desk/queue (limit max 100, default 25) */
export const DeskQueueQueryRequest = z.object({
	...deskFilters, status: z.enum(DESK_STATUSES).optional(), attention: z.enum(DESK_ATTENTION).optional(),
	page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict();
export type DeskQueueQueryRequest = z.infer<typeof DeskQueueQueryRequest>;

const reason = z.string().trim().min(1, "Please say why").max(REVIEW_REASON_MAX);
/** POST /report-cards/:id/review/return and /return-approved */
export const ReviewReturnRequest = z.object({ reason }).strict();
export type ReviewReturnRequest = z.infer<typeof ReviewReturnRequest>;
/** POST /report-cards/:id/review/reassign */
export const ReassignReviewRequest = z.object({ reviewerUserId: id, reason }).strict();
export type ReassignReviewRequest = z.infer<typeof ReassignReviewRequest>;
/** POST /report-cards/:id/review/clarify */
export const ClarifyReviewRequest = z.object({ message: z.string().trim().min(1).max(CLARIFICATION_MAX) }).strict();
export type ClarifyReviewRequest = z.infer<typeof ClarifyReviewRequest>;
/** submit, correct, recall, claim, approve: an empty body */
export const ReviewActionRequest = z.object({}).strict();
export type ReviewActionRequest = z.infer<typeof ReviewActionRequest>;

export interface DeskPerson { userId: string; name: string | null }
export interface DeskCounts {
	total: number; byStage: Record<DeskStage, number>; readyForPublication: number; attention: Record<DeskAttention, number>;
}
/** GET /report-cards/desk/overview. `filterOptions.reviewers` only for callers holding the explicit ALL review grant, and it lists reviewers who currently hold work in scope: it is NOT a directory of eligible reviewers. */
export interface DeskOverview {
	term: { id: string; name: string; session: string }; scope: "ALL" | "BRANCH" | "ASSIGNED" | "OWN" | null; counts: DeskCounts;
	filterOptions: {
		branches: { id: string; name: string }[]; classes: { id: string; name: string; branchId: string | null }[]; teachers: { id: string; name: string }[];
		reviewers?: { userId: string; name: string | null; count: number }[];
	};
	can: { review: boolean; reassign: boolean; publish: boolean };
}
export interface DeskQueueRow {
	key: string; cardId: string | null; stage: DeskStage; readyForPublication: boolean; hasReleased: boolean;
	student: { id: string; name: string; admissionNumber: string | null }; class: { id: string; name: string | null; branchId: string | null } | null;
	revision: { number: number; submittedAt: string | null } | null; missingSubjects: number; attention: DeskAttention[];
	/** Present only for callers holding the explicit ALL review grant. */
	reviewer?: DeskPerson | null;
}
export interface DeskPaginationMeta { total: number; page: number; limit: number; totalPages: number; hasNext: boolean; hasPrev: boolean }
export interface DeskQueuePage { data: DeskQueueRow[]; meta: DeskPaginationMeta }

export interface WorkspaceAction {
	id: string; revisionNumber: number | null; action: string; step: string | null; actor: DeskPerson | null; reason: string | null;
	fromStatus: string | null; toStatus: string | null; refersToActionId: string | null; at: string;
}
/** GET /report-cards/:id/review/workspace (staff with the explicit ALL review grant) */
export interface ReviewWorkspace {
	card: { id: string; student: { id: string; name: string; admissionNumber: string | null }; class: { id: string; name: string } | null; term: { id: string; name: string; session: string } };
	current: null | {
		revisionId: string; number: number; status: string; origin: string; basedOnNumber: number | null;
		content: {
			snapshot: unknown; teacherRemark: string | null; principalRemark: string | null; totalScore: number | null; averageScore: number | null;
			position: number | null; outOf: number | null; missingSubjects: string[]; incompleteOverride: boolean; contentHash: string | null;
		};
		submittedAt: string | null; submittedBy: DeskPerson | null; amendmentReason: string | null;
	};
	readiness: { stale: boolean; staleReason: string | null; missingSubjects: string[]; blockers: { code: string; message: string }[]; readyForPublication: boolean };
	workflow: {
		status: string | null; attention: DeskAttention[]; reviewer: DeskPerson | null;
		assignments: { actionId: string; reviewer: DeskPerson | null; via: "claim" | "reassign" }[];
		approvalEffective: boolean; approvals: { actionId: string; by: DeskPerson | null; at: string }[];
	};
	actions: WorkspaceAction[];
	released: {
		current: { number: number; releasedAt: string | null } | null;
		history: { number: number; status: string; origin: string; releasedAt: string | null; supersededAt: string | null; amendmentReason: string | null }[];
	};
	can: { review: boolean; reassign: boolean; release: boolean };
}
export interface ReviewClarification { id: string; revisionId: string; revisionNumber: number; authorId: string | null; message: string; createdAt: string }
export interface ReviewClarifications { cardId: string; clarifications: ReviewClarification[] }

/** Results of the review actions. `selfApproval` on approve is true when the approver also submitted it (allowed by default, flagged in the audit trail). */
export interface ReviewActionResult { cardId: string; revisionId: string }
export interface SubmitReviewResult extends ReviewActionResult { revisionNumber: number; contentHash: string }
export interface CorrectReviewResult extends ReviewActionResult { revisionNumber: number; basedOnRevisionId: string }
export interface ApproveReviewResult extends ReviewActionResult { selfApproval: boolean }
export interface ReturnReviewResult extends ReviewActionResult { invalidated?: number }
export interface ReassignReviewResult extends ReviewActionResult { from: string | null; to: string }
export interface ClarifyReviewResult extends ReviewActionResult { actionId: string }

/** Every Desk route, so a test can prove the web app calls nothing else. */
export const DESK_ROUTES = {
	overview: "/report-cards/desk/overview", queue: "/report-cards/desk/queue",
	workspace: (cardId: string) => `/report-cards/${cardId}/review/workspace`,
	clarifications: (cardId: string) => `/report-cards/${cardId}/review/clarifications`,
	action: (cardId: string, action: "submit" | "correct" | "recall" | "claim" | "approve" | "return" | "return-approved" | "reassign" | "clarify") => `/report-cards/${cardId}/review/${action}`,
} as const;

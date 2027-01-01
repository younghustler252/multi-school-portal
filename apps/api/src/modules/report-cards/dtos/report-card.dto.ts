import { z } from "zod";
import { CLASS_PDF_JOB_ID_PATTERN, LEGACY_CLASS_PDF_JOB_ID_PATTERN } from "../services/class-pdf-job-id";
import { CLARIFICATION_MAX_LENGTH } from "../domain/review-policy";
import { MAX_CARDS_PER_REQUEST, REMARK_MAX, UNPUBLISH_REASON_MIN, REVIEW_REASON_MAX } from "../domain/report-card.policy";

/* REPORT CARD DTOs. Strict (unknown fields are rejected). */
const id = z.string().uuid();
const remark = z.string().trim().max(REMARK_MAX).nullable();   // null or empty clears it

export const CardParams = z.object({ id });
/** GET /report-cards/class-pdf/status/:jobId. The job id is "rcpdf-" + 64 hex (services/class-pdf-job-id.ts). The old 16-hex id is still accepted so an in-flight client gets a 404 (re-request the PDF) instead of a validation error; it is never looked up. */
export const ClassPdfJobParams = z.object({ jobId: z.string().regex(new RegExp(`${CLASS_PDF_JOB_ID_PATTERN.source}|${LEGACY_CLASS_PDF_JOB_ID_PATTERN.source}`), "Not a report card job id") });

export const ListCardsQuery = z.object({
    page:      z.coerce.number().int().min(1).default(1),
    limit:     z.coerce.number().int().min(1).max(100).default(20),
    termId:    id.optional(),                    // default: the current term
    classId:   id.optional(),
    studentId: id.optional(),
    status:    z.enum(["draft", "published", "sent"]).optional(),
});

export const OverviewQuery = z.object({ classId: id, termId: id.optional() });

/** Build (or rebuild) DRAFT cards for a class. studentIds limits it to some students; empty = everyone on the class list. */
export const GenerateDto = z.object({
    classId:    id,
    termId:     id.optional(),
    studentIds: z.array(id).min(1).max(MAX_CARDS_PER_REQUEST).optional(),
}).strict();

export const RemarksDto = z.object({ teacherRemark: remark.optional(), principalRemark: remark.optional() }).strict()
    .refine(v => v.teacherRemark !== undefined || v.principalRemark !== undefined, { message: "Send a teacher remark, a principal remark, or both" });

export const PublishDto = z.object({
    ids:          z.array(id).min(1).max(MAX_CARDS_PER_REQUEST),
    allowMissing: z.boolean().optional(),         // publish even though some subjects are not published yet
}).strict();

export const UnpublishDto = z.object({
    ids:    z.array(id).min(1).max(MAX_CARDS_PER_REQUEST),
    reason: z.string().trim().min(UNPUBLISH_REASON_MIN, `Please say why (at least ${UNPUBLISH_REASON_MIN} characters)`).max(500),
}).strict();

/** A reason for a return or a reassignment: trimmed, never blank. */
const reviewReason = z.string().trim().min(1, "Please say why").max(REVIEW_REASON_MAX);

/** POST /report-cards/:id/review/return and /return-approved. */
export const ReviewReturnDto = z.object({ reason: reviewReason }).strict();

/** POST /report-cards/:id/review/reassign. Only who and why: the new reviewer's role, permission and scope are always read from the server, never from the request. */
export const ReassignReviewDto = z.object({ reviewerUserId: id, reason: reviewReason }).strict();

/** POST /report-cards/:id/review/clarify. The message only: who writes it is the authenticated account. */
export const ClarifyReviewDto = z.object({ message: z.string().trim().min(1).max(CLARIFICATION_MAX_LENGTH) }).strict();

/** Review actions with no input (claim, approve, submit, recall, correct): an empty body, nothing else. */
export const ReviewActionDto = z.object({}).strict();

/** ?template= on the preview and the PDF (staff only; families always get the school's own template). */
export const TemplateQuery = z.object({ template: z.enum(["classic", "modern", "minimal", "custom_letterhead"]).optional() });

/** GET /report-cards/class-pdf: a whole class in one PDF. `include` chooses which cards: published cards only (the default), or every card that has content yet (drafts too, watermarked). */
export const ClassPdfQuery = z.object({
    classId:  id,
    termId:   id.optional(),
    template: z.enum(["classic", "modern", "minimal", "custom_letterhead"]).optional(),
    include:  z.enum(["published", "all"]).default("published"),
});

/** ?revision=<n> on GET /report-cards/:id: a released or superseded revision of that card (default: the current released one). */
export const RevisionQuery = z.object({ revision: z.coerce.number().int().min(1).max(9999).optional() });

export type ListCardsQueryType = z.infer<typeof ListCardsQuery>;
export type OverviewQueryType  = z.infer<typeof OverviewQuery>;
export type GenerateDtoType    = z.infer<typeof GenerateDto>;
export type RemarksDtoType     = z.infer<typeof RemarksDto>;
export type PublishDtoType     = z.infer<typeof PublishDto>;
export type UnpublishDtoType   = z.infer<typeof UnpublishDto>;
export type ReviewReturnDtoType = z.infer<typeof ReviewReturnDto>;
export type ClarifyReviewDtoType = z.infer<typeof ClarifyReviewDto>;
export type ReassignReviewDtoType = z.infer<typeof ReassignReviewDto>;
export type ClassPdfQueryType  = z.infer<typeof ClassPdfQuery>;

/** Desk (R2.3 piece 5). Reading only. Every id is validated against what the caller may see before any data is read. */
export const DESK_STATUSES = ["expected", "draft", "submitted", "under_review", "returned", "approved", "ready_for_publication", "published"] as const;
export const DESK_ATTENTION = ["returned_awaiting_correction", "submitted_awaiting_claim", "under_review", "stale_source", "incomplete_required_content", "approved_awaiting_release"] as const;
const deskFilters = {
    termId:     id.optional(),                    // default: the current term
    branchId:   id.optional(),
    classId:    id.optional(),
    teacherId:  id.optional(),                    // the class teacher (staff id) of the class
    reviewerId: id.optional(),                    // the effective reviewer (account id); review holders only
};
export const DeskOverviewQuery = z.object(deskFilters).strict();
export const DeskQueueQuery = z.object({
    ...deskFilters,
    status:    z.enum(DESK_STATUSES).optional(),
    attention: z.enum(DESK_ATTENTION).optional(),
    page:      z.coerce.number().int().min(1).default(1),
    limit:     z.coerce.number().int().min(1).max(100).default(25),
}).strict();
export type DeskOverviewQueryType = z.infer<typeof DeskOverviewQuery>;
export type DeskQueueQueryType = z.infer<typeof DeskQueueQuery>;

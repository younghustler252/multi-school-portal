import { z } from "zod";

const id = z.string().uuid();
const remark = z.string().trim().max(500).nullable();

/** POST /report-cards/generate: build (or rebuild) DRAFT cards for a class. studentIds empty = everyone on the class list. termId default = current term. */
export const GenerateReportCardsRequest = z.object({ classId: id, termId: id.optional(), studentIds: z.array(id).min(1).max(200).optional() }).strict();
export type GenerateReportCardsRequest = z.infer<typeof GenerateReportCardsRequest>;

/** PUT /report-cards/:id/remarks (null or empty clears; teacher remark needs report_cards.generate, principal remark needs report_cards.principal_remark) */
export const ReportCardRemarksRequest = z.object({ teacherRemark: remark.optional(), principalRemark: remark.optional() }).strict()
    .refine(v => v.teacherRemark !== undefined || v.principalRemark !== undefined, { message: "Send a teacher remark, a principal remark, or both" });
export type ReportCardRemarksRequest = z.infer<typeof ReportCardRemarksRequest>;

/** POST /report-cards/publish (allowMissing: publish although some subjects are not published yet) */
export const PublishReportCardsRequest = z.object({ ids: z.array(id).min(1).max(200), allowMissing: z.boolean().optional() }).strict();
export type PublishReportCardsRequest = z.infer<typeof PublishReportCardsRequest>;

/** POST /report-cards/unpublish */
export const UnpublishReportCardsRequest = z.object({ ids: z.array(id).min(1).max(200), reason: z.string().trim().min(5, "Please say why (at least 5 characters)").max(500) }).strict();
export type UnpublishReportCardsRequest = z.infer<typeof UnpublishReportCardsRequest>;

/** Query of GET /report-cards */
export const ListReportCardsQueryRequest = z.object({
    page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20),
    termId: id.optional(), classId: id.optional(), studentId: id.optional(), status: z.enum(["draft", "published", "sent"]).optional(),
});
export type ListReportCardsQueryRequest = z.infer<typeof ListReportCardsQueryRequest>;

/** draft: built, remarks editable, hidden from families. published: frozen and visible. sent: guardians were told. ("generated" is legacy and never appears.) */
export type ReportCardStatus = "draft" | "published" | "sent";

export interface ReportCardSubject {
    classSubjectId: string; subjectName: string; teacher: string | null;
    parts: { position: number; name: string; kind: "ca" | "exam"; maxScore: number; score: number | null; absent: boolean }[];
    ca: number | null; exam: number | null; total: number | null; grade: string | null; remark: string | null; isPass: boolean | null; position: number | null; outOf: number | null;
}
export interface ReportCardSnapshot {
    version: number; generatedAt: string; fingerprint: string[]; session: string; term: string;
    class: { id: string; name: string; level: string | null };
    student: { id: string; firstName: string; lastName: string; admissionNumber: string | null; gender: string | null };
    result: {
        subjects: ReportCardSubject[]; missing: { classSubjectId: string; subjectName: string }[];
        totalScore: number | null; averageScore: number | null; subjectsCounted: number;
        overallGrade: { grade: string; remark: string; isPass: boolean } | null; position: number | null; outOf: number;
    };
    attendance: { marked: number; present: number; absent: number; late: number; excused: number } | null;
}
/** GET /report-cards rows. `stale` is only present for staff. */
export interface ReportCardListItem {
    id: string; status: ReportCardStatus; student: { id: string; name: string; admissionNumber: string | null }; class: { id: string; name: string } | null;
    term: { id: string; name: string; session: string }; totalScore: number | null; averageScore: number | null; position: number | null; outOf: number | null;
    subjects: number; missingSubjects: number; publishedAt: string | null; stale?: boolean;
}
/** Which released revision a response shows. `current` is the one families see by default; `superseded` was replaced by a later release (show it labelled as possibly outdated). */
export type ReleasedRevisionState = "current" | "superseded";
export interface ReleasedRevisionInfo { number: number; state: ReleasedRevisionState; releasedAt: string | null; supersededAt: string | null; currentNumber: number }
/** GET /report-cards/:id/history. Families get 404 once the card has no current released revision (withdrawn). */
export interface ReportCardHistory {
    id: string; student: { id: string; name: string }; term: { id: string; name: string; session: string }; current: number | null;
    versions: { revision: number; current: boolean; state: ReleasedRevisionState; releasedAt: string | null; totalScore: number | null; averageScore: number | null; position: number | null; outOf: number | null; amended: boolean; amendedAt: string | null }[];
}
/**
 * GET /report-cards/:id, optional ?revision=<n> (a released or superseded revision of that card). The content comes from a released revision only, for families AND staff;
 * `revision` is present whenever the card has a released revision. Families see only the hand-listed fields.
 */
/** GET /report-cards/:id. Staff also get unpublishReason, stale, staleReason and a full `can`; families get can: { download }. */
export interface ReportCardDetail extends Omit<ReportCardListItem, "subjects" | "missingSubjects"> {
    teacherRemark: string | null; principalRemark: string | null; generatedAt: string | null; snapshot: ReportCardSnapshot | null;
    revision?: ReleasedRevisionInfo; amended?: boolean; amendedAt?: string | null;
    unpublishReason?: string | null; stale?: boolean; staleReason?: string | null;
    can: { download: boolean; editRemark?: boolean; editPrincipalRemark?: boolean; regenerate?: boolean; publish?: boolean; unpublish?: boolean };
}
/** GET /report-cards/overview?classId&termId */
export interface ClassOverview {
    class: { id: string; name: string }; term: { id: string; name: string; session: string };
    subjects: { published: number; total: number; list: { classSubjectId: string; name: string; published: boolean }[] };
    students: { student: { id: string; name: string; admissionNumber: string | null }; live: { averageScore: number | null; position: number | null; subjects: number };
        card: { id: string; status: ReportCardStatus; stale: boolean; hasTeacherRemark: boolean; hasPrincipalRemark: boolean } | null }[];
    counts: { students: number; noCard: number; draft: number; published: number; stale: number };
    can: { generate: boolean; publish: boolean };
}
export interface GenerateReportCardsResult {
    classId: string; termId: string; created: number; updated: number; skipped: { studentId: string; reason: "not_on_class_list" | "already_published" }[];
    subjects: { published: number; total: number; missing: string[] };
}
export interface PublishOutcome { id: string; ok: boolean; reason?: "not_found" | "already_published" | "not_generated" | "stale" | "blocked" | "not_published"; detail?: string[] }
export interface PublishReportCardsResult { published: number; guardiansTold: number; notifyError: string | null; results: PublishOutcome[] }
export interface UnpublishReportCardsResult { unpublished: number; results: PublishOutcome[] }

/** ?template= on GET /report-cards/:id/preview, /:id/pdf and /template-preview (staff only; families always get the school's own template) */
export const ReportCardTemplateKeys = ["classic", "modern", "minimal", "custom_letterhead"] as const;
export type ReportCardTemplateKey = (typeof ReportCardTemplateKeys)[number];
export const ReportCardTemplateQuery = z.object({ template: z.enum(ReportCardTemplateKeys).optional() });
export type ReportCardTemplateQuery = z.infer<typeof ReportCardTemplateQuery>;

/** GET /report-cards/templates: the picker. Save the choice with the existing School Settings call (reportCardTemplate). */
export interface ReportCardTemplateOption { key: ReportCardTemplateKey; name: string; description: string; current: boolean; available: boolean; unavailableReason: string | null }
/**
 * GET /report-cards/:id/preview and GET /report-cards/template-preview: the page as data, to show in
 * <iframe sandbox srcDoc={html} /> (an iframe cannot send the login header, so it is not a URL). It is the same markup the PDF is printed from.
 * `fellBack` is true when the saved template is no longer available (for example after a plan downgrade) and classic was used.
 */
export interface ReportCardPreview { template: ReportCardTemplateKey; fellBack: boolean; html: string }

/**
 * GET /report-cards/class-pdf?classId&termId&template=&include=published|all : every card of a class in ONE pdf
 * (one page break after each). Cached by content hash, so a repeat call with nothing changed returns instantly.
 * `include=published` (default): only published/sent cards. `include=all`: any card with content yet, drafts too (watermarked).
 * Needs report_cards.view (ALL, or the class teacher) and the plan feature report_cards.pdf.
 *
 * TWO outcomes, told apart by the HTTP status:
 * - 200, Content-Type: application/pdf — the PDF, already cached. No JSON body to type.
 * - 202 — not cached yet (a render was just started in the background; a big class can take long enough to outrun
 *   an HTTP/gateway timeout, so it is never rendered inline). Body is `ClassPdfQueued`. Poll
 *   `GET /report-cards/class-pdf/status/:jobId` (`ClassPdfJobStatus`) until `status: "done"`, then repeat the
 *   SAME `GET /report-cards/class-pdf` call: it is now a cache hit (200, the PDF).
 */
export const ClassPdfJobParamsRequest = z.object({ jobId: z.string().regex(/^rcpdf-[0-9a-f]{64}$|^[0-9a-f]{16}$/, "Not a report card job id") });
export type ClassPdfJobParamsRequest = z.infer<typeof ClassPdfJobParamsRequest>;

export const ClassPdfQueryRequest = z.object({
    classId: id, termId: id.optional(), template: z.enum(ReportCardTemplateKeys).optional(),
    include: z.enum(["published", "all"]).default("published"),
});
export type ClassPdfQueryRequest = z.infer<typeof ClassPdfQueryRequest>;

export interface ClassPdfQueued { status: "queued"; jobId: string; filename: string; cardCount: number; pollUrl: string }

/**
 * Job ids are "rcpdf-" + 64 hex, derived on the server from the complete job scope (school, term, class, template, inclusion, content); treat them as opaque
 * and take them only from the 202 response. The old 16-hex id still passes validation for one release window but is always answered 404, like any job that is
 * not available to the caller (absent, expired, another school, a class outside the caller's scope): the answer is one identical 404, so re-request the PDF.
 */
/** GET /report-cards/class-pdf/status/:jobId. "queued" covers both waiting and actively rendering. "unknown" is no longer returned for a missing job (that is a 404, see above); a 404 means re-request the PDF. "done" is reported only while the PDF for the class's current content is really cached; a completed job whose PDF is missing, invalid or out of date reports "unknown": repeat the class-pdf request, which starts a fresh job. "failed" is terminal; repeating the request retries it. */
export const ClassPdfJobStatuses = ["queued", "done", "failed", "unknown"] as const;
export type ClassPdfJobStatus = { status: (typeof ClassPdfJobStatuses)[number] };

/*
| BULK EXPORTS (R2.4 W5). POST /report-cards/exports (202) { termId?, classIds? | all: true }; GET /report-cards/exports/:id; GET /:id/download; POST /:id/retry (202).
| Needs report_cards.export and the plan feature report_cards.pdf. 503 REPORT_EXPORT_DISABLED while bulk dispatch is switched off.
*/
export type ReportExportState = "queued" | "running" | "ready" | "partial" | "failed" | "expired";
export type ReportExportClassState = "queued" | "running" | "ready" | "failed" | "skipped";
export type ReportExportFailureReason = "render_failed" | "class_too_large";
export interface ReportExportView {
    id: string; state: ReportExportState; termId: string; scopeAll: boolean; requestedAt: string; expiresAt: string | null; complete: boolean;
    classes: Array<{ classId: string; className: string; state: ReportExportClassState; cardCount: number; reason: ReportExportFailureReason | null }>;
}
export interface ReportExportDownload { url: string; expiresInSeconds: number; filename: string; partial: boolean }

import { Router } from "express";
import { container } from "../../../container";
import { ReportCardController } from "../controllers/report-card.controller";
import { authenticate } from "../../../infrastructure/middleware/auth.middleware";
import { requireTenant } from "../../../infrastructure/middleware/tenant-resolver.middleware";
import { requirePermission, requireAnyPermission, loadAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { requireFeature } from "../../../infrastructure/middleware/feature-gate.middleware";
import exportRoutes from "./report-export.routes";
import assignmentRoutes from "./template-assignments.routes";

/*
| REPORT CARD ROUTES (school realm, mounted at /report-cards). Fixed paths come before "/:id".
| report_cards.view      = list, open, overview, PDF (scope decides whose; families see published cards only). This replaces my-children.
| report_cards.generate  = build draft cards, write the teacher's remark      report_cards.principal_remark = the principal's remark
| report_cards.publish   = publish and take back. Everything is scoped again inside the use cases.
| /templates, /template-preview and /:id/preview return JSON { html, template } to show in an iframe (srcdoc); ?template= tries another template (staff only).
| report_cards.review         = claim, approve and return a submitted report card; return an approved one that is not released. Must be listed on a role at ALL scope (the service refuses any other scope and a School Admin's blanket access).
| report_cards.review_manage  = reassign a review to another reviewer. Must be listed on a role (School Admin's blanket access does not count; the service refuses it).
| submit, correct, recall: no permission guard on the route. The use case resolves card visibility first (404), then needs report_cards.generate with class scope (ALL, or the class teacher) (403), then the service decides state (409); recall is also submitter-only and never once claimed.
| clarify (write) and clarifications (read) need review OR generate at the route; the use case then allows an ALL-scope reviewer or a submitter of this card. Staff only.
| The routes only require the key; the lifecycle service enforces scope and the explicit-grant rule from the verified Access.
| The PDF also needs the plan feature report_cards.pdf.
*/
const router = Router();
const ctrl = () => container.resolve<ReportCardController>("reportCardController");
const guard = (permission: string) => [authenticate, requireTenant, requirePermission(permission)] as const;

router.use("/exports", exportRoutes);
router.use("/template-assignments", assignmentRoutes);
router.get("/", ...guard("report_cards.view"), (q, s, n) => ctrl().list(q, s, n));
// the template picker and its sample preview (staff: report cards or school settings)
router.get("/templates", authenticate, requireTenant, requireAnyPermission("report_cards.view", "school_settings.view"), (q, s, n) => ctrl().templates(q, s, n));
router.get("/template-preview", authenticate, requireTenant, requireAnyPermission("report_cards.view", "school_settings.view"), (q, s, n) => ctrl().templatePreview(q, s, n));
router.get("/desk/overview", ...guard("report_cards.view"), (q, s, n) => ctrl().deskOverview(q, s, n));
router.get("/desk/queue", ...guard("report_cards.view"), (q, s, n) => ctrl().deskQueue(q, s, n));
router.get("/overview", ...guard("report_cards.view"), (q, s, n) => ctrl().overview(q, s, n));
// a whole class in one PDF (cached; a miss renders in the background, see .../class-pdf/status/:jobId); both must come before "/:id"
router.get("/class-pdf", ...guard("report_cards.view"), requireFeature("report_cards.pdf"), (q, s, n) => ctrl().classPdf(q, s, n));
router.get("/class-pdf/status/:jobId", ...guard("report_cards.view"), requireFeature("report_cards.pdf"), (q, s, n) => ctrl().classPdfStatus(q, s, n));
router.post("/generate", ...guard("report_cards.generate"), (q, s, n) => ctrl().generate(q, s, n));
router.post("/publish", ...guard("report_cards.publish"), (q, s, n) => ctrl().publish(q, s, n));
router.post("/unpublish", ...guard("report_cards.publish"), (q, s, n) => ctrl().unpublish(q, s, n));
router.post("/:id/review/submit", authenticate, requireTenant, loadAccess, (q, s, n) => ctrl().submitReview(q, s, n));
router.post("/:id/review/correct", authenticate, requireTenant, loadAccess, (q, s, n) => ctrl().correctReview(q, s, n));
router.post("/:id/review/recall", authenticate, requireTenant, loadAccess, (q, s, n) => ctrl().recallReview(q, s, n));
router.post("/:id/review/clarify", authenticate, requireTenant, requireAnyPermission("report_cards.review", "report_cards.generate"), (q, s, n) => ctrl().clarifyReview(q, s, n));
router.get("/:id/review/clarifications", authenticate, requireTenant, requireAnyPermission("report_cards.review", "report_cards.generate"), (q, s, n) => ctrl().clarifications(q, s, n));
router.get("/:id/review/workspace", ...guard("report_cards.view"), (q, s, n) => ctrl().reviewWorkspace(q, s, n));
router.post("/:id/review/claim", ...guard("report_cards.review"), (q, s, n) => ctrl().claimReview(q, s, n));
router.post("/:id/review/approve", ...guard("report_cards.review"), (q, s, n) => ctrl().approveReview(q, s, n));
router.post("/:id/review/return", ...guard("report_cards.review"), (q, s, n) => ctrl().returnReview(q, s, n));
router.post("/:id/review/return-approved", ...guard("report_cards.review"), (q, s, n) => ctrl().returnApprovedReview(q, s, n));
router.post("/:id/review/reassign", ...guard("report_cards.review_manage"), (q, s, n) => ctrl().reassignReview(q, s, n));
router.get("/:id", ...guard("report_cards.view"), (q, s, n) => ctrl().get(q, s, n));
router.get("/:id/history", ...guard("report_cards.view"), (q, s, n) => ctrl().history(q, s, n));
router.get("/:id/preview", ...guard("report_cards.view"), (q, s, n) => ctrl().preview(q, s, n));
router.post("/:id/document", ...guard("report_cards.view"), requireFeature("report_cards.pdf"), (q, s, n) => ctrl().requestDocument(q, s, n));
router.get("/:id/document", ...guard("report_cards.view"), requireFeature("report_cards.pdf"), (q, s, n) => ctrl().documentStatus(q, s, n));
router.get("/:id/document/download", ...guard("report_cards.view"), requireFeature("report_cards.pdf"), (q, s, n) => ctrl().downloadDocument(q, s, n));
router.get("/:id/pdf", ...guard("report_cards.view"), requireFeature("report_cards.pdf"), (q, s, n) => ctrl().pdf(q, s, n));
router.put("/:id/remarks", authenticate, requireTenant, requireAnyPermission("report_cards.generate", "report_cards.principal_remark"), (q, s, n) => ctrl().remarks(q, s, n));

export default router;

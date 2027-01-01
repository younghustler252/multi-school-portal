import { Router } from "express";
import { container } from "../../../container";
import { TemplateAssignmentsController } from "../controllers/template-assignments.controller";
import { authenticate } from "../../../infrastructure/middleware/auth.middleware";
import { requireTenant } from "../../../infrastructure/middleware/tenant-resolver.middleware";
import { requirePermission } from "../../../infrastructure/middleware/rbac.middleware";

/* /report-cards/template-assignments: report_cards.templates.manage (ALL); the use case checks the scope again. */
const router = Router();
const ctrl = () => container.resolve<TemplateAssignmentsController>("templateAssignmentsController");
const guard = [authenticate, requireTenant, requirePermission("report_cards.templates.manage")] as const;
router.get("/", ...guard, (q, s, n) => ctrl().list(q, s, n));
router.put("/", ...guard, (q, s, n) => ctrl().put(q, s, n));
router.delete("/:id", ...guard, (q, s, n) => ctrl().remove(q, s, n));
export default router;

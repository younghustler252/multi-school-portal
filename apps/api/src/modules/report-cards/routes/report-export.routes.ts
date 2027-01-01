import { Router } from "express";
import { container } from "../../../container";
import { ReportExportController } from "../controllers/report-export.controller";
import { authenticate } from "../../../infrastructure/middleware/auth.middleware";
import { requireTenant } from "../../../infrastructure/middleware/tenant-resolver.middleware";
import { requirePermission } from "../../../infrastructure/middleware/rbac.middleware";
import { requireFeature } from "../../../infrastructure/middleware/feature-gate.middleware";

/* BULK EXPORTS (mounted at /report-cards/exports, before "/:id"). report_cards.export + the plan feature report_cards.pdf; scope, requester and class access are checked again inside the service on every call. */
const router = Router();
const ctrl = () => container.resolve<ReportExportController>("reportExportController");
const guard = [authenticate, requireTenant, requirePermission("report_cards.export"), requireFeature("report_cards.pdf")] as const;
router.post("/", ...guard, (q, s, n) => ctrl().create(q, s, n));
router.get("/:id", ...guard, (q, s, n) => ctrl().status(q, s, n));
router.get("/:id/download", ...guard, (q, s, n) => ctrl().download(q, s, n));
router.post("/:id/retry", ...guard, (q, s, n) => ctrl().retry(q, s, n));
export default router;

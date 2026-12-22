import { Router } from "express";
import { container } from "../../../container";
import { PlatformAnalyticsController } from "../controllers/platform-analytics.controller";
import { authenticate } from "../../../infrastructure/middleware/auth.middleware";
import { requirePermission } from "../../../infrastructure/middleware/rbac.middleware";

/*
| PLATFORM ANALYTICS ROUTES (admin host, mounted at /platform/analytics). R5.2.1 / S1 shipped /capabilities; R5.2.3 / S3 adds three aggregate routes:
|   GET /capabilities   availability metadata only (no metric value, no tenant data)
|   GET /overview       P-1, P-2, P-5 headline (snapshots)
|   GET /schools        P-2, P-3 registration trend, P-4 verification snapshot
|   GET /users         P-5 global identity metrics
| Every route needs platform.analytics.view and reads the PUBLIC database only. There is deliberately no subscriptions route yet (S4). The guard is authenticate -> requirePermission: a school
| session can never hold a "platform." key (Access.can), and a platform session on a school host is refused by ensureAccess.
| D3 (Issue #140 OD-2): no build containing this route may be deployed to an environment with platform roles until the owner has
| approved the first-deployment role/member inventory and the effective-access impact.
*/
const router = Router();
const ctrl   = () => container.resolve<PlatformAnalyticsController>("platformAnalyticsController");

router.get("/capabilities", authenticate, requirePermission("platform.analytics.view"), (q, s, n) => ctrl().capabilities(q, s, n));
for (const route of ["overview", "schools", "users"] as const)
    router.get(`/${route}`, authenticate, requirePermission("platform.analytics.view"), (q, s, n) => ctrl()[route](q, s, n));

export default router;

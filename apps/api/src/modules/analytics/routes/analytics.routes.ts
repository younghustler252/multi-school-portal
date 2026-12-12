import { Router } from "express";
import { container } from "../../../container";
import { AnalyticsController } from "../controllers/analytics.controller";
import { authenticate } from "../../../infrastructure/middleware/auth.middleware";
import { requireTenant } from "../../../infrastructure/middleware/tenant-resolver.middleware";
import { requireAnyPermission } from "../../../infrastructure/middleware/rbac.middleware";

/*
| ANALYTICS ROUTES (school realm, mounted at /analytics on the school's host).
|   GET /capabilities   what this person can open, with the plan's limits (any analytics permission; not plan-gated)
| Report routes (overview, students, staff, attendance, ...) are added in the later stages. Each one uses
|   authenticate, requireTenant, requireAnalytics(area), then a use case that validates the range against the plan's
|   lookback and maximum range BEFORE querying. Fixed paths come before any "/:id".
*/
const router = Router();
const ctrl   = () => container.resolve<AnalyticsController>("analyticsController");
const anyAnalytics = requireAnyPermission("analytics.view", "analytics.finance.view", "analytics.export");

router.get("/capabilities", authenticate, requireTenant, anyAnalytics, (q, s, n) => ctrl().capabilities(q, s, n));

export default router;

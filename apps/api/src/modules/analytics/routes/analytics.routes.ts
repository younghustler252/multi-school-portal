import { Router } from "express";
import { container } from "../../../container";
import { AnalyticsController } from "../controllers/analytics.controller";
import { authenticate } from "../../../infrastructure/middleware/auth.middleware";
import { requireTenant } from "../../../infrastructure/middleware/tenant-resolver.middleware";
import { requireAnyPermission } from "../../../infrastructure/middleware/rbac.middleware";
import { requireAnalytics } from "./analytics-guard";
import { analyticsExportLimiter } from "../../../infrastructure/middleware/rate-limit.middleware";

/*
| ANALYTICS ROUTES (school realm, mounted at /analytics on the school's host).
|   GET /capabilities   what this person can open, with the plan's limits (any analytics permission; not plan-gated)
|   GET /overview /students /enrolments /staff /attendance   basic school analytics (Stage 2)
| Each report uses authenticate, requireTenant, requireAnalytics(area) (permission, then plan), then a use case that checks the
| underlying module permission and scope and validates the range against the plan's lookback and maximum range BEFORE querying.
|   GET /academics /finance /exports/:key                    academics, finance and CSV exports (Part 3)
| Fixed paths come before the one parameter route, so nothing is shadowed.
*/
const router = Router();
const ctrl   = () => container.resolve<AnalyticsController>("analyticsController");
const anyAnalytics = requireAnyPermission("analytics.view", "analytics.finance.view", "analytics.export");

router.get("/capabilities", authenticate, requireTenant, anyAnalytics, (q, s, n) => ctrl().capabilities(q, s, n));

router.get("/overview",   authenticate, requireTenant, requireAnalytics("overview"),   (q, s, n) => ctrl().overview(q, s, n));
router.get("/students",   authenticate, requireTenant, requireAnalytics("students"),   (q, s, n) => ctrl().students(q, s, n));
router.get("/enrolments", authenticate, requireTenant, requireAnalytics("enrolments"), (q, s, n) => ctrl().enrolments(q, s, n));
router.get("/staff",      authenticate, requireTenant, requireAnalytics("staff"),      (q, s, n) => ctrl().staff(q, s, n));
router.get("/attendance", authenticate, requireTenant, requireAnalytics("attendance"), (q, s, n) => ctrl().attendance(q, s, n));

// Part 3: academics follow the school calendar (a term); finance is school-wide and needs its own permission; exports are a separate entitlement.
// The export limiter sits AFTER the guard: only a person who may export spends the budget, and it counts every attempt that reaches the report code.
router.get("/academics",    authenticate, requireTenant, requireAnalytics("academics"), (q, s, n) => ctrl().academics(q, s, n));
router.get("/finance",      authenticate, requireTenant, requireAnalytics("finance"),   (q, s, n) => ctrl().finance(q, s, n));
router.get("/exports/:key", authenticate, requireTenant, requireAnalytics("export"), analyticsExportLimiter, (q, s, n) => ctrl().exportCsv(q, s, n));

export default router;

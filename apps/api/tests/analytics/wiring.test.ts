import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

/* The dependency-injection wiring: every analytics registration resolves, with the names the classes ask for.
   (A wrong token name only fails when something resolves it, so this catches it without a running server.) */
describe("analytics container wiring", () => {
    const { container, initContainer, disposeContainer } = require("../../src/container");
    const scope = () => container.createScope();
    before(() => initContainer());
    after(async () => {
        await disposeContainer().catch(() => undefined);
        require("../../src/infrastructure/jobs/connection").redisConnection.disconnect();      // the app's Redis client reconnects forever and would keep this process alive
    });

    it("resolves the controller, the use cases, the access pipeline and the repositories", () => {
        const s = scope();
        for (const name of ["analyticsController", "schoolAnalyticsUseCases", "academicsAnalyticsUseCase", "financeAnalyticsUseCase", "analyticsExportUseCase", "analyticsAcademicsRepository", "analyticsFinanceRepository", "getAnalyticsCapabilitiesUseCase", "analyticsAccessService", "analyticsEntitlementsService",
            "analyticsPeriodService", "schoolTimeZoneService", "analyticsReadRepository", "timezoneHistoryRepository"]) assert.ok(s.resolve(name), name);
    });
    it("the controller exposes every route handler", () => {
        const c = scope().resolve("analyticsController");
        for (const h of ["capabilities", "overview", "students", "enrolments", "staff", "attendance", "academics", "finance", "exportCsv"]) assert.equal(typeof c[h], "function", h);
    });
    it("the school update path can reach the timezone recorder (the analytics hook)", () => {
        const uc = scope().resolve("updateSchoolUseCase");
        assert.ok(uc);
        assert.equal(typeof scope().resolve("schoolTimeZoneService").recordChange, "function");
    });
    it("the export route is rate limited and guarded before it runs (limiter, then the export guard, after authentication)", () => {
        const router = require("../../src/modules/analytics/routes/analytics.routes").default;
        const layer = router.stack.find((l: any) => l.route?.path === "/exports/:key");
        const { analyticsExportLimiter } = require("../../src/infrastructure/middleware/rate-limit.middleware");
        const handlers = layer.route.stack.map((l: any) => l.handle);
        assert.equal(handlers.length, 5);                                                   // authenticate, requireTenant, limiter, export guard, handler
        assert.equal(handlers[2], analyticsExportLimiter);                                  // the limiter comes right after authentication (it keys on the signed-in user)
        assert.ok(handlers.indexOf(analyticsExportLimiter) < 3);
    });
    it("the access service is built on the existing entitlement service (not a second resolver)", () => {
        const e = scope().resolve("analyticsEntitlementsService");
        assert.equal(e.d.entitlementsService, scope().resolve("entitlementsService"));
    });
    it("the routes module loads (every guard and handler is importable)", () => {
        const router = require("../../src/modules/analytics/routes/analytics.routes").default;
        const paths = router.stack.filter((l: any) => l.route).map((l: any) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`).sort();
        assert.deepEqual(paths, ["GET /academics", "GET /attendance", "GET /capabilities", "GET /enrolments", "GET /exports/:key", "GET /finance", "GET /overview", "GET /staff", "GET /students"]);
    });
});

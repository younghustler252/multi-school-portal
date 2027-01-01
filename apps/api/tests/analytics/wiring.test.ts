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
        for (const name of ["analyticsController", "schoolAnalyticsUseCases", "getAnalyticsCapabilitiesUseCase", "analyticsAccessService", "analyticsEntitlementsService",
            "analyticsPeriodService", "schoolTimeZoneService", "analyticsReadRepository", "timezoneHistoryRepository",
            "academicsAnalyticsUseCase", "financeAnalyticsUseCase", "analyticsExportUseCase", "analyticsAcademicsRepository", "analyticsFinanceRepository"]) assert.ok(s.resolve(name), name);
    });
    it("resolves the platform analytics registrations (R5.2.1 / S1), built on the shared prismaClient", () => {
        const s = scope();
        for (const name of ["platformAnalyticsController", "getPlatformAnalyticsCapabilitiesUseCase", "platformAnalyticsSettingsService", "platformMetricsUseCases", "platformMetricsRepository"]) assert.ok(s.resolve(name), name);
        assert.equal(s.resolve("platformAnalyticsSettingsService").d.prismaClient, s.resolve("prismaClient"));
        assert.equal(typeof s.resolve("platformAnalyticsController").capabilities, "function");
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
    it("the access service is built on the existing entitlement service (not a second resolver)", () => {
        const e = scope().resolve("analyticsEntitlementsService");
        assert.equal(e.d.entitlementsService, scope().resolve("entitlementsService"));
    });
    it("the platform analytics router has exactly the S1, S3, S4 and S6.4 routes", () => {
        const router = require("../../src/modules/analytics/routes/analytics.platform.routes").default;
        const paths = router.stack.filter((l: any) => l.route).map((l: any) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`).sort();
        assert.deepEqual(paths, ["GET /capabilities", "GET /overview", "GET /schools", "GET /subscriptions", "GET /tenant", "GET /users"]);
    });
    it("the routes module loads (every guard and handler is importable)", () => {
        const router = require("../../src/modules/analytics/routes/analytics.routes").default;
        const paths = router.stack.filter((l: any) => l.route).map((l: any) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`).sort();
        assert.deepEqual(paths, ["GET /academics", "GET /attendance", "GET /capabilities", "GET /enrolments", "GET /exports/:key", "GET /finance", "GET /overview", "GET /staff", "GET /students"]);
    });
});

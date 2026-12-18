import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AnalyticsEntitlementsService } from "../../src/modules/analytics/services/analytics-entitlements.service";
import { AnalyticsAccessService } from "../../src/modules/analytics/services/analytics-access.service";
import { GetAnalyticsCapabilitiesUseCase, RELEASED_AREAS } from "../../src/modules/analytics/usecases/get-capabilities.usecase";
import { SchoolTimeZoneService } from "../../src/modules/analytics/services/school-timezone.service";
import { fakeEntitlements, FREE_PLAN, guardian, PREMIUM_PLAN, STANDARD_PLAN, staff, STARTER_PLAN } from "./helpers";

const SCHOOL = "school-a";
const svc = (plan: Record<string, never> | Record<string, { bool?: boolean; limit?: number | null }> | null, calls: string[] = []) => {
    const analyticsEntitlementsService = new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(plan as never, calls) });
    return { entitlements: analyticsEntitlementsService, access: new AnalyticsAccessService({ analyticsEntitlementsService }) };
};
const outcome = async (p: Promise<unknown>) => { try { await p; return "allowed"; } catch (e) { return (e as { code?: string }).code ?? "other"; } };

describe("entitlements (read through the existing service, approved defaults)", () => {
    it("E1 every paid plan receives Basic Analytics; Free receives none", async () => {
        for (const plan of [STARTER_PLAN, STANDARD_PLAN, PREMIUM_PLAN]) assert.equal((await svc(plan).entitlements.resolve(SCHOOL)).basic, true);
        assert.equal((await svc(FREE_PLAN).entitlements.resolve(SCHOOL)).basic, false);
    });
    it("E2/E9 a school with no entitled subscription (lapsed, none) gets nothing and zero limits", async () => {
        const e = await svc(null).entitlements.resolve(SCHOOL);
        assert.deepEqual([e.basic, e.advanced, e.finance, e.exports, e.lookbackDays, e.maxRangeDays, e.maxExportRows], [false, false, false, false, 0, 0, 0]);
    });
    it("E3 the lowest paid tier has no advanced areas and no exports", async () => {
        const e = await svc(STARTER_PLAN).entitlements.resolve(SCHOOL);
        assert.deepEqual([e.advanced, e.attendance, e.academic, e.finance, e.exports], [false, false, false, false, false]);
        assert.deepEqual([e.lookbackDays, e.maxRangeDays, e.maxExportRows], [90, 31, 0]);        // no export-row value = not granted = 0
    });
    it("approved limits for the higher tiers", async () => {
        const std = await svc(STANDARD_PLAN).entitlements.resolve(SCHOOL);
        const prm = await svc(PREMIUM_PLAN).entitlements.resolve(SCHOOL);
        assert.deepEqual([std.lookbackDays, std.maxRangeDays, std.maxExportRows], [365, 366, 10_000]);
        assert.deepEqual([prm.lookbackDays, prm.maxRangeDays, prm.maxExportRows], [1095, 731, 50_000]);
    });
    it("a null limit means unlimited (a school override)", async () => {
        const e = await svc({ ...STANDARD_PLAN, "analytics.lookback_days": { limit: null } }).entitlements.resolve(SCHOOL);
        assert.equal(e.lookbackDays, null);
    });
    it("everything needs analytics.basic: an advanced flag alone opens nothing", async () => {
        const e = await svc({ "analytics.advanced": { bool: true }, "analytics.finance": { bool: true }, "modules.fees": { bool: true } }).entitlements.resolve(SCHOOL);
        assert.equal(e.advanced, false);
        assert.equal(e.finance, false);
    });
    it("E4 finance analytics also needs fee management on the plan", async () => {
        const { "modules.fees": _drop, ...noFees } = STANDARD_PLAN;
        assert.equal((await svc(noFees).entitlements.resolve(SCHOOL)).finance, false);
    });
    it("E14 no plan name appears in the analytics code (plans are data, not branches)", async () => {
        const { readFileSync, readdirSync, statSync } = await import("node:fs");
        const { join } = await import("node:path");
        const root = join(__dirname, "../../src/modules/analytics");
        const walk = (d: string): string[] => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });
        const offenders = walk(root).filter(f => !f.endsWith("analytics.entitlement-defaults.ts"))                       // the approved defaults file is the one place plan keys are configured
            .filter(f => /\b(?:planName|plan\.name|systemKey)\b|["'`](?:free|starter|standard|premium)["'`]/i.test(readFileSync(f, "utf8")));
        assert.deepEqual(offenders, []);
    });
});

describe("access decision order: permission, then plan entitlement", () => {
    it("A7 finance needs the permission even when the plan includes finance analytics", async () => {
        const { access } = svc(STANDARD_PLAN);
        const withoutPermission = staff({ "analytics.view": "ALL" });
        assert.equal(await outcome(access.authorize(withoutPermission, SCHOOL, "finance")), "PERMISSION_DENIED");
        assert.equal(await outcome(access.authorize(staff({ "analytics.finance.view": "ALL" }), SCHOOL, "finance")), "allowed");
    });
    it("E4 the permission does not help when the plan lacks finance analytics", async () => {
        const { access } = svc(STARTER_PLAN);
        assert.equal(await outcome(access.authorize(staff({ "analytics.finance.view": "ALL" }), SCHOOL, "finance")), "FEATURE_NOT_AVAILABLE");
    });
    it("E3 advanced areas are refused on the lowest paid tier, basic areas allowed", async () => {
        const { access } = svc(STARTER_PLAN);
        const me = staff({ "analytics.view": "ALL" });
        assert.equal(await outcome(access.authorize(me, SCHOOL, "overview")), "allowed");
        assert.equal(await outcome(access.authorize(me, SCHOOL, "attendance")), "allowed");
        assert.equal(await outcome(access.authorize(me, SCHOOL, "attendance_advanced")), "FEATURE_NOT_AVAILABLE");
        assert.equal(await outcome(access.authorize(me, SCHOOL, "academics")), "FEATURE_NOT_AVAILABLE");
    });
    it("E11 export needs both the export permission and the plan's export entitlement", async () => {
        assert.equal(await outcome(svc(STARTER_PLAN).access.authorize(staff({ "analytics.export": "ALL" }), SCHOOL, "export")), "FEATURE_NOT_AVAILABLE");
        assert.equal(await outcome(svc(STANDARD_PLAN).access.authorize(staff({ "analytics.view": "ALL" }), SCHOOL, "export")), "PERMISSION_DENIED");
        assert.equal(await outcome(svc(STANDARD_PLAN).access.authorize(staff({ "analytics.export": "ALL" }), SCHOOL, "export")), "allowed");
    });
    it("A10 permission is checked before the plan is even looked up", async () => {
        const calls: string[] = [];
        const { access } = svc(STANDARD_PLAN, calls);
        await outcome(access.authorize(staff({}), SCHOOL, "overview"));
        assert.deepEqual(calls, []);                                         // no entitlement call happened
    });
    it("E2 Free is refused; a lapsed school (no subscription) is refused", async () => {
        const me = staff({ "analytics.view": "ALL" });
        assert.equal(await outcome(svc(FREE_PLAN).access.authorize(me, SCHOOL, "overview")), "FEATURE_NOT_AVAILABLE");
        assert.equal(await outcome(svc(null).access.authorize(me, SCHOOL, "overview")), "FEATURE_NOT_AVAILABLE");
    });
    it("A8 a guardian or student (OWN scope) has no analytics in the first release", async () => {
        assert.equal(await outcome(svc(STANDARD_PLAN).access.authorize(guardian({ "analytics.view": "OWN" }), SCHOOL, "overview")), "PERMISSION_DENIED");
    });
    it("returns the caller's scope (a branch person is limited to their branches)", async () => {
        const r = await svc(STANDARD_PLAN).access.authorize(staff({ "analytics.view": "BRANCH" }, ["b1", "b2"]), SCHOOL, "overview");
        assert.deepEqual(r.scope, { level: "BRANCH", branchIds: ["b1", "b2"] });
        assert.equal(r.entitlements.lookbackDays, 365);
    });
    it("a school admin (holds everything) is allowed only what the plan includes", async () => {
        const admin = staff({}, [], true);
        assert.equal(await outcome(svc(STARTER_PLAN).access.authorize(admin, SCHOOL, "finance")), "FEATURE_NOT_AVAILABLE");
        assert.equal(await outcome(svc(STANDARD_PLAN).access.authorize(admin, SCHOOL, "finance")), "allowed");
    });
});

describe("capabilities", () => {
    const tz = (zone: string) => new SchoolTimeZoneService({ timezoneHistoryRepository: {
        list: async () => [], currentZone: async () => ({ timezone: zone, createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined } });
    const caps = (plan: Record<string, { bool?: boolean; limit?: number | null }> | null, zone = "Africa/Lagos") =>
        new GetAnalyticsCapabilitiesUseCase({ analyticsEntitlementsService: new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(plan) }), schoolTimeZoneService: tz(zone) });

    it("says what each screen needs and why it is unavailable", async () => {
        const me = staff({ "analytics.view": "ALL" });
        const c = await caps(STARTER_PLAN).execute(me, SCHOOL, Date.parse("2026-11-21T22:30:00Z"));
        assert.deepEqual(c.areas.overview, { available: true, reason: null });                  // released in R5.1 Part 2
        assert.deepEqual(c.areas.academics, { available: false, reason: "plan_not_included" });
        assert.deepEqual(c.areas.finance, { available: false, reason: "permission_missing" });
        assert.deepEqual(c.areas.admissions, { available: false, reason: "no_source_data" });
        assert.deepEqual(c.limits, { lookbackDays: 90, maxDateRangeDays: 31, maxExportRows: 0, maxBuckets: 400 });
        assert.deepEqual(c.permissions, { view: "ALL", financeView: null, export: null });
    });
    it("Part 3 releases every school area (basic reports, attendance trend, academics, finance, exports); admissions still has no source data", async () => {
        assert.deepEqual([...RELEASED_AREAS].sort(), ["academics", "attendance", "attendance_advanced", "enrolments", "export", "finance", "overview", "staff", "students"]);
        const c = await caps(STANDARD_PLAN).execute(staff({ "analytics.view": "ALL", "analytics.finance.view": "ALL", "analytics.export": "ALL" }), SCHOOL);
        for (const area of ["overview", "students", "enrolments", "staff", "attendance", "attendance_advanced", "academics", "finance", "export"] as const)
            assert.deepEqual(c.areas[area], { available: true, reason: null }, area);
        assert.deepEqual(c.areas.admissions, { available: false, reason: "no_source_data" });
    });
    it("precedence: permission_missing, then plan_not_included, then not_released", async () => {
        const released = RELEASED_AREAS as Set<string>;
        released.delete("academics");                                   // stand in for an area that is built later
        try {
            const c = await caps(STARTER_PLAN).execute(staff({ "analytics.view": "ALL" }), SCHOOL);
            assert.deepEqual(c.areas.academics, { available: false, reason: "plan_not_included" });   // not_released never hides a plan gap
            assert.deepEqual(c.areas.finance,   { available: false, reason: "permission_missing" });
            const std = await caps(STANDARD_PLAN).execute(staff({ "analytics.view": "ALL" }), SCHOOL);
            assert.deepEqual(std.areas.academics, { available: false, reason: "not_released" });      // permitted and entitled, but not built
        } finally { released.add("academics"); }
    });
    it("an area reads as available only while it is in RELEASED_AREAS; finance still needs its own permission", async () => {
        const released = RELEASED_AREAS as Set<string>;
        const c = await caps(STANDARD_PLAN).execute(staff({ "analytics.view": "ALL" }), SCHOOL);
        assert.deepEqual(c.areas.academics, { available: true, reason: null });
        assert.deepEqual(c.areas.finance, { available: false, reason: "permission_missing" });
        released.delete("academics");
        try { assert.deepEqual((await caps(STANDARD_PLAN).execute(staff({ "analytics.view": "ALL" }), SCHOOL)).areas.academics, { available: false, reason: "not_released" }); }
        finally { released.add("academics"); }
    });
    it("T10 `today` is the school's day, not the viewer's: 22:30Z is already tomorrow in Lagos", async () => {
        const c = await caps(STANDARD_PLAN).execute(staff({ "analytics.view": "ALL" }), SCHOOL, Date.parse("2026-11-21T23:30:00Z"));
        assert.equal(c.today, "2026-11-22");
        assert.equal(c.timezone.current, "Africa/Lagos");
        const ny = await caps(STANDARD_PLAN, "America/New_York").execute(staff({ "analytics.view": "ALL" }), SCHOOL, Date.parse("2026-11-21T23:30:00Z"));
        assert.equal(ny.today, "2026-11-21");
    });
    it("a school without analytics still gets an answer that says so (not plan-gated)", async () => {
        const c = await caps(FREE_PLAN).execute(staff({ "analytics.view": "ALL" }), SCHOOL);
        assert.equal(c.entitlements.basic, false);
        assert.equal(c.areas.overview.reason, "plan_not_included");
    });
    it("a guardian has no available area", async () => {
        const c = await caps(PREMIUM_PLAN).execute(guardian({ "analytics.view": "OWN" }), SCHOOL);
        assert.equal(Object.values(c.areas).some(a => a.available), false);
    });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SchoolTimeZoneService } from "../../src/modules/analytics/services/school-timezone.service";
import { buildSegments } from "../../src/modules/analytics/domain/reporting-period";
import { ITimezoneHistoryRepository, RecordTimezoneChange, TimezoneHistoryRow } from "../../src/modules/analytics/repositories/timezone-history.repository";
import { ANALYTICS_PLAN_DEFAULTS, syncAnalyticsEntitlementDefaults } from "../../src/modules/analytics/analytics.entitlement-defaults";
import { validatePermissionRegistry, permissionByKey } from "../../src/foundation/permissions.registry";
import { FEATURE_REGISTRY, FEATURE_BY_KEY } from "../../src/foundation/features.registry";

const repo = (rows: TimezoneHistoryRow[], zone: string, recorded: RecordTimezoneChange[] = []): ITimezoneHistoryRepository => ({
    list: async () => rows, currentZone: async () => ({ timezone: zone, createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async c => { recorded.push(c); },
});
const row = (timezone: string, from: string, to: string | null): TimezoneHistoryRow => ({ timezone, effectiveFrom: new Date(from), effectiveTo: to ? new Date(to) : null });

describe("school time zone history", () => {
    it("a school with no history uses its current zone for all time", async () => {
        const s = new SchoolTimeZoneService({ timezoneHistoryRepository: repo([], "Africa/Lagos") });
        assert.deepEqual((await s.context("s")).rules, [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }]);
    });
    it("T8 history keeps the past: the first row applies from the beginning, later rows from their instant", async () => {
        const s = new SchoolTimeZoneService({ timezoneHistoryRepository: repo([row("Africa/Lagos", "2026-01-01T00:00:00Z", "2026-11-10T10:00:00Z"), row("America/New_York", "2026-11-10T10:00:00Z", null)], "America/New_York") });
        const ctx = await s.context("s");
        assert.equal(ctx.current, "America/New_York");
        assert.deepEqual(ctx.rules, [{ timeZone: "Africa/Lagos", effectiveFromMs: 0 }, { timeZone: "America/New_York", effectiveFromMs: Date.parse("2026-11-10T10:00:00Z") }]);
        const segs = buildSegments("2026-11-01", "2026-11-21", ctx.rules);
        assert.deepEqual(segs.map(x => x.timeZone), ["Africa/Lagos", "America/New_York"]);
    });
    it("if School.timezone changed outside the update path, the new zone starts now and the past is not rewritten", async () => {
        const now = Date.parse("2026-11-21T10:00:00Z");
        const s = new SchoolTimeZoneService({ timezoneHistoryRepository: repo([row("Africa/Lagos", "2026-01-01T00:00:00Z", null)], "Pacific/Auckland") }, { now: () => now });
        const ctx = await s.context("s");
        assert.equal(ctx.current, "Pacific/Auckland");
        assert.deepEqual(ctx.rules.map(r => r.timeZone), ["Africa/Lagos", "Pacific/Auckland"]);
        assert.equal(ctx.rules[1].effectiveFromMs, now);
    });
    it("today comes from the school's current zone", async () => {
        const s = new SchoolTimeZoneService({ timezoneHistoryRepository: repo([], "Africa/Lagos") });
        assert.equal(await s.today("s", Date.parse("2026-11-21T23:30:00Z")), "2026-11-22");
    });
    it("recordChange passes the change to the repository", async () => {
        const recorded: RecordTimezoneChange[] = [];
        const s = new SchoolTimeZoneService({ timezoneHistoryRepository: repo([], "Africa/Lagos", recorded) });
        const at = new Date("2026-11-21T10:00:00Z");
        await s.recordChange({ schoolId: "s", previousZone: "Africa/Lagos", newZone: "Europe/London", schoolCreatedAt: new Date("2026-01-01T00:00:00Z"), changedById: "u1", at });
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0].newZone, "Europe/London");
    });
});

/** A tiny in-memory Prisma double for the additive default sync. */
const fakePrisma = (planRows: Record<string, Array<{ featureKey: string; boolValue: boolean | null; limitValue: number | null }>>) => {
    const created: Array<{ planId: string; featureKey: string; boolValue: boolean | null; limitValue: number | null }> = [];
    const defs = FEATURE_REGISTRY.filter(f => f.key.startsWith("analytics.")).map(f => ({ key: f.key, kind: f.kind, isActive: true }));
    const prisma = {
        featureDefinition: { findMany: async () => defs },
        plan: { findFirst: async ({ where }: { where: { systemKey: string } }) => (where.systemKey in planRows ? { id: where.systemKey } : null) },
        planEntitlement: {
            findMany: async ({ where }: { where: { planId: string } }) => planRows[where.planId] ?? [],
            create: async ({ data }: { data: { planId: string; featureKey: string; boolValue: boolean | null; limitValue: number | null } }) => { created.push(data); },
        },
    };
    return { prisma: prisma as never, created };
};

describe("approved default entitlements (additive sync)", () => {
    it("writes the approved matrix for starter, standard and premium and nothing for free", async () => {
        const { prisma, created } = fakePrisma({ free: [], starter: [], standard: [], premium: [] });
        const report = await syncAnalyticsEntitlementDefaults(prisma);
        const of = (plan: string) => Object.fromEntries(created.filter(c => c.planId === plan).map(c => [c.featureKey, c.boolValue ?? c.limitValue]));
        assert.deepEqual(of("starter"), { "analytics.basic": true, "analytics.lookback_days": 90, "analytics.max_date_range_days": 31 });
        assert.deepEqual(of("standard"), { "analytics.basic": true, "analytics.advanced": true, "analytics.attendance": true, "analytics.academic": true, "analytics.finance": true, "analytics.exports": true, "analytics.lookback_days": 365, "analytics.max_date_range_days": 366, "analytics.max_export_rows": 10_000 });
        assert.equal(of("premium")["analytics.lookback_days"], 1095);
        assert.equal(of("premium")["analytics.max_date_range_days"], 731);
        assert.equal(of("premium")["analytics.max_export_rows"], 50_000);
        assert.deepEqual(of("free"), {});
        assert.equal(report.skippedFeatures.length, 0);
    });
    it("never overwrites a value an operator already set in the console", async () => {
        const { prisma, created } = fakePrisma({ starter: [{ featureKey: "analytics.lookback_days", boolValue: null, limitValue: 30 }] });
        const report = await syncAnalyticsEntitlementDefaults(prisma);
        assert.equal(created.some(c => c.featureKey === "analytics.lookback_days"), false);
        assert.equal(report.kept, 1);
        assert.ok(report.missingPlans.includes("standard"));
    });
    it("is idempotent: a second run adds nothing", async () => {
        const first = fakePrisma({ starter: [], standard: [], premium: [] });
        await syncAnalyticsEntitlementDefaults(first.prisma);
        const rows = (plan: string) => first.created.filter(c => c.planId === plan).map(c => ({ featureKey: c.featureKey, boolValue: c.boolValue, limitValue: c.limitValue }));
        const second = fakePrisma({ starter: rows("starter"), standard: rows("standard"), premium: rows("premium") });
        await syncAnalyticsEntitlementDefaults(second.prisma);
        assert.equal(second.created.length, 0);
    });
    it("lookback and maximum range are separate values for every plan", () => {
        for (const g of Object.values(ANALYTICS_PLAN_DEFAULTS)) assert.notEqual(g["analytics.lookback_days"], g["analytics.max_date_range_days"]);
    });
});

describe("registries", () => {
    it("the permission registry is still valid with the analytics keys", () => {
        assert.deepEqual(validatePermissionRegistry(), []);
    });
    it("analytics permissions: finance is school-wide only; platform.analytics.view is registered in code (R5.2.1 / S1: PLATFORM realm, ALL, STAFF, sensitive)", () => {
        assert.deepEqual(permissionByKey("analytics.finance.view")!.scopes, ["ALL"]);
        assert.equal(permissionByKey("analytics.finance.view")!.isSensitive, true);
        const platform = permissionByKey("platform.analytics.view")!;
        assert.ok(platform);
        assert.equal(platform.realm, "PLATFORM");
        assert.deepEqual([...platform.scopes], ["ALL"]);
        assert.deepEqual([...platform.personas], ["STAFF"]);
        assert.equal(platform.isSensitive, true);
        assert.ok(permissionByKey("analytics.view")!.scopes.includes("ASSIGNED"));
    });
    it("every analytics feature key is registered and its dependencies exist", () => {
        for (const key of ["analytics.basic", "analytics.advanced", "analytics.attendance", "analytics.academic", "analytics.finance", "analytics.exports", "analytics.lookback_days", "analytics.max_date_range_days", "analytics.max_export_rows"])
            assert.ok(FEATURE_BY_KEY.get(key), key);
        for (const f of FEATURE_REGISTRY) for (const r of f.requires ?? []) assert.ok(FEATURE_BY_KEY.get(r), `${f.key} requires unknown ${r}`);
        assert.equal(FEATURE_BY_KEY.get("analytics.lookback_days")!.kind, "LIMIT");
    });
});

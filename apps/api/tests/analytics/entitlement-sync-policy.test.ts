/* R-04: the failure policy of the analytics entitlement sync, and its idempotence, without a database. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyticsSyncProblems, syncAnalyticsEntitlementDefaults, ANALYTICS_PLAN_DEFAULTS } from "../../src/modules/analytics/analytics.entitlement-defaults";
import { ANALYTICS_FEATURES } from "../../src/modules/analytics/analytics.features";

describe("analytics entitlement sync: failure policy (R-04)", () => {
    it("a clean report has no failures and no warnings", () => {
        assert.deepEqual(analyticsSyncProblems({ added: ["standard:analytics.basic"], kept: 3, missingPlans: [], skippedFeatures: [] }), { failures: [], warnings: [] });
    });
    it("skippedFeatures is a FAILURE (registry and defaults disagree)", () => {
        const p = analyticsSyncProblems({ added: [], kept: 0, missingPlans: [], skippedFeatures: ["analytics.exports"] });
        assert.equal(p.failures.length, 1); assert.match(p.failures[0], /analytics\.exports/); assert.equal(p.warnings.length, 0);
    });
    it("missingPlans is a WARNING only (plans are platform-owned data)", () => {
        const p = analyticsSyncProblems({ added: [], kept: 0, missingPlans: ["premium"], skippedFeatures: [] });
        assert.equal(p.failures.length, 0); assert.match(p.warnings[0], /premium/);
    });
    it("every feature key the plan defaults grant is defined by the analytics feature registry (so skippedFeatures stays empty on a synced registry)", () => {
        const defined = new Set(ANALYTICS_FEATURES.map(f => f.key));
        for (const [plan, grants] of Object.entries(ANALYTICS_PLAN_DEFAULTS)) for (const key of Object.keys(grants)) assert.ok(defined.has(key), `${plan} grants unknown feature ${key}`);
    });
});

describe("analytics entitlement sync: additive and idempotent (in-memory fake of the database)", () => {
    const fake = () => {
        const rows: Array<{ planId: string; featureKey: string; boolValue: boolean | null; limitValue: number | null }> = [];
        const plans = [...Object.keys(ANALYTICS_PLAN_DEFAULTS), "free"].map(systemKey => ({ id: `plan-${systemKey}`, systemKey }));
        return { rows, prisma: {
            featureDefinition: { findMany: async () => ANALYTICS_FEATURES.map(f => ({ key: f.key, kind: f.kind, isActive: true })) },
            plan: { findFirst: async ({ where }: { where: { systemKey: string } }) => plans.find(p => p.systemKey === where.systemKey) ?? null },
            planEntitlement: {
                findMany: async ({ where }: { where: { planId: string } }) => rows.filter(r => r.planId === where.planId).map(r => ({ featureKey: r.featureKey })),
                create: async ({ data }: { data: (typeof rows)[number] }) => { rows.push(data); return data; },
            },
        } };
    };

    it("first run adds the defaults; a repeat run adds nothing and keeps them all", async () => {
        const f = fake();
        const first = await syncAnalyticsEntitlementDefaults(f.prisma as never);
        assert.ok(first.added.length > 0); assert.deepEqual(first.skippedFeatures, []); assert.deepEqual(first.missingPlans, []);
        const total = f.rows.length;
        const second = await syncAnalyticsEntitlementDefaults(f.prisma as never);
        assert.deepEqual(second.added, []); assert.equal(second.kept, total); assert.equal(f.rows.length, total, "no duplicate rows");
    });
    it("the Free plan receives nothing", async () => {
        const f = fake(); await syncAnalyticsEntitlementDefaults(f.prisma as never);
        assert.equal(f.rows.filter(r => r.planId === "plan-free").length, 0);
    });
    it("an edit made in the platform console is never overwritten", async () => {
        const f = fake();
        f.rows.push({ planId: "plan-standard", featureKey: "analytics.lookback_days", boolValue: null, limitValue: 30 });
        await syncAnalyticsEntitlementDefaults(f.prisma as never);
        assert.equal(f.rows.find(r => r.planId === "plan-standard" && r.featureKey === "analytics.lookback_days")!.limitValue, 30);
    });
});

/* R3.3 (Issue #187, REM-061): the plan feature `finance.reports.accountant`, proved on a DISPOSABLE test database. What this does and does not establish:
     - it verifies the registry entry, the seed code, the sync order and the entitlement resolution rules against a test database, and the HTTP behaviour that follows;
     - it does NOT verify any real (production) plan or school: no production data was read, and nothing here says a production plan holds or lacks the grant. The default plans are created once and
       never overwritten, so an existing real plan has to be checked by an operator (the read-only query is in docs/backend/modules/finance-reports.md).
   Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { reportsWorld, ReportsFx } from "../helpers/finance-reports-fixture";
import { FEATURE_REGISTRY } from "../../src/foundation/features.registry";
import { DEFAULT_PLANS, syncDefaultPlans } from "../../src/modules/plans/plans.seed";
import { syncFeatureDefinitions } from "../../src/foundation/sync-definitions";
import { PERMISSION_REGISTRY } from "../../src/foundation/permissions.registry";
import { EntitlementsService } from "../../src/foundation/entitlements.service";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the finance report entitlement tests must not be skipped there");

const KEY = "finance.reports.accountant";

describe("REM-061: registry and seed invariants (no database)", () => {
    const entry = FEATURE_REGISTRY.find(f => f.key === KEY)!;
    it("the feature is defined as an active, blocking BOOLEAN of the finance module that requires the fee module", () => {
        assert.ok(entry, "defined in the registry");
        assert.deepEqual([entry.kind, entry.module, entry.requires], ["BOOLEAN", "finance", ["modules.fees"]]);
        assert.notEqual((entry as any).isActive, false, "active unless stated"); assert.ok(!(entry as any).enforcement || (entry as any).enforcement === "BLOCK", "never WARN: an ungranted plan must be refused");
        assert.equal(FEATURE_REGISTRY.filter(f => f.key === KEY).length, 1, "defined once");
    });
    it("the default plans grant it to Standard and Premium only, and every feature a plan grants has its required features granted too", () => {
        const holders = DEFAULT_PLANS.filter(p => (p.grants as any)[KEY] === true).map(p => p.systemKey).sort(); assert.deepEqual(holders, ["premium", "standard"]);
        const requires = new Map(FEATURE_REGISTRY.map(f => [f.key, (f as any).requires as string[] | undefined ?? []]));
        for (const p of DEFAULT_PLANS) for (const [key, v] of Object.entries(p.grants)) if (v === true) for (const need of requires.get(key) ?? []) assert.equal((p.grants as any)[need], true, `${p.systemKey} grants ${key} so it must grant ${need}`);
    });
    it("every finance and module key a default plan grants is defined in the registry (a typo would silently skip the grant)", () => {
        const known = new Set(FEATURE_REGISTRY.map(f => f.key));
        for (const p of DEFAULT_PLANS) for (const key of Object.keys(p.grants).filter(k => k.startsWith("finance.") || k.startsWith("modules."))) assert.ok(known.has(key), `${p.systemKey}: ${key}`);
        // observation, outside this slice and not changed: the Free plan grants a key that has no registry definition, which the plan sync skips and reports
        assert.ok(!known.has("branches.max") && DEFAULT_PLANS.some(p => "branches.max" in p.grants), "branches.max is granted by a default plan but undefined in the registry");
    });
    it("the report permissions exist for STAFF at ALL scope in the school realm", () => {
        for (const key of ["finance.reports.view", "finance.reports.accountant", "finance.reports.export"]) {
            const p = PERMISSION_REGISTRY.find((x: any) => x.key === key) as any; assert.ok(p, key); assert.deepEqual([p.realm, [...p.personas], [...p.scopes]], ["SCHOOL", ["STAFF"], ["ALL"]], key);
        }
    });
});

describe("REM-061 on a disposable PostgreSQL database", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: ReportsFx;
    before(async () => { r = await reportsWorld(); });
    after(async () => { await restore(); await r.w.cleanup(); });
    const svc = () => r.w.resolve<any>("entitlementsService");
    const trial = () => r.get("/reports/trial-balance", r.P.admin);
    const flush = () => svc().invalidate();
    const withoutFeature = async () => { await r.setFeatures(r.w.schoolId, { [KEY]: false }); flush(); };
    const restore = async () => { await r.prisma.schoolEntitlementOverride.deleteMany({ where: { schoolId: r.w.schoolId, featureKey: KEY } }); await r.setFeatures(r.w.schoolId, { [KEY]: true }); flush(); };

    it("the real definition sync and default plan sync, run in one transaction that is rolled back: the definition is created or unchanged exactly as the registry says, nothing is skipped for it, and every plan the sync creates gets the grants of the seed", async () => {
        const Rollback = new Error("rollback"); let seen: any;
        await assert.rejects(() => r.prisma.$transaction(async (tx: any) => {
            const features = await syncFeatureDefinitions(tx); const plans = await syncDefaultPlans(tx);
            const def = await tx.featureDefinition.findUnique({ where: { key: KEY } });
            const created = await Promise.all(plans.created.map(async (k: string) => { const plan = await tx.plan.findFirst({ where: { systemKey: k } }); return [k, (await tx.planEntitlement.findMany({ where: { planId: plan.id, featureKey: { in: [KEY, "modules.fees"] } } })).map((e: any) => `${e.featureKey}=${e.boolValue}`).sort()] as const; }));
            seen = { features, plans, def, created }; throw Rollback;
        }), (e: unknown) => e === Rollback);
        assert.deepEqual([seen.def.kind, seen.def.module, seen.def.enforcement, seen.def.isActive], ["BOOLEAN", "finance", "BLOCK", true]);
        assert.ok([...seen.features.created, ...seen.features.updated, ...seen.features.unchanged].includes(KEY), "reported by the definition sync"); assert.equal(seen.features.conflicts.length, 0);
        assert.ok(!seen.plans.skippedFeatures.includes(KEY), "the plan sync saw the definition (it runs after it), so the grant was not skipped");
        console.log(`EVIDENCE real plan sync skippedFeatures=${JSON.stringify(seen.plans.skippedFeatures)} created=${JSON.stringify(seen.plans.created)} kept=${JSON.stringify(seen.plans.kept)}`);
        for (const [plan, rows] of seen.created) assert.deepEqual(rows, plan === "standard" || plan === "premium" ? [`${KEY}=true`, "modules.fees=true"] : (plan === "free" ? [] : ["modules.fees=true"]), `plan ${plan}`);
    });

    it("plan grant: allowed with the grant, refused (403 FEATURE_NOT_AVAILABLE) without it, and the change is effective as soon as the cache is dropped", async () => {
        assert.equal((await trial()).status, 200); await withoutFeature();
        const no = await trial(); assert.deepEqual([no.status, r.code(no)], [403, "FEATURE_NOT_AVAILABLE"]); await restore(); assert.equal((await trial()).status, 200);
    });

    it("school override: an unexpired grant opens a plan that lacks the feature, an unexpired denial closes a plan that has it, an expired override is ignored", async () => {
        const base = { schoolId: r.w.schoolId, featureKey: KEY, reason: "test", createdById: "test" };
        try {
            await withoutFeature(); assert.equal((await trial()).status, 403);
            await r.prisma.schoolEntitlementOverride.create({ data: { ...base, boolValue: true } }); flush(); assert.equal((await trial()).status, 200, "granted by override");
            await r.prisma.schoolEntitlementOverride.deleteMany({ where: { schoolId: r.w.schoolId, featureKey: KEY } }); await r.prisma.schoolEntitlementOverride.create({ data: { ...base, boolValue: true, expiresAt: new Date(Date.now() - 60_000) } }); flush(); assert.equal((await trial()).status, 403, "an expired override grants nothing");
            await r.prisma.schoolEntitlementOverride.deleteMany({ where: { schoolId: r.w.schoolId, featureKey: KEY } }); await r.setFeatures(r.w.schoolId, { [KEY]: true }); await r.prisma.schoolEntitlementOverride.create({ data: { ...base, boolValue: false } }); flush(); assert.equal((await trial()).status, 403, "denied by override although the plan grants it");
        } finally { await restore(); }
        assert.equal((await trial()).status, 200);
    });

    it("an undefined feature key is denied; a definition marked inactive is NOT enforced; WARN lets an ungranted plan through: so the definition must stay active and BLOCK", async () => {
        assert.equal((await svc().checkFeature(r.w.schoolId, "finance.reports.not_a_feature")).allowed, false);
        // the real service over the real rows, with only the definition altered in memory: the shared row is never written, because other test files read it in parallel
        const decide = async (patch: Record<string, unknown>) => new EntitlementsService({
            subscription: r.prisma.subscription, planEntitlement: r.prisma.planEntitlement, schoolEntitlementOverride: r.prisma.schoolEntitlementOverride,
            featureDefinition: { findMany: async () => (await r.prisma.featureDefinition.findMany()).map((d: any) => (d.key === KEY ? { ...d, ...patch } : d)) },
        } as any).checkFeature(r.w.schoolId, KEY);
        try {
            await withoutFeature();
            assert.equal((await decide({})).allowed, false, "ungranted and active: refused");
            assert.equal((await decide({ isActive: false })).allowed, true, "inactive definition: not enforced");
            assert.deepEqual(await decide({ enforcement: "WARN" }), { allowed: true, warn: true });
        } finally { await restore(); }
    });

    it("another school on a plan without the feature is refused while this school is allowed (the gate is per school)", async () => {
        const other = await r.w.addSchool();
        try {
            await r.setFeatures(other.schoolId, { "modules.fees": true, [KEY]: false }); flush();
            const x = await r.w.request("GET", "/finance/reports/trial-balance", { token: other.admin.token, host: `${other.subdomain}.localhost` }); assert.deepEqual([x.status, r.code(x)], [403, "FEATURE_NOT_AVAILABLE"]);
            assert.equal((await trial()).status, 200);
        } finally { await other.cleanup(); }
    });
});

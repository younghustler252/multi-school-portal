import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Access } from "../../src/foundation/access.service";
import { platformStaff, staff } from "./helpers";
import { GetPlatformAnalyticsCapabilitiesUseCase, PLATFORM_AREA_KEYS, PLATFORM_AVAILABILITY_REASONS } from "../../src/modules/analytics/usecases/get-platform-capabilities.usecase";
import { PlatformAnalyticsSettingsService, PLATFORM_FALLBACK_TIMEZONE } from "../../src/modules/analytics/services/platform-analytics-settings.service";

const KEY = "platform.analytics.view", SUBS = "platform.subscriptions.view";

/** A fake prisma client that records every call, so a test can prove the reader only ever does one read. */
const fakePrisma = (row: { defaultTimezone: string | null } | null) => {
    const calls: Array<{ op: string; args?: unknown }> = [];
    const target = { platformSettings: { findFirst: async (args: unknown) => { calls.push({ op: "findFirst", args }); return row; } } };
    const prismaClient = new Proxy(target, { get: (t, k) => (k in t ? (t as never)[k] : (() => { throw new Error(`unexpected prisma use: ${String(k)}`); })) });
    return { prismaClient: prismaClient as never, calls };
};
const useCase = (row: { defaultTimezone: string | null } | null) => {
    const f = fakePrisma(row);
    return { uc: new GetPlatformAnalyticsCapabilitiesUseCase({ platformAnalyticsSettingsService: new PlatformAnalyticsSettingsService({ prismaClient: f.prismaClient }) }), calls: f.calls };
};
const NOW = Date.parse("2026-12-19T12:00:00.000Z");

describe("PlatformAnalyticsSettingsService (D5: PlatformSettings.defaultTimezone, fallback Africa/Lagos)", () => {
    const zone = async (row: { defaultTimezone: string | null } | null) => new PlatformAnalyticsSettingsService({ prismaClient: fakePrisma(row).prismaClient }).reportingTimeZone();

    it("uses a valid stored IANA zone", async () => assert.deepEqual(await zone({ defaultTimezone: "Europe/London" }), { effective: "Europe/London", source: "platform_settings" }));
    it("falls back when the settings row is missing", async () => assert.deepEqual(await zone(null), { effective: "Africa/Lagos", source: "fallback" }));
    it("falls back when the value is null, an abbreviation or not a zone", async () => {
        for (const v of [null, "", "WAT", "EST", "Not/AZone", "  "]) assert.deepEqual(await zone({ defaultTimezone: v }), { effective: PLATFORM_FALLBACK_TIMEZONE, source: "fallback" }, String(v));
    });
    it("is read-only: exactly one findFirst that selects only defaultTimezone; nothing is created, updated or upserted", async () => {
        const f = fakePrisma({ defaultTimezone: "Africa/Lagos" });
        await new PlatformAnalyticsSettingsService({ prismaClient: f.prismaClient }).reportingTimeZone();
        assert.deepEqual(f.calls, [{ op: "findFirst", args: { select: { defaultTimezone: true } } }]);
    });
});

describe("GetPlatformAnalyticsCapabilitiesUseCase (availability metadata only)", () => {
    const RELEASED_S3 = ["overview", "schools", "users", "subscriptions", "revenue", "tenant"] as const;
    it("S3, S4 and S6.4 release exactly overview, schools, users, subscriptions, revenue and tenant (for a caller who holds both permissions); every other area is unavailable, with the documented keys and a reason from the closed vocabulary", async () => {
        const { uc } = useCase({ defaultTimezone: "Africa/Lagos" });
        const r = await uc.execute(platformStaff({ [KEY]: "ALL", [SUBS]: "ALL" }), NOW);
        assert.deepEqual(Object.keys(r.areas).sort(), [...PLATFORM_AREA_KEYS].sort());
        for (const [k, a] of Object.entries(r.areas)) {
            if ((RELEASED_S3 as readonly string[]).includes(k)) { assert.deepEqual(a, { available: true, reason: null }, k); continue; }
            assert.equal(a.available, false, `${k} must not be available before its slice`);
            assert.ok(a.reason && (PLATFORM_AVAILABILITY_REASONS as readonly string[]).includes(a.reason), `${k}: ${a.reason}`);
        }
        assert.deepEqual([...PLATFORM_AVAILABILITY_REASONS].sort(), ["deferred", "no_source_data", "not_released", "permission_missing"]);
        assert.equal((PLATFORM_AVAILABILITY_REASONS as readonly string[]).includes("not_requested"), false, "not_requested is not a capabilities reason (OD-4)");
    });

    it("the tenant area is released with S6.4; trials have no source data; the rest are deferred", async () => {
        const { areas } = await useCase(null).uc.execute(platformStaff({ [KEY]: "ALL", [SUBS]: "ALL" }), NOW);
        assert.deepEqual(areas.tenant, { available: true, reason: null });
        for (const k of ["subscriptions", "revenue"] as const) assert.deepEqual(areas[k], { available: true, reason: null }, k);
        assert.equal(areas.trials.reason, "no_source_data");
        for (const k of ["lifecycleTrends", "mrrArrChurn", "engagement", "distinctPeople"] as const) assert.equal(areas[k].reason, "deferred", k);
    });

    it("D2: without platform.subscriptions.view the subscriptions and revenue areas say permission_missing; the rest is unchanged", async () => {
        const { uc } = useCase(null);
        const withSubs = await uc.execute(platformStaff({ [KEY]: "ALL", [SUBS]: "ALL" }), NOW);
        const without  = await uc.execute(platformStaff({ [KEY]: "ALL" }), NOW);
        assert.equal(without.areas.subscriptions.reason, "permission_missing");
        assert.equal(without.areas.revenue.reason, "permission_missing");
        assert.deepEqual(without.permissions, { view: "ALL", subscriptionsView: null });
        assert.deepEqual(withSubs.permissions, { view: "ALL", subscriptionsView: "ALL" });
        for (const k of PLATFORM_AREA_KEYS.filter(k => k !== "subscriptions" && k !== "revenue")) assert.deepEqual(without.areas[k], withSubs.areas[k], k);
    });

    it("echoes the effective timezone and its source, and a deterministic generatedAt", async () => {
        const a = await useCase({ defaultTimezone: "Europe/London" }).uc.execute(platformStaff({ [KEY]: "ALL" }), NOW);
        assert.deepEqual(a.timezone, { effective: "Europe/London", source: "platform_settings" });
        assert.equal(a.generatedAt, "2026-12-19T12:00:00.000Z");
        const b = await useCase(null).uc.execute(platformStaff({ [KEY]: "ALL" }), NOW);
        assert.deepEqual(b.timezone, { effective: "Africa/Lagos", source: "fallback" });
    });

    it("METADATA ONLY: the response holds no number, no metric, no tenant or school or person data", async () => {
        const r = await useCase({ defaultTimezone: "Africa/Lagos" }).uc.execute(platformStaff({ [KEY]: "ALL", [SUBS]: "ALL" }), NOW);
        const bannedKey = /count|total|value|amount|kobo|mrr|arr|churn|revenue(Kobo|Amount)|school(Id|s?List)|tenant(Id|Data)|member|payer|email|name|rows?$/i;
        const bannedKeyExceptions = new Set<string>(PLATFORM_AREA_KEYS);   // the documented area names (e.g. "mrrArrChurn"); their values are still walked and must be {available, reason}
        const walk = (v: unknown, path: string) => {
            if (v === null || typeof v === "boolean") return;
            if (typeof v === "number") assert.fail(`number at ${path}`);
            if (typeof v === "string") return;
            assert.equal(typeof v, "object", path);
            for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
                if (!bannedKeyExceptions.has(k)) assert.equal(bannedKey.test(k), false, `suspicious key ${path}.${k}`);
                walk(child, `${path}.${k}`);
            }
        };
        walk(r, "data");
        assert.deepEqual(Object.keys(r).sort(), ["areas", "generatedAt", "permissions", "timezone"]);
        for (const a of Object.values(r.areas)) assert.deepEqual(Object.keys(a).sort(), ["available", "reason"]);
    });

    it("reads no school database: the only prisma use is the one platform settings read", async () => {
        const { uc, calls } = useCase({ defaultTimezone: "Africa/Lagos" });
        await uc.execute(platformStaff({ [KEY]: "ALL" }), NOW);
        assert.equal(calls.length, 1);
    });
});

describe("realm separation of platform.analytics.view (Access.can)", () => {
    it("a platform Access holds it only through an explicit permission or a grantsAll role", () => {
        assert.equal(platformStaff({ [KEY]: "ALL" }).can(KEY), true);
        assert.equal(platformStaff({ [SUBS]: "ALL" }).can(KEY), false);
        // PINS the D3 hazard (Issue #140 finding 1): a platform grantsAll role holds the key with no registry lookup and no grant.
        assert.equal(platformStaff({}, true).can(KEY), true, "a platform grantsAll role holds every platform key; this is why D3 gates DEPLOYMENT, not only sync");
    });
    it("no school session can hold it, whatever its role or grantsAll", () => {
        assert.equal(staff({ "analytics.view": "ALL" }).can(KEY), false);
        assert.equal(staff({ [KEY]: "ALL" }).can(KEY), false, "even if a school role somehow listed the key");
        assert.equal(staff({}, [], true).can(KEY), false, "a school admin (grantsAll) is still a school realm");
    });
    it("the helper builds real Access objects of the right realm", () => {
        assert.ok(platformStaff({}) instanceof Access);
        assert.equal(platformStaff({}).realm, "platform");
    });
});

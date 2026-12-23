/* R5.2.3 / S3: PlatformMetricsUseCases with a fake repository, fake audit and fake settings (no database).
   Proves: snapshots ignore the period, trends use the half-open platform-zone UTC ranges, D11 suppression in responses, the audit payload
   shape, invalid queries start no read, and that the S3 code has no tenant dependency.
   Run: tsx --import ./tests/setup/env.ts --test tests/analytics/platform-metrics.unit.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { platformStaff } from "./helpers";
import { PlatformMetricsUseCases } from "../../src/modules/analytics/usecases/platform-metrics.usecases";
import type { InstantRange, PlatformMetricsRepository, SchoolSnapshotCounts, UserSnapshotCounts } from "../../src/modules/analytics/repositories/platform-metrics.repository";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const ACCESS = platformStaff({ "platform.analytics.view": "ALL" });

const schoolCounts = (over: Partial<SchoolSnapshotCounts> = {}): SchoolSnapshotCounts => ({
    total: 70, byStatus: { pending: 3, active: 60, suspended: 7, deactivated: 0 }, notProvisioned: 2,
    byVerification: { unverified: 4, under_review: 6, verified: 55, rejected: 5 }, ...over,
});
const userCounts: UserSnapshotCounts = { total: 500, emailVerified: 450, emailUnverified: 50, active: 490, inactive: 10, platformMembers: 3, linkedToSchool: 480 };

const setup = (opts: { schools?: SchoolSnapshotCounts; zone?: { effective: string; source: "platform_settings" | "fallback" }; auditFails?: boolean; repoFails?: boolean } = {}) => {
    const calls: string[] = []; const seenRanges: { regs: InstantRange[][]; users: InstantRange[][] } = { regs: [], users: [] };
    const audit: Record<string, unknown>[] = [];
    const repo: PlatformMetricsRepository = {
        async schoolSnapshot() { calls.push("schoolSnapshot"); if (opts.repoFails) throw Object.assign(new Error("db down"), { code: "P1001" }); return opts.schools ?? schoolCounts(); },
        async schoolRegistrations(r) { calls.push("schoolRegistrations"); seenRanges.regs.push([...r]); return r.map((_, i) => ({ created: i + 10, stillPresent: i + 8 })); },
        async userSnapshot() { calls.push("userSnapshot"); return userCounts; },
        async newIdentities(r) { calls.push("newIdentities"); seenRanges.users.push([...r]); return r.map((_, i) => i + 1); },
        // S4 methods are not used by the S3 routes below: reaching one from an S3 route is a failure.
        async subscriptionDistribution() { calls.push("subscriptionDistribution"); throw new Error("S3 route reached an S4 read"); },
        async cashCollected() { throw new Error("S3 route reached an S4 read"); },
        async billed() { throw new Error("S3 route reached an S4 read"); },
        async exceptions() { throw new Error("S3 route reached an S4 read"); },
    };
    const uc = new PlatformMetricsUseCases({
        platformAnalyticsSettingsService: { reportingTimeZone: async () => opts.zone ?? { effective: "Africa/Lagos", source: "fallback" } },
        platformMetricsRepository: repo,
        auditService: { log: async p => { if (opts.auditFails) throw new Error("audit down"); audit.push(p); } },
    });
    return { uc, calls, audit, seenRanges };
};

describe("S3 use cases: envelope, timezone, snapshot-versus-flow", () => {
    it("every response echoes the resolved timezone (+source), the period and that snapshots ignore it; generatedAt is deterministic", async () => {
        for (const [zone, expected] of [[undefined, { timezone: "Africa/Lagos", timezoneSource: "fallback" }], [{ effective: "Europe/London", source: "platform_settings" as const }, { timezone: "Europe/London", timezoneSource: "platform_settings" }]] as const) {
            const { uc } = setup({ zone });
            for (const route of ["overview", "schools", "users"] as const) {
                const r = await uc[route](ACCESS, { from: "2026-12-01", to: "2026-12-10" }, {}, NOW);
                assert.equal(r.generatedAt, "2026-12-19T12:00:00.000Z");
                assert.deepEqual(r.period, { from: "2026-12-01", to: "2026-12-10", granularity: "month", weekStart: "monday", snapshotsIgnorePeriod: true, ...expected }, route);
            }
        }
    });

    it("the platform section has NO tenant coverage: no `tenant`, `coverage`, `complete`, `observed` or `partial` key anywhere", async () => {
        const { uc } = setup();
        for (const route of ["overview", "schools", "users"] as const) {
            const json = JSON.stringify(await uc[route](ACCESS, {}, {}, NOW));
            assert.doesNotMatch(json, /"(tenant|coverage|complete|observed|partial|candidateSchools|readSchools|unreadable\w*)"/, route);
        }
    });

    it("snapshots do not depend on the period: the same snapshot for a month, a day or a year; only trend points change", async () => {
        const a = await setup().uc.schools(ACCESS, { from: "2026-12-01", to: "2026-12-02" }, {}, NOW);
        const b = await setup().uc.schools(ACCESS, { from: "2026-01-01", to: "2026-12-02", granularity: "month" }, {}, NOW);
        assert.deepEqual(a.platform.snapshot, b.platform.snapshot);
        assert.deepEqual(a.platform.verification, b.platform.verification);
        assert.equal(a.platform.registrations.points.length, 1);
        assert.equal(b.platform.registrations.points.length, 12);
        const u1 = await setup().uc.users(ACCESS, { from: "2026-12-01", to: "2026-12-02" }, {}, NOW);
        const u2 = await setup().uc.users(ACCESS, { from: "2026-01-01", to: "2026-12-02" }, {}, NOW);
        assert.deepEqual(u1.platform.identities.snapshot, u2.platform.identities.snapshot);
        assert.equal(u1.platform.identities.snapshot.basis, "snapshot");
        assert.equal(u1.platform.identities.newIdentities.basis, "flow");
    });

    it("the trend asks the database for half-open UTC ranges of the PLATFORM zone: December in Lagos = [30 Nov 23:00Z, 31 Dec 23:00Z)", async () => {
        const { uc, seenRanges } = setup();
        const r = await uc.schools(ACCESS, { from: "2026-11-01", to: "2027-01-01", granularity: "month" }, {}, Date.parse("2027-01-05T10:00:00Z"));
        const iso = (x: InstantRange) => [new Date(x.startMs).toISOString(), new Date(x.endMs).toISOString()];
        assert.deepEqual(seenRanges.regs[0].map(iso), [["2026-10-31T23:00:00.000Z", "2026-11-30T23:00:00.000Z"], ["2026-11-30T23:00:00.000Z", "2026-12-31T23:00:00.000Z"]]);
        assert.deepEqual(r.platform.registrations.points.map(p => [p.key, p.from, p.to]), [["2026-11", "2026-11-01", "2026-12-01"], ["2026-12", "2026-12-01", "2027-01-01"]]);
        assert.deepEqual(r.platform.registrations.total, { created: 10 + 11, stillPresent: 8 + 9 }, "the period total is the sum of the buckets");
    });

    it("the overview is snapshot-only: no trend read at all, and no money; without platform.subscriptions.view the subscription headline is an explicit permission_missing and its data is never read", async () => {
        const { uc, calls } = setup();
        const r = await uc.overview(ACCESS, { granularity: "day" }, {}, NOW);
        assert.deepEqual(calls.sort(), ["schoolSnapshot", "userSnapshot"]);
        assert.deepEqual(r.platform.subscriptions, { available: false, reason: "permission_missing" });
        assert.doesNotMatch(JSON.stringify(r), /kobo|revenue|mrr|arr\b|churn|cash|billed/i);
        assert.equal(r.platform.schools.total, 70);
        assert.equal(r.platform.identities.total, 500);
    });

    it("P-4 never claims history: conversion and time-to-verify are explicitly unavailable, with the limitation codes", async () => {
        const r = await setup().uc.schools(ACCESS, {}, {}, NOW);
        assert.deepEqual(r.platform.verification.conversionRate, { available: false, reason: "deferred" });
        assert.deepEqual(r.platform.verification.timeToVerify, { available: false, reason: "deferred" });
        assert.ok(r.platform.verification.limitations.includes("no_transition_history"));
        assert.ok(r.platform.verification.limitations.includes("platform_created_schools_verified_at_creation"));
    });

    it("P-5 keeps identities, platform members and school links as separate figures (never added together)", async () => {
        const r = await setup().uc.users(ACCESS, {}, {}, NOW);
        const s = r.platform.identities.snapshot;
        assert.equal(s.total, 500); assert.equal(s.platformMembers, 3); assert.equal(s.linkedToSchool, 480);
        assert.equal(s.byEmailVerification.verified + s.byEmailVerification.unverified, s.total);
        assert.equal(s.byActive.active + s.byActive.inactive, s.total);
        assert.ok(r.platform.identities.limitations.includes("identities_are_global_not_memberships"));
    });
});

describe("S3 privacy: D11 small cohorts, aggregate-only responses", () => {
    it("status and verification cells of 1..4 schools are merged into `other` and withheld; nothing named, no 1..4 count shown", async () => {
        const { uc } = setup({ schools: schoolCounts({ total: 12, byStatus: { pending: 1, active: 8, suspended: 3, deactivated: 0 }, notProvisioned: 2, byVerification: { unverified: 1, under_review: 2, verified: 8, rejected: 1 } }) });
        const r = await uc.schools(ACCESS, {}, {}, NOW);
        assert.deepEqual(r.platform.snapshot.byStatus, [
            { key: "active", count: 8, suppressed: false }, { key: "deactivated", count: 0, suppressed: false }, { key: "other", count: null, suppressed: true }]);
        assert.deepEqual(r.platform.verification.byStatus, [{ key: "verified", count: 8, suppressed: false }, { key: "other", count: null, suppressed: true }]);
        assert.deepEqual(r.platform.snapshot.notProvisioned, { count: null, suppressed: true });
        assert.equal(r.platform.snapshot.total, 12, "totals are not breakdown cells and stay visible");
        const o = await uc.overview(ACCESS, {}, {}, NOW);
        assert.deepEqual(o.platform.schools.byStatus.map(c => c.key), ["active", "deactivated", "other"]);
    });

    it("an empty platform shows zeros (nothing to isolate) and no `other`", async () => {
        const { uc } = setup({ schools: schoolCounts({ total: 0, byStatus: { pending: 0, active: 0, suspended: 0, deactivated: 0 }, notProvisioned: 0, byVerification: { unverified: 0, under_review: 0, verified: 0, rejected: 0 } }) });
        const r = await uc.schools(ACCESS, {}, {}, NOW);
        assert.ok(r.platform.snapshot.byStatus.every(c => c.count === 0 && !c.suppressed));
        assert.equal(r.platform.snapshot.byStatus.length, 4);
    });

    it("no two-dimensional combination exists: no breakdown cell is keyed by two dimensions", async () => {
        const r = await setup().uc.schools(ACCESS, {}, {}, NOW);
        const keys = [...r.platform.snapshot.byStatus, ...r.platform.verification.byStatus].map(c => c.key);
        assert.ok(keys.every(k => /^[a-z_]+$/.test(k) && !k.includes("_x_") && !k.includes(":")));
    });

    it("responses carry no school or user identifier, name, email, schema name or per-school row (key deny-list over every response)", async () => {
        const { uc } = setup();
        const banned = /^(id|schoolId|userId|name|schoolName|email|firstName|lastName|phone|subdomain|schemaName|rows|members|items|list)$/i;
        const walk = (v: unknown, path: string) => {
            if (v === null || typeof v !== "object") return;
            if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[${i}]`)); return; }
            for (const [k, c] of Object.entries(v)) { assert.equal(banned.test(k), false, `${path}.${k}`); walk(c, `${path}.${k}`); }
        };
        for (const route of ["overview", "schools", "users"] as const) walk(await uc[route](ACCESS, { from: "2026-12-01", to: "2026-12-10", granularity: "day" }, {}, NOW), route);
        assert.doesNotMatch(JSON.stringify(await uc.users(ACCESS, {}, {}, NOW)), /@|school-|user-|u-pm/i);
    });
});

describe("S3 audit (D8): one request-level event, route/period/outcome only", () => {
    it("writes exactly one platform.analytics.read event per request, after the read, with route, period and outcome and no metric value", async () => {
        for (const route of ["overview", "schools", "users"] as const) {
            const { uc, audit } = setup();
            await uc[route](ACCESS, { from: "2026-12-01", to: "2026-12-10", granularity: "week" }, { ipAddress: "10.0.0.1", userAgent: "ua" }, NOW);
            assert.equal(audit.length, 1, route);
            const e = audit[0] as any;
            assert.equal(e.action, "platform.analytics.read"); assert.equal(e.entity, "PlatformAnalytics"); assert.equal(e.module, "analytics");
            assert.equal(e.userId, "user-p"); assert.equal(e.schoolId, null); assert.equal(e.entityId, null);
            assert.deepEqual(e.newValue, { route, period: { from: "2026-12-01", to: "2026-12-10", granularity: "week", weekStart: "monday", timezone: "Africa/Lagos" }, snapshotsIgnorePeriod: true, outcome: "success" });
            assert.doesNotMatch(JSON.stringify(e), /\b(500|450|480|70|60)\b/, "no metric value in the audit payload");
            assert.deepEqual(Object.keys(e).sort(), ["action", "entity", "entityId", "ipAddress", "module", "newValue", "schoolId", "userAgent", "userId"]);
        }
    });

    it("a failed read is audited once as outcome=error with the error code only, and the original error is still thrown", async () => {
        const { uc, audit } = setup({ repoFails: true });
        await assert.rejects(uc.overview(ACCESS, {}, {}, NOW), /db down/);
        assert.equal(audit.length, 1);
        assert.equal((audit[0] as any).newValue.outcome, "error");
        assert.equal((audit[0] as any).newValue.errorCode, "P1001");
        assert.doesNotMatch(JSON.stringify(audit[0]), /db down/, "the error message is not copied into the audit event");
    });

    it("best-effort: an audit failure never fails or changes the response", async () => {
        const ok = await setup().uc.users(ACCESS, {}, {}, NOW);
        const withBrokenAudit = await setup({ auditFails: true }).uc.users(ACCESS, {}, {}, NOW);
        assert.deepEqual(withBrokenAudit, ok);
    });

    it("an invalid query reads nothing and writes no audit event", async () => {
        for (const bad of [{ from: "2026-12-10", to: "2026-12-01" }, { from: "2026-12-01" }, { from: "2027-06-01", to: "2027-06-05" }, { from: "2020-01-01", to: "2026-12-01", granularity: "day" as const }]) {
            for (const route of ["overview", "schools", "users"] as const) {
                if (route === "overview" && "granularity" in bad) continue;      // the overview builds no trend, so granularity cannot overflow it
                const { uc, calls, audit } = setup();
                await assert.rejects(uc[route](ACCESS, bad, {}, NOW), undefined, `${route} ${JSON.stringify(bad)}`);
                assert.deepEqual(calls, []); assert.deepEqual(audit, []);
            }
        }
    });
});

describe("S3 has no tenant dependency (static)", () => {
    const root = join(__dirname, "../../src/modules/analytics");
    const files = [
        "usecases/platform-metrics.usecases.ts", "repositories/platform-metrics.repository.ts", "repositories/platform-metrics.repository.impl.ts",
        "domain/platform-period.ts", "domain/cohort-privacy.ts", "domain/kobo-sum.ts", "dtos/platform-analytics.dto.ts", "controllers/platform-analytics.controller.ts", "routes/analytics.platform.routes.ts",
    ];
    it("no S3 file imports the TenantAggregator, a tenant client, a tenant context, tenant pools or the tenant Prisma client", () => {
        for (const f of files) {
            const src = readFileSync(join(root, f), "utf8");
            const imports = [...src.matchAll(/(?:from|require\()\s*["']([^"']+)["']/g)].map(m => m[1]);
            for (const i of imports) assert.doesNotMatch(i, /tenant-aggregation|tenant\.context|generated\/tenant|tenant-pool|prisma\.client/i, `${f} imports ${i}`);
            assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""), /withTenantTransaction|getTenantClient|TenantContext|TenantAggregator|createTenantAggregator/, f);
        }
    });
    it("S3 files do not touch the S2 aggregator directory at all (no other S3 module imports it either)", () => {
        const dir = join(root, "tenant-aggregation");
        assert.ok(readdirSync(dir).length > 0);
        for (const f of ["analytics.container.ts"]) assert.doesNotMatch(readFileSync(join(root, f), "utf8"), /tenant-aggregation|createTenantAggregator/, "the container does not register the aggregator (S5 wires it)");
    });
});

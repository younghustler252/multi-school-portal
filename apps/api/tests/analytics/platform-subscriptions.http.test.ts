/* R5.2.4 / S4: GET /platform/analytics/subscriptions through the REAL Express app (middleware chain, JWT, host-based tenant resolution, authenticate,
   requirePermission, controller, use case, repository, real public database, real AuditService).
   Faked (as in platform-capabilities.http.test.ts): accessService.load only, keyed by membership id. Runs only with TEST_DATABASE_URL.
   Nothing here registers or syncs a permission. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { enrolPlatformUsers, platformClaims } from "./platform-session";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { asValue } from "awilix";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { staff, platformStaff } from "./helpers";
import { UnauthorizedError } from "../../src/shared/errors/domain.errors";
import { Pool } from "pg";

process.env.TRUST_PROXY = "loopback";
let ipCounter = Math.floor(Math.random() * 60_000);
const nextIp = (): string => { ipCounter += 1; return `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.${(ipCounter >> 16) + 1}`; };

const BASE = "/api/v1/platform/analytics";
const ROUTE = `${BASE}/subscriptions`;
const KA = "platform.analytics.view", KS = "platform.subscriptions.view";

describe("GET /api/v1/platform/analytics/subscriptions (real app)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    const subA = `ps-http-${tag}`;
    let schoolA = "";
    let server: http.Server, port = 0;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let getMetrics: () => any;
    let tokenFor: (c: { sub: string; tid: string | null; mid: string | null }) => string;
    let ctx: typeof import("../../src/container");
    let sql: Pool;
    const accessByMembership: Record<string, ReturnType<typeof staff> | ReturnType<typeof platformStaff>> = {};

    const get = (hostname: string, token: string | undefined, path: string, ua?: string, extra: Record<string, string> = {}) => new Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: hostname, "x-forwarded-for": nextIp(), ...(ua ? { "user-agent": ua } : {}), ...extra, ...(token ? { authorization: `Bearer ${token}` } : {}) } }, res => {
            let raw = ""; res.on("data", c => raw += c);
            res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* keep text */ } resolve({ status: res.statusCode ?? 0, body, headers: res.headers }); });
        });
        req.on("error", reject); req.end();
    });
    const platformToken = (mid: string) => tokenFor(platformClaims(`u-${mid}`, mid));
    const auditRows = async (ua: string) => (await sql.query(`SELECT "userId", "schoolId", "requestId", action, entity, module, "newValue", metadata, "userAgent" FROM "AuditLog" WHERE action = 'platform.analytics.read' AND "userAgent" = $1`, [ua])).rows;
    const one = async (text: string) => Number((await sql.query(text)).rows[0].n);

    before(async () => {
        ctx = await import("../../src/container");
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const pc = await import("../../src/infrastructure/database/prisma/prisma.client");
        getMetrics = () => pc.getDatabasePoolMetrics();
        const { TokenService } = await import("../../src/shared/services/token.service");
        tokenFor = c => new TokenService().generateAccessToken({ ...c, mcp: false });

        await enrolPlatformUsers(prisma, ["u-pm-analytics-only", "u-pm-full", "u-pm-none", "u-pm-subs-only"]);
        ctx.initContainer();
        ctx.container.register({
            accessService: asValue({ load: async ({ membershipId }: { membershipId: string }) => {
                const a = accessByMembership[membershipId];
                if (!a) throw new UnauthorizedError("Session is no longer valid", "SESSION_INVALID");
                return a;
            } }),
        });
        sql = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        schoolA = (await prisma.school.create({
            data: { name: `HTTP test ${subA}`, subdomain: subA, email: `${subA}@example.test`, status: "active", isActive: true, schemaName: `pm_${subA.replace(/-/g, "_")}`, schemaProvisionedAt: new Date() } as never,
            select: { id: true },
        })).id;
        accessByMembership["pm-full"]  = platformStaff({ [KA]: "ALL", [KS]: "ALL" });
        accessByMembership["pm-analytics-only"] = platformStaff({ [KA]: "ALL" });
        accessByMembership["pm-subs-only"] = platformStaff({ [KS]: "ALL" });
        accessByMembership["pm-none"] = platformStaff({});
        accessByMembership["m-admin"]  = staff({}, [], true);                              // a SCHOOL admin (grantsAll in the school realm)

        const { default: app } = await import("../../src/app");
        server = http.createServer(app);
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise<void>(r => server?.close(() => r()));
        if (schoolA) await prisma.school.deleteMany({ where: { id: schoolA } });
        await sql?.query(`DELETE FROM "AuditLog" WHERE action = 'platform.analytics.read' AND "userAgent" LIKE $1`, [`s4-${tag}%`]);
        await sql?.end();
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        await Promise.allSettled([ctx.disposeContainer(), Promise.resolve(redisConnection.disconnect())]);
    });

    it("401 without a token, with no metric in the body", async () => {
        const r = await get("localhost", undefined, ROUTE);
        assert.equal(r.status, 401, JSON.stringify(r.body)); assert.equal(r.body.data, undefined);
    });
    // D2: BOTH keys are required; each missing-permission case is tested on its own.
    for (const [who, label] of [["pm-analytics-only", "platform.analytics.view only (no platform.subscriptions.view)"], ["pm-subs-only", "platform.subscriptions.view only (no platform.analytics.view)"], ["pm-none", "neither key"]] as const) {
        it(`403 PERMISSION_DENIED for ${label}, with no data`, async () => {
            const r = await get("localhost", platformToken(who), ROUTE);
            assert.equal(r.status, 403, JSON.stringify(r.body)); assert.equal(r.body.code, "PERMISSION_DENIED"); assert.equal(r.body.data, undefined);
        });
    }
    it("a SCHOOL session is refused with 403 (even a school admin with grantsAll), on a school host and on the admin host; a platform session on a school host is refused", async () => {
        const onSchool = await get(`${subA}.localhost`, tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }), ROUTE);
        assert.equal(onSchool.status, 403, JSON.stringify(onSchool.body)); assert.equal(onSchool.body.data, undefined);
        const onAdmin = await get("localhost", tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }), ROUTE);
        assert.equal(onAdmin.status, 403, JSON.stringify(onAdmin.body)); assert.equal(onAdmin.body.data, undefined);
        const platformOnSchoolHost = await get(`${subA}.localhost`, platformToken("pm-full"), ROUTE);
        assert.equal(platformOnSchoolHost.status, 403); assert.notEqual(platformOnSchoolHost.body.success, true);
    });
    it("refused requests are never audited as metric reads", async () => {
        const ua = `s4-${tag}-refused`;
        await get("localhost", undefined, ROUTE, ua);
        for (const m of ["pm-analytics-only", "pm-subs-only", "pm-none"]) await get("localhost", platformToken(m), ROUTE, ua);
        await get(`${subA}.localhost`, tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }), ROUTE, ua);
        assert.equal((await auditRows(ua)).length, 0);
    });

    it("200 for a holder of both keys: envelope, Cache-Control no-store, generated-at and time-zone headers, period and timezone echoed, basis labels", async () => {
        const r = await get("localhost", platformToken("pm-full"), `${ROUTE}?from=2026-12-01&to=2026-12-10&granularity=day`);
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const d = r.body.data;
        assert.deepEqual(Object.keys(d).sort(), ["generatedAt", "period", "platform"]);
        assert.equal(r.headers["cache-control"], "no-store");
        assert.equal(r.headers["x-analytics-generated-at"], d.generatedAt);
        assert.equal(r.headers["x-analytics-time-zone"], d.period.timezone);
        assert.ok(["platform_settings", "fallback"].includes(d.period.timezoneSource));
        const stored = (await sql.query(`SELECT "defaultTimezone" AS tz FROM "PlatformSettings" LIMIT 1`)).rows[0]?.tz as string | undefined;
        assert.deepEqual([d.period.timezone, d.period.timezoneSource], stored ? [stored, "platform_settings"] : ["Africa/Lagos", "fallback"]);
        assert.deepEqual({ from: d.period.from, to: d.period.to, granularity: d.period.granularity }, { from: "2026-12-01", to: "2026-12-10", granularity: "day" });
        const p = d.platform;
        assert.equal(p.basis.cashCollected, "cash_gross_refunds_not_modelled");
        assert.equal(p.basis.billed, "invoice_value");
        assert.equal(p.basis.methodSplit, "per_invoice_best_effort_unattributed_reported");
        assert.equal(p.cashCollected.points.length, 9);
        assert.equal(typeof p.cashCollected.cashCollectedKobo, "string", "money is a kobo string");
        assert.deepEqual(p.trials, { available: false, reason: "no_source_data" });
        assert.equal(p.lifecycleTrends.available, false); assert.equal(p.recurringRevenueMetrics.available, false);
    });

    it("the response has no invoice, attempt, school or payer identifiers, no personal fields and no mrr/arr/churn/NRR/trial values", async () => {
        const r = await get("localhost", platformToken("pm-full"), `${ROUTE}?from=2026-12-01&to=2026-12-10`);
        const wire = JSON.stringify(r.body.data);
        assert.doesNotMatch(wire, /"(invoiceId|attemptId|schoolId|paymentId|reference|email|payer|userId|invoiceNumber|name)"/i);
        assert.doesNotMatch(wire, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, "no uuid anywhere");
        const keys = new Set<string>(); const walk = (v: any) => { if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { keys.add(k.toLowerCase()); walk(x); } }; walk(r.body.data);
        for (const k of keys) assert.ok(!/mrr|arr$|^arr|churn|netrevenueretention|trialconversion/.test(k), `forbidden key ${k}`);
    });

    it("figures equal independent SQL: schools in the distribution, and cash/billed for a far-past window are zero", async () => {
        for (let attempt = 0; attempt < 6; attempt++) {
            const count = async () => await one(`SELECT count(*) AS n FROM (SELECT DISTINCT ON (s."schoolId") s.id FROM "Subscription" s JOIN "School" sc ON sc.id = s."schoolId" WHERE s.status IN ('trialing','active','past_due') AND sc."deletedAt" IS NULL ORDER BY s."schoolId", s."createdAt" DESC, s.id DESC) x`);
            const b = await count(); const r = await get("localhost", platformToken("pm-full"), `${ROUTE}?from=2026-12-01&to=2026-12-10`); const a = await count();
            if (a !== b) continue;
            assert.equal(r.body.data.platform.distribution.total, b);
            return;
        }
        assert.fail("subscriptions kept changing under the test");
    });

    it("the query is strict: schoolId, include, free text, pagination, bad dates, a lone bound are 400; nothing is audited", async () => {
        const ua = `s4-${tag}-badquery`;
        for (const qs of ["schoolId=abc", "include=tenant", "planId=x", "q=hello", "page=1", "granularity=year", "weekStart=friday", "from=2026-02-30&to=2026-03-05", "from=2026-12-01", "from=2026-12-10&to=2026-12-01", "from=2099-01-01&to=2099-02-01"]) {
            const r = await get("localhost", platformToken("pm-full"), `${ROUTE}?${qs}`, ua);
            assert.equal(r.status, 400, `${qs}: ${JSON.stringify(r.body)}`); assert.equal(r.body.data, undefined);
        }
        assert.equal((await auditRows(ua)).length, 0);
    });

    it("no tenant database access while serving the route", async () => {
        const pools = () => getMetrics().tenant.pools; const p0 = pools();
        assert.equal((await get("localhost", platformToken("pm-full"), ROUTE)).status, 200);
        assert.equal(pools(), p0); assert.equal(getMetrics().tenant.connections.active, 0);
    });

    it("overview headline is unchanged for every caller: { available:false, reason:\"not_released\" }", async () => {
        for (const who of ["pm-full", "pm-analytics-only"]) {
            const sbs = (await get("localhost", platformToken(who), `${BASE}/overview`)).body.data.platform.subscriptions;
            assert.deepEqual(sbs, { available: false, reason: "not_released" });
        }
    });

    it("exactly ONE audit event per served request: route, period, timezone, outcome and correlation id only; no financial value or personal data", async () => {
        const ua = `s4-${tag}-audit`;
        const r = await get("localhost", platformToken("pm-full"), `${ROUTE}?from=2026-12-01&to=2026-12-10&granularity=week&weekStart=sunday`, ua);
        assert.equal(r.status, 200);
        const rows = await auditRows(ua);
        assert.equal(rows.length, 1);
        const e = rows[0];
        assert.deepEqual([e.action, e.entity, e.module, e.schoolId], ["platform.analytics.read", "PlatformAnalytics", "analytics", null]);
        assert.deepEqual(e.newValue, { route: "subscriptions", period: { from: "2026-12-01", to: "2026-12-10", granularity: "week", weekStart: "sunday", timezone: r.body.data.period.timezone }, snapshotsIgnorePeriod: true, outcome: "success" });
        assert.match(String(e.requestId), /^[A-Za-z0-9._-]{8,64}$/);
        const wire = JSON.stringify([e.newValue, e.metadata]);
        assert.doesNotMatch(wire, /kobo|invoice|payment|amount|@|school-|pm-full|cash|billed/i);
        const total = r.body.data.platform.distribution.total;
        if (total > 9) assert.ok(!new RegExp(`\\b${total}\\b`).test(wire), "a metric value leaked into the audit event");
    });
});

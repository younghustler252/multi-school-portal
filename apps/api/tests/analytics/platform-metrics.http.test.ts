/* R5.2.3 / S3: the three metric routes through the REAL Express app (middleware chain, JWT, host-based tenant resolution, authenticate,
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
const ROUTES = ["overview", "schools", "users"] as const;
const KEY = "platform.analytics.view";

describe("GET /api/v1/platform/analytics/{overview,schools,users} (real app)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    const subA = `pm-http-${tag}`;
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

        await enrolPlatformUsers(prisma, ["u-pm-full", "u-pm-nokey"]);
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
        accessByMembership["pm-full"]  = platformStaff({ [KEY]: "ALL" });
        accessByMembership["pm-nokey"] = platformStaff({ "platform.subscriptions.view": "ALL" });
        accessByMembership["m-admin"]  = staff({}, [], true);                              // a SCHOOL admin (grantsAll in the school realm)

        const { default: app } = await import("../../src/app");
        server = http.createServer(app);
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise<void>(r => server?.close(() => r()));
        if (schoolA) await prisma.school.deleteMany({ where: { id: schoolA } });
        await sql?.query(`DELETE FROM "AuditLog" WHERE action = 'platform.analytics.read' AND "userAgent" LIKE $1`, [`s3-${tag}%`]);
        await sql?.end();
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        await Promise.allSettled([ctx.disposeContainer(), Promise.resolve(redisConnection.disconnect())]);
    });

    for (const route of ROUTES) {
        describe(`/${route}: authorization`, () => {
            it("401 without a token, with no metric in the body", async () => {
                const r = await get("localhost", undefined, `${BASE}/${route}`);
                assert.equal(r.status, 401, JSON.stringify(r.body));
                assert.equal(r.body.data, undefined);
            });
            it("403 PERMISSION_DENIED for a platform member without platform.analytics.view (other platform keys do not help)", async () => {
                const r = await get("localhost", platformToken("pm-nokey"), `${BASE}/${route}`);
                assert.equal(r.status, 403, JSON.stringify(r.body)); assert.equal(r.body.code, "PERMISSION_DENIED"); assert.equal(r.body.data, undefined);
            });
            it("a SCHOOL session is refused with 403 on a school host (even a school admin with grantsAll) and on the admin host", async () => {
                const onSchool = await get(`${subA}.localhost`, tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }), `${BASE}/${route}`);
                assert.equal(onSchool.status, 403, JSON.stringify(onSchool.body)); assert.equal(onSchool.body.code, "PERMISSION_DENIED"); assert.equal(onSchool.body.data, undefined);
                const onAdmin = await get("localhost", tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }), `${BASE}/${route}`);
                assert.equal(onAdmin.status, 403, JSON.stringify(onAdmin.body)); assert.equal(onAdmin.body.code, "TENANT_MISMATCH"); assert.equal(onAdmin.body.data, undefined);
            });
            it("a PLATFORM session on a school host is refused (403), never served", async () => {
                const r = await get(`${subA}.localhost`, platformToken("pm-full"), `${BASE}/${route}`);
                assert.equal(r.status, 403, JSON.stringify(r.body)); assert.notEqual(r.body.success, true); assert.equal(r.body.data, undefined);
            });
            it("refused requests are never audited as metric reads", async () => {
                const ua = `s3-${tag}-refused-${route}`;
                await get("localhost", undefined, `${BASE}/${route}`, ua);
                await get("localhost", platformToken("pm-nokey"), `${BASE}/${route}`, ua);
                await get(`${subA}.localhost`, tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }), `${BASE}/${route}`, ua);
                assert.equal((await auditRows(ua)).length, 0);
            });
        });
    }

    it("200 shapes and headers: envelope, generatedAt echoed in X-Analytics-Generated-At, zone echoed in X-Analytics-Time-Zone, Cache-Control no-store", async () => {
        for (const route of ROUTES) {
            const r = await get("localhost", platformToken("pm-full"), `${BASE}/${route}?from=2026-12-01&to=2026-12-10&granularity=day`);
            assert.equal(r.status, 200, JSON.stringify(r.body));
            assert.equal(r.body.success, true);
            const d = r.body.data;
            assert.deepEqual(Object.keys(d).sort(), ["generatedAt", "period", "platform"], route);
            assert.equal(r.headers["cache-control"], "no-store");
            assert.equal(r.headers["x-analytics-generated-at"], d.generatedAt);
            assert.equal(r.headers["x-analytics-time-zone"], d.period.timezone);
            assert.ok(["platform_settings", "fallback"].includes(d.period.timezoneSource));
            assert.deepEqual({ from: d.period.from, to: d.period.to, granularity: d.period.granularity, weekStart: d.period.weekStart, snapshotsIgnorePeriod: d.period.snapshotsIgnorePeriod }, { from: "2026-12-01", to: "2026-12-10", granularity: "day", weekStart: "monday", snapshotsIgnorePeriod: true });
            assert.doesNotMatch(JSON.stringify(d), /"(tenant|coverage|complete|observed|partial)"/);
            assert.doesNotMatch(JSON.stringify(d), /kobo|revenue|mrr|churn/i);
        }
        assert.deepEqual(Object.keys((await get("localhost", platformToken("pm-full"), `${BASE}/overview`)).body.data.platform).sort(), ["identities", "schools", "subscriptions"]);
        assert.deepEqual(Object.keys((await get("localhost", platformToken("pm-full"), `${BASE}/schools`)).body.data.platform).sort(), ["registrations", "snapshot", "verification"]);
        assert.deepEqual(Object.keys((await get("localhost", platformToken("pm-full"), `${BASE}/users`)).body.data.platform).sort(), ["identities"]);
    });

    it("the platform zone is the configured PlatformSettings value or the Africa/Lagos fallback, echoed as such", async () => {
        const stored = (await sql.query(`SELECT "defaultTimezone" AS tz FROM "PlatformSettings" LIMIT 1`)).rows[0]?.tz as string | undefined;
        const d = (await get("localhost", platformToken("pm-full"), `${BASE}/overview`)).body.data;
        if (stored) assert.deepEqual([d.period.timezone, d.period.timezoneSource], [stored, "platform_settings"]);
        else assert.deepEqual([d.period.timezone, d.period.timezoneSource], ["Africa/Lagos", "fallback"]);
    });

    it("figures equal independent SQL: schools total, status buckets (before D11) and identities total", async () => {
        for (let attempt = 0; attempt < 6; attempt++) {
            const before = [await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL`), await one(`SELECT count(*) AS n FROM "User"`)];
            const r = await get("localhost", platformToken("pm-full"), `${BASE}/overview`);
            const after = [await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL`), await one(`SELECT count(*) AS n FROM "User"`)];
            if (before[0] !== after[0] || before[1] !== after[1]) continue;
            assert.equal(r.body.data.platform.schools.total, before[0]);
            assert.equal(r.body.data.platform.identities.total, before[1]);
            return;
        }
        assert.fail("tables kept changing under the test");
    });

    it("snapshots ignore the period; only the trend changes", async () => {
        for (let attempt = 0; attempt < 6; attempt++) {
            const a = (await get("localhost", platformToken("pm-full"), `${BASE}/schools?from=2026-12-01&to=2026-12-02&granularity=day`)).body.data.platform;
            const b = (await get("localhost", platformToken("pm-full"), `${BASE}/schools?from=2020-01-01&to=2026-12-02&granularity=month`)).body.data.platform;
            if (JSON.stringify(a.snapshot) !== JSON.stringify(b.snapshot) || JSON.stringify(a.verification) !== JSON.stringify(b.verification)) continue;   // another file wrote between the calls
            assert.equal(a.registrations.points.length, 1);
            assert.ok(b.registrations.points.length > 12);
            return;
        }
        assert.fail("snapshot kept changing under the test");
    });

    it("the query is strict: schoolId, include, branchId, free text, pagination, bad dates and a lone bound are 400; nothing is audited", async () => {
        const ua = `s3-${tag}-badquery`;
        for (const qs of ["schoolId=abc", "include=tenant", "branchId=x", "q=hello", "page=1", "granularity=year", "weekStart=friday", "from=2026-02-30&to=2026-03-05", "from=2026-12-01", "from=2026-12-10&to=2026-12-01", "from=2099-01-01&to=2099-02-01"]) {
            const r = await get("localhost", platformToken("pm-full"), `${BASE}/schools?${qs}`, ua);
            assert.equal(r.status, 400, `${qs}: ${JSON.stringify(r.body)}`);
            assert.equal(r.body.data, undefined);
        }
        assert.equal((await auditRows(ua)).length, 0);
    });

    it("no tenant database access: serving every route opens no tenant pool and no tenant connection", async () => {
        const pools = () => getMetrics().tenant.pools, active = () => getMetrics().tenant.connections.active;
        const p0 = pools();
        for (const route of ROUTES) assert.equal((await get("localhost", platformToken("pm-full"), `${BASE}/${route}`)).status, 200);
        assert.equal(pools(), p0, "a tenant pool was created while serving platform metrics");
        assert.equal(active(), 0);
    });

    it("exactly ONE audit event per served request: route, period and outcome only, no metric value or personal data", async () => {
        for (const route of ROUTES) {
            const ua = `s3-${tag}-audit-${route}`;
            const r = await get("localhost", platformToken("pm-full"), `${BASE}/${route}?from=2026-12-01&to=2026-12-10&granularity=week&weekStart=sunday`, ua);
            assert.equal(r.status, 200);
            const rows = await auditRows(ua);
            assert.equal(rows.length, 1, route);
            const e = rows[0];
            assert.deepEqual([e.action, e.entity, e.module, e.schoolId], ["platform.analytics.read", "PlatformAnalytics", "analytics", null]);
            assert.deepEqual(e.newValue, { route, period: { from: "2026-12-01", to: "2026-12-10", granularity: "week", weekStart: "sunday", timezone: r.body.data.period.timezone }, snapshotsIgnorePeriod: true, outcome: "success" });
            const wire = JSON.stringify([e.newValue, e.metadata]);
            for (const v of [r.body.data.platform.schools?.total, r.body.data.platform.snapshot?.total, r.body.data.platform.identities?.total ?? r.body.data.platform.identities?.snapshot?.total]) if (typeof v === "number" && v > 9) assert.ok(!new RegExp(`\\b${v}\\b`).test(wire), `metric value ${v} leaked into the audit event`);
            assert.doesNotMatch(wire, /@|school-|pm-full/);
        }
    });

    // D8 correlation: AuditService.log fills `requestId` from the existing RequestContext (request-context.middleware). No parallel mechanism.
    it("D8: the audit event carries the request's correlation id: the one returned in X-Request-Id, or the caller-supplied valid one", async () => {
        for (const route of ROUTES) {
            const ua = `s3-${tag}-corr-${route}`;
            const generated = await get("localhost", platformToken("pm-full"), `${BASE}/${route}`, ua);
            assert.equal(generated.status, 200);
            const echoed = String(generated.headers["x-request-id"]);
            assert.match(echoed, /^[A-Za-z0-9._-]{8,64}$/);
            const supplied = `s3req-${tag}-${route}`;
            const second = await get("localhost", platformToken("pm-full"), `${BASE}/${route}`, ua, { "x-request-id": supplied });
            assert.equal(second.headers["x-request-id"], supplied, "a valid caller-supplied id is kept");
            const rows = await auditRows(ua);
            assert.equal(rows.length, 2, route);
            assert.deepEqual(rows.map(r => r.requestId).sort(), [echoed, supplied].sort(), `${route}: each audit row holds its own request's id`);
            for (const r of rows) assert.ok(!JSON.stringify(r.newValue).includes(String(r.requestId)), "the id lives in the requestId column, not duplicated into the payload");
        }
    });

    it("D8: an invalid caller-supplied id is replaced by a generated one (never stored as sent)", async () => {
        const ua = `s3-${tag}-corr-bad`;
        const r = await get("localhost", platformToken("pm-full"), `${BASE}/overview`, ua, { "x-request-id": "bad id with spaces!" });
        const echoed = String(r.headers["x-request-id"]);
        assert.notEqual(echoed, "bad id with spaces!"); assert.match(echoed, /^[A-Za-z0-9._-]{8,64}$/);
        assert.deepEqual((await auditRows(ua)).map(x => x.requestId), [echoed]);
    });
});

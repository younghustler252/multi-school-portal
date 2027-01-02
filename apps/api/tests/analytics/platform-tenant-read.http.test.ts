/* R5.2 S6.4: GET /api/v1/platform/analytics/tenant through the REAL Express app (middleware, JWT, host resolution, authenticate, requirePermission,
   controller, use case, real public database, real AuditService). Faked as in platform-metrics.http.test.ts: accessService.load only.
   The shared test database may hold other tests' schools, so assertions are about contract, authorization, privacy and audit, not absolute counts.
   Runs only with TEST_DATABASE_URL. Synthetic, disposable data only. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { enrolPlatformUsers, platformClaims } from "./platform-session";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { asValue } from "awilix";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { staff, platformStaff } from "./helpers";
import { UnauthorizedError } from "../../src/shared/errors/domain.errors";

process.env.TRUST_PROXY = "loopback";
let ipCounter = Math.floor(Math.random() * 60_000);
const nextIp = (): string => { ipCounter += 1; return `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.${(ipCounter >> 16) + 1}`; };
const URL_PATH = "/api/v1/platform/analytics/tenant";

describe("GET /api/v1/platform/analytics/tenant (real app)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    const sub = `s64-${tag}`;
    const schemaName = `s64_schema_${tag}`;
    let schoolId = "";
    let server: http.Server, port = 0;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let tokenFor: (c: { sub: string; tid: string | null; mid: string | null }) => string;
    let ctx: typeof import("../../src/container");
    let sql: Pool;
    const accessByMembership: Record<string, ReturnType<typeof staff> | ReturnType<typeof platformStaff>> = {};

    const get = (hostname: string, token: string | undefined, path: string, ua?: string) => new Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: hostname, "x-forwarded-for": nextIp(), ...(ua ? { "user-agent": ua } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, res => {
            let raw = ""; res.on("data", c => raw += c);
            res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* text */ } resolve({ status: res.statusCode ?? 0, body, headers: res.headers }); });
        });
        req.on("error", reject); req.end();
    });
    const platformToken = (mid: string) => tokenFor(platformClaims(`u-${mid}`, mid));
    const auditRows = async (ua: string) => (await sql.query(`SELECT "schoolId", action, module, "newValue" FROM "AuditLog" WHERE action='platform.analytics.read' AND "userAgent"=$1`, [ua])).rows;

    before(async () => {
        ctx = await import("../../src/container");
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const { TokenService } = await import("../../src/shared/services/token.service");
        tokenFor = c => new TokenService().generateAccessToken({ ...c, mcp: false });
        await enrolPlatformUsers(prisma, ["u-pm-full", "u-pm-nokey"]);
        ctx.initContainer();
        ctx.container.register({ accessService: asValue({ load: async ({ membershipId }: { membershipId: string }) => {
            const a = accessByMembership[membershipId]; if (!a) throw new UnauthorizedError("Session is no longer valid", "SESSION_INVALID"); return a; } }) });
        sql = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        schoolId = (await prisma.school.create({ data: { name: `S6.4 ${sub}`, subdomain: sub, email: `${sub}@example.test`, status: "active", isActive: true, schemaName, schemaProvisionedAt: new Date() } as never, select: { id: true } })).id;
        accessByMembership["pm-full"] = platformStaff({ "platform.analytics.view": "ALL" });
        accessByMembership["pm-nokey"] = platformStaff({ "platform.subscriptions.view": "ALL" });
        accessByMembership["m-admin"] = staff({}, [], true);
        const { default: app } = await import("../../src/app");
        server = http.createServer(app);
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        port = (server.address() as AddressInfo).port;
    });
    after(async () => {
        await new Promise<void>(r => server?.close(() => r()));
        if (schoolId) await prisma.school.deleteMany({ where: { id: schoolId } });
        await sql?.query(`DELETE FROM "AuditLog" WHERE action='platform.analytics.read' AND "userAgent" LIKE $1`, [`s64-${tag}%`]);
        await sql?.end();
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        await Promise.allSettled([ctx.disposeContainer(), Promise.resolve(redisConnection.disconnect())]);
    });

    it("401 without a token; 403 PERMISSION_DENIED without platform.analytics.view; school sessions and platform-on-school-host are refused; none is audited", async () => {
        const ua = `s64-${tag}-refused`;
        const a = await get("localhost", undefined, URL_PATH, ua); assert.equal(a.status, 401); assert.equal(a.body.data, undefined);
        const b = await get("localhost", platformToken("pm-nokey"), URL_PATH, ua); assert.equal(b.status, 403); assert.equal(b.body.code, "PERMISSION_DENIED"); assert.equal(b.body.data, undefined);
        const c = await get(`${sub}.localhost`, tokenFor({ sub: "u-admin", tid: schoolId, mid: "m-admin" }), URL_PATH, ua); assert.equal(c.status, 403); assert.equal(c.body.data, undefined);
        const d = await get("localhost", tokenFor({ sub: "u-admin", tid: schoolId, mid: "m-admin" }), URL_PATH, ua); assert.equal(d.status, 403); assert.equal(d.body.data, undefined);
        const e = await get(`${sub}.localhost`, platformToken("pm-full"), URL_PATH, ua); assert.equal(e.status, 403); assert.equal(e.body.data, undefined);
        assert.equal((await auditRows(ua)).length, 0);
    });

    it("200: envelope, no-store, aggregate-only shape, suppression metadata, no school identifier of any kind", async () => {
        const r = await get("localhost", platformToken("pm-full"), URL_PATH);
        assert.ok([200, 503].includes(r.status), JSON.stringify(r.body));
        if (r.status === 503) { assert.equal(r.body.code, "TENANT_AGGREGATION_UNAVAILABLE"); assert.ok(r.headers["retry-after"]); return; }
        const d = r.body.data;
        assert.equal(r.headers["cache-control"], "no-store"); assert.equal(r.headers["x-analytics-generated-at"], d.generatedAt);
        assert.deepEqual(Object.keys(d).sort(), ["asOf", "coverage", "definitionVersion", "freshness", "generatedAt", "metrics", "refresh", "suppression"]);
        assert.deepEqual(Object.keys(d.metrics).sort(), ["activeMemberships", "activeStaff", "activeStudents", "schoolsWithData"]);
        assert.deepEqual(Object.keys(d.metrics.activeMemberships).sort(), ["GUARDIAN", "STAFF", "STUDENT"]);
        assert.equal(d.suppression.minimumContributingSchools, 5);
        assert.ok(["fresh", "stale", "incomplete"].includes(d.freshness));
        const c = d.coverage; assert.equal(c.readSchools + c.missingSchools + c.unreadableSchools + c.notProvisionedSchools, c.candidateSchools);
        assert.equal(Object.values(c.unreadableByReason).reduce((a: number, b) => a + (b as number), 0), c.unreadableSchools);
        const json = JSON.stringify(r.body);
        for (const secret of [schoolId, schemaName, sub]) assert.ok(!json.includes(secret));
        assert.doesNotMatch(json, /schoolId|schemaName|"schools":\s*\[|"rows"/);
        for (const cell of [d.metrics.activeStudents, d.metrics.activeStaff, d.metrics.schoolsWithData, ...Object.values<any>(d.metrics.activeMemberships)]) {
            if (cell.contributingSchools < 5) assert.deepEqual([cell.suppressed, cell.observed, cell.total], [true, null, null]);
            if (!(c.complete && d.freshness === "fresh")) assert.equal(cell.total, null);
        }
    });

    it("exactly ONE platform.analytics.read audit event per served request: route tenant, outcome only, no schoolId, no value", async () => {
        const ua = `s64-${tag}-audit`;
        const r = await get("localhost", platformToken("pm-full"), URL_PATH, ua);
        const rows = await auditRows(ua);
        assert.equal(rows.length, 1); assert.equal(rows[0].schoolId, null); assert.equal(rows[0].module, "analytics");
        assert.equal(rows[0].newValue.route, "tenant"); assert.equal(rows[0].newValue.outcome, r.status === 200 ? "success" : "error");
        assert.deepEqual(Object.keys(rows[0].newValue).filter(k => !["route", "outcome"].includes(k)), []);
    });

    it("the route accepts no query (schoolId, include, period, page => 400, unaudited) and exposes no sub-route, export or per-school path", async () => {
        const ua = `s64-${tag}-query`;
        for (const qs of ["schoolId=abc", "include=schools", "from=2026-12-01", "page=1", "format=csv"]) {
            const r = await get("localhost", platformToken("pm-full"), `${URL_PATH}?${qs}`, ua);
            assert.equal(r.status, 400, qs); assert.equal(r.body.data, undefined);
        }
        assert.equal((await auditRows(ua)).length, 0);
        for (const p of ["/schools", `/${schoolId}`, "/export", "/export.csv", "/schools/x"]) assert.equal((await get("localhost", platformToken("pm-full"), `${URL_PATH}${p}`)).status, 404, p);
    });

    it("the school-realm analytics routes do not expose the read model (no tenant platform section, no persona totals)", async () => {
        const r = await get(`${sub}.localhost`, tokenFor({ sub: "u-admin", tid: schoolId, mid: "m-admin" }), "/api/v1/analytics/capabilities");
        assert.doesNotMatch(JSON.stringify(r.body), /coverage|suppression|minimumContributingSchools|schoolsWithData/);
    });

    it("capabilities now offer the tenant area to a caller with platform.analytics.view", async () => {
        const r = await get("localhost", platformToken("pm-full"), "/api/v1/platform/analytics/capabilities");
        assert.deepEqual(r.body.data.areas.tenant, { available: true, reason: null });
    });
});

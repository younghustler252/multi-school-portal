/* R-10 / R-14: request-level coverage of GET /api/v1/analytics/capabilities through the REAL Express app.
   Real here: the app's middleware chain, JWT verification, host-based tenant resolution against real School rows, the tenant
   ownership check, requireTenant, the permission guard, the controller, the capabilities use case, the timezone history table
   (PostgreSQL) and the error envelope.
   Faked here: the user's role grants (accessService.load) and the plan (entitlementsService), because building real memberships,
   roles and subscriptions is outside this stage. Runs only when TEST_DATABASE_URL is set. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { enrolPlatformUsers, platformClaims } from "./platform-session";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { asValue } from "awilix";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { staff, guardian, fakeEntitlements, STANDARD_PLAN } from "./helpers";
import { UnauthorizedError } from "../../src/shared/errors/domain.errors";

// The app's global limiter allows 100 requests per IP per 15 minutes, counted in Redis and shared by every test file and every run.
// These request-level tests opt into the supported TRUST_PROXY=loopback setting and give each request its own client address, so they
// neither hit that limit nor use up the budget other tests share. (Nothing in the app is changed; it still defaults to trusting nobody.)
process.env.TRUST_PROXY = "loopback";
let ipCounter = Math.floor(Math.random() * 60_000);
const nextIp = (): string => { ipCounter += 1; return `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.${(ipCounter >> 16) + 1}`; };

describe("GET /api/v1/analytics/capabilities (real app, real tenant resolution)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    const host = (sub: string) => `${sub}.localhost`;
    const subA = `tza-${tag}`, subB = `tzb-${tag}`, subOff = `tzoff-${tag}`;
    let schoolA = "", schoolB = "", schoolOff = "";
    let server: http.Server, port = 0;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let tokenFor: (c: { sub: string; tid: string | null; mid: string | null }) => string;
    let ctx: typeof import("../../src/container");

    const accessByMembership: Record<string, ReturnType<typeof staff>> = {};
    let plan: Record<string, { bool?: boolean; limit?: number | null }> | null = STANDARD_PLAN;

    const get = (hostname: string, token?: string, path = "/api/v1/analytics/capabilities") => new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: hostname, "x-forwarded-for": nextIp(), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, res => {
            let raw = ""; res.on("data", c => raw += c);
            res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* keep text */ } resolve({ status: res.statusCode ?? 0, body }); });
        });
        req.on("error", reject); req.end();
    });

    const makeSchool = async (subdomain: string, extra: Record<string, unknown> = {}) => (await prisma.school.create({
        data: { name: `HTTP test ${subdomain}`, subdomain, email: `${subdomain}@example.test`, status: "active", isActive: true, schemaName: `tz_${subdomain.replace(/-/g, "_")}`, schemaProvisionedAt: new Date(), ...extra } as never,
        select: { id: true },
    })).id;

    before(async () => {
        ctx = await import("../../src/container");
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const { TokenService } = await import("../../src/shared/services/token.service");
        const tokens = new TokenService();
        tokenFor = c => tokens.generateAccessToken({ ...c, mcp: false });

        await enrolPlatformUsers(prisma, ["u-plat"]);
        ctx.initContainer();
        ctx.container.register({
            accessService: asValue({ load: async ({ membershipId }: { membershipId: string }) => {
                const a = accessByMembership[membershipId];
                if (!a) throw new UnauthorizedError("Session is no longer valid", "SESSION_INVALID");
                return a;
            } }),
            entitlementsService: asValue({
                checkFeature: (s: string, k: string) => fakeEntitlements(plan).checkFeature(s, k),
                getForSchool: (s: string) => fakeEntitlements(plan).getForSchool(),
            }),
        });

        schoolA = await makeSchool(subA, { timezone: "Europe/London" });
        schoolB = await makeSchool(subB);
        schoolOff = await makeSchool(subOff, { status: "suspended", isActive: false });
        await prisma.schoolTimezoneHistory.createMany({ data: [
            { schoolId: schoolA, timezone: "Africa/Lagos", effectiveFrom: new Date("2026-01-01T00:00:00Z"), effectiveTo: new Date("2026-06-01T00:00:00Z") },
            { schoolId: schoolA, timezone: "Europe/London", effectiveFrom: new Date("2026-06-01T00:00:00Z"), effectiveTo: null },
        ] as never });

        accessByMembership["m-admin"]   = staff({}, [], true);                                       // school admin: all-access
        accessByMembership["m-viewer"]  = staff({ "analytics.view": "BRANCH" }, ["b1"]);
        accessByMembership["m-nothing"] = staff({ "students.view": "ALL" });
        accessByMembership["m-guardian"] = guardian({ "analytics.view": "OWN" as never });

        const { default: app } = await import("../../src/app");
        server = http.createServer(app);
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise<void>(r => server?.close(() => r()));
        await prisma.school.deleteMany({ where: { id: { in: [schoolA, schoolB, schoolOff].filter(Boolean) } } });   // history rows cascade
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        await Promise.allSettled([ctx.disposeContainer(), Promise.resolve(redisConnection.disconnect())]);
    });

    // ── the documented response, for an authorized school admin ──
    it("200 for a school admin, with the documented shape and the school's own zone history", async () => {
        plan = STANDARD_PLAN;
        const r = await get(host(subA), tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }));
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.success, true);
        const d = r.body.data;
        assert.deepEqual(Object.keys(d).sort(), ["areas", "entitlements", "limits", "permissions", "timezone", "today", "weekStart"]);
        assert.equal(d.timezone.current, "Europe/London");
        assert.deepEqual(d.timezone.segments.map((s: any) => s.timeZone), ["Africa/Lagos", "Europe/London"], "history is read from this school's rows");
        assert.equal(d.weekStart, "monday");
        assert.match(d.today, /^\d{4}-\d{2}-\d{2}$/);
        assert.deepEqual(d.permissions, { view: "ALL", financeView: "ALL", export: "ALL" });
        assert.equal(d.entitlements.basic, true);
        assert.equal(d.limits.lookbackDays, 365);
        assert.equal(d.limits.maxDateRangeDays, 366);
        for (const area of ["overview", "students", "enrolments", "staff", "attendance", "attendance_advanced", "academics", "finance", "export"]) assert.deepEqual(d.areas[area], { available: true, reason: null }, area);
        assert.deepEqual(d.areas.admissions, { available: false, reason: "no_source_data" });
    });

    it("a school whose plan has no analytics still gets 200 (capabilities is not plan-gated) saying plan_not_included", async () => {
        plan = { "modules.attendance": { bool: true } };
        const r = await get(host(subA), tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }));
        plan = STANDARD_PLAN;
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.data.areas.overview.available, false);
        assert.equal(r.body.data.areas.overview.reason, "plan_not_included");
    });

    it("a person with analytics.view at BRANCH scope sees that scope and no finance or export", async () => {
        const r = await get(host(subA), tokenFor({ sub: "u-v", tid: schoolA, mid: "m-viewer" }));
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(r.body.data.permissions, { view: "BRANCH", financeView: null, export: null });
        assert.equal(r.body.data.areas.finance.reason, "permission_missing");
    });

    // ── authorization failures ──
    it("401 with no token", async () => {
        const r = await get(host(subA));
        assert.equal(r.status, 401); assert.equal(r.body.code, "TOKEN_MISSING");
    });

    it("401 for a malformed token", async () => {
        const r = await get(host(subA), "not-a-jwt");
        assert.equal(r.status, 401); assert.equal(r.body.code, "TOKEN_INVALID");
    });

    it("403 PERMISSION_DENIED for a signed-in person holding no analytics permission", async () => {
        const r = await get(host(subA), tokenFor({ sub: "u-n", tid: schoolA, mid: "m-nothing" }));
        assert.equal(r.status, 403); assert.equal(r.body.code, "PERMISSION_DENIED");
    });

    it("a guardian holding analytics.view only at OWN scope gets the capabilities answer, but every area is permission_missing (no analytics for students and guardians)", async () => {
        const r = await get(host(subA), tokenFor({ sub: "u-g", tid: schoolA, mid: "m-guardian" }));
        assert.equal(r.status, 200, "the capabilities guard needs only some analytics key; the areas then say permission_missing");
        assert.equal(r.body.data.areas.overview.available, false);
        assert.equal(r.body.data.areas.overview.reason, "permission_missing");
    });

    // ── tenant boundaries (R-14) ──
    it("403 when a token for school A is used on school B's host (tenant mismatch), even for an admin", async () => {
        const r = await get(host(subB), tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }));
        assert.equal(r.status, 403, JSON.stringify(r.body));
        assert.equal(r.body.code, "TENANT_MISMATCH");
    });

    it("a platform session (no school in the token) is rejected inside a school host, never served school analytics", async () => {
        const r = await get(host(subA), tokenFor(platformClaims("u-plat", "pm-1")));
        assert.equal(r.status, 403, JSON.stringify(r.body));
        assert.notEqual(r.body.success, true);
        assert.ok(["TENANT_MISMATCH", "PLATFORM_SESSION_IN_SCHOOL"].includes(r.body.code), `unexpected code ${r.body.code}`);
    });

    it("400 NO_SCHOOL_CONTEXT when called on the platform (non-school) host, even with a valid platform token", async () => {
        const r = await get("localhost", tokenFor(platformClaims("u-plat", "pm-1")));
        assert.equal(r.status, 400); assert.equal(r.body.code, "NO_SCHOOL_CONTEXT");
    });

    it("404 SCHOOL_NOT_FOUND for an unknown school host: nothing about any school leaks", async () => {
        const r = await get(host(`nope-${tag}`), tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }));
        assert.equal(r.status, 404); assert.equal(r.body.code, "SCHOOL_NOT_FOUND");
    });

    it("403 SCHOOL_INACTIVE for a suspended school", async () => {
        const r = await get(host(subOff), tokenFor({ sub: "u-admin", tid: schoolOff, mid: "m-admin" }));
        assert.equal(r.status, 403); assert.equal(r.body.code, "SCHOOL_INACTIVE");
    });

    it("the school id comes from the host, never from the client: a query string or header naming another school changes nothing", async () => {
        const r = await get(host(subA), tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }), `/api/v1/analytics/capabilities?schoolId=${schoolB}`);
        assert.equal(r.status, 200);
        assert.equal(r.body.data.timezone.current, "Europe/London", "still school A's zone, not school B's");
    });

    it("nothing platform-related leaks under the SCHOOL /analytics prefix (platform analytics lives at /platform/analytics on the admin host)", async () => {
        const token = tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" });
        for (const p of ["platform", "platform/overview", "schools"]) {
            const r = await get(host(subA), token, `/api/v1/analytics/${p}`);
            assert.equal(r.status, 404, `/analytics/${p} must not exist`);
        }
    });
});

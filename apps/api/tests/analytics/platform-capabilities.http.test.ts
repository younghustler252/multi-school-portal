/* R5.2.1 / S1: request-level coverage of GET /api/v1/platform/analytics/capabilities through the REAL Express app.
   Real here: the middleware chain, JWT verification, host-based tenant resolution (a real School row for the school-host cases), the
   tenant ownership check, authenticate, requirePermission, the controller, the use case and the error envelope.
   Faked here (as in capabilities.http.test.ts): accessService.load, keyed by membership id. The platform_settings read hits the real
   test database (it is read-only and the row may be missing, so the response must work with either). Runs only when TEST_DATABASE_URL
   is set. Nothing here registers or syncs a permission; the faked Access objects carry the key directly. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { enrolPlatformUsers, platformClaims } from "./platform-session";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { asValue } from "awilix";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { staff, platformStaff } from "./helpers";
import { UnauthorizedError } from "../../src/shared/errors/domain.errors";

process.env.TRUST_PROXY = "loopback";
let ipCounter = Math.floor(Math.random() * 60_000);
const nextIp = (): string => { ipCounter += 1; return `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.${(ipCounter >> 16) + 1}`; };

const PATH = "/api/v1/platform/analytics/capabilities";
const KEY = "platform.analytics.view", SUBS = "platform.subscriptions.view";

describe("GET /api/v1/platform/analytics/capabilities (real app)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    const subA = `pa-${tag}`;
    let schoolA = "";
    let server: http.Server, port = 0;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let tokenFor: (c: { sub: string; tid: string | null; mid: string | null }) => string;
    let ctx: typeof import("../../src/container");
    const accessByMembership: Record<string, ReturnType<typeof staff> | ReturnType<typeof platformStaff>> = {};

    const get = (hostname: string, token?: string, path = PATH) => new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: hostname, "x-forwarded-for": nextIp(), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, res => {
            let raw = ""; res.on("data", c => raw += c);
            res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* keep text */ } resolve({ status: res.statusCode ?? 0, body }); });
        });
        req.on("error", reject); req.end();
    });
    const platformToken = (mid: string) => tokenFor(platformClaims(`u-${mid}`, mid));

    before(async () => {
        ctx = await import("../../src/container");
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const { TokenService } = await import("../../src/shared/services/token.service");
        const tokens = new TokenService();
        tokenFor = c => tokens.generateAccessToken({ ...c, mcp: false });

        await enrolPlatformUsers(prisma, ["u-pm-full", "u-pm-nokey", "u-pm-nosubs"]);
        ctx.initContainer();
        ctx.container.register({
            accessService: asValue({ load: async ({ membershipId }: { membershipId: string }) => {
                const a = accessByMembership[membershipId];
                if (!a) throw new UnauthorizedError("Session is no longer valid", "SESSION_INVALID");
                return a;
            } }),
        });

        schoolA = (await prisma.school.create({
            data: { name: `HTTP test ${subA}`, subdomain: subA, email: `${subA}@example.test`, status: "active", isActive: true, schemaName: `pa_${subA.replace(/-/g, "_")}`, schemaProvisionedAt: new Date() } as never,
            select: { id: true },
        })).id;

        accessByMembership["pm-full"]    = platformStaff({ [KEY]: "ALL", [SUBS]: "ALL" });
        accessByMembership["pm-nosubs"]  = platformStaff({ [KEY]: "ALL" });
        accessByMembership["pm-nokey"]   = platformStaff({ [SUBS]: "ALL" });
        accessByMembership["m-admin"]    = staff({}, [], true);                          // a SCHOOL admin (grantsAll in the school realm)

        const { default: app } = await import("../../src/app");
        server = http.createServer(app);
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise<void>(r => server?.close(() => r()));
        if (schoolA) await prisma.school.deleteMany({ where: { id: schoolA } });
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        await Promise.allSettled([ctx.disposeContainer(), Promise.resolve(redisConnection.disconnect())]);
    });

    it("401 without a token", async () => {
        const r = await get("localhost");
        assert.equal(r.status, 401, JSON.stringify(r.body));
    });

    it("403 PERMISSION_DENIED for a platform member who lacks platform.analytics.view (holding other platform keys does not help)", async () => {
        const r = await get("localhost", platformToken("pm-nokey"));
        assert.equal(r.status, 403, JSON.stringify(r.body));
        assert.equal(r.body.code, "PERMISSION_DENIED");
    });

    it("200 for a platform member with the key: the documented, metadata-only shape", async () => {
        const r = await get("localhost", platformToken("pm-full"));
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.success, true);
        const d = r.body.data;
        assert.deepEqual(Object.keys(d).sort(), ["areas", "generatedAt", "permissions", "timezone"]);
        assert.match(d.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
        assert.ok(["platform_settings", "fallback"].includes(d.timezone.source), d.timezone.source);
        assert.equal(typeof d.timezone.effective, "string");
        assert.deepEqual(d.permissions, { view: "ALL", subscriptionsView: "ALL" });
        assert.equal(Object.keys(d.areas).length, 11);
        for (const [k, a] of Object.entries<any>(d.areas)) { assert.equal(a.available, ["overview", "schools", "users", "subscriptions", "revenue", "tenant"].includes(k), k); assert.deepEqual(Object.keys(a).sort(), ["available", "reason"]); }
        assert.equal(d.areas.overview.reason, null);
        assert.deepEqual(d.areas.subscriptions, { available: true, reason: null });
        assert.equal(d.areas.trials.reason, "no_source_data");
        assert.equal(d.areas.mrrArrChurn.reason, "deferred");
    });

    it("without platform.subscriptions.view, subscriptions and revenue say permission_missing (D2)", async () => {
        const r = await get("localhost", platformToken("pm-nosubs"));
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.data.permissions.subscriptionsView, null);
        assert.equal(r.body.data.areas.subscriptions.reason, "permission_missing");
        assert.equal(r.body.data.areas.revenue.reason, "permission_missing");
    });

    it("no metric data anywhere in the body: only booleans, strings and null (no numbers)", async () => {
        const r = await get("localhost", platformToken("pm-full"));
        const walk = (v: unknown, path: string) => {
            if (v === null || typeof v === "boolean" || typeof v === "string") return;
            assert.equal(typeof v, "object", `non-metadata value at ${path}`);
            for (const [k, c] of Object.entries(v as object)) walk(c, `${path}.${k}`);
        };
        walk(r.body.data, "data");
    });

    it("a SCHOOL session on a school host is refused with 403 PERMISSION_DENIED, even a school admin with grantsAll", async () => {
        const r = await get(`${subA}.localhost`, tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }));
        assert.equal(r.status, 403, JSON.stringify(r.body));
        assert.equal(r.body.code, "PERMISSION_DENIED");
    });

    it("a SCHOOL session on the admin host is refused with 403 TENANT_MISMATCH", async () => {
        const r = await get("localhost", tokenFor({ sub: "u-admin", tid: schoolA, mid: "m-admin" }));
        assert.equal(r.status, 403, JSON.stringify(r.body));
        assert.equal(r.body.code, "TENANT_MISMATCH");
    });

    it("a PLATFORM session on a school host is refused (403), never served", async () => {
        const r = await get(`${subA}.localhost`, platformToken("pm-full"));
        assert.equal(r.status, 403, JSON.stringify(r.body));
        assert.notEqual(r.body.success, true);
        assert.ok(["TENANT_MISMATCH", "PLATFORM_SESSION_IN_SCHOOL"].includes(r.body.code), `unexpected code ${r.body.code}`);
    });

    it("only the S3 and S4 metric routes exist besides /capabilities: revenue, the root and every other path answer 404", async () => {
        const token = platformToken("pm-full");
        for (const p of ["revenue", "", "stats"]) {
            const r = await get("localhost", token, `/api/v1/platform/analytics${p ? `/${p}` : ""}`);
            assert.equal(r.status, 404, `/platform/analytics${p ? `/${p}` : ""} must not exist (no such route) (got ${r.status})`);
        }
    });
});

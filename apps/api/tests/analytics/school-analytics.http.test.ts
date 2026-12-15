/* R5.1 Part 2: request-level coverage of the five basic school report endpoints through the REAL Express app.
   Real: middleware chain, JWT verification, host-based tenant resolution against real public School rows, tenant ownership check,
   the route guard (analytics permission + plan), controller, use cases, repository, and two REAL tenant schemas with seeded data.
   Faked: the user's role grants (accessService.load) and the plan (entitlementsService); see capabilities.http.test.ts for why.
   Metric correctness is covered by school-analytics.db.test.ts; this file proves who may call what, with which envelope. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { asValue } from "awilix";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, TestSchool } from "../helpers/test-database";
import { staff, fakeEntitlements, STANDARD_PLAN, STARTER_PLAN, FREE_PLAN } from "./helpers";
import { UnauthorizedError } from "../../src/shared/errors/domain.errors";

// The app's global limiter allows 100 requests per IP per 15 minutes, counted in Redis and shared by every test file and every run.
// These request-level tests opt into the supported TRUST_PROXY=loopback setting and give each request its own client address, so they
// neither hit that limit nor use up the budget other tests share. (Nothing in the app is changed; it still defaults to trusting nobody.)
process.env.TRUST_PROXY = "loopback";
let ipCounter = Math.floor(Math.random() * 60_000);
const nextIp = (): string => { ipCounter += 1; return `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.${(ipCounter >> 16) + 1}`; };

const ENDPOINTS = ["overview", "students", "enrolments", "staff", "attendance"] as const;
const MODULE_ENDPOINTS = ["students", "enrolments", "staff", "attendance"] as const;
type Plan = Record<string, { bool?: boolean; limit?: number | null }> | null;

const ymd = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe("school analytics endpoints (real app, two real tenant schemas)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    const subA = `rpa-${tag}`, subB = `rpb-${tag}`;
    let a: TestSchool, b: TestSchool;
    const ids = { main: "", north: "" };
    let server: http.Server, port = 0;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let ctx: typeof import("../../src/container");
    let tokenFor: (c: { sub: string; tid: string | null; mid: string | null }) => string;
    let plan: Plan = STANDARD_PLAN;

    const everything = { "students.view": "ALL", "enrolment.view": "ALL", "staff.view": "ALL", "attendance.view": "ALL" } as const;
    const accessByMembership: Record<string, ReturnType<typeof staff>> = {};

    const get = (hostname: string, path: string, token?: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: hostname, "x-forwarded-for": nextIp(), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, res => {
            let raw = ""; res.on("data", c => raw += c);
            res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* text */ } resolve({ status: res.statusCode ?? 0, body }); });
        });
        req.on("error", reject); req.end();
    });
    const q = (extra: Record<string, string> = {}) => "?" + new URLSearchParams({ from: ymd(-10), to: ymd(1), ...extra }).toString();
    const A = (membership: string) => tokenFor({ sub: `u-${membership}`, tid: a.schoolId, mid: membership });
    const call = (endpoint: string, membership: string, extra: Record<string, string> = {}, host = `${subA}.localhost`, token = A(membership)) =>
        get(host, `/api/v1/analytics/${endpoint}${q(extra)}`, token);

    const seedSchool = async (s: TestSchool, withNorth: boolean, nStudents: number) => s.run(async () => {
        const d = (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
        const main = await mainBranchId(d);
        const north = withNorth ? (await d.branch.create({ data: { name: "North Campus", code: "NORTH" } })).id : "";
        const session = await d.session.create({ data: { name: "S", startDate: new Date(ymd(-200)), endDate: new Date(ymd(200)), isCurrent: true } });
        const term = await d.term.create({ data: { sessionId: session.id, name: "first", startDate: new Date(ymd(-100)), endDate: new Date(ymd(100)), isCurrent: true } });
        const cls = await d.class.create({ data: { name: "C1", branchId: main } });
        const cls2 = withNorth ? await d.class.create({ data: { name: "C2", branchId: north } }) : null;
        for (let i = 1; i <= nStudents; i++) {
            const id = `${tag}-${s.schoolId.slice(0, 4)}-${i}`;
            const branchId = withNorth && i > nStudents - 2 ? north : main;          // the last two students (A only) are in NORTH
            await d.student.create({ data: { id, firstName: `S${i}`, lastName: "T", branchId } });
            const klass = branchId === north ? cls2 : cls;
            await d.enrolment.create({ data: { studentId: id, classId: klass.id, termId: term.id, status: "active", createdAt: new Date(`${ymd(-3)}T10:00:00Z`) } });
            await d.attendance.create({ data: { studentId: id, termId: term.id, classId: klass.id, date: new Date(`${ymd(-2)}T00:00:00Z`), status: i % 2 ? "present" : "absent" } });
        }
        await d.staff.create({ data: { id: `${tag}-st-${s.schoolId.slice(0, 4)}`, firstName: "T", lastName: "T", joinDate: new Date(ymd(-4)) } });
        await d.staffBranch.create({ data: { staffId: `${tag}-st-${s.schoolId.slice(0, 4)}`, branchId: main } });
        return { main, north };
    });

    before(async () => {
        ctx = await import("../../src/container");
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const { TokenService } = await import("../../src/shared/services/token.service");
        const tokens = new TokenService();
        tokenFor = c => tokens.generateAccessToken({ ...c, mcp: false });

        a = await createTestSchool(); b = await createTestSchool();
        const seededA = await seedSchool(a, true, 6);            // 4 MAIN + 2 NORTH students
        await seedSchool(b, false, 3);                            // 3 MAIN students in the other school
        ids.main = seededA.main; ids.north = seededA.north;

        for (const [s, sub] of [[a, subA], [b, subB]] as const)
            await prisma.school.create({ data: { id: s.schoolId, name: `Report test ${sub}`, subdomain: sub, email: `${sub}@example.test`, status: "active", isActive: true, schemaName: s.schemaName, schemaProvisionedAt: new Date(), timezone: "Africa/Lagos" } as never });

        accessByMembership["m-admin"]     = staff({}, [], true);
        accessByMembership["m-principal"] = staff({ "analytics.view": "ALL", ...everything });
        accessByMembership["m-branch"]    = staff({ "analytics.view": "BRANCH", "students.view": "BRANCH", "enrolment.view": "BRANCH", "staff.view": "BRANCH", "attendance.view": "BRANCH" }, [ids.main]);
        accessByMembership["m-nomodule"]  = staff({ "analytics.view": "ALL" });
        accessByMembership["m-noanalytics"] = staff({ ...everything });
        accessByMembership["m-ownstaff"]  = staff({ "analytics.view": "ALL", ...everything, "staff.view": "OWN" });

        ctx.initContainer();
        ctx.container.register({
            accessService: asValue({ load: async ({ membershipId }: { membershipId: string }) => {
                const x = accessByMembership[membershipId];
                if (!x) throw new UnauthorizedError("Session is no longer valid", "SESSION_INVALID");
                return x;
            } }),
            entitlementsService: asValue({
                checkFeature: (s: string, k: string) => fakeEntitlements(plan).checkFeature(s, k),
                getForSchool: (s: string) => fakeEntitlements(plan).getForSchool(),
            }),
        });
        const { default: app } = await import("../../src/app");
        server = http.createServer(app);
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        await new Promise<void>(r => server?.close(() => r()));
        await prisma.school.deleteMany({ where: { id: { in: [a?.schoolId, b?.schoolId].filter(Boolean) as string[] } } });
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        await Promise.allSettled([a?.drop(), b?.drop(), ctx.disposeContainer(), Promise.resolve(redisConnection.disconnect())]);
    });

    // ── success and envelope ────────────────────────────────────────────────
    for (const e of ENDPOINTS) {
        it(`${e}: 200 with the standard envelope and the common report fields for a school admin`, async () => {
            plan = STANDARD_PLAN;
            const r = await call(e, "m-admin");
            assert.equal(r.status, 200, JSON.stringify(r.body));
            assert.equal(r.body.success, true); assert.equal(typeof r.body.message, "string");
            const d = r.body.data;
            assert.equal(d.period.from, ymd(-10)); assert.equal(d.period.to, ymd(1)); assert.equal(d.period.timezone, "Africa/Lagos");
            assert.ok(Array.isArray(d.period.segments) && d.period.segments.length >= 1);
            assert.equal(d.scope.level, "ALL"); assert.equal(d.scope.branchFilter, null);
            assert.match(d.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
        });

        it(`${e}: 401 with no token and 401 with a malformed token`, async () => {
            const none = await get(`${subA}.localhost`, `/api/v1/analytics/${e}${q()}`);
            assert.equal(none.status, 401); assert.equal(none.body.code, "TOKEN_MISSING");
            const bad = await get(`${subA}.localhost`, `/api/v1/analytics/${e}${q()}`, "nope");
            assert.equal(bad.status, 401);
        });

        it(`${e}: a token for school A used on school B's host is refused (tenant mismatch)`, async () => {
            const r = await call(e, "m-admin", {}, `${subB}.localhost`);
            assert.equal(r.status, 403); assert.equal(r.body.code, "TENANT_MISMATCH");
        });

        it(`${e}: 403 PERMISSION_DENIED without any analytics permission, even holding every module permission`, async () => {
            const r = await call(e, "m-noanalytics");
            assert.equal(r.status, 403); assert.equal(r.body.code, "PERMISSION_DENIED");
        });

        it(`${e}: 403 FEATURE_NOT_AVAILABLE when the plan has no analytics`, async () => {
            plan = FREE_PLAN;
            try { const r = await call(e, "m-admin"); assert.equal(r.status, 403, JSON.stringify(r.body)); assert.equal(r.body.code, "FEATURE_NOT_AVAILABLE"); }
            finally { plan = STANDARD_PLAN; }
        });

        it(`${e}: the school id comes from the host: a schoolId in the query changes nothing`, async () => {
            const r = await call(e, "m-admin", { schoolId: b.schoolId });
            assert.equal(r.status, 200);
            assert.equal(r.body.data.scope.level, "ALL");
        });

        // ── invalid ranges, rejected before any query ──
        it(`${e}: range errors carry their own codes (400 impossible range, 403 plan limit) and are never silently shortened`, async () => {
            const bad = async (extra: Record<string, string>, plan_: Plan = STANDARD_PLAN) => { plan = plan_; try { return await call(e, "m-admin", extra); } finally { plan = STANDARD_PLAN; } };
            assert.equal((await bad({ from: ymd(-1), to: ymd(-5) })).body.code, "ANALYTICS_INVALID_RANGE");                  // from after to
            assert.equal((await bad({ from: ymd(-3), to: ymd(5) })).body.code, "ANALYTICS_INVALID_RANGE");                   // extends past today
            assert.equal((await bad({ from: ymd(2), to: ymd(3) })).body.code, "ANALYTICS_INVALID_RANGE");                    // starts in the future
            const tooLong = await bad({ from: ymd(-60), to: ymd(1) }, STARTER_PLAN);                                         // 61 days on a 31-day plan
            assert.equal(tooLong.status, 403, JSON.stringify(tooLong.body));        // plan limits are 403 (contract), malformed or impossible ranges are 400 assert.equal(tooLong.body.code, "ANALYTICS_RANGE_TOO_LARGE");
            const tooOld = await bad({ from: ymd(-200), to: ymd(-180) }, STARTER_PLAN);                                      // before the 90-day lookback
            assert.equal(tooOld.status, 403, JSON.stringify(tooOld.body)); assert.equal(tooOld.body.code, "ANALYTICS_LOOKBACK_EXCEEDED");
            const malformed = await call(e, "m-admin", { from: "2026-13-45" });
            assert.equal(malformed.status, 400); assert.notEqual(malformed.body.success, true);
            const junk = await call(e, "m-admin", { granularity: "year" });
            assert.equal(junk.status, 400);
        });

        // ── trend series are advanced features ──
        it(`${e}: ${e === "overview" ? "an overview has no series, so granularity is simply ignored" : "a trend series is refused on a plan without it and works on a plan with it"}`, async () => {
            if (e === "overview") { const r = await call(e, "m-admin", { granularity: "day" }); assert.equal(r.status, 200); return; }
            if (e === "students") { const r = await call(e, "m-admin", { granularity: "day" }); assert.equal(r.status, 200); assert.equal(r.body.data.series, undefined, "headcounts are a snapshot: no series"); return; }
            plan = STARTER_PLAN;
            try {
                const refused = await call(e, "m-admin", { granularity: "day", from: ymd(-10), to: ymd(1) });
                assert.equal(refused.status, 403, JSON.stringify(refused.body)); assert.equal(refused.body.code, "FEATURE_NOT_AVAILABLE");
                assert.equal((await call(e, "m-admin", { from: ymd(-10), to: ymd(1) })).status, 200, "the basic summary stays available without the advanced feature");
            } finally { plan = STANDARD_PLAN; }
            const ok = await call(e, "m-admin", { granularity: "day" });
            assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.data.series.available, true);
        });
    }

    // ── module permission and scope ─────────────────────────────────────────
    for (const e of MODULE_ENDPOINTS) {
        it(`${e}: analytics.view alone is not enough: the underlying module permission is also required (403)`, async () => {
            const r = await call(e, "m-nomodule");
            assert.equal(r.status, 403); assert.equal(r.body.code, "PERMISSION_DENIED");
        });
        it(`${e}: a branch person may not ask for another branch (ANALYTICS_BRANCH_FORBIDDEN) but may ask for their own`, async () => {
            const bad = await call(e, "m-branch", { branchId: ids.north });
            assert.equal(bad.status, 403); assert.equal(bad.body.code, "ANALYTICS_BRANCH_FORBIDDEN");
            const own = await call(e, "m-branch", { branchId: ids.main });
            assert.equal(own.status, 200, JSON.stringify(own.body)); assert.deepEqual(own.body.data.scope.branchFilter, [ids.main]);
        });
    }

    it("staff: staff.view held only at OWN scope is not an analytics scope (403)", async () => {
        const r = await call("staff", "m-ownstaff");
        assert.equal(r.status, 403); assert.equal(r.body.code, "PERMISSION_DENIED");
    });

    it("overview: a missing module permission makes that section unavailable with a reason, never an error; accounts is not released", async () => {
        const r = await call("overview", "m-nomodule");
        assert.equal(r.status, 200, JSON.stringify(r.body));
        for (const s of ["students", "staff", "attendance"]) assert.deepEqual(r.body.data.sections[s], { available: false, reason: "permission_missing" }, s);
        assert.deepEqual(r.body.data.sections.accounts, { available: false, reason: "not_released" });
    });

    it("overview: a branch person gets BRANCH scope on the sections and a branchId outside it is refused", async () => {
        const ok = await call("overview", "m-branch");
        assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.data.scope.level, "BRANCH");
        assert.equal((await call("overview", "m-branch", { branchId: ids.north })).body.code, "ANALYTICS_BRANCH_FORBIDDEN");
    });

    // ── tenant isolation and scope on the numbers ───────────────────────────
    it("cross-school isolation: each school's host returns only that school's students", async () => {
        const admin = await call("students", "m-admin");
        assert.equal(admin.body.data.headcount.active.value, 6);
        const other = await call("students", "m-admin", {}, `${subB}.localhost`, tokenFor({ sub: "u-admin", tid: b.schoolId, mid: "m-admin" }));
        assert.equal(other.status, 200, JSON.stringify(other.body));
        assert.equal(other.body.data.headcount.active.value, 3, "school B sees its own 3, never school A's 6");
    });

    it("scope on the numbers: a branch person's total equals their branch only, and the by-branch split shows only that branch", async () => {
        const r = await call("students", "m-branch");
        assert.equal(r.status, 200);
        assert.equal(r.body.data.headcount.active.value, 4);
        assert.deepEqual(r.body.data.byBranch.map((x: any) => x.branchId), [ids.main]);
    });

    it("the same effective scope feeds totals and series: a branch person's daily enrolment series sums to their new-enrolment total", async () => {
        const r = await call("enrolments", "m-branch", { granularity: "day" });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const points = r.body.data.series.segments.flatMap((s: any) => s.points) as Array<{ value: number }>;
        assert.equal(points.reduce((n, p) => n + p.value, 0), r.body.data.newEnrolments.current);
        assert.equal(r.body.data.newEnrolments.current, 4);
    });

    it("no Part 3 route is mounted", async () => {
        for (const p of ["academics", "finance", "exports/attendance"]) assert.equal((await call(p, "m-admin")).status, 404, p);
    });
});

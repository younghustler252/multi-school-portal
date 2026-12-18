/* R5.1 Part 3: request-level coverage of the academics, finance and CSV export endpoints through the REAL Express app.
   Real: middleware chain, JWT verification, host-based tenant resolution against real public School rows, tenant ownership check,
   the route guard (analytics permission + plan), controller, use cases, repository, and two REAL tenant schemas with seeded data.
   Faked: the user's role grants (accessService.load) and the plan (entitlementsService); see capabilities.http.test.ts for why.
   Metric correctness is covered by advanced-analytics.*.db.test.ts; this file proves who may call what, with which envelope, headers and limit. */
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

type Plan = Record<string, { bool?: boolean; limit?: number | null }> | null;
const ymd = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

describe("academics, finance and export endpoints (real app, two real tenant schemas)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    const subA = `rpa-${tag}`, subB = `rpb-${tag}`;
    let a: TestSchool, b: TestSchool;
    const ids = { main: "", north: "" };
    let server: http.Server, port = 0;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let ctx: typeof import("../../src/container");
    let tokenFor: (c: { sub: string; tid: string | null; mid: string | null }) => string;
    let plan: Plan = STANDARD_PLAN;

    const everything = { "grades.view": "ALL", "fees.reports.view": "ALL" } as const;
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
        const subject = await d.subject.create({ data: { name: "Maths" } });
        await d.staff.create({ data: { id: `${tag}-t-${s.schoolId.slice(0, 4)}`, firstName: "T", lastName: "T" } });
        const cs = await d.classSubject.create({ data: { classId: cls.id, subjectId: subject.id, staffId: `${tag}-t-${s.schoolId.slice(0, 4)}`, termId: term.id } });
        const sheet = await d.resultSheet.create({ data: { classSubjectId: cs.id, status: "published", components: [{ position: 1, name: "Exam", max: 100 }], scale: [{ minScore: 50, grade: "P", remark: "Pass", isPass: true }, { minScore: 0, grade: "F", remark: "Fail", isPass: false }] } });
        for (let i = 1; i <= nStudents; i++) {
            const id = `${tag}-${s.schoolId.slice(0, 4)}-${i}`;
            await d.student.create({ data: { id, firstName: `S${i}`, lastName: "T", branchId: main } });
            await d.grade.create({ data: { studentId: id, termId: term.id, classSubjectId: cs.id, sheetId: sheet.id, total: 60, grade: "P", isPublished: true } });
        }
        // two confirmed payments dated yesterday by their journal
        const acct = (await d.ledgerAccount.create({ data: { code: "1010", name: "Bank", type: "ASSET", isMoneyAccount: true } })).id;
        const other = (await d.ledgerAccount.create({ data: { code: "1200", name: "Receivable", type: "ASSET" } })).id;
        const period = (await d.financePeriod.create({ data: { name: "P", startDate: new Date(ymd(-300)), endDate: new Date(ymd(300)) } })).id;
        for (let i = 1; i <= 2; i++) {
            const jid = (await d.journalEntry.create({ data: { number: `J-${i}`, entryDate: new Date(`${ymd(-1)}T00:00:00Z`), periodId: period, description: "t", sourceType: "PAYMENT", purpose: "CONFIRM", sourceId: `p${i}`, idempotencyKey: `k-${i}`, totalKobo: 50000n,
                lines: { create: [{ lineNumber: 1, ledgerAccountId: acct, debitKobo: 50000n }, { lineNumber: 2, ledgerAccountId: other, creditKobo: 50000n }] } } })).id;
            await d.payment.create({ data: { id: `p${i}`, method: "cash", amountKobo: 50000n, accountId: acct, status: "CONFIRMED", journalId: jid, paidAt: new Date(`${ymd(-1)}T00:00:00Z`) } });
        }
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
        accessByMembership["m-principal"] = staff({ "analytics.view": "ALL", "analytics.finance.view": "ALL", "analytics.export": "ALL", ...everything });
        accessByMembership["m-exporter2"] = staff({ "analytics.view": "ALL", "analytics.finance.view": "ALL", "analytics.export": "ALL", ...everything });
        accessByMembership["m-viewonly"]  = staff({ "analytics.view": "ALL", "analytics.finance.view": "ALL", ...everything });                     // no analytics.export
        accessByMembership["m-nofinperm"] = staff({ "analytics.view": "ALL", "analytics.export": "ALL", ...everything });                          // no analytics.finance.view
        accessByMembership["m-nofees"]    = staff({ "analytics.view": "ALL", "analytics.finance.view": "ALL", "analytics.export": "ALL", "grades.view": "ALL" });   // no fees.reports.view
        accessByMembership["m-nogrades"]  = staff({ "analytics.view": "ALL", "analytics.export": "ALL", "fees.reports.view": "ALL" });
        accessByMembership["m-branch"]    = staff({ "analytics.view": "BRANCH", "analytics.finance.view": "BRANCH", "analytics.export": "BRANCH", "grades.view": "BRANCH", "fees.reports.view": "BRANCH" }, [ids.main]);
        accessByMembership["m-noanalytics"] = staff({ ...everything });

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

    // ── academics ───────────────────────────────────────────────────────────
    it("academics: 200 with the standard envelope; only published results, scoped to the school's own host", async () => {
        const r = await get(`${subA}.localhost`, `/api/v1/analytics/academics`, A("m-principal"));
        assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.success, true);
        assert.equal(r.body.data.term.name, "first"); assert.equal(r.body.data.overall.gradedCount.value, 6);
        const other = await get(`${subB}.localhost`, `/api/v1/analytics/academics`, tokenFor({ sub: "u-m-principal", tid: b.schoolId, mid: "m-principal" }));
        assert.equal(other.status, 200); assert.equal(other.body.data.overall.gradedCount.value, 3, "school B sees only its own 3 results, none of A's 6");
        const crossed = await get(`${subB}.localhost`, `/api/v1/analytics/academics`, A("m-principal"));
        assert.equal(crossed.status, 403, "a token for school A is not accepted on school B's host");
    });
    it("academics: needs analytics.view AND grades.view; a branch person is allowed but scoped; the plan gate applies", async () => {
        assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/academics`, A("m-noanalytics"))).status, 403);
        assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/academics`, A("m-nogrades"))).status, 403);
        assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/academics`, A("m-branch"))).status, 200);
        plan = STARTER_PLAN;
        try { const r = await get(`${subA}.localhost`, `/api/v1/analytics/academics`, A("m-principal")); assert.equal(r.status, 403); assert.equal(r.body.code, "FEATURE_NOT_AVAILABLE"); } finally { plan = STANDARD_PLAN; }
    });
    it("academics: a malformed term id is a 400, an unknown one a 404", async () => {
        assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/academics?termId=nope`, A("m-principal"))).status, 400);
        assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/academics?termId=00000000-0000-4000-8000-000000000000`, A("m-principal"))).status, 404);
    });

    // ── finance ─────────────────────────────────────────────────────────────
    it("finance: 200 with the journal-date basis stated and the exact money as strings", async () => {
        const r = await get(`${subA}.localhost`, `/api/v1/analytics/finance${q()}`, A("m-principal"));
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.data.dateBasis, "journal_entry_date"); assert.equal(r.body.data.received.grossKobo, "100000"); assert.equal(r.body.data.netReceivedKobo, "100000");
        assert.ok(r.body.data.dataQuality.some((n: any) => n.code === "FINANCE_DATE_BASIS"));
    });
    it("finance: needs analytics.finance.view AND fees.reports.view, both school-wide; a branch person is refused", async () => {
        for (const who of ["m-noanalytics", "m-nofinperm", "m-nofees", "m-branch"]) assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/finance${q()}`, A(who))).status, 403, who);
    });
    it("finance: refuses a branch filter (400) and the plan gate applies (the finance entitlement)", async () => {
        assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/finance${q({ branchId: ids.main })}`, A("m-principal"))).status, 400);
        plan = STARTER_PLAN;
        try { const r = await get(`${subA}.localhost`, `/api/v1/analytics/finance${q()}`, A("m-principal")); assert.equal(r.status, 403); assert.equal(r.body.code, "FEATURE_NOT_AVAILABLE"); } finally { plan = STANDARD_PLAN; }
    });
    it("finance: plan limits apply before any query (a range beyond the plan's maximum)", async () => {
        const r = await get(`${subA}.localhost`, `/api/v1/analytics/finance?${new URLSearchParams({ from: ymd(-500), to: ymd(1) })}`, A("m-principal"));
        assert.equal(r.status, 403); assert.ok(["ANALYTICS_RANGE_EXCEEDED", "ANALYTICS_LOOKBACK_EXCEEDED"].includes(r.body.code), JSON.stringify(r.body));
    });

    // ── exports ─────────────────────────────────────────────────────────────
    const raw = (membership: string, key: string, extra: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: `/api/v1/analytics/exports/${key}${q(extra)}`, method: "GET", headers: { host: `${subA}.localhost`, "x-forwarded-for": nextIp(), authorization: `Bearer ${A(membership)}` } }, res => {
            let t = ""; res.setEncoding("utf8"); res.on("data", c => t += c); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: t }));
        }); req.on("error", reject); req.end();
    });
    it("export: a CSV download with the right content type, attachment name, no-store, nosniff and the X-Analytics metadata headers", async () => {
        const r = await raw("m-principal", "finance-summary");
        assert.equal(r.status, 200);
        assert.equal(r.headers["content-type"], "text/csv; charset=utf-8");
        assert.match(String(r.headers["content-disposition"]), /^attachment; filename="analytics-finance-summary-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv"$/);
        assert.equal(r.headers["cache-control"], "no-store"); assert.equal(r.headers["x-content-type-options"], "nosniff");
        assert.match(String(r.headers["x-analytics-generated-at"]), /^\d{4}-\d{2}-\d{2}T/); assert.match(String(r.headers["x-analytics-period"]), /^\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}$/);
        assert.equal(r.headers["x-analytics-rows"], "7"); assert.ok(r.headers["x-analytics-time-zone"]); assert.match(String(r.headers["x-analytics-data-quality"]), /FINANCE_DATE_BASIS/);
        assert.equal(r.text.charCodeAt(0), 0xFEFF); assert.ok(r.text.includes("Received,1000.00,"));
    });
    it("export: academics exports carry the school's zone and the term's dates", async () => {
        const r = await raw("m-principal", "academics-by-subject");
        assert.equal(r.status, 200); assert.ok(r.headers["x-analytics-time-zone"]); assert.match(String(r.headers["x-analytics-period"]), /_/);
        assert.ok(r.text.includes("Maths"));
    });
    it("export: needs analytics.export, then the report's own permission; an unknown key is 404; a finance export refuses a branch filter", async () => {
        assert.equal((await raw("m-viewonly", "finance-summary")).status, 403);
        assert.equal((await raw("m-noanalytics", "finance-summary")).status, 403);
        assert.equal((await raw("m-nofinperm", "finance-summary")).status, 403);       // exports, but not allowed that report
        assert.equal((await raw("m-nogrades", "academics-by-class")).status, 403);
        assert.equal((await raw("m-principal", "no-such-export")).status, 404);
        assert.equal((await raw("m-principal", "finance-collections", { branchId: ids.main })).status, 400);
    });
    it("export: the plan's export entitlement is required", async () => {
        plan = STARTER_PLAN;
        try { assert.equal((await raw("m-principal", "academics-by-class")).status, 403); } finally { plan = STANDARD_PLAN; }
    });
    it("export: 10 per user per minute, then 429 RATE_LIMITED; another user is unaffected; refused requests do not spend the budget", async () => {
        for (let i = 0; i < 15; i++) assert.equal((await raw("m-viewonly", "finance-summary")).status, 403);      // never reaches the limiter
        for (let i = 0; i < 10; i++) assert.equal((await raw("m-exporter2", "finance-summary")).status, 200, `export ${i + 1}`);
        const eleventh = await raw("m-exporter2", "finance-summary");
        assert.equal(eleventh.status, 429);
        assert.equal(JSON.parse(eleventh.text).code, "RATE_LIMITED");
        assert.equal((await raw("m-principal", "finance-summary")).status, 200);
    });
    it("export: the web app (another origin) is allowed to read the file name and metadata headers", () => {
        const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../../src/app.ts"), "utf8");
        for (const h of ["content-disposition", "x-analytics-generated-at", "x-analytics-period", "x-analytics-rows", "x-analytics-time-zone", "x-analytics-data-quality"]) assert.ok(app.includes(`"${h}"`), h);
    });
    it("unauthenticated calls to the new routes are 401", async () => {
        for (const p of ["academics", "finance", "exports/finance-summary"]) assert.equal((await get(`${subA}.localhost`, `/api/v1/analytics/${p}`)).status, 401, p);
    });
});

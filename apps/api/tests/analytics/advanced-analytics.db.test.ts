/* Stage 3 (academics, finance, CSV exports) through the REAL repositories and use cases on real tenant schemas.
   Runs only when TEST_DATABASE_URL is set. Every expected number is worked out by hand next to the seed that produces it. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, skipReason, TestSchool } from "../helpers/test-database";
import { AnalyticsEntitlementsService } from "../../src/modules/analytics/services/analytics-entitlements.service";
import { AnalyticsAccessService, AnalyticsArea } from "../../src/modules/analytics/services/analytics-access.service";
import { AnalyticsPeriodService } from "../../src/modules/analytics/services/analytics-period.service";
import { SchoolTimeZoneService } from "../../src/modules/analytics/services/school-timezone.service";
import { AnalyticsAcademicsQuery, AnalyticsExportQuery, AnalyticsFinanceQuery } from "../../src/modules/analytics/dtos/analytics.dto";
import { fakeEntitlements, STANDARD_PLAN, staff } from "./helpers";
import { Access, Scope } from "../../src/foundation/access.service";

const NOW = Date.parse("2026-10-05T12:00:00Z");
const SEPT = { from: "2026-09-01", to: "2026-10-01" };
type Plan = Record<string, { bool?: boolean; limit?: number | null }>;

const zones = new SchoolTimeZoneService({ timezoneHistoryRepository: {
    list: async () => [], currentZone: async () => ({ timezone: "Africa/Lagos", createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined } });

describe("advanced school analytics (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let a: TestSchool, empty: TestSchool;
    const ids = { main: "", north: "", jss1: "", jss2: "", term: "", oldTerm: "", math: "", english: "", csJ1Math: "", csJ1Eng: "", csJ2Math: "", sheetJ2Math: "", jss2Teacher: "s2" };
    const audit: Array<Record<string, any>> = [];

    const db = () => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
    const build = (plan: Plan = STANDARD_PLAN) => {
        const m = (p: string) => require(`../../src/modules/analytics/${p}`);
        const readRepo = new (m("repositories/analytics-read.repository.impl").AnalyticsReadRepositoryImpl)();
        const period = new AnalyticsPeriodService({ schoolTimeZoneService: zones });
        const school = new (m("usecases/school-analytics.usecases").SchoolAnalyticsUseCases)({ analyticsReadRepository: readRepo, analyticsPeriodService: period });
        const academics = new (m("usecases/academics-analytics.usecase").AcademicsAnalyticsUseCase)({ analyticsAcademicsRepository: new (m("repositories/analytics-academics.repository.impl").AnalyticsAcademicsRepositoryImpl)(), analyticsReadRepository: readRepo, schoolTimeZoneService: zones });
        const finance = new (m("usecases/finance-analytics.usecase").FinanceAnalyticsUseCase)({ analyticsFinanceRepository: new (m("repositories/analytics-finance.repository.impl").AnalyticsFinanceRepositoryImpl)(), analyticsPeriodService: period });
        const gate = new AnalyticsAccessService({ analyticsEntitlementsService: new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(plan) }) });
        const exporter = new (m("usecases/analytics-export.usecase").AnalyticsExportUseCase)({ schoolAnalyticsUseCases: school, academicsAnalyticsUseCase: academics, financeAnalyticsUseCase: finance, analyticsAccessService: gate, schoolTimeZoneService: zones, auditService: { log: async (p: Record<string, any>) => { audit.push(p); } } });
        return { school, academics, finance, gate, exporter };
    };
    const perms = (analytics: Scope, mod: Scope, extra: Record<string, Scope> = {}): Record<string, Scope> => ({ "analytics.view": analytics, "grades.view": mod, "attendance.view": mod, "students.view": mod, "enrolment.view": mod, "staff.view": mod, ...extra });
    const run = async <T>(school: TestSchool, fn: () => Promise<T>): Promise<T> => school.run(fn);
    const academicsOf = async (school: TestSchool, access: Access, query: Record<string, unknown> = {}, plan?: Plan) => {
        const b = build(plan); return run(school, async () => b.academics.execute(access, await b.gate.authorize(access, school.schoolId, "academics"), query, NOW));
    };
    const financeOf = async (school: TestSchool, access: Access, query: Record<string, unknown> = SEPT, plan?: Plan) => {
        const b = build(plan); return run(school, async () => b.finance.execute(access, await b.gate.authorize(access, school.schoolId, "finance"), query, NOW));
    };
    const exportOf = async (school: TestSchool, access: Access, key: string, query: Record<string, unknown> = SEPT, plan?: Plan) => {
        const b = build(plan); return run(school, async () => b.exporter.execute(access, await b.gate.authorize(access, school.schoolId, "export"), key, query, { ipAddress: "10.0.0.1" }, NOW));
    };
    const code = async (p: Promise<unknown>) => { try { await p; return "none"; } catch (e) { return (e as { code?: string }).code ?? "other"; } };
    const teacher = (entityId: string) => new Access("school", "user-t", "m-t", "STAFF", entityId, new Set(), false, new Map(Object.entries(perms("ASSIGNED", "ASSIGNED"))) as never, new Set([ids.main]));
    const admin = () => staff(perms("ALL", "ALL", { "analytics.finance.view": "ALL", "analytics.export": "ALL", "fees.reports.view": "ALL" }));
    const branchPerson = (branch: string) => staff(perms("BRANCH", "BRANCH"), [branch]);

    const SCALE = [{ minScore: 70, grade: "A", remark: "Excellent", isPass: true }, { minScore: 40, grade: "C", remark: "Fair", isPass: true }, { minScore: 0, grade: "F", remark: "Fail", isPass: false }];
    const COMPONENTS = [{ position: 1, name: "CA", max: 40 }, { position: 2, name: "Exam", max: 60 }];

    before(async () => {
        a = await createTestSchool(); empty = await createTestSchool();
        await a.run(async () => {
            const d = db(); const { mainBranchId } = require("../helpers/test-database");
            ids.main = await mainBranchId(d);
            ids.north = (await d.branch.create({ data: { name: "North Campus", code: "NORTH" } })).id;
            const oldSession = await d.session.create({ data: { name: "2025/2026", startDate: new Date("2025-09-01"), endDate: new Date("2026-07-20") } });
            ids.oldTerm = (await d.term.create({ data: { sessionId: oldSession.id, name: "third", startDate: new Date("2026-04-20"), endDate: new Date("2026-07-20") } })).id;
            const session = await d.session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-20"), isCurrent: true } });
            ids.term = (await d.term.create({ data: { sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-20"), isCurrent: true } })).id;

            for (const [id, first] of [["s1", "One"], ["s2", "Two"]]) await d.staff.create({ data: { id, firstName: first, lastName: "T" } });
            ids.jss1 = (await d.class.create({ data: { name: "JSS1", branchId: ids.main, classTeacherId: "s1" } })).id;
            ids.jss2 = (await d.class.create({ data: { name: "JSS2", branchId: ids.north } })).id;
            ids.math = (await d.subject.create({ data: { name: "Mathematics" } })).id;
            ids.english = (await d.subject.create({ data: { name: "English" } })).id;

            // class-subjects this term: JSS1 Maths (taught by s1), JSS1 English (s2), JSS2 Maths (s2); and JSS1 Maths last term
            const cs = async (classId: string, subjectId: string, staffId: string, termId: string) => (await d.classSubject.create({ data: { classId, subjectId, staffId, termId } })).id;
            ids.csJ1Math = await cs(ids.jss1, ids.math, "s1", ids.term); ids.csJ1Eng = await cs(ids.jss1, ids.english, "s2", ids.term); ids.csJ2Math = await cs(ids.jss2, ids.math, "s2", ids.term);
            const csOld = await cs(ids.jss1, ids.math, "s1", ids.oldTerm);
            const sheet = async (classSubjectId: string, status: string) => (await d.resultSheet.create({ data: { classSubjectId, status, components: COMPONENTS, ...(status === "draft" ? {} : { scale: SCALE }) } })).id;
            const shJ1Math = await sheet(ids.csJ1Math, "published"), shJ1Eng = await sheet(ids.csJ1Eng, "draft"); ids.sheetJ2Math = await sheet(ids.csJ2Math, "locked"); const shOld = await sheet(csOld, "published");

            for (const id of ["a1", "a2", "a3", "a4"]) await d.student.create({ data: { id, firstName: id, lastName: "S", branchId: ids.main } });
            for (const id of ["n1", "n2"]) await d.student.create({ data: { id, firstName: id, lastName: "S", branchId: ids.north } });
            const grade = (studentId: string, termId: string, classSubjectId: string, sheetId: string, total: number | null, letter: string | null, published: boolean) =>
                d.grade.create({ data: { studentId, termId, classSubjectId, sheetId, total, grade: letter, isPublished: published } });
            // JSS1 Maths (published): 80 A, 60 C, 30 F, and one with no total (left out). Average 56.67, pass 2 of 3.
            await grade("a1", ids.term, ids.csJ1Math, shJ1Math, 80, "A", true); await grade("a2", ids.term, ids.csJ1Math, shJ1Math, 60, "C", true);
            await grade("a3", ids.term, ids.csJ1Math, shJ1Math, 30, "F", true); await grade("a4", ids.term, ids.csJ1Math, shJ1Math, null, null, true);
            // JSS2 Maths (LOCKED counts as published): 90 A, 50 C. Average 70, pass 2 of 2.
            await grade("n1", ids.term, ids.csJ2Math, ids.sheetJ2Math, 90, "A", true); await grade("n2", ids.term, ids.csJ2Math, ids.sheetJ2Math, 50, "C", true);
            // JSS1 English is a DRAFT sheet: its results must be in no figure.
            await grade("a1", ids.term, ids.csJ1Eng, shJ1Eng, 100, "A", false);
            // last term, JSS1 Maths: 50 C
            await grade("a1", ids.oldTerm, csOld, shOld, 50, "C", true);

            // ── finance ──
            const acct = (await d.ledgerAccount.create({ data: { code: "1010", name: "Bank", type: "ASSET", isMoneyAccount: true } })).id;
            const period = (await d.financePeriod.create({ data: { name: "2026", startDate: new Date("2026-01-01"), endDate: new Date("2026-12-31") } })).id;
            let n = 0;
            const other = (await d.ledgerAccount.create({ data: { code: "1200", name: "Fees receivable", type: "ASSET" } })).id;
            // The ledger enforces double entry: every journal needs two balanced lines (the amounts here are not what analytics reads).
            const journal = async (entryDate: string, sourceType: string, extra: Record<string, unknown> = {}, amount = 1n) => {
                const id = (await d.journalEntry.create({ data: {
                    number: `J-${++n}`, entryDate: new Date(`${entryDate}T00:00:00Z`), periodId: period, description: "t", sourceType, purpose: "T", idempotencyKey: `k-${n}`, totalKobo: amount, ...extra,
                    lines: { create: [{ lineNumber: 1, ledgerAccountId: acct, debitKobo: amount }, { lineNumber: 2, ledgerAccountId: other, creditKobo: amount }] } } })).id;
                return id;
            };
            const invoice = (id: string, studentId: string, status: string, issue: string | null, total: number, paid: number) => d.feeInvoice.create({ data: {
                id, studentId, status, ...(status !== "draft" ? { invoiceNumber: `INV-${id}` } : {}), ...(status === "void" ? { voidedAt: new Date("2026-09-06T00:00:00Z"), voidReason: "t" } : {}), issueDate: issue ? new Date(`${issue}T00:00:00Z`) : null, totalKobo: BigInt(total), subtotalKobo: BigInt(total), paidKobo: BigInt(paid), balanceKobo: BigInt(total - paid) } });
            await invoice("i1", "a1", "paid", "2026-09-02", 100000, 100000); await invoice("i2", "a2", "partial", "2026-09-10", 200000, 50000);
            await invoice("i3", "a3", "unpaid", "2026-09-15", 300000, 0); await invoice("i4", "a1", "waived", "2026-09-20", 80000, 0);
            await invoice("i5", "a2", "draft", null, 999999, 0); await invoice("i6", "a3", "void", "2026-09-05", 777777, 0);
            await invoice("i7", "a1", "paid", "2026-08-20", 40000, 40000);
            // The payments module's own shapes: confirmation is a PAYMENT / CONFIRM journal; Payment.journalId points at it.
            const pay = async (id: string, method: string, amount: number, status: string, entry: string | null, allocs: Array<[string | null, string, number, boolean?]> = [], paidAt: string | null = entry) => {
                const journalId = entry ? await journal(entry, "PAYMENT", { purpose: "CONFIRM", sourceId: id }, BigInt(amount)) : null;
                await d.payment.create({ data: { id, method, amountKobo: BigInt(amount), accountId: acct, status, journalId, paidAt: paidAt ? new Date(`${paidAt}T00:00:00Z`) : null } });
                for (const [invoiceId, studentId, amt, reversed] of allocs) await d.paymentAllocation.create({ data: { paymentId: id, invoiceId, studentId, amountKobo: BigInt(amt), ...(reversed ? { reversedAt: new Date("2026-09-25T10:00:00Z") } : {}) } });
                return journalId;
            };
            await pay("p1", "cash", 100000, "CONFIRMED", "2026-09-03", [["i1", "a1", 100000]]);
            await pay("p2", "paystack", 70000, "CONFIRMED", "2026-09-11", [["i2", "a2", 50000], [null, "a2", 20000]]);       // 20,000 of it is advance credit
            await pay("p3", "bank_transfer", 500000, "PENDING", null); await pay("p4", "paystack", 100, "FAILED", null);       // never counted
            await pay("p5", "cash", 30000, "REVERSED", "2026-09-05", [["i3", "a3", 30000, true]]);
            // How the payments module reverses (payment-reverse.usecase.ts): a NEW journal, sourceType PAYMENT, purpose REVERSE, sourceId = the payment;
            // the original journal is never edited and there is NO reversalOfId. Posted 25 Sept.
            await journal("2026-09-25", "PAYMENT", { purpose: "REVERSE", sourceId: "p5" }, 30000n);
            // A ledger-level reversal of a payment's own journal (finance.journals.reverse): sourceType REVERSAL + reversalOfId. Posted 27 Sept; the payment row stays CONFIRMED.
            const j9 = await pay("p9", "paystack", 20000, "CONFIRMED", "2026-09-08", []);
            await journal("2026-09-27", "REVERSAL", { purpose: "REVERSE", reversalOfId: j9, sourceId: j9 }, 20000n);
            // paidAt is NOT the basis: this payment's journal is dated 2 Sept although its paidAt says 20 Sept (and p11 the other way round).
            await pay("p10", "cash", 5000, "CONFIRMED", "2026-09-02", [], "2026-09-20");
            await pay("p11", "cash", 7000, "CONFIRMED", "2026-10-03", [], "2026-09-15");                                         // paidAt in range, journal after the range: out
            await pay("p6", "cash", 40000, "CONFIRMED", "2026-08-25", [["i7", "a1", 40000]]);                                    // August
            await pay("p7", "cash", 50000, "CONFIRMED", "2026-10-01", []);                                                      // exactly the end of the range: out
            await pay("p8", "cash", 10000, "CONFIRMED", "2026-09-01", [[null, "a4", 10000]]);                                   // first day of the range: in
            const rj = await journal("2026-09-28", "REFUND", { purpose: "PAY" }, 10000n);
            await d.refund.create({ data: { paymentId: "p1", amountKobo: 10000n, reason: "x", status: "PAID", requestedById: "u", journalId: rj, paidAt: new Date("2026-09-28T00:00:00Z") } });
            await d.refund.create({ data: { paymentId: "p1", amountKobo: 5000n, reason: "y", status: "REQUESTED", requestedById: "u" } });   // not paid: never counted
        });
    });
    after(async () => { await a.drop(); await empty.drop(); });

    // ── academics ─────────────────────────────────────────────────────────
    it("academics: counts published AND locked sheets only; drafts and rows with no total are in no figure", async () => {
        const r = await academicsOf(a, admin());
        // JSS1 Maths 80+60+30 = 170 over 3; JSS2 Maths (locked) 90+50 = 140 over 2. The draft English sheet (100) and the row with no total are left out.
        assert.equal(r.overall!.gradedCount.value, 5);
        assert.equal(r.overall!.average.value, 62);
        assert.equal(r.overall!.passRate.value, 80);                 // A, C pass; F fails: 4 of 5
        assert.equal(r.overall!.sheetsNotPublished, 1);
        assert.ok(r.dataQuality.some((n: any) => n.code === "ACADEMICS_UNPUBLISHED_SHEETS_EXCLUDED" && n.details.count === 1));
        assert.equal(r.term!.name, "first");
    });

    it("academics: compares classes and subjects", async () => {
        const r = await academicsOf(a, admin());
        assert.deepEqual(r.byClass.map((x: any) => [x.name, x.average.value, x.passRate.value, x.gradedCount, x.branch?.name]), [["JSS1", 56.67, 66.7, 3, "Main"], ["JSS2", 70, 100, 2, "North Campus"]]);
        assert.deepEqual(r.bySubject.map((x: any) => [x.name, x.average.value, x.passRate.value, x.gradedCount]), [["Mathematics", 62, 80, 5]]);     // English has only a draft: no row
    });

    it("academics: the trend across terms and the previous term's own figures", async () => {
        const r = await academicsOf(a, admin());
        assert.deepEqual(r.trend.map((t: any) => [t.term.name, t.average.value, t.gradedCount]), [["third", 50, 1], ["first", 62, 5]]);
        const old = await academicsOf(a, admin(), { termId: ids.oldTerm });
        assert.equal(old.overall!.average.value, 50);
    });

    it("A3 a branch person sees only their branch's classes and cannot ask for another", async () => {
        const r = await academicsOf(a, branchPerson(ids.main));
        assert.deepEqual(r.byClass.map((x: any) => x.name), ["JSS1"]);
        assert.equal(r.overall!.average.value, 56.67);
        assert.equal(await code(academicsOf(a, branchPerson(ids.main), { branchId: ids.north })), "ANALYTICS_BRANCH_FORBIDDEN");
    });

    it("A5/A6 a teacher sees only subjects they teach and classes they lead; another teacher sees theirs", async () => {
        const s1 = await academicsOf(a, teacher("s1"));            // teaches JSS1 Maths and leads JSS1 (so also sees its English draft: excluded)
        assert.deepEqual(s1.byClass.map((x: any) => x.name), ["JSS1"]);
        assert.equal(s1.overall!.gradedCount.value, 3);
        const s2 = await academicsOf(a, teacher("s2"));            // teaches JSS1 English (draft) and JSS2 Maths (locked)
        assert.deepEqual(s2.byClass.map((x: any) => x.name), ["JSS2"]);
        assert.equal(s2.overall!.average.value, 70);
        assert.equal(s2.overall!.sheetsNotPublished, 1);            // the English draft is theirs, and unpublished
        assert.equal(await code(academicsOf(a, teacher("s1"), { branchId: ids.main })), "ANALYTICS_BRANCH_FORBIDDEN");
    });

    it("academics: class and subject filters narrow within scope", async () => {
        assert.equal((await academicsOf(a, admin(), { classId: ids.jss2 })).overall!.average.value, 70);
        const english = await academicsOf(a, admin(), { subjectId: ids.english });
        assert.equal(english.overall!.average.value, null);           // only a draft exists: unavailable, not zero
        assert.equal(english.overall!.average.available, false);
        assert.equal(english.overall!.gradedCount.value, 0);
    });

    it("academics: a sheet that is reopened leaves the figures at once (live), and returns when republished", async () => {
        await a.run(async () => { await db().resultSheet.update({ where: { id: ids.sheetJ2Math }, data: { status: "draft" } }); await db().grade.updateMany({ where: { sheetId: ids.sheetJ2Math }, data: { isPublished: false } }); });
        try { assert.equal((await academicsOf(a, admin())).overall!.gradedCount.value, 3); }
        finally { await a.run(async () => { await db().resultSheet.update({ where: { id: ids.sheetJ2Math }, data: { status: "locked" } }); await db().grade.updateMany({ where: { sheetId: ids.sheetJ2Math }, data: { isPublished: true } }); }); }
        assert.equal((await academicsOf(a, admin())).overall!.gradedCount.value, 5);
    });

    it("E5 a term older than the plan's history is refused, and trend terms beyond it are hidden with a note", async () => {
        const short = { ...STANDARD_PLAN, "analytics.lookback_days": { limit: 30 } };
        assert.equal(await code(academicsOf(a, admin(), { termId: ids.oldTerm }, short)), "ANALYTICS_LOOKBACK_EXCEEDED");
        const mid = { ...STANDARD_PLAN, "analytics.lookback_days": { limit: 40 } };           // earliest 2026-08-26: the old term (ended 20 July) is hidden
        const r = await academicsOf(a, admin(), {}, mid);
        assert.deepEqual(r.trend.map((t: any) => t.term.name), ["first"]);
        assert.ok(r.dataQuality.some((n: any) => n.code === "ACADEMICS_TREND_LIMITED_BY_PLAN"));
    });

    it("academics: needs the grades permission as well; an unknown term is not found; no current term is a valid empty answer", async () => {
        assert.equal(await code(academicsOf(a, staff({ "analytics.view": "ALL" }))), "PERMISSION_DENIED");
        assert.equal(await code(academicsOf(a, admin(), { termId: "00000000-0000-4000-8000-000000000000" })), "NOT_FOUND");
        const r = await academicsOf(empty, admin());
        assert.equal(r.term, null);
        assert.deepEqual(r.byClass, []);
    });

    it("A1 another school sees none of it", async () => {
        const r = await academicsOf(empty, admin());
        assert.equal(r.overall, null);
    });

    // ── finance ───────────────────────────────────────────────────────────
    it("finance: invoiced counts issued invoices by issue date; draft and void never count; waived is shown apart", async () => {
        const r = await financeOf(a, admin());
        assert.equal(r.invoiced.totalKobo, "600000");                 // i1 + i2 + i3
        assert.equal(r.invoiced.count, 3);
        assert.deepEqual(r.invoiced.byStatus, { unpaid: { count: 1, totalKobo: "300000" }, partial: { count: 1, totalKobo: "200000" }, paid: { count: 1, totalKobo: "100000" }, waived: { count: 1, totalKobo: "80000" } });
        assert.deepEqual(r.invoiced.byType, { TERM_FEES: { count: 3, totalKobo: "600000" } });
    });

    it("finance: received is payments on their JOURNAL date; pending, failed, paidAt-only and the day after the range are never counted", async () => {
        const r = await financeOf(a, admin());
        // p1 100,000 (3 Sept) + p2 70,000 (11 Sept) + p5 30,000 (5 Sept, reversed later) + p8 10,000 (1 Sept, the first day) + p9 20,000 (8 Sept)
        // + p10 5,000 (journal 2 Sept although paidAt says 20 Sept). Not p3 pending, p4 failed, p6 August, p7 on 1 Oct (the exclusive end),
        // nor p11 (paidAt in September but its journal is dated 3 Oct).
        assert.equal(r.received.grossKobo, "235000");
        assert.equal(r.received.paymentCount, 6);
        assert.deepEqual(r.received.byMethod, { cash: { count: 4, receivedKobo: "145000" }, paystack: { count: 2, receivedKobo: "90000" } });
    });

    it("finance: reversals (the payments module's reversal journal AND a ledger reversal of the payment's journal) and refunds are taken off on the day they are posted", async () => {
        const r = await financeOf(a, admin());
        // p5 reversed by the payments module: PAYMENT/REVERSE journal on 25 Sept, no reversalOfId (30,000). p9's own journal reversed in the ledger on 27 Sept (20,000).
        assert.deepEqual(r.reversals, { totalKobo: "50000", count: 2 });
        assert.deepEqual(r.refunds, { totalKobo: "10000", count: 1 });            // paid 28 Sept; the requested 5,000 refund is not counted
        assert.equal(r.netReceivedKobo, "175000");                                // 235,000 - 50,000 - 10,000
        // The closed month is not rewritten: viewed for August the reversals do not appear there, and September's are not moved back.
        const aug = await financeOf(a, admin(), { from: "2026-08-01", to: "2026-09-01" });
        assert.equal(aug.received.grossKobo, "40000");
        assert.deepEqual(aug.reversals, { totalKobo: "0", count: 0 });
        // A reversal is counted in the period it is POSTED even when the payment it undoes is outside the period.
        const late = await financeOf(a, admin(), { from: "2026-09-25", to: "2026-10-01" });
        assert.deepEqual([late.received.grossKobo, late.reversals.totalKobo, late.refunds.totalKobo, late.netReceivedKobo], ["0", "50000", "10000", "-60000"]);
    });

    it("finance: outstanding is the open balance right now, and the collection rate is of what was invoiced in the period", async () => {
        const r = await financeOf(a, admin());
        assert.deepEqual([r.outstanding.balanceKobo, r.outstanding.invoiceCount], ["450000", 2]);   // i2 150,000 + i3 300,000
        // invoiced in September 600,000; paid against it by active allocations of confirmed payments: i1 100,000 + i2 50,000 (p5's allocation is reversed)
        assert.deepEqual([r.collectionRate.value, r.collectionRate.invoicedKobo, r.collectionRate.collectedKobo], [25, "600000", "150000"]);
    });

    it("finance: weekly series tiles the period and sums to the totals", async () => {
        const r = await financeOf(a, admin(), { ...SEPT, granularity: "week" });
        const pts = r.series!.segments[0].points;
        const by = (k: string) => pts.find((p: any) => p.key === k);
        assert.equal(by("2026-08-31").receivedKobo, "145000");          // 1 Sept (p8) + 2 Sept (p10) + 3 Sept (p1) + 5 Sept (p5)
        assert.equal(by("2026-09-07").receivedKobo, "90000");           // 8 Sept (p9) + 11 Sept (p2)
        assert.equal(by("2026-09-21").reversedKobo, "50000");           // 25 Sept (30,000) + 27 Sept (20,000)
        assert.equal(by("2026-09-28").refundedKobo, "10000");           // 28 Sept
        assert.equal(pts.reduce((s: bigint, p: any) => s + BigInt(p.netReceivedKobo), 0n).toString(), r.netReceivedKobo);
    });

    it("finance: states what a day means (accounting date) so the online-payment caveat is never hidden", async () => {
        const r = await financeOf(a, admin());
        assert.equal(r.dateBasis, "journal_entry_date");
        assert.ok(r.dataQuality.some((n: any) => n.code === "FINANCE_DATE_BASIS"));
    });

    it("A7 finance needs analytics.finance.view AND fees.reports.view, both school-wide", async () => {
        assert.equal(await code(financeOf(a, staff(perms("ALL", "ALL", { "analytics.finance.view": "ALL" })))), "PERMISSION_DENIED");     // no fees.reports.view
        assert.equal(await code(financeOf(a, staff(perms("ALL", "ALL", { "fees.reports.view": "ALL" })))), "PERMISSION_DENIED");            // no analytics.finance.view
        const branchFinance = staff({ "analytics.finance.view": "BRANCH", "fees.reports.view": "ALL" }, [ids.main]);
        assert.equal(await code(financeOf(a, branchFinance)), "PERMISSION_DENIED");                                                           // no branch finance in v1
        const noPlan = { "analytics.basic": { bool: true }, "analytics.lookback_days": { limit: 90 }, "analytics.max_date_range_days": { limit: 31 }, "modules.fees": { bool: true } };
        assert.equal(await code(financeOf(a, admin(), SEPT, noPlan)), "FEATURE_NOT_AVAILABLE");
    });

    it("finance: a branch filter is refused, not ignored", () => {
        assert.throws(() => AnalyticsFinanceQuery.parse({ ...SEPT, branchId: "00000000-0000-4000-8000-000000000000" }));
    });

    it("finance: an empty school is a valid answer of zeros with no rate", async () => {
        const r = await financeOf(empty, admin());
        assert.deepEqual([r.invoiced.totalKobo, r.received.grossKobo, r.netReceivedKobo, r.outstanding.balanceKobo], ["0", "0", "0", "0"]);
        assert.equal(r.collectionRate.value, null);
        assert.equal(r.collectionRate.available, false);
    });

    it("finance: plan limits apply before any query (a 40-day range on a 31-day plan)", async () => {
        const starterRange = { ...STANDARD_PLAN, "analytics.max_date_range_days": { limit: 31 } };
        assert.equal(await code(financeOf(a, admin(), { from: "2026-08-20", to: "2026-09-30" }, starterRange)), "ANALYTICS_RANGE_TOO_LARGE");
    });

    // ── exports ───────────────────────────────────────────────────────────
    it("export: a finance export is the report's table as CSV, with money in naira and a BOM", async () => {
        const r = await exportOf(a, admin(), "finance-summary");
        assert.equal(r.csv.charCodeAt(0), 0xFEFF);
        const lines = r.csv.slice(1).trim().split("\r\n");
        assert.equal(lines[0], "Measure,Amount (NGN),Percent");
        assert.ok(lines.includes("Invoiced,6000.00,"));
        assert.ok(lines.includes("Received,2350.00,"));
        assert.ok(lines.includes("Net received,1750.00,"));
        assert.ok(lines.includes("Collection rate,,25"));
        assert.equal(r.rowCount, 7);
        assert.match(r.filename, /^analytics-finance-summary-2026-09-01_2026-10-01\.csv$/);
    });

    it("export: a trend export defaults to monthly and writes one row per period", async () => {
        const r = await exportOf(a, admin(), "attendance-trend", { from: "2026-08-01", to: "2026-10-01" });
        assert.equal(r.rowCount, 2);                                    // August and September
        assert.match(r.csv, /Time zone,Period,From,To \(exclusive\),Attendance rate \(%\)/);
    });

    it("export: every export is audit-logged with who, what, filters, period, zone and row count", async () => {
        audit.length = 0;
        await exportOf(a, admin(), "academics-by-class");
        assert.equal(audit.length, 1);
        assert.equal(audit[0].action, "analytics.exported");
        assert.equal(audit[0].userId, "user-1");
        assert.equal(audit[0].newValue.key, "academics-by-class");
        assert.equal(audit[0].newValue.rows, 2);
        assert.equal(audit[0].newValue.scope, "ALL");
        assert.equal(audit[0].ipAddress, "10.0.0.1");
        assert.ok(audit[0].newValue.generatedAt);
    });

    it("E11 export needs analytics.export, the plan's export entitlement, AND the report's own access", async () => {
        assert.equal(await code(exportOf(a, staff(perms("ALL", "ALL", { "fees.reports.view": "ALL", "analytics.finance.view": "ALL" })), "finance-summary")), "PERMISSION_DENIED");      // no analytics.export
        const noExports = { ...STANDARD_PLAN, "analytics.exports": { bool: false } };
        assert.equal(await code(exportOf(a, admin(), "finance-summary", SEPT, noExports)), "FEATURE_NOT_AVAILABLE");
        // export permission alone does not open finance data: the finance report's own permission is still required
        assert.equal(await code(exportOf(a, staff(perms("ALL", "ALL", { "analytics.export": "ALL" })), "finance-summary")), "PERMISSION_DENIED");
        assert.equal(await code(exportOf(a, admin(), "no-such-export")), "NOT_FOUND");
    });

    it("E12 more rows than the plan's export limit is refused, never cut short", async () => {
        const tiny = { ...STANDARD_PLAN, "analytics.max_export_rows": { limit: 1 } };
        assert.equal(await code(exportOf(a, admin(), "finance-summary", SEPT, tiny)), "ANALYTICS_EXPORT_ROWS_EXCEEDED");
        const none = { ...STANDARD_PLAN, "analytics.max_export_rows": { limit: 0 } };
        assert.equal(await code(exportOf(a, admin(), "finance-summary", SEPT, none)), "ANALYTICS_EXPORT_ROWS_EXCEEDED");
        const unlimited = { ...STANDARD_PLAN, "analytics.max_export_rows": { limit: null } };
        assert.equal((await exportOf(a, admin(), "finance-summary", SEPT, unlimited)).rowCount, 7);
    });

    it("exports follow the same date and scope limits as the screen", async () => {
        assert.equal(await code(exportOf(a, admin(), "attendance-trend", { from: "2026-06-01", to: "2026-10-01" }, { ...STANDARD_PLAN, "analytics.max_date_range_days": { limit: 31 } })), "ANALYTICS_RANGE_TOO_LARGE");
        const branch = await exportOf(a, staff(perms("BRANCH", "BRANCH", { "analytics.export": "BRANCH", "attendance.view": "BRANCH" }), [ids.main]), "attendance-by-branch");
        assert.equal(branch.rowCount, 1);                                // their branch only
    });

    it("export: text cells that could run as spreadsheet formulas are defused", async () => {
        await a.run(async () => { await db().subject.create({ data: { id: "evil", name: "=HYPERLINK(\"http://x\")" } }); const cs = await db().classSubject.create({ data: { classId: ids.jss1, subjectId: "evil", staffId: "s1", termId: ids.term } });
            const sh = await db().resultSheet.create({ data: { classSubjectId: cs.id, status: "published", components: COMPONENTS, scale: SCALE } });
            await db().grade.create({ data: { studentId: "a2", termId: ids.term, classSubjectId: cs.id, sheetId: sh.id, total: 70, grade: "A", isPublished: true } }); });
        const r = await exportOf(a, admin(), "academics-by-subject");
        assert.ok(r.csv.includes("'=HYPERLINK"), r.csv);
        assert.ok(!/(^|\r\n)=HYPERLINK/.test(r.csv));
    });
});

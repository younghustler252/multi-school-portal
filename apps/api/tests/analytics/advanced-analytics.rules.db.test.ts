/* R5.1 Part 3: the rules that need their own data, through the REAL repositories and use cases on a real tenant schema.
   Runs only when TEST_DATABASE_URL is set. Expected numbers are worked out by hand next to the seed that produces them. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, TestSchool } from "../helpers/test-database";
import { AnalyticsEntitlementsService } from "../../src/modules/analytics/services/analytics-entitlements.service";
import { AnalyticsAccessService } from "../../src/modules/analytics/services/analytics-access.service";
import { AnalyticsPeriodService } from "../../src/modules/analytics/services/analytics-period.service";
import { SchoolTimeZoneService } from "../../src/modules/analytics/services/school-timezone.service";
import { fakeEntitlements, STANDARD_PLAN, staff } from "./helpers";

const NOW = Date.parse("2026-10-05T12:00:00Z");
const SEPT = { from: "2026-09-01", to: "2026-10-01" };
const zones = new SchoolTimeZoneService({ timezoneHistoryRepository: {
    list: async () => [], currentZone: async () => ({ timezone: "Africa/Lagos", createdAt: new Date("2026-01-01T00:00:00Z") }), recordChange: async () => undefined } });
const db = () => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
const m = (p: string) => require(`../../src/modules/analytics/${p}`);
const code = async (p: Promise<unknown>) => { try { await p; return "none"; } catch (e) { return (e as { code?: string }).code ?? "other"; } };
const everything = () => staff({ "analytics.view": "ALL", "grades.view": "ALL", "analytics.finance.view": "ALL", "fees.reports.view": "ALL", "analytics.export": "ALL" });

const build = () => {
    const readRepo = new (m("repositories/analytics-read.repository.impl").AnalyticsReadRepositoryImpl)();
    const academics = new (m("usecases/academics-analytics.usecase").AcademicsAnalyticsUseCase)({ analyticsAcademicsRepository: new (m("repositories/analytics-academics.repository.impl").AnalyticsAcademicsRepositoryImpl)(), analyticsReadRepository: readRepo, schoolTimeZoneService: zones });
    const finance = new (m("usecases/finance-analytics.usecase").FinanceAnalyticsUseCase)({ analyticsFinanceRepository: new (m("repositories/analytics-finance.repository.impl").AnalyticsFinanceRepositoryImpl)(), analyticsPeriodService: new AnalyticsPeriodService({ schoolTimeZoneService: zones }) });
    const gate = new AnalyticsAccessService({ analyticsEntitlementsService: new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(STANDARD_PLAN) }) });
    return { academics, finance, gate };
};

describe("Part 3 rules (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let s: TestSchool, blank: TestSchool;
    const ids = { term: "", prevTerm: "", c1: "", c2: "", math: "", eng: "" };

    const academicsOf = async (school: TestSchool, query: Record<string, unknown> = {}) => school.run(async () => { const b = build(); const g = everything(); return b.academics.execute(g, await b.gate.authorize(g, school.schoolId, "academics"), query, NOW); });
    const financeOf = async (school: TestSchool, query: Record<string, unknown> = SEPT) => school.run(async () => { const b = build(); const g = everything(); return b.finance.execute(g, await b.gate.authorize(g, school.schoolId, "finance"), query, NOW); });

    before(async () => {
        s = await createTestSchool(); blank = await createTestSchool();
        await s.run(async () => {
            const d = db(); const main = await mainBranchId(d);
            const session = await d.session.create({ data: { name: "2026/2027", startDate: new Date("2026-04-20"), endDate: new Date("2027-07-20"), isCurrent: true } });
            // two ADJACENT terms: the previous one ends on 31 Aug, the current one starts 1 Sept
            ids.prevTerm = (await d.term.create({ data: { sessionId: session.id, name: "second", startDate: new Date("2026-04-20"), endDate: new Date("2026-08-31") } })).id;
            ids.term = (await d.term.create({ data: { sessionId: session.id, name: "third", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-20"), isCurrent: true } })).id;
            await d.staff.create({ data: { id: "t1", firstName: "T", lastName: "One" } });
            ids.c1 = (await d.class.create({ data: { name: "SS1", branchId: main } })).id;
            ids.c2 = (await d.class.create({ data: { name: "SS2", branchId: main } })).id;      // a class with no results at all
            ids.math = (await d.subject.create({ data: { name: "Maths" } })).id; ids.eng = (await d.subject.create({ data: { name: "English" } })).id;
            for (const id of ["x1", "x2", "x3", "x4"]) await d.student.create({ data: { id, firstName: id, lastName: "S", branchId: main } });

            // The scale this school used WHEN IT PUBLISHED: a strict one where B (60-69) is a FAIL. Today's GradingConfig is different and must be ignored.
            const STRICT = [{ minScore: 70, grade: "A", remark: "Excellent", isPass: true }, { minScore: 60, grade: "B", remark: "Borderline", isPass: false }, { minScore: 0, grade: "F", remark: "Fail", isPass: false }];
            await d.gradingConfig.create({ data: { minScore: 60, maxScore: 69, grade: "B", remark: "Good (today's scale: a pass)", isDefault: true } });
            const cs = async (classId: string, subjectId: string, termId: string) => (await d.classSubject.create({ data: { classId, subjectId, staffId: "t1", termId } })).id;
            const sheet = async (classSubjectId: string, status: string, scale: unknown) => (await d.resultSheet.create({ data: { classSubjectId, status, components: [{ position: 1, name: "Exam", max: 100 }], scale } })).id;
            const grade = (studentId: string, termId: string, classSubjectId: string, sheetId: string, total: number, letter: string) => d.grade.create({ data: { studentId, termId, classSubjectId, sheetId, total, grade: letter, isPublished: true } });

            const csMath = await cs(ids.c1, ids.math, ids.term), shMath = await sheet(csMath, "published", STRICT);
            await grade("x1", ids.term, csMath, shMath, 80, "A"); await grade("x2", ids.term, csMath, shMath, 65, "B"); await grade("x3", ids.term, csMath, shMath, 20, "F");
            // English: a grade letter ("D") that its frozen scale does not contain: cannot be classed pass or fail
            const csEng = await cs(ids.c1, ids.eng, ids.term), shEng = await sheet(csEng, "locked", STRICT);
            await grade("x1", ids.term, csEng, shEng, 90, "A"); await grade("x4", ids.term, csEng, shEng, 45, "D");
            // The previous (adjacent) term has its own result that must never leak into the current term, nor the reverse
            const csPrev = await cs(ids.c1, ids.math, ids.prevTerm), shPrev = await sheet(csPrev, "published", STRICT);
            await grade("x1", ids.prevTerm, csPrev, shPrev, 100, "A");

            // ── finance: amounts beyond 2^53 and a month with payments but nothing invoiced ──
            const acct = (await d.ledgerAccount.create({ data: { code: "1010", name: "Bank", type: "ASSET", isMoneyAccount: true } })).id;
            const other = (await d.ledgerAccount.create({ data: { code: "1200", name: "Fees receivable", type: "ASSET" } })).id;
            const period = (await d.financePeriod.create({ data: { name: "2026", startDate: new Date("2026-01-01"), endDate: new Date("2026-12-31") } })).id;
            let n = 0;
            const BIG = 9_007_199_254_740_993n;                       // 2^53 + 1: a JavaScript number cannot hold it
            for (const [id, day] of [["big1", "2026-09-02"], ["big2", "2026-09-03"]]) {
                const jid = (await d.journalEntry.create({ data: { number: `J-${++n}`, entryDate: new Date(`${day}T00:00:00Z`), periodId: period, description: "t", sourceType: "PAYMENT", purpose: "CONFIRM", sourceId: id, idempotencyKey: `k-${n}`, totalKobo: BIG,
                    lines: { create: [{ lineNumber: 1, ledgerAccountId: acct, debitKobo: BIG }, { lineNumber: 2, ledgerAccountId: other, creditKobo: BIG }] } } })).id;
                await d.payment.create({ data: { id, method: "bank_transfer", amountKobo: BIG, accountId: acct, status: "CONFIRMED", journalId: jid, paidAt: new Date(`${day}T00:00:00Z`) } });
            }
        });
    });
    after(async () => { await s.drop(); await blank.drop(); });

    // ── academics ─────────────────────────────────────────────────────────
    it("pass and fail come from the scale FROZEN on each sheet, not today's grading configuration", async () => {
        const r = await academicsOf(s);
        // Maths (strict scale): A pass, B FAIL, F fail -> 1 of 3. Today's configuration calls B a pass; that must not matter.
        const maths = r.bySubject.find((x: any) => x.name === "Maths")!;
        assert.equal(maths.passRate.value, 33.3);
        assert.equal(maths.gradedCount, 3);
    });

    it("a grade that is not in the sheet's frozen scale is left out of the pass rate and reported, never guessed", async () => {
        const r = await academicsOf(s);
        const eng = r.bySubject.find((x: any) => x.name === "English")!;
        assert.equal(eng.gradedCount, 2);                  // both results count towards the average (90 + 45) / 2
        assert.equal(eng.average.value, 67.5);
        assert.equal(eng.passRate.value, 100);             // only the "A" could be classed: 1 of 1
        assert.ok(r.dataQuality.some((n: any) => n.code === "ACADEMICS_PASS_UNKNOWN" && n.details.count === 1));
        // overall: pass known for 4 of the 5 results (A, B, F in Maths + A in English); 2 of those 4 pass
        assert.equal(r.overall!.passRate.value, 50);
    });

    it("term boundaries: each term reports only its own results, even when the terms are adjacent", async () => {
        const cur = await academicsOf(s);
        assert.equal(cur.term!.name, "third");
        assert.equal(cur.overall!.gradedCount.value, 5);
        const prev = await academicsOf(s, { termId: ids.prevTerm });
        assert.equal(prev.term!.name, "second");
        assert.equal(prev.overall!.gradedCount.value, 1);
        assert.equal(prev.overall!.average.value, 100);
        // the trend lists both terms, oldest first, each with its own average
        assert.deepEqual(cur.trend.map((t: any) => [t.term.name, t.gradedCount]), [["second", 1], ["third", 5]]);
    });

    it("empty results are a valid answer: a class with no published results is absent, and filtering to it gives unavailable, not zero", async () => {
        const r = await academicsOf(s, { classId: ids.c2 });
        assert.deepEqual(r.byClass, []);
        assert.equal(r.overall!.gradedCount.value, 0);
        assert.equal(r.overall!.average.value, null);
        assert.equal(r.overall!.average.available, false);
        assert.equal(r.overall!.passRate.available, false);
        assert.equal(r.overall!.sheetsNotPublished, 0);
    });

    it("a school with no terms returns term: null (not an error) and an unknown term id is NOT_FOUND", async () => {
        const r = await academicsOf(blank);
        assert.equal(r.term, null); assert.deepEqual(r.trend, []);
        assert.equal(await code(academicsOf(s, { termId: "00000000-0000-4000-8000-000000000000" })), "NOT_FOUND");
    });

    // ── finance ───────────────────────────────────────────────────────────
    it("kobo arithmetic is exact beyond 2^53 (strings, BigInt in the database sums, never floating point)", async () => {
        const r = await financeOf(s);
        assert.equal(r.received.grossKobo, "18014398509481986");            // 2 x (2^53 + 1); a JS number would round this
        assert.equal(r.netReceivedKobo, "18014398509481986");
        assert.equal(r.received.byMethod.bank_transfer.receivedKobo, "18014398509481986");
        assert.notEqual(Number(r.received.grossKobo).toString(), r.received.grossKobo, "this amount is not representable as a JS number, so equality above proves string/BigInt arithmetic");
    });

    it("with payments but nothing invoiced the collection rate is unavailable with reason nothing_invoiced, not 0 and not an error", async () => {
        const r = await financeOf(s);
        assert.equal(r.invoiced.totalKobo, "0"); assert.equal(r.invoiced.count, 0);
        assert.deepEqual([r.collectionRate.value, r.collectionRate.available, r.collectionRate.reason], [null, false, "nothing_invoiced"]);
        assert.deepEqual([r.collectionRate.invoicedKobo, r.collectionRate.collectedKobo], ["0", "0"]);
    });

    it("a school with no finance data at all returns valid zeros", async () => {
        const r = await financeOf(blank);
        assert.deepEqual([r.invoiced.totalKobo, r.received.grossKobo, r.reversals.totalKobo, r.refunds.totalKobo, r.netReceivedKobo, r.outstanding.balanceKobo], ["0", "0", "0", "0", "0", "0"]);
        assert.deepEqual([r.reversals.count, r.refunds.count, r.received.paymentCount], [0, 0, 0]);
        assert.equal(r.dateBasis, "journal_entry_date");
    });
});

/* PR #127 review finding (P2): a confirmed payment keeps status CONFIRMED and its invoice allocation stays active when its journal is
   reversed in the LEDGER (sourceType REVERSAL, reversalOfId = the payment's journal). The collection rate must not count that money as
   collected, while the received / reversed journal-date totals still show both events on their own days. */
describe("collection rate excludes allocations of a payment whose journal was reversed in the ledger (PR #127 P2)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let s: TestSchool;
    const SEPT = { from: "2026-09-01", to: "2026-10-01" };
    const financeOf = async (query: Record<string, unknown>) => s.run(async () => { const b = build(); const g = everything(); return b.finance.execute(g, await b.gate.authorize(g, s.schoolId, "finance"), query, NOW); });

    before(async () => {
        s = await createTestSchool();
        await s.run(async () => {
            const d = db(); const main = await mainBranchId(d);
            await d.student.create({ data: { id: "l1", firstName: "L", lastName: "One", branchId: main } });
            // one invoice of 150,000, fully paid on paper by two allocations: lx 100,000 (later reversed in the ledger) and ly 50,000 (untouched)
            await d.feeInvoice.create({ data: { id: "li1", studentId: "l1", status: "paid", invoiceNumber: "INV-li1", issueDate: new Date("2026-09-02T00:00:00Z"), subtotalKobo: 150000n, totalKobo: 150000n, paidKobo: 150000n, balanceKobo: 0n } });
            const acct = (await d.ledgerAccount.create({ data: { code: "1010", name: "Bank", type: "ASSET", isMoneyAccount: true } })).id;
            const other = (await d.ledgerAccount.create({ data: { code: "1200", name: "Fees receivable", type: "ASSET" } })).id;
            const period = (await d.financePeriod.create({ data: { name: "2026", startDate: new Date("2026-01-01"), endDate: new Date("2026-12-31") } })).id;
            let n = 0;
            const journal = async (day: string, extra: Record<string, unknown>, amount: bigint) => (await d.journalEntry.create({ data: { number: `J-${++n}`, entryDate: new Date(`${day}T00:00:00Z`), periodId: period, description: "t", purpose: "T", idempotencyKey: `k-${n}`, totalKobo: amount,
                lines: { create: [{ lineNumber: 1, ledgerAccountId: acct, debitKobo: amount }, { lineNumber: 2, ledgerAccountId: other, creditKobo: amount }] }, ...extra } })).id;
            for (const [id, day, amount] of [["lx", "2026-09-02", 100000n], ["ly", "2026-09-04", 50000n]] as const) {
                const jid = await journal(day, { sourceType: "PAYMENT", purpose: "CONFIRM", sourceId: id }, amount);
                await d.payment.create({ data: { id, method: "cash", amountKobo: amount, accountId: acct, status: "CONFIRMED", journalId: jid, paidAt: new Date(`${day}T00:00:00Z`) } });
                await d.paymentAllocation.create({ data: { paymentId: id, invoiceId: "li1", studentId: "l1", amountKobo: amount } });          // active: reversedAt stays null
            }
            // the ledger reversal of lx's own journal, posted 20 Sept: lx stays CONFIRMED and its allocation stays active
            const lx = (await d.payment.findUnique({ where: { id: "lx" } }))!;
            await journal("2026-09-20", { sourceType: "REVERSAL", purpose: "REVERSE", reversalOfId: lx.journalId, sourceId: lx.journalId }, 100000n);
        });
    });
    after(async () => { await s.drop(); });

    it("the numerator leaves out the allocation of the ledger-reversed payment; the denominator is unchanged", async () => {
        const r = await financeOf(SEPT);
        assert.deepEqual([r.collectionRate.invoicedKobo, r.collectionRate.collectedKobo, r.collectionRate.value], ["150000", "50000", 33.3]);   // not 150,000 / 100%
    });

    it("received and reversed keep their own journal dates and the net is the books' figure", async () => {
        const r = await financeOf(SEPT);
        assert.deepEqual([r.received.grossKobo, r.received.paymentCount], ["150000", 2]);              // lx on 2 Sept and ly on 4 Sept, as booked
        assert.deepEqual([r.reversals.totalKobo, r.reversals.count], ["100000", 1]);                   // the ledger reversal on 20 Sept
        assert.equal(r.netReceivedKobo, "50000");
        // before the reversal date the books still show lx as received and not yet reversed ...
        const early = await financeOf({ from: "2026-09-01", to: "2026-09-15" });
        assert.deepEqual([early.received.grossKobo, early.reversals.totalKobo, early.netReceivedKobo], ["150000", "0", "150000"]);
        // ... while the collection rate is "paid against these invoices as of now", so it already leaves the reversed payment out
        assert.equal(early.collectionRate.collectedKobo, "50000");
    });
});

/* The finance queries read the journals the payments module writes. These guard against the two modules drifting apart: if the
   payments module changed how it posts a confirmation, a reversal or a refund payout, analytics would silently stop counting it. */
describe("finance analytics reads the journal shapes the payments module writes (drift guard)", () => {
    const src = (p: string) => readFileSync(join(__dirname, "../../src/modules", p), "utf8");
    it("payment confirmation posts sourceType PAYMENT, purpose CONFIRM", () => assert.match(src("payments/services/payment-confirmation.service.ts"), /sourceType:\s*"PAYMENT",\s*sourceId:\s*p\.id,\s*purpose:\s*"CONFIRM"/));
    it("payment reversal posts a NEW journal: sourceType PAYMENT, purpose REVERSE (it does not use the ledger's reversal link)", () => {
        const t = src("payments/usecases/payment-reverse.usecase.ts");
        assert.match(t, /sourceType:\s*"PAYMENT",\s*sourceId:\s*p\.id,\s*purpose:\s*"REVERSE"/);
        assert.doesNotMatch(t, /postingService\.reverse\(/);
    });
    it("a refund payout posts sourceType REFUND, purpose PAY", () => assert.match(src("payments/usecases/refund.usecases.ts"), /sourceType:\s*"REFUND",\s*sourceId:\s*r\.id,\s*purpose:\s*"PAY"/));
    it("the analytics queries name exactly those shapes", () => {
        const q = src("analytics/repositories/analytics-finance.repository.impl.ts");
        assert.match(q, /r\."sourceType" = 'PAYMENT' AND r\.purpose = 'REVERSE'/);
        assert.match(q, /r\."sourceType" = 'REVERSAL'/);
        assert.match(q, /FROM "Refund" f JOIN "JournalEntry" e ON e\.id = f\."journalId"/);
        assert.match(q, /FROM "Payment" p JOIN "JournalEntry" e ON e\.id = p\."journalId"/);
    });
});

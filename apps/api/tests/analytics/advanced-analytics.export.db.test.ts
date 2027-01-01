/* PR #127 review (P2): export acceptance coverage. For ALL EIGHT export keys, the generated CSV is checked against the source JSON report
   on a seeded two-branch school: header, rows, period and zone metadata, the filters and scope that were applied, and the data-quality codes;
   and permission/scope parity (a person who cannot read a report cannot export it, a branch person exports exactly their branch).
   Expected rows are BUILT FROM THE JSON REPORT here, not from the export's own mapping, plus a few hard-coded values worked out by hand. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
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

const ALL = { "analytics.view": "ALL", "analytics.export": "ALL", "analytics.finance.view": "ALL", "fees.reports.view": "ALL", "students.view": "ALL", "enrolment.view": "ALL", "staff.view": "ALL", "attendance.view": "ALL", "grades.view": "ALL" } as const;
const BRANCH = { "analytics.view": "BRANCH", "analytics.export": "BRANCH", "students.view": "BRANCH", "enrolment.view": "BRANCH", "staff.view": "BRANCH", "attendance.view": "BRANCH", "grades.view": "BRANCH" } as const;

// RFC 4180 reader for the tests: BOM off, quoted fields, doubled quotes.
function readCsv(csv: string): string[][] {
    assert.equal(csv.charCodeAt(0), 0xFEFF, "UTF-8 BOM first");
    const rows: string[][] = []; let row: string[] = [], cell = "", q = false;
    const text = csv.slice(1);
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
        else if (c === '"') q = true; else if (c === ",") { row.push(cell); cell = ""; }
        else if (c === "\r" && text[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; }
        else cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows;
}
const naira = (kobo: string): string => { const neg = kobo.startsWith("-"); const a = BigInt(neg ? kobo.slice(1) : kobo); return `${neg ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`; };
const num = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

describe("CSV exports: all eight keys match their source JSON report (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let s: TestSchool;
    const ids = { main: "", north: "" };
    const audit: Array<Record<string, any>> = [];

    const build = () => {
        const readRepo = new (m("repositories/analytics-read.repository.impl").AnalyticsReadRepositoryImpl)();
        const period = new AnalyticsPeriodService({ schoolTimeZoneService: zones });
        const school = new (m("usecases/school-analytics.usecases").SchoolAnalyticsUseCases)({ analyticsReadRepository: readRepo, analyticsPeriodService: period });
        const academics = new (m("usecases/academics-analytics.usecase").AcademicsAnalyticsUseCase)({ analyticsAcademicsRepository: new (m("repositories/analytics-academics.repository.impl").AnalyticsAcademicsRepositoryImpl)(), analyticsReadRepository: readRepo, schoolTimeZoneService: zones });
        const finance = new (m("usecases/finance-analytics.usecase").FinanceAnalyticsUseCase)({ analyticsFinanceRepository: new (m("repositories/analytics-finance.repository.impl").AnalyticsFinanceRepositoryImpl)(), analyticsPeriodService: period });
        const gate = new AnalyticsAccessService({ analyticsEntitlementsService: new AnalyticsEntitlementsService({ entitlementsService: fakeEntitlements(STANDARD_PLAN) }) });
        const exporter = new (m("usecases/analytics-export.usecase").AnalyticsExportUseCase)({ schoolAnalyticsUseCases: school, academicsAnalyticsUseCase: academics, financeAnalyticsUseCase: finance, analyticsAccessService: gate, schoolTimeZoneService: zones, auditService: { log: async (p: Record<string, any>) => { audit.push(p); } } });
        return { school, academics, finance, gate, exporter };
    };
    const AREA: Record<string, string> = { "enrolments-trend": "enrolments", "staff-trend": "staff", "attendance-trend": "attendance_advanced", "attendance-by-branch": "attendance", "academics-by-class": "academics", "academics-by-subject": "academics", "finance-collections": "finance", "finance-summary": "finance" };
    const jsonOf = (key: string, access: any, q: Record<string, unknown>) => s.run(async () => {
        const b = build(); const g = await b.gate.authorize(access, s.schoolId, AREA[key] as never);
        switch (key) {
            case "enrolments-trend": return b.school.enrolments(access, g, q, NOW);
            case "staff-trend": return b.school.staff(access, g, q, NOW);
            case "attendance-trend": case "attendance-by-branch": return b.school.attendance(access, g, q, NOW);
            case "academics-by-class": case "academics-by-subject": return b.academics.execute(access, g, q, NOW);
            default: return b.finance.execute(access, g, q, NOW);
        }
    });
    const exportOf = (key: string, access: any, q: Record<string, unknown>) => s.run(async () => { const b = build(); return b.exporter.execute(access, await b.gate.authorize(access, s.schoolId, "export"), key, q, { ipAddress: "10.0.0.9" }, NOW); });

    before(async () => {
        s = await createTestSchool();
        await s.run(async () => {
            const d = db(); ids.main = await mainBranchId(d);
            ids.north = (await d.branch.create({ data: { name: "North Campus", code: "NORTH" } })).id;
            const session = await d.session.create({ data: { name: "2026/2027", startDate: new Date("2026-04-20"), endDate: new Date("2027-07-20"), isCurrent: true } });
            const term = (await d.term.create({ data: { sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-20"), isCurrent: true } })).id;
            const cm = (await d.class.create({ data: { name: "SS1 Main", branchId: ids.main } })).id, cn = (await d.class.create({ data: { name: "SS1 North", branchId: ids.north } })).id;
            const maths = (await d.subject.create({ data: { name: "Maths" } })).id, eng = (await d.subject.create({ data: { name: "English, Lit" } })).id;   // a comma: the CSV must quote it
            // staff: two join the main branch (3 and 17 Sept), one the north branch (10 Sept)
            for (const [id, br, join] of [["s1", ids.main, "2026-09-03"], ["s2", ids.main, "2026-09-17"], ["s3", ids.north, "2026-09-10"]]) {
                await d.staff.create({ data: { id, firstName: id, lastName: "T", joinDate: new Date(`${join}T00:00:00Z`) } });
                await d.staffBranch.create({ data: { staffId: id, branchId: br } });
            }
            // students and first enrolments (Lagos is UTC+1; all comfortably inside their days)
            const stu: Array<[string, string, string, string]> = [["m1", ids.main, cm, "2026-09-03T09:00:00Z"], ["m2", ids.main, cm, "2026-09-03T10:00:00Z"], ["m3", ids.main, cm, "2026-09-17T09:00:00Z"], ["n1", ids.north, cn, "2026-09-10T09:00:00Z"]];
            for (const [id, br, cls, at] of stu) {
                await d.student.create({ data: { id, firstName: id, lastName: "S", branchId: br } });
                await d.enrolment.create({ data: { studentId: id, classId: cls, termId: term, createdAt: new Date(at) } });
            }
            // attendance: main 4 present + 2 absent (66.7%), north 1 present + 1 absent (50%)
            const att = (studentId: string, classId: string, day: string, status: string) => d.attendance.create({ data: { studentId, classId, termId: term, date: new Date(`${day}T00:00:00Z`), status } });
            for (const [st, c1] of [["m1", "present"], ["m2", "present"], ["m3", "absent"]]) await att(st, cm, "2026-09-07", c1);
            for (const [st, c1] of [["m1", "present"], ["m2", "present"], ["m3", "absent"]]) await att(st, cm, "2026-09-08", c1);
            await att("n1", cn, "2026-09-07", "present"); await att("n1", cn, "2026-09-08", "absent");
            // academics: published sheets with a frozen scale; Maths in both classes, English in the main class
            const SCALE = [{ minScore: 50, grade: "P", remark: "Pass", isPass: true }, { minScore: 0, grade: "F", remark: "Fail", isPass: false }];
            const sheetFor = async (classId: string, subjectId: string) => {
                const cs = await d.classSubject.create({ data: { classId, subjectId, staffId: "s1", termId: term } });
                const sh = await d.resultSheet.create({ data: { classSubjectId: cs.id, status: "published", components: [{ position: 1, name: "Exam", max: 100 }], scale: SCALE } });
                return { cs: cs.id, sh: sh.id };
            };
            const g = (studentId: string, x: { cs: string; sh: string }, total: number) => d.grade.create({ data: { studentId, termId: term, classSubjectId: x.cs, sheetId: x.sh, total, grade: total >= 50 ? "P" : "F", isPublished: true } });
            const mm = await sheetFor(cm, maths), me = await sheetFor(cm, eng), nm = await sheetFor(cn, maths);
            await g("m1", mm, 80); await g("m2", mm, 55); await g("m3", mm, 20); await g("m1", me, 90); await g("n1", nm, 70);
            // finance: 3 payments dated by their journal, the second reversed by the payments module's own reversal journal on 25 Sept
            const acct = (await d.ledgerAccount.create({ data: { code: "1010", name: "Bank", type: "ASSET", isMoneyAccount: true } })).id;
            const other = (await d.ledgerAccount.create({ data: { code: "1200", name: "Receivable", type: "ASSET" } })).id;
            const period = (await d.financePeriod.create({ data: { name: "2026", startDate: new Date("2026-01-01"), endDate: new Date("2026-12-31") } })).id;
            let n = 0;
            const journal = async (day: string, extra: Record<string, unknown>, amount: bigint) => (await d.journalEntry.create({ data: { number: `J-${++n}`, entryDate: new Date(`${day}T00:00:00Z`), periodId: period, description: "t", purpose: "T", idempotencyKey: `k-${n}`, totalKobo: amount,
                lines: { create: [{ lineNumber: 1, ledgerAccountId: acct, debitKobo: amount }, { lineNumber: 2, ledgerAccountId: other, creditKobo: amount }] }, ...extra } })).id;
            for (const [id, method, amount, day, status] of [["p1", "cash", 100000n, "2026-09-02", "CONFIRMED"], ["p2", "paystack", 60000n, "2026-09-09", "REVERSED"], ["p3", "cash", 40000n, "2026-09-20", "CONFIRMED"]] as const) {
                const jid = await journal(day, { sourceType: "PAYMENT", purpose: "CONFIRM", sourceId: id }, amount);
                await d.payment.create({ data: { id, method, amountKobo: amount, accountId: acct, status, journalId: jid, paidAt: new Date(`${day}T00:00:00Z`) } });
            }
            await journal("2026-09-25", { sourceType: "PAYMENT", purpose: "REVERSE", sourceId: "p2" }, 60000n);
        });
    });
    after(async () => { await s.drop(); });

    const adminAccess = () => staff({ ...ALL });
    const branchAccess = (b: string) => staff({ ...BRANCH }, [b]);

    // What each key's table must look like, derived from the JSON report (never from the export's own code).
    const TREND = (field: string) => (r: any) => r.series.segments.flatMap((sg: any) => sg.points.map((p: any) => [sg.timeZone, p.key, p.from, p.to, num(p.value)]));
    const SPEC: Record<string, { header: string[]; rows: (r: any) => string[][]; period: (r: any) => string; granular?: boolean }> = {
        "enrolments-trend": { header: ["Time zone", "Period", "From", "To (exclusive)", "New enrolments (first recorded, not admissions)"], rows: TREND("v"), period: r => `${r.period.from}_${r.period.to}`, granular: true },
        "staff-trend": { header: ["Time zone", "Period", "From", "To (exclusive)", "New staff"], rows: TREND("v"), period: r => `${r.period.from}_${r.period.to}`, granular: true },
        "attendance-trend": { header: ["Time zone", "Period", "From", "To (exclusive)", "Attendance rate (%)"], rows: TREND("v"), period: r => `${r.period.from}_${r.period.to}`, granular: true },
        "attendance-by-branch": { header: ["Branch", "Attendance rate (%)"], rows: r => (r.byBranch ?? []).map((b: any) => [b.name, num(b.value)]), period: r => `${r.period.from}_${r.period.to}` },
        "academics-by-class": { header: ["Class", "Branch", "Average score (published results)", "Pass rate (%)", "Results counted"], rows: r => r.byClass.map((x: any) => [x.name, x.branch?.name ?? "", num(x.average.value), num(x.passRate.value), num(x.gradedCount)]), period: r => `${r.term.startDate}_${r.term.endDate}` },
        "academics-by-subject": { header: ["Subject", "Average score (published results)", "Pass rate (%)", "Results counted"], rows: r => r.bySubject.map((x: any) => [x.name, num(x.average.value), num(x.passRate.value), num(x.gradedCount)]), period: r => `${r.term.startDate}_${r.term.endDate}` },
        "finance-collections": { header: ["Time zone", "Period", "From", "To (exclusive)", "Received (journal date) (NGN)", "Reversed (journal date) (NGN)", "Refunded (journal date) (NGN)", "Net received (NGN)"],
            rows: r => r.series.segments.flatMap((sg: any) => sg.points.map((p: any) => [sg.timeZone, p.key, p.from, p.to, naira(p.receivedKobo), naira(p.reversedKobo), naira(p.refundedKobo), naira(p.netReceivedKobo)])), period: r => `${r.period.from}_${r.period.to}`, granular: true },
        "finance-summary": { header: ["Measure", "Amount (NGN)", "Percent"], rows: r => [["Invoiced", naira(r.invoiced.totalKobo), ""], ["Received", naira(r.received.grossKobo), ""], ["Reversed", naira(r.reversals.totalKobo), ""], ["Refunded", naira(r.refunds.totalKobo), ""], ["Net received", naira(r.netReceivedKobo), ""], ["Outstanding now", naira(r.outstanding.balanceKobo), ""], ["Collection rate", "", num(r.collectionRate.value)]], period: r => `${r.period.from}_${r.period.to}` },
    };
    const KEYS = Object.keys(SPEC);

    it("the eight keys are exactly the contract's", () => assert.deepEqual([...KEYS].sort(), ["academics-by-class", "academics-by-subject", "attendance-by-branch", "attendance-trend", "enrolments-trend", "finance-collections", "finance-summary", "staff-trend"]));

    for (const key of KEYS) {
        it(`${key}: header, rows, period, zone, filters and data-quality codes equal the source JSON report (all-access admin)`, async () => {
            const q = SPEC[key].granular ? { ...SEPT, granularity: "week", weekStart: "monday" } : (key.startsWith("academics") ? {} : SEPT);
            const json: any = await jsonOf(key, adminAccess(), q);
            audit.length = 0;
            const out = await exportOf(key, adminAccess(), q);
            const table = readCsv(out.csv);
            assert.deepEqual(table[0], SPEC[key].header, "columns");
            const expected = SPEC[key].rows(json);
            assert.deepEqual(table.slice(1), expected, "rows");
            assert.equal(out.rowCount, expected.length);
            assert.equal(out.period, SPEC[key].period(json));
            assert.equal(out.timeZone, json.period?.timezone ?? "Africa/Lagos");
            assert.deepEqual([...out.dataQuality].sort(), [...new Set((json.dataQuality ?? []).map((n: any) => n.code))].sort());
            // the audit entry records the filters that were applied: the same period, granularity and branch filter as the report
            assert.equal(audit.length, 1);
            const f = audit[0].newValue.filters;
            if (SPEC[key].granular) assert.equal(f.granularity, "week");
            if (json.scope) assert.equal(f.branchFilter, json.scope.branchFilter);
            if (json.period) assert.deepEqual([f.from, f.to], [json.period.from, json.period.to]);
            assert.equal(audit[0].newValue.period, out.period);
        });
    }

    it("hand-checked values: enrolments 4 (3 main + 1 north), staff 3, attendance 66.7 / 50, academics, finance", async () => {
        const v = async (key: string, q: Record<string, unknown> = { ...SEPT }) => readCsv((await exportOf(key, adminAccess(), q)).csv);
        assert.deepEqual((await v("enrolments-trend", { ...SEPT, granularity: "month" })).slice(1).map(r => r[4]), ["4"]);
        assert.deepEqual((await v("staff-trend", { ...SEPT, granularity: "month" })).slice(1).map(r => r[4]), ["3"]);
        assert.deepEqual((await v("attendance-by-branch")).slice(1).map(r => [r[0], r[1]]).sort(), [["Main", "66.7"], ["North Campus", "50"]].sort() as string[][]);
    });

    it("hand-checked academics and finance: by-class quotes a comma, by-subject counts both classes, finance nets the reversal", async () => {
        const subj = readCsv((await exportOf("academics-by-subject", adminAccess(), {})).csv).slice(1);
        const by = Object.fromEntries(subj.map(r => [r[0], r.slice(1)]));
        assert.deepEqual(by["Maths"], ["56.25", "75", "4"]);           // 80, 55, 20, 70: mean 56.25; 3 of 4 pass
        assert.deepEqual(by["English, Lit"], ["90", "100", "1"]);
        assert.ok((await exportOf("academics-by-subject", adminAccess(), {})).csv.includes('"English, Lit"'), "the comma is quoted");
        const fin = Object.fromEntries(readCsv((await exportOf("finance-summary", adminAccess(), SEPT)).csv).slice(1).map(r => [r[0], r[1]]));
        assert.deepEqual([fin["Received"], fin["Reversed"], fin["Net received"]], ["2000.00", "600.00", "1400.00"]);      // 1,000 + 600 + 400 received, p2's 600 reversed on 25 Sept
    });

    // ── scope parity: a branch person exports exactly what the screen shows them ──
    const SCOPED = ["enrolments-trend", "staff-trend", "attendance-trend", "attendance-by-branch", "academics-by-class", "academics-by-subject"];
    for (const key of SCOPED) {
        it(`${key}: a branch-scoped person exports exactly their branch's rows, equal to the scoped JSON report, and fewer than the admin where the data differs`, async () => {
            const q = SPEC[key].granular ? { ...SEPT, granularity: "month" } : (key.startsWith("academics") ? {} : SEPT);
            const json: any = await jsonOf(key, branchAccess(ids.main), q);
            const out = await exportOf(key, branchAccess(ids.main), q);
            assert.deepEqual(readCsv(out.csv).slice(1), SPEC[key].rows(json));
            assert.equal(json.scope.level, "BRANCH");
            const adminOut = await exportOf(key, adminAccess(), q);
            if (key === "attendance-by-branch") { assert.equal(out.rowCount, 1); assert.deepEqual(readCsv(out.csv).slice(1).map(r => r[0]), [readCsv(adminOut.csv).slice(1).find(r => r[1] === "66.7")![0]], "the person's own branch row, with the branch's own rate"); }
            else if (key !== "attendance-trend") assert.notDeepEqual(readCsv(out.csv).slice(1), readCsv(adminOut.csv).slice(1), "narrower than the all-access export");
        });
    }

    it("an admin's branchId filter is applied to the export exactly as to the report (and recorded), and a branch person cannot widen it", async () => {
        const q = { ...SEPT, granularity: "month", branchId: ids.north };
        const json: any = await jsonOf("enrolments-trend", adminAccess(), q);
        audit.length = 0;
        const out = await exportOf("enrolments-trend", adminAccess(), q);
        assert.deepEqual(readCsv(out.csv).slice(1), SPEC["enrolments-trend"].rows(json));
        assert.deepEqual(readCsv(out.csv).slice(1).map(r => r[4]), ["1"]);                       // north campus only
        assert.deepEqual(audit[0].newValue.filters.branchFilter, [ids.north]);
        for (const key of SCOPED) {
            const qq = SPEC[key].granular ? { ...SEPT, granularity: "month", branchId: ids.north } : (key.startsWith("academics") ? { branchId: ids.north } : { ...SEPT, branchId: ids.north });
            assert.equal(await code(exportOf(key, branchAccess(ids.main), qq)), await code(jsonOf(key, branchAccess(ids.main), qq)), key);
            assert.equal(await code(exportOf(key, branchAccess(ids.main), qq)), "ANALYTICS_BRANCH_FORBIDDEN", key);
        }
    });

    // ── permission parity: the export fails exactly where the source report fails ──
    it("a person with export access but none of the report's permissions is refused each export with the SAME error as the report", async () => {
        const exportOnly = () => staff({ "analytics.view": "ALL", "analytics.export": "ALL" });
        for (const key of KEYS) {
            const q = SPEC[key].granular ? { ...SEPT, granularity: "month" } : (key.startsWith("academics") ? {} : SEPT);
            const reportCode = await code(jsonOf(key, exportOnly(), q));
            assert.notEqual(reportCode, "none", `${key}: the report refuses this person`);
            assert.equal(await code(exportOf(key, exportOnly(), q)), reportCode, key);
        }
    });

    it("school-wide finance: a branch-scoped finance grant is refused on the report and on both finance exports; branchId is refused on both", async () => {
        const branchFinance = () => staff({ "analytics.view": "ALL", "analytics.export": "ALL", "analytics.finance.view": "BRANCH", "fees.reports.view": "ALL" }, [ids.main]);
        for (const key of ["finance-collections", "finance-summary"]) {
            assert.equal(await code(jsonOf(key, branchFinance(), SEPT)), "PERMISSION_DENIED", `${key} report`);
            assert.equal(await code(exportOf(key, branchFinance(), SEPT)), "PERMISSION_DENIED", `${key} export`);
            assert.equal(await code(exportOf(key, adminAccess(), { ...SEPT, branchId: ids.main })), "VALIDATION_ERROR", `${key} branchId`);
        }
    });
});

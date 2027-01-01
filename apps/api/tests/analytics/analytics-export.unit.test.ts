/* R5.1 Part 3 exports without a database: the export use case with the report use cases stubbed, so each rule is tested on its own. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AnalyticsExportUseCase } from "../../src/modules/analytics/usecases/analytics-export.usecase";
import type { AnalyticsAccess } from "../../src/modules/analytics/services/analytics-access.service";
import { staff } from "./helpers";

const grant = (maxExportRows: number | null = 1000): AnalyticsAccess => ({ area: "export", schoolId: "school-1", scope: { level: "ALL", branchIds: [] } as never,
    entitlements: { basic: true, advanced: true, attendance: true, academic: true, finance: true, exports: true, lookbackDays: 365, maxRangeDays: 366, maxExportRows } });
const period = { from: "2026-09-01", to: "2026-10-01", timezone: "Africa/Lagos" };
const scope = { level: "ALL", branchIds: [], branchFilter: null };

function make(over: { enrolments?: unknown; academics?: unknown; finance?: unknown } = {}) {
    const audit: Array<Record<string, any>> = []; const authorized: string[] = [];
    const uc = new AnalyticsExportUseCase({
        schoolAnalyticsUseCases: (() => { const r = async () => over.enrolments ?? { period, scope, byBranch: [], series: { available: true, segments: [{ timeZone: "Africa/Lagos", points: [{ key: "2026-09", from: "2026-09-01", to: "2026-10-01", value: 4 }] }] }, dataQuality: [{ code: "ENROLMENT_RECORDED_NOT_ADMISSION", message: "m" }] }; return { enrolments: r, staff: r, attendance: r }; })() as never,
        academicsAnalyticsUseCase: { execute: async () => over.academics ?? { scope, term: { id: "t", name: "first", session: "2026/2027", startDate: "2026-09-01", endDate: "2026-12-20" }, byClass: [], bySubject: [], dataQuality: [] } } as never,
        financeAnalyticsUseCase: { execute: async () => over.finance ?? { period, scope, dateBasis: "journal_entry_date", invoiced: { totalKobo: "0" }, received: { grossKobo: "0" }, reversals: { totalKobo: "0" }, refunds: { totalKobo: "0" }, netReceivedKobo: "0", outstanding: { balanceKobo: "0" }, collectionRate: { value: null }, dataQuality: [] } } as never,
        analyticsAccessService: { authorize: async (_a: unknown, _s: string, area: string) => { authorized.push(area); return grant(); } } as never,
        schoolTimeZoneService: { context: async () => ({ current: "Africa/Lagos" }) } as never,
        auditService: { log: async (p: Record<string, unknown>) => { audit.push(p); } },
    });
    return { uc, audit, authorized };
}
const code = async (p: Promise<unknown>) => { try { await p; return "none"; } catch (e) { return (e as { code?: string }).code ?? "other"; } };
const me = staff({}, [], true);

describe("analytics export use case", () => {
    it("an unknown key is NOT_FOUND before anything runs", async () => {
        const { uc, authorized } = make();
        assert.equal(await code(uc.execute(me, grant(), "nope", {})), "NOT_FOUND");
        assert.deepEqual(authorized, []);
    });

    it("a finance export refuses a branch filter (school-wide only), exactly as the finance report does; other exports accept it", async () => {
        const { uc, authorized } = make();
        for (const key of ["finance-summary", "finance-collections"]) assert.equal(await code(uc.execute(me, grant(), key, { branchId: "00000000-0000-4000-8000-000000000000" })), "VALIDATION_ERROR", key);
        assert.deepEqual(authorized, [], "refused before any access check or query");
        assert.equal(await code(uc.execute(me, grant(), "enrolments-trend", { branchId: "00000000-0000-4000-8000-000000000000" })), "none");
    });

    it("each export re-checks the access of the report it exports", async () => {
        const { uc, authorized } = make();
        for (const [key] of Object.entries({ "enrolments-trend": 1, "staff-trend": 1, "attendance-trend": 1, "attendance-by-branch": 1, "academics-by-class": 1, "academics-by-subject": 1, "finance-collections": 1, "finance-summary": 1 })) await uc.execute(me, grant(), key, {});
        assert.deepEqual(authorized, ["enrolments", "staff", "attendance_advanced", "attendance", "academics", "academics", "finance", "finance"]);
    });

    it("a trend the report could not compute completely is refused (ANALYTICS_EXPORT_UNAVAILABLE), never written as an empty file", async () => {
        const { uc, audit } = make({ enrolments: { period, scope, series: { available: false, reason: "too_many_records" }, dataQuality: [] } });
        assert.equal(await code(uc.execute(me, grant(), "enrolments-trend", {})), "ANALYTICS_EXPORT_UNAVAILABLE");
        assert.deepEqual(audit, [], "nothing was released, so nothing is audited as exported");
    });

    it("more rows than the plan allows is refused before release; a limit of null is unlimited; a limit of 0 allows only an empty file", async () => {
        const { uc } = make();
        assert.equal(await code(uc.execute(me, grant(0), "enrolments-trend", {})), "ANALYTICS_EXPORT_ROWS_EXCEEDED");
        assert.equal(await code(uc.execute(me, grant(1), "enrolments-trend", {})), "none");
        assert.equal(await code(uc.execute(me, grant(null), "enrolments-trend", {})), "none");
    });

    it("the CSV is RFC 4180: commas, quotes and line breaks are quoted; a leading = + - @ is defused; a BOM is first", async () => {
        const rows = ["Maths, Advanced", 'He said "hi"', "two\nlines", "=SUM(A1)", "+1", "-1", "@x", "plain"];
        const { uc } = make({ academics: { scope, term: { id: "t", name: "first", session: null, startDate: "2026-09-01", endDate: "2026-12-20" },
            byClass: rows.map(name => ({ name, branch: { name: "Main" }, average: { value: 55.5 }, passRate: { value: 80 }, gradedCount: 3 })), bySubject: [], dataQuality: [] } });
        const r = await uc.execute(me, grant(), "academics-by-class", {});
        assert.equal(r.csv.charCodeAt(0), 0xFEFF);
        const lines = r.csv.slice(1).split("\r\n");
        assert.equal(lines[0], "Class,Branch,Average score (published results),Pass rate (%),Results counted");
        assert.equal(lines[1], '"Maths, Advanced",Main,55.5,80,3');
        assert.equal(lines[2], '"He said ""hi""",Main,55.5,80,3');
        assert.ok(r.csv.includes('"two\nlines"'));
        for (const evil of ["=SUM(A1)", "+1", "-1", "@x"]) assert.ok(r.csv.includes(`'${evil}`), evil);
        assert.equal(r.rowCount, 8);
    });

    it("money is written in naira from exact kobo strings (even beyond 2^53), negatives keep their sign", async () => {
        const { uc } = make({ finance: { period, scope, dateBasis: "journal_entry_date", invoiced: { totalKobo: "18014398509481986" }, received: { grossKobo: "5" }, reversals: { totalKobo: "0" }, refunds: { totalKobo: "0" }, netReceivedKobo: "-1250", outstanding: { balanceKobo: "100" }, collectionRate: { value: 12.5 }, dataQuality: [] } });
        const lines = (await uc.execute(me, grant(), "finance-summary", {})).csv.slice(1).split("\r\n");
        assert.ok(lines.includes("Invoiced,180143985094819.86,"));
        assert.ok(lines.includes("Received,0.05,"));
        assert.ok(lines.includes("Net received,-12.50,"));
        assert.ok(lines.includes("Collection rate,,12.5"));
    });

    it("the result carries the metadata the headers need, including the report's data-quality codes; the audit entry names who, what, filters, period, zone, rows", async () => {
        const { uc, audit } = make();
        const r = await uc.execute({ ...me, userId: "u-9" } as never, grant(), "enrolments-trend", { from: "2026-09-01", to: "2026-10-01", granularity: "month" }, { ipAddress: "10.1.1.1", userAgent: "t/1" }, Date.parse("2026-10-05T12:00:00Z"));
        assert.deepEqual([r.rowCount, r.period, r.timeZone, r.generatedAt, r.dataQuality], [1, "2026-09-01_2026-10-01", "Africa/Lagos", "2026-10-05T12:00:00.000Z", ["ENROLMENT_RECORDED_NOT_ADMISSION"]]);
        assert.equal(r.filename, "analytics-enrolments-trend-2026-09-01_2026-10-01.csv");
        assert.equal(audit.length, 1);
        assert.deepEqual([audit[0].action, audit[0].entity, audit[0].module, audit[0].ipAddress, audit[0].userAgent], ["analytics.exported", "AnalyticsExport", "analytics", "10.1.1.1", "t/1"]);
        assert.deepEqual([audit[0].newValue.key, audit[0].newValue.rows, audit[0].newValue.timeZone, audit[0].newValue.period, audit[0].newValue.dataQuality], ["enrolments-trend", 1, "Africa/Lagos", "2026-09-01_2026-10-01", ["ENROLMENT_RECORDED_NOT_ADMISSION"]]);
    });

    it("academics exports are stamped with the school's zone and the term's own dates (no date range exists for them)", async () => {
        const { uc } = make();
        const r = await uc.execute(me, grant(), "academics-by-subject", {});
        assert.deepEqual([r.period, r.timeZone], ["2026-09-01_2026-12-20", "Africa/Lagos"]);
        const none = await make({ academics: { scope, term: null, byClass: [], bySubject: [], dataQuality: [] } }).uc.execute(me, grant(), "academics-by-subject", {});
        assert.equal(none.period, "no-term"); assert.equal(none.rowCount, 0);
    });
});

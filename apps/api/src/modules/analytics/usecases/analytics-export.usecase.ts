import type { Access } from "../../../foundation/access.service";
import { NotFoundError } from "../../../shared/errors/domain.errors";
import { toCsv } from "../../finance-reports/domain/csv";
import type { ReportColumn, ReportResult, ReportRow } from "../../finance-reports/domain/report.types";
import { analyticsErrors } from "../domain/analytics.errors";
import { AnalyticsAccess, AnalyticsAccessService, AnalyticsArea } from "../services/analytics-access.service";
import { AnalyticsExportQueryType } from "../dtos/analytics.dto";
import { SchoolAnalyticsUseCases } from "./school-analytics.usecases";
import { AcademicsAnalyticsUseCase } from "./academics-analytics.usecase";
import { FinanceAnalyticsUseCase } from "./finance-analytics.usecase";

/*
|--------------------------------------------------------------------------
| CSV EXPORTS (Stage 3). An export is a report's table written as CSV. It runs the SAME report code as the screen, so it has the
| same scope, plan limits (lookback, maximum range) and numbers; nothing is computed twice.
|
| ACCESS (all must hold, in this order): analytics.export + the plan's export entitlement (the route guard), then the REPORT's own
| permission and plan entitlement (finance exports need finance access, academics exports need academic access, ...), then the
| report's module permission and scope. Exports are generated and released in the same request, so entitlement and permission are
| re-checked at the moment the file is handed over. Nothing is stored for later download.
|
| BOUNDS: rows are counted before the file is released; more than the plan's export row limit is refused, never cut short.
| SAFETY: aggregate tables only (no student, guardian or payer rows); text cells are formula-defused by the shared CSV writer;
| every export is audit-logged with who, what, filters, period, zone and row count.
|--------------------------------------------------------------------------
*/
interface Dependencies {
    schoolAnalyticsUseCases: SchoolAnalyticsUseCases; academicsAnalyticsUseCase: AcademicsAnalyticsUseCase; financeAnalyticsUseCase: FinanceAnalyticsUseCase;
    analyticsAccessService: AnalyticsAccessService;
    auditService: { log(p: Record<string, unknown>): Promise<void> };
}

export const EXPORT_DEFS = {
    "enrolments-trend":     { area: "enrolments" as AnalyticsArea,          title: "New enrolments (first recorded enrolment) by period" },
    "staff-trend":          { area: "staff" as AnalyticsArea,               title: "New staff by period" },
    "attendance-trend":     { area: "attendance_advanced" as AnalyticsArea, title: "Attendance rate by period" },
    "attendance-by-branch": { area: "attendance" as AnalyticsArea,          title: "Attendance rate by branch" },
    "academics-by-class":   { area: "academics" as AnalyticsArea,           title: "Academic results by class" },
    "academics-by-subject": { area: "academics" as AnalyticsArea,           title: "Academic results by subject" },
    "finance-collections":  { area: "finance" as AnalyticsArea,             title: "Money received, reversed and refunded by period" },
    "finance-summary":      { area: "finance" as AnalyticsArea,             title: "Finance summary" },
} as const;
export type ExportKey = keyof typeof EXPORT_DEFS;
export const isExportKey = (k: string): k is ExportKey => Object.prototype.hasOwnProperty.call(EXPORT_DEFS, k);

export interface ExportResult { filename: string; csv: string; rowCount: number; generatedAt: string; timeZone: string | null; period: string }
export interface ExportMeta { ipAddress?: string; userAgent?: string }

const col = (key: string, label: string, type: ReportColumn["type"]): ReportColumn => ({ key, label, type });
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "export";

export class AnalyticsExportUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(access: Access, exportGrant: AnalyticsAccess, key: string, query: AnalyticsExportQueryType, meta: ExportMeta = {}, nowMs: number = Date.now()): Promise<ExportResult> {
        if (!isExportKey(key)) throw new NotFoundError("Export");
        const def = EXPORT_DEFS[key];

        // The report's own access (its permission, then its plan entitlement), on top of the export access the route guard checked.
        const grant = await this.d.analyticsAccessService.authorize(access, exportGrant.schoolId, def.area);
        const withTrend = { ...query, granularity: query.granularity ?? "month" } as AnalyticsExportQueryType & { granularity: "day" | "week" | "month" };

        const built = await this.build(key, access, grant, query, withTrend, nowMs);
        const limit = exportGrant.entitlements.maxExportRows;
        if (limit !== null && built.rows.length > limit) throw analyticsErrors.exportRowsExceeded(limit, built.rows.length);

        const generatedAt = new Date(nowMs).toISOString();
        const report: ReportResult = { key, title: def.title, generatedAt, params: built.filters, columns: built.columns, rows: built.rows, summary: {} };
        const csv = toCsv(report);

        await this.d.auditService.log({
            userId: access.userId, schoolId: exportGrant.schoolId, action: "analytics.exported", entity: "AnalyticsExport", entityId: null, module: "analytics",
            ipAddress: meta.ipAddress, userAgent: meta.userAgent,
            newValue: { key, area: def.area, rows: built.rows.length, period: built.period, timeZone: built.timeZone, scope: grant.scope.level, filters: built.filters, generatedAt },
        });

        return { filename: `analytics-${key}-${built.period.replace(/[^0-9A-Za-z_-]+/g, "_")}.csv`, csv, rowCount: built.rows.length, generatedAt, timeZone: built.timeZone, period: built.period };
    }

    private async build(key: ExportKey, access: Access, grant: AnalyticsAccess, q: AnalyticsExportQueryType, t: AnalyticsExportQueryType & { granularity: "day" | "week" | "month" }, nowMs: number):
        Promise<{ columns: ReportColumn[]; rows: ReportRow[]; period: string; timeZone: string | null; filters: Record<string, unknown> }> {
        const range = { from: q.from, to: q.to, weekStart: q.weekStart, branchId: q.branchId };
        const trendRows = (series: any, field: string): ReportRow[] => series?.available
            ? series.segments.flatMap((s: any) => s.points.map((p: any): ReportRow => ({ time_zone: s.timeZone, period: p.key, from: p.from, to: p.to, [field]: p.value ?? null })))
            : [];
        const periodOf = (r: any): string => `${r.period.from}_${r.period.to}`;
        const filtersOf = (r: any, extra: Record<string, unknown> = {}) => ({ from: r.period.from, to: r.period.to, branchFilter: r.scope.branchFilter, ...extra });
        const baseCols = [col("time_zone", "Time zone", "text"), col("period", "Period", "text"), col("from", "From", "date"), col("to", "To (exclusive)", "date")];

        switch (key) {
            case "enrolments-trend": {
                const r: any = await this.d.schoolAnalyticsUseCases.enrolments(access, grant, { ...range, granularity: t.granularity }, nowMs);
                return { columns: [...baseCols, col("new_enrolments", "New enrolments (first recorded)", "number")], rows: trendRows(r.series, "new_enrolments"), period: periodOf(r), timeZone: r.period.timezone, filters: filtersOf(r, { granularity: t.granularity }) };
            }
            case "staff-trend": {
                const r: any = await this.d.schoolAnalyticsUseCases.staff(access, grant, { ...range, granularity: t.granularity }, nowMs);
                return { columns: [...baseCols, col("new_staff", "New staff", "number")], rows: trendRows(r.series, "new_staff"), period: periodOf(r), timeZone: r.period.timezone, filters: filtersOf(r, { granularity: t.granularity }) };
            }
            case "attendance-trend": {
                const r: any = await this.d.schoolAnalyticsUseCases.attendance(access, grant, { ...range, granularity: t.granularity }, nowMs);
                return { columns: [...baseCols, col("attendance_rate_pct", "Attendance rate (%)", "number")], rows: trendRows(r.series, "attendance_rate_pct"), period: periodOf(r), timeZone: r.period.timezone, filters: filtersOf(r, { granularity: t.granularity }) };
            }
            case "attendance-by-branch": {
                const r: any = await this.d.schoolAnalyticsUseCases.attendance(access, grant, range, nowMs);
                const rows = (r.byBranch ?? []).map((b: any): ReportRow => ({ branch: b.name, attendance_rate_pct: b.value }));
                return { columns: [col("branch", "Branch", "text"), col("attendance_rate_pct", "Attendance rate (%)", "number")], rows, period: periodOf(r), timeZone: r.period.timezone, filters: filtersOf(r) };
            }
            case "academics-by-class":
            case "academics-by-subject": {
                const r: any = await this.d.academicsAnalyticsUseCase.execute(access, grant, { termId: q.termId, branchId: q.branchId, classId: q.classId, subjectId: q.subjectId }, nowMs);
                const byClass = key === "academics-by-class";
                const rows = ((byClass ? r.byClass : r.bySubject) ?? []).map((x: any): ReportRow => ({ name: x.name, ...(byClass ? { branch: x.branch?.name ?? null } : {}), average: x.average.value, pass_rate_pct: x.passRate.value, graded_count: x.gradedCount }));
                const columns = [col("name", byClass ? "Class" : "Subject", "text"), ...(byClass ? [col("branch", "Branch", "text")] : []), col("average", "Average score", "number"), col("pass_rate_pct", "Pass rate (%)", "number"), col("graded_count", "Results counted", "number")];
                return { columns, rows, period: r.term ? slug(`${r.term.session ?? ""} ${r.term.name}`) : "no-term", timeZone: null, filters: { termId: r.term?.id ?? null, branchFilter: r.scope.branchFilter, classId: q.classId ?? null, subjectId: q.subjectId ?? null } };
            }
            case "finance-collections": {
                const r: any = await this.d.financeAnalyticsUseCase.execute(access, grant, { from: q.from, to: q.to, granularity: t.granularity, weekStart: q.weekStart }, nowMs);
                const rows = (r.series?.segments ?? []).flatMap((s: any) => s.points.map((p: any): ReportRow => ({ time_zone: s.timeZone, period: p.key, from: p.from, to: p.to, received: p.receivedKobo, reversed: p.reversedKobo, refunded: p.refundedKobo, net_received: p.netReceivedKobo })));
                return { columns: [...baseCols, col("received", "Received", "money"), col("reversed", "Reversed", "money"), col("refunded", "Refunded", "money"), col("net_received", "Net received", "money")], rows, period: periodOf(r), timeZone: r.period.timezone, filters: filtersOf(r, { granularity: t.granularity, dateBasis: r.dateBasis }) };
            }
            case "finance-summary": {
                const r: any = await this.d.financeAnalyticsUseCase.execute(access, grant, { from: q.from, to: q.to }, nowMs);
                const rows: ReportRow[] = [
                    { metric: "Invoiced", amount: r.invoiced.totalKobo, percent: null }, { metric: "Received", amount: r.received.grossKobo, percent: null },
                    { metric: "Reversed", amount: r.reversals.totalKobo, percent: null }, { metric: "Refunded", amount: r.refunds.totalKobo, percent: null },
                    { metric: "Net received", amount: r.netReceivedKobo, percent: null }, { metric: "Outstanding now", amount: r.outstanding.balanceKobo, percent: null },
                    { metric: "Collection rate", amount: null, percent: r.collectionRate.value },
                ];
                return { columns: [col("metric", "Measure", "text"), col("amount", "Amount", "money"), col("percent", "Percent", "number")], rows, period: periodOf(r), timeZone: r.period.timezone, filters: filtersOf(r, { dateBasis: r.dateBasis }) };
            }
        }
    }
}

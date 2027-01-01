import { Request, Response, NextFunction } from "express";
import { sendSuccess } from "../../../shared/utils/api-response";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { GetAnalyticsCapabilitiesUseCase } from "../usecases/get-capabilities.usecase";
import { SchoolAnalyticsUseCases } from "../usecases/school-analytics.usecases";
import { AnalyticsAcademicsQuery, AnalyticsExportQuery, AnalyticsFinanceQuery, AnalyticsRangeQuery } from "../dtos/analytics.dto";
import { AcademicsAnalyticsUseCase } from "../usecases/academics-analytics.usecase";
import { FinanceAnalyticsUseCase } from "../usecases/finance-analytics.usecase";
import { AnalyticsExportUseCase } from "../usecases/analytics-export.usecase";
import { analyticsAccessOf } from "../routes/analytics-guard";

interface Dependencies { getAnalyticsCapabilitiesUseCase: GetAnalyticsCapabilitiesUseCase; schoolAnalyticsUseCases: SchoolAnalyticsUseCases;
    academicsAnalyticsUseCase: AcademicsAnalyticsUseCase; financeAnalyticsUseCase: FinanceAnalyticsUseCase; analyticsExportUseCase: AnalyticsExportUseCase }

// The school is the one the host resolved (req.schoolId). Nothing about school, branch or person comes from the client.
const schoolIdOf = (req: Request): string => req.schoolId as string;

export class AnalyticsController {
    constructor(private readonly d: Dependencies) {}

    capabilities = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.getAnalyticsCapabilitiesUseCase.execute(getAccess(req), schoolIdOf(req)), "Analytics capabilities retrieved successfully"); }
        catch (e) { next(e); }
    };

    // Report routes run `requireAnalytics(area)` first, which leaves the caller's scope and the school's limits in res.locals.
    // Dates and filters are validated here; the plan's lookback / maximum range are checked by the use case before any query.
    overview    = (req: Request, res: Response, next: NextFunction) => this.report(req, res, next, "Analytics overview retrieved successfully",    (a, g, q) => this.d.schoolAnalyticsUseCases.overview(a, g, q));
    students    = (req: Request, res: Response, next: NextFunction) => this.report(req, res, next, "Student analytics retrieved successfully",    (a, g, q) => this.d.schoolAnalyticsUseCases.students(a, g, q));
    enrolments  = (req: Request, res: Response, next: NextFunction) => this.report(req, res, next, "Enrolment analytics retrieved successfully",  (a, g, q) => this.d.schoolAnalyticsUseCases.enrolments(a, g, q));
    staff       = (req: Request, res: Response, next: NextFunction) => this.report(req, res, next, "Staff analytics retrieved successfully",      (a, g, q) => this.d.schoolAnalyticsUseCases.staff(a, g, q));
    attendance  = (req: Request, res: Response, next: NextFunction) => this.report(req, res, next, "Attendance analytics retrieved successfully", (a, g, q) => this.d.schoolAnalyticsUseCases.attendance(a, g, q));

    academics   = (req: Request, res: Response, next: NextFunction) => this.run(req, res, next, "Academic analytics retrieved successfully", q => AnalyticsAcademicsQuery.parse(q), (a, g, q) => this.d.academicsAnalyticsUseCase.execute(a, g, q));
    finance     = (req: Request, res: Response, next: NextFunction) => this.run(req, res, next, "Finance analytics retrieved successfully",  q => AnalyticsFinanceQuery.parse(q),   (a, g, q) => this.d.financeAnalyticsUseCase.execute(a, g, q));

    /** GET /analytics/exports/:key. A CSV download, not the JSON envelope: never cached, every export audit-logged by the use case. */
    exportCsv = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const out = await this.d.analyticsExportUseCase.execute(getAccess(req), analyticsAccessOf(res), String(req.params.key), AnalyticsExportQuery.parse(req.query), { ipAddress: req.ip, userAgent: req.get("user-agent") ?? undefined });
            res.status(200).set({
                "Content-Type": "text/csv; charset=utf-8",
                "Content-Disposition": `attachment; filename="${out.filename}"`,
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-Analytics-Generated-At": out.generatedAt,
                "X-Analytics-Period": out.period,
                "X-Analytics-Rows": String(out.rowCount),
                "X-Analytics-Time-Zone": out.timeZone,
                ...(out.dataQuality.length ? { "X-Analytics-Data-Quality": out.dataQuality.join(",") } : {}),
            }).send(out.csv);
        } catch (e) { next(e); }
    };

    private async report(req: Request, res: Response, next: NextFunction, message: string, run: (access: ReturnType<typeof getAccess>, grant: ReturnType<typeof analyticsAccessOf>, q: ReturnType<typeof AnalyticsRangeQuery.parse>) => Promise<unknown>) {
        return this.run(req, res, next, message, q => AnalyticsRangeQuery.parse(q), run);
    }

    private async run<Q>(req: Request, res: Response, next: NextFunction, message: string, parse: (q: unknown) => Q, run: (access: ReturnType<typeof getAccess>, grant: ReturnType<typeof analyticsAccessOf>, q: Q) => Promise<unknown>) {
        try { sendSuccess(res, await run(getAccess(req), analyticsAccessOf(res), parse(req.query)), message); }
        catch (e) { next(e); }
    }
}

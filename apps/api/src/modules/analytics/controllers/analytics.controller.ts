import { Request, Response, NextFunction } from "express";
import { sendSuccess } from "../../../shared/utils/api-response";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { GetAnalyticsCapabilitiesUseCase } from "../usecases/get-capabilities.usecase";
import { SchoolAnalyticsUseCases } from "../usecases/school-analytics.usecases";
import { AnalyticsRangeQuery } from "../dtos/analytics.dto";
import { analyticsAccessOf } from "../routes/analytics-guard";

interface Dependencies { getAnalyticsCapabilitiesUseCase: GetAnalyticsCapabilitiesUseCase; schoolAnalyticsUseCases: SchoolAnalyticsUseCases }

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

    private async report(req: Request, res: Response, next: NextFunction, message: string, run: (access: ReturnType<typeof getAccess>, grant: ReturnType<typeof analyticsAccessOf>, q: ReturnType<typeof AnalyticsRangeQuery.parse>) => Promise<unknown>) {
        try { sendSuccess(res, await run(getAccess(req), analyticsAccessOf(res), AnalyticsRangeQuery.parse(req.query)), message); }
        catch (e) { next(e); }
    }
}

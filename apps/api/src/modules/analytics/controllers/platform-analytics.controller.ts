import { z } from "zod";
import { Request, Response, NextFunction } from "express";
import { sendSuccess } from "../../../shared/utils/api-response";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { GetPlatformAnalyticsCapabilitiesUseCase } from "../usecases/get-platform-capabilities.usecase";
import { PlatformMetricsUseCases } from "../usecases/platform-metrics.usecases";
import { PlatformAnalyticsQuery } from "../dtos/platform-analytics.dto";
import { PlatformTenantAnalyticsUseCase } from "../platform-read/platform-tenant-analytics.usecase";

const NO_QUERY = z.object({}).strict();
interface Dependencies { getPlatformAnalyticsCapabilitiesUseCase: GetPlatformAnalyticsCapabilitiesUseCase; platformMetricsUseCases: PlatformMetricsUseCases; platformTenantAnalyticsUseCase: PlatformTenantAnalyticsUseCase }

/* PLATFORM ANALYTICS controller (admin host). Separate from the school AnalyticsController so the two realms never share a handler.
   Nothing about a school, branch or person comes from the client. S1: one metadata-only handler. S3: three aggregate metric handlers
   (overview, schools, users), each strict-validated, never cached, and each stamping the generation time and the platform zone in headers. */
export class PlatformAnalyticsController {
    constructor(private readonly d: Dependencies) {}

    capabilities = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.getPlatformAnalyticsCapabilitiesUseCase.execute(getAccess(req)), "Platform analytics capabilities retrieved successfully"); }
        catch (e) { next(e); }
    };

    overview = (req: Request, res: Response, next: NextFunction) => this.metrics(req, res, next, "Platform analytics overview retrieved successfully", (a, q, m) => this.d.platformMetricsUseCases.overview(a, q, m));
    schools  = (req: Request, res: Response, next: NextFunction) => this.metrics(req, res, next, "Platform school analytics retrieved successfully",   (a, q, m) => this.d.platformMetricsUseCases.schools(a, q, m));
    subscriptions = (req: Request, res: Response, next: NextFunction) => this.metrics(req, res, next, "Platform subscription and revenue analytics retrieved successfully", (a, q, m) => this.d.platformMetricsUseCases.subscriptions(a, q, m));
    users    = (req: Request, res: Response, next: NextFunction) => this.metrics(req, res, next, "Platform user analytics retrieved successfully",     (a, q, m) => this.d.platformMetricsUseCases.users(a, q, m));

    /** S6.4: aggregate-only tenant section from the persisted read model. Takes NO query parameter (no school filter, no include, no period): a strict empty schema refuses any. */
    tenant = async (req: Request, res: Response, next: NextFunction) => {
        try {
            NO_QUERY.parse(req.query);                  // strict: any query parameter (schoolId, include, period, page...) is a 400, unaudited
            const data = await this.d.platformTenantAnalyticsUseCase.execute(getAccess(req), { ipAddress: req.ip, userAgent: req.get("user-agent") ?? undefined });
            res.set({ "Cache-Control": "no-store", "X-Analytics-Generated-At": data.generatedAt });
            sendSuccess(res, data, "Platform tenant analytics retrieved successfully");
        } catch (e) { next(e); }
    };

    private async metrics<T extends { generatedAt: string; period: { timezone: string } }>(
        req: Request, res: Response, next: NextFunction, message: string,
        run: (access: ReturnType<typeof getAccess>, q: ReturnType<typeof PlatformAnalyticsQuery.parse>, meta: { ipAddress?: string | undefined; userAgent?: string | undefined }) => Promise<T>,
    ) {
        try {
            const data = await run(getAccess(req), PlatformAnalyticsQuery.parse(req.query), { ipAddress: req.ip, userAgent: req.get("user-agent") ?? undefined });
            res.set({ "Cache-Control": "no-store", "X-Analytics-Generated-At": data.generatedAt, "X-Analytics-Time-Zone": data.period.timezone });
            sendSuccess(res, data, message);
        } catch (e) { next(e); }
    }
}

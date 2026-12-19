import { Request, Response, NextFunction } from "express";
import { sendSuccess } from "../../../shared/utils/api-response";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { GetPlatformAnalyticsCapabilitiesUseCase } from "../usecases/get-platform-capabilities.usecase";

interface Dependencies { getPlatformAnalyticsCapabilitiesUseCase: GetPlatformAnalyticsCapabilitiesUseCase }

/* PLATFORM ANALYTICS controller (admin host). Separate from the school AnalyticsController so the two realms never share a handler.
   Nothing about a school, branch or person comes from the client; S1 has one metadata-only handler. */
export class PlatformAnalyticsController {
    constructor(private readonly d: Dependencies) {}

    capabilities = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.getPlatformAnalyticsCapabilitiesUseCase.execute(getAccess(req)), "Platform analytics capabilities retrieved successfully"); }
        catch (e) { next(e); }
    };
}

import { Request, Response, NextFunction } from "express";
import { sendSuccess } from "../../../shared/utils/api-response";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { GetAnalyticsCapabilitiesUseCase } from "../usecases/get-capabilities.usecase";

interface Dependencies { getAnalyticsCapabilitiesUseCase: GetAnalyticsCapabilitiesUseCase }

// The school is the one the host resolved (req.schoolId). Nothing about school, branch or person comes from the client.
const schoolIdOf = (req: Request): string => req.schoolId as string;

export class AnalyticsController {
    constructor(private readonly d: Dependencies) {}

    capabilities = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.getAnalyticsCapabilitiesUseCase.execute(getAccess(req), schoolIdOf(req)), "Analytics capabilities retrieved successfully"); }
        catch (e) { next(e); }
    };
}

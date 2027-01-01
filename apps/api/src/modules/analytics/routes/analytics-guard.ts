import { Request, Response, NextFunction } from "express";
import { container } from "../../../container";
import { ensureAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { AnalyticsAccessService, AnalyticsArea, AnalyticsAccess } from "../services/analytics-access.service";

/*
| requireAnalytics(area): the route guard every analytics report uses, after `authenticate` and `requireTenant`.
|   authenticate -> requireTenant -> requireAnalytics(area)  [permission, then plan entitlement]  -> controller -> resolveRange (limits)
| The decision is stored in res.locals.analytics for the controller. Plan limits are checked by the use case before any query.
*/
export const requireAnalytics = (area: AnalyticsArea) =>
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const access   = await ensureAccess(req);
            const schoolId = req.schoolId as string;
            res.locals.analytics = await container.resolve<AnalyticsAccessService>("analyticsAccessService").authorize(access, schoolId, area);
            next();
        } catch (err) { next(err); }
    };

export const analyticsAccessOf = (res: Response): AnalyticsAccess => res.locals.analytics as AnalyticsAccess;

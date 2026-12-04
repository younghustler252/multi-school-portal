import { Request, Response, NextFunction } from "express";
import { FeatureNotAvailableError } from "../../shared/errors/domain.errors";
import type { EntitlementsService } from "../../foundation/entitlements.service";
import { assertWithinPlanLimit as checkPlanLimit, LIMIT_KEYS, type LimitType } from "../../foundation/plan-limit";
export type { LimitType } from "../../foundation/plan-limit";

/*
|--------------------------------------------------------------------------
| FEATURE GATE
| Same signatures as before, now backed by entitlements (plan + school override).
|
|   requireFeature("notifications.sms")  a feature key from the registry (foundation/features.registry.ts)
|   requirePlanLimit("student")          one more record is about to be created
|   assertWithinPlanLimit(...)           for use cases that add records (bulk imports pass the batch size)
|
| Change: a "branch" limit (branches.max), and correct plural wording in the limit message.
|--------------------------------------------------------------------------
*/

export type FeatureArg = string;

const entitlements = async () => {
    // Defer loading the full application container until a request actually needs entitlements.
    const { container } = await import("../../container");
    return container.resolve<EntitlementsService>("entitlementsService");
};

// The resolved tenant wins; the token's school is only a fallback.
const schoolIdOf = (req: Request): string | null =>
    req.schoolId && req.schoolId !== "PUBLIC" ? req.schoolId : (req.auth?.schoolId ?? null);

const warn = (res: Response, key: string): void => {
    res.locals.entitlementWarnings = [...(res.locals.entitlementWarnings ?? []), key];
};

export const requireFeature = (feature: FeatureArg) => {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const schoolId = schoolIdOf(req);
            if (!schoolId) { next(new FeatureNotAvailableError(feature)); return; }

            const key      = feature;
            const decision = await (await entitlements()).checkFeature(schoolId, key);

            if (!decision.allowed) { next(new FeatureNotAvailableError(feature)); return; }
            if (decision.warn) warn(res, key);
            next();
        } catch (err) {
            next(err);
        }
    };
};

export const assertWithinPlanLimit = async (schoolId: string, type: LimitType, adding = 1): Promise<{ warn: boolean }> =>
    checkPlanLimit(await entitlements(), schoolId, type, adding);

export const requirePlanLimit = (type: LimitType, adding = 1) => {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const schoolId = schoolIdOf(req);
            if (!schoolId) { next(); return; }                    // platform-level requests have no school to limit

            const { warn: warned } = await assertWithinPlanLimit(schoolId, type, adding);
            if (warned) warn(res, LIMIT_KEYS[type]);
            next();
        } catch (err) {
            next(err);
        }
    };
};

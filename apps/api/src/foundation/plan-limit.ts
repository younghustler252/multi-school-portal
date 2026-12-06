import { PlanLimitError } from "../shared/errors/domain.errors";
import type { EntitlementsService } from "./entitlements.service";

export const LIMIT_KEYS = {
    student: "students.max",
    staff: "staff.max",
    branch: "branches.max",
} as const;

export const LIMIT_LABEL = {
    student: "students",
    staff: "staff members",
    branch: "branches",
} as const;

export type LimitType = keyof typeof LIMIT_KEYS;
type LimitChecker = Pick<EntitlementsService, "checkLimit">;

/**
 * Enforce a school's plan limit without depending on Express middleware or
 * the global application container. This can be shared by HTTP middleware
 * and application use cases through dependency injection.
 */
export const assertWithinPlanLimit = async (
    entitlements: LimitChecker,
    schoolId: string,
    type: LimitType,
    adding = 1,
): Promise<{ warn: boolean }> => {
    const key = LIMIT_KEYS[type];
    const decision = await entitlements.checkLimit(schoolId, key, adding);

    if (!decision.allowed) {
        if (decision.reason === "limit_reached") {
            throw new PlanLimitError(
                `You have reached your plan limit of ${decision.limit} ${LIMIT_LABEL[type]}. Please upgrade your plan.`,
                { key, limit: decision.limit, current: decision.current },
            );
        }

        throw new PlanLimitError(
            `Your plan does not allow adding ${LIMIT_LABEL[type]} right now. Please check your subscription.`,
            { key },
        );
    }

    return { warn: decision.warn === true };
};

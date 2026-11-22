import type { Access } from "../../../foundation/access.service";
import { FeatureNotAvailableError, PermissionDeniedError } from "../../../shared/errors/domain.errors";
import { AnalyticsEntitlements, AnalyticsEntitlementsService } from "./analytics-entitlements.service";
import { AnalyticsScope, toAnalyticsScope } from "../domain/analytics-scope";
import { ANALYTICS_FEATURE_KEYS as K } from "../analytics.features";

/*
| THE ANALYTICS ACCESS DECISION (brief section 8), in this order, stopping at the first failure:
|   1. authentication and the school's host: already done by `authenticate` + `requireTenant` before this runs
|   2. RBAC: does the person hold the area's permission (and with what scope)?      -> PERMISSION_DENIED
|   3. subscription entitlement: does the school's plan include the area?           -> FEATURE_NOT_AVAILABLE
|   4. date-range and usage limits: checked by `resolveRange` before any query     (the caller's next step)
| Subscription access never grants a person anything, and a permission never grants a school's plan anything.
|
| An AREA is one reporting screen. `attendance` is basic attendance (analytics.basic); `attendance_advanced` is
| trends and comparisons (analytics.attendance). Admissions has no source data and is not an area yet.
*/
export type AnalyticsArea =
    | "overview" | "students" | "enrolments" | "staff" | "attendance" | "attendance_advanced" | "academics" | "finance" | "export";

interface Rule { permission: string; feature: string; entitled: (e: AnalyticsEntitlements) => boolean }

const RULES: Record<AnalyticsArea, Rule> = {
    overview:            { permission: "analytics.view",         feature: K.basic,      entitled: e => e.basic },
    students:            { permission: "analytics.view",         feature: K.basic,      entitled: e => e.basic },
    enrolments:          { permission: "analytics.view",         feature: K.basic,      entitled: e => e.basic },
    staff:               { permission: "analytics.view",         feature: K.basic,      entitled: e => e.basic },
    attendance:          { permission: "analytics.view",         feature: K.basic,      entitled: e => e.basic },
    attendance_advanced: { permission: "analytics.view",         feature: K.attendance, entitled: e => e.attendance },
    academics:           { permission: "analytics.view",         feature: K.academic,   entitled: e => e.academic },
    finance:             { permission: "analytics.finance.view", feature: K.finance,    entitled: e => e.finance },
    export:              { permission: "analytics.export",       feature: K.exports,    entitled: e => e.exports },
};

export const AREA_RULES = RULES;

export interface AnalyticsAccess {
    area:         AnalyticsArea;
    schoolId:     string;
    scope:        AnalyticsScope;
    entitlements: AnalyticsEntitlements;
}

export class AnalyticsAccessService {
    constructor(private readonly d: { analyticsEntitlementsService: AnalyticsEntitlementsService }) {}

    /** Throws PERMISSION_DENIED or FEATURE_NOT_AVAILABLE; otherwise returns the caller's scope and the school's limits. */
    async authorize(access: Access, schoolId: string, area: AnalyticsArea): Promise<AnalyticsAccess> {
        const rule = RULES[area];

        if (!access.can(rule.permission)) throw new PermissionDeniedError(rule.permission);
        const scope = toAnalyticsScope(access.scopeOf(rule.permission), access.branchIds);
        if (!scope) throw new PermissionDeniedError(rule.permission);          // held only at OWN scope: no analytics for students and guardians

        const entitlements = await this.d.analyticsEntitlementsService.resolve(schoolId);
        if (!rule.entitled(entitlements)) throw new FeatureNotAvailableError(rule.feature);

        return { area, schoolId, scope, entitlements };
    }
}

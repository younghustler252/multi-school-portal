import { ANALYTICS_FEATURE_KEYS as K } from "../analytics.features";

/*
| WHAT A SCHOOL'S PLAN INCLUDES FOR ANALYTICS.
| A thin reader over the EXISTING EntitlementsService (plan + school override + subscription state). It is not a second
| resolver: the subscription status rules (trialing / active / past_due keep access, lapsed schools are on Free) and the
| school override rules all live there. This only turns feature keys into one typed object.
|
| Limits: no value = not granted = 0; null = unlimited. Everything requires analytics.basic, so a plan that grants an
| advanced area without the basic one gets nothing (a configuration mistake must not open reports).
*/
interface Decision { allowed: boolean }
interface ResolvedLike { planId: string | null; values: Map<string, { bool: boolean | null; limit: number | null }> }
export interface EntitlementsReader {
    checkFeature(schoolId: string, key: string): Promise<Decision>;
    getForSchool(schoolId: string): Promise<ResolvedLike>;
}

export interface AnalyticsEntitlements {
    basic: boolean; advanced: boolean; attendance: boolean; academic: boolean; finance: boolean; exports: boolean;
    lookbackDays: number | null;      // null = unlimited
    maxRangeDays: number | null;
    maxExportRows: number | null;
}

export const NO_ANALYTICS: AnalyticsEntitlements = {
    basic: false, advanced: false, attendance: false, academic: false, finance: false, exports: false,
    lookbackDays: 0, maxRangeDays: 0, maxExportRows: 0,
};

export class AnalyticsEntitlementsService {
    constructor(private readonly d: { entitlementsService: EntitlementsReader }) {}

    async resolve(schoolId: string): Promise<AnalyticsEntitlements> {
        const e = this.d.entitlementsService;
        const [basic, advanced, attendance, academic, finance, fees, exports, resolved] = await Promise.all([
            e.checkFeature(schoolId, K.basic), e.checkFeature(schoolId, K.advanced), e.checkFeature(schoolId, K.attendance),
            e.checkFeature(schoolId, K.academic), e.checkFeature(schoolId, K.finance), e.checkFeature(schoolId, "modules.fees"),
            e.checkFeature(schoolId, K.exports), e.getForSchool(schoolId),
        ]);
        if (!resolved.planId || !basic.allowed) return { ...NO_ANALYTICS };

        const limit = (key: string): number | null => { const v = resolved.values.get(key); return v ? v.limit : 0; };
        return {
            basic: true,
            advanced:   advanced.allowed,
            attendance: attendance.allowed,
            academic:   academic.allowed,
            finance:    finance.allowed && fees.allowed,       // finance analytics needs fee management too
            exports:    exports.allowed,
            lookbackDays:  limit(K.lookbackDays),
            maxRangeDays:  limit(K.maxRangeDays),
            maxExportRows: limit(K.maxExportRows),
        };
    }
}

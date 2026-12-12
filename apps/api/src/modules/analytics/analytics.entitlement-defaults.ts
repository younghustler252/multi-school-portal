import type { PrismaClient } from "../../generated/public/client";

/*
|--------------------------------------------------------------------------
| DEFAULT ANALYTICS ENTITLEMENTS FOR THE SYSTEM PLANS (owner-approved matrix, decision 3 and 1)
| Applied by the registry sync, ADDITIVELY: a value is written only where the plan has no row for that key, so an
| edit made in the platform console is never overwritten. Plans are found by their system key, never by display name
| in application code paths. The Free plan receives nothing: it has no paid analytics.
|
|                 basic  advanced  attendance  academic  finance  exports  lookback  max range  export rows
|   starter        yes      -          -          -        -        -        90 d      31 d         -
|   standard       yes     yes        yes        yes      yes      yes      365 d     366 d      10,000
|   premium        yes     yes        yes        yes      yes      yes     1095 d     731 d      50,000
| (lookback and maximum range are separate limits.)
|--------------------------------------------------------------------------
*/
type Grants = Record<string, boolean | number | null>;

const STARTER_GRANTS: Grants = { "analytics.basic": true, "analytics.lookback_days": 90, "analytics.max_date_range_days": 31 };
const FULL = { "analytics.basic": true, "analytics.advanced": true, "analytics.attendance": true, "analytics.academic": true, "analytics.finance": true, "analytics.exports": true } as const;

export const ANALYTICS_PLAN_DEFAULTS: Record<string, Grants> = {
    starter:  STARTER_GRANTS,
    standard: { ...FULL, "analytics.lookback_days": 365,  "analytics.max_date_range_days": 366, "analytics.max_export_rows": 10_000 },
    premium:  { ...FULL, "analytics.lookback_days": 1095, "analytics.max_date_range_days": 731, "analytics.max_export_rows": 50_000 },
};

export interface AnalyticsEntitlementSyncReport { added: string[]; kept: number; missingPlans: string[]; skippedFeatures: string[] }

/*
| FAILURE POLICY (R-04). The sync runs after the feature registry and the system plans have been synced in the same run, so:
|   skippedFeatures  FAILURE. A default names an analytics feature that is not an active definition: the registry and these
|                    defaults disagree. Nothing was granted for it; the run must exit non-zero so it is fixed, not shipped.
|   missingPlans     WARNING. A system plan is not in the database. Plans are platform-owned data; the registry cannot repair
|                    that, so it is reported loudly but does not fail the run.
| Re-running is always safe: values are added only where a plan has no row for the key, so a repeat run adds nothing.
*/
export function analyticsSyncProblems(report: AnalyticsEntitlementSyncReport): { failures: string[]; warnings: string[] } {
    const failures = report.skippedFeatures.length
        ? [`analytics entitlement defaults reference features that are not active definitions: ${report.skippedFeatures.join(", ")}`]
        : [];
    const warnings = report.missingPlans.length
        ? [`system plans not found, analytics defaults not applied to: ${report.missingPlans.join(", ")}`]
        : [];
    return { failures, warnings };
}

export async function syncAnalyticsEntitlementDefaults(prisma: PrismaClient): Promise<AnalyticsEntitlementSyncReport> {
    const report: AnalyticsEntitlementSyncReport = { added: [], kept: 0, missingPlans: [], skippedFeatures: [] };
    const defs = new Map((await prisma.featureDefinition.findMany({ where: { key: { startsWith: "analytics." }, isActive: true } })).map(d => [d.key, d]));

    for (const [systemKey, grants] of Object.entries(ANALYTICS_PLAN_DEFAULTS)) {
        const plan = await prisma.plan.findFirst({ where: { systemKey } as never });
        if (!plan) { report.missingPlans.push(systemKey); continue; }

        const existing = new Set((await prisma.planEntitlement.findMany({ where: { planId: plan.id, featureKey: { startsWith: "analytics." } } })).map(e => e.featureKey));
        for (const [key, value] of Object.entries(grants)) {
            const def = defs.get(key);
            if (!def) { if (!report.skippedFeatures.includes(key)) report.skippedFeatures.push(key); continue; }
            if (existing.has(key)) { report.kept++; continue; }

            if (def.kind === "BOOLEAN" && value === true)
                await prisma.planEntitlement.create({ data: { planId: plan.id, featureKey: key, boolValue: true, limitValue: null, enumValue: null } });
            else if (def.kind === "LIMIT" && (value === null || typeof value === "number"))
                await prisma.planEntitlement.create({ data: { planId: plan.id, featureKey: key, boolValue: null, limitValue: value as number | null, enumValue: null } });
            else continue;
            report.added.push(`${systemKey}:${key}`);
        }
    }
    return report;
}

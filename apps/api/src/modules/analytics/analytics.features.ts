import type { FeatureDef } from "../../foundation/features.registry";

/*
| ANALYTICS ENTITLEMENT KEYS (registered in foundation/features.registry.ts; resolved by the existing EntitlementsService).
| Booleans say WHICH analytics a school's plan includes; the three LIMIT keys say how much (a LIMIT of null = unlimited;
| no value at all = not granted = 0). Nothing here names a plan: values live in plan entitlements (editable in the console).
|
|   analytics.basic       overview, students, staff, enrolments, basic attendance
|   analytics.advanced    trends, comparisons and detailed filters
|   analytics.attendance  advanced attendance analysis (trends, by class, comparisons); basic attendance is in analytics.basic
|   analytics.academic    academic performance analytics
|   analytics.finance     finance analytics (the school must also have fee management; the user also needs analytics.finance.view)
|   analytics.exports     CSV export
*/
export const ANALYTICS_FEATURE_KEYS = {
    basic:        "analytics.basic",
    advanced:     "analytics.advanced",
    attendance:   "analytics.attendance",
    academic:     "analytics.academic",
    finance:      "analytics.finance",
    exports:      "analytics.exports",
    lookbackDays: "analytics.lookback_days",
    maxRangeDays: "analytics.max_date_range_days",
    maxExportRows: "analytics.max_export_rows",
} as const;

export const ANALYTICS_FEATURES: FeatureDef[] = [
    { key: "analytics.basic",      kind: "BOOLEAN", module: "analytics", name: "Basic analytics", description: "School overview, students, staff, enrolments and basic attendance statistics" },
    { key: "analytics.advanced",   kind: "BOOLEAN", module: "analytics", name: "Advanced analytics", description: "Historical trends, comparisons and detailed filters", requires: ["analytics.basic"] },
    { key: "analytics.attendance", kind: "BOOLEAN", module: "analytics", name: "Attendance analytics", description: "Advanced attendance analysis: trends, by class, comparisons", requires: ["analytics.basic"] },
    { key: "analytics.academic",   kind: "BOOLEAN", module: "analytics", name: "Academic analytics", description: "Academic performance analytics from published results", requires: ["analytics.basic"] },
    { key: "analytics.finance",    kind: "BOOLEAN", module: "analytics", name: "Finance analytics", description: "Fees invoiced, collected, outstanding and collection rates", requires: ["analytics.basic", "modules.fees"] },
    { key: "analytics.exports",    kind: "BOOLEAN", module: "analytics", name: "Analytics CSV export", requires: ["analytics.basic"] },
    { key: "analytics.lookback_days",       kind: "LIMIT", module: "analytics", name: "Analytics historical lookback", description: "How many days back a report may start", unit: "days" },
    { key: "analytics.max_date_range_days", kind: "LIMIT", module: "analytics", name: "Analytics maximum date range", description: "The longest period one report may cover", unit: "days" },
    { key: "analytics.max_export_rows",     kind: "LIMIT", module: "analytics", name: "Analytics maximum export rows", description: "Most rows in one CSV export", unit: "rows" },
];

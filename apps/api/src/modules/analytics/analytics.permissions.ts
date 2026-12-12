/*
| ANALYTICS PERMISSION KEYS (registered in foundation/permissions.registry.ts; no parallel permission system).
|
| analytics.view          the school analytics screens (overview, students, staff, attendance, academics).
|                         ALL: school-wide. BRANCH: only the person's own branches. ASSIGNED: a teacher, only the
|                         classes and subjects they lead or teach (the underlying module's own scope still applies).
| analytics.finance.view  finance analytics. School-wide only in the first release, and still needs the plan's finance
|                         analytics entitlement: a plan never grants a person access by itself.
| analytics.export        download analytics as CSV (also needs the plan's export entitlement).
|
| Subscription entitlements (analytics.basic, ...) decide what a SCHOOL may use; these permissions decide what a PERSON may do.
| Both must pass.
|
| Role templates: the first foundation stage (R5.1 Part 1) does not modify role templates. The school admin holds these keys through
| the all-access template and any other role receives them through the role editor. The R5.1 rollout plans exact, reviewed template
| grants in later stages (analytics.view for principal ALL and branch_principal BRANCH; analytics.finance.view for bursar ALL), each
| pending owner approval and each with an exact Events regression-guard entry. This comment must not be read as meaning that
| templates stay unchanged for the full rollout.
|
| platform.analytics.view is deliberately NOT registered yet: no platform endpoint exists and the key is an open owner decision
| (R-07). It is added with Stage 4 Platform Analytics, not here.
*/
export const ANALYTICS_PERMISSIONS = [
    { key: "analytics.view",         realm: "SCHOOL",   module: "analytics", scopes: ["ALL", "BRANCH", "ASSIGNED"], personas: ["STAFF"], label: "View school analytics" },
    { key: "analytics.finance.view", realm: "SCHOOL",   module: "analytics", scopes: ["ALL"],                       personas: ["STAFF"], label: "View finance analytics", isSensitive: true },
    { key: "analytics.export",       realm: "SCHOOL",   module: "analytics", scopes: ["ALL", "BRANCH"],             personas: ["STAFF"], label: "Export analytics as CSV", isSensitive: true },
] as const;

export type AnalyticsPermissionKey = typeof ANALYTICS_PERMISSIONS[number]["key"];

/*
| ANALYTICS PERMISSION KEYS (registered in foundation/permissions.registry.ts; no parallel permission system).
|
| analytics.view          the school analytics screens (overview, students, staff, attendance, academics).
|                         ALL: school-wide. BRANCH: only the person's own branches. ASSIGNED: a teacher, only the
|                         classes and subjects they lead or teach (the underlying module's own scope still applies).
| analytics.finance.view  finance analytics. School-wide only in the first release, and still needs the plan's finance
|                         analytics entitlement: a plan never grants a person access by itself.
| analytics.export        download analytics as CSV (also needs the plan's export entitlement).
| platform.analytics.view platform-wide analytics across schools. Platform staff only; independent of any school plan.
|
| Subscription entitlements (analytics.basic, ...) decide what a SCHOOL may use; these permissions decide what a PERSON may do.
| Both must pass. Role templates are not changed by this module: grant the keys through the role editor or in a reviewed
| role-template change.
*/
export const ANALYTICS_PERMISSIONS = [
    { key: "analytics.view",         realm: "SCHOOL",   module: "analytics", scopes: ["ALL", "BRANCH", "ASSIGNED"], personas: ["STAFF"], label: "View school analytics" },
    { key: "analytics.finance.view", realm: "SCHOOL",   module: "analytics", scopes: ["ALL"],                       personas: ["STAFF"], label: "View finance analytics", isSensitive: true },
    { key: "analytics.export",       realm: "SCHOOL",   module: "analytics", scopes: ["ALL", "BRANCH"],             personas: ["STAFF"], label: "Export analytics as CSV", isSensitive: true },
    { key: "platform.analytics.view", realm: "PLATFORM", module: "analytics", scopes: ["ALL"],                      personas: ["STAFF"], label: "View platform analytics across schools", isSensitive: true },
] as const;

export type AnalyticsPermissionKey = typeof ANALYTICS_PERMISSIONS[number]["key"];

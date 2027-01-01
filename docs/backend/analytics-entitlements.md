# Analytics Entitlements (Proposal)

> **Status:** Revision 2. Defaults **approved by the owner** (decision 3); implementation not started. Confirm production plan data before seeding (audit D11).
> **Basis:** Plans seeded in code are Free, Starter, Standard, Premium. Plans are console-editable data, so the real database must be checked before approval (D11). No plan names or prices change.

## Keys (use the existing registry and entitlement service)

| Key | Kind | Meaning |
|---|---|---|
| `analytics.basic` | BOOLEAN | Basic School Analytics |
| `analytics.advanced` | BOOLEAN | Advanced Analytics (trends, comparisons, filters) |
| `analytics.attendance` | BOOLEAN | Advanced attendance analytics |
| `analytics.academic` | BOOLEAN | Academic analytics |
| `analytics.finance` | BOOLEAN | Finance analytics (also needs `modules.fees`) |
| `analytics.exports` | BOOLEAN | CSV export |
| `analytics.lookback_days` | LIMIT | how far back a query may start; `null` unlimited |
| `analytics.max_date_range_days` | LIMIT | longest single range |
| `analytics.max_export_rows` | LIMIT | rows per export |
| `platform.analytics.view` | platform permission (R5.2.1 / S1) | **Defined in code** in `analytics.permissions.ts`: PLATFORM realm, scope `ALL`, platform `STAFF` only, sensitive (owner decision OD-1). **Not a plan entitlement:** the platform is not a plan holder and school `analytics.*` features are not used. **No role template grants it, no school role can hold it, and there is no automatic grant.** It is **not synced to any database** by this change; the sync and any deployment of the route are blocked by the D3 gate (first-deployment role/member inventory and effective-access approval by the owner; a platform `grantsAll` role holds every platform key without a registry lookup). Revenue metrics will additionally require `platform.subscriptions.view` (D2) |

Existing keys already align: `reports.advanced` and `finance.reports.accountant` are on Standard and above. Mapping Advanced and Finance to Standard and above keeps the plan story consistent.

## Approved default matrix (applied as plan-entitlement data, never as code branches on plan names)

| Plan | Basic | Advanced | Attendance | Academic | Finance | Lookback | Max range | Exports | Max export rows |
|---|---|---|---|---|---|---|---|---|---|
| Free | no | no | no | no | no | n/a | n/a | no | n/a |
| Starter | yes | no | no | no | no | 90 days | 31 days | no | n/a |
| Standard | yes | yes | yes | yes | yes* | 365 days | 366 days | yes | 10,000 |
| Premium | yes | yes | yes | yes | yes* | 1,095 days | 731 days | yes | 50,000 |

Notes:
- \* Finance Analytics needs **both** the plan entitlement and the explicit user permission `analytics.finance.view`; plan access never grants staff access.
- Max range figures (31, 366, 731 days) were my proposal and are inside the approved lookbacks; the owner approved lookback and export limits, so **confirm the max-range numbers**.
- Implement by inserting `FeatureDefinition` and `PlanEntitlement` rows from the registry sync, keyed by feature key; controllers call `requireFeature`/the entitlement service only. Platform Analytics is a separate platform-realm permission, not a school plan feature.
- Free is not paid; Basic is not granted automatically (brief). A school lapsed to Free (after grace) loses analytics access but **keeps all data**.
- Starter as the lowest paid tier receives Basic Analytics, satisfying "every paid plan".
- Lookback and range numbers are performance-driven: Premium schools are unlimited in students, so large ranges are costly until measured. Revisit after Phase 5 query measurements.
- School-specific overrides already exist (`SchoolEntitlementOverride`) and apply unchanged.

## Behaviour

- Resolved through `EntitlementsService`; no separate resolver; no plan names in controllers.
- Statuses `trialing`, `active`, `past_due` keep entitlements; grace is the central policy (default 7 days). After lapse the school is on Free and analytics is denied.
- Scheduled downgrades take effect at `currentPeriodEnd` via the billing lifecycle job; until then current entitlements hold.
- 30-second entitlement cache: a downgrade may linger up to 30 s per process unless `invalidate(schoolId)` is called.
- Limits are checked before any expensive query; over-limit requests return a stable error, never a silently truncated report.
- Exports re-check entitlement and permission when the file is released.

## Reading limits

`analytics.lookback_days`, `analytics.max_date_range_days` and `analytics.max_export_rows` are `LIMIT` features (`null` means unlimited, no row means not granted). `checkLimit` expects a usage meter and throws without one, so Analytics reads resolved values from `EntitlementsService.getForSchool(...)` (small read helper in the entitlement service, no second resolver).

## Open item

- **D12:** "Platform Analytics remains separately entitled": confirm the entitlement is the platform permission and platform-staff role assignment, since platform staff are not on a school plan.

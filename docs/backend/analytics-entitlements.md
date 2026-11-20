# Analytics Entitlements (Proposal)

> **Status:** For owner approval (decision D3). Numbers are proposals, not implemented.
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
| `platform.analytics` | not a plan key | platform analytics is a platform-realm permission, not a school entitlement (brief 2.2). A separate platform entitlement would be a platform-staff concept; **confirm** (D12) |

Existing keys already align: `reports.advanced` and `finance.reports.accountant` are on Standard and above. Mapping Advanced and Finance to Standard and above keeps the plan story consistent.

## Proposed matrix

| Plan | Basic | Advanced | Attendance | Academic | Finance | Lookback | Max range | Exports | Max export rows |
|---|---|---|---|---|---|---|---|---|---|
| Free | no | no | no | no | no | n/a | n/a | no | n/a |
| Starter | yes | no | no | no | no | 90 days | 31 days | no | n/a |
| Standard | yes | yes | yes | yes | yes | 365 days | 366 days | yes | 10,000 |
| Premium | yes | yes | yes | yes | yes | 1,095 days | 731 days | yes | 50,000 |

Notes:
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

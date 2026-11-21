# Analytics API Contract (Proposal)

> **Status:** Revision 3. Stage 1 implemented: `GET /analytics/capabilities` and the shared foundation. Report endpoints are added in Stages 2 to 5. Envelopes verified against `shared/utils/api-response.ts`. Add types to `packages/contracts` in the implementation PR (CONTRIBUTING rule 7).

## Routes

School (host-resolved tenant; guards: `authenticate`, `requireTenant`, `requirePermission`, entitlement):

| Route | Entitlement | Permission |
|---|---|---|
| `GET /analytics/capabilities` | none (authenticated) | `analytics.view` or any analytics key |
| `GET /analytics/overview` | `analytics.basic` | `analytics.view` |
| `GET /analytics/students` | `analytics.basic` | `analytics.view` + `students.view` |
| `GET /analytics/staff` | `analytics.basic` | `analytics.view` + `staff.view` |
| `GET /analytics/attendance` | `analytics.basic` (trends/class: `analytics.attendance`) | `analytics.view` + `attendance.view` |
| `GET /analytics/academics` | `analytics.academic` | `analytics.view` + `grades.view` |
| `GET /analytics/finance` | `analytics.finance` + `modules.fees` | `analytics.finance.view` + `fees.reports.view` |
| `GET /analytics/admissions` | n/a | returns `available: false` until a source exists |
| `GET /analytics/exports/:key` | `analytics.exports` | `analytics.export` + the report's own permission |

Platform (admin host): `GET /platform/analytics/{overview,users,schools,subscriptions}` with `platform.analytics.view`.

## Query parameters (school)

`from`, `to` (school-local `YYYY-MM-DD`, half-open `[from, to)`), `granularity` (`day|week|month`), `weekStart` (`monday` default), `branchId`, `classId`, `termId`, `compareTo` (`previous_period`), `page`, `limit` for detail lists (existing convention: default 20, max 100). `schoolId` is **never** accepted; tenant comes from the host.

## Response shape

Success follows the existing envelope `{ success, message, data }`; paginated detail lists add `meta { total, page, limit, totalPages, hasNext, hasPrev }`.

```json
{
  "success": true,
  "message": "Attendance analytics retrieved successfully",
  "data": {
    "period": { "from": "2026-11-01", "to": "2026-12-01", "timezone": "Africa/Lagos", "utcFrom": "2026-10-31T23:00:00.000Z", "utcTo": "2026-11-30T23:00:00.000Z" },
    "scope": { "level": "ALL|BRANCH|ASSIGNED", "branchIds": [] },
    "metrics": { "attendanceRate": { "value": 94.2, "available": true } },
    "series": [],
    "dataQuality": [],
    "generatedAt": "2026-11-21T09:00:00.000Z"
  }
}
```

- Money: integer kobo strings. Unavailable metric: `{ value: null, available: false, reason }`. Zero is `value: 0`.
- Platform responses add `coverage: { schoolsTotal, schoolsReadable, schoolsFailed }` and `partial: true` when any school could not be read; failed school ids are returned to platform admins only.
- Admissions returns `available: false, reason: "no_source_data"`.

Error responses follow `{ success: false, message, code, details? }`; clients branch on `code`.

## Error codes (stable)

| Code | HTTP | When |
|---|---|---|
| `FEATURE_NOT_AVAILABLE` | 403 | entitlement missing (existing) |
| `PERMISSION_DENIED` | 403 | permission missing (existing) |
| `ANALYTICS_LOOKBACK_EXCEEDED` | 403 | `from` earlier than plan lookback; details: `limitDays` |
| `ANALYTICS_RANGE_TOO_LARGE` | 403 | range longer than plan maximum; details: `limitDays` |
| `ANALYTICS_EXPORT_ROWS_EXCEEDED` | 403 | export larger than plan row limit; details: `limitRows` |
| `ANALYTICS_INVALID_RANGE` | 400 | bad dates, `from >= to`, future period |
| `ANALYTICS_TIMEZONE_CHANGE_IN_RANGE` | 409 | range spans a school timezone change and splitting is not requested (decision D5) |
| `ANALYTICS_PARTIAL_RESULT` | n/a | not an error: `partial: true` on platform responses |
| `ANALYTICS_BRANCH_FORBIDDEN` | 403 | branch outside the caller's scope |
| `VALIDATION_ERROR` | 400 | existing |
| `RATE_LIMITED` | 429 | existing |

## Capabilities (`GET /analytics/capabilities`)

Returns, for the current school and caller: which analytics areas are entitled, the numeric limits (`lookbackDays`, `maxDateRangeDays`, `maxExportRows`), which analytics permissions and scopes the caller holds, and the school's timezone. `/users/me/permissions` is **not changed**.

## Open items

- **D5:** ranges spanning a timezone change: recommend splitting by effective period and returning one series per zone; reject only if the caller asks for a single bucket.
- **D13:** branch-scoped Finance Analytics (needs a new scoped permission); v1 is school-wide finance only.
- **D14:** payment day source: `paidAt` rule in audit section 14, or the journal entry date.

## Implementation status

| Route | Stage | State |
|---|---|---|
| `GET /analytics/capabilities` | 1 | implemented (any analytics permission; not plan-gated) |
| `GET /analytics/overview`, `/students`, `/staff`, `/attendance` | 2 | not started |
| `GET /analytics/academics`, `/finance`, CSV exports | 3 | not started |
| `GET /platform/analytics/*` | 4 | not started |

**Guard order for every report route:** `authenticate`, `requireTenant`, `requireAnalytics(area)` (permission, then plan entitlement), then `resolveRange` (lookback, maximum range, future dates) **before** any query runs.

**Error codes implemented (Stage 1):** `ANALYTICS_INVALID_RANGE` (400), `ANALYTICS_LOOKBACK_EXCEEDED` (403), `ANALYTICS_RANGE_TOO_LARGE` (403), `ANALYTICS_TOO_MANY_BUCKETS` (400), `ANALYTICS_BRANCH_FORBIDDEN` (403), `ANALYTICS_EXPORT_ROWS_EXCEEDED` (403, used from Stage 3), plus the existing `FEATURE_NOT_AVAILABLE` and `PERMISSION_DENIED`. `ANALYTICS_TIMEZONE_CHANGE_IN_RANGE` is **not used**: decision 3 splits such ranges into segments instead of refusing them.

**Period shape (final):** responses carry `period.segments[]`, one per time zone the school used in the range, each with its local dates and half-open UTC bounds; segments tile time exactly. Types are in `packages/contracts/src/analytics.ts`.

**Capabilities response:** see `AnalyticsCapabilities` in the contracts package. Day grouping is capped at 400 points per report.

**Role grants:** no role template was changed. The keys `analytics.view`, `analytics.finance.view`, `analytics.export` and `platform.analytics.view` are registered; a school admin holds them automatically, other roles receive them through the role editor or a reviewed template change (Stage 2 proposes the template change together with its guard-test update).

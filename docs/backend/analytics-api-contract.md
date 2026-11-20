# Analytics API Contract (Proposal)

> **Status:** Draft for review. Not implemented. **VERIFY** the success envelope against `shared/utils/api-response.ts` and add types to `packages/contracts` in the implementation PR.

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

`from`, `to` (school-local `YYYY-MM-DD`, half-open `[from, to)`), `granularity` (`day|week|month`), `weekStart` (`monday` default), `branchId`, `classId`, `termId`, `compareTo` (`previous_period`), `page`, `pageSize` for detail lists. `schoolId` is **never** accepted; tenant comes from the host.

## Response shape (conceptual)

```json
{
  "success": true,
  "data": {
    "period": { "from": "2026-11-01", "to": "2026-12-01", "timezone": "Africa/Lagos", "utcFrom": "...", "utcTo": "..." },
    "scope": { "level": "ALL|BRANCH|ASSIGNED", "branchIds": [] },
    "metrics": { "attendanceRate": { "value": 94.2, "available": true } },
    "series": [],
    "generatedAt": "..."
  }
}
```

Money fields are integer kobo strings. A metric the source cannot supply returns `value: null, available: false, reason`.

## Error codes (stable)

| Code | HTTP | When |
|---|---|---|
| `FEATURE_NOT_AVAILABLE` | 403 | entitlement missing (existing) |
| `PERMISSION_DENIED` | 403 | permission missing (existing) |
| `ANALYTICS_LOOKBACK_EXCEEDED` | 403 | `from` earlier than plan lookback; details: `limitDays` |
| `ANALYTICS_RANGE_TOO_LARGE` | 403 | range longer than plan maximum; details: `limitDays` |
| `ANALYTICS_EXPORT_ROWS_EXCEEDED` | 403 | export larger than plan row limit; details: `limitRows` |
| `ANALYTICS_INVALID_RANGE` | 400 | bad dates, `from >= to`, future period |
| `ANALYTICS_BRANCH_FORBIDDEN` | 403 | branch outside the caller's scope |
| `VALIDATION_ERROR` | 400 | existing |
| `RATE_LIMITED` | 429 | existing |

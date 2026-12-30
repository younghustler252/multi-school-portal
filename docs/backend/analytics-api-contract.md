# Analytics API Contract

> **Status:** Revision 8 (R5.1 Parts 1–3: school analytics). **Implemented:** `GET /analytics/capabilities` (Part 1); `GET /analytics/{overview,students,enrolments,staff,attendance}` (Part 2); and `GET /analytics/{academics,finance,exports/:key}` (Part 3). The school-level R5.1 implementation is complete in `analytics-module`, subject to the production/staging verification gates recorded in the Analytics audit and query-plan documents. **Platform analytics (R5.2.1 / S1) adds only `GET /platform/analytics/capabilities`** (availability metadata, no metric data); `platform.analytics.view` is defined in code (not synced to any database; no grants; D3 gate) and **no platform metric endpoint exists**. The overview `accounts` section remains unreleased (`not_released`). **R5.2.3 / S3 adds `GET /platform/analytics/{overview,schools,users}`** (platform-owned P-1..P-5, public database only; see "Platform metrics (S3)" below); **R5.2.4 / S4 adds `GET /platform/analytics/subscriptions`** (P-6, P-9, P-10, P-11; see "Subscription and revenue metrics (S4)" below); every tenant-derived section is not implemented. Envelopes verified against `shared/utils/api-response.ts`.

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

Platform (admin host): **implemented in S1: `GET /platform/analytics/capabilities` only** (see "Platform analytics capabilities" below). **R5.2.3 / S3 implemented:** `GET /platform/analytics/{overview,schools,users}`. **R5.2.4 / S4 implemented:** `GET /platform/analytics/subscriptions`. **Not implemented:** any `include=tenant` section (S5). Its permission, `platform.analytics.view`, is defined in the code registry (R5.2.1 / S1, sensitive, `ALL`, platform `STAFF` only) but is **not synced to any database and not granted to any role or role template**.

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
| `ANALYTICS_EXPORT_UNAVAILABLE` | 422 | the report behind an export could not be computed completely (for example an enrolment trend over too many records); no file is made, never an empty one; details: `reason` |
| `ANALYTICS_INVALID_RANGE` | 400 | bad dates, `from >= to`, future period |
| `ANALYTICS_TIMEZONE_CHANGE_IN_RANGE` | 409 | range spans a school timezone change and splitting is not requested (decision D5) |
| `ANALYTICS_PARTIAL_RESULT` | n/a | not an error: `partial: true` on platform responses |
| `ANALYTICS_BRANCH_FORBIDDEN` | 403 | branch outside the caller's scope |
| `VALIDATION_ERROR` | 400 | existing |
| `RATE_LIMITED` | 429 | existing |

## Capabilities (`GET /analytics/capabilities`)

Returns, for the current school and caller: which analytics areas are entitled, the numeric limits (`lookbackDays`, `maxDateRangeDays`, `maxExportRows`), which analytics permissions and scopes the caller holds, and the school's timezone. `/users/me/permissions` is **not changed**.

## Platform analytics capabilities (R5.2.1 / S1; `GET /platform/analytics/capabilities`, admin host)

**Metadata only.** S1 ships this one route. It returns what the platform analytics API will offer and why each area is not offered yet. It returns **no metric value, count, total, amount, school, tenant or person data**, reads no school database, and is not audit-logged (D8 covers tenant fan-out and revenue reads only). The metric routes (`overview`, `schools`, `users`, `subscriptions`) are described in their own sections below.

- **Guard:** `authenticate`, then `requirePermission("platform.analytics.view")`. The key is PLATFORM realm, scope `ALL`, platform `STAFF` only, **sensitive** (owner decision OD-1). Revenue figures, when they ship, will additionally require `platform.subscriptions.view` (D2). A school session can never hold the key: `Access.can()` is false for a `platform.` key in a school session (even a school admin with `grantsAll`). Refusals: no token 401; a platform member without the key 403 `PERMISSION_DENIED`; a school session on a school host 403 `PERMISSION_DENIED`; a school session on the admin host 403 `TENANT_MISMATCH`; a platform session on a school host 403 (`TENANT_MISMATCH` from the global tenant check, with `PLATFORM_SESSION_IN_SCHOOL` as defence in depth).
- **Envelope:** the standard `sendSuccess` envelope, message "Platform analytics capabilities retrieved successfully".

```json
{ "success": true, "message": "Platform analytics capabilities retrieved successfully",
  "data": {
    "generatedAt": "2026-12-19T12:00:00.000Z",
    "timezone": { "effective": "Africa/Lagos", "source": "platform_settings" },
    "permissions": { "view": "ALL", "subscriptionsView": "ALL" },
    "areas": {
      "overview":        { "available": false, "reason": "not_released" },
      "schools":         { "available": false, "reason": "not_released" },
      "users":           { "available": false, "reason": "not_released" },
      "subscriptions":   { "available": false, "reason": "not_released" },
      "revenue":         { "available": false, "reason": "not_released" },
      "tenant":          { "available": false, "reason": "not_released" },
      "trials":          { "available": false, "reason": "no_source_data" },
      "lifecycleTrends": { "available": false, "reason": "deferred" },
      "mrrArrChurn":     { "available": false, "reason": "deferred" },
      "engagement":      { "available": false, "reason": "deferred" },
      "distinctPeople":  { "available": false, "reason": "deferred" }
    } } }
```

- **`timezone` (D5):** `effective` is `PlatformSettings.defaultTimezone` when it is a valid IANA zone, otherwise `Africa/Lagos`. `source` is `"platform_settings"` or `"fallback"` (the settings row is missing or the stored value is not a valid zone). It is read with a read-only `findFirst` that selects only that column: nothing is created or written.
- **`permissions`:** the caller's scope for each key, or `null`. `subscriptionsView` is `null` without `platform.subscriptions.view`.
- **Platform reason vocabulary (closed; separate from the school one, which is unchanged):**

| `reason` | Meaning |
|---|---|
| `not_released` | Planned; its endpoint is not built yet (every planned area in S1) |
| `permission_missing` | The caller lacks a needed permission (`subscriptions` and `revenue` without `platform.subscriptions.view`) |
| `deferred` | Deferred by the owner: no defensible definition yet (lifecycle trends, MRR/ARR/churn, engagement, distinct people) |
| `no_source_data` | The data needed does not exist (trials: no trial is ever created) |

`not_requested` is **not** a capabilities reason. It is reserved for a later request-specific metric response (for example a tenant section not asked for with `include=tenant`). No area is `available: true` in S1.

- **Deployment gate (D3, owner decision OD-2):** no build containing this route or key may be deployed to an environment with platform roles until the first-deployment role/member inventory, active/inactive assignments, `grantsAll` exposure and D2 effective-access impact are reviewed and the owner approves the impact. Reason: `Access.can()` grants every key to a platform role with `grantsAll` without consulting the registry, so deploying the route exposes it to such roles even before any registry sync. Registry synchronization is a separate step behind the same gate. SchoolOS has never been deployed; this gate is outstanding.

## Open items

- **D5:** ranges spanning a timezone change: recommend splitting by effective period and returning one series per zone; reject only if the caller asks for a single bucket.
- **D13:** branch-scoped Finance Analytics (needs a new scoped permission); v1 is school-wide finance only.
- **D14:** payment day source: `paidAt` rule in audit section 14, or the journal entry date.

## Implementation status

| Route | Part | State |
|---|---|---|
| `GET /analytics/capabilities` | 1 | **implemented** (any analytics permission; not plan-gated) |
| `GET /analytics/overview`, `/students`, `/enrolments`, `/staff`, `/attendance` | 2 | **implemented** (analytics permission + plan, then the module's own permission and scope; `overview.sections.accounts` is `not_released`) |
| `GET /analytics/academics`, `/finance`, `/exports/:key` | 3 | **implemented** (Issue #122): analytics permission + plan, then the module's own permission and scope; exports add `analytics.export` and the plan's export entitlement |
| `GET /platform/analytics/capabilities` | R5.2.1 / S1 | implemented (metadata only); `platform.analytics.view` defined in code, not synced, not granted (D3) |
| `GET /platform/analytics/{overview,schools,users}` | R5.2.3 / S3 | implemented (platform-owned P-1..P-5; public database only; `platform.analytics.view`) |
| `GET /platform/analytics/subscriptions` | R5.2.4 / S4 | implemented (P-6, P-9, P-10, P-11; public database only; requires BOTH `platform.analytics.view` and `platform.subscriptions.view`) |

**Capabilities and released areas:** `RELEASED_AREAS` is `overview, students, enrolments, staff, attendance, attendance_advanced, academics, finance, export` after Part 3. (Before Part 3, `academics`, `finance` and `export` read `{ available: false, reason: "not_released" }` until Part 3, so a client never links to a screen that returns 404.) Precedence: `permission_missing`, then `plan_not_included`, then `not_released`. Each later part releases its areas by adding them to `RELEASED_AREAS`.

**Guard order for every report route:** `authenticate`, `requireTenant`, `requireAnalytics(area)` (permission, then plan entitlement), then `resolveRange` (lookback, maximum range, future dates) **before** any query runs.

**Error codes implemented (Part 1):** `ANALYTICS_INVALID_RANGE` (400), `ANALYTICS_LOOKBACK_EXCEEDED` (403), `ANALYTICS_RANGE_TOO_LARGE` (403), `ANALYTICS_TOO_MANY_BUCKETS` (400), `ANALYTICS_BRANCH_FORBIDDEN` (403), `ANALYTICS_EXPORT_ROWS_EXCEEDED` (403, used from Part 3), plus the existing `FEATURE_NOT_AVAILABLE` and `PERMISSION_DENIED`. `ANALYTICS_TIMEZONE_CHANGE_IN_RANGE` is **not used**: decision 3 splits such ranges into segments instead of refusing them.

**Period shape (final):** responses carry `period.segments[]`, one per time zone the school used in the range, each with its local dates and half-open UTC bounds; segments tile time exactly. Types are in `packages/contracts/src/analytics.ts`.

**Capabilities response:** see `AnalyticsCapabilities` in the contracts package. Day grouping is capped at 400 points per report.

**Role grants (staged; accurate for the whole rollout):** Part 1 introduced **no role-template grants**. **Part 2 adds exactly two, owner-approved in Issue #114:** `principal` `analytics.view` `ALL` and `branch_principal` `analytics.view` `BRANCH`, each with an exact entry in the Events regression guard (`laterAdditions`) and in the permission-matrix tests. **Part 3 adds no role-template grant at all.** The proposed `bursar` `analytics.finance.view` `ALL` is **still pending owner approval** and is not in this change, and no export grant (`analytics.export`) is added to any template. No template receives `analytics.export` or `platform.analytics.view`. Until the bursar grant is approved, finance analytics is reachable only by the school admin (all-access template) and by roles the school edits to include `analytics.finance.view` together with `fees.reports.view`. The school admin holds every key through the all-access template; any other role receives them through the role editor. Templates are editable, so existing schools do not receive a new grant automatically: it needs `sync:registries` then `sync:school-roles` (dry-run first, see the testing document for the recorded dry-run). A school that customised a role keeps it as it is (the sync lists it for a manual decision). The earlier statement that no role template was changed described only the first stage and must not be read as covering the full rollout.

## Part 2 (implemented): basic school reports

All take the query `from`, `to` (school-local `YYYY-MM-DD`, `to` exclusive; omit both for the month so far), optional `granularity` (`day|week|month`, trend series), `weekStart`, and `branchId` (narrows only). Types: `packages/contracts/src/analytics.ts`.

| Endpoint | Area | Also needs | Returns |
|---|---|---|---|
| `GET /analytics/overview` | overview | nothing (each section needs its own module permission) | `sections.students / staff / attendance / accounts`; a section the caller may not see is `{ available:false, reason: "permission_missing" }`. **`accounts` is always `{ available:false, reason: "not_released" }` in Part 2** (no existing permission governs account visibility; owner decision pending) |
| `GET /analytics/students` | students | `students.view` | headcount snapshot (active, inactive, graduated) and `byBranch` |
| `GET /analytics/enrolments` | enrolments | `enrolment.view`, `students.view` | `newEnrolments` with previous-period comparison, current-term status counts, optional `series`, `dataQuality` |
| `GET /analytics/staff` | staff | `staff.view` at all-school or branch scope | active staff, `newStaff` comparison, exits, `byBranch`, optional `series` |
| `GET /analytics/attendance` | attendance | `attendance.view` | summary, `rate` comparison, `byBranch`, optional `series`, `dataQuality` |

**Rules that apply to every report**
- **Authorization order:** authenticate, tenant, analytics permission, plan entitlement, then the underlying module permission, then the range checks. A person sees the **intersection** of the analytics scope and the module scope. A branch filter outside the caller's branches is `ANALYTICS_BRANCH_FORBIDDEN`; a class-scoped teacher cannot choose a branch.
- **Plan limits run before any query:** lookback and maximum range are separate limits; an out-of-range request is refused with the limit in the error, never shortened.
- **Trend `series` is an advanced feature:** requesting `granularity` on a plan without `analytics.advanced` (staff, enrolments) or `analytics.attendance` (attendance) returns `FEATURE_NOT_AVAILABLE`. Without `granularity` the report is the basic summary. Series are returned per timezone segment; day groupings are capped at 400 points.
- **Previous period** is the same length immediately before. If it is older than the plan's lookback the comparison is withheld (`previousAvailable:false`, `previousReason:"beyond_plan_lookback"`), never shown partly. A previous value of 0 gives `changePct: null`.
- **Zero vs unavailable:** a real zero is `{ value: 0, available: true }`. A school with no current term gets `currentTerm: { available:false, reason:"no_current_term" }`. No attendance in the period gives `rate: null` with zero counts.
- **Enrolments are recorded data, not a definitive admission figure.** The response says so: `basis: "first_recorded_enrolment"`, `isDefinitiveAdmissionFigure: false`, and `dataQuality` carries `ENROLMENT_RECORDED_NOT_ADMISSION` (always), `ENROLMENT_STATUS_HAS_NO_HISTORY` (always) and `ENROLMENT_BULK_RECORDING_DETECTED` (when one day holds at least half of at least 20 records). Display those notes next to the figure.
- **Attendance:** the rate is (present + late) / (present + late + absent); excused marks are left out of both; the rate is `null` (not 0) when nothing was counted; published calendar holidays are left out of every figure; future days are refused by the range check; figures are read live, so a correction shows in the next response.
- **Capabilities** marks areas whose endpoints are not built yet as `not_released` (in force from Part 1; see Implementation status).

## Part 3 (implemented): academics, finance, exports

| Endpoint | Area | Also needs | Notes |
|---|---|---|---|
| `GET /analytics/academics?termId&branchId&classId&subjectId` | academics (`analytics.academic`) | `grades.view` | one term, not a date range; default the current term |
| `GET /analytics/finance?from&to&granularity&weekStart` | finance (`analytics.finance` and fee management) | `analytics.finance.view` and `fees.reports.view`, both school-wide | strict query: `branchId` is refused (400); money is whole kobo as strings |
| `GET /analytics/exports/:key` | export (`analytics.exports`) | `analytics.export` plus the exported report's own analytics access, then its module permission and scope | returns `text/csv`, not the JSON envelope |

**Export keys:** `enrolments-trend`, `staff-trend`, `attendance-trend`, `attendance-by-branch`, `academics-by-class`, `academics-by-subject`, `finance-collections`, `finance-summary`. Trend exports default to monthly. An export runs the same report code as the screen, so tenant, permission, scope, plan limits, date range and data-quality rules are identical; nothing is computed twice and nothing wider than the screen is released. A finance export refuses `branchId` exactly as the report does. A report that could not be computed completely is refused with `ANALYTICS_EXPORT_UNAVAILABLE`, never written empty, and more rows than the plan's export limit is `ANALYTICS_EXPORT_ROWS_EXCEEDED`, never cut short.

**Export response:** `Content-Type: text/csv; charset=utf-8` (UTF-8 BOM first so a spreadsheet reads it correctly), `Content-Disposition: attachment; filename="analytics-<key>-<period>.csv"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Analytics-Generated-At`, `X-Analytics-Period`, `X-Analytics-Rows`, `X-Analytics-Time-Zone` and, when the report has data-quality notes, `X-Analytics-Data-Quality` (their codes, comma-separated). The CSV stays a clean table: the caveat that qualifies a figure is in its column label (for example "New enrolments (first recorded, not admissions)", "Received (journal date)"). The CORS configuration exposes these headers and `Content-Disposition` so the web app on another origin can read the file name and metadata. Cells that would run as a spreadsheet formula (a leading `=`, `+`, `-` or `@`) are defused by the shared CSV writer. Money is written in naira from exact kobo. Aggregate tables only: no student, guardian or payer rows. Exports are generated and released in the same request and nothing is stored for later download, so access and entitlement are checked at the moment the file is handed over. Every export is audit-logged (`analytics.exported`) with who, which export, filters, period, time zone, row count and data-quality codes.

**Export rate limit:** 10 exports per signed-in user per minute (`analyticsExportLimiter`, on the existing rate-limit infrastructure and store switch), then `429` with `code: "RATE_LIMITED"`. The limiter sits after the analytics guard, so only a person who may export spends the budget.

**Academics rules:** only published and locked sheets count (the two statuses that make a result final; a sheet has one status, so this means published or locked). `overall.sheetsNotPublished` says how many sheets of the term are in no figure; a pass is decided by the scale frozen on the sheet, never today's grading configuration; a grade not in that frozen scale is left out of the pass rate and reported with `ACADEMICS_PASS_UNKNOWN`; a term that ended before the plan's lookback is `ANALYTICS_LOOKBACK_EXCEEDED`; earlier terms beyond it are hidden from `trend` with `ACADEMICS_TREND_LIMITED_BY_PLAN`; an unknown `termId` is `NOT_FOUND`; no current term returns `term: null`. Each term reports only its own results.

**Finance rules:** `dateBasis: "journal_entry_date"` (see audit section 26). Received, reversed and refunded are each counted on the date of the journal that records them; `netReceivedKobo` = received - reversed - refunded. A payment is reversed by a NEW journal (`sourceType PAYMENT`, `purpose REVERSE`, no `reversalOfId`) posted by the payments module, and a ledger reversal of a payment's own journal (`sourceType REVERSAL`) is counted as well. `collectionRate` is collected over invoiced for invoices issued in the period, as of now; collected leaves out allocations of a payment whose confirmation journal was reversed in the ledger. It is null with `nothing_invoiced` when nothing was invoiced. A school with no finance data returns zeros, not an error. All sums are exact (BigInt in the database sums, strings in the response).

**Out of scope here:** the platform routes are documented in the S3 and S4 sections below.

---

## Platform metrics (R5.2.3 / S3; admin host)

`GET /platform/analytics/overview`, `/schools`, `/users`. Guard: `authenticate` then `requirePermission("platform.analytics.view")` (the S1 foundation; no permission, role template, registry entry or grant is added). A school-realm session receives 403. **Public database only: no route here opens a tenant context, calls the TenantAggregator or reads a tenant schema**, and the responses have no `tenant`, coverage or `complete` field (platform-owned data is complete by construction).

**Query** (strict; any other key is a 400, in particular `schoolId`, `include`, `branchId`, free text and pagination): `from`, `to` (platform-local `YYYY-MM-DD`, half-open, default month-to-date), `granularity` (`day|week|month`, default `month`), `weekStart` (`monday|sunday|saturday`, default `monday`). The range is validated like R5.1 (real dates, `from < to`, not in the future, `to` at most tomorrow) without plan limits; at most 400 buckets.

**Envelope:** `{ success, message, data: { generatedAt, period, platform } }`, `Cache-Control: no-store`, `X-Analytics-Generated-At`, `X-Analytics-Time-Zone`. `period` echoes `from`, `to`, `granularity`, `weekStart`, `timezone` (`PlatformSettings.defaultTimezone`, else `Africa/Lagos`), `timezoneSource` (`platform_settings|fallback`) and `snapshotsIgnorePeriod: true`.

| Route | `platform` contains | Basis |
|---|---|---|
| `/overview` | `schools` (P-1 `total`, P-2 `byStatus`, `notProvisioned`), `identities.total` (P-5 headline), `subscriptions: { available:false, reason:"not_released" }` (unchanged by S4: the full P-6 distribution is on `/subscriptions` only) | snapshot |
| `/schools` | `snapshot` (P-1, P-2), `registrations` (P-3: `total`, `points[]` with `created` and `stillPresent`), `verification` (P-4 `byStatus`; `conversionRate` and `timeToVerify` `available:false, deferred`) | snapshot / flow / snapshot |
| `/users` | `identities.snapshot` (`total`, `byEmailVerification`, `byActive`, `platformMembers`, `linkedToSchool`), `identities.newIdentities` (flow: `total`, `points[]`) | snapshot / flow |

Every figure group carries `basis: "snapshot" | "flow"` and `limitations` codes. **Snapshots ignore the period**; flows count rows with `createdAt` in `[from, to)` where the bucket edges are platform-local midnights converted to UTC instants. P-1..P-4 exclude `School.deletedAt IS NOT NULL` (released schools); P-3 reports `created` (all rows) and `stillPresent`.

**Small cohorts (D11):** school breakdowns (status, verification, `notProvisioned`) never show a cell of 1..4 schools: such cells are merged into `other` (keys never named), and `other` is withheld (`count: null, suppressed: true`) while it is below 5. Totals and time-series totals are not breakdown cells and are not suppressed. No two-dimensional combination is produced. **Accepted residual inference (owner review of PR #155):** the threshold does **not** prevent differencing. `total` (P-1) is always returned, so a withheld `other` equals `total` minus the visible cells and can be recomputed exactly; likewise `snapshot.total` and `verification.total` repeat the same population, and a time-series total can be compared with a snapshot taken at another moment. The rule only stops a single cell from naming a group of fewer than five schools. It is not a differential-privacy or disclosure-control guarantee, and platform staff can already list individual schools through `/platform/schools`. Do not describe the response as "safe against inference" in any UI or document.

**Audit (D8):** one `platform.analytics.read` event per request that reached the data: `newValue = { route, period{from,to,granularity,weekStart,timezone}, snapshotsIgnorePeriod, outcome: "success"|"error" [, errorCode] }`; never a metric value or a personal field. **Correlation:** the event's `requestId` column is the request id of the existing `RequestContext` (set by `request-context.middleware`, returned to the caller as `X-Request-Id`; a caller-supplied id is kept only if it matches `^[A-Za-z0-9._-]{8,64}$`, otherwise one is generated). `AuditService.log` attaches it automatically; S3 adds no parallel correlation mechanism, and the id is not copied into `newValue`. Best-effort (`AuditService.log` outside a transaction swallows failures, which are printed and reported), so an event can be lost; refused (401/403) and invalid (400) requests are not audited because no metric was read.

**Not in S3:** P-6 plan/subscription distribution (**owner decision, Issue #152, 2026-12-21: deferred entirely to S4**, now delivered below), any money value, tenant-derived metrics, exports, caching.

---

## Subscription and revenue metrics (R5.2.4 / S4; admin host)

`GET /platform/analytics/subscriptions`. Guard: `authenticate`, then `requirePermission("platform.analytics.view")` **and** `requirePermission("platform.subscriptions.view")` (D2). Either missing key is a 403 `PERMISSION_DENIED`; a school-realm session is a 403. No permission, role template, grant or registry definition is added or changed. **Public database only** (no tenant context, no TenantAggregator). It does not reuse `/platform/subscriptions/stats` (D13). Query, envelope, headers (`Cache-Control: no-store`, `X-Analytics-Generated-At`, `X-Analytics-Time-Zone`), period echo, timezone rule (D5) and half-open ranges are exactly those of S3. No cache, no export.

`platform` contains:

| Key | Metric | Definition |
|---|---|---|
| `distribution` | P-6 (snapshot) | One latest live subscription per school: `Subscription` joined to `School` and `Plan`, `status IN (trialing, active, past_due)`, `School.deletedAt IS NULL`, deduplicated by `createdAt DESC` (then `id DESC`). `total`, `byPlan` (Free included; custom plans folded into `custom`), `byStatus`. School-count cells follow D11. |
| `cashCollected` | P-9 (flow) | `cashCollectedKobo` = sum of `SubscriptionInvoice.amountPaidKobo`, once per invoice, where `status = paid`, `totalKobo > 0` and `paidAt` is in the bucket (platform zone). Released schools are included. `byMethod` (`checkout`, `savedCard`, `manual`) and `unattributed` (`byReason`: `no_qualifying_attempt`, `multiple_qualifying_attempts`, `attempt_amount_differs`) always add up to the total. |
| `billed` | P-10 (flow) | `billedKobo` = `totalKobo` of paid, open and uncollectible invoices with `totalKobo > 0` by `issuedAt`; `voidedKobo` and `uncollectibleKobo` are reported separately. Invoice value, not revenue. |
| `exceptions` | P-11 | `open` snapshot (count and amount by kind), `created` in the period by kind, `resolved` in the period by terminal status (`refunded`, `applied_manually`, `dismissed`). Exception amounts never enter P-9 or P-10. |
| `trials`, `lifecycleTrends`, `recurringRevenueMetrics` | P-7, P-8, P-12 | `{ available:false, reason }` (`no_source_data` for trials, `deferred` for the others). No zero is returned for them. |

**Method attribution (P-9).** Candidates are an invoice's attempts with status `success` and **no** `CapturedPaymentException` row. Exactly one candidate whose amount equals the invoice's `amountPaidKobo` assigns the invoice to its method. Zero candidates, several candidates, or one candidate with a different amount put the invoice in `unattributed` with that reason. An invoice is counted once; no arbitrary attempt is picked and cash is never multiplied through a join.

**Basis labels** (`platform.basis`): `cashCollected: "cash_gross_refunds_not_modelled"`, `billed: "invoice_value"`, `methodSplit: "per_invoice_best_effort_unattributed_reported"`. **Limitation:** cash is gross of provider refunds that were not recorded in SchoolOS; there is no refund model, no journal and no provider reconciliation claim. Cash is not equal to attempt amounts or to provider settlement totals.

**Money** is integer kobo carried as a decimal string. **Privacy:** no invoice, attempt, school or payer identifier and no personal field appears in a response. **Audit (D8):** one `platform.analytics.read` event per served request, `route: "subscriptions"`, with period, timezone, outcome and the request correlation id only; never a metric value, an invoice or payment row, a payer or personal data.

**Overview:** the `/overview` `subscriptions` headline is deliberately unchanged (`{ available:false, reason:"not_released" }` for every caller). A different headline shape or permission rule needs a separate owner decision. **Reviewed and validated by the owner (PR #171):** D11 applies to P-6 school-count cells (not to money or exception figures), and P-11 `resolved` is grouped by terminal status because `resolution` is a free-text note that is never read.

## GET /platform/analytics/tenant (R5.2 S6.4)

Aggregate platform-wide school figures from the persisted read model (no tenant database is read on this request). Guard: `authenticate` then `requirePermission("platform.analytics.view")`; `Cache-Control: no-store`; one `platform.analytics.read` audit event (`newValue` is exactly `{ route: "tenant", outcome: "success"|"error" }`; no error code or message from an exception is ever recorded). No query parameters (any is a 400). No per-school rows, identifiers, export or drill-down.

Response `data`: `generatedAt`, `asOf {oldest, newest}`, `freshness` (`fresh`|`stale`|`incomplete`), `definitionVersion`, `coverage {candidateSchools, readSchools, missingSchools, unreadableSchools, notProvisionedSchools, complete, staleSchools, unreadableByReason}`, `refresh {lastRunFinishedAt, lastRunOutcome}`, `suppression {minimumContributingSchools: 5}`, and `metrics` {`activeStudents`, `activeStaff`, `schoolsWithData`, `activeMemberships {STAFF, STUDENT, GUARDIAN}`}, each `{contributingSchools, suppressed, observed, total}`.

Rules: a metric (and each persona cell) with fewer than 5 contributing schools is `suppressed` with `observed` and `total` null. `total` is non-null only when coverage is complete, no included school is stale, one definition version is served and the metric is not suppressed; otherwise only `observed` (the sum over schools read) is given. Population: non-deleted active and suspended schools; a school without a schema counts in `notProvisionedSchools` (never zero-filled). 503 `TENANT_AGGREGATION_UNAVAILABLE` (with `Retry-After`) only when no school could be read, none is merely missing, and at least one is unreadable. Operations: `docs/backend/analytics-refresh-runbook.md`.

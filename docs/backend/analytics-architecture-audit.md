# Analytics Architecture Audit

> **Status:** Audit for review. No implementation has started. No application code was changed.
> **Source:** `refactor/api` at `f38f4a7` (merge of PR #48), read from a fresh clone. Local branch `feature/analytics` created from it; nothing pushed.
> **Verification:** This is a read-only code audit. Typecheck and tests were **not** run (dependencies not installed in the audit environment). Things marked **VERIFY** need a check against the real database or environment.

## 1. Headline findings (read these first)

1. **Tenancy is schema-per-school, not a `tenant_id` column.** Each school has its own PostgreSQL schema; a request's tenant comes from the Host header. School Analytics inherits isolation for free by using `getTenantClient()`. **Platform Analytics must fan out across schools** (the existing `PlatformOverviewUseCase` already does this, one school at a time, counting unreadable schools). Scale, latency and partial failure are the main platform risks.
2. **Timestamps are `TIMESTAMP(3)` (no time zone) everywhere; there is no `TIMESTAMPTZ` in any migration.** The de-facto convention is "UTC instant written by Prisma into a zone-less column". The brief prefers `TIMESTAMPTZ`; I recommend we **follow the existing convention** (interpret as UTC explicitly in SQL) rather than migrate every table. Needs your decision (D1).
3. **School timezone is a plain string with no history.** `School.timezone` (default `Africa/Lagos`, validated through `Intl`) can be changed by the school update use case (which writes an audit log) but there is no effective-dating. Several modules ignore it and hard-code Lagos: attendance (`SCHOOL_TIME_ZONE`), ledger (`FINANCE_TIMEZONE`), students (`admissionYear`). Only the school dashboard uses `school.timezone`. `CONTRIBUTING.md` states "school time is Africa/Lagos" (v1 is Nigeria only).
4. **Entitlements are not exposed through `/users/me/permissions`.** That endpoint returns realm, persona, roles, permissions with scopes, and branches only. There is no entitlement or feature list for the frontend. Analytics needs its own capabilities endpoint (see section 9) rather than changing that contract.
5. **Plans in code are Free, Starter, Standard, Premium** (seed only; plans are editable data in the platform console, so **VERIFY production plan names and entitlements**). Free costs 0, so "every paid plan" means Starter, Standard, Premium.
6. **Subscription states:** `trialing`, `active`, `past_due` keep entitlements. After the grace period (platform setting `subscriptionGracePeriodDays`, default 7) a school is moved to the Free plan with data kept and `lapsedPlanId` remembered. Scheduled downgrades apply at `currentPeriodEnd` through the billing lifecycle job. Analytics must not add any grace logic; reading the central entitlement service is enough.
7. **Much finance reporting already exists** (ageing, defaulters, collections, finance dashboard, a report engine with CSV export and formula-injection protection). Finance Analytics should reuse these rules, not reinvent them.
8. **Admissions has no source data.** There is no applicant or application model. Only `Student.admittedAt` exists. Admissions Analytics is **missing** and must not be approximated (brief section 5).
9. **No effective date for enrolment.** `Enrolment` has `createdAt`, `termId`, `status`, no enrolment date. "New enrolments" needs a defined event date (D4).
10. **`requestContext` middleware is not mounted** (REM-112), so request IDs and actor enrichment are missing from audit writes. This weakens audit logging of exports until fixed.

## 2. Capability status

| Capability | Status | Evidence / note |
|---|---|---|
| School overview counts (students, staff, guardians, classes) | Partial | `GetDashboardUseCase` (school module): people counts, term fees, today's attendance, permission-gated sections |
| Platform overview (schools by status, users, students) | Partial | `PlatformOverviewUseCase`; per-school fan-out; no trends |
| Subscription stats | Partial | `GET /platform/subscriptions/stats` (`platform.subscriptions.view`) |
| Student/staff growth over time | Missing | only point-in-time counts |
| Attendance summaries (student, class) | Partial | `/attendance/summary`, `/attendance/classes/:id/summary`; excused excluded from rate; low-attendance 75% flag |
| Attendance trends / school-wide / branch comparison | Missing | |
| Academic performance (averages, trends, class/subject comparison) | Missing | data exists in `Grade`, `GradeScore`, `ResultSheet` |
| Finance: ageing, defaulters, collections by method/day/month/branch/class | Exists | `/fees/reports/*` (`fees.reports.view`, feature `modules.fees`) |
| Finance dashboard + report engine + CSV export | Exists | `/finance/dashboard`, `/finance/reports/:key[/export]` (`finance.reports.export`) |
| Refund / reversal analysis | Partial | data exists (`Refund`, `Payment.REVERSED`, `PaymentAllocation.reversedAt`); no aggregate |
| Admissions analytics | Missing, no source data | |
| Branch-level analytics | Partial | branch scope on permissions; attendance scope helper; branch ids on student, class, invoice, payment |
| Platform adoption / registration trends | Missing | `School.createdAt`, `activatedAt`, `User.createdAt` exist |
| Analytics entitlements, permissions, date-limit validation | Missing | |
| Cache layer for reports | Missing | Redis exists (jobs, rate limits); entitlement and access services use short in-process caches |
| CSV export infrastructure | Exists (finance only) | `toCsv`, BOM, formula defusing; bind to analytics |
| Background jobs | Exists | BullMQ queues; tenant context must be re-established per job |

## 3. Tenant, branch and permission mechanisms

- **Tenant:** `resolveTenant` from Host; `req.schoolId`/`req.tenantSchema`; school token must match host school; platform tokens cannot act in a school. Never accept `schoolId` from the client.
- **Standard route guard:** `authenticate` then `requireTenant` then `requirePermission(key)` then `requireFeature(key)`.
- **Scopes:** `ALL`, `BRANCH`, `ASSIGNED`, `OWN`. `Access.scopeOf(key)` and `branchScope(key)` return `"ALL" | branchId[] | null`. `school_admin` has `grantsAll`.
- **Existing scope helpers to reuse:** `attendanceViewWhere(access)` for attendance rows; `branchScope()` for branch filters. Grades, students and fees have equivalent module-level scoping to inspect in Phase 1 (**VERIFY**: grades/students scope helpers, not read in this audit).
- **Role templates:** editable (principal, teacher, bursar, branch_principal) so new keys are not granted automatically; sensitive keys need `sync:registries` then `sync:school-roles`.
- **Platform realm:** keys start with `platform.`; platform sessions are separate from school sessions.

## 4. Entitlement architecture

- Registry `foundation/features.registry.ts` (code-owned keys, kinds `BOOLEAN`, `LIMIT`, `QUOTA`, `ENUM`); `FeatureDefinition` and `PlanEntitlement` in the public schema; per-school `SchoolEntitlementOverride` (optional expiry).
- `EntitlementsService.checkFeature/checkLimit`, 30-second in-process cache, `invalidate(schoolId)`.
- A `LIMIT` with `null` means unlimited; no row means 0 / not granted.
- `getForSchool` returns resolved values, so numeric limits (lookback days, max range, max export rows) can be read without a new resolver.
- Existing keys relevant to Analytics: `modules.attendance`, `modules.grades` (all plans); `modules.fees` (Starter+); `reports.advanced` and `finance.reports.accountant` (Standard+); `branches.max` (Premium: 3).
- **Caution:** `checkLimit` throws if no meter is registered; analytics limits are not usage meters, so read them via `getForSchool(...).values` or add a small read helper to the entitlement service rather than calling `checkLimit`.

## 5. Timezone and date audit

| Item | Today | Gap |
|---|---|---|
| Timestamp columns | `TIMESTAMP(3)` (UTC by convention) | Not `TIMESTAMPTZ` |
| Date-only columns | `@db.Date` on invoice issue and due dates; `Attendance.date` is a `DateTime` at 00:00 UTC | Attendance date is date-only in practice; never apply timezone conversion to it |
| School timezone | `School.timezone`, IANA string | No history, no effective dates; other modules hard-code Lagos |
| Platform timezone | `PlatformSettings.defaultTimezone` (default `Africa/Lagos`) | Brief says platform reporting uses UTC; reconcile (D2) |
| Week start | not configured | Add as analytics parameter, default Monday |
| Academic calendar | `Session`, `Term` start/end dates | Use for academic periods |
| Holidays | `CalendarEvent` with `isHoliday`; attendance policy already reads them | Reuse |

## 6. Business-rule audit (what analytics must reuse)

- **Attendance:** statuses present/absent/late/excused; excused excluded from the rate; register shows enrolments with status `active` or `completed`; unique `(studentId, date)`; edit window 48 hours; no future days.
- **Enrolment:** statuses `active`, `withdrawn`, `transferred`, `completed`; unique `(studentId, termId)`.
- **Students:** `isActive`, `graduatedAt`, `admittedAt`, `branchId`; branch transfers recorded in `StudentBranchTransfer`.
- **Staff:** `isActive`, `joinDate`, `exitDate`, `deletedAt`; branches via `StaffBranch`.
- **Grades:** only `ResultSheet.status` of `published` (or `locked`) and `Grade.isPublished` should count by default (**VERIFY** whether `locked` implies published).
- **Finance:** money is integer kobo (BigInt); collections use `Payment.status = CONFIRMED` and `paidAt`; allocations with `reversedAt IS NULL`; refunds `PAID`; invoices exclude `draft` and `void`; overdue honours setting `finance.grace_days`.

## 7. Database and performance concerns

- `Attendance`: indexes `(classId, date)`, `(termId, date)`, unique `(studentId, date)`. School-wide date-range aggregates by date alone are not index-supported; add `(date)` or `(date, status)` only if measurements justify it.
- `Enrolment`: only the unique `(studentId, termId)`; no index on `termId`, `classId` or `status`.
- `Payment`: indexed on `status`, `createdAt`, `branchId`; **no index on `paidAt`**, which the collections logic filters by. Candidate: `(status, paidAt)`.
- `PaymentAllocation`: indexed on payment, invoice, student; no `reversedAt` filter support.
- `Student`: `createdAt` not indexed; `admittedAt` not indexed.
- `User.createdAt`, `School.createdAt`: not indexed (platform trends; small tables, likely fine).
- `Grade`: unique `(studentId, termId, classSubjectId)`, index `sheetId`; no `(termId)`.
- Existing finance collections loads payments with nested allocations into memory; do not copy that pattern for analytics, aggregate in the database.
- **Migrations:** a tenant migration is not applied to existing schools automatically (`migrate:apply-to-existing-schools`). Any index added needs that workflow.

## 8. Existing infrastructure

- **Cache:** none for reports. Redis is configured (BullMQ, rate-limit store). Entitlement (30 s) and access (15 s) caches are per process. Cache keys for analytics must include school, realm, user scope hash, entitlement version, parameters.
- **Jobs:** BullMQ with schedulers; jobs run inside `TenantContext.run`, one school failing must not stop others.
- **Exports:** finance `toCsv` (RFC 4180, BOM, naira text, formula defusing). No export-job table or row-limit policy.
- **Rate limits:** `express-rate-limit`, optional Redis store; a stricter analytics/export limiter is needed.
- **Audit:** `AuditService.log` and an audit outbox; use for exports and timezone changes.
- **Response conventions:** `{ success, message?, data }`-style via `shared/utils/api-response.ts`; typed `AppError` subclasses with stable `code`; `FEATURE_NOT_AVAILABLE`, `PLAN_LIMIT_REACHED`, `PERMISSION_DENIED`, `VALIDATION_ERROR`. **VERIFY** the exact success envelope against `api-response.ts` before writing the contract.
- **Contracts:** `packages/contracts` is shared with the web app; contract changes ship in the same PR; `tests/contracts/parity.test.ts` guards it.
- **Tests:** `node:test` via `tsx`, in-memory fakes in `apps/api/tests/<module>/`, DB tests need `TEST_DATABASE_URL`.

## 9. Proposed design (for approval)

- New module `apps/api/src/modules/analytics/` using the standard layout (`controllers/ dtos/ domain/ repositories/ services/ usecases/ routes/`, `analytics.container.ts`, `analytics.permissions.ts`).
- **Analytics reads source modules' data through read-only repositories; it does not duplicate rules.** Where a rule lives in a pure policy (attendance rate, enrolment statuses, invoice exclusions), import it.
- **Date service** (pure): school-local calendar range to UTC half-open instants using IANA rules; DST-safe (use a tested library or `Intl` with an iterative offset resolution; adding a dependency is decision D7).
- **Pipeline per request:** authenticate, tenant, permission and scope, entitlement, parameter validation and plan limits, then query.
- **Capabilities endpoint** `GET /analytics/capabilities`: entitlements and limits for this school plus this user's analytics permissions, so the web app can render without guessing.
- **Timezone changes:** introduce `SchoolTimezoneHistory` (public schema): `schoolId`, `timezone`, `effectiveFrom` (UTC instant), `effectiveTo`, `changedById`, `createdAt`; seeded from current `School.timezone` using `School.createdAt`. Analytics resolves the zone for a date range by effective date; a range spanning a change is split or rejected (D5). Other modules' hard-coded Lagos stays untouched (not my module); report the inconsistency.
- **Platform analytics:** start with per-school fan-out under a concurrency cap and short cache, with `unreadableSchools` reported; add a `PlatformSchoolDailyStats` rollup (public schema) only if measured latency requires it.
- **Subscription revenue:** use `SubscriptionInvoice` with settled status as the authoritative source (**VERIFY** status and payment-attempt semantics, and whether revenue is in kobo net of discounts).

## 10. Permission and scope matrix (proposed)

New keys: `analytics.view` (ALL/BRANCH/ASSIGNED/OWN), `analytics.finance.view` (ALL/BRANCH, sensitive), `analytics.export` (ALL/BRANCH, sensitive), `platform.analytics.view` (platform realm). Underlying domain scope is **also** enforced.

| Role | School overview / students / staff | Attendance | Academics | Finance | Export |
|---|---|---|---|---|---|
| School Admin | ALL | ALL | ALL | ALL | yes |
| Principal | ALL | ALL (`attendance.view`) | ALL (`grades.view`) | only if granted `analytics.finance.view` | if granted |
| Branch Principal | BRANCH | BRANCH | BRANCH | none unless granted at BRANCH | if granted |
| Bursar | counts only if granted | none | none | ALL (`fees.reports.view`, `finance.reports.view`) | if granted |
| Teacher | none or own-class | ASSIGNED | ASSIGNED (own subjects/classes) | none | none |
| Student | personal only | OWN | OWN | none (fees via existing guardian/student views) | none |
| Guardian | linked children only | OWN | OWN | none | none |
| Platform admin | n/a | n/a | n/a | n/a | n/a (`platform.analytics.view`) |

Student and Guardian: recommend **no analytics endpoints in v1** (their personal summaries already exist in module endpoints). Needs decision (D8).

## 11. Edge cases and risks

| Risk | Mitigation |
|---|---|
| Platform fan-out latency and partial failure | concurrency cap, per-school timeout, `unreadableSchools`, cache, later rollup |
| Tenant migrations not applied to all schools | feature-detect, or ship index/table changes with the existing apply script |
| Timestamps without zone read as local by a mistaken driver | always cast `AT TIME ZONE 'UTC'` in raw SQL; use Prisma ranges for the rest |
| Attendance date treated as an instant | compare by day string, never convert |
| Entitlement cache (30 s) lets a downgrade leak for up to 30 s | accept and document, or call `invalidate` on plan change (already available) |
| Cached report crossing scope | key includes school, realm, scope fingerprint, branch set, entitlement values, params; never cache per-user personal data across users |
| Hard-coded Lagos in other modules disagrees with `school.timezone` | document, add tests, propose follow-up to owners; do not edit their modules |
| Collections code loads rows in memory | write aggregate queries instead |
| `requestContext` unmounted weakens export audit | log actor explicitly; flag REM-112 |
| Large ranges on big schools | plan-based max range, reject before querying |
| Mid-term joins, transfers, withdrawals distort rates | documented denominators in metrics doc |

## 12. Implementation phases

1. **Foundation:** approvals, date service, entitlement keys and plan mapping, permission keys, capabilities endpoint, timezone history table.
2. **Basic School Analytics:** overview, student and staff growth, basic attendance, branch scoping.
3. **Advanced School Analytics:** academics, advanced attendance, finance, comparisons. Admissions deferred until a source exists.
4. **Platform Analytics:** schools, users, subscriptions, adoption.
5. **Performance and exports:** index changes backed by measurements, caching, CSV exports.

## 13. Outstanding decisions requiring approval

- **D1** Keep `TIMESTAMP(3)`-as-UTC convention instead of migrating to `TIMESTAMPTZ`?
- **D2** Platform reporting timezone: UTC (per brief) while platform default setting says Lagos. Which wins?
- **D3** Confirm the entitlement matrix and numeric limits (`analytics-entitlements.md`).
- **D4** Event date for "new enrolments": `Enrolment.createdAt`, `Student.admittedAt`, or term start?
- **D5** Report ranges that span a timezone change: split by effective period, or reject?
- **D6** Who owns the analytics module (CONTRIBUTING requires one owner per module)?
- **D7** May we add a date/timezone library, or stay on `Intl`?
- **D8** Students and guardians: no analytics endpoints in v1?
- **D9** Admissions: defer entirely (no source data)?
- **D10** Is the base branch `refactor/api` (brief) or `main`/integration (CONTRIBUTING)? Brief wins unless you say otherwise.
- **D11** Verify actual production plans, since the console can differ from the seed.

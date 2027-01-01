# Analytics Architecture Audit

> **Status:** Revision 2 for review. Documentation only; no application code changed.
> **Source:** `refactor/api` at `f38f4a7` (merge of PR #48). Local branch `feature/analytics`; not pushed.
> **Verification:** Read-only code audit. Typecheck and tests were **not** run (dependencies not installed). No production database was available, so anything needing real data is listed in section 14 as a runbook, not as a finding.
>
> **R5.1 Part 1 note (read first).** This audit is the historical analysis written against `refactor/api` at `f38f4a7`. Implementation now follows the approved staged R5.1 plan (preparation report: PR #109; Part 1: Issue #110): **three separate PRs into the long-lived `analytics-module` branch, each reviewed and merged before the next begins.** Statements below about the `refactor/api` branch, its divergence, role-template grants and the CONTRIBUTING owner table are **superseded** by that plan. Part 1 implements only the foundation (registries, entitlement defaults, time zone history, access guard, `GET /analytics/capabilities`). It introduces **no role-template changes**, and `platform.analytics.view` is **not registered** (open decision R-07, Stage 4). Findings that depend on real data (section 14) are still unverified here.
>
> **R5.1 Part 2 note.** Part 2 (Issue #114) adds the five basic school reports and exactly two owner-approved role grants (`principal` `analytics.view` `ALL`, `branch_principal` `analytics.view` `BRANCH`). The overview's `accounts` section is **not released** (no existing permission governs account visibility; owner decision pending). Query plans for R-12 are in `analytics-query-plans.md`: no index was required by the evidence, and one `Attendance(date)` index is proposed for separate review. The finance grant for `bursar` remains pending owner approval for Part 3.

## 0. Decisions received (rev 2)

| # | Decision | How it is applied |
|---|---|---|
| 1 | Keep `TIMESTAMP(3)`; enforce UTC in the application; verify write paths and history | Section 14 (findings and runbook) |
| 2 | Platform Analytics uses the existing platform timezone setting (default `Africa/Lagos`) | Section 5; metrics doc |
| 3 | Entitlement defaults approved (Free none; Starter basic 90d; Standard/Premium advanced, 365d/1,095d, CSV 10k/50k) | `analytics-entitlements.md` |
| 4 | New enrolments use the first effective enrolment date; use `Enrolment.createdAt` only if it is the recorded event | Section 15 |
| 5 | One accountable technical owner | Section 16 (name still needed) |
| 6 | Base `feature/analytics` on `refactor/api`, PR to `refactor/api`, reconcile with CONTRIBUTING | Section 16 |

## 1. Headline findings (read these first)

1. **Tenancy is schema-per-school, not a `tenant_id` column.** Each school has its own PostgreSQL schema; a request's tenant comes from the Host header. School Analytics inherits isolation for free by using `getTenantClient()`. **Platform Analytics must fan out across schools** (the existing `PlatformOverviewUseCase` already does this, one school at a time, counting unreadable schools). Scale, latency and partial failure are the main platform risks.
2. **Timestamps are `TIMESTAMP(3)` (no time zone); there is no `TIMESTAMPTZ` in any migration.** Decision 1 keeps this. Verified: application writes are UTC, but **database-side `now()`/`CURRENT_TIMESTAMP` writes depend on the session time zone, which the app never pins** (section 14). Also, `Payment.paidAt` mixes a real instant (online payments) with a date stored as UTC midnight (manual payments).
3. **School timezone is a plain string with no history.** `School.timezone` (default `Africa/Lagos`, validated through `Intl`) can be changed by the school update use case (which writes an audit log) but there is no effective-dating. Several modules ignore it and hard-code Lagos: attendance (`SCHOOL_TIME_ZONE`), ledger (`FINANCE_TIMEZONE`), students (`admissionYear`). Only the school dashboard uses `school.timezone`. `CONTRIBUTING.md` states "school time is Africa/Lagos" (v1 is Nigeria only).
4. **Active students has one canonical rule, `ACTIVE_STUDENT_WHERE` (`isActive` and not graduated)**, used by plan limits and the dashboard; a test enforces it. Analytics will use it (it is the "enrolment rule" in effect), and report current-term enrolment separately.
4a. **Entitlements are not exposed through `/users/me/permissions`.** That endpoint returns realm, persona, roles, permissions with scopes, and branches only. There is no entitlement or feature list for the frontend. Analytics needs its own capabilities endpoint (see section 9) rather than changing that contract.
5. **Plans in code are Free, Starter, Standard, Premium** (seed only; plans are editable data in the platform console, so **VERIFY production plan names and entitlements**). Free costs 0, so "every paid plan" means Starter, Standard, Premium.
6. **Subscription states:** `trialing`, `active`, `past_due` keep entitlements. After the grace period (platform setting `subscriptionGracePeriodDays`, default 7) a school is moved to the Free plan with data kept and `lapsedPlanId` remembered. Scheduled downgrades apply at `currentPeriodEnd` through the billing lifecycle job. Analytics must not add any grace logic; reading the central entitlement service is enough.
7. **Finance reporting exists but cannot be called directly for analytics** (section 17): fee and finance report permissions are `ALL`-scope only, the use cases take `branchId` from the query string without checking the caller's scope, collections load rows into memory, and the collections date filter has an end-of-day boundary defect. Reuse the pure policies and the CSV writer; write new scoped aggregate queries.
8. **Admissions has no source data.** There is no applicant or application model. Only `Student.admittedAt` exists. Admissions Analytics is **missing** and must not be approximated (brief section 5).
9. **Enrolment has no effective-date column.** Decision 4 is resolved in section 15: `createdAt` is a reliable recorded event for the first enrolment, with documented limits.
9a. **`refactor/api` has diverged from `refactor/modules`/`main`**: 58 commits ahead, 7 behind. The 7 change role templates (bursar loses `students.view`/`enrolment.view`, gains `students.lookup`; principal loses `school.update`). Role grants for Analytics must be re-checked after reconciliation (section 16). *(Superseded: see the R5.1 Part 1 note at the top; the later-part grants are specified in `analytics-api-contract.md`.)*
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
- **Existing scope helpers to reuse:** `attendanceViewWhere(access)` for attendance rows; `branchScope()` for branch filters. Also `gradesViewWhere`, `sheetsViewWhere`, `studentScopeWhere` and `staff-scope` (verified, section 18). Fee and finance reports have **no** scope helper (section 17).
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
| Platform timezone | `PlatformSettings.defaultTimezone` (default `Africa/Lagos`) | **Decided (2):** Platform Analytics uses this setting; returns the zone used in every response |
| Timezone change audit | `PUT /schools` (`school.update`) writes `school.updated` with old and new values to the audit log | History can be reconstructed from audit rows going forward; retention of old rows to confirm |
| Week start | not configured | Add as analytics parameter, default Monday |
| Academic calendar | `Session`, `Term` start/end dates | Use for academic periods |
| Holidays | `CalendarEvent` with `isHoliday`; attendance policy already reads them | Reuse |

## 6. Business-rule audit (what analytics must reuse)

- **Attendance:** statuses present/absent/late/excused; excused excluded from the rate; register shows enrolments with status `active` or `completed`; unique `(studentId, date)`; edit window 48 hours; no future days.
- **Enrolment:** statuses `active`, `withdrawn`, `transferred`, `completed`; unique `(studentId, termId)`.
- **Students:** `isActive`, `graduatedAt`, `admittedAt`, `branchId`; branch transfers recorded in `StudentBranchTransfer`.
- **Staff:** `isActive`, `joinDate`, `exitDate`, `deletedAt`; branches via `StaffBranch`.
- **Grades:** only `ResultSheet.status` of `published` (or `locked`) counts; verified: `locked` counts as published (section 18).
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
- **Response conventions:** `{ success, message, data }` (plus `meta` when paginated) via `shared/utils/api-response.ts`; typed `AppError` subclasses with stable `code`; `FEATURE_NOT_AVAILABLE`, `PLAN_LIMIT_REACHED`, `PERMISSION_DENIED`, `VALIDATION_ERROR`. Envelopes verified (section 19).
- **Contracts:** `packages/contracts` is shared with the web app; contract changes ship in the same PR; `tests/contracts/parity.test.ts` guards it.
- **Tests:** `node:test` via `tsx`, in-memory fakes in `apps/api/tests/<module>/`, DB tests need `TEST_DATABASE_URL`.

## 9. Proposed design (for approval)

- New module `apps/api/src/modules/analytics/` using the standard layout (`controllers/ dtos/ domain/ repositories/ services/ usecases/ routes/`, `analytics.container.ts`, `analytics.permissions.ts`).
- **Analytics reads source modules' data through read-only repositories; it does not duplicate rules.** Where a rule lives in a pure policy (attendance rate, enrolment statuses, invoice exclusions), import it.
- **Date service** (pure): school-local calendar range to UTC half-open instants using IANA rules; DST-safe (use a tested library or `Intl` with an iterative offset resolution; no new dependency).
- **Pipeline per request:** authenticate, tenant, permission and scope, entitlement, parameter validation and plan limits, then query.
- **Capabilities endpoint** `GET /analytics/capabilities`: entitlements and limits for this school plus this user's analytics permissions, so the web app can render without guessing.
- **Timezone changes:** introduce `SchoolTimezoneHistory` (public schema): `schoolId`, `timezone`, `effectiveFrom` (UTC instant), `effectiveTo`, `changedById`, `createdAt`; seeded from current `School.timezone` using `School.createdAt`. Analytics resolves the zone for a date range by effective date; a range spanning a change is split or rejected (D5). Other modules' hard-coded Lagos stays untouched (not my module); report the inconsistency.
- **Platform analytics:** start with per-school fan-out under a concurrency cap and short cache, with `unreadableSchools` reported; add a `PlatformSchoolDailyStats` rollup (public schema) only if measured latency requires it.
- **Subscription revenue:** use `SubscriptionInvoice` with settled status as the authoritative source (rules verified, section 20).

## 10. Permission and scope matrix (proposed)

New keys: `analytics.view` (ALL/BRANCH/ASSIGNED/OWN), `analytics.finance.view` (ALL/BRANCH, sensitive), `analytics.export` (ALL/BRANCH, sensitive), `platform.analytics.view` (platform realm; **not registered in Part 1**). Underlying domain scope is **also** enforced.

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

Student and Guardian: **no analytics endpoints in v1** (personal summaries already exist in module endpoints).

**Finance scope:** `fees.reports.view`, `finance.reports.view` and `payments.view` are defined with `ALL` scope only, so v1 Finance Analytics is **school-wide only**; a branch-scoped bursar cannot hold the permission today. Branch finance would need a new `BRANCH` scope on a new key, plus scoped queries (deferred, decision D13).

**Post-reconciliation roles (`refactor/modules`):** bursar has `students.lookup` and `school.dashboard.counts` instead of `students.view`, so bursar gets Finance Analytics only; principal cannot change school timezone (`school.update` removed), only school admin can.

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

## 13. Decisions log

**Rev 3 (implementation go-ahead).** Audit accepted as the implementation baseline. Maximum report ranges: 31 / 366 / 731 days, separate from lookback (90 / 365 / 1,095). Finance payment date: use the authoritative journal entry date if verification during Finance Analytics shows it reliably represents the accounting event for manual and gateway payments (do not rely on `Payment.paidAt`). Reports spanning a timezone change are split into per-timezone segments (implemented, Stage 1). Platform Analytics has its own platform-level permission and entitlement, independent of school plans. Branch-scoped finance is deferred; v1 finance is school-wide. Technical owner: the backend lead, nominated below.

Resolved by owner: D1 (keep `TIMESTAMP(3)`), D2 (platform timezone setting), D3 (entitlement defaults), D4 (first effective enrolment, createdAt with limits), D6 (single owner, name pending), D10 (base `refactor/api`).
Resolved by default, no objection needed unless you disagree: D7 use `Intl` plus a small tested helper, no new dependency; D8 no student/guardian analytics endpoints in v1; D9 Admissions returns "unavailable".

## 14. Timestamp verification (decision 1)

**Findings from code**
- All timestamp columns are `TIMESTAMP(3)`; 116 column definitions also have `DEFAULT CURRENT_TIMESTAMP`; no `TIMESTAMPTZ`.
- The `pg` pools in `prisma.client.ts` set no session `timezone`; the tenant pool only sets `search_path`. Session zone is whatever the server, database or role default is. `docker-compose.yml` uses `postgres:15` (default UTC); **production zone is unknown**.
- **Application-side writes are UTC:** values from Prisma (`@default(now())`, `@updatedAt`) and JavaScript `new Date()`. Prisma generates `now()` defaults in the query engine; confirm empirically on staging with the probe below.
- **Database-side writes depend on session zone:** raw SQL `now()` and column defaults. Raw `now()` writers: `SalaryTransfer` (insert, `sentAt`, `updatedAt`), `AuditOutbox` claim times, `GatewaySettlement.reversedAt`, ledger seed, school provisioning worker (default branch, roles, founding membership), `sync-school-roles`. A zone-less column receives the session-local wall time, so a non-UTC session writes non-UTC values.
- **Mixed semantics:** manual payments and refunds store `paidAt = parseDay(paidOn)` (a date as UTC midnight); online payments store the provider's instant. Attendance `date` is UTC midnight. Invoice dates are `@db.Date`.
- **Analytics impact:** the main event columns (`Enrolment.createdAt`, `Student.admittedAt`, `Staff.joinDate`, `User.createdAt`, `School.createdAt`, `Payment.paidAt`, `Attendance.date`) are not written by raw `now()`. The exposed one is the founding admin's membership (`new user accounts`) and branch rows created by provisioning.

**Policy for Analytics (no code change to other modules)**
1. Analytics treats every `TIMESTAMP(3)` value as UTC and never converts with the session zone.
2. `Payment.paidAt` and `Refund.paidAt`: a value at exactly `00:00:00.000` UTC is a **date** (calendar day = its UTC date, no zone conversion); any other value is an **instant** (convert to school-local day). Known limitation for the rare real instant at exactly midnight UTC. Alternative: the posted journal's `entryDate` (decision D14).
3. Analytics adds no writers of its own except via the Prisma client.
4. Recommended separate change for the module owners (not part of Analytics): pin pools with `-c timezone=UTC` and change raw `now()` to `now() AT TIME ZONE 'UTC'`.

**Runbook (read-only; run on staging, then production)**
```sql
SHOW timezone;                                   -- expect UTC
SELECT * FROM pg_db_role_setting;                -- any per-role/db timezone override
BEGIN;
  CREATE TEMP TABLE tz_probe (a timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
  INSERT INTO tz_probe DEFAULT VALUES;
  SELECT a, (now() AT TIME ZONE 'UTC')::timestamp(3) AS utc_now, a = (now() AT TIME ZONE 'UTC')::timestamp(3) AS matches_utc FROM tz_probe;
ROLLBACK;
```
If `matches_utc` is false, historical raw-written rows are offset by the session zone. For `Africa/Lagos` that is a constant +1 hour (no DST), which is detectable and correctable. Compare a raw-written column with a Prisma-written one that must follow it (for example a school's founding membership versus `School.activatedAt`); a consistent offset confirms drift. **Not yet run.**

## 15. New enrolments (decision 4)

**Where `Enrolment` rows come from (all verified):** (a) staff enrol a student (`EnrolStudentUseCase`, audited `enrolment.created`); (b) student creation with a class (`createStudent` transaction `enrol`); (c) student import (`tx.enrol` per row); (d) term rollover carry-forward (`createMany`); (e) end-of-year promotion (`createMany`).

**Can `createdAt` establish the first effective enrolment?** Partly.
- Yes: for each student, the earliest `Enrolment.createdAt` is the time their first enrolment was recorded (rows are never recreated; unique per `(studentId, term)`).
- Rows from (d) and (e) are continuations, not new enrolments, so the metric must count **a student's first-ever enrolment only**.
- Limits: backdated admissions are recorded when entered, not when effective; bulk imports stamp every historical student with the import time; status changes keep no history (`updatedAt` also moves on class change); data created before this module existed may carry migration time.
- Rule adopted: **new enrolments = students whose earliest `Enrolment.createdAt` falls in the period.** Not `admittedAt`, not term start. Responses carry `dataQuality.note` explaining that backdated or imported records appear on the date they were recorded. Optional future improvement (needs approval and a tenant migration): a nullable `enrolledOn` date written by the enrolment paths.

## 16. Branch, ownership and reconciliation (decisions 5 and 6)

> **Superseded for implementation.** PRs target `analytics-module` (see the note at the top), not `refactor/api`. The CONTRIBUTING owner-table row proposed below is **not** part of Part 1: naming the module owner is an owner decision. The text below is kept as history.

**Branch rule (CONTRIBUTING.md line 7):** branch from `main` "or the agreed integration branch", named `feature/<module>-<what>`.
**State:** `main` = `refactor/modules` = `03d4d43`. `refactor/api` (`f38f4a7`, 2026-11-20) is 58 commits ahead and 7 behind it (merge base `1c39951`).
**Resolution:** `refactor/api` is the agreed integration branch for API work per the brief, so basing on it is within CONTRIBUTING; **documented exceptions:** (1) branch name is `feature/analytics`, not `feature/analytics-<what>` (the brief fixes the name); (2) the PR targets `refactor/api`, not `main`. Before opening the implementation PR, rebase on the latest `refactor/api` and re-run the role-template checks, because the 7 commits that `refactor/api` lacks change principal and bursar grants.
**Owner:** CONTRIBUTING requires one owner per module and keeps an owner table. **Nominated technical owner: @younghustler252** (backend lead; owner of most backend modules in that table). Added to the table in `CONTRIBUTING.md`; change the name there if the lead nominates someone else. Not a blocker. Analytics reads other modules' data through read-only repositories and does not edit their code.

## 17. Reuse of finance reporting (verified)

| Existing piece | Reusable directly? | Why |
|---|---|---|
| `buildAgeing`, `defaultersOf`, ageing buckets (`fees/domain/report.policy.ts`) | Yes (pure) | rules are in pure functions |
| `buildCollections` | Reuse the grouping rules only | pure, but fed by in-memory rows |
| `FeeReportRepository.confirmedPayments` | No | loads all rows plus allocations into memory; filter `paidAt <= to` with `to` as UTC midnight **drops payments made on the last day**; day grouping uses UTC date, not the finance zone |
| Fee/finance report use cases | No | no caller scope (branch from query string); permissions are `ALL` only |
| `ReportEngine` and `toCsv` | Yes for export pattern | permission, feature, row cap (`REPORT_TOO_LARGE`), formula defusing, BOM |
| `FinanceDashboardUseCase` | No | ledger-based, no date range |
| Rules to carry over | Yes | collections = `Payment.CONFIRMED` + allocations with `reversedAt` null; invoices exclude `draft` and `void`; money in kobo |

**Defect to report to the finance owner (not fixed here):** collections report end-boundary and UTC day grouping, described above.

## 18. Grades and students scope (verified)

- **Grades:** `gradesViewWhere(access)` and `sheetsViewWhere(access)` in `grades/services/grades-scope.ts`. ALL; BRANCH (class `branchId` in the viewer's branches, staff only); ASSIGNED (own subjects, or classes they lead); OWN (student or guardian, published sheets only); otherwise nobody (fail closed).
- **Locked counts as published:** `isVisibleToFamilies` and the scope helper treat `published` and `locked` alike. `Grade.isPublished` is set true on publish and false on reopen, so it is equivalent; **authoritative rule: sheet status in (`published`, `locked`)**.
- **Students:** `studentScopeWhere(access)` in `students/services/student-scope.ts`; ALL, BRANCH (`student.branchId`), ASSIGNED (current-term classes they lead or teach), OWN, otherwise nobody.
- **Staff:** `staff/services/staff-scope.ts` uses `branchScope("staff.view")`.
- Analytics will call these helpers unchanged.

## 19. API envelopes (verified)

- Success: `{ success: true, message, data }`; paginated adds `meta: { total, page, limit, totalPages, hasNext, hasPrev }`; query params are `page` and `limit` (default 20, max 100) via `parsePagination`.
- Error: `{ success: false, message, code?, details?, errors? }`; clients branch on `code` (CONTRIBUTING).
- Money is integer kobo serialised as strings (`koboOut`).

## 20. Subscription revenue (verified)

- Source: `SubscriptionInvoice` (public schema). Existing platform trend sums `amountPaidKobo` of invoices with `status = paid`, grouped by `paidAt` (UTC month), loaded in memory.
- Authoritative rule adopted: **revenue = invoices with `status = paid`, amount `amountPaidKobo` (equals `totalKobo`, after coupon discount and proration credits), event date `paidAt`, cash basis.**
- `paid` is set only by the billing engine (`applyInvoice`) after a successful `PaymentAttempt`, or by a platform user's manual mark-paid (method `manual`, reference `MANUAL-...`). Include both; report the split by attempt method.
- Excluded: `open`, `void`, `uncollectible`; zero-value invoices count as 0.
- Only `open` invoices can be voided, so a paid invoice never disappears. Subscription refunds are **not modelled** (provider money that cannot be applied becomes a `CapturedPaymentException`; resolution `refunded` reverses nothing in invoices). Revenue is therefore gross of provider refunds; report open exception totals separately.
- Existing `getRevenueTrend` returns the key `mrrKobo` but is collected revenue, not MRR; Analytics will name it `revenueKobo`.

## 21. Platform failure handling (verified)

- `PlatformOverviewUseCase` loops over schools **one at a time**; per school it opens that school's tenant client, and a thrown error is caught and counted as `unreadableSchools`. No error detail is logged or returned, no timeout, no concurrency control, no retry.
- `getTenantClient()` keeps one `pg.Pool` (max 5) per school schema in a map and never closes them; idle connections are released by `pg` defaults, but a fan-out touches every school and the number of live pools only grows.
- Consequence: totals silently understate when schools fail (the count is the only signal), and one hung school stalls the whole request.
- **Analytics policy:** bounded concurrency (for example 5), per-school timeout, no retry within a request, per-school failure recorded server-side with school id and reason, response carries `coverage: { schoolsTotal, schoolsReadable, schoolsFailed, failedSchoolIds? }` (ids only for platform admins) and every cross-school figure is flagged `partial: true` when coverage is incomplete. Never return a partial total as complete.

## 22. Remaining risks (additions)

- Production database timezone unknown (section 14).
- `refactor/api` role templates lag `refactor/modules` (section 16).
- Finance collections defect and mixed `paidAt` semantics (sections 14 and 17).
- Tenant pools accumulate with platform fan-out (section 21).


## 23. Timezone-history migration: status and required staging verification (Stage 1 and 2)

**Status: pending verification on staging. Do not deploy to production until done.**

What has been run: `20261121100000_school_timezone_history` was applied to a real PostgreSQL 16 after all earlier public migrations, and exercised against thirteen synthetic schools (never changed, one change, two changes, change made before audit logging, log entry without an old value, log entry dated before the school existed, unrelated audit rows, log disagreeing with the current zone, first of several changes without an old zone, a discontinuous chain, a blank old zone, two changes at the same instant, and a complete three-change chain). Two defects were found in the first version of the backfill (a repeated zone and an untrusted trail). **Review of the R5.1 Part 1 PR then found a third and blocking one:** the initial zone was taken from the first non-null old zone, so an earlier change with no old zone silently started the history at a later row's old zone and, if the last zone still matched `School.timezone`, a false timeline was kept. The backfill now **fails closed per school**: the audit chain is used only if every change has a usable old and new zone, is dated after the school's creation, does not share an instant with another change, and each change's old zone equals the previous change's new zone; otherwise the school gets one open row with its current zone from creation. The final-zone equality check is kept. All of it is covered by `tests/analytics/timezone-history.migration.db.test.ts`.

What that does **not** prove: real audit logs will contain shapes the synthetic data does not. Before production:
1. Restore a recent production backup to staging and run the migration there.
2. Check every school has exactly one open row equal to `School.timezone`:
   `SELECT s.id FROM "School" s WHERE (SELECT count(*) FROM "SchoolTimezoneHistory" h WHERE h."schoolId"=s.id AND h."effectiveTo" IS NULL) <> 1 OR (SELECT h.timezone FROM "SchoolTimezoneHistory" h WHERE h."schoolId"=s.id AND h."effectiveTo" IS NULL) <> s.timezone;` must return no rows.
3. List schools with more than one row and compare each change date with what the school remembers; list schools whose history was discarded as unprovable or untrusted (single row, but with `school.updated` timezone entries in the audit log) so the owner knows which schools' old reports use the current zone throughout. Count schools by outcome (never changed / chain trusted / chain unprovable / final zone mismatch) and review the unprovable ones.
4. Check `_prisma_migrations.checksum` for `20261121100000_school_timezone_history` in **every** target environment (the file has had three versions on the PR branch: `5269b620…c87`, `99fe86fd…848`, and the current `414f2daf5b55a4507e0bf2bdfb32807561968906e78817af2771037cf345bfd5`; none was merged before this PR). An environment that applied an earlier version needs a decision before deploying. Do not treat the synthetic tests as production migration safety.
5. Check `AuditLog` retention: changes older than the oldest retained log entry cannot be recovered.
6. Schools with no change records get one open row from their creation in their current zone: that is correct if they never changed zone, and the only possible answer if they changed it before logging existed.
Rollback: the migration only creates a new table; dropping `SchoolTimezoneHistory` restores the previous state (Analytics then falls back to each school's current zone for all time).

## 24. Typecheck baseline

`tsc --noEmit` on an untouched `origin/refactor/api` reports **23 errors**. The committed generated Prisma clients were behind the schemas that were already merged. Regenerating the public client for the new `SchoolTimezoneHistory` model also brought it up to date, which clears 20 of them. **3 errors remain; they are identical on the baseline and none was introduced by Analytics:**
- `src/modules/audit/repositories/audit-outbox.repository.impl.ts` lines 8 and 23: `Property 'auditOutbox' does not exist on type 'PrismaClient'`. The `AuditOutbox` model is in `tenant.prisma` but the committed tenant client lacks it (the tenant client was not regenerated here).
- `src/modules/subscriptions/services/billing-engine.service.ts` line 74: `Argument of type 'string | undefined' is not assignable to parameter of type 'string'` (a genuine type issue in billing code).
Regenerating the tenant client should clear the first two; the third needs the billing owner. Each future Analytics stage must keep this count at 3.

**Other pre-existing failing tests** (identical on the baseline, not touched): `finance/payroll.test.ts` (43), `finance/payroll-transfers.test.ts` (18), `finance/finance-settings.test.ts` (1), `classes/subjects.test.ts` (1), `events/events.types.migration.test.ts` (1), `graduation/graduation.db.test.ts` (18 cancelled), and `students/student-import.db.test.ts` hangs.

## 25. Role grants (implemented in Stage 2)

Deliberate, minimal grants that match each role's existing responsibilities. Nothing is granted to make dashboards visible.

| Role | Analytics permissions | Why |
|---|---|---|
| School admin | all, through the locked all-access template | owns the school; still limited by the plan |
| Principal | `analytics.view` (whole school) | leads academics and attendance; **no finance analytics, no export** (grant deliberately if wanted) |
| Branch principal | `analytics.view` (own branches) | branch leadership; the students, staff and attendance scopes narrow it further |
| Bursar | `analytics.finance.view` (school-wide) | finance staff only; sensitive; no school analytics screens; needs the plan's finance analytics too; inert until the Stage 3 finance endpoint exists |
| Teacher | none by default | their use is class and subject analytics (Stage 3); the assigned-class scope is built and tested, so a school can grant `analytics.view` through the role editor |
| Student, guardian | none | no analytics in v1 |
| Export, platform analytics | nobody by template | export is sensitive and granted deliberately; platform analytics is platform-realm (Stage 4) |

**Rollout:** run `sync:registries`, then `sync:school-roles --dry-run` and review. Template changes reach existing schools only for roles a school has not customised. `analytics.finance.view` is sensitive: review the bursar line of the dry run before applying it to existing schools. After rebasing on `refactor/modules`, re-run `tests/analytics/permissions.test.ts` (bursar lost `students.view` there, which is why it gets no school analytics).

## 26. Finance payment date: verification result (Stage 3, decision 2)

**Question:** can the journal entry date stand in for `Payment.paidAt` (which mixes a date and an instant)? **Answer: yes, with one disclosed caveat. Implemented as the finance date basis.**

Verified in code (`payments/services/payment-confirmation.service.ts`, `ledger/services/posting.service.ts`):
- Every confirmed payment posts a `PAYMENT` journal whose `entryDate` is `paidOn = p.paidAt ? dayString(p.paidAt) : todayInFinanceZone(now)`. `dayString` is the UTC calendar date.
- **Manual payments:** `paidAt` is the date the user entered at UTC midnight, so the journal date is exactly the entered date. Reliable.
- **Online (gateway) payments:** `paidAt` is the provider's instant, so the journal date is its UTC calendar day. A payment made between 00:00 and 01:00 in Lagos is booked to the previous day. This is the books' own date (the ledger, period close, bank reconciliation and the `FUTURE_DATED` integrity check all use it), so analytics now reconciles with the books, but it can differ from the Lagos calendar day by one day for that one hour. Every finance response states `dateBasis: "journal_entry_date"` and carries a `FINANCE_DATE_BASIS` data-quality note saying this.
- The posting service refuses future dates and files each entry in an open period, and the journal is created in the same transaction as the confirmation. Only confirmed payments have a journal, so pending, awaiting and failed payments can never be counted.
- **Reversals** create a separate journal dated when the reversal is posted. Analytics counts a reversal on that day, not on the original payment's day, so a closed period never changes. **Correction (found in Part 3):** the payments module does not use the ledger's `reverse()` and sets no `reversalOfId`. It posts a new journal with `sourceType PAYMENT`, `purpose REVERSE`, `sourceId` = the payment id, and never edits the original. A query that follows only `reversalOfId` finds no payment reversal at all. Analytics therefore counts that journal, and also a ledger reversal of a payment's own journal (`sourceType REVERSAL`). Manual ledger reversals of refund or invoice journals are not reflected in the finance figures (documented limitation).
- Recommendation for the finance owner (not changed here): post gateway payments on the finance-zone (Lagos) date, which would remove the one-hour caveat.

Other finance rules adopted: invoices are counted by issue date and exclude draft and void (waived is shown apart); the collection rate is the share of what was invoiced in the period that has been paid so far, from active allocations of confirmed payments; refunds count when PAID, on the refund journal's date; all sums are done in the database, with money as whole kobo.

## 27. Stage 3 as built

- **Academics** (`GET /analytics/academics`): one term (default current); published and locked sheets only (the grades module's rule, with a test that the two lists cannot drift); pass from each sheet's frozen scale; by class, by subject, term trend; grades scope helpers reused and intersected with the analytics scope; terms older than the plan's history are refused or hidden with a note.
- **Finance** (`GET /analytics/finance`): school-wide only; needs the plan's finance analytics (and fee management), `analytics.finance.view` and `fees.reports.view`, both school-wide; a branch filter is refused (strict query).
- **Exports** (`GET /analytics/exports/:key`): eight keys, aggregate tables only; needs `analytics.export` and the export entitlement and the access of the report being exported; row limit enforced before release; per-user rate limit (10 a minute); every export audit-logged; CSV through the shared writer (formula-defused, BOM, naira).
- **Not built (by design):** admissions (no source data), branch-scoped finance, finance previous-period comparison, scheduled or stored exports, PDF.

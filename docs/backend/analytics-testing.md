# Analytics Testing Strategy and Acceptance Cases

> **Status:** Executed for Parts 1, 2 and 3. Sections 2 to 5 are the acceptance cases and strategy; sections 6, 7 and 8 record what was actually run for each part and what it returned. Stage 4 (Platform Analytics) has no tests because it is not built.
> **Rule:** a test is reported as passed only if it was executed. Anything not run is listed as not run, with the reason, in the PR description (CONTRIBUTING rule 4).

## 1. Framework and layout

- Runner: `node:test` through `tsx`, the repository's existing setup. Tests live in `apps/api/tests/analytics/`, with fakes in the same style as other modules (in-memory repositories, injected `now`).
- Three layers:
  1. **Pure unit tests** (no database): date service, metric calculators, entitlement and limit checks, scope translation, cache keys, CSV writer. Run everywhere.
  2. **Use-case tests with fakes**: authorization order, entitlement order, error codes, envelope shape.
  3. **Database integration tests** (need `TEST_DATABASE_URL` and a migrated tenant schema): SQL aggregates, indexes, timestamp semantics, two-school isolation, platform fan-out failure. Skipped automatically without a database, and the skip is stated in the PR.
- Contract tests: extend `tests/contracts/parity.test.ts` for the new `packages/contracts` types.
- Commands to run and report: `npm run typecheck`, `npm run lint`, the analytics test files, the full API suite, and the contract parity test.

## 2. Test data (fixtures)

- School A (Lagos, Premium, 2 branches), School B (Lagos, Premium), School C (`America/New_York`, Standard), School D (`Pacific/Auckland`, Starter), School E (Free, lapsed).
- Per school: staff (admin, principal, branch principal, bursar, class teacher, subject teacher, plain teacher), students across both branches, one withdrawn, one graduated, one transferred branch, guardians linked to two children, a current and a previous term, holidays.
- Money: invoices (draft, void, waived, unpaid, partial, paid), payments (confirmed, pending, awaiting confirmation, failed, reversed), allocations (one reversed), unallocated credit, a refund (requested, paid).
- Time: all instants injected; helper `lagos(dateString)` builds UTC from school-local wall time.

## 3. Acceptance cases

Each case has an ID so the PR can cite it. **P** = pure, **U** = use case with fakes, **D** = database.

### 3.1 Metric correctness
| ID | Case | Layer |
|---|---|---|
| M1 | Empty school returns valid zero/unavailable payloads, no errors | U, D |
| M2 | Zero denominator gives `null` rate, not 0 or NaN | P |
| M3 | Previous-period zero baseline gives `change: null` | P |
| M4 | Active students equals `ACTIVE_STUDENT_WHERE` (inactive and graduated excluded) | D |
| M5 | New student enrolments count a student once, on the earliest `Enrolment.createdAt`; rollover and promotion rows do not count | D |
| M6 | Student or user account creation alone does not create an enrolment | D |
| M7 | New user accounts by month and persona; independent of enrolments | D |
| M8 | Attendance rate excludes excused; present+late over present+late+absent; future days and holidays excluded | P, D |
| M9 | Corrected attendance updates live results | D |
| M10 | Academic average uses `published` and `locked` sheets only; draft, submitted, approved excluded; reopened sheet removed | D |
| M11 | Fees collected: `CONFIRMED` payments only; pending, awaiting, failed excluded | D |
| M12 | Reversed allocations (`reversedAt` set) and `REVERSED` payments excluded | D |
| M13 | Refunds counted when `PAID` only; refund shown separately from collections | D |
| M14 | Partial and unallocated payments: collected includes allocated amount; unallocated shown as credit | D |
| M15 | Duplicate payment events do not double count | D |
| M16 | Cancelled (`void`) and `draft` invoices excluded from invoiced and outstanding; `waived` reported separately | D |
| M17 | Collection on the last day of the range is included (regression for the existing report's boundary defect) | D |
| M18 | Manual payment (date at UTC midnight) lands on its entered day; gateway payment at 23:30 UTC lands on next local day in Lagos | P, D |
| M19 | Platform revenue: paid invoices only, by `paidAt`, manual and gateway split, void/open excluded | D |
| M20 | Students joining mid-term, withdrawn students and branch transfers follow documented denominators | D |
| M21 | Admissions returns `available: false` | U |

### 3.2 Timezone and dates
| ID | Case | Layer |
|---|---|---|
| T1 | Lagos day boundary: 23:30 UTC belongs to the next Lagos day | P |
| T2 | School C (New York): local day boundary and offset | P |
| T3 | School D (Auckland): day ahead of UTC | P |
| T4 | Month boundary produces `[start, end)` with the first instant of the next month excluded | P |
| T5 | Week boundary with Monday default and configurable week start | P |
| T6 | DST: spring-forward day has 23 hours, fall-back day 25 (New York); no 24-hour assumption | P |
| T7 | Half-open ranges: an event at exactly `end` is excluded, at exactly `start` included | P, D |
| T8 | Timezone change: reports before and after the change use the zone in force at the time; the change is audited; a finalized earlier report is unchanged | P, D |
| T9 | Range spanning a timezone change returns split series (or `ANALYTICS_TIMEZONE_CHANGE_IN_RANGE` if a single bucket is requested) | U |
| T10 | Viewer in another timezone gets identical boundaries (device zone ignored) | U |
| T11 | Platform analytics uses `PlatformSettings.defaultTimezone` and reports it | U |
| T12 | `Attendance.date` is never zone-converted | D |
| T13 | Future periods and invalid ranges rejected with `ANALYTICS_INVALID_RANGE` | U |
| T14 | UTC integrity: analytics reads timestamps as UTC regardless of the database session zone (probe with `SET TIME ZONE 'Africa/Lagos'` in the test session) | D |

### 3.3 Entitlements and limits
| ID | Case | Layer |
|---|---|---|
| E1 | Starter, Standard, Premium each receive Basic Analytics | U |
| E2 | Free has no Analytics (403 `FEATURE_NOT_AVAILABLE`) | U |
| E3 | Advanced unavailable on Starter | U |
| E4 | Finance denied when the plan lacks it; denied when the user lacks `analytics.finance.view` even if the plan has it | U |
| E5 | Lookback exceeded returns `ANALYTICS_LOOKBACK_EXCEEDED` with `limitDays`, before any query runs (spy on repository) | U |
| E6 | Range longer than max returns `ANALYTICS_RANGE_TOO_LARGE` before any query | U |
| E7 | Upgrade takes effect once the billing change is applied (cache invalidated) | U |
| E8 | Scheduled downgrade keeps current entitlements until `currentPeriodEnd` | U |
| E9 | Expired/lapsed school (on Free) denied; data untouched | U |
| E10 | `past_due` within grace keeps entitlements; no Analytics-specific grace logic | U |
| E11 | Export entitlement missing denies export | U |
| E12 | Export rows over `analytics.max_export_rows` rejected, never truncated | U |
| E13 | School entitlement override and expiry respected | U |
| E14 | No plan names appear in controllers or analytics code (static check) | P |
| E15 | Entitlements revalidated when an export file is released | U |

### 3.4 Authorization and isolation
| ID | Case | Layer |
|---|---|---|
| A1 | School A caller cannot read School B (host and token mismatch) | D |
| A2 | Client-supplied `schoolId`, `branchId`, `classId`, `studentId` never widen scope | U |
| A3 | Branch principal sees only own branch; other branch id returns `ANALYTICS_BRANCH_FORBIDDEN` | U, D |
| A4 | Branch filter by a school-wide caller works and does not exceed their scope | U |
| A5 | Teacher sees only classes they lead or subjects they teach; class teacher sees own class | D |
| A6 | Subject teacher cannot see other subjects' grades | D |
| A7 | Finance requires entitlement and permission; bursar without `analytics.finance.view` denied | U |
| A8 | Guardian and student have no analytics endpoints in v1 (403) | U |
| A9 | Platform admin reaches platform routes; school users get 403; platform admins cannot use school routes | U |
| A10 | Check order is authentication, tenant, permission and scope, entitlement, limits (assert with spies) | U |
| A11 | Totals, charts, drill-downs and CSV for one caller all use the same scope (same numbers) | D |
| A12 | Role templates still grant the expected analytics access: Part 1 adds none (asserted: zero analytics grants outside the all-access template); the Part 2 and Part 3 grants are asserted when they are added | U |

### 3.5 Reliability and performance
| ID | Case | Layer |
|---|---|---|
| R1 | Late-arriving and backdated records appear in the right period | D |
| R2 | Corrected records change live results | D |
| R3 | Large range on a large fixture stays under the agreed time budget (budget set after first measurement) | D |
| R4 | Pagination: stable order, `page`/`limit`, correct `meta`, no overlap | D |
| R5 | `EXPLAIN` shows indexed access for tenant/date queries; any new index justified by measurement | D |
| R6 | No query loads a whole table into memory (row-count guard on repository results) | D |
| R7 | Cache key includes school, realm, scope fingerprint, branch set, entitlement values, parameters | P |
| R8 | Two callers with different scopes never share a cached response | U |
| R9 | Cache expiry and invalidation after source data changes | U |
| R10 | Platform fan-out: one failing school and one slow school; response has `partial: true` and `coverage`; healthy totals still returned; per-school timeout enforced; concurrency cap respected | U, D |
| R11 | Export is rate limited; sensitive exports write an audit row with actor, filters, row count | U |
| R12 | CSV safety: formula-injection defusing, BOM, no personal data beyond the permitted columns | P |

## 4. Out of scope for the first release

Scheduled reports, saved views and PDF export are not tested because they are not built. The date service keeps local-schedule-to-UTC conversion pure so it can be tested later.

## 5. Reporting results

The PR description lists: commands run with pass/fail counts, tests skipped and why (for example no `TEST_DATABASE_URL`), and any case ID not covered. No result is claimed that was not executed.

## 6. Part 1 results (R5.1 Foundation), executed for the Part 1 PR

**Environment.** Node 22, Prisma 7.10.1, a local PostgreSQL 16 and Redis 7 started in the sandbox, with the CI database layout (`schoolos_test`, `TEST_DATABASE_URL` and the three other database URLs pointing at it). Two deviations, both caused by the sandbox network allowlist and neither changing what was tested: (1) the Prisma native schema engine cannot be downloaded, so `prisma generate` ran with `PRISMA_SCHEMA_ENGINE_BINARY=/bin/true` (generation does not need it; the result is verified by a clean `git diff --exit-code -- apps/api/src/generated`), and `prisma migrate deploy` was replaced by an equivalent script that applies each `migration.sql` in name order in one transaction and records its sha256 checksum in `_prisma_migrations`; (2) `sync:registries` was run through the test environment setup so the app's required variables had harmless dummy values. Run `npm run prisma:migrate:deploy:public -w apps/api` in CI as usual.

| Check | Result |
|---|---|
| Baseline before changes (same environment, branch `analytics-module`) | typecheck clean; `check:db-budget` satisfied; `npm test`: 2,252 passed, 0 failed, 0 skipped |
| `prisma:generate` then `git diff --exit-code -- apps/api/src/generated` | clean (exit 0) |
| Public migrations on a fresh database | 27 of 27 applied, including `20261121100000_school_timezone_history` (checksum `414f2daf5b55a4507e0bf2bdfb32807561968906e78817af2771037cf345bfd5`, the version after the fail-closed review fix) |
| `typecheck` (`apps/api`) and `tsc --noEmit` (`packages/contracts`) | clean |
| `check:db-budget` | satisfied (committed 448, headroom 24) |
| `npm test` (full API suite, PostgreSQL and Redis available), re-run after the fail-closed migration fix | **2,362 passed, 0 failed, 0 skipped, 0 cancelled** (2,356 before the review fix, +1 role-template test, +5 fail-closed migration cases) |
| `sync:registries` on a fresh database, run twice | both exit 0; run 2 creates nothing (see below) |

**Analytics tests (103, in `apps/api/tests/analytics`):** `time-zone`, `reporting-period`, `analytics-scope` (pure rules); `access` (permission, entitlement, scope, capabilities including `not_released`); `timezone-and-defaults` (registries, plan defaults, zone history rules); `entitlement-sync-policy` (R-04 failure policy, idempotence, console edits kept); `school-timezone-hook` (R-05: failure path, optional dependency, Awilix PROXY, real container); `timezone-history.migration.db` (14 cases of the backfill on real PostgreSQL, synthetic edge-case schools in a throwaway schema, including the fail-closed cases: first of several changes with no old zone, discontinuous chain, blank old zone, two changes at the same instant, and a complete chain that must still be reconstructed); `capabilities.http` (14 request-level cases through the real Express app: 200 shape, plan not included, branch scope, 401 missing and malformed token, 403 no permission, OWN-only guardian, tenant mismatch, platform session, non-school host 400, unknown host 404, suspended school 403, school id never taken from the client, no other analytics route exists).

**Registry sync reports.** Run 1: features created 38 (0 skipped for analytics), permissions created 141, role templates created 7, plans created 4, `analyticsEntitlements` added 21 / kept 0 / `missingPlans` [] / `skippedFeatures` []. Run 2: features unchanged 37, permissions unchanged 141, role templates kept 7, plans kept 4, `analyticsEntitlements` added 0 / kept 21 / `missingPlans` [] / `skippedFeatures` []. The two non-analytics skips (`support.priority`, `branches.max`) are existing behaviour. The database then holds the three school keys `analytics.view`, `analytics.finance.view`, `analytics.export`, nine analytics feature definitions, analytics entitlements on Starter (3), Standard (9) and Premium (9) and none on Free, **no `platform.analytics.view`**, and **zero analytics rows in `RoleTemplatePermission`** (only the all-access `school_admin` template holds them).

**Failure policy (R-04).** `skippedFeatures` makes `sync:registries` exit non-zero; `missingPlans` is a warning. Tested without a database in `entitlement-sync-policy.test.ts`.

**Timezone update hook (R-05).** Decision for this stage: best-effort. The school update and its audit entry are saved first; if recording the history row throws, the request still succeeds and the failure is logged with the school id (never swallowed silently). Reports do not rewrite the past, because a zone the history has not caught up with is treated as starting now. Reviewer confirmation of this decision is requested in the PR.

**Not run, and therefore not claimed:** the migration against a production-shaped copy of real audit data (R-01 is open: no such environment was available, and no run against any real environment was made); lint; load or query-plan work (no report queries exist yet); the web app.

## 7. Part 2 results (R5.1 Basic school analytics), executed for the Part 2 PR

**Environment.** Same as section 6 (local PostgreSQL 16 and Redis 7, Node 22, Prisma 7.10.1) with the same two sandbox deviations (Prisma native schema engine unavailable, so `prisma generate` used `PRISMA_SCHEMA_ENGINE_BINARY=/bin/true` and migrations were applied by an equivalent script that records checksums; `sync:registries` run through the test environment setup). Base: `analytics-module` at `07b75d9` (Part 1 merged).

| Check | Result |
|---|---|
| Baseline at the start of Part 2 (end of Part 1 on the same machine) | 2,362 tests passed, 0 skipped |
| Public migrations on a fresh database | 27 of 27 applied (Part 2 adds no migration) |
| `prisma:generate`, then `git diff --exit-code HEAD -- apps/api/src/generated apps/api/prisma` | clean (Part 2 changes no schema) |
| `typecheck` (`apps/api`) and `tsc --noEmit` (`packages/contracts`) | clean |
| `check:db-budget` | satisfied (committed 448, headroom 24) |
| `npm test` (full API suite, PostgreSQL and Redis available) | **2,492 passed, 0 failed, 0 skipped, 0 cancelled** (2,480 at first submission; +12 for the P2 review fix) |
| `sync:registries` on a fresh database, run twice | both exit 0; run 2 creates nothing; analytics entitlements added 21 then kept 21; `skippedFeatures` and `missingPlans` empty in both |
| Role templates after the sync | exactly `principal` `analytics.view` `ALL` and `branch_principal` `analytics.view` `BRANCH`; no `platform.analytics.view`; no bursar grant |
| `npm run lint -w apps/api` | **not run: the API package has no `lint` script** (CI lints only `apps/web`); no lint tooling was added |

**Tests added or reworked for Part 2**
- `school-analytics.http.test.ts` (55 request-level cases through the real Express app, two real tenant schemas, real JWTs and host-based tenant resolution): for each of the five endpoints, 200 with the envelope and common fields, 401 (no or malformed token), tenant mismatch 403, `PERMISSION_DENIED` without any analytics permission, `FEATURE_NOT_AVAILABLE` on a plan without analytics, the school id taken only from the host, range errors (400 impossible range, 403 plan limit, malformed date, bad granularity), and series gating by plan; for the four module endpoints, the module permission requirement and `ANALYTICS_BRANCH_FORBIDDEN`; overview sections unavailable with a reason; staff at OWN scope refused; cross-school isolation; scope on the numbers (branch totals and series agree); no Part 3 route mounted.
- `school-analytics.rules.db.test.ts` (8 cases on real PostgreSQL): a published holiday is excluded from the rate and counts even when marks were taken before it was declared (drafts and ordinary events are not holidays); a holiday day shows `null` in a daily series and a mark stored with a clock time is counted once on its own day (this case caught a real overwrite bug in the checkpoint repository); a correction shows in the next report; a day without marks gives a `null` rate; new enrolments use the earliest recorded enrolment, not `admittedAt` and not a re-enrolment; staff joiners are grouped by the database and the total, comparison and series agree; a zone change inside the range splits it into tiling segments and counts each instant once; the 20,000 record cap keeps the count exact, withholds the trend and states the truncation.
- `enrolment-bulk-timezone.test.ts` (5 cases, no database; review finding P2) and `reporting-period.test.ts` (7 added): the bulk-recording day across a school time zone change is read per zone segment. Covers a burst that the current zone would put on the wrong day, a real bulk day the current zone would split and hide, an even spread that must stay unflagged, the old zone's last stretch agreeing with the trend bucket, and a school with no zone change. The first two fail on the previous code.
- `school-analytics.db.test.ts`, `metrics.test.ts`, `wiring.test.ts` (from the checkpoint, updated): isolation between schools, branch and assigned scope, scope intersection, first-recorded enrolment, zone boundaries, plan limits and lookback, and the unreleased `accounts` section.
- `permissions.test.ts` and `events.test.ts`: the permission matrix asserts **exactly** the two approved grants across all role templates; the Events guard lists them as exact `laterAdditions` entries (never a prefix exemption).
- `access.test.ts` and `capabilities.http.test.ts`: `RELEASED_AREAS` is pinned to the six released areas; `academics`, `finance` and `export` stay `not_released`.

**Role-sync dry-run (recorded, nothing applied).** Two schools were provisioned from the Part 1 templates (a standard one and one whose `principal` role the school had customised), the Part 2 templates were synced (`grantsChanged`: `principal: +1`, `branch_principal: +1`), then `sync:school-roles --dry-run` printed:

```
School role sync (DRY RUN: nothing is written)
✅ Standard School (provisioned before Part 2): 2 updated, 0 version-only, 3 unchanged, 0 skipped
     principal: +1 ~0 -0
     branch_principal: +1 ~0 -0
✅ Customised School (principal edited by the school): 1 updated, 0 version-only, 3 unchanged, 1 skipped
     branch_principal: +1 ~0 -0

Customised roles left alone (add permissions by hand):
 - Customised School (principal edited by the school) / principal

Revocations: 0 role(s) would lose named permissions.
```

**Rollout decision for existing schools (owner to confirm; not applied anywhere).** After `sync:registries` in an environment, run the dry-run there first. The sync adds `analytics.view` to each school's un-customised `principal` and `branch_principal` roles. A school that customised its principal keeps that role unchanged and is listed for a manual decision. Until a school's role has the key, the person cannot open analytics (the route needs `analytics.view`), and the school's plan must also include analytics.

**Query plans.** Captured with `auto_explain` on representative fixtures (430,000 and 1,830,000 attendance rows): see `analytics-query-plans.md`. No index or migration is included in Part 2.

**Not run, and therefore not claimed:** a run against production-shaped data or any real environment; lint; concurrency, cold-cache or very large school benchmarks; the web app; Part 3 reports and exports.

## 8. Part 3 results

**Local run** of the full API suite on the Part 3 branch (PostgreSQL 16 and Redis, real tenant schemas): **2,581 tests, 2,581 passed, 0 failed, 0 skipped, 0 cancelled** (2,492 on the Part 2 branch; +89). `tsc --noEmit` is clean for the API and the web app, `check:db-budget` is satisfied, web lint has 0 errors.

**CI.** CI run #515 (head `e7309b4`) completed successfully: `api` (typecheck, connection budget, API tests including the PostgreSQL-backed suites), `web`, `audit` and GitGuardian all passed. The CI job log, not this document, is the record of CI's own test total: it was not retrievable from the environment this was written in, so no CI count is stated here. The counts above are the local run and are labelled as such.

New files (all in `apps/api/tests/analytics/`):
- `advanced-analytics.db.test.ts` (27 tests, real database): academics (published and locked only, scope, class and subject breakdown, lookback, trend), finance (journal-date basis, received/reversed/refunded, weekly tiling, outstanding, collection rate) and the export access, audit-log, formula-defusing and plan-limit cases. Source-report parity for all eight export keys is in `advanced-analytics.export.db.test.ts` below.
- `advanced-analytics.rules.db.test.ts` (14; the last two are the PR #127 P2 regression: a confirmed payment with an active allocation whose journal is later reversed in the ledger is out of the collection-rate numerator while received and reversed keep their journal dates): the scale frozen on the sheet beats today's grading configuration; a grade missing from the frozen scale is reported, not guessed; adjacent terms never leak; empty results; exact kobo above 2^53; nothing invoiced; a school with no data; and a **drift guard** that reads the payments module's source to pin the journal shapes analytics depends on.
- `advanced-analytics.export.db.test.ts` (20, real database, PR #127 review): a seeded two-branch school (enrolments, staff joins, attendance, academics, finance with a reversal). For **each of the eight export keys** the CSV header, every row, the period and time-zone metadata, the applied filters and branch scope (read back from the audit entry) and the data-quality codes are compared with rows built from the source JSON report, for an all-access admin and (for the six scoped keys) a branch-scoped person; plus hand-checked values, an admin `branchId` filter, a branch person who cannot widen to another branch, the same error on export and report for a person without the report's permissions, and refusal of branch-scoped finance and of `branchId` on both finance exports. Mutation-checked: pointing `staff-trend` at the enrolments report, or swapping a `finance-collections` column, fails four of them.
- `advanced-analytics.http.test.ts` (14, real Express app): permissions, plan gates, tenant isolation, the CSV headers, the refusal of `branchId` on finance, 401s, and the export limiter (10 per user per minute, then 429 `RATE_LIMITED`; refused requests do not spend the budget).
- `analytics-export.unit.test.ts` (9, no database): unknown key, finance `branchId`, incomplete trend refused, row limit, RFC 4180 quoting and formula defusing, exact money, audit entry.
- `advanced.unit.test.ts`: pure helpers.

Mutation check: disabling the payments-module reversal branch of the finance query fails 3 tests (reversals, the weekly series and the finance export), so the corrected model is guarded.

Updated for the release of the three areas: `access.test.ts`, `capabilities.http.test.ts`, `school-analytics.http.test.ts`, `wiring.test.ts` (routes and container), and the CORS header test in `tests/infrastructure/request-context.test.ts`.

---

## Subscription and revenue metrics (R5.2.4 / S4)

New files in `apps/api/tests/analytics/`:
- `platform-subscriptions.unit.test.ts` (no database): envelope, basis labels, kobo strings, timezone-bucket ranges, R2/R3/R4 at the response level, P-10 semantics, D11 cells, P-7/8/12 shape, key-deny and privacy walks, audit shape, the overview headline unchanged (`not_released`) for every caller, with and without `platform.subscriptions.view`, static no-tenant and no-legacy-stats checks.
- `platform-subscriptions.db.test.ts` (real database, independent SQL on a separate connection): P-6 (Free counted, released school excluded, two live rows counted once, same-instant tie, non-live statuses never counted); P-9 fixtures F1..F10 and invariants R1..R5 with a per-invoice attribution check and independent-SQL parity. **F1-F4 and F8-F10 are produced by driving the real `BillingEngine`** against the real database (`startCheckout`, `chargeSavedCard`, `applyPaid`, `markPaidManually`, `voidInvoice`, `applyWithoutPayment`) with deterministic test-only doubles for the payment provider, notifier, audit log, encryption and entitlement cache; the engine's `paidAt = now()` is then moved into a 2001 day per invoice. F8 is a `paid_on_void` exception on a void invoice and a `superseded` exception on an invoice the engine voided because a later-ending invoice was paid first. F9 is two invoices (one `markPaidManually`, one gateway). R5 asserts, over the engine-produced window, zero unattributed cash and exactly one qualifying attempt per counted invoice. F5-F7 stay synthetic; UTC/Africa-Lagos month boundary for `paidAt` and `issuedAt`; half-open end; empty data; P-10; P-11; a query-plan observation printed as `S4_QUERY_PLAN`. Flow fixtures live in the year 2001; global snapshots use delta-with-retry.
- `platform-subscriptions.http.test.ts` (real Express app): 401; analytics-only, subscriptions-only and neither key each 403 independently; school sessions refused; refusals not audited; headers; basis labels; privacy and key-deny; strict query; no tenant pool; one audit event with correlation id and no financial value.

Updated: `platform-metrics.unit.test.ts`, `platform-capabilities.unit.test.ts`, `platform-capabilities.http.test.ts`, `wiring.test.ts`.


## D15 measurement harness (R5.2 / Issue #178)

The S2 evidence harness (`apps/api/scripts/tenant-aggregation-harness.ts`, npm script `harness:tenant-aggregation`) was extended in place; there is no second harness. Its disposable-database guard and cleanup guarantees are unchanged. The pure arithmetic lives in `apps/api/scripts/lib/harness-stats.ts` (no database; unit-tested in `tenant-aggregation.harness.stats.unit.test.ts`).

What `--load` adds:

| Need (Issue #178) | How the harness covers it |
|---|---|
| 120 synthetic schemas, documented row sizes | `--schools 120 --profile light\|medium\|heavy`. Profiles fill `Student` (padded `address`) and `AuditOutbox`; every other tenant table is empty. Profiles are planning assumptions, not customer data. Table bytes, table count and row counts are in the output. |
| Concurrent load | Closed-loop school clients (one small read-only request on one school) plus closed-loop aggregation clients; explicit duration, warm-up and pool-sampling interval. |
| Control vs treatment | Same database, seed, client counts and active schools. Control = school traffic only. Treatment = school traffic plus aggregation. Pairs alternate order. The error-rate increase is treatment minus control in percentage points, with a one-sided 95% upper bound. |
| Latency | Aggregation p50/p95/p99/max over all treatment requests (503s included) and deadline violations (wall time above the configured deadline). |
| Pool pressure | `capacityWaiters`, connections waiting/active and pool count sampled during the measured window: peak, steady state (second half), growth (last quarter peak above first quarter peak) and slope. |
| Saturation and faults | Saturation phase (client counts multiplied). Stuck tenant (a held lock; read must end as `timeout`). Partial unreadability (a renamed table; `schema_error`). All schools unreadable (must be the 503 `TENANT_AGGREGATION_UNAVAILABLE`). Very short request deadline. Every response of every phase is checked for the coverage and null-total rules. |
| Evidence | Raw JSON (`--out`), Markdown summary (`--summary-out`), PostgreSQL version and settings, runtime and hardware, pool env overrides, cleanup proof (a post-drop catalog query for this run id). No credentials, connection strings, schema names or school ids are written. |

The `evaluation` block applies the owner thresholds without relaxing them: p95 <= 3 s, p99 <= 5 s, no request above the configured deadline, `capacityWaiters` zero at steady state and not growing, error-rate increase <= 0.1 pp versus control, and correct coverage/timeout semantics under saturation. Each is `met`, `failed`, `inconclusive` (sample too small: fewer than 20 requests for p95, 100 for p99, or an error-rate upper bound above 0.1 pp). The minimum-sample rule is applied before the limit comparison, so a percentile over too few requests is `inconclusive` even when its observed value is above the limit; the value stays visible in the `measured` text or `not_evaluated`. The verdict is `all_thresholds_met` only if every check is `met` and at least 120 schools were provisioned; otherwise `threshold_failed` or `not_proven`.

Pool limits are the application's own settings (`DB_TENANT_POOL_MAX_TENANTS`, `DB_TENANT_POOL_CONNECTIONS`, ...); set them in the environment of the run. The harness records them and does not change defaults.

Tests: `tenant-aggregation.harness.stats.unit.test.ts` (pure), and a tiny-N control/treatment/fault smoke case in `tenant-aggregation.harness.db.test.ts`. The 120-school run is not part of the normal test suite; it needs an approved disposable database (CI service `schoolos_test`) and several minutes.

## D15 diagnostic and treatment experiment (R5.2 / Issue #184)

Harness-only extension of the same script. No application runtime, schema, migration, permission, API-contract or D15-threshold change.

New measurements, recorded per measured phase under `load.phases[].diagnostics`:

- tenant pool counter deltas over the measured window (pools opened/closed, capacity evictions, capacity waits and wait time, acquisitions and acquisition latency totals/max);
- per-school timing observed from outside the runtime (connection admission and BEGIN, statements, COMMIT and release) with p50/p95/max and shares;
- caller wall time next to the aggregator's own `diagnostics.elapsedMs`, and the peak number of schools read at once;
- Node event-loop delay, process CPU and host CPU;
- PostgreSQL `pg_stat_activity` samples (about 1 s) and `pg_stat_database` deltas, on the disposable database only.

New options: `--profile wide` (synthetic Student, Staff, Membership, Payment tables; row counts reported in `data.rowCountsPerSchool`), `--read-shape s5shape`, `--min-agg-requests`, `--max-duration-s` (treatment windows run until the minimum request count is reached, capped), `--control-duration-s`, `--trimmed-out` (committed evidence without raw arrays). Each control/treatment pair is evaluated on its own under `load.repetitions`.

Budget preflight: before any schema is created, the pool settings in the environment (`DB_PUBLIC_POOL_MAX`, `DB_TENANT_POOL_MAX_TENANTS`, `DB_TENANT_POOL_CONNECTIONS`) are judged with `evaluateDeploymentBudget` against an in-memory copy of `config/db-connection-budget.json` with the api group replaced, and against the live `max_connections`. A rejected configuration exits with code 3, writes the rejection as the result and runs nothing. `npm run check:db-budget` is unchanged and still runs on the committed manifest. The disposable-database guard was not widened.

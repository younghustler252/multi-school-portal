# Analytics Testing Strategy and Acceptance Cases

> **Status:** Draft for review, written before implementation. Nothing here has been run.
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
| A12 | Role templates after rebasing on `refactor/modules` still grant the expected analytics access | U |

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

## 6. Stage 1 results (executed)

Run with `tsx --import ./tests/setup/env.ts --test` on 2026-11-21. Files: `apps/api/tests/analytics/{time-zone,reporting-period,analytics-scope,access,timezone-and-defaults}.test.ts` plus the contract parity pair in `tests/contracts/parity.test.ts`.

- Analytics tests: **63 passed, 0 failed.**
- Existing suites touched by Stage 1 (contracts, foundation registries, school, roles, architecture): **71 passed, 0 failed.**
- Routes, security, events, subscriptions, setup, shared, infrastructure: 176 passed, **1 failed**: `events.types.migration` expects the last three tenant migrations to be the event-type ones, but later tenant migrations already exist on `refactor/api`. Pre-existing and unrelated; not changed.
- Typecheck (`tsc --noEmit`): **3 errors, all pre-existing and outside analytics** (the committed tenant client lacks `auditOutbox`; one in `billing-engine.service.ts`). No error in any file touched by Stage 1.
- Not run: database integration tests (no database in this environment), the full suite, lint, and the migration against a real PostgreSQL (the SQL, including the audit-log backfill, is unexecuted).

Cases covered so far: T1 to T8, T10, T13 (pure, plus the school-day `today` in capabilities), E1 to E6, E9, E11, E14, A2 to A5, A7, A8, A10, the entitlement-default sync (approved matrix, additive, idempotent). Not yet covered: T9 at use-case level, T11, T12, T14, E7, E8, E10, E12, E13, E15, A1, A6, A9, A11, A12 and all M, R cases (they depend on later stages or a database).

## 7. Stage 2 results (executed 2026-11-21/22)

**Environment:** a real PostgreSQL 16 (installed in the sandbox, timezone `Etc/UTC`) with `TEST_DATABASE_URL`, two real tenant schemas per file, built from the repository's own tenant migrations.

- **Analytics tests: 128 passed, 0 failed** (11 files; includes `school-analytics.db.test.ts` 29 tests and `timezone-history.migration.db.test.ts` 9 tests, both on real PostgreSQL).
- **Mutation check:** removing the "no earlier enrolment" clause from the new-enrolment query made 4 tests fail; restored afterwards.
- **DI wiring:** `wiring.test.ts` resolves every analytics registration through the real container and loads the router (5 passed). This is **not** an HTTP test.
- **Existing suites:** a per-file sweep of all 144 test files (no database) compared with the untouched baseline: identical results for every file except `contracts/parity.test.ts` (one more passing case, mine) and `finance/period-close-race.test.ts` (one failure in a parallel sweep, 5 passes out of 5 when run alone: a timing flake). The pre-existing failures are listed in section 24 of the audit.
- **Typecheck:** 3 errors, identical to the baseline's remaining 3 (baseline has 23; see audit section 24). `tsc` on `packages/contracts`: clean.
- **Role matrix:** `permissions.test.ts` asserts each role's analytics grants; the events baseline guard now ignores analytics keys (asserted here instead).

**Not run, and therefore not claimed:** HTTP-level tests (no running server, authentication, host-based tenant resolution or Redis here); the migration against real production-shaped data; lint; the full suite in a single run (several pre-existing tests hang or fail without their own services); load or query-plan measurements.
**Cases now covered:** the Stage 1 list plus M1 to M3, M4 (active students), M5 and M6 (new enrolments, continuation rows), M8 and M9-style attendance rules, M20 partly, A1 to A5, A7, A8, A11, A12, T7, T9-style per-segment series, T10, E5, E6, R4-style empty periods, the tenant isolation of every report, and bulk-recording detection.

## 8. Stage 3 results (executed)

**Environment:** the same real PostgreSQL 16 and real tenant schemas as Stage 2.

- **Analytics tests: 163 passed, 0 failed** (13 files). New: `advanced-analytics.db.test.ts` (27 tests on real PostgreSQL covering academics, finance and exports), `advanced.unit.test.ts` (5), more wiring and permission-matrix cases.
- **Mutation checks:** making the finance range end-inclusive failed 4 tests; dropping "locked counts as published" failed 7 tests; both restored.
- **Existing suites:** per-file sweep of all 146 test files: the only differences from Stage 2 are the new parity cases (+3 passing) and the earlier timing flake passing. The pre-existing failures are unchanged (audit section 24).
- **Typecheck:** 3 errors, identical to the baseline's remaining 3; `packages/contracts` clean.

**Covered now:** M10 to M19 (published and locked sheets, pending and failed payments excluded, reversals, refunds, partial and unallocated payments, draft/void/waived invoices, the half-open end of a range), A3, A5 to A7, A11, E4, E5, E6, E11, E12, R-empty-school, formula-injection defusing, export audit logging, plan row limits.
**Not run, and not claimed:** HTTP tests; running an export through a real HTTP response (headers are set in the controller and unit-checked only by wiring); the rate limiter under load; a real gateway webhook flow; lint; query plans or timing at scale.

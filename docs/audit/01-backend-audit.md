# 01 — Independent Backend Audit (source review)

| Field | Value |
|---|---|
| Repository | `younghustler252/multi-school-portal` |
| Baseline | `refactor/modules` at `fadad1b917e3c613688171a920102084c329fe27` |
| Review date | 2026-12-08 |
| Reviewer | Central project review |
| Scope | Backend module inventory, architecture and module-guide coverage, route/auth/tenant evidence, data integrity, tests, finance workflows, remediation-register reconciliation |
| Change policy | Read-only review. No application code, schema, migration or existing test changed. |
| Update 2026-12-10 | CI and database-test statements were updated for PR #100 (merged as `b302df9`). Statements about CI and database tests that describe baseline `fadad1b` are marked **historical**; the findings themselves are otherwise unchanged. |

## 1. Executive result

The backend has **35 module directories**, not 36. There are 35 files under `docs/backend/modules/`, but they do not map one-to-one by name: 33 same-name guides, `user` is documented as `users.md`, `events` has no module guide, and `graduation-lifecycle.md` is an integration guide rather than a standalone API module.

The backend is not ready to be marked fully audited. Existing module guides are valuable source documentation, but their depth varies and many explicitly state that routes, migrations, tests or repositories were only partly inspected. No central reviewer database-enabled test run was possible in this environment. This report therefore distinguishes source-confirmed findings from runtime claims and keeps the missing verification visible.

The most important findings to carry into the roadmap are:

1. **P1 — API production build is structurally expected to omit generated Prisma clients.** Prisma generates JavaScript under `apps/api/src/generated`; the API build runs plain TypeScript emit with `rootDir: src`, no `allowJs`, and no copy step. CI typechecks but does not build the API. The built server was not started in this review.
2. **P1 — existing-school migration runner can report success after a school migration fails.** It logs per-school errors and unconditionally exits with code 0. It also has no cross-run lock. This is a source-confirmed operational defect.
3. **P1 candidate — advisory-lock calls in Events and Payroll require a real Prisma/PostgreSQL verification.** Baseline code uses `$queryRaw` / `$queryRawUnsafe` for `SELECT pg_advisory_xact_lock(...)`, which returns PostgreSQL `void`. Dev 2's preliminary message reported Prisma adapter deserialization failures in Events and Payroll, but no final report, test artifact or PR was submitted. Treat the reported reproduction as unverified until rerun. **Update 2026-12-10:** Events was reproduced by database-backed CI and fixed in PR #101 (merged into the baseline through PR #100). Payroll's `lockStaff` and `lockLiability` remain unverified.
4. **P1 — report-card history is not revision-safe.** Unpublishing returns a card to draft and clears publication metadata; regenerating an editable card overwrites its snapshot. The previous approved/published version is not retained as a first-class revision.
5. **P2 — frontend/backend API drift is substantial.** PR #96 and PR #95 reconcile to 38 static mismatching call sites across 37 distinct method/path pairs. Runtime behavior and request/response contracts are not yet verified.
6. **P2 — database-backed test coverage is not part of CI.** *(Historical, baseline `fadad1b`; resolved by PR #100.)* The CI workflow provides Redis but no PostgreSQL and sets no `TEST_DATABASE_URL`. Database suites are conditionally skipped. A green CI run is not evidence that tenant migrations, database constraints or concurrency behavior work. **Update 2026-12-10:** PR #100 added a PostgreSQL 16 service, a dedicated test database, public-migration and Prisma-drift checks, and runs the database-backed suites in CI (2,140 API tests passed, 0 failed, 0 skipped; count read from the CI log by the reviewer). Merge enforcement (branch protection) is still not enabled.

No P0 finding is established by the submitted evidence.

## 2. Method and evidence limits

Reviewed:
- Baseline source at `fadad1b`.
- PR #95 infrastructure/architecture report.
- PR #96 frontend report.
- PR #97 master index, CI/dependency/secrets report and documentation verification.
- `docs/backend/BACKEND_REMEDIATION_REGISTER.md`, `docs/backend/needs-attention.md`, `docs/POST_STABILIZATION_BACKLOG.md`, and module guides.
- Representative source for API build configuration, CI, tenant migration scripts, report cards, grades, authentication, payroll, webhooks, enrolment and recurring expenses.
- Finance test files and their test names to distinguish business-workflow coverage from real-database coverage.

Not performed:
- No local `npm test`, typecheck, lint, API build, migration replay or HTTP request was run by this reviewer.
- No live school database, provider sandbox, browser session or production configuration was available.
- The backend's full nine-point review has not been completed for every module. The matrix below records the actual state; it does not convert a documentation guide into a completed audit.
- No claim about secret absence, tenant isolation or business workflow correctness should be read as a complete penetration test or production verification.

Evidence labels:
- **Source-confirmed:** visible in baseline code/configuration.
- **Reported:** claimed in another developer's preliminary work or an existing document; not independently reproduced here.
- **Runtime-unverified:** requires a real database, API process, provider or browser.
- **Open:** no sufficient evidence yet.

## 3. Module inventory and documentation coverage

The baseline directory inventory is 35 modules:

| Module | Guide | Review state |
|---|---|---|
| attendance | `attendance.md` | Source guide exists; scope and summary authorization documented; DB/HTTP execution outstanding |
| audit | `audit.md` | Source guide exists; outbox and read paths documented; public DB/query tests outstanding |
| auth | `auth.md` | Source guide exists; session/invite architecture documented; end-to-end route coverage incomplete |
| automation | `automation.md` | Source guide exists; scheduler and idempotency documented; real worker/DB tests outstanding |
| bank-reconciliation | `bank-reconciliation.md` | Source guide exists; matching/sign-off documented; PostgreSQL concurrency and HTTP tests outstanding |
| branches | `branches.md` | Partial source review; repository, usage service and tests require further inspection |
| classes | `classes.md` | Partial source review; remaining use cases, schema and tests require inspection |
| enrolment | `enrolment.md` | Source guide exists; branch scope is implemented in baseline; DB/migration and HTTP execution outstanding |
| events | **Missing** | No dedicated module guide; add guide and audit event-type locking/DB tests |
| expenses | `expenses.md` | Source guide exists; approvals, budgets and recurring flows documented; DB/HTTP/worker tests outstanding |
| feedback | `feedback.md` | Source guide exists; platform-management and abuse-control gaps remain |
| fees | `fees.md` | Source guide exists; invoice and adjustment flows documented; DB/HTTP/migration tests outstanding |
| finance-reports | `finance-reports.md` | Source guide exists; report-engine and CSV coverage gaps remain |
| finance-settings | `finance-settings.md` | Source guide exists; grace-days setting mismatch and DB/HTTP tests remain |
| gateway-settlements | `gateway-settlements.md` | Source guide exists; no dedicated module test suite identified |
| grades | `grades.md` | Source guide exists; mark-sheet workflow and scopes documented; HTTP and DB verification outstanding |
| guardians | `guardians.md` | Partial source review; update/repository/schema/tests need further inspection |
| ledger | `ledger.md` | Source guide exists; double-entry and period locks documented; real DB/HTTP verification outstanding |
| message-templates | `message-templates.md` | Source guide exists; real tenant DB/HTTP tests outstanding |
| notifications | `notifications.md` | Source guide exists; outbox/worker behavior documented; real DB/provider tests outstanding |
| payments | `payments.md` | Source guide exists; payment, credit and refund workflows documented; DB/HTTP/provider tests outstanding |
| payroll-transfers | `payroll-transfers.md` | Source guide exists; state machine and reconciliation documented; DB/provider/HTTP tests outstanding |
| payroll | `payroll.md` | Source guide exists; calculations, runs, profiles and remittances documented; DB/HTTP tests outstanding |
| plans | `plans.md` | Source guide exists; entitlement and pricing gaps remain; no dedicated test suite identified |
| platform-settings | `platform-settings.md` | Source guide exists; DB-backed singleton and HTTP verification outstanding |
| report-cards | `report-cards.md` | Source guide exists; proposal comparison is completed separately in the roadmap report; revision/versioning gaps remain |
| roles | `roles.md` | Source guide exists; registry/sync and full module-wide enforcement review outstanding |
| school-settings | `school-settings.md` | Source guide exists; upload/storage/tenant DB tests outstanding |
| school | `school.md` | Source guide exists; provisioning/lifecycle/provider verification outstanding |
| sessions | `sessions.md` | Source guide exists; schema/migration and runtime verification outstanding |
| staff | `staff.md` | Partial source review; assignment, migration and test coverage require further inspection |
| students | `students.md` | Partial source review; lifecycle, repository, migration and test coverage require further inspection |
| subscriptions | `subscriptions.md` | Source guide exists; billing lifecycle, provider and DB tests outstanding |
| user | `users.md` | Partial source review; personal-user route integration tests outstanding |
| webhooks | `webhooks.md` | Source guide exists; lease/retry behavior documented; real HTTP signature and DB concurrency tests outstanding |

The documentation directory has 35 guide files, but this is not 35 complete module audits. `events.md` is missing; `graduation-lifecycle.md` documents behavior spread across Students, Enrolment and Sessions and should not be counted as a module.

## 4. Confirmed findings and high-priority verification

### BE-01 — Production API build omits generated Prisma clients

- **Priority:** P1 release blocker.
- **Status:** Source-confirmed; built server not executed.
- **Evidence:** `apps/api/package.json` runs `prebuild: prisma:generate` followed by `tsc`. `apps/api/tsconfig.json` sets `rootDir: src`, `outDir: dist`, includes `src/**/*`, and does not enable `allowJs`. The Prisma generators write JavaScript under `apps/api/src/generated`. There is no build copy step. CI runs API typecheck and tests but not `build`.
- **Impact:** the emitted server/worker may require generated clients that are absent from `dist/generated`.
- **Acceptance:** build API and worker from a clean checkout using the locked toolchain; verify all generated client runtime files exist at the paths imported by emitted code; start both built processes against disposable services. Add this build/start smoke check to CI.

### BE-02 — Existing-school migration runner exits successfully after failures

- **Priority:** P1.
- **Status:** Source-confirmed.
- **Evidence:** `apps/api/scripts/apply-migration-to-existing-schools.ts` catches per-school failures, logs them, continues, and ends with `process.exit(0)`. There is no global migration lock. `getAppliedMigrations` catches every query error, not only a missing tracking table.
- **Impact:** an operator or deployment pipeline can receive a successful exit despite one or more tenant schemas remaining behind.
- **Acceptance:** preserve a non-zero final exit when any school fails; distinguish missing tracking table from connectivity/permission errors; serialize competing runs; report per-school applied/pending/failed migration state; test partial failure and rerun behavior against disposable PostgreSQL.

### BE-03 — Advisory-lock return type and Prisma adapter compatibility

- **Priority:** P1 candidate for Events and Payroll.
- **Status (updated 2026-12-10):** **Events: reproduced and fixed** (PR #101, merged into the baseline through PR #100). **Payroll: still unverified.** At the audit baseline this was a source-confirmed lock call shape with a runtime failure reported by Dev 2 but not independently reproduced.
- **Evidence:** `apps/api/src/modules/events/repositories/event-type.repository.impl.ts` calls `$queryRaw` for `SELECT pg_advisory_xact_lock(...)`. `apps/api/src/modules/payroll/repositories/payroll.repositories.impl.ts` calls `$queryRawUnsafe` for the same PostgreSQL void-returning lock in `lockStaff` and `lockLiability`. The lock must execute inside the transaction that owns the protected writes.
- **Reported reproduction:** Dev 2's preliminary message reported Prisma 7.8 `@prisma/adapter-pg` failing to deserialize PostgreSQL `void` for Events and Payroll. No final report, exact command/output or PR was submitted, so this remains a reported reproduction rather than a verified result of this review.
- **Resolution for Events:** database-backed CI reproduced the failure (four Events database tests failed) and the cause matched the source finding: `pg_advisory_xact_lock` returns `void`, which the adapter cannot deserialize through `$queryRaw`. The fix uses `$executeRaw` with the same transaction-scoped lock key. A regression test (`tests/events/event-types.lock.db.test.ts`) uses two real connections and observes `pg_locks` to prove that a second transaction in the same school waits, a different school is not blocked, and the lock is released on commit and rollback.
- **Still open for Payroll:** the payroll tests use an in-memory world, so CI cannot show whether `lockStaff` and `lockLiability` fail. Add a real PostgreSQL + adapter test first; change the code only if the failure is reproduced.
- **Acceptance:** reproduce on the exact lockfile toolchain with a disposable tenant schema; assert the lock is acquired and held until transaction end; assert a competing transaction blocks; verify all Events/Payroll workflows that depend on the lock. Do not treat an in-memory lock fake or source-string assertion as DB proof.

### BE-04 — Report-card revisions are not preserved

- **Priority:** P1 data-integrity/product-record issue.
- **Status:** Source-confirmed.
- **Evidence:** `report-card.policy.ts` has only draft/generated → published → sent and published/sent → draft transitions. `unpublish-report-cards` clears `publishedAt` and `publishedById`; generation updates an editable card's snapshot. No immutable revision table/history is present in the current report-card model/adapter.
- **Impact:** the exact academic record and template presentation previously released to a family cannot be reliably reconstructed after an amendment.
- **Acceptance:** introduce revision-aware records only after detailed design; preserve the previously published snapshot, template version and approval history; every post-approval amendment creates a new revision and invalidates the relevant approval; family history remains read-only and available.

### BE-05 — Frontend/backend route drift

- **Priority:** P2, with release impact decided per workflow.
- **Status:** Static mismatch confirmed by PR #96 and reconciled by PR #95; runtime unverified.
- **Evidence:** 38 call sites / 37 distinct method-path pairs do not match a backend route. 31 call sites are imported by a page consumer; seven have no page consumer found. The two audits reconcile: one extra duplicate impersonation call site explains the call-site/pair difference. `GET feedback` is a false positive; the dynamic grades sheet action route is another extractor false positive.
- **Impact:** grade entry/publishing, family report cards, fee operations, student operations, notifications and platform admin actions may call removed or renamed endpoints. Some have newer replacement routes, but request/response semantics are not yet compared.
- **Acceptance:** map each mismatch to an approved replacement or explicitly remove the stale call; compare DTOs, query parameters, response envelopes, pagination and permission keys; add browser/API integration tests for every page-reachable workflow; run the route-drift tool in CI.

### BE-06 — Authentication review items

- **Priority:** P2 unless a route-level reproduction elevates one.
- **Status:** Source observations from PR #95; code-level end-to-end review remains open.
- **Items:** global IP request limiter may aggregate users behind school NATs; OTP operations share a limiter; invitation sending checks the staff record email but does not apply the same record-email binding to guardian/student records; invite acceptance spans multiple identity/membership writes and requires a failure-atomicity review; MFA is not implemented.
- **Google login:** not a current vulnerability. Current identity model has a required password hash and no provider-identity table/OIDC flow. Treat Google login as a planned architecture capability, not a claim that the existing login system is broken.
- **Acceptance:** test each invite persona and failure point; decide lockout/rate-limit policy for shared school IPs; preserve school membership as the only source of school access; implement provider identity keyed by issuer/subject with verified-email handling and explicit account linking.

### BE-07 — Documentation and remediation drift

- **Priority:** P2/P3.
- **Status:** Source-confirmed inconsistencies.
- **Evidence:** `docs/backend/needs-attention.md` still lists REM-002 (Enrolment BRANCH scope returns no records), but baseline `enrolment-scope.ts` now filters staff BRANCH scope by the enrolment's class `branchId`; `docs/backend/modules/enrolment.md` describes the implemented behavior. REM-032 is also marked resolved in baseline: the recurring-expense controller passes `honourTemplateAutoApprove` only when the caller has `expenses.approve`. Other fixes documented as pending in the November register are already present in baseline, including payroll profile/liability lock wiring, payroll reversal/reconciliation guards, bank-reconciliation lock wiring, billing captured-payment exceptions and webhook claim leases.
- **Impact:** developers can re-open fixed work, miss remaining work, or assume a fix is in the baseline when it only exists on a separate branch.
- **Acceptance:** reconcile every REM item against the baseline source and tests; classify as present, absent, partial, superseded or runtime-unverified; update `needs-attention.md` only after this reconciliation.

## 5. Test execution and count reconciliation

### Commands and evidence

| Area | Command / evidence | Result |
|---|---|---|
| API CI — **historical baseline `fadad1b`** | `npm test -w apps/api` (CI had no PostgreSQL service and no `TEST_DATABASE_URL`) | PR #95 reports baseline CI run: 1,918 API tests passed, 0 failed. Database suites are skipped by the helper when `TEST_DATABASE_URL` is absent. |
| API local disabled-DB run — **historical** | `npm test -w apps/api` with `TEST_DATABASE_URL` unset | `POST_STABILIZATION_BACKLOG.md` records totals varying between 1,918 / 1,905 / 1,883 across runs; per-file execution was stable at 1,886 tests in 153 files. This is a test-runner/output consistency issue, not a reliable single count. |
| API DB-enabled run — **historical (as submitted)** | Set `TEST_DATABASE_URL` in `.env.test` to a disposable PostgreSQL database whose database name contains `test`, then run `npm test -w apps/api` | No complete, reproducible DB-enabled total was supplied in the submitted audit PRs. The backlog records DB failures/cancellations listed below. Dev 2's preliminary 2,121 total and five failing suites are unsupported by a submitted report/artifact and are not accepted as final evidence. |
| API CI — **current, PR #100** | `npm test -w apps/api` in the `api` job: PostgreSQL 16 + Redis, dedicated `schoolos_test` database, public migrations applied, Prisma clients generated and checked for drift, API typecheck | PR run #454 (head `22a0059`) and push run #455 (`b302df9`) concluded success. 2,140 API tests passed, 0 failed, 0 skipped (count read from the CI log by the reviewer; job conclusions confirmed through the GitHub REST API). The earlier varying totals were caused by `--test-force-exit` truncating test reports; the flag was removed in PR #101. Not shown: the 11 `scripts/db/verify-*.sh` checks, migration replay on a populated schema, an API build or process start. |
| Web unit tests | `npm run test:web` | PR #96 reports 357 tests passing across 34 files. |
| Web typecheck | `npm run typecheck:web` | PR #96 reports exit code 0. |
| Web lint | `npm run lint:web` | 0 errors, 62 warnings. |
| API build / migration checks | `npm run build -w apps/api`; public/tenant migration replay | Not part of CI. PR #95 reports a scratch TypeScript emit and migration replay on fresh PostgreSQL 16; built server was not started. |

### Database-backed failures recorded in the repository backlog

`docs/POST_STABILIZATION_BACKLOG.md` records a local PostgreSQL 16.15 run. It says the baseline `refactor/modules` had the first three suites below; the other listed source-branch failures were observed on the unmodified source branch and must not be automatically attributed to the reconciled baseline.

| Suite | Recorded result | Notes |
|---|---:|---|
| `tests/events/event-types.db.test.ts` | 4 failures | Events DB suite |
| `tests/graduation/graduation.db.test.ts` | 18 cancelled | Graduation lifecycle DB suite |
| `tests/students/student-import.db.test.ts` | 7 cancelled | Student import DB suite |
| `tests/finance/invoice-payments.db.test.ts` | 5 cancelled | `FeeInvoice_total_adds_up` check constraint reported |
| `tests/staff/staff-branches.db.test.ts` | 1 failure | `No tenant context found` reported |
| `tests/subscriptions/school-invoice-history.db.test.ts` | 5 cancelled | Subscription history DB suite |
| `tests/user/list-platform-users.db.test.ts` | 6 cancelled | Prisma error reported |

The backlog explicitly says the first three were present on `refactor/modules`; the remaining four were not attributed to that baseline in the same statement. The exact database-enabled 2,121/5-failure claim from Dev 2 must be reconciled with this evidence before it is used.

### Finance workflow coverage — what tests actually exercise

The baseline has 36 files under `apps/api/tests/finance/`. This is meaningful business-logic coverage, but most tests use in-memory repositories, fakes or modeled transactions/locks. Three files are explicitly database-backed: `books-schema.db.test.ts`, `family-payments.db.test.ts` and `invoice-payments.db.test.ts`.

| Module/workflow | Existing workflow-level tests (source inspected) | Real DB evidence in this folder |
|---|---|---|
| Fees | Fee types/structures, discounts, invoice draft generation and issue, instalments, opening balances, late fees, fee ageing/defaulters/collections/statements, adjustments/waivers/credit notes | Invoice payment history only |
| Payments | Cash/manual payment allocation, partial and overpayment credit, online payment initiation/confirmation, idempotency, settlement and reversal, refunds/credit concurrency models, family receipt visibility | Family payment/receipt visibility and invoice-payment history |
| Ledger | Chart-of-accounts templates, balanced posting, idempotency, reversals, period close race model, integrity checks, budgets and journal controls | Journal schema/constraints and immutability |
| Expenses | Draft/submit/approve/reject, threshold rules, partial bill payment, reversal, recurring expense authorization, budget line replacement | No dedicated DB suite identified |
| Bank reconciliation | CSV parsing, matching, manual match, sign-off math, reopen, race models and lock-wiring assertions | No dedicated DB suite identified |
| Gateway settlements | Settlement file parsing, matching, ledger posting, duplicate protection and reversal | No dedicated DB suite identified |
| Payroll | Tax/net pay calculation, components, effective-dated profiles, monthly runs, approval, loans, remittances, payroll uniqueness and concurrency models | No dedicated payroll DB suite identified |
| Payroll transfers | Transfer state machine, approval/send separation, retry/unknown handling, webhook idempotency, reversal guards and reconciliation rules | No dedicated DB/provider suite identified |
| Finance settings/reports | Setting registry and policy consumers, report maths, date boundaries, VAT and approval thresholds | No dedicated DB suite identified |

**Interpretation:** the issue is not “finance has no tests.” Finance has extensive domain/use-case tests. The gap is that many critical workflows are not exercised against the actual Prisma adapter, PostgreSQL constraints, tenant transaction boundaries, HTTP middleware or provider sandbox. In particular, payroll profile/remittance locks, period-close locking, bank-reconciliation locking and credit/refund serialization need real two-connection tests, not only lock fakes or source-string assertions.

## 6. Existing remediation-register reconciliation

The November register is cumulative and its status text is stale in places. Do not copy all 117 items into new work. Examples checked against the baseline:

| Register item | Baseline assessment |
|---|---|
| REM-002 Enrolment BRANCH scope | **Present in source**: staff BRANCH scope filters through class.branchId. The `needs-attention.md` entry is stale; add a regression test check before closing the register item. |
| REM-003 Grades/Report Cards BRANCH scope | Implemented in baseline; branch filters and fail-closed behavior are present. |
| REM-012 incomplete report-card publication override | Implemented: `report_cards.publish_incomplete` is checked and the override is audited. |
| REM-032 recurring-expense run-now approval | Implemented: run-now only honours template auto-approval when caller has `expenses.approve`. |
| REM-037 payroll run uniqueness | Partial unique index and unique-error mapping are described in the baseline guide; verify populated migration and DB behavior before release. |
| REM-039 / REM-041 payroll profile and remittance locks | Lock wiring is present in baseline; Prisma adapter compatibility of the void-returning advisory-lock calls is still a candidate DB defect. |
| REM-044 / REM-045 payroll-transfer reversal/reconciliation guards | Guards and reconciliation-while-disabled behavior are present in baseline source. Provider/DB runtime checks remain. |
| REM-052 / REM-053 bank reconciliation balance and race controls | Lock/control code and modeled tests are present; actual PostgreSQL two-connection proof remains. |
| REM-066 / REM-070 billing checkout and captured-payment exceptions | Public schema contains checkout reuse fields and captured-payment exception records; migration and webhook runtime verification remains. |
| REM-102 / REM-103 webhook lease/retry | Processing state, claim token/expiry and retry flow are present in baseline source; raw HTTP signature and DB concurrency tests remain. |
| REM-117 OpenAPI | Still open: `docs/swagger.yaml` is not a usable current API contract; no complete current OpenAPI document is established. |

A register item is not “closed” solely because a fix branch or test file exists. Close only after confirming the fix is on `refactor/modules`, its migration is present, the correct tests pass against PostgreSQL, and the module guide/register is updated.

## 7. Backend work still required before calling the audit complete

1. Complete the nine-point assessment for every module: responsibility/boundaries; routes/DTOs; permissions/personas/scopes; tenant isolation; repositories/schema/migrations; business invariants/transactions; tests and actual workflow coverage; docs/contracts; runtime verification.
2. Add the missing Events guide and complete partial reviews for Branches, Classes, Guardians, Staff, Students, User, Roles, Sessions and School.
3. Reconcile every REM item against the exact baseline source and migrations; explicitly identify regressions and fixes that remain only on other branches.
4. ~~Reproduce the Events/Payroll advisory-lock failure and establish a database-enabled baseline test report.~~ **Partly done (2026-12-10):** the database-enabled run exists in CI (PR #100) and Events is fixed (PR #101). Still required: verify Payroll's advisory-lock calls against the real adapter; capture the per-suite output and exact commands for the final report.
5. Add real PostgreSQL/HTTP tests for the critical finance, report-card, auth, school-provisioning and webhook flows.
6. Do not fix application defects as part of this audit report. Fixes belong in separately scoped implementation PRs after roadmap approval.

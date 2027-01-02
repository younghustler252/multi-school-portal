# Backend Remediation Register

> **Purpose:** One developer handoff for actionable backend findings discovered during the module-by-module source audit. This register is cumulative: new findings are added as modules are reviewed. It is not a substitute for the module guides, and it does not imply that every item has been runtime-reproduced.
>
> **Audit branch:** `refactor/modules`  
> **Last updated:** 2027-01-02  
> **Status vocabulary:** `Confirmed behavior` means directly established from current source; `Potential risk` means the code path warrants validation but impact is not yet proven; `Verification` means the source/test state is known but runtime evidence is outstanding.

## Prioritization

- **P0 — Critical:** confirmed cross-tenant exposure, privilege escalation, data corruption or production outage.
- **P1 — High:** confirmed privacy/authorization defect, material integrity risk, or blocking migration defect.
- **P2 — Medium:** unsupported permission contract, inconsistent business behavior, or missing safeguards/tests with plausible impact.
- **P3 — Low:** maintainability, documentation or lower-impact consistency improvement.

No P0 finding has been established in the modules recorded here. Priority may change after reproduction and product decisions.

## Findings

### REM-001 — Attendance student-summary authorization may expose related metadata

- **Module:** Attendance
- **Priority:** P1 — investigate promptly
- **Status:** Potential risk; source path identified, exploit not confirmed
- **Evidence:** The student-summary use case applies the attendance visibility predicate to attendance aggregation, but separately retrieves student, enrolment/class and register-day information. The current test verifies zero attendance days for an unauthorized child but does not assert that all associated student/class metadata is suppressed.
- **Risk:** A guardian or student who is not authorized for the requested student may receive zero attendance marks while still receiving metadata or register-day counts about that student.
- **Recommended action:** Authorize the target student before any related lookup; apply the same authorization boundary to every query contributing to the response. Return a not-found/forbidden response or a fully empty response according to the API's established privacy policy. Add tests asserting no student identity, class, enrolment or register-day metadata leaks for an unrelated child.
- **Owner/workstream:** Attendance backend developer
- **Acceptance criteria:** Unauthorized target requests reveal no student-specific metadata or aggregates; authorized own/linked-child and staff-scope cases continue to pass.
- **Resolution (merged to `refactor/api`, commit f82e0b8; follow-up below):** Confirmed in source, then fixed. The summary now finds the student through a visibility filter (`studentViewWhere`) before looking up the class or register days, and an unreachable student is the same 404 as an unknown one. Covered by unit tests and DB-gated cases (own, linked child, class teacher, subject teacher, last-term teacher, no permission).
- **Follow-up (branch `fix/api/attendance-summary-scope`, November 2026):** re-verified against the merged code: the student-summary gate holds for student, guardian, class teacher, subject teacher, branch staff, ALL and no-permission callers, and all counts are row-scoped. Two residual leaks fixed: (1) the school dashboard's attendance counts were school-wide for any staff member with `attendance.view` (now row-scoped, with `scope` in the response); (2) the term was validated after the student lookup, so a bad `termId` revealed whether a student exists (term is now validated first). The stale "open privacy review item" text in `docs/backend/modules/attendance.md` was replaced by the current rules. Tests: `tests/attendance/summary-scope.test.ts` (mutation-checked). **Remaining:** the dashboard's `people`/`academics` blocks use `students.view`/`staff.view` without narrowing (recorded in `docs/backend/needs-attention.md`).

### REM-002 — Enrolment BRANCH scope is declared but currently returns no records

- **Module:** Enrolment
- **Priority:** P2 — contract and permission alignment
- **Status:** Confirmed behavior from source review
- **Evidence:** `enrolment.view` declares BRANCH scope, but the current implementation resolves that scope to no records.
- **Risk:** Users assigned a BRANCH grant may reasonably expect branch-specific enrolments but receive empty results. This can appear as missing data in the frontend and can conceal an incomplete RBAC implementation.
- **Recommended action:** Decide whether enrolment visibility should follow the student's current branch, the enrolment's class branch, or a historical branch-at-enrolment rule. Implement and test the selected rule, or remove BRANCH from the declared scope/grants until it is supported.
- **Owner/workstream:** Enrolment/RBAC developer
- **Acceptance criteria:** Permission metadata and effective query behavior agree; tests cover cross-branch and historical enrolment cases.

### REM-003 — Grades BRANCH scope is declared but explicitly resolves to no records

- **Module:** Grades
- **Priority:** P2 — contract and permission alignment
- **Status:** Confirmed behavior
- **Evidence:** `grades.view` declares ALL, BRANCH, ASSIGNED and OWN. `grades-scope.ts` explicitly returns an empty predicate for BRANCH because classes are not branch-linked in that scope implementation.
- **Risk:** A principal or staff member granted BRANCH visibility sees no grades/mark sheets despite the permission registry advertising the scope.
- **Recommended action:** Define branch visibility against the class's branch and implement it consistently for results, sheet lists and individual sheet reads; or remove the unsupported BRANCH scope from the permission declaration and role grants until class/branch authorization is available.
- **Owner/workstream:** Grades/RBAC developer
- **Acceptance criteria:** Branch-scoped access is tested across list, detail and result endpoints; no cross-branch data is visible.
- **Resolution (branch `fix/api/grades-reportcards-decisions`, 2026-11-20):** Grades BRANCH was already implemented by class branch (commit e76bb69; the register entry was stale) and is now covered by `tests/grades/grades-scope.test.ts`. Report cards had the same gap (BRANCH resolved to nobody): `report_cards.view` now offers BRANCH, filtering cards, class overview and class PDF by the class's branch, fail closed when the branch is unknown. Decision: branch visibility follows the class's assigned branch consistently.

### REM-004 — Grades approval requirement is hard-coded rather than school-configurable

- **Module:** Grades
- **Priority:** P2 — product/implementation decision
- **Status:** Confirmed behavior
- **Evidence:** `REQUIRE_APPROVAL` is a constant set to `true`. The pure transition policy accepts a `requireApproval` argument and has a no-approval branch, but the use case invokes it without a school-specific value.
- **Risk:** Schools cannot configure direct publication after submission even though the policy surface suggests that behavior may be configurable.
- **Recommended action:** Decide whether approval is mandatory for every school. If configurable, add a persisted school setting and pass it into transition validation, capability calculation and tests. If mandatory, simplify the policy and documentation to remove the unused optional path.
- **Owner/workstream:** Grades/product owner
- **Acceptance criteria:** One explicit product rule is implemented consistently in transition guards, response capability flags and tests.

### REM-005 — Grades setup read endpoints share a permission that includes family personas

- **Module:** Grades
- **Priority:** P3 — confirm intended information boundary
- **Status:** Confirmed route behavior; impact depends on intended product policy
- **Evidence:** `GET /grades/scales` and `GET /grades/schemes` require `grades.view`. That permission is declared for STAFF, STUDENT and GUARDIAN; OWN scope is valid for students/guardians. The setup read use cases return school grading scales/schemes and do not perform a separate staff-persona check.
- **Risk:** Students/guardians with OWN grades-view permission can read school-wide grading configuration even though the route comments describe setup management as an administrative concern. The data is not obviously secret, so this is not classified as a confirmed sensitive-data exposure.
- **Recommended action:** Decide whether family-facing clients need these configuration endpoints. If not, introduce a staff-only read permission or enforce the intended persona/permission. If yes, document the deliberate exposure and add an authorization test.
- **Owner/workstream:** Grades/RBAC developer
- **Acceptance criteria:** Explicit decision reflected in permission metadata, route behavior and tests.
- **Resolution (branch `fix/api/grades-reportcards-decisions`, 2026-11-20):** Decision (product owner): students and guardians keep read-only access to the school's grading scales/schemes and their own published grades; no editing or configuration. Behavior unchanged; now documented and asserted in tests.

### REM-006 — Grades domain writes and audit writes are not atomic

- **Module:** Grades
- **Priority:** P2 — audit reliability
- **Status:** Confirmed sequencing; failure impact needs runtime validation
- **Evidence:** Scale/scheme saves and deletes, score saves, and sheet transitions commit their database work before calling `auditService.log`. The audit write is not part of the same tenant transaction.
- **Risk:** If audit persistence fails after a domain write commits, the API may report an error even though the scale, scores or workflow state changed. Retrying may then produce confusing outcomes or an incomplete audit trail.
- **Recommended action:** Review the shared audit service's failure semantics and system-wide audit policy. Where the audit record is mandatory, persist it in the same transaction or use a durable outbox. Where audit is intentionally best-effort, return a successful domain result while alerting/recording audit delivery failure. Do not add ad hoc behavior only to grades if a shared pattern is intended.
- **Owner/workstream:** Platform/audit + grades developers
- **Acceptance criteria:** A defined failure policy is tested by forcing audit persistence failure after a write; API response and persisted audit/domain state match that policy.

### REM-007 — Grades lacks HTTP-level route tests in the inspected test suite

- **Module:** Grades
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding; no route tests found under `apps/api/tests/grades/`
- **Evidence:** The inspected tests cover domain policies, use cases/repositories and database migrations. No test in the grades test folder mounts the Express routers and verifies middleware, route parameters, DTO handling and response envelopes together.
- **Risk:** Unit and use-case tests do not prove that route mounting, middleware ordering, permission guards, validation middleware or controller response handling are wired correctly.
- **Recommended action:** Add HTTP integration tests for setup read/write/delete, sheet read/save/submit/approve/publish/lock/reopen, invalid UUIDs and DTO payloads, unauthenticated requests, missing tenant context, and each relevant scope.
- **Owner/workstream:** Grades backend developer
- **Acceptance criteria:** Routes are tested through the application/router boundary with test database isolation; expected status codes and response envelopes are asserted.

### REM-008 — Grades database and migration tests have not yet been executed in this audit

- **Module:** Grades
- **Priority:** P2 — release verification
- **Status:** Verification outstanding
- **Evidence:** Test source was inspected, but no tests, typecheck, build or migration command was run as part of this documentation review. Database tests require `TEST_DATABASE_URL` and a database name containing `test`.
- **Risk:** Source-level expectations may not match the current generated Prisma client, PostgreSQL constraints, migration ordering or real transaction behavior.
- **Recommended action:** Run policy tests, grades DB tests and both migration tests against a disposable test database; run API typecheck/build; retain the command output and resolve failures before production rollout.
- **Owner/workstream:** Backend QA/release owner
- **Acceptance criteria:** Test commands and environment are recorded; all relevant checks pass or remaining failures are linked to tracked work.

### REM-009 — Whole-class PDF queue job IDs are not tenant-namespaced

- **Module:** Report Cards / background jobs
- **Priority:** P2 — cross-tenant job collision / availability
- **Status:** Potential risk strongly supported by source composition; reproduce with two tenants
- **Evidence:** `ClassPdfUseCase` passes the content hash as the BullMQ job ID. The hash covers template/render data/branding timestamps but not `schoolId` or `tenantSchema`. The BullMQ queue is shared, while the PDF cache folder is school-specific. BullMQ deduplicates jobs with the same retained job ID.
- **Risk:** Two schools with identical report-card render payloads can compute the same job ID. The second school's request may attach to the first school's job and never populate its own school-specific cache while that job ID remains retained.
- **Recommended action:** Namespace the queue job ID with an unambiguous tenant identifier (and optionally class/term) while retaining the content hash as the cache key. Add a two-tenant test with identical render data that proves each tenant gets its own job/cache output.
- **Owner/workstream:** Report cards/background jobs developer
- **Acceptance criteria:** Identical content across two schools cannot deduplicate distinct tenant jobs; both school-specific caches are populated.

### REM-010 — Report-card publication can race with mark-sheet publication changes

- **Module:** Report Cards / Grades
- **Priority:** P2 — snapshot consistency
- **Status:** Potential concurrency risk; no reproduction performed
- **Evidence:** The publish use case reads the current fingerprint, checks staleness, then updates the card status. The fingerprint check and card update are not performed in one transaction that locks/rechecks the relevant mark sheets.
- **Risk:** A mark sheet could be reopened or republished after the fingerprint check but before the report card is published, allowing a card based on an outdated snapshot to become visible.
- **Recommended action:** Decide the required consistency guarantee. If strict freshness is required, lock or version-check the relevant published sheets and revalidate the fingerprint in the same transaction that publishes the card; otherwise explicitly accept the race window and document it.
- **Owner/workstream:** Report cards/grades developer
- **Acceptance criteria:** A concurrency test demonstrates either that stale publication is prevented or that the accepted behavior is explicitly specified.

### REM-011 — Class-PDF status polling is not bound to tenant/class ownership

- **Module:** Report Cards / background jobs
- **Priority:** P3 — authorization boundary review
- **Status:** Confirmed implementation shape; impact limited to status metadata
- **Evidence:** The status route requires authentication, tenant context and `report_cards.view`, but `ClassPdfStatusUseCase` receives only a 16-character job ID and queries the shared queue. It does not bind the job to the requesting school or class. The response reveals only queued/done/failed/unknown.
- **Risk:** A user with report-card view permission may be able to determine the state of another tenant's job if its hash is known. No PDF bytes or card content are returned by this endpoint.
- **Recommended action:** Include tenant identity in the job ID or persist a tenant-scoped job record and verify ownership on poll. Do not rely on the hash being difficult to guess as authorization.
- **Owner/workstream:** Report cards/background jobs developer
- **Acceptance criteria:** A user from school A cannot distinguish or poll a job belonging to school B.

### REM-012 — Report-card publish override is controlled by the request payload

- **Module:** Report Cards
- **Priority:** P2 — product/authorization decision
- **Status:** Confirmed behavior; intended policy needs confirmation
- **Evidence:** `PublishDto.allowMissing` is a caller-supplied boolean. When true, `publishBlockers` permits publication despite subjects that have not been published. The route only requires `report_cards.publish`, which is an ALL-scope sensitive permission; there is no separate school setting check in the publish use case.
- **Risk:** Any principal with the publish permission can bypass the missing-subject completeness check, whether or not the school intends that override to be available.
- **Recommended action:** Confirm whether this is a deliberate per-action override. If so, keep it explicit, audit it and test it. If it is a school policy, read a persisted setting instead of trusting the client. If it is exceptional, use a separate sensitive permission.
- **Owner/workstream:** Report cards/product owner
- **Acceptance criteria:** The selected policy is enforced server-side and represented in role/permission metadata and tests.
- **Resolution (branch `fix/api/grades-reportcards-decisions`, 2026-11-20):** Decision: separate sensitive permission `report_cards.publish_incomplete` (ALL, staff). `allowMissing=true` without it is refused; every override is audited with `incompleteOverride` and the missing subjects per card; the administrator role template holds the permission, so existing administrators keep the capability. Existing schools' custom roles need the permission granted explicitly.

### REM-013 — Report-card integration tests do not cover database migrations or HTTP routing

- **Module:** Report Cards
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The inspected report-card suite uses pure policy tests and in-memory fake repositories/queue/cache. No report-card DB migration test or HTTP router test was found in the test tree.
- **Risk:** These tests do not validate the report-card migration against populated tenant schemas, Prisma delegate behavior, middleware/route wiring, or real queue/storage integration.
- **Recommended action:** Add populated-schema migration coverage for legacy report cards and HTTP integration tests for visibility, class scope, template routes, publish/unpublish, PDF feature gates and status polling. Verify queue/worker behavior with disposable Redis/storage dependencies.
- **Owner/workstream:** Report cards backend/QA
- **Acceptance criteria:** Migration and HTTP tests run in CI with explicit disposable dependencies and assert tenant boundaries.

### REM-014 — ReportCard persistence adapter duplicates Prisma delegate types

- **Module:** Report Cards
- **Priority:** P3 — type-safety / schema drift
- **Status:** Confirmed implementation; maintainability risk
- **Evidence:** `card-table.ts` defines a handwritten `CardTable` interface and repository comments state that migrated columns are manually typed to compile against the generated Prisma client available at the time.
- **Risk:** Schema or generated-client changes can drift from the hand-maintained delegate interface without compiler detection.
- **Recommended action:** Regenerate the Prisma client and use generated Prisma delegate/input types where possible. Retain a small adapter only if it adds a real abstraction, and type its implementation against generated Prisma types.
- **Owner/workstream:** Report cards/backend developer
- **Acceptance criteria:** Typecheck validates adapter calls against the generated client; no manually duplicated field contract is required for migrated columns.

### REM-015 — Undo graduation plan-capacity check is outside the lifecycle transaction

- **Module:** Student graduation / plan entitlements
- **Priority:** P2 — quota integrity under concurrency
- **Status:** Potential race established by source ordering; not reproduced
- **Evidence:** `UndoGraduationUseCase` calls `assertWithinPlanLimit` before `StudentRepositoryImpl.undoGraduation` opens its database transaction. The transaction protects the one-student graduation clear, but it does not serialize the plan-count check with concurrent undo/create/reactivate operations.
- **Risk:** Two concurrent operations can both observe available capacity and then both restore active-student eligibility, potentially exceeding the configured student limit.
- **Recommended action:** Decide whether plan limits must be strictly concurrency-safe. If yes, introduce a shared quota reservation/lock/counter strategy covering student creation, reactivation and undo graduation—not a local lock used by only one endpoint. Add concurrent tests at the shared quota boundary.
- **Owner/workstream:** Entitlements/platform + students developer
- **Acceptance criteria:** Concurrent operations cannot exceed the plan limit, or the documented product policy explicitly accepts temporary overage and provides reconciliation.

### REM-016 — Promotion and undo-graduation audit writes occur after lifecycle commits

- **Module:** Student graduation / audit
- **Priority:** P2 — audit reliability
- **Status:** Confirmed sequencing; failure impact needs validation
- **Evidence:** Promotion commits enrolment/graduation updates before calling `auditService.log`; undo graduation commits the repository transaction before writing `student.graduation_undone`.
- **Risk:** Audit persistence failure can leave committed lifecycle changes without the corresponding audit record while the API returns an error.
- **Recommended action:** Align with the shared audit policy. If mandatory, use a transaction-aware audit write or durable outbox; if best-effort, return a successful domain outcome while surfacing audit delivery failure operationally.
- **Owner/workstream:** Platform/audit + enrolment/students developers
- **Acceptance criteria:** Forced audit failure has defined, tested API and persistence behavior.

### REM-017 — Graduation has no HTTP-level route tests in the inspected suite

- **Module:** Student graduation / Enrolment
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The inspected `apps/api/tests/graduation/` suite covers pure rules and real-Postgres use cases/migrations, but no router/application test mounts the student and enrolment routes.
- **Risk:** Middleware permission enforcement, tenant context, route ordering, request validation and HTTP response envelopes are not verified end-to-end for graduation.
- **Recommended action:** Add HTTP integration tests for promotion preview/run and undo graduation, including missing permission, wrong tenant context, invalid payload/reason, non-graduate, plan limit, reopen-current-term and class-capacity outcomes.
- **Owner/workstream:** Students/Enrolment backend + QA
- **Acceptance criteria:** The endpoints are exercised through the Express router with test tenant isolation and asserted status/error envelopes.

### REM-018 — Additional discounts are deducted twice in student statements

- **Module:** Fees / financial reporting
- **Priority:** P1 — financial statement accuracy
- **Status:** Confirmed by source calculation; regression case not yet executed
- **Evidence:** Approving an `ADDITIONAL_DISCOUNT` increases `FeeInvoice.discountKobo` and reduces `totalKobo`. `FeeReportRepositoryImpl.statementSource` also returns every approved adjustment, and `buildStatement` adds every adjustment as a separate negative statement entry. The invoice entry is already calculated as `subtotalKobo - discountKobo`, so the same additional discount is reflected in both the invoice charge and the adjustment entry.
- **Risk:** Student/family statement running balance is understated by the additional-discount amount, even though the invoice and ledger totals may be correct.
- **Recommended action:** Choose one representation for additional discounts in statements: either keep the discount in the invoice charge and omit it from adjustment entries, or represent invoice charge before the additional discount and show the discount as a separate adjustment. Keep the statement model consistent with invoice/ledger totals.
- **Owner/workstream:** Fees/reporting developer
- **Acceptance criteria:** Regression test for an issued invoice followed by an approved additional discount proves statement closing balance equals the authoritative invoice balance/ledger receivable; waiver, write-off and credit-note statement cases still pass.

- **Resolution (branch `fix/api/p1-remediation-batch1`, not yet merged):** Confirmed, then fixed. The invoice line now shows only the discount the invoice was issued with (`discountKobo` minus approved additional discounts); an extra discount appears once, as its own dated adjustment line, so the closing balance equals the invoice balance. Waiver, write-off, credit-note and refund cases are unchanged. The statement source now carries `invoiceId` on adjustments.

### REM-019 — Opening-balance response/audit converts whole-kobo BigInt through Number

- **Module:** Fees / opening balances
- **Priority:** P1 — financial precision
- **Status:** Confirmed unsafe conversion; large-value regression not present
- **Evidence:** The request schema accepts up to 18-digit kobo strings. `OpeningBalancesUseCase` stores `Number(e.amountKobo)` in its created result, then calculates audit `totalKobo` by converting that potentially rounded number back to BigInt. JavaScript Number cannot exactly represent every integer above `Number.MAX_SAFE_INTEGER`.
- **Risk:** Large opening balances can be posted accurately to the invoice/journal using BigInt but returned and audited with a different amount.
- **Recommended action:** Keep amounts as BigInt internally and serialize each result with the shared `koboOut` helper (number when safe, digit string otherwise). Compute the audit total directly from original BigInt values, never from serialized numbers.
- **Owner/workstream:** Fees developer
- **Acceptance criteria:** Test an amount above `Number.MAX_SAFE_INTEGER` kobo and assert exact response serialization, audit total and posted invoice amount.

- **Resolution (branch `fix/api/p1-remediation-batch1`, not yet merged):** Confirmed, then fixed. Amounts stay BigInt, are serialised with `koboOut` (number when safe, digit string above 2^53), and the audit total is summed from the original BigInts. Test uses two amounts above `Number.MAX_SAFE_INTEGER` and checks response, posted draft amount and audit total.

### REM-020 — Persisted finance grace-days setting is not used by late-fee execution

- **Module:** Fees / Finance Settings
- **Priority:** P2 — configuration contract mismatch
- **Status:** Confirmed behavior
- **Evidence:** `finance.grace_days` is defined in `FINANCE_SETTING_DEFS` and described as the school's late-fee grace period. `RunLateFeesUseCase` instead uses the request DTO's `graceDays`, whose default is zero; it does not read `FinanceSettingsReader`.
- **Risk:** Changing the school finance setting has no effect on late-fee runs unless the caller independently supplies the matching request value. A client that omits it can charge fees earlier than the configured policy.
- **Recommended action:** Decide whether the request is an intentional override. If the school setting is authoritative, inject the settings reader and use its grace-days value (or define a permissioned explicit override with clear precedence). Add tests for default, configured and override cases.
- **Owner/workstream:** Fees/finance-settings developer
- **Acceptance criteria:** Effective late-fee grace period matches the documented school policy and is covered by use-case tests.

### REM-021 — Family fee-summary overdue count uses server UTC date instead of finance timezone

- **Module:** Fees / family reporting
- **Priority:** P3 — date-boundary consistency
- **Status:** Confirmed implementation inconsistency; impact is time-window dependent
- **Evidence:** `FeeReportRepositoryImpl.familySummary` calculates `today` with `dayString(new Date())`, while fee reports and late-fee operations use `todayInFinanceZone`.
- **Risk:** Around midnight, a family may see an overdue-invoice count that differs from staff ageing/late-fee calculations because the server date and school finance date can differ.
- **Recommended action:** Inject/use the same finance-zone clock/date helper as the other fee reports. Add tests around the UTC/local date boundary.
- **Owner/workstream:** Fees/reporting developer
- **Acceptance criteria:** Family overdue counts, ageing reports and late-fee calculations use the same school-local business date.

### REM-022 — Credit allocation rows can be mutated from stale snapshots

- **Module:** Payments / credit application and refund payout
- **Priority:** P1 — financial integrity under concurrency
- **Status:** Potential race established by source/repository implementation; not reproduced against PostgreSQL
- **Evidence:** `CreditService.applyToInvoice` and `PayRefundUseCase` read a credit allocation row, calculate a remaining amount and call `PaymentRepositoryImpl.setAllocationAmount`. That repository method performs an unconditional absolute update/delete by allocation ID; it has no amount/version predicate or row lock. Payment `unallocatedKobo` is changed separately using an atomic increment/decrement.
- **Risk:** Two concurrent credit applications or refund payouts can read the same starting allocation and overwrite one another's remaining amount while independently decrementing the payment's unallocated amount. Allocation totals, visible credit and the ledger liability can diverge.
- **Recommended action:** Introduce a shared atomic credit-consumption operation. Lock the payment/credit allocation rows in a tenant transaction or use conditional decrement/update predicates that guarantee the amount is still available. Ensure credit application and refund payout share the same serialization boundary. Add concurrent PostgreSQL tests for two invoices consuming one credit row and two refunds paying from one row.
- **Owner/workstream:** Payments/ledger developer
- **Acceptance criteria:** Concurrent operations cannot consume more than the original credit; payment unallocated balance, credit allocations, invoice allocations and Advance Payments ledger balance remain equal.

- **Resolution (branch `fix/api/p1-remediation-batch3`, merged into `refactor/api` as PR #16):** Confirmed in source, then fixed. A per-student transaction lock (`lockStudentCredit`, `pg_advisory_xact_lock`) is taken before credit is read by credit application, refund payout and the credit-note move; `setAllocationAmount` gained a compare-and-set (`expectedKobo`) so a stale read can never overwrite, raising `CREDIT_CHANGED`. Tests: `tests/finance/credit-concurrency.test.ts` (concurrent applications share 10,000 as 8,000 + 2,000; a payout racing an application ends correctly; the CAS alone stops the loser when the lock is off). `scripts/db/verify-credit-lock.sh` proves the lock statement and the CAS predicate on real PostgreSQL with two sessions, and a control shows the lost update without the lock. **Not verified:** the Prisma `$executeRaw` call itself and a full DB-backed run (the `pg` driver is not installed in my sandbox); the lock is per student, not per payment.
- **Payment reversal (found in the batch 3 review, fixed in the same batch):** a reversal racing a credit application on the same payment was a real risk, because `adjustUnallocated` does not bump the payment `version` and the reversal's version check could not see it (advance over-debited; an invoice left showing paid money whose allocation was closed). `ReversePaymentUseCase` now locks every student on the payment in ascending id order, then re-reads allocations and the refund count under the locks (`tests/finance/credit-concurrency.test.ts`, with a no-lock control that breaks the books). A refund requested after the reversal's first refund check is now also caught.
- **Prisma verification limit:** the lock statement, its `text` binding and the compare-and-set are verified on real PostgreSQL via `scripts/db/verify-credit-lock.sh` (it reads the SQL from `PaymentRepositoryImpl`); the Prisma `$executeRaw` call through `withTenantTransaction` has not been run end to end (registry and `pg` driver unavailable in the review sandbox).

### REM-023 — Refund requests can over-reserve credit under concurrent requests

- **Module:** Payments / refunds
- **Priority:** P1 — financial integrity under concurrency
- **Status:** Potential race established by source ordering; not reproduced
- **Evidence:** `RequestRefundUseCase` calculates available credit after querying REQUESTED/APPROVED refunds, then creates a new refund in a separate operation. The read/check and insert are not enclosed in a transaction or serialized by a per-payment/student lock; the refund table has no aggregate constraint enforcing total open refunds <= credit.
- **Risk:** Two requests can both observe the same available credit and create reservations whose combined amount exceeds the credit. Later payouts may fail, and the approval queue can contain refunds that cannot all be paid.
- **Recommended action:** Make refund reservation atomic with credit availability. Serialize on the underlying payment/credit row or create a reservation counter with a database-enforced bound. Coordinate this with REM-022 so credit application and refund reservation/payout cannot race each other.
- **Owner/workstream:** Payments developer
- **Acceptance criteria:** Concurrent refund requests cannot reserve more than available credit; test with two requests whose combined amount exceeds the held credit.

- **Resolution (branch `fix/api/p1-remediation-batch3`, merged into `refactor/api` as PR #16):** Confirmed in source, then fixed. `RequestRefundUseCase` now checks available credit and creates the refund inside one transaction under the same student lock, so two requests can no longer both see the same available credit. Tests: two 6,000 requests against 10,000 credit give exactly one acceptance and one `INSUFFICIENT_CREDIT`; with the lock off both are accepted (control); a request racing a credit application cannot exceed the credit. **Remaining:** no database aggregate constraint bounds open refunds (the lock is the guard); refund approval does not re-check credit (payout does, under the lock).

### REM-024 — Gateway settlement response converts BigInt kobo amounts to Number

- **Module:** Payments / settlements
- **Priority:** P1 — financial precision
- **Status:** Confirmed unsafe conversion; large-value regression not present
- **Evidence:** `RecordSettlementUseCase` returns `receivedKobo`, `feeKobo` and `grossKobo` via `Number(...)`. The DTO accepts up to 18-digit kobo strings, beyond JavaScript's exact integer range.
- **Risk:** Large settlement values can be posted correctly by the BigInt ledger path but reported to the caller with rounded amounts.
- **Recommended action:** Use the shared `koboOut` serializer for all three response fields and preserve BigInt for calculations.
- **Owner/workstream:** Payments developer
- **Acceptance criteria:** A settlement with values above `Number.MAX_SAFE_INTEGER` kobo returns exact digit strings and matches the posted journal amounts.

- **Resolution (branch `fix/api/p1-remediation-batch2`, not yet merged):** Confirmed, then fixed. `RecordSettlementUseCase` returns `grossKobo`, `feeKobo` and `receivedKobo` through `koboOut` (number when safe, digit string above 2^53). Test posts a settlement above 2^53 and checks the response against the journal lines.

- **Note (batch 3):** the use case this fixed is no longer reachable over HTTP (REM-074); the fix stays in the retained class.

### REM-025 — Settlement idempotency is bypassed when reference is omitted

- **Module:** Payments / settlements
- **Priority:** P2 — duplicate posting risk
- **Status:** Confirmed behavior
- **Evidence:** `RecordSettlementDto.reference` is optional. The use case uses the reference as `sourceId` for the ledger posting idempotency key, but generates a fresh UUID when reference is absent.
- **Risk:** Retrying the same settlement request without a reference creates a new idempotency key and can post the same settlement more than once.
- **Recommended action:** Require a stable gateway settlement reference or a client-supplied idempotency key. If manual settlements may lack a gateway reference, still require a stable unique operation ID and persist it.
- **Owner/workstream:** Payments developer
- **Acceptance criteria:** Repeating the same settlement operation returns/recognizes the first posting even when no external bank reference exists.

### REM-026 — Payment routes and credit/refund concurrency lack HTTP/real-DB coverage

- **Module:** Payments
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The inspected payment tests use in-memory repositories and the posting test harness. No payment router integration test or dedicated populated-schema migration test was found in the inspected suite.
- **Risk:** The current suite does not prove middleware/tenant/permission behavior or real PostgreSQL isolation and concurrent credit/refund behavior.
- **Recommended action:** Add HTTP tests for guardian ownership, staff permissions, payment confirmation, webhook/online verification boundaries and settlement routes. Add PostgreSQL concurrency tests for REM-022/023 and populated migration tests for payment targets/refund approval columns.
- **Owner/workstream:** Payments backend/QA
- **Acceptance criteria:** HTTP and real-DB tests run in CI with disposable tenant schemas and assert financial invariants under concurrent operations.

### REM-027 — Fee-payment webhook event filtering and tenant metadata need end-to-end verification

- **Module:** Payments / Webhooks
- **Priority:** P2 — integration boundary verification
- **Status:** Verification task; no exploit established
- **Evidence:** `FeePaymentWebhookHandler.handles` accepts `charge.success` events with a reference when metadata type is not `subscription_invoice`. `handle` requires `metadata.schoolId`, resolves the tenant schema and confirms by reference; it does not use metadata `paymentId` or `invoiceId` as an additional consistency check.
- **Risk:** Unrelated successful charge events may be routed to this handler and fail for missing school metadata; metadata/reference mismatch behavior is not covered by the inspected tests.
- **Recommended action:** Verify handler ordering/filtering with all registered webhook handlers. Cross-check event metadata payment ID/invoice ID against the payment resolved by reference where those fields are required. Add tests for unrelated events, missing metadata, wrong school and mismatched payment IDs.
- **Owner/workstream:** Payments/Webhooks developer
- **Acceptance criteria:** Only intended school-fee events reach this handler, tenant resolution is verified, and metadata/reference mismatches are rejected without confirming the wrong payment.

### REM-028 — Period close can race with journal posting

- **Module:** Ledger / accounting periods
- **Priority:** P1 — accounting-period integrity
- **Status:** Potential race established by transaction boundaries; not reproduced against PostgreSQL
- **Evidence:** `PostingService.openPeriodFor` reads a period and checks `status === OPEN` without locking the period row. `ClosePeriodUseCase` computes the checklist, then `FinancePeriodRepositoryImpl.close` performs a separate conditional OPEN→CLOSED update. There is no shared lock/transaction covering the checklist, close transition and posting's period validation.
- **Risk:** A posting transaction may read OPEN, then a concurrent close may commit, after which the first transaction can still insert a journal referencing the now-closed period. That violates the rule that no journal may be posted into a closed period.
- **Recommended action:** Serialize both operations on the same FinancePeriod row. For example, acquire a row lock in the posting transaction before checking status and in close before final checklist/transition, with a consistent lock order. Ensure close re-runs the integrity/checklist under the chosen serialization boundary. Add a two-connection PostgreSQL race test.
- **Owner/workstream:** Ledger developer
- **Acceptance criteria:** A posting and close racing for the same period cannot produce a journal committed after closure; either the posting commits before close and is included in checks, or it is rejected as closed.
- **Resolution (branch `fix/api/p1-remediation-batch4`, not yet merged):** `PostingService.openPeriodFor` now takes the period row's shared lock (`FinancePeriodRepository.lockForPosting`, `SELECT … FOR SHARE`, returns the current status) and refuses unless it is OPEN; `ClosePeriodUseCase` runs in one transaction that first takes the exclusive lock (`lockForClose`, `FOR UPDATE`), then re-reads the period, runs the checklist/integrity check and closes. Postings in flight finish and are counted; later ones wait and are refused as `PERIOD_CLOSED`. Many postings still run in parallel (shared lock). Lock order is period row first, nothing else is locked by a close, so there is no cycle. Tests: `period-close-race.test.ts` (read-write-lock model, no-lock control, mutation-checked) and real-PostgreSQL `scripts/db/verify-period-close-lock.sh`. **Remaining:** the raw `$queryRaw … FOR SHARE/UPDATE` calls through `withTenantTransaction` were not run end to end here (same sandbox limit as REM-022); the close holds the lock while the whole-school integrity check runs, so postings pause for its duration; reopen is not serialised against postings (it only widens what may be posted).

### REM-029 — Period-close behavior has no dedicated test or HTTP integration suite

- **Module:** Ledger
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The inspected finance test tree contains posting, schema, books-usecase, accounts and integrity tests, but no period-close test file and no ledger HTTP router test.
- **Risk:** Blocker/warning calculation, acknowledgement, end-date checks, reconciliation setting, reopen behavior, middleware and period/posting concurrency are not covered by a focused automated suite.
- **Recommended action:** Add unit tests for checklist severity and period use cases, PostgreSQL concurrency tests for REM-028, and HTTP tests for close/reopen/checklist permissions, tenant context, validation and response envelopes.
- **Owner/workstream:** Ledger backend/QA
- **Acceptance criteria:** Period close and reopen are tested at policy, use-case, PostgreSQL and HTTP layers.

### REM-030 — Finance timezone is globally hard-coded to Africa/Lagos

- **Module:** Ledger / finance-wide date handling
- **Priority:** P2 — internationalization design decision
- **Status:** Confirmed implementation; product decision required
- **Evidence:** `FINANCE_TIMEZONE` is a module constant set to `Africa/Lagos`; posting, period close and finance date helpers use this global value. It is not loaded from school settings.
- **Risk:** A school operating outside Nigeria will have business dates, future-date validation, period closure and reports interpreted using Lagos time.
- **Recommended action:** Decide whether timezone is a per-school setting before onboarding other countries. If so, store/validate an IANA timezone during school setup and inject one shared finance clock into every finance module and worker. Do not let modules independently choose timezones.
- **Owner/workstream:** Platform architecture + finance modules
- **Acceptance criteria:** A non-Lagos tenant test proves posting, payment, late fee, period close and date reports all use the configured school timezone.

### REM-031 — Required system-account count comment says 17 while registry has 18

- **Module:** Ledger
- **Priority:** P3 — maintenance/documentation consistency
- **Status:** Confirmed inconsistency
- **Evidence:** `REQUIRED_SYSTEM_KEYS` contains 18 entries, while the comments in `ledger.constants.ts`, `ledger-integrity.ts` and `integrity.test.ts` describe 17 accounts.
- **Risk:** Future maintainers may misread the required account set or incorrectly remove/add a system key while trying to match the documented count.
- **Recommended action:** Update comments and test descriptions to refer to the actual array length or avoid hard-coded counts.
- **Owner/workstream:** Ledger developer
- **Acceptance criteria:** Comments and documentation no longer contradict the source list.

### REM-032 — Recurring-expense run-now can trigger auto-approval without approval permission

- **Module:** Expenses / recurring expenses
- **Priority:** P1 — approval authorization boundary
- **Status:** Confirmed route/controller permission mismatch
- **Evidence:** `POST /recurring-expenses/run` is guarded by `expenses.create`. The controller's `requireApprovalRightForAutoApprove` check is only called on create/update. `RunRecurringExpensesUseCase` can auto-approve due templates with `autoApprove=true` and posts the resulting expense through `ExpenseApprovalService`.
- **Risk:** A user with expense-create permission but without `expenses.approve` can manually trigger due recurring templates that create and post auto-approved expenses.
- **Recommended action:** Make the run-now permission match its effects. Either require `expenses.approve` for run-now when any due template can auto-approve, or split the action so users without approval rights can only run templates that will remain pending. Keep the scheduled system runner separate and explicitly system-authorized.
- **Owner/workstream:** Expenses/RBAC developer
- **Acceptance criteria:** A user with only `expenses.create` cannot trigger auto-approval; a user with approval permission and the scheduled system runner can execute the intended workflow.

- **Resolution (branch `fix/api/p1-remediation-batch1`, not yet merged):** Confirmed, then fixed. `run-now` only honours a template's `autoApprove` when the caller holds `expenses.approve`; otherwise due templates are created pending. The scheduled system runner keeps its existing behaviour. See `tests/finance/recurring-run-authorization.test.ts`.

### REM-033 — Budget block enforcement is vulnerable to concurrent approvals

- **Module:** Expenses / budgets
- **Priority:** P2 — budget policy integrity
- **Status:** Potential race established by read/check/post sequence; not reproduced
- **Evidence:** `BudgetCheckService.check` reads posted net debits and compares them with planned amount. The expense approval transaction does not lock or reserve the relevant budget line/account before posting.
- **Risk:** Two approvals can both read the same remaining budget, both pass `block` enforcement, then both post; combined spend can exceed the budget even though each check passed.
- **Recommended action:** If block mode must be strict, serialize approvals by budget/account/date window or maintain an atomic reserved/committed amount. Ensure direct, recurring and manual approval paths share the same enforcement mechanism. Add concurrent PostgreSQL approval tests.
- **Owner/workstream:** Expenses/budget developer
- **Acceptance criteria:** Concurrent approvals cannot exceed a strict budget limit, or product documentation explicitly states block mode is best-effort under concurrency.

### REM-034 — Budget line replacement deletes old lines before inserting new lines without a transaction

- **Module:** Expenses / budgets
- **Priority:** P2 — configuration data integrity
- **Status:** Confirmed repository operation sequence; failure not reproduced
- **Evidence:** `BudgetRepositoryImpl.replaceLines` calls `deleteMany` followed by `createMany` without opening or requiring a tenant transaction. `SetBudgetLinesUseCase` invokes this method directly.
- **Risk:** If replacement insertion fails after deletion (database error, FK race, connection failure), the budget loses its previous line set.
- **Recommended action:** Wrap delete and create in one tenant transaction or make the repository method explicitly transaction-bound. Add a failure-injection test proving the old lines survive if insertion fails.
- **Owner/workstream:** Expenses/budget developer
- **Acceptance criteria:** Budget line replacement is all-or-nothing.
- **Resolution (branch `fix/api/p1-remediation-batch10`, not yet merged):** `SetBudgetLinesUseCase` runs delete + insert (and the audit event) in one tenant transaction; a failed insert leaves the old lines. Test: `tests/finance/atomicity-and-amounts.test.ts` (control + mutation-checked).

### REM-035 — Recurring auto-approval is attributed to the template creator rather than the system actor

- **Module:** Expenses / recurring jobs / audit
- **Priority:** P2 — audit attribution
- **Status:** Confirmed implementation
- **Evidence:** `RunRecurringExpensesUseCase.makeOne` calls `ExpenseApprovalService.approve` with `actorUserId: r.createdById` and `auto: true`. The job is executed by a scheduler or run-now caller, but generated approval journals/audit are attributed to the original template creator.
- **Risk:** Audit history can imply that a human creator personally approved a recurring expense at the later execution time, obscuring that the action was automated.
- **Recommended action:** Use a stable system actor identity for auto-approval and retain the template creator separately as `requestedById`/template owner. Record the template ID and auto-approval policy in audit metadata.
- **Owner/workstream:** Expenses/audit developer
- **Acceptance criteria:** Generated expense and journal actor fields identify the system; audit records retain the template creator and recurring template reference.

### REM-036 — Recurring expense execution has no dedicated tests or route integration tests

- **Module:** Expenses / recurring expenses
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The inspected `apps/api/tests/finance/expenses.test.ts` covers expense lifecycle, payments, voiding, budget checks and recurrence date helper functions, but not recurring template persistence, daily runner, catch-up, failure recovery, multi-school execution or run-now route authorization.
- **Risk:** The highest-complexity asynchronous workflow in Expenses has no regression coverage for scheduling, tenant iteration, auto-approval or duplicate generation.
- **Recommended action:** Add tests for recurring template CRUD, due-date selection, month-end/termly/yearly recurrence, 12-run catch-up, per-template failure retry, unique generated expense behavior, auto-approval permissions, system actor and multi-school tenant isolation. Add HTTP tests for run-now.
- **Owner/workstream:** Expenses backend/QA
- **Acceptance criteria:** Recurring workflow is tested at policy, use-case, PostgreSQL and HTTP layers.

### REM-037 — Payroll run uniqueness is not enforced by the database

- **Module:** Payroll
- **Priority:** P1 — duplicate payroll/accrual risk
- **Status:** Confirmed schema/use-case mismatch; concurrency reproduction outstanding
- **Evidence:** `CreateRunUseCase` checks `existsForMonth(year, month)` before creating a run. The migration creates only a non-unique index on `PayrollRun(periodYear, periodMonth)`; there is no unique constraint preventing two non-cancelled runs for the same month.
- **Risk:** Concurrent run-creation requests can both pass the check and create two live runs for the same payroll month. Both can then be calculated, approved and accrued, potentially paying staff twice and applying loan repayments twice.
- **Recommended action:** Enforce one non-cancelled run per year/month at the database boundary (e.g. a partial unique index on year/month where status is not CANCELLED) and handle cancellation/replacement atomically. Add concurrent PostgreSQL creation tests.
- **Owner/workstream:** Payroll developer
- **Acceptance criteria:** Two concurrent create requests for the same month result in exactly one live run; a cancelled run can be replaced without deleting historical audit records.
- **Resolution (branch `fix/api/p1-remediation-batch4`, not yet merged):** migration `20261115090000_payroll_run_one_live_per_month` adds the partial unique index `PayrollRun_one_live_per_month` on `(periodYear, periodMonth) WHERE status <> 'CANCELLED'`. `CreateRunUseCase` keeps its `existsForMonth` check as a friendly early answer and turns the database's unique violation (`P2002`) into `409 PAYROLL_RUN_EXISTS`, so the losing request of a race gets the same answer. The migration does NOT auto-cancel existing duplicates (runs hold money): if any exist it stops with a message naming the months, and a person must cancel the extra run first. Verified on PostgreSQL 16 by `scripts/db/verify-payroll-run-unique.sh` (duplicate refused, cancelled run replaced with history kept, six concurrent inserts leave one, migration refuses existing duplicates) and by `tests/finance/payroll-run-uniqueness.test.ts` (mutation-checked). **Deploy note:** check production for duplicate live runs before migrating.
- **R3.2 Part 1 (Issue #120):** **Verified** on PostgreSQL + HTTP (index, 6-way race, replacement, migration refuses existing duplicates). Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-038 — Payroll second-approval threshold double-counts gross pay

- **Module:** Payroll / approvals
- **Priority:** P2 — approval policy correctness
- **Status:** Confirmed calculation mismatch
- **Evidence:** `CalculateRunUseCase` stores `employerCostKobo = gross + employerContribution`. `ApproveRunUseCase` calculates threshold amount as `grossKobo + employerCostKobo`, therefore compares 2×gross + employer contributions to the second-approval threshold.
- **Risk:** Runs can require two approvals at a lower actual payroll cost than the configured threshold intends.
- **Recommended action:** Use the intended single measure consistently—likely `employerCostKobo`—and name/document the threshold basis. Add boundary tests just below, at and above the threshold with employer contributions.
- **Owner/workstream:** Payroll/product owner
- **Acceptance criteria:** Approval count matches the agreed gross or total-employer-cost policy exactly.
- **Resolution (branch `fix/api/p1-remediation-batch10`, not yet merged):** the second-approval check now compares the run's `employerCostKobo` (gross + employer contributions, its total cost to the school) once instead of gross + employer cost, matching the setting's description ("a payroll run at or above this amount"). Tests: boundary rule and source check in `atomicity-and-amounts.test.ts`. **Remaining:** the use case itself is not run end to end (the payroll world needs the real zod); runs already pending approval are re-evaluated with the new rule when approved.
- **R3.2 Part 1 (Issue #120):** **Verified** (boundary and old double-count case through HTTP). Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-039 — Effective-dated pay profile replacement is not atomic

- **Module:** Payroll / staff pay profiles
- **Priority:** P2 — profile history integrity
- **Status:** Confirmed repository operation sequence
- **Evidence:** `PayProfileRepositoryImpl.createFrom` first updates the previous profile's `effectiveTo`, then creates the new profile, without opening a tenant transaction. The use case also reads the latest profile before calling this method.
- **Risk:** If creation fails after the update, the old profile remains closed with no replacement. Concurrent profile updates can both read the same latest profile and create overlapping effective-date records.
- **Recommended action:** Make profile close+create one tenant transaction. Serialize profile changes for a staff member (row/advisory lock or conditional version update) and enforce non-overlapping effective ranges where feasible.
- **Owner/workstream:** Payroll developer
- **Acceptance criteria:** Failure leaves the previous profile unchanged; concurrent profile changes cannot create overlapping active profiles.
- **Resolution (branch `fix/api/p1-remediation-batch10`, not yet merged):** setting a pay profile runs in one transaction: an advisory lock per staff member, a re-read of the latest profile, then close + create together. A failed insert leaves the previous profile open; two simultaneous changes can no longer leave two open or overlapping profiles. Tests in `atomicity-and-amounts.test.ts` (control + mutation-checked). **Remaining:** no database-level exclusion constraint on overlapping ranges; the advisory lock is not run against Postgres here.
- **R3.2 Part 1 (Issue #120):** **Verified** (part-way failure rolls back; concurrent changes leave one open profile). Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-040 — Payroll calculation inputs can change before approval without stale-run detection

- **Module:** Payroll
- **Priority:** P2 — payroll snapshot consistency
- **Status:** Potential risk; source path confirmed, scenario not reproduced
- **Evidence:** Calculation loads the profile effective on month-end and computes payslip lines. Approval later re-reads the profile effective on that date for bank details, but does not verify the pay-profile/component version used during calculation. The run/payslip snapshot does not identify the source profile version.
- **Risk:** A profile/component change between calculation and approval can leave calculated salary amounts based on one configuration while the payslip's bank details are taken from another.
- **Recommended action:** Persist the profile ID/version and relevant component snapshot at calculation; before approval, either verify the source inputs are unchanged or require recalculation. Use the same frozen profile snapshot for bank details.
- **Owner/workstream:** Payroll developer
- **Acceptance criteria:** Changes to pay profiles/components after calculation either block approval as stale or are deliberately excluded from the run; payslip amounts and bank details reference the same source profile.
- **R3.2 Part 1 (Issue #120):** **Fixed (product decision approved)**: approval recomputes the run and blocks stale inputs with `409 PAYROLL_STALE_INPUTS`; reject, recalculate, approve. Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-041 — Payroll remittance can overpay a liability under concurrency

- **Module:** Payroll / remittances
- **Priority:** P2 — liability control
- **Status:** Potential race established by read/check/post sequence
- **Evidence:** `CreateRemittanceUseCase` reads liability balance before opening its posting transaction, checks requested amount <= owed, then posts. It does not lock/reserve the liability balance or recheck within the transaction.
- **Risk:** Two concurrent remittances can both pass against the same liability balance and post a combined amount greater than the amount owed.
- **Recommended action:** Serialize remittance creation by liability account (and period if relevant) or recheck under a lock inside the posting transaction. Add a two-connection PostgreSQL test.
- **Owner/workstream:** Payroll/ledger developer
- **Acceptance criteria:** Concurrent remittances cannot exceed the available liability balance unless an explicit overpayment policy is introduced.
- **Resolution (branch `fix/api/p1-remediation-batch10`, not yet merged):** remittance creation takes an advisory lock per liability account and reads the owed balance AFTER it, inside the posting transaction, so two requests can no longer both pay the whole balance. Tests in `atomicity-and-amounts.test.ts` (control + mutation-checked). **Remaining:** manual journals that debit the liability outside this use case are not serialised by this lock; not run against Postgres here.
- **R3.2 Part 1 (Issue #120):** **Verified** through HTTP (concurrent remittances, owed ends at 0). Adapter-level proof is R3.1. Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-042 — Payroll remittance due list omits valid liability accounts accepted by components

- **Module:** Payroll / remittances
- **Priority:** P2 — reporting completeness
- **Status:** Confirmed validation/query mismatch
- **Evidence:** Pay component validation accepts any active LIABILITY account as a deduction/employer-contribution liability. `RemittancesDueUseCase` filters balances to accounts with subtype `PAYROLL_LIABILITY`.
- **Risk:** A valid payroll component configured against a general liability account can accrue deductions there, but the due endpoint will not list that balance for remittance.
- **Recommended action:** Either restrict payroll component liability accounts to the PAYROLL_LIABILITY subtype or derive the due-account set from configured payroll components and include all their liability accounts.
- **Owner/workstream:** Payroll developer
- **Acceptance criteria:** Every liability account used by payroll deductions/employer contributions appears in the due list, or cannot be selected in component setup.
- **R3.2 Part 1 (Issue #120):** **Fixed (Salaries payable exclusion accepted)**: due list now follows the accounts payroll accrues to; Salaries payable excluded. Tax payable and general liabilities were missing in the default chart. Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-043 — Payroll lacks HTTP and real-Postgres concurrency tests

- **Module:** Payroll
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The inspected payroll suite uses in-memory repositories and the PostingService test harness. No payroll route integration suite or populated-schema migration/concurrency tests were found.
- **Risk:** The tests do not prove route permission/persona wiring, database uniqueness, profile history atomicity or concurrent run/remittance behavior.
- **Recommended action:** Add HTTP tests for staff OWN payslip access, ALL access, profiles, run approval/payment, loans and remittances. Add PostgreSQL tests for REM-037, REM-039 and REM-041 and migration tests for the payroll schema.
- **Owner/workstream:** Payroll backend/QA
- **Acceptance criteria:** Payroll routes and database concurrency invariants are exercised in CI against disposable tenant schemas.
- **R3.2 Part 1 (Issue #120):** **Done**: PostgreSQL + real Express tests added. They also found a 500 on malformed JSON and raw race-loser errors, both fixed. Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-044 — Payroll reversal can proceed while salary transfers are live

- **Module:** Payroll / Salary Transfers
- **Priority:** P1 — payroll and bank-payment integrity
- **Status:** Confirmed missing guard across use cases
- **Evidence:** `PayRunUseCase` checks the optional `salaryTransferRepository.hasLiveTransfers(runId)` and blocks manual payment. `ReverseRunUseCase` does not perform the corresponding check; it reverses the accrual, restores loan repayments, voids payslips and cancels the run while a transfer may be PENDING/SENDING/PROCESSING/UNKNOWN/SUCCESS.
- **Risk:** A run can be cancelled and its accrual reversed while a transfer is still being sent or has already succeeded. A later success outcome can post a payment journal against a cancelled run whose accrual has been reversed.
- **Recommended action:** Inject the salary-transfer repository into the reverse use case and block reversal while any live transfer exists. Require pending transfers to be cancelled and unsettled transfers to be reconciled; define a separate recovery workflow for successful/returned transfers before allowing run reversal.
- **Owner/workstream:** Payroll + Salary Transfers developers
- **Acceptance criteria:** A run with any live transfer cannot be reversed; tests cover PENDING, PROCESSING, UNKNOWN and SUCCESS states and verify journal/payslip/run invariants.
- **Resolution (branch `fix/api/p1-remediation-batch6`, not yet merged) **: `ReverseRunUseCase` refuses (409 `RUN_HAS_TRANSFERS`) while any transfer of the run is PENDING, SENDING, PROCESSING, UNKNOWN or SUCCESS; early check plus a re-check inside the transaction after claiming the run (the version compare-and-set locks its row) and before the accrual is reversed. `PayRunUseCase` re-checks after claiming too. Starting and retrying transfers take the run row lock and re-read the run status in the insert transaction, so a reversal or manual payment that got there first wins. Tests: `tests/finance/payroll-transfer-guards.test.ts` (every live and non-live state, the appears-after-the-early-check race, mutation-checked). **Remaining:** a run with a SUCCESS transfer cannot be reversed at all (no recovery workflow for money that has left; define one separately); the start/retry race is covered by source checks plus the row lock, not a two-connection test (needs the real Prisma client); the lock is a raw `FOR UPDATE` not run end to end here.
- **R3.2 Part 1 (Issue #120):** **Verified** in every live state and in reverse/pay-vs-start races. Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-045 — Transfer reconciliation is disabled together with new transfer sending

- **Module:** Salary Transfers
- **Priority:** P1 — unsettled-payment recovery
- **Status:** Confirmed behavior
- **Evidence:** `ReconcileTransfersUseCase.execute` calls `assertEnabled`, which requires both the platform provider switch and school `payrollTransfersEnabled` setting. The same assertion is appropriate for starting/sending/retrying, but reconciliation is also blocked when either switch is off.
- **Risk:** If transfers are disabled while records are PROCESSING/UNKNOWN, operators cannot query provider state through the reconciliation endpoint. A missed webhook can leave a live transfer stuck and prevent manual payroll payment.
- **Recommended action:** Separate the switch for initiating new money movement from permission to reconcile existing transfers. Permit reconciliation of already-created unsettled rows while new starts/sends/retries are disabled, subject to authentication and reconcile permission.
- **Owner/workstream:** Salary Transfers developer
- **Acceptance criteria:** Turning off either send switch prevents new sends but does not prevent provider verification/reconciliation of existing unsettled transfers.
- **Resolution (branch `fix/api/p1-remediation-batch6`, not yet merged) **: `ReconcileTransfersUseCase` no longer calls `assertEnabled`, and `PaystackTransferProvider.verifyTransfer` is no longer behind the new-transfer guard (initiate and recipient creation still are). Start, send and retry keep both switches. Tests prove an existing UNKNOWN transfer is verified and settled with the platform switch off, the school switch off, and both off. **Remaining:** verification still needs the Paystack credentials to be configured; an automatic reconciliation job for transfers is a separate item.
- **R3.2 Part 1 (Issue #120):** **Verified** (reconcile works with both switches off). Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-046 — Transfer completion attributes run payment to the initiator, not the confirming actor

- **Module:** Salary Transfers / audit
- **Priority:** P2 — audit attribution
- **Status:** Confirmed implementation
- **Evidence:** `TransferOutcomeService.completeRunIfPaid` passes `t.initiatedById` as `paidById` when the final transfer succeeds, including when success is confirmed by a webhook. The payment journal also falls back to `initiatedById` when webhook actor is null.
- **Risk:** Payroll history can state that the sender paid/confirmed a run even though the bank provider/webhook confirmed the result asynchronously.
- **Recommended action:** Record a system/provider actor for webhook/reconcile-confirmed outcomes and preserve `initiatedById` as a separate transfer initiator field. Distinguish human send action from provider-confirmed settlement.
- **Owner/workstream:** Salary Transfers/audit developer
- **Acceptance criteria:** Journal actor, run paidBy and audit event accurately identify human initiation versus system/provider confirmation.
- **R3.2 Part 1 (Issue #120):** **Fixed (decision accepted)**: run `paidById` and the payment journal name whoever triggered the confirmation (null for a provider webhook); the audit trail records the confirmation source. Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-047 — Salary-transfer start response converts BigInt batch total to Number

- **Module:** Salary Transfers
- **Priority:** P2 — financial precision
- **Status:** Confirmed unsafe conversion
- **Evidence:** `StartTransfersUseCase` computes the batch total as BigInt but returns `totalKobo: Number(total)`. Transfer amounts are BigInt and configured limits can be zero (unlimited).
- **Risk:** Large payroll batches can exceed JavaScript's safe integer range and the returned total is rounded.
- **Recommended action:** Serialize with the shared `koboOut` helper or return a decimal string; keep BigInt for all calculations.
- **Owner/workstream:** Salary Transfers developer
- **Acceptance criteria:** A batch total above `Number.MAX_SAFE_INTEGER` kobo is returned exactly and matches the sum of transfer rows.
- **R3.2 Part 1 (Issue #120):** **Fixed**: `totalKobo` uses `koboOut` (exact). Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-048 — Provider-safe transfer amount is checked only during send, after rows are created

- **Module:** Salary Transfers
- **Priority:** P2 — preflight validation
- **Status:** Confirmed validation placement
- **Evidence:** `StartTransfersUseCase` checks configured limits but does not check `Number.MAX_SAFE_INTEGER`. `SendTransfersUseCase.sendOne` checks the limit only after claiming the transfer and creating/resolving the provider recipient.
- **Risk:** An amount that the provider interface cannot represent can be persisted as PENDING and may create a recipient before it is marked FAILED during send.
- **Recommended action:** Reject unsupported amount values in start preflight before inserting transfer rows or calling the provider. Also ensure configured single/batch limits never exceed provider-supported values.
- **Owner/workstream:** Salary Transfers developer
- **Acceptance criteria:** Unsupported amounts fail before transfer records/recipient setup; no impossible PENDING transfer is created.
- **R3.2 Part 1 (Issue #120):** **Fixed**: amounts above MAX_SAFE_INTEGER refused at start (`TRANSFER_AMOUNT_UNSUPPORTED`). Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-049 — Reversed salary transfer leaves payroll run and payslip marked PAID

- **Module:** Salary Transfers / Payroll
- **Priority:** P2 — payroll status accuracy
- **Status:** Confirmed state update omission; desired recovery state needs product decision
- **Evidence:** A successful transfer marks the run and payslips PAID. A later `transfer.reversed` outcome reverses the payment journal and marks the transfer REVERSED, but does not change the run status or payslip status from PAID.
- **Risk:** Payroll screens/reports can continue to show an employee as paid after the bank returned the salary. The retry flow permits a new attempt, but until it succeeds the run still appears fully paid.
- **Recommended action:** Define a returned/partially-paid run state or derive paid completion from current SUCCESS transfers. Recompute run/payslip payment status after a reversal and after retry success.
- **Owner/workstream:** Payroll/Salary Transfers product + backend
- **Acceptance criteria:** A returned transfer makes the run/payslip accurately reflect unpaid/returned state; a successful retry restores the correct paid state.
- **R3.2 Part 1 (Issue #120):** **Verified** (return, reopen, retry, paid again). Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-050 — Salary transfers lack real-Postgres and HTTP/provider integration coverage

- **Module:** Salary Transfers
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** `payroll-transfers.test.ts` uses an in-memory transfer repository and scripted provider. No salary-transfer HTTP router test, real partial-index concurrency test or real provider/webhook signature integration test was found.
- **Risk:** Tests do not prove the database one-live-transfer constraint, cross-module payroll reversal guard, tenant reference resolution, provider retry semantics or route permissions.
- **Recommended action:** Add PostgreSQL tests for concurrent start/retry and one-live-transfer uniqueness; HTTP tests for permissions/feature switches/reconcile; provider sandbox tests for timeout, duplicate reference, webhook and reversal.
- **Owner/workstream:** Salary Transfers backend/QA
- **Acceptance criteria:** Real database, HTTP and provider integration tests cover the money-movement lifecycle before platform/school switches are enabled.
- **R3.2 Part 1 (Issue #120):** **Fixed**: constraint existed; concurrent start/retry returned 500, now clean 409 with a re-check under the run lock. Details and evidence: `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`.

### REM-051 — Finance settings lacks HTTP and real-tenant isolation tests

- **Module:** Finance Settings
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** `finance-settings.test.ts` uses an in-memory repository and injected transaction function. No route integration test or real tenant DB isolation test was found in the inspected suite.
- **Risk:** Tests do not prove STAFF persona/permission middleware, tenant-scoped repository behavior, transaction wiring or isolation across two school schemas.
- **Recommended action:** Add HTTP tests for view/manage permissions, strict body validation, unknown/invalid keys, reset-to-default and audit behavior. Add two-tenant database tests that write different values for the same key and prove each scoped service reads only its own override.
- **Owner/workstream:** Finance Settings backend/QA
- **Acceptance criteria:** Finance settings HTTP and cross-tenant persistence tests run in CI against disposable tenant schemas.

### REM-052 — Reconciliation completion accepts a caller-supplied balance even when imported running balance exists

- **Module:** Bank Reconciliation
- **Priority:** P1 — month-end control bypass
- **Status:** Resolved in R3.2 Part 2 (Issue #151; PR #162 merged; post-merge CI #633 passed)
- **Evidence:** `position` chooses the caller's `typedBalance` whenever it is provided; it does not verify that imported statement lines lack running balances or that the value matches the stored `BankStatement.closingBalanceKobo`. `CompleteReconciliationUseCase` passes the request value directly into this calculation.
- **Risk:** A user with completion permission can override the bank's imported closing balance with a value that makes adjusted balances agree, then sign off a reconciliation that does not match the imported statement.
- **Recommended action:** Accept typed balance only when no usable running/closing balance exists for the selected statement period. If an imported statement header has a closing balance, use it as authoritative. Require a statement covering the period or an explicitly audited manual-statement workflow. Reject a caller value that conflicts with imported evidence.
- **Owner/workstream:** Bank Reconciliation/finance controls developer
- **Acceptance criteria:** A test with an imported balance and a conflicting typed value cannot complete; a typed value remains supported only for the documented no-balance statement case.
- **Historical pre-merge note (superseded):** An earlier remediation branch contained a partial correction but lacked the statement-header closing-balance behavior and PostgreSQL proof. The accepted R3.2 implementation is recorded below; do not use this historical branch note as current status.
- **Resolution (R3.2 Part 2, Issue #151):** already correct on the base; now proven over HTTP on PostgreSQL (conflicting typed value refused, source audited). See `docs/backend/modules/bank-reconciliation.md`.

### REM-053 — Reconciliation sign-off and locked-date mutations have TOCTOU races

- **Module:** Bank Reconciliation
- **Priority:** P1 — signed-off book integrity
- **Status:** Resolved in R3.2 Part 2 (Issue #151; PR #162 merged; post-merge CI #633 passed)
- **Evidence:** Completion calculates the statement/book position before opening the insert transaction. Import, match, unmatch, clear, delete and create-entry paths call `assertUnlocked` before their mutation transaction and do not recheck the lock inside it.
- **Risk:** A concurrent completion and mutation can race: sign-off may be based on stale unmatched lines, or a mutation can pass the old lock check and commit after the account/month has been signed off.
- **Recommended action:** Serialize by ledger account and period using a shared lock/row/advisory lock. Completion must re-read balances/matches under that lock before inserting sign-off; every mutating operation must acquire the same lock and recheck `lockedThrough` inside its transaction.
- **Owner/workstream:** Bank Reconciliation/Ledger developer
- **Acceptance criteria:** Two-connection tests prove a completed month cannot be changed and sign-off cannot commit against stale line/match state.
- **Historical pre-merge note (superseded):** The initial branch-level lock design had not yet been exercised end to end against PostgreSQL. R3.2 subsequently verified the lock design and race behavior with independent PostgreSQL connections, as recorded in the accepted resolution below.
- **Resolution (R3.2 Part 2, Issue #151):** lock design verified correct on PostgreSQL with independent connections (sign-off/reopen against every mutation, rechecks under the lock, claim uniqueness, rollback). Fixed three adjacent defects the tests found: delete statement now takes the exclusive lock (it could orphan a match), unique-violation detection for raw SQL (loser of two identical uploads answered 500), and a duplicate reopen no longer reports a second success.

### REM-054 — Imported statement closing balance is stored but ignored by summary fallback

- **Module:** Bank Reconciliation
- **Priority:** P2 — statement data flow
- **Status:** Resolved in R3.2 Part 2 (Issue #151; PR #162 merged; post-merge CI #633 passed)
- **Evidence:** Import stores `BankStatement.closingBalanceKobo`, including caller-supplied closing balance when imported lines have no running balances. `BankStatementRepositoryImpl.balancesUpTo` reads only `BankStatementLine.balanceKobo`; `position` derives fallback balance with `statementBalanceAt` from those lines and never reads the statement header closing balance.
- **Risk:** A closing balance supplied at import is not used automatically in summary/completion. Users must re-enter it, and can enter a different value.
- **Recommended action:** Resolve the closing balance from the latest applicable statement header when no line running balance exists, with deterministic overlap/statement-period rules. Avoid asking the caller to retype a value already stored.
- **Owner/workstream:** Bank Reconciliation developer
- **Acceptance criteria:** Importing lines without running balances plus a closingBalanceKobo makes summary/completion use that exact stored value.
- **Resolution (R3.2 Part 2, Issue #151):** the stored closing balance is now a deterministic source: the latest applicable statement is selected first (tie to the latest import) and its closing balance is used only if present, never an older statement's header; a statement's period ends where its uploaded file ends. Reported as `statement_closing` and audited.

### REM-055 — CSV parser can silently skip malformed transactions whose narration contains summary keywords

- **Module:** Bank Reconciliation / CSV import
- **Priority:** P2 — statement import data loss
- **Status:** Resolved in R3.2 Part 2 (Issue #151; PR #162 merged; post-merge CI #633 passed)
- **Evidence:** `parseBankCsv` skips any row with an unreadable date when any text in the entire row matches `total|brought forward|carried forward|opening|closing|summary|balance`. This check occurs before amount validation and does not require the row to match a known summary shape.
- **Risk:** A real transaction with an unsupported/malformed date and narration such as “balance transfer” can be silently discarded even when the user did not opt into skipping unreadable rows.
- **Recommended action:** Detect summary rows using stricter structure/column positions and known labels. If a row contains a plausible amount but has an unreadable date, report it as a problem instead of silently skipping it.
- **Owner/workstream:** Bank Reconciliation developer
- **Acceptance criteria:** A malformed transaction with “balance” in its description is returned as an unreadable row; genuine opening/closing/total rows remain safely ignored.
- **Resolution (R3.2 Part 2, Issue #151):** only whole-cell summary labels are skipped; any other unreadable-date row is reported and refuses the file unless confirmed.

### REM-056 — Occurrence-based dedupe can collapse a genuine duplicate in overlapping statements

- **Module:** Bank Reconciliation / statement import
- **Priority:** P2 — bank transaction data integrity
- **Status:** Resolved in R3.2 Part 2 (Issue #151; PR #162 merged; post-merge CI #633 passed)
- **Evidence:** `withDedupeKeys` appends an occurrence counter among rows with identical date/amount/reference/description. The counter is recalculated within each imported file. An overlapping statement containing only the second of two identical same-day transactions assigns it occurrence 1, which may collide with the first occurrence in an earlier import.
- **Risk:** A genuine transaction can be incorrectly skipped as an already-imported duplicate, understating bank activity.
- **Recommended action:** Prefer a stable bank transaction identifier/reference or bank-provided sequence. If identical rows have no stable identifier, detect overlap ambiguity and require manual confirmation rather than silently deduping by local occurrence order.
- **Owner/workstream:** Bank Reconciliation developer
- **Acceptance criteria:** Tests cover two identical transactions in one file and an overlapping later file containing only one of them; neither genuine transaction is lost.
- **Resolution (R3.2 Part 2, Issue #151):** identical rows are compared by count across files (read exactly from the stored rows, independent of which occurrence numbers remain after deletions); a disagreement is refused (`STATEMENT_DUPLICATES_AMBIGUOUS`) until explicitly confirmed, and a confirmed import adds exactly the surplus under free occurrence numbers. Single identical rows in two files remain treated as one transaction (documented limitation).

### REM-057 — Greedy auto-match can produce a suboptimal global assignment

- **Module:** Bank Reconciliation / matching
- **Priority:** P2 — automatic matching correctness
- **Status:** Resolved in R3.2 Part 2 (Issue #151; PR #162 merged; post-merge CI #633 passed)
- **Evidence:** `suggestMatches` sorts candidate pairs by local score and greedily claims the strongest unused bank/book pair. It marks local best-score ties ambiguous, but does not solve the global maximum-weight bipartite assignment problem or flag all competing candidate graphs.
- **Risk:** A locally strongest pair can consume the only book candidate for another bank line, leaving a second true pair unmatched even though an alternative assignment would match both. An incorrect non-ambiguous suggestion may be automatically applied.
- **Recommended action:** Add adversarial graph tests. Either use a maximum-weight matching algorithm for the candidate graph or mark connected conflict components with competing candidates as ambiguous and leave them for manual review.
- **Owner/workstream:** Bank Reconciliation developer
- **Acceptance criteria:** Auto-match never commits a locally greedy assignment that conflicts with a higher-cardinality/better global matching; unresolved conflicts are explicitly flagged.
- **Resolution (R3.2 Part 2, Issue #151):** exact global assignment per conflict component; conflicting pairs are flagged ambiguous and never auto-applied; large components are left for review.

### REM-058 — Bank reconciliation lacks HTTP and real-Postgres concurrency tests

- **Module:** Bank Reconciliation
- **Priority:** P2 — verification gap
- **Status:** Resolved in R3.2 Part 2 (Issue #151; PR #162 merged; post-merge CI #633 passed)
- **Evidence:** `bank-reconciliation.test.ts` uses an in-memory reconciliation world and PostingService. No HTTP route test or populated PostgreSQL migration/concurrency test was found in the inspected suite.
- **Risk:** Tests do not prove feature/permission middleware, database uniqueness/claim behavior, statement import/sign-off races or transaction rollback under concurrent line mutations.
- **Recommended action:** Add HTTP tests for import/match/post/complete/reopen permissions and feature gate. Add PostgreSQL tests for REM-052/053/056, duplicate statement import, simultaneous line claims, and delete-vs-match behavior.
- **Owner/workstream:** Bank Reconciliation backend/QA
- **Acceptance criteria:** Route and real-database concurrency tests run in CI against disposable tenant schemas.
- **Resolution (R3.2 Part 2, Issue #151):** real-PostgreSQL + Express tests added (routes, concurrency, migration) running in CI against disposable tenant schemas.

### REM-059 — Finance report row limit is enforced after full materialization

- **Module:** Finance Reports
- **Priority:** P2 — scalability/resource exhaustion
- **Status:** Resolved in R3.3 and Ledger follow-up Issue #227 (PRs #224 and #228 merged; integrated CI #746 passed)
- **Evidence:** `ReportEngine.run` calls the report builder, materializes the full `body.rows` array, and only then checks `MAX_REPORT_ROWS` (50,000). General ledger and other report builders fetch/construct all matching movements before this check.
- **Risk:** A large tenant can trigger expensive unbounded database reads and memory allocation before receiving REPORT_TOO_LARGE. The row limit protects response size but not query cost or process memory.
- **Recommended action:** Push limits/pagination into repositories for reports that can grow without bound; use streaming for CSV where appropriate; estimate/report count before materialization. Keep deterministic ordering and ensure summaries are computed consistently.
- **Owner/workstream:** Finance Reports developer
- **Acceptance criteria:** A dataset larger than the configured limit is rejected or streamed without loading all rows into application memory; performance tests cover large ledgers.
- **Accepted resolution (R3.3, Issue #187, PR #224; Ledger follow-up Issue #227, PR #228):** general ledger, cash-book export, creditors and debtors-ageing refuse from a count before loading rows (count and read share one `REPEATABLE READ` snapshot); `expense-report` and `collections` group and sum in SQL. PostgreSQL 16 CI measurement with 120,000 journal lines: general ledger changed from loading 120,000 rows before refusal (about 39 s on the measured baseline) to loading 0 rows before refusal (about 0.35 s); cash-book export changed from loading 60,000 rows to 0. Debtors-ageing reads invoices in pages of 1,000 inside the snapshot; creditors reads only the counted bills. Issue #227 subsequently applied the 50,000-line row policy to Ledger-served JSON cash-book and petty-cash routes; account-balances remains one SQL-aggregated row per account. Integrated CI #746 passed API, Web and Audit on the PR #228 integration commit.
- **Follow-up (Issue #227, PR #228 merged):** the Ledger-served JSON `cash-book` (and petty cash) now applies the 50,000-line limit with count and read in one snapshot; `account-balances` is one row per account and unchanged.

### REM-060 — Finance Reports has no dedicated report-engine, statement-builder or HTTP tests

- **Module:** Finance Reports
- **Priority:** P2 — verification gap
- **Status:** Resolved in R3.3 (Issue #187, PR #224 merged; independent review completed; exact-head CI #740 passed API, Web and Audit)
- **Evidence:** No report-engine test suite was found. The fee-reports test file exercises Fees report use cases, not the central catalogue, statement builders, CSV export or dashboard. No report HTTP integration tests were found.
- **Risk:** Report permission/feature checks, accounting statement arithmetic, BigInt serialization, CSV formula defusing and route wiring can regress without detection.
- **Recommended action:** Add pure tests for all statement builders and catalogue definitions; test CSV injection/formatting and row limits; add HTTP tests for list/run/export/dashboard, permission and feature denial, unknown keys and tenant isolation.
- **Owner/workstream:** Finance Reports backend/QA
- **Acceptance criteria:** Every report definition has parameter/permission/feature and arithmetic tests; CSV and HTTP export paths are covered in CI.
- **Accepted resolution (R3.3, Issue #187, PR #224):** pure report/catalogue/statement/CSV tests, Express + PostgreSQL route tests, and entitlement allow/deny/override tests were added and run in CI. Verification also found that `GET /finance/reports/:key` and `/export` never loaded the caller's access and answered 401 `TOKEN_MISSING` to every caller (reproduced on baseline `c319313`); both routes now use `loadAccess`. Exact-head CI #740 passed API, Web and Audit; the later integrated CI #746 also passed API, Web and Audit.

### REM-061 — Accountant report entitlement definition/grants need production verification

- **Module:** Finance Reports / Entitlements
- **Priority:** P2 — feature availability verification
- **Status:** Code/seed and disposable-PostgreSQL entitlement paths verified in R3.3; live production plan grants remain an operational pre-launch check and are not verified.
- **Evidence:** Trial balance, general ledger, income statement, balance sheet and cash flow use `finance.reports.accountant` as both RBAC permission and plan feature. The catalogue checks `caller.hasFeature`; an undefined or inactive FeatureDefinition denies the report even when the role permission is granted.
- **Risk:** If the feature key is missing/inactive or not granted to intended plans, accountant reports are unavailable to every school on those plans.
- **Recommended action:** Verify the key exists and is active in production FeatureDefinition data and is granted to intended plans. If the feature is meant to be a permission-only gate, set report feature to null; otherwise add a migration/seed and plan grants.
- **Owner/workstream:** Platform entitlements + Finance Reports
- **Acceptance criteria:** Integration test with real plan entitlements proves an intended plan can run accountant reports and a plan without the feature is denied.
- **Accepted implementation resolution (R3.3, Issue #187, PR #224):** The feature is defined, seeded to Standard and Premium, and allow/deny/override paths pass. **Operational verification remains outstanding:** live plan grants were not read because there is no production environment/data verification in this review. Before enabling Finance Reports in a deployed environment, run the read-only query in `docs/backend/modules/finance-reports.md` and record the result. This is not represented as production verification.

### REM-062 — Zero-limit plan grants are displayed as granted

- **Module:** Plans / Entitlements
- **Priority:** P2 — plan catalogue accuracy
- **Status:** Confirmed source mismatch
- **Evidence:** `PlanEntitlementService.describe` sets `granted=!!row` for LIMIT/QUOTA grants, even when `limitValue=0`. `EntitlementsService` treats a zero limit as not granted (`limit > 0` is required).
- **Risk:** Public pricing/upgrade UI can advertise a feature as included when the school receives zero capacity and API enforcement denies it.
- **Recommended action:** For LIMIT/QUOTA, define granted as `limitValue === null || limitValue > 0`; keep the numeric value visible if zero is useful to explain no capacity. Share one canonical interpretation between plan presentation and enforcement.
- **Owner/workstream:** Plans/Entitlements developer
- **Acceptance criteria:** Public plan output and entitlement checks agree for missing, zero, positive and unlimited grants.
- **Resolution (branch `fix/api/p1-remediation-batch11`, not yet merged):** for LIMIT/QUOTA features a plan grant is `granted` only when the limit is unlimited (null) or above 0; the numeric 0 stays visible. Presentation now matches enforcement. Tests: `tests/audit/audit-date-range.test.ts`.

### REM-063 — Plan creation/clone and entitlement grants are not one atomic operation

- **Module:** Plans
- **Priority:** P2 — platform catalogue integrity
- **Status:** Confirmed operation sequencing; failure not reproduced
- **Evidence:** CreatePlanUseCase creates the plan then applies its initial entitlements in a separate transaction. ClonePlanUseCase creates the clone then copies entitlements in a separate operation.
- **Risk:** If entitlement normalization/application/copy fails after the plan row is committed, a partially configured plan remains visible in platform administration and may be published without intended feature grants.
- **Recommended action:** Validate all grants before plan creation and persist plan plus grants in one transaction. If cross-repository transaction support is unavailable, implement compensating deletion/repair and keep the incomplete plan inactive/private.
- **Owner/workstream:** Plans developer
- **Acceptance criteria:** Injected entitlement failure leaves no incomplete active/public plan; clone preserves all grants atomically.

### REM-064 — Plan deactivation does not account for open upgrade invoices

- **Module:** Plans / Subscriptions
- **Priority:** P2 — subscription state consistency
- **Status:** Confirmed cross-module gap
- **Evidence:** DeactivatePlanUseCase checks current trialing/active/past_due subscribers and then deactivates the plan. It does not check open plan-change invoices targeting that plan. BillingEngine.applyInvoice uses the invoice's stored plan ID to update the subscription and does not revalidate target plan active status at payment application.
- **Risk:** A plan can be deactivated after an upgrade invoice is issued but before payment; a later successful payment can move the school onto an inactive plan.
- **Recommended action:** Either reserve the plan while open invoices target it, or revalidate plan status during invoice application and define a safe outcome (reject payment application, convert/refund, or honor the already-issued offer). Make the policy explicit.
- **Owner/workstream:** Plans/Subscriptions developer
- **Acceptance criteria:** A plan cannot be deactivated into an inconsistent state with outstanding invoices; test both the reservation and late-payment behavior.

### REM-065 — Plan price DTO accepts values larger than public Prisma Int columns

- **Module:** Plans / Subscriptions
- **Priority:** P2 — API/schema contract mismatch
- **Status:** Confirmed mismatch
- **Evidence:** Plan DTO accepts kobo amounts up to 10,000,000,000. Public Prisma fields monthlyPriceKobo, yearlyPriceKobo and setupFeeKobo are Int (maximum 2,147,483,647); SubscriptionInvoice and PaymentAttempt kobo fields are also Int.
- **Risk:** A platform administrator can submit a value that passes Zod validation but fails during Prisma persistence, returning a database error instead of a validation error. The same cap affects invoice/payment amounts.
- **Recommended action:** Either reduce DTO/domain max to the signed 32-bit limit with a clear error, or migrate all connected plan/invoice/payment amount fields to BigInt and update provider/serialization contracts consistently.
- **Owner/workstream:** Plans/Subscriptions developer
- **Acceptance criteria:** Maximum accepted amount is representable in every persistence column and round-trips without database errors.
- **Resolution (branch `fix/api/p1-remediation-batch11`, not yet merged):** the plan price DTO maximum is the signed 32-bit limit (`MAX_PLAN_KOBO` = 2,147,483,647 kobo, about N21.4 million) with a clear message, matching the Int columns. **Remaining:** moving plan/invoice/payment amounts to BigInt (if larger prices are ever needed) is a separate change. Tests: `tests/audit/audit-date-range.test.ts`.

### REM-066 — One invoice can have multiple live checkout attempts

- **Module:** Subscriptions / Billing Engine
- **Priority:** P1 — duplicate gateway charge risk
- **Status:** Confirmed startCheckout behavior; concurrent provider charge reproduction outstanding
- **Evidence:** `BillingEngine.startCheckout` checks invoice status, counts existing attempts and creates a new unique reference. It does not claim the invoice, reuse an existing pending attempt or prevent another pending checkout for the same invoice. Concurrent/repeated calls can create C1, C2, etc.
- **Risk:** A school can receive multiple checkout URLs for the same invoice. If more than one is paid, the first applies the invoice and later captures are only marked duplicate; the platform has already received multiple charges.
- **Recommended action:** Enforce one active pending checkout attempt per invoice. Reuse a still-valid pending attempt or atomically expire/abandon the previous attempt before creating another. Add a database-backed claim/partial unique index and concurrent HTTP tests.
- **Owner/workstream:** Subscriptions/Billing developer
- **Acceptance criteria:** Repeated/concurrent pay requests return one live checkout reference; only one provider charge can be captured for the invoice.
- **Resolution (branch `fix/api/p1-remediation-batch5`, not yet merged) **: `startCheckout` decides under the invoice row lock and returns the one live checkout again (new `PaymentAttempt.authorizationUrl`); a simultaneous request waits for the page; a page older than 30 minutes is checked with the provider first (paid -> invoice applied, abandoned -> a new page); an attempt that never got a page for 2 minutes is closed. Backstop: partial unique index `PaymentAttempt_one_pending_checkout` on the new `checkoutKey` (only while pending, only on attempts created by the new code, so existing rows can neither conflict nor be rewritten). **Remaining:** a page for an old attempt from before this change cannot be reused (it resolves through reconciliation as before); two schools' invoices are never affected (per invoice).

### REM-067 — Billing lifecycle can overwrite a payment-confirmed subscription state

- **Module:** Subscriptions / Billing Lifecycle
- **Priority:** P1 — subscription entitlement integrity
- **Status:** Potential race established by stale query/update sequence
- **Evidence:** The past-due step selects open renewal invoices, then updates subscriptions by ID/status without rechecking the invoice remains open. The lapse/period-end moveToFree path reads the subscription and updates it plus open invoices without locking/rechecking the invoice/subscription state in the same transaction as payment application.
- **Risk:** A payment can be confirmed after the lifecycle query but before the state update; a stale past-due/lapse/cancel action can then mark a paid subscription past_due or move it to Free.
- **Recommended action:** Serialize payment application and lifecycle transitions on the subscription/invoice rows. Recheck invoice status and subscription period/status inside the transition transaction before changing entitlements or voiding/uncollectible invoices.
- **Owner/workstream:** Subscriptions/Billing Lifecycle developer
- **Acceptance criteria:** Concurrent payment confirmation and past-due/lapse/cancel processing always produce a state consistent with the committed invoice status.
- **Resolution (branch `fix/api/p1-remediation-batch5`, not yet merged) **: one lock order everywhere: Subscription row, then invoice row. The payment path takes both (`lockForInvoice`); past-due re-reads the invoice under the subscription lock and does nothing if it is no longer open and overdue; `moveToFree` (lapse, period-end cancel, scheduled downgrade) re-checks under the lock that an unpaid renewal beyond the grace period still exists / the cancellation is still due, otherwise it drops the transition (an explicit cancel by a person is unaffected). Randomised race tests with no-lock controls (`tests/subscriptions/billing-concurrency.test.ts`) and a real-PostgreSQL check (`scripts/db/verify-billing-locks.sh`). **Remaining:** steps that only touch a subscription row without an invoice (free-roll, reminders) were not changed; the Prisma raw `FOR UPDATE` calls through the real client were not run end to end here.

### REM-068 — Payments for different invoices of one subscription are not serialized on the subscription row

- **Module:** Subscriptions / Billing Engine
- **Priority:** P1 — plan/period consistency
- **Status:** Potential concurrency risk established by source
- **Evidence:** `applyPaid` locks the specific SubscriptionInvoice row. `applyInvoice` then reads the related Subscription and updates plan, billing cycle and period without locking the Subscription row or checking a version. Renewal and upgrade invoices for the same subscription are distinct invoice rows.
- **Risk:** Two successful payments for different invoices can concurrently update the same subscription period/plan, void competing invoices and race with one another. The final subscription state may depend on transaction timing while both charges have succeeded.
- **Recommended action:** Lock the Subscription row in the same transaction before applying any invoice, then re-evaluate whether the invoice is still applicable against current subscription state. Define precedence for renewal vs upgrade and make superseded captures recoverable.
- **Owner/workstream:** Subscriptions/Billing developer
- **Acceptance criteria:** Concurrent successful payments for different invoices cannot produce conflicting subscription state or silently strand a captured payment.
- **Resolution (branch `fix/api/p1-remediation-batch5`, not yet merged) **: payments for different invoices of one subscription now queue on the subscription row, and a payment is checked against newer paid invoices: an older invoice whose period a later payment already covers (for example an upgrade invoice paid after the renewal) is voided and its money recorded as a `superseded` exception, so the subscription never moves backwards and the capture is never stranded. A renewal paid after an upgrade replaced it is the existing paid-on-void path, now also recorded. Precedence rule: the invoice covering the later period wins; an upgrade that keeps the same period is applied normally.

### REM-069 — Coupon maxUses conditional increment result is ignored

- **Module:** Subscriptions / Coupons
- **Priority:** P2 — discount entitlement integrity
- **Status:** Confirmed implementation gap
- **Evidence:** CouponService validates usedCount < maxUses when preparing a quote. During invoice application, BillingEngine increments usedCount with a conditional SQL UPDATE, but ignores the affected-row count and still marks the invoice paid/applies the discounted plan.
- **Risk:** Two invoices can both be quoted with the last coupon use; the second conditional increment can affect zero rows while its discount is still honored.
- **Recommended action:** Reserve coupon usage atomically when issuing the invoice or check the update row count during application and define a safe outcome if the coupon limit was consumed. Do not silently apply a discount beyond maxUses.
- **Owner/workstream:** Subscriptions/Coupons developer
- **Acceptance criteria:** Concurrent purchases cannot exceed maxUses; a coupon limit race cannot leave a discounted paid invoice without a counted use or explicit compensation.
- **Resolution (branch `fix/api/p1-remediation-batch9`, not yet merged):** the coupon use is reserved by one conditional UPDATE (`reserveCoupon`) whose row count decides the outcome, inside the invoice-locked transaction and before anything is applied. If the limit was already reached: a captured card payment is kept as an open `CapturedPaymentException` of the new kind `coupon_exhausted` (the invoice is voided with the note "Coupon limit reached", the subscription is not changed, audit `billing.coupon_exhausted`) for a platform person to refund or honour; manual confirmation and zero-value application refuse with 400 `COUPON_INVALID` and change nothing. maxUses can no longer be exceeded. Tests: `tests/subscriptions/coupon-max-uses.test.ts` (old-behaviour control, mutation-checked), `scripts/db/verify-coupon-max-uses.sh` (real PostgreSQL). Migration `20261116100000_coupon_exhausted_exception` adds the enum value. **Remaining:** the quote still shows a discount that may not be honoured if the last use is taken before payment (no reservation at issue time, so abandoned invoices never burn uses); the platform exceptions list and the frontend must display the new kind.

### REM-070 — Captured payments that cannot be applied have no recovery workflow

- **Module:** Subscriptions / Billing Engine
- **Priority:** P1 — captured-money reconciliation
- **Status:** Confirmed behavior; operational impact needs provider reconciliation
- **Evidence:** On a verified success for a void invoice, BillingEngine marks the attempt successful and returns paid_on_void after audit. On amount/currency mismatch it marks the attempt failed and returns mismatch. On a second capture for an already-paid invoice it records duplicate. None of these paths creates a refund, suspense record or actionable support queue item.
- **Risk:** Money can be captured by the provider without being applied to an invoice or subscription, and the invoice may remain open/void while the provider has received funds.
- **Recommended action:** Persist a first-class exception state for captured-but-unapplied funds, alert platform billing support, expose it in platform billing reports, and provide a refund/manual reconciliation action. Never treat a provider success with mismatched amount as an ordinary failed payment.
- **Owner/workstream:** Subscriptions/Platform Billing developer
- **Acceptance criteria:** paid_on_void, duplicate capture and amount mismatch create an actionable reconciliation record and cannot be silently lost.
- **Resolution (branch `fix/api/p1-remediation-batch5`, not yet merged) **: new table `CapturedPaymentException` (kinds `paid_on_void`, `duplicate_payment`, `amount_mismatch`, `superseded`; status `open` until resolved), written in the SAME transaction as the attempt, one row per attempt (a replayed webhook adds nothing). Amount mismatch is now an exception rather than an ordinary failed payment. Platform endpoints list open items with the open count and amount and resolve them (`refunded`, `applied_manually`, `dismissed`, with a mandatory note, audited). **Remaining:** no automatic provider refund (a person refunds at the provider and records it); no alert/notification to billing support beyond the existing audit entry and the open count on the list (a follow-up if wanted); the web console for this queue is frontend work and not part of this PR.

### REM-071 — Platform invoice overdue query parses the string false as true

- **Module:** Subscriptions / Platform Billing API
- **Priority:** P2 — query contract correctness
- **Status:** Confirmed DTO behavior
- **Evidence:** `ListPlatformInvoicesQuery.overdue` uses `z.coerce.boolean()`. JavaScript Boolean("false") is true, so query string `?overdue=false` is parsed as true.
- **Risk:** Platform invoice listing unexpectedly filters to overdue invoices when the client explicitly asks for overdue=false.
- **Recommended action:** Use explicit string parsing for true/false (or a shared boolean query schema) and reject invalid values.
- **Owner/workstream:** Subscriptions API developer
- **Acceptance criteria:** HTTP tests prove overdue=true filters overdue, overdue=false disables the filter, and invalid strings are rejected.
- **Resolution (branch `fix/api/p1-remediation-batch11`, not yet merged):** `overdue` is parsed from the text `true`/`false` (anything else is a validation error); `?overdue=false` no longer means true. Tests: `tests/audit/audit-date-range.test.ts`.

### REM-072 — Subscription/billing lifecycle has no dedicated automated test suite

- **Module:** Subscriptions
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** No dedicated subscription/billing test files were found in the inspected apps/api/tests tree. No route, provider, lifecycle or PostgreSQL concurrency coverage was available for this module.
- **Risk:** Checkout, coupon usage, dunning, paid-on-void, plan changes, lifecycle races, manual platform payment and webhook behavior can regress without automated verification.
- **Recommended action:** Add unit/use-case tests for billing calendar/proration/coupons; HTTP tests for school/platform routes; provider/webhook tests; and PostgreSQL concurrency tests for REM-066 through REM-069.
- **Owner/workstream:** Subscriptions backend/QA
- **Acceptance criteria:** Billing engine and lifecycle behavior are covered at policy, use-case, HTTP, provider and real-DB layers in CI.

### REM-073 — One-live-subscription-per-school is not enforced at the database boundary

- **Module:** Subscriptions / Provisioning
- **Priority:** P2 — tenant billing identity
- **Status:** Schema/repository invariant gap; creation-path reproduction outstanding
- **Evidence:** Public Subscription has an index on schoolId/status but no unique schoolId constraint or partial unique index for LIVE_STATUSES. `findActiveBySchoolId` returns the newest live row with findFirst rather than detecting multiple live subscriptions.
- **Risk:** A provisioning retry or concurrent subscription creation can leave multiple live subscriptions for one school; billing summary/entitlements then silently choose the newest while other lifecycle jobs may process all live rows.
- **Recommended action:** Verify every subscription creation/bootstrap path is idempotent and add a partial unique index allowing at most one live subscription per school (while retaining cancelled/expired history). Add duplicate-detection migration preflight.
- **Owner/workstream:** Platform Provisioning/Subscriptions developer
- **Acceptance criteria:** A school cannot have more than one trialing/active/past_due subscription; repository reads fail loudly if legacy duplicates exist.

### REM-074 — Legacy Payments settlement route conflicts with Gateway Settlements

- **Module:** Payments / Gateway Settlements / Ledger
- **Priority:** P1 — settlement double-posting and clearing-control integrity
- **Status:** Confirmed duplicate live workflows
- **Evidence:** Both `POST /api/v1/payments/online/settlements` and `POST /api/v1/finance/settlements` are mounted. The legacy Payments `RecordSettlementUseCase` accepts aggregate gross/fee/reference and posts `sourceType=TRANSFER`, `sourceId=reference`, `purpose=SETTLE`, but does not create `GatewaySettlement` or `GatewaySettlementItem` rows. The newer module uses the same ledger idempotency key and is the only path that marks individual payments settled.
- **Risk:** A legacy settlement reduces ONLINE_CLEARING while the corresponding payments remain in the newer module's unsettled list. A later newer settlement with another reference can credit ONLINE_CLEARING again for the same payments. With the same reference, the ledger idempotency collision blocks the newer workflow but still leaves no settlement record/items for reconciliation.
- **Recommended action:** Remove/deprecate the legacy aggregate endpoint or make it delegate to Gateway Settlements using explicit payment IDs and the same persisted settlement/item records. Do not allow a gross/fee-only journal without marking the underlying payment rows as settled.
- **Owner/workstream:** Payments/Gateway Settlements/Ledger developer
- **Acceptance criteria:** Only one settlement write path exists; every settlement journal has a GatewaySettlement record and itemized payment links; clearing balance equals unsettled confirmed online payments after every operation.

- **Resolution (branch `fix/api/p1-remediation-batch3`, merged into `refactor/api` as PR #16):** Confirmed in source (both routes mounted; the web app does not call the legacy one), then fixed by retiring the legacy route: `POST /api/v1/payments/online/settlements` still checks `payments.settle` and then returns `410 SETTLEMENT_ENDPOINT_MOVED` pointing to `/api/v1/finance/settlements`; the controller method and container registration are removed, so there is one settlement write path. A gross/fee-only journal cannot be mapped to named payments, so delegating was not possible. **Consumers:** none found in this repository (not `apps/web`, not its git history, not `packages/contracts`, no OpenAPI); only docs mention the route. External consumers cannot be ruled out from the repo, so the retired route logs a warning with the caller's user id: check the logs for `[REM-074]` before relying on the retirement. **Remaining:** `RecordSettlementUseCase` and the tests that construct it are unreachable and should be deleted; existing clearing balances created by past legacy settlements are not reconciled automatically (use Gateway Settlements' unsettled report).

### REM-075 — Gateway Settlements has no dedicated parser/matcher/database/HTTP tests

- **Module:** Gateway Settlements
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** No gateway-settlements test file was found in the inspected apps/api/tests tree.
- **Risk:** CSV parsing, matching, per-payment uniqueness, settlement journal, reversal and clearing-control calculations have no module-specific automated verification.
- **Recommended action:** Add pure parser/matcher tests, PostgreSQL unique/concurrency tests, HTTP permission/feature tests and integration tests for record/reverse/re-settle.
- **Owner/workstream:** Gateway Settlements backend/QA
- **Acceptance criteria:** All report parsing, matching, settlement/reversal and tenant boundary behaviors are covered in CI.

### REM-076 — Gateway settlement preview does not validate effective settlement date

- **Module:** Gateway Settlements
- **Priority:** P3 — preview/commit contract mismatch
- **Status:** Confirmed behavior
- **Evidence:** Preview computes `canRecord` from clean group, not already recorded and presence of a date. It does not call `parseDay` or reject future dates; recordOne does both during commit.
- **Risk:** Preview can tell the user a group is recordable, then the record endpoint rejects the same group for invalid/future date.
- **Recommended action:** Share one date eligibility helper between preview and record and return a date-specific problem in preview.
- **Owner/workstream:** Gateway Settlements developer
- **Acceptance criteria:** Preview and record return the same date eligibility for valid, invalid and future settlement dates.

### REM-077 — Audit writes are not atomic with tenant business transactions

- **Module:** Audit / all tenant modules
- **Priority:** P1 — audit integrity and compliance
- **Status:** Confirmed client/transaction boundary
- **Evidence:** `AuditRepositoryImpl.create` writes through the global public Prisma client. Business use cases often call `AuditService.log` while operating inside a tenant Prisma transaction. AuditService catches and swallows write failures.
- **Risk:** The public audit row can commit even if the tenant transaction later rolls back, recording a change that never happened. Conversely, a tenant transaction can commit while the audit write fails and is only reported to Sentry, leaving no durable audit row.
- **Recommended action:** Use a transactional outbox/audit event in the same tenant transaction for business mutations, then reliably relay it to the public audit store. For public/platform mutations, use an outbox in the same public transaction. Preserve best-effort request behavior while making critical audit delivery durable and idempotent.
- **Owner/workstream:** Platform architecture/Audit
- **Acceptance criteria:** A rolled-back business transaction produces no committed audit event; a committed mutation always has a durable outbox event that is eventually delivered to public AuditLog.
- **Resolution (branch `fix/api/p1-remediation-batch8`, not yet merged):** audit events logged inside a school transaction are saved in a per-school `AuditOutbox` table in that same transaction (tenant migration `20261116090000_audit_outbox`), so a rolled-back change leaves no audit event and a committed one always has a durable event; an outbox failure fails the transaction. A minute-interval `audit-outbox` job relays events to the public `AuditLog` with the event's own id and `skipDuplicates` (idempotent), with row claims/leases, per-event back-off and Sentry reporting. Tests: `tests/audit/audit-outbox.test.ts` (mutation-checked), `scripts/db/verify-audit-outbox.sh` (real PostgreSQL: rollback, concurrent claims, lease). **Remaining:** platform/public-schema mutations have no outbox (no public transaction context); audit calls made after a commit stay direct best-effort writes; up to about a minute of delivery delay; the apply step of the migration to every existing school schema is a deploy action.

### REM-078 — Audit endDate filter excludes the requested calendar day after midnight

- **Module:** Audit API
- **Priority:** P2 — query correctness
- **Status:** Confirmed date-boundary behavior
- **Evidence:** Audit DTO accepts a date string using Date.parse. `buildWhere` maps endDate to `createdAt.lte = new Date(endDate)`. For YYYY-MM-DD, JavaScript creates midnight at the start of that date.
- **Risk:** A query for a date range ending on 2026-11-06 excludes almost every audit event created later on 2026-11-06.
- **Recommended action:** Use an exclusive next-day bound (`createdAt < startOfNextDay`) in a defined timezone, or normalize endDate to end-of-day. Validate startDate <= endDate.
- **Owner/workstream:** Audit API developer
- **Acceptance criteria:** Tests prove start/end date filters include all events on both requested calendar days and exclude the following day.
- **Resolution (branch `fix/api/p1-remediation-batch11`, not yet merged):** a date-only `endDate` is inclusive of its calendar day (exclusive bound at the next Lagos midnight), `startDate` starts at Lagos midnight, values with a time are used exactly, and a start after the end is rejected. Tests: `tests/audit/audit-date-range.test.ts`.

### REM-079 — Audit persistence has no centralized redaction for sensitive before/after values

- **Module:** Audit / all callers
- **Priority:** P1 — sensitive data exposure risk
- **Status:** Confirmed absence of service-level redaction; caller impact requires inventory
- **Evidence:** `AuditService.log` persists caller-supplied oldValue, newValue and metadata as-is. It does not apply a schema/field allowlist or redact secret-like keys before writing. Read APIs return these JSON values to sensitive audit viewers.
- **Risk:** Any caller that passes a full entity/DTO can persist password hashes, OTPs, access tokens, encrypted/full bank details or unnecessary personal/student data into a broadly searchable audit store.
- **Recommended action:** Define a central audit-safe serializer with per-entity allowlists and recursive redaction for credentials, tokens, secrets, bank account numbers and sensitive personal fields. Review every caller and migrate old unsafe records where feasible.
- **Owner/workstream:** Security/Audit + module owners
- **Acceptance criteria:** Automated tests prove secret fields are removed before persistence for auth, users, students, guardians, finance, payroll and platform billing events.

- **Resolution (branch `fix/api/p1-remediation-batch2`, not yet merged):** Confirmed, then fixed (safety net). `AuditService.log` passes `oldValue`, `newValue` and `metadata` through `redactAuditValue` (`audit-redaction.ts`): credential-named keys (password/hash, OTP/PIN, token, secret, API/private key, authorization, cookie, signature, CVV) are replaced with `[REDACTED]` at any depth, bank/card/identity numbers keep only the last four characters, and bigint/Date become JSON-safe. Keys are matched as whole words, so `shipping`, `mapping`, `hasPassword`, `tokenType` are untouched. **Remaining:** per-entity allowlists and the caller inventory stay with each module owner, and already-stored unsafe records are not migrated.

### REM-080 — Audit read/query behavior lacks school/platform isolation and enrichment tests

- **Module:** Audit
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The only inspected audit test file covers failure reporting and swallowed writes. No tests were found for schoolId scoping, platform filters, request context, impersonation, SYSTEM actor behavior, date boundaries or pagination.
- **Risk:** Sensitive audit access and actor attribution can regress without automated detection.
- **Recommended action:** Add unit and HTTP tests for tenant-forced school filtering, platform cross-school access, impersonation, SYSTEM actor non-inheritance, actor-name enrichment, date boundaries and pagination.
- **Owner/workstream:** Audit backend/QA
- **Acceptance criteria:** School users can only see their own school logs; platform access requires platform permission; all actor and date filters behave as documented.

### REM-081 — Platform public URL settings accept non-web protocols

- **Module:** Platform Settings
- **Priority:** P2 — public-link security
- **Status:** Confirmed DTO validation gap
- **Evidence:** `logoUrl`, `termsUrl` and `privacyPolicyUrl` use `z.string().url()` without protocol restrictions. School Settings explicitly restricts its website/letterhead fields to HTTP/HTTPS.
- **Risk:** A platform administrator can save javascript:, data: or other non-web URLs that are returned to public clients and may be rendered as links or resources.
- **Recommended action:** Apply a shared safeWebUrl schema that permits only HTTPS (or HTTP where explicitly required) and rejects credentials/unsafe protocols. Prefer HTTPS for public legal and asset links.
- **Owner/workstream:** Platform Settings/security
- **Acceptance criteria:** DTO tests reject javascript:, data:, ftp: and other non-web protocols while accepting valid HTTPS URLs.
- **Resolution (branch `fix/api/p1-remediation-batch11`, not yet merged):** verified already fixed in the current code: terms/privacy links use the shared https-only `nullableHttpsUrl` (no credentials, length-capped) and the logo can only be set through the upload endpoint (`logoUrl: z.never`). Source-level test added. Tests: `tests/audit/audit-date-range.test.ts`.

### REM-082 — Platform settings changes are not audited

- **Module:** Platform Settings / Audit
- **Priority:** P2 — platform configuration accountability
- **Status:** Confirmed dependency/use-case omission
- **Evidence:** `UpdatePlatformSettingsUseCase` calls repository.update and returns the mapped row. It does not inject or call AuditService.
- **Risk:** Sensitive global changes—maintenance mode, new-registration switch, subscription grace period, trial days and public legal/branding links—have no shared before/after audit record.
- **Recommended action:** Inject AuditService and record changed fields only, with before/after values and platform actor. Apply the durable audit/outbox policy in REM-077.
- **Owner/workstream:** Platform Settings/Audit developer
- **Acceptance criteria:** Every actual platform setting change produces an attributable audit event; no-op updates do not.

### REM-083 — PlatformSettings singleton can create duplicate rows on concurrent first reads

- **Module:** Platform Settings
- **Priority:** P2 — global configuration integrity
- **Status:** Confirmed schema/repository invariant gap
- **Evidence:** PlatformSettings has only an ID primary key and no singleton key/unique constraint. Repository `find()` calls findFirst and creates a row when none exists. The public GET endpoint calls this method and is unauthenticated.
- **Risk:** Concurrent first-page/public requests can all observe an empty table and create multiple settings rows. Later findFirst/update can read or update an arbitrary row.
- **Recommended action:** Enforce one singleton row with a fixed unique key or database constraint and use atomic upsert/seed initialization. Avoid creating state as a side effect of public GET where possible.
- **Owner/workstream:** Platform Settings developer
- **Acceptance criteria:** Concurrent first reads leave exactly one row and every subsequent read/update targets that row.
- **Resolution (branch `fix/api/p1-remediation-batch11`, not yet merged):** migration `20261116110000_platform_settings_singleton` keeps the most recently updated row and adds a one-row unique index; `find()` recovers from a lost create race (P2002). Real-PostgreSQL proof: `scripts/db/verify-settings-singleton.sh`. **Remaining:** the public GET can still create the first row (now safe). Tests: `tests/audit/audit-date-range.test.ts`.

### REM-084 — SchoolSettings singleton can create duplicate rows on concurrent first updates

- **Module:** School Settings
- **Priority:** P2 — tenant configuration integrity
- **Status:** Confirmed schema/repository invariant gap
- **Evidence:** Tenant SchoolSettings has only an ID primary key. `SchoolSettingsRepositoryImpl.upsert` performs findFirst then update-or-create with no transaction or singleton unique key.
- **Risk:** Concurrent first updates in one school schema can create multiple settings rows; subsequent findFirst may return a different row from the one another request updated.
- **Recommended action:** Add a fixed singleton key/unique constraint in the tenant schema and use an atomic upsert. Include duplicate-row cleanup in migration preflight.
- **Owner/workstream:** School Settings developer
- **Acceptance criteria:** Concurrent first updates in a tenant produce one canonical settings row and all later reads return it.
- **Resolution (branch `fix/api/p1-remediation-batch11`, not yet merged):** tenant migration `20261116110000_school_settings_singleton` does the same for SchoolSettings; `upsert` updates the winner's row when it loses the create race. Same script. **Deploy:** run the tenant migration on every school schema (it deletes extra rows, keeping the latest). Tests: `tests/audit/audit-date-range.test.ts`.

### REM-085 — Replacing school stamp/signature leaves old public storage objects orphaned

- **Module:** School Settings / Storage
- **Priority:** P2 — storage lifecycle/privacy hygiene
- **Status:** Confirmed upload path behavior
- **Evidence:** `UploadStampUseCase` uploads a new random object path and saves its URL. The prior stored URL/path is not captured or deleted. Supabase upload always uses a unique name and upsert=false.
- **Risk:** Repeated stamp/signature replacements accumulate publicly accessible obsolete objects indefinitely and increase storage use.
- **Recommended action:** Persist storage object path alongside URL. After the new upload and DB update succeed, enqueue deletion of the previous object; if DB update fails, delete the newly uploaded object. Add an orphan cleanup job for existing files.
- **Owner/workstream:** School Settings/Storage developer
- **Acceptance criteria:** Successful replacement deletes or queues deletion of the prior object; failed DB update cleans up the new upload without losing the old setting.

### REM-086 — Platform Settings and School Settings lack database-backed integration tests

- **Module:** Platform Settings / School Settings
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** School Settings tests use in-memory repositories and static route-source assertions. No platform-settings test file was found. No real public/tenant DB tests or multipart Supabase integration tests were found.
- **Risk:** Singleton initialization races, cross-tenant isolation, public settings response exposure, upload/DB failure compensation and platform permission behavior are not proven against real persistence.
- **Recommended action:** Add platform HTTP tests and public DB singleton tests; add tenant DB tests for school settings/preferences and multipart tests with a storage fake/provider sandbox. Include concurrent first-write tests for REM-083/084.
- **Owner/workstream:** Platform/School Settings backend/QA
- **Acceptance criteria:** Both settings modules have route and real-DB coverage; upload replacement/failure paths are tested.

### REM-087 — Default automation rules are not protected by a unique definition key

- **Module:** Automation
- **Priority:** P2 — duplicate rule execution
- **Status:** Confirmed schema/use-case gap
- **Evidence:** AutomationRule has a non-unique index on definitionKey. ensureDefaultRules performs list-then-create for each definition. The sequential test proves repeated calls are idempotent only when no concurrent initializer runs.
- **Risk:** Concurrent first list requests or scheduler ticks can both observe a missing definition and create duplicate enabled rules. Both can execute and generate duplicate run logs/messages; notification idempotency may suppress some duplicate sends but not duplicate rule execution/work.
- **Recommended action:** Clean existing duplicates, add a unique constraint on definitionKey for live rules (or a partial unique index if soft-deleted history is retained), and use upsert/create-on-conflict with P2002 recovery.
- **Owner/workstream:** Automation developer
- **Acceptance criteria:** Concurrent default initialization leaves exactly one live rule per definition and produces no duplicate scheduled execution.

### REM-088 — A claimed automation occurrence is lost after process crash or runner failure

- **Module:** Automation / scheduler
- **Priority:** P2 — scheduled notification reliability
- **Status:** Confirmed claim-before-execute design; failure recovery not implemented
- **Evidence:** RunDueAutomationsUseCase atomically advances nextRunAt before calling AutomationRunnerService. A lost claim or failed/crashed runner has no durable lease/attempt record to re-run that exact occurrence. Existing test explicitly confirms a lost claim produces no run/log.
- **Risk:** A process crash after claim, or a FAILED runner, permanently skips that occurrence; the next tick advances to a later occurrence and no retry is made.
- **Recommended action:** Persist a scheduled occurrence/run record with CLAIMED/RUNNING/SUCCESS/FAILED state and lease expiry, or add a retry queue keyed by rule+occurrence. Keep message idempotency keys so retry does not duplicate already-dispatched recipients.
- **Owner/workstream:** Automation/Notifications developer
- **Acceptance criteria:** A crashed or failed occurrence is retried after lease expiry until terminal; successful recipient/channel sends are not duplicated.

### REM-089 — Automation daily/weekly schedules use a global Lagos timezone

- **Module:** Automation / school settings
- **Priority:** P2 — international scheduling correctness
- **Status:** Confirmed implementation
- **Evidence:** schedule.ts defines SCHEDULE_UTC_OFFSET_MINUTES=60 and describes all daily/weekly times as Africa/Lagos. School settings do not supply an IANA timezone to the schedule helper.
- **Risk:** Schools outside Nigeria receive scheduled messages at the wrong local wall-clock time; fixed offset cannot represent all timezones or daylight-saving transitions.
- **Recommended action:** Add a validated per-school IANA timezone and inject a shared school clock into nextRunAfter, date windows and automation source queries. Keep Nigeria's default Africa/Lagos.
- **Owner/workstream:** Platform/Automation
- **Acceptance criteria:** Daily/weekly schedules fire at the configured local time for Lagos and at least one non-Lagos timezone, including DST transitions where applicable.

### REM-090 — Automation source queries silently truncate at fixed take limits

- **Module:** Automation
- **Priority:** P2 — notification completeness at scale
- **Status:** Confirmed repository caps
- **Evidence:** Invoice/attendance queries take up to 20,000 rows; payment and transfer queries take up to 5,000. These methods do not paginate or report overflow.
- **Risk:** A large school can have eligible source rows beyond the cap. The run may report SUCCESS while silently omitting notifications for those rows.
- **Recommended action:** Add keyset pagination with a stable order and bounded batch processing. If a hard cap remains, return an explicit PARTIAL/OVERFLOW status and alert the operator rather than reporting success.
- **Owner/workstream:** Automation developer
- **Acceptance criteria:** More than the current cap worth of eligible rows are all processed exactly once across batches, or the run clearly reports incomplete processing.

### REM-091 — Plan automation-rule limit check is not serialized with enabling rules

- **Module:** Automation / Entitlements
- **Priority:** P2 — plan limit enforcement
- **Status:** Potential race established by check-then-update sequence
- **Evidence:** UpdateAutomationUseCase checks the automation.rules limit before enabling a rule, then updates the rule separately. There is no shared lock/reservation covering current enabled count and the update.
- **Risk:** Two concurrent requests can both observe remaining capacity and enable two rules, exceeding the plan's configured limit.
- **Recommended action:** Serialize rule enablement per school or use an atomic usage reservation/conditional update. Ensure default-enabled rules count consistently against the same limit.
- **Owner/workstream:** Automation/Entitlements developer
- **Acceptance criteria:** Concurrent enable requests cannot exceed the plan limit; count matches enabled live rules after every transaction.

### REM-092 — Automation has no real-tenant DB or HTTP route integration tests

- **Module:** Automation
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** Existing automation tests use in-memory rule/run/source repositories and dispatch fakes. No automation Express route test or real tenant DB concurrency test was found.
- **Risk:** Unique default provisioning, claim concurrency, tenant context, plan limits, persistence and route permissions are not proven against production adapters.
- **Recommended action:** Add PostgreSQL tests for default-rule uniqueness/claim races and plan-limit concurrency; add HTTP tests for list/update/dry-run/run/history permissions and tenant isolation; exercise global scheduler across two disposable tenant schemas.
- **Owner/workstream:** Automation backend/QA
- **Acceptance criteria:** Automation persistence, scheduler and HTTP behavior are covered in CI against disposable tenant schemas.

### REM-093 — Platform notification send does not deliver or update all requested channels

- **Module:** Notifications / Platform Notifications
- **Priority:** P1 — platform message delivery correctness
- **Status:** Confirmed use-case/service mismatch
- **Evidence:** SendPlatformNotificationDto accepts IN_APP, EMAIL and SMS. SendPlatformNotificationUseCase creates recipient rows for each requested channel but only sends EMAIL directly through MailService. It does not enqueue platform recipients. EMAIL/SMS recipient statuses remain PENDING; the parent notification is marked COMPLETED regardless of recipient delivery. NotificationDeliveryService supports platform recipient jobs, but the current send use case does not enqueue them.
- **Risk:** A platform operator can request SMS-only or mixed-channel delivery and receive a successful/COMPLETED response while SMS is never sent and recipient rows remain pending. Delivery status in the platform UI is not trustworthy.
- **Recommended action:** Route platform notifications through a durable platform outbox/queue using the existing deliverPlatformRecipient worker path. Update per-recipient status from provider outcomes and compute parent state from recipient outcomes (COMPLETED/PARTIAL/FAILED).
- **Owner/workstream:** Notifications/Platform developer
- **Acceptance criteria:** IN_APP, EMAIL and SMS each reach the requested channel; recipient rows become SENT/FAILED/READ appropriately; parent state reflects actual completion.

- **Resolution (branch `fix/api/p1-remediation-batch1`, not yet merged):** Confirmed, then fixed. Email/SMS recipients are now queued as platform jobs and delivered by the existing `deliverPlatformRecipient` worker path, which records SENT/FAILED per row; in-app rows are SENT at creation. The parent is PROCESSING while anything is waiting and is COMPLETED only when no row is PENDING/QUEUED (immediately for in-app-only sends). If the queue is down the rows stay PENDING and the parent stays QUEUED. **Retry window fixed in the integration review:** a failed try that the queue will repeat keeps the row QUEUED and the parent open (the worker passes `finalAttempt`); only the last try marks FAILED and settles. **Remaining:** there is no PARTIAL/FAILED parent state (needs an enum migration; failures are visible per recipient), and no stale-row requeue for platform recipients yet (the school-side `requeueStale` has no platform equivalent).

### REM-094 — School announcement with no channel-deliverable recipients dereferences an empty notification ID

- **Module:** Notifications / School Announcements
- **Priority:** P2 — API correctness
- **Status:** Confirmed use-case path
- **Evidence:** SendSchoolNotificationUseCase rejects only when no people are found. It then skips people without email/phone when building messages. NotificationDispatchService returns an empty result when messages.length===0. The use case reads notificationIds[0] and calls findSchoolNotificationById with undefined.
- **Risk:** A school with recipients but no contact for the requested EMAIL/SMS channel receives an internal error instead of a clear no-deliverable-recipient response.
- **Recommended action:** After building messages, reject when the array is empty with a stable NO_DELIVERABLE_RECIPIENTS error and return counts for recipients omitted due to missing contact.
- **Owner/workstream:** Notifications developer
- **Acceptance criteria:** Email-only/SMS-only announcement with no usable contact returns a clear 4xx and creates no notification rows.
- **Resolution (branch `fix/api/p1-remediation-batch12`, not yet merged):** the send use case refuses an announcement with no reachable recipient (400 `NO_DELIVERABLE_RECIPIENTS`, with counts) before dispatching, guards against an empty dispatch result, and reports `skippedNoContact` in the response and audit. Tests: `tests/notifications/batch12-dispatch.test.ts` (mutation-checked).

### REM-095 — Explicit empty platform schoolIds is treated as a broadcast to all schools

- **Module:** Notifications / Platform Announcements
- **Priority:** P1 — unintended mass communication
- **Status:** **Mitigated / deferred — NOT fully resolved.** The empty-list broadcast is fixed; the implicit "all schools" shape is still accepted (compatibility switch) until the web composer sends `broadcastAll: true` and `PLATFORM_BROADCAST_STRICT=true` is enabled
- **Evidence:** DTO comment says schoolIds null means all schools. SendPlatformNotificationUseCase initializes schoolIds to [] and uses the all-active-schools query whenever schoolIds.length===0, including when the client explicitly submits an empty array.
- **Risk:** A UI that submits an empty selection can unintentionally broadcast a message to every active school.
- **Recommended action:** Distinguish omitted/null broadcast from an explicitly empty array. Reject empty arrays with a validation error; preferably require an explicit broadcastAll=true confirmation and separate permission/confirmation UX.
- **Owner/workstream:** Platform Notifications developer
- **Acceptance criteria:** Omitted/null target can broadcast only through explicit broadcast intent; schoolIds=[] never broadcasts.
- **Mitigation (branches `fix/api/p1-remediation-batch1` and `batch2`, not yet merged):** The reported bug is fixed: `schoolIds: []` is a 400 (DTO and use case, before anything is saved); `broadcastAll: true` is the explicit broadcast; contradictory combinations are 400. **Legacy path, now behind a switch:** the web composer sends "All schools" as no fields at all (`schoolIds: undefined`, no `broadcastAll`), so omitting both is still accepted, but it is logged and marked `metadata.implicitBroadcast`. `PLATFORM_BROADCAST_STRICT=true` refuses it with a 400 before anything is saved. Switch it on after the web composer sends `broadcastAll: true` (exact change in `docs/backend/modules/notifications.md`).
- **Closure condition:** mark Resolved only when (1) the web composer sends `broadcastAll: true` for "All schools", (2) `PLATFORM_BROADCAST_STRICT=true` is set in every environment, and (3) the env check is replaced by a DTO rule that requires one of `schoolIds` / `broadcastAll`.

### REM-096 — Platform notification sends are not audited

- **Module:** Notifications / Audit
- **Priority:** P2 — platform accountability
- **Status:** Confirmed dependency omission
- **Evidence:** SendPlatformNotificationUseCase does not inject or call AuditService. The platform send permission is sensitive, but the notification creation/target schools/channels/message are not written to the shared audit log.
- **Risk:** Platform-wide or school-targeted announcements cannot be reliably attributed to the sending administrator in the audit history.
- **Recommended action:** Add an audit event containing admin ID, notification ID, type, target school IDs/count, channels and a safe message summary/hash. Use durable outbox semantics for audit delivery.
- **Owner/workstream:** Notifications/Audit developer
- **Acceptance criteria:** Every platform notification creation has an attributable audit event; sensitive content is minimized/redacted.

### REM-097 — Platform notification sends are synchronous, non-idempotent and not resumable

- **Module:** Notifications / Platform Announcements
- **Priority:** P1 — partial delivery and duplicate broadcast risk
- **Status:** Confirmed implementation
- **Evidence:** SendPlatformNotificationUseCase creates a parent row and recipient rows sequentially, then loops through admin emails synchronously. It has no request idempotency key/outbox. If MailService fails midway, earlier admins may have received the message while later admins have not; parent remains QUEUED and there is no retry cursor. A client retry creates a new notification and sends again.
- **Risk:** Platform broadcasts can be partially delivered with no safe resume, or duplicated when the caller retries after a timeout.
- **Recommended action:** Persist a stable broadcast ID/idempotency key and enqueue one delivery job per school/channel recipient. Resume failed recipients only; never resend completed recipients. Add per-recipient attempt/lease state and a delivery summary.
- **Owner/workstream:** Notifications/Platform developer
- **Acceptance criteria:** A partially failed broadcast can resume without duplicating completed deliveries; repeated API requests with the same idempotency key return the original broadcast.

- **Resolution (branch `fix/api/p1-remediation-batch2`, not yet merged):** Confirmed, then fixed without a migration. The request may carry `idempotencyKey` (body or `Idempotency-Key` header). The notification id is derived from (operator, key), so the primary key makes a repeated or concurrent send one broadcast; a retry returns the original and resumes it. Recipient rows are created only if missing (`@@unique([notificationId, schoolId, channel])`, `skipDuplicates`), rows already SENT are never touched, and PENDING/QUEUED rows are handed to the queue again (job id = row id, so the queue drops repeats). The notification stores a request fingerprint (title, message, type, channels, audience, metadata); the same key with a different fingerprint is a 400 before any row is touched. **Remaining (see notifications guide, "Known limitations"):** FAILED rows are not re-driven by a resend (the failed job is retained under the same id); no background requeue of platform rows that were never queued or whose job was lost; a send without a key cannot be resumed, and the web composer does not send an `idempotencyKey` yet (so no browser retry is protected today); no per-recipient lease or summary field.

### REM-098 — School dispatch notification header and recipient chunks are not atomic

- **Module:** Notifications / School Dispatch
- **Priority:** P2 — partial audience persistence
- **Status:** Confirmed repository transaction boundary
- **Evidence:** NotificationDispatchService creates each SchoolNotification and then calls createSchoolRecipientsBatch. The repository inserts recipient rows in 1,000-row chunks without a shared transaction spanning the header and all chunks.
- **Risk:** A failure during a later chunk can leave a header and only part of its audience persisted. Retrying the request may create another header or split the audience across multiple messages.
- **Recommended action:** Use one tenant transaction for header plus all recipient rows where feasible. For very large audiences, persist a dispatch batch with expected recipient count and resumable chunk cursor, then mark complete only when all recipients are accounted for.
- **Owner/workstream:** Notifications developer
- **Acceptance criteria:** Injected chunk failure either rolls back the complete dispatch or leaves a resumable batch with accurate counts and no duplicate recipients.
- **Resolution (branch `fix/api/p1-remediation-batch12`, not yet merged):** the dispatcher writes the notification header and all its recipient rows in one tenant transaction and queues after the commit; a failure leaves nothing behind. Tests include an old-behaviour control (header and partial audience remain). **Remaining:** one long transaction for a very large audience; the transaction is a fake in tests, real `withTenantTransaction` is not run here.

### REM-099 — External notification delivery is at-least-once without provider idempotency

- **Module:** Notifications / Email and SMS
- **Priority:** P2 — duplicate delivery risk
- **Status:** Confirmed failure window by design; provider behavior varies
- **Evidence:** NotificationDeliveryService calls the provider before marking the recipient SENT. If provider accepts the message but the subsequent database update fails or the worker loses its lock, BullMQ retries the job and the service can call the provider again. Channel interface does not pass a stable provider idempotency key.
- **Risk:** A parent/staff member may receive duplicate email/SMS after a provider-success/database-failure window.
- **Recommended action:** Pass recipient ID as provider idempotency key where supported. Where not supported, model UNKNOWN/confirmation state and reconcile provider message status before retrying ambiguous sends.
- **Owner/workstream:** Notifications/Infrastructure developer
- **Acceptance criteria:** Provider-success/DB-failure tests do not cause a second external send when the provider supports idempotency; ambiguous providers are reconciled before retry.

### REM-100 — Notifications lacks real-DB and HTTP integration coverage

- **Module:** Notifications
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** Existing tests use in-memory repositories, queue/channel fakes and static route checks. No real tenant/public DB or Express HTTP integration tests were found for dispatch, platform send, inbox scoping or partial batch failure.
- **Risk:** Database uniqueness, cross-tenant/platform boundary, route permission middleware, platform recipient status and transactional behavior are not proven against production adapters.
- **Recommended action:** Add HTTP tests for school/platform send, inbox/read, permission and branch scope; real DB tests for recipient idempotency and dispatch transactions; platform queue tests for all channels and retries.
- **Owner/workstream:** Notifications backend/QA
- **Acceptance criteria:** School and platform notification paths are tested through Express and real persistence in CI.

### REM-101 — Template placeholder expansion can produce an overlong email subject

- **Module:** Message Templates / Notifications
- **Priority:** P2 — outbound message validation
- **Status:** Confirmed validation gap
- **Evidence:** Template validation limits the source subject to 120 characters, but placeholder values are expanded later and each value can be up to 500 characters. No post-render subject length check is applied before sending to MailService.
- **Risk:** A valid saved template can render an unexpectedly long subject, causing provider rejection or inconsistent email header behavior.
- **Recommended action:** Apply a post-render subject length/one-line validation after placeholder substitution. Use a safe deterministic truncation or fail the recipient with a clear template-render error.
- **Owner/workstream:** Message Templates/Notifications developer
- **Acceptance criteria:** Long placeholder values cannot produce invalid outbound email subjects; tests cover multi-placeholder expansion and control characters.
- **Resolution (branch `fix/api/p1-remediation-batch12`, not yet merged):** `finishSubject` makes every rendered subject one line and at most 120 characters (cut on character boundaries with an ellipsis), applied to email subjects and plain titles. Tests in `batch12-dispatch.test.ts` (mutation-checked, header-injection and emoji cases).

### REM-102 — Concurrent duplicate webhook deliveries can both claim an in-progress event

- **Module:** Webhooks
- **Priority:** P1 — payment event idempotency
- **Status:** Confirmed repository claim semantics; concurrency reproduction outstanding
- **Evidence:** WebhookEventRepository.begin treats prior status FAILED or RECEIVED as claimable. Claiming leaves status RECEIVED and increments attempts. Two simultaneous deliveries of the same provider/eventKey can both execute updateMany while status remains RECEIVED, so both may run the handler.
- **Risk:** The same provider event can be processed concurrently. Downstream modules have their own idempotency, but the webhook front door does not enforce one active processor and future handlers may not be safe under concurrent execution.
- **Recommended action:** Add a distinct PROCESSING state plus claim token/lease owner and expiry. Claim only FAILED or stale PROCESSING rows with compare-and-swap; a fresh PROCESSING/RECEIVED event must return duplicate/in-progress.
- **Owner/workstream:** Webhooks/Platform developer
- **Acceptance criteria:** Two concurrent requests for one event produce exactly one handler invocation; a crashed processor becomes reclaimable only after lease expiry.
- **Resolution (branch `fix/api/p1-remediation-batch4`, not yet merged):** migration `20261115100000_webhook_event_lease` adds the `processing` state and `claimToken`/`claimExpiresAt`. `begin` creates events as `processing` with a 5-minute lease; a redelivery claims only a `failed` event or one whose lease expired (single conditional update, so one winner), and a live lease answers `409 WEBHOOK_IN_PROGRESS` so the provider retries later. `finish` needs the current token, so a processor that lost its lease cannot overwrite the new owner. The console retry uses the same claim. Tests: `webhook-lease.test.ts` (with a no-lease control and a mutation check) and real-PostgreSQL `scripts/db/verify-webhook-lease.sh`. **Remaining:** a processor slower than the lease can overlap its successor, so handlers must stay idempotent (they are: fee payments, subscriptions, transfers); no automatic retry of failed events (REM-103); run `prisma generate` after pulling (new enum value and columns).

### REM-103 — Failed webhook events have no automatic retry path

- **Module:** Webhooks / provider integrations
- **Priority:** P2 — payment reconciliation operations
- **Status:** Confirmed manual-only retry design
- **Evidence:** ReceiveWebhookUseCase records handler failure and returns normally to the provider. RetryWebhookEventUseCase is the only retry path and is exposed through platform.webhooks.retry. No automatic retry worker/scheduler for FAILED WebhookEvent rows was found.
- **Risk:** Temporary database/provider failures remain unprocessed until an operator notices and manually retries them. Provider will not retry because the front door acknowledges the event.
- **Recommended action:** Add bounded exponential-backoff retries using a durable queue/worker, with a dead-letter state and alert after the retry limit. If manual-only is deliberate, add monitoring/alerts and an operational response-time target.
- **Owner/workstream:** Webhooks/Platform Operations
- **Acceptance criteria:** Failed events are automatically retried within a bounded window or trigger an actionable alert; no failed payment event can remain unnoticed.
- **Resolution (branch `fix/api/p1-remediation-batch12`, not yet merged):** `AutoRetryWebhooksUseCase` + a minute-interval `webhook-retry` job: back-off 2^attempts minutes (cap 6 h), 6 attempts in all, lease-protected, one `webhook.dead` audit event and a Sentry alert at the limit; ignored is final. Tests: `tests/webhooks/webhook-auto-retry.test.ts` (mutation-checked). **Remaining:** a permanently failing event is retried for about an hour before it is declared dead; handlers must stay idempotent per event key (they are, per REM-102).

### REM-104 — Webhook tests do not cover real HTTP signature/raw-body and concurrent DB claims

- **Module:** Webhooks
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** Existing tests use a fake payment provider and in-memory event repository. Wiring tests validate registry and permissions but do not exercise Express raw-body parsing, rate limiter, real signature provider or PostgreSQL claim race.
- **Risk:** Production request parsing/signature verification and concurrent event uniqueness/claim behavior are not proven end-to-end.
- **Recommended action:** Add HTTP tests posting exact raw JSON bytes and invalid/re-serialized bodies; add PostgreSQL two-connection duplicate delivery/lease tests; add provider sandbox payload fixtures for charge and transfer events.
- **Owner/workstream:** Webhooks backend/QA
- **Acceptance criteria:** Raw-body signature and exactly-one-handler/claim semantics are tested through the actual Express route and database.

### REM-105 — Webhook event key fallback collapses events with no ID/reference to type:none

- **Module:** Webhooks / Paystack adapter
- **Priority:** P3 — event identity robustness
- **Status:** Confirmed adapter fallback
- **Evidence:** PaystackWebhookProvider creates eventKey from type plus data.id, then reference, then the literal "none". All events of one type with neither identifier share one unique key.
- **Risk:** The first such event can cause all later same-type events to be treated as duplicates, even if their payloads differ. Current business handlers generally need a reference, so these events are not actionable, but the event log is misleading.
- **Recommended action:** Reject or mark identifier-less events IGNORED without inserting a colliding key, or use a deterministic hash of the slim payload as the fallback identity.
- **Owner/workstream:** Webhooks developer
- **Acceptance criteria:** Distinct identifier-less payloads do not collide; malformed/unactionable events are logged with an explicit reason.

### REM-106 — Feedback submission has no rate limit or abuse control

- **Module:** Feedback
- **Priority:** P2 — support inbox abuse
- **Status:** Confirmed route middleware inventory
- **Evidence:** POST /api/v1/feedback requires authentication but has no feedback-specific rate limiter, per-user quota or duplicate throttling. Each successful submission attempts an email to platform support.
- **Risk:** A compromised or abusive authenticated account can flood the support inbox and public Feedback table.
- **Recommended action:** Add per-user and IP rate limits, daily submission quotas, duplicate-content throttling and a platform abuse review mechanism. Keep a generous path for legitimate accessibility/support needs.
- **Owner/workstream:** Feedback/Platform API developer
- **Acceptance criteria:** Burst and daily limits are enforced; legitimate users receive a clear retry-after response; rate-limit events are observable.

### REM-107 — Feedback pageUrl is stored/returned without safe URL normalization or secret stripping

- **Module:** Feedback
- **Priority:** P2 — privacy and link safety
- **Status:** Confirmed DTO accepts arbitrary text
- **Evidence:** pageUrl is only trimmed and max-length checked. FeedbackMapper returns it unchanged to platform clients; it is included in the support email.
- **Risk:** Browser URLs may contain auth/session tokens or sensitive query parameters. Unsafe schemes may be rendered as links by platform UI if it trusts the value.
- **Recommended action:** Accept relative paths or absolute http/https URLs only; strip query/hash by default or redact known secret parameters; render as text unless normalized and safely linked.
- **Owner/workstream:** Feedback/Security developer
- **Acceptance criteria:** javascript/data URLs are rejected; token-like query parameters are removed; safe relative/HTTPS URLs remain usable.

### REM-108 — Platform feedback review, response and deletion are not audited

- **Module:** Feedback / Audit
- **Priority:** P2 — support accountability
- **Status:** Confirmed use-case dependency omission
- **Evidence:** UpdateFeedbackStatusUseCase, RespondToFeedbackUseCase and DeleteFeedbackUseCase write directly to FeedbackRepository and do not call AuditService.
- **Risk:** Platform staff can change status, replace a response or hard-delete a submission without an attributable audit trail.
- **Recommended action:** Record status before/after, response change metadata and deletion actor/reason through the durable audit/outbox path. Avoid duplicating full sensitive message bodies in audit.
- **Owner/workstream:** Feedback/Audit developer
- **Acceptance criteria:** Every platform management action has an attributable audit event; response history or prior response is preserved where required.

### REM-109 — Feedback support email has no durable retry/outbox

- **Module:** Feedback
- **Priority:** P2 — support notification reliability
- **Status:** Confirmed best-effort delivery
- **Evidence:** SubmitFeedbackUseCase saves the feedback then calls MailService synchronously. Email exceptions are logged and swallowed; no outbox/job is created.
- **Risk:** If SMTP/provider is unavailable, feedback remains stored but platform support is not notified and there is no automatic retry.
- **Recommended action:** Create a durable support-notification outbox record with the feedback row and process it through the notification worker. Alternatively expose an explicit unnotified state and dashboard alert.
- **Owner/workstream:** Feedback/Notifications developer
- **Acceptance criteria:** Failed support email is retried or surfaced in an operator queue; saved feedback cannot silently remain unnotified.

### REM-110 — Feedback deletion is a hard delete with no retention/tombstone

- **Module:** Feedback
- **Priority:** P3 — support history retention
- **Status:** Confirmed repository behavior
- **Evidence:** DeleteFeedbackUseCase calls repository.delete, which removes the Feedback row. There is no deletedAt, deletion reason or tombstone.
- **Risk:** A support record and its history disappear permanently, making moderation review and investigation difficult.
- **Recommended action:** Decide a feedback retention policy. Prefer soft-delete/tombstone with actor, timestamp and reason; provide controlled purge for records that must be erased.
- **Owner/workstream:** Platform Support/Product
- **Acceptance criteria:** Deletion is attributable and recoverable within retention policy; approved purge remains possible.

### REM-111 — Feedback platform-management paths lack automated tests

- **Module:** Feedback
- **Priority:** P2 — verification gap
- **Status:** Confirmed test inventory finding
- **Evidence:** The only inspected test covers submission and best-effort support email. No tests were found for platform list/detail, filters, status update, response, delete, permission/realm or public database behavior.
- **Risk:** Platform access control and support workflow can regress without detection.
- **Recommended action:** Add HTTP/DB tests for platform feedback management, /my ownership, filters, status/response/delete and abuse/URL validation.
- **Owner/workstream:** Feedback backend/QA
- **Acceptance criteria:** Submission and full platform review lifecycle are covered in CI against public persistence.

### REM-112 — RequestContext middleware is implemented but never mounted

- **Module:** API Infrastructure / Audit / Observability
- **Priority:** P1 — audit attribution and request traceability
- **Status:** Confirmed app wiring omission
- **Evidence:** request-context.middleware.ts documents that it must be mounted first. app.ts does not import or use requestContext, and server.ts does not mount it. RequestContext.setActor in auth middleware returns immediately when no AsyncLocalStorage store exists.
- **Risk:** Normal HTTP requests have no generated x-request-id response header or RequestContext store. AuditService cannot automatically attach requestId, IP, user agent, userId, membershipId or impersonatedBy; many audit events therefore lose actor/request attribution unless every caller passes it explicitly.
- **Recommended action:** Mount requestContext as the first app middleware, before CORS/webhook/global limiter/optional auth. Ensure the webhook path also receives a context if it is expected to have correlation IDs. Configure proxy trust separately before relying on req.ip.
- **Owner/workstream:** API Infrastructure/Audit
- **Acceptance criteria:** HTTP integration test confirms x-request-id response header, RequestContext fields in audit, and actor/impersonation enrichment after authenticate.
- **Resolution (branch `fix/api/p1-remediation-batch1`, not yet merged):** Confirmed, then fixed. `requestContext` is the first `app.use` (before helmet, CORS, the webhook entry, the global limiter and optional auth); `x-request-id` is exposed through CORS. Covered by middleware, wiring and audit-enrichment tests. `req.ip` still depends on `TRUST_PROXY` being set correctly (REM-115).

### REM-113 — Query and route-parameter Zod parse results are discarded

- **Module:** API Infrastructure / Validation
- **Priority:** P2 — request contract correctness
- **Status:** Confirmed middleware implementation
- **Evidence:** validate middleware writes result.data back only for body. For query/params it does nothing after safeParse; controllers continue reading raw req.query/req.params. Zod defaults, coercions, transforms and stripped unknown keys are not applied downstream.
- **Risk:** A query can pass schema validation but downstream code receives raw strings and unknown fields. Defaults/transforms may be ignored or reinterpreted inconsistently, creating mismatches between DTO contract and actual use-case inputs.
- **Recommended action:** Store parsed data in a typed request-local field (e.g. res.locals.validatedQuery/validatedParams) and require controllers to consume it, or parse in the controller and pass parsed values. Do not reassign Express's getter-only req.query directly.
- **Owner/workstream:** API Infrastructure
- **Acceptance criteria:** Tests prove numeric/boolean coercion, defaults, transforms and unknown-key stripping are reflected in controller/use-case inputs for query and params.
- **Resolution (branch `fix/api/request-validation-errors`, 2026-11-21):** `validate` now stores the parsed result: body to `req.body`, params to `req.params`, query to `res.locals.validated.query` (read with `validated(res, part, raw)`). Only five query routes use the middleware (feedback list, four notification lists); the feedback list controller now reads the parsed query, so page/limit are numbers with defaults and the 100 cap. About 79 other controllers already `parse(req.query)` themselves and are unchanged. Tests: `tests/infrastructure/validate.middleware.test.ts`.

### REM-114 — Validation, 404 and rate-limit errors do not share one response envelope

- **Module:** API Infrastructure / Error Handling
- **Priority:** P2 — frontend contract consistency
- **Status:** Confirmed response-shape differences
- **Evidence:** validate middleware responds directly without code=VALIDATION_ERROR; global Zod handler includes it. 404 handler returns success/message only. express-rate-limit returns success/message only. Global AppError responses include stable codes/details.
- **Risk:** Frontend must branch on inconsistent shapes and cannot reliably handle all errors by stable code. Validation field errors can also be arrays in middleware but strings in ValidationError.
- **Recommended action:** Centralize validation errors through the global handler or a shared serializer; give 404 ROUTE_NOT_FOUND and 429 RATE_LIMITED; standardize errors as a stable field map with documented value type.
- **Owner/workstream:** API Infrastructure
- **Acceptance criteria:** Contract tests assert one common error envelope for Zod, AppError, unknown route, CORS and rate-limit responses.
- **Resolution (branch `fix/api/request-validation-errors`, 2026-11-21):** Validation failures now go through the global handler (`VALIDATION_ERROR`, field map of strings); the 404 handler returns `ROUTE_NOT_FOUND`; the six rate limiters return `RATE_LIMITED`. The webhook limiter is left as is (provider-facing). The old middleware's per-field arrays are gone: the frontend should read `errors[field]` as a string.

### REM-115 — Rate limiting is not configured for reverse proxies or multiple API instances

- **Module:** API Infrastructure / Deployment
- **Priority:** P1 — production availability and abuse-control correctness
- **Status:** Confirmed app configuration gap; deployment topology impact must be verified
- **Evidence:** app.ts/server.ts do not configure Express trust proxy. express-rate-limit uses default req.ip and in-memory store; no shared Redis store is configured. Global limit is 100 requests/15 minutes and runs before optional auth.
- **Risk:** Behind a reverse proxy, req.ip may be the proxy address for every client, causing unrelated users to share one 100-request bucket. With multiple API replicas, each process has a separate memory store, so limits are inconsistent and can be bypassed across replicas.
- **Recommended action:** Configure trust proxy to the exact trusted proxy chain/hop count for deployment, never blindly trust all forwarded headers. Use a shared Redis-backed rate-limit store for multi-instance deployments. Verify health/static/API behavior and per-user/IP policies.
- **Owner/workstream:** API Infrastructure/DevOps
- **Acceptance criteria:** Production-like tests prove distinct client IPs receive distinct limits behind the trusted proxy and all replicas share one limit state.

- **Resolution (branch `fix/api/p1-remediation-batch2`, not yet merged):** Partly pre-existing, now complete in code. `TRUST_PROXY` (explicit trusted hops, never trust-everyone) was already merged. Added an opt-in Redis store (`RATE_LIMIT_STORE=redis`) with one atomic script per hit, per-limiter key prefixes, and fail-open on Redis errors; the Lua was verified against a real Redis (20 parallel hits counted exactly 1..20). **Remaining:** set `RATE_LIMIT_STORE=redis` and the right `TRUST_PROXY` in each multi-replica deployment; the production-like multi-replica test is a DevOps check, and the global 100/15-minute limit still runs before auth.

### REM-116 — Entitlement warn-mode decisions are not exposed to clients

- **Module:** API Infrastructure / Entitlements
- **Priority:** P2 — plan warning UX
- **Status:** Confirmed response helper gap
- **Evidence:** requireFeature/requirePlanLimit append warn-mode keys to res.locals.entitlementWarnings. sendSuccess, sendCreated, sendPaginated and sendError do not serialize these warnings; no response middleware was found that consumes them.
- **Risk:** A plan configured to warn rather than block allows the operation but the frontend receives no warning and cannot prompt the school to upgrade or reduce usage.
- **Recommended action:** Define a standard warnings field in ApiResponse and include res.locals.entitlementWarnings in shared response helpers, or remove the unused warning behavior and provide another documented channel.
- **Owner/workstream:** API Infrastructure/Entitlements
- **Acceptance criteria:** A warn-mode feature/limit request succeeds and returns the relevant warning key/details; block mode still returns FEATURE_NOT_AVAILABLE/PLAN_LIMIT_REACHED.

### REM-117 — Existing Swagger/OpenAPI setup is not a usable API contract

- **Module:** API Documentation / Developer Experience
- **Priority:** P2 — frontend/API integration reliability
- **Status:** Confirmed documentation and wiring gap
- **Evidence:** docs/swagger.yaml is Markdown containing an obsolete OpenAPI 3.0 starter snippet, not standalone valid YAML. It documents legacy paths and request shapes. apps/api/src/config/swagger.ts exports swaggerSpec from swagger-jsdoc, but no consumer, Swagger UI mount or JSON spec endpoint was found. No @openapi/@swagger annotations were found. packages/contracts covers selected schemas only and parity tests are not full route/response coverage.
- **Risk:** Frontend developers and QA can build against endpoints and payloads that no longer exist. The current starter spec can be mistaken for the live contract despite being incomplete and stale.
- **Recommended action:** Treat docs/api/OPENAPI_MIGRATION_PLAN.md as the implementation plan. Build docs/api/openapi.yaml only after the route inventory and cross-cutting response conventions are stabilized. Lint it in CI and require route coverage/contract tests. Do not simply expose the unused swaggerSpec.
- **Owner/workstream:** API Architecture/Frontend Integration/QA
- **Acceptance criteria:** A valid OpenAPI 3.1 document covers every mounted API route or explicitly excludes it, and CI verifies syntax, route coverage, auth/tenant requirements and representative request/response contracts.

## Cross-module verification queue

These are not necessarily defects. They are unfinished verification tasks recorded so the team does not mistake source documentation for production validation.

| Area | Outstanding verification |
|---|---|
| Attendance | Execute policy, DB and populated-migration tests; run typecheck/build; add HTTP route tests; close REM-001 |
| Enrolment | Inspect remaining schema/migration/tests/runtime paths; decide and close REM-002 |
| Grades | Execute DB/migration tests, typecheck/build and add HTTP route tests; close REM-003 through REM-008 |
| Report Cards | Add two-tenant queue collision, publication concurrency, HTTP and populated-migration tests; close REM-009 through REM-014 |
| Graduation | Validate quota concurrency, audit failure policy and HTTP routes; execute DB/migration tests; close REM-015 through REM-017 |
| Fees | Fix statement arithmetic and BigInt serialization; align grace-days/timezone settings; add regression, HTTP and DB migration tests; close REM-018 through REM-021 |
| Payments | Serialize credit consumption/refund reservation; fix settlement precision/idempotency; verify webhook filtering; add HTTP and PostgreSQL concurrency tests; close REM-022 through REM-027 |
| Ledger | Serialize posting/period close; add period-close and HTTP tests; decide tenant timezone; close REM-028 through REM-031 |
| Expenses | Fix run-now approval boundary, serialize budget checks, transact line replacement, correct system actor attribution and add recurring tests; close REM-032 through REM-036 |
| Payroll | Enforce run uniqueness, fix threshold math, transact profile updates, freeze calculation inputs and serialize remittances; add HTTP/DB tests; close REM-037 through REM-043 |
| Salary Transfers | Block reversal with live transfers, keep reconciliation available when disabled, correct actor/status/precision, and add real DB/HTTP/provider tests; close REM-044 through REM-050 |
| Finance Settings | Add HTTP and cross-tenant DB isolation tests; close REM-051 |
| Bank Reconciliation | R3.2 accepted: imported balance evidence, sign-off/mutation serialization, statement data/dedupe/parser, global auto-match and PostgreSQL + Express tests; REM-052 through REM-058 resolved |
| Finance Reports | R3.3 accepted: bounded query materialization, SQL aggregation, report/catalogue/CSV/HTTP and entitlement-fixture tests; REM-059/060 resolved; REM-061 live plan grants remain a pre-launch operational check |
| Plans | Align zero-limit presentation, make plan+entitlement writes atomic, and handle deactivation with open invoices; close REM-062 through REM-064 |
| Subscriptions | Prevent duplicate checkout attempts, serialize billing lifecycle/apply transitions, enforce coupon limits, recover captured-but-unapplied funds and add full billing tests; close REM-065 through REM-073 |
| Gateway Settlements | Retire legacy aggregate settlement route, keep itemized settlement as sole writer, add parser/matcher/DB/HTTP tests and align preview dates; close REM-074 through REM-076 |
| Audit | Add transactional outbox, fix date range, centralize redaction and test tenant/platform isolation; close REM-077 through REM-080 |
| Platform Settings | Restrict public URLs, audit changes, enforce singleton initialization and add DB/HTTP tests; close REM-081 through REM-083 |
| School Settings | Enforce singleton row, clean replaced uploads and add DB/multipart integration tests; close REM-084 through REM-086 |
| Automation | Enforce unique default rules, retry claimed occurrences, support school timezone, paginate source queries and serialize plan limits; add DB/HTTP tests; close REM-087 through REM-092 |
| Notifications | Implement queued/idempotent platform delivery, prevent accidental all-school broadcast, handle empty recipients, make dispatch resumable and add DB/HTTP tests; close REM-093 through REM-100 |
| Message Templates | Validate rendered subject length and add DB/HTTP coverage; close REM-101 |
| Webhooks | Add processing leases, automatic retry/alerting, raw-body/DB concurrency tests and safe fallback event identity; close REM-102 through REM-105 |
| Feedback | Add submission abuse controls, normalize/redact page URLs, audit platform actions, retry support emails and test management workflows; close REM-106 through REM-111 |
| API Infrastructure | Mount request context, pass parsed query/params, standardize error envelope, configure proxy/shared rate limiting and expose entitlement warnings; close REM-112 through REM-116 |
| API contract | Replace the obsolete Swagger starter with a complete, validated OpenAPI 3.1 contract; close REM-117 |
| Other module guides | Complete remaining source/schema/migration/test review as stated in each guide before declaring the module fully verified |

## Developer handoff protocol

1. Reproduce or validate each finding before changing code; preserve the evidence path and current behavior.
2. Agree on product semantics where the finding is a design decision, not an objective defect.
3. Implement the smallest consistent fix; avoid unrelated refactors.
4. Add regression tests at the lowest useful layer and at the HTTP boundary where authorization/validation is involved.
5. Update the relevant module guide and this register in the same change.
6. Mark an item **Resolved** only after the fix and regression test are present; mark it **Accepted** only with an explicit rationale and owner.
7. Run the relevant test suite, migration checks, typecheck and build. Do not mark runtime verification complete based only on code review.

## Change log

- 2026-11-06: Initial register created from the attendance, enrolment and grades audits. More findings will be appended as remaining backend modules are reviewed.
- 2026-11-06: Added report-card queue isolation, publication consistency, override-policy, HTTP/migration coverage and Prisma type-safety findings.
- 2026-11-06: Added graduation plan-capacity concurrency, audit reliability and HTTP route coverage findings.
- 2026-11-06: Added fee-statement arithmetic, BigInt precision, grace-days configuration and finance-timezone findings.
- 2026-11-06: Added payment-credit concurrency, refund reservation, settlement precision/idempotency and webhook verification findings.
- 2026-11-06: Added ledger period-close concurrency, period-close test coverage, finance timezone and system-account count findings.
- 2026-11-06: Added recurring run-now authorization, budget concurrency/atomicity, system actor attribution and recurring test coverage findings.
- 2026-11-06: Added payroll run uniqueness, approval threshold, profile atomicity, stale calculation inputs, remittance concurrency and reporting coverage findings.
- 2026-11-06: Added salary-transfer/payroll reversal guard, disabled-state reconciliation, actor attribution, amount precision, preflight and returned-payment status findings.
- 2026-11-06: Added finance-settings HTTP and tenant-isolation test coverage finding.
- 2026-11-06: Added bank reconciliation balance-evidence, sign-off locking, statement import/dedupe/parser, matching and integration-test findings.
- 2026-11-06: Added finance-report materialization limits, missing test coverage and accountant entitlement verification findings.
- 2026-11-06: Added plan entitlement display, atomic plan creation/clone and deactivation-with-open-invoice findings.
- 2026-11-06: Added subscription amount schema mismatch, duplicate checkout, lifecycle concurrency, coupon max-use, captured-payment recovery, query parsing and live-subscription uniqueness findings.
- 2026-11-06: Added duplicate Payments/Gateway Settlements write-path conflict, missing test coverage and preview-date mismatch findings.
- 2026-11-06: Added audit transaction-boundary, end-date filtering, sensitive-field redaction and isolation-test findings.
- 2026-11-06: Added platform URL validation/audit/singleton and school settings singleton/storage cleanup/integration-test findings.
- 2026-11-06: Added automation default-rule uniqueness, scheduler claim recovery, timezone, source pagination, plan-limit concurrency and integration-test findings.
- 2026-11-06: Added platform channel/status delivery, empty recipients, broadcast-all semantics, audit/idempotency, dispatch atomicity, provider retry and template subject findings.
- 2026-11-06: Added webhook in-progress duplicate claims, manual-only retry, missing HTTP/DB verification and event-key fallback findings.
- 2026-11-06: Added feedback abuse/rate limiting, page URL privacy, audit, support email outbox, retention and management-test findings.
- 2026-11-06: Added missing request-context mounting, discarded query/param parsing, inconsistent error responses, proxy rate-limit configuration and entitlement warning visibility findings.
- 2026-11-06: Added the stale Swagger starter/unused Swagger JSDoc wiring and incomplete shared-contract coverage finding.

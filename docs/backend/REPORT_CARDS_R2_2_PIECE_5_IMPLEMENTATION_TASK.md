# R2.2 Piece 5 — Concurrency, Integration and Final Verification

**Branch:** `feature/report-cards-r2.2`  
**Current approved baseline:** `cee2426ef7943a0b94773060487d047ab3579e0d` (Piece 4 approved)  
**Scope:** R2.2 Piece 5 only  
**Status:** Ready for implementation

## Objective

Complete the R2.2 report-card revision work by proving that source-data changes cannot race with report release, closing the remaining report-card-specific integration/test gaps, and performing a consolidated final verification of the complete R2.2 branch.

This is the final R2.2 implementation piece. Do not open the final PR or merge until implementation, independent review, and explicit user approval are complete.

## Required work

### 1. REM-010 — source mutation versus release concurrency

Implement and prove the approved class/term advisory-lock protocol across every source writer that can affect a report-card snapshot or ranking.

**Lock key and protocol**
- Use the approved transaction-scoped key:
  `hashtextextended('report-sources:' || classId || ':' || termId, 0)`.
- Every source writer that changes report inputs must acquire `pg_advisory_xact_lock_shared(key)` before reading or writing the affected source data.
- The report release transaction must acquire `pg_advisory_xact_lock(key)` as its first database statement, before readiness/fingerprint reads or card/revision mutations.
- Use `$executeRaw` for the void advisory-lock functions, not `$queryRaw`.
- Locks must be transaction-scoped and acquired inside the same tenant transaction as the corresponding writes. Do not acquire a session-level lock or release it separately.

**Audit every source writer and cover at least**
- Result-sheet state transitions that publish, lock, or reopen a sheet.
- First result-sheet creation; ensure creation is inside a transaction before the shared lock is acquired.
- Class-subject creation, update, deletion, and rollover paths that alter the class/term subject set.
- Student enrolment/class-membership changes that alter the class cohort used for report generation or ranking.
- Any other concrete writer found by tracing the actual code paths that changes data included in a report snapshot or class ranking.

Create/reuse a single well-defined helper for constructing the key and acquiring the shared/exclusive transaction lock. Avoid duplicated string/key logic across modules.

**Fingerprint**
- Confirm the report source fingerprint covers all inputs that can invalidate the report: published result sheets, the class-subject set, and class membership/cohort.
- Include stable identifiers and deterministic ordering. Do not rely on incidental database row order.
- Ensure fingerprint computation and release validation happen while the exclusive source lock is held.
- Ensure source mutations and fingerprint reads use the same tenant/schema context.

**Concurrency tests**
Use real PostgreSQL integration tests with two independent database connections/transactions. Do not substitute mocked lock functions or unit-only tests.

Cover races in both relevant directions for:
1. Sheet reopen versus release.
2. Sheet publish/lock versus release.
3. First sheet creation versus release.
4. Class-subject insertion/deletion versus release.
5. Enrolment/class-membership changes versus release.

For each case, assert the actual serialization outcome: either the source writer commits before release and release sees the changed source/fails stale validation, or release commits first and the source writer proceeds afterward. No interleaving may allow a release to commit against a mixed or stale source set.

Add an architecture/static test that enumerates the identified source-writer entry points and verifies each routes through the shared-lock helper. The test must fail if a known writer bypasses the helper. Document how new writer paths are added to this inventory.

### 2. REM-013 — HTTP and populated-schema migration coverage

Close the report-card-specific integration gaps:
- Add or complete HTTP-level tests for the report-card revision-aware routes and response behavior, using the real router/middleware stack and populated tenant schema where the existing test harness supports it.
- Cover authentication, tenant resolution, permission/scope enforcement, family ownership, branch isolation, current released pointer behavior, history behavior, and staff/family endpoint boundaries.
- Add migration tests against a populated pre-revision tenant schema, not only an empty schema. Verify the supported expand/backfill/switch behavior and relevant constraints/columns/indexes.
- Verify migration behavior is safe to rerun where idempotency is part of the approved migration design.
- Do not run migrations against live customer/production tenants. Use disposable test databases/schemas only.
- Do not claim the R0.2 fail-closed tenant migration rollout gate is proven merely because a local migration test passes. Record the gate as an external release prerequisite unless independently demonstrated by the existing gate implementation and tests.

### 3. REM-014 — remove handwritten Prisma delegate workaround

- Inspect `apps/api/src/modules/report-cards/repositories/card-table.ts` and related report-card repository typing.
- Replace handwritten Prisma delegate/model workarounds with generated Prisma types and the repository's established typed transaction/client patterns.
- Preserve runtime query behavior and explicit family/staff projections.
- Do not introduce broad repository-wide type refactors.
- Add or adjust compile-time/type tests if the project has an established pattern.

### 4. Consolidated R2.2 integration review

Review the complete R2.2 diff from its agreed base, not only the Piece 5 diff.

Verify, at minimum:
- Revision schema and database integrity constraints from Piece 1.
- Historical backfill and migration safety from Piece 2.
- Lifecycle transitions, release rules, amendments, withdrawals, reopen policy and position reconciliation from Piece 3.
- Family released-pointer reads, released/superseded history, ownership/isolation and API compatibility from Piece 4.
- The concurrency and integration guarantees added in this piece.

Check that:
- No piece's approved product decisions were silently changed.
- No duplicate or conflicting migration was introduced.
- No family endpoint can expose draft/internal workflow data.
- No staff route was accidentally broadened or blocked.
- The stable ReportCard slot and revision pointers remain coherent.
- All release paths obey all-required class/term policy and lifecycle rules.
- Any temporary direct-release compatibility remains explicitly temporary and is not mistaken for the future Report Desk workflow.
- Any known limitation is documented with owner/stage and is not hidden by a passing unit test.

Do not fold unrelated roadmap work into Piece 5. In particular, do not take on R2.3 Report Desk, R2.4 Template Studio/PDF archive, R0.6/R0.7 worker work, REM-009/REM-011 PDF worker tenant isolation, Finance, Analytics, Auth, or general frontend/API reconciliation. If discovered, document it separately for its proper roadmap stage.

## Required verification

Run and record exact commands and outcomes for:
1. Focused advisory-lock helper and source-writer tests.
2. All two-connection PostgreSQL concurrency scenarios.
3. Report-card HTTP/integration tests.
4. Populated-schema migration/backfill tests.
5. Full report-card test suite.
6. Full API test suite.
7. Prisma schema validation and migration drift/status checks, where the environment permits.
8. Typecheck.
9. Production build.

For each check, distinguish:
- executed locally by the developer;
- executed by GitHub Actions/CI, with run URL and conclusion;
- blocked or not run, with exact reason.

Previously reported schema-engine HTTP 403 must not be presented as a passing Prisma validation. If it remains blocked, record it as an unresolved verification limitation and identify what must be run in a suitable environment before release.

Do not run live tenant migrations. The R0.2 fail-closed tenant migration gate remains a hard release prerequisite until proven independently.

## Deliverables

1. Implementation changes for REM-010, REM-013 and REM-014 within the scope above.
2. Focused PostgreSQL concurrency and migration/integration tests.
3. Architecture inventory/test for all source writers that must take the shared lock.
4. Updated report-card implementation/verification note recording:
   - source-writer inventory and lock coverage;
   - lock key/protocol and fingerprint inputs;
   - concurrency test topology and observed serialization outcomes;
   - migration test setup and populated-schema coverage;
   - Prisma typing changes;
   - full R2.2 review findings and disposition;
   - exact verification commands/results and CI links;
   - outstanding release gates and deferred findings.
5. A concise handoff summary with final commit SHA and changed-file list.

## Acceptance criteria

- Every identified report-source writer acquires the shared transaction lock before source reads/writes.
- Release acquires the exclusive transaction lock as its first database statement.
- Fingerprints cover published sheets, class-subject set, and class membership with deterministic ordering.
- Real two-connection PostgreSQL tests prove serialization for all required race scenarios.
- Architecture tests detect a known writer bypassing the shared-lock helper.
- HTTP tests exercise real route/middleware boundaries and populated tenant data.
- Migration tests exercise a populated pre-revision tenant schema and approved idempotency behavior.
- Handwritten Prisma delegate workarounds in the report-card repository are removed without behavior regression.
- The full R2.2 diff has been reviewed and any in-scope defects are corrected or explicitly documented.
- All available tests, typecheck and build pass; blocked checks and release gates are accurately recorded.
- No live tenant migration, PR, merge or rebase is performed as part of this task.

## Handoff and stop condition

- Work only on `feature/report-cards-r2.2`, retaining all approved Piece 1–4 commits.
- Commit and push Piece 5 implementation, tests and updated verification note to this same branch.
- Do not open the final PR, merge, rebase, or perform live tenant migrations.
- After pushing, stop and report the commit SHA, changed files, exact test commands/results, CI evidence, and outstanding blockers.
- Wait for independent final review and explicit user approval before any PR or merge.

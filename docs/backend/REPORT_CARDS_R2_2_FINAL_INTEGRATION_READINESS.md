# R2.2 Final Integration Readiness — Consolidated Verification and PR Preparation

**Branch:** `feature/report-cards-r2.2`  
**Integration baseline:** `refactor/modules`  
**Status:** All five implementation pieces reviewed and approved by product owner.  
**Purpose:** Perform the final consolidated integration-readiness check and prepare a reviewable PR.  
**Important:** This task does NOT authorize opening a PR, merging, rebasing, or running live tenant migrations. Stop and report for explicit final integration approval.

## 1. Scope and guardrails

Verify only the completed R2.2 report-card revision work across Pieces 1–5. Do not add unrelated fixes or expand into R2.3, R2.4, R0.6/R0.7, Finance, Analytics, Auth, general frontend/API reconciliation, or unrelated cleanup.

Do not:
- Open a PR.
- Merge or rebase either branch.
- Run any live tenant migration.
- Claim CI, Prisma validation, or migration drift checks passed unless the corresponding run actually completed successfully.
- Fold unrelated defects into this branch. Record them separately with owner/stage.

## 2. Establish exact integration range

Record:
- Current `feature/report-cards-r2.2` HEAD SHA.
- Current `refactor/modules` HEAD SHA.
- Exact merge-base and ahead/behind counts.
- Full changed-file list and diffstat for the R2.2 range.
- Confirm all five piece implementation notes and review follow-ups are present.
- Confirm no unexpected commits or files have entered the branch since Piece 5 approval.

Do not update either branch as part of this task.

## 3. Consolidated code and migration review

Re-check the complete R2.2 diff against the approved decisions and invariants:

- Stable ReportCard slot and same-card revision pointer integrity.
- Revision lifecycle, append-only actions/releases, and DB triggers/indexes.
- Historical B1–B4 backfill rules, idempotency and provenance handling.
- Release, amendment, withdrawal and position recalculation semantics.
- Family reads limited to released/current and eligible released history; no withdrawn content or internal workflow leakage.
- API compatibility and family/staff authorization, including class PDF status protection.
- REM-010 complete source fingerprint and shared-writer/exclusive-release locking protocol.
- Canonical multi-key ordering and the global enrolment-row-before-advisory-lock order.
- P5-02 transaction API enforcement and real-PostgreSQL concurrency regressions.
- REM-013 populated-schema migration and HTTP coverage.
- REM-014 generated Prisma typing; no handwritten Prisma delegate workaround.
- No unintended schema changes, migration edits, permission changes, or unrelated module changes.

For each item, record evidence (file/line/test) and PASS, FAIL, or BLOCKED. Do not rely solely on implementation notes; inspect the current branch.

## 4. Final verification

Run the repository's documented checks from the correct workspace and record exact commands, exit codes and totals:

- Full API test suite.
- Full report-card test directory.
- Source-lock concurrency, row-ordering and architecture tests.
- HTTP and populated-schema migration tests.
- Typecheck.
- Production TypeScript build check.
- Database connection-budget check.
- Prisma generate/client freshness check where the environment permits.
- Prisma validate and migration status/drift check where the schema engine is available.

Trigger or otherwise obtain the repository's actual GitHub Actions checks for the exact current HEAD if the configured workflow supports it. Record run URLs and conclusions. A missing run is NOT a pass. Local results and CI results must be reported separately.

If Prisma's schema engine remains blocked by HTTP 403, retain that as BLOCKED and state that migration drift is unverified. Do not substitute local test success for schema validation.

## 5. Tenant migration rollout gate

Explicitly verify the state of the R0.2 fail-closed tenant migration gate from its authoritative implementation and tests. If it is not proven, mark it as a hard rollout blocker.

No live tenant migration or production rollout is permitted in this task.

## 6. Out-of-scope dispositions

Carry forward, without fixing them here:
- REM-009 and REM-011 PDF job tenant-isolation work to R2.4.
- R2.3 Report Desk and other later roadmap work.
- R0.6/R0.7 worker work.
- Notification container defect F-1 to its owning notifications stage/team.
- Student identity/name fingerprint limitation F-2 for an explicit later product decision.
- Other previously documented limitations with their owners.

Check that each is clearly documented and not silently represented as resolved.

## 7. Handoff

Produce a concise final readiness report containing:
1. Exact branch/base SHAs and range.
2. Consolidated review table with evidence.
3. Test commands and results, separating local from CI.
4. All BLOCKED checks and why.
5. Outstanding rollout blockers and deferred findings.
6. Changed-file inventory and diffstat.
7. A clear recommendation: READY FOR FINAL OWNER APPROVAL or NOT READY, with reasons.

Update the R2.2 final handoff document on this branch. Push any documentation-only update to the same branch and stop.

**Stop condition:** Do not open a PR, merge, rebase, or run live tenant migrations. Wait for the product owner's separate explicit final-integration approval.

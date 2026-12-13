# R2.2 Piece 3 — Consolidated Deep-Review Follow-up

**Branch:** `feature/report-cards-r2.2`  
**Review base:** implementation commits `0cbaeb5` and `783f487`  
**Scope:** Piece 3 only. These findings are directly related to the approved lifecycle/services task. Do not begin Piece 4.

The implementation is substantial and the reported test coverage is useful, but Piece 3 is **not ready for approval** until the two findings below are resolved and the complete verification report is refreshed.

## Finding 1 — PD-10 school policy has no tenant SQL migration (blocking)

**Evidence**
- `apps/api/prisma/tenant.prisma` adds `SchoolSettings.reportReopenPolicy String @default("flag_outdated")`.
- The integration baseline `refactor/modules` does not contain this field.
- The branch adds `20261213090000_report_card_returned_is_open/migration.sql`, but that migration only adjusts revision status/index/trigger/pointer invariants. It does not add `reportReopenPolicy` to `SchoolSettings`.
- The existing `20261211090000_report_card_revisions/migration.sql` also does not add this column.
- Runtime code now queries `schoolSettings.reportReopenPolicy` in `ReportCardRevisionsRepository.reopenPolicy()`.

**Risk**

On a tenant database that has applied the committed SQL migrations but not an untracked/manual schema change, the PD-10 setting query will fail because the column does not exist. The Prisma schema/generated client and tenant database will disagree. The default policy cannot be relied upon merely because the Prisma field has a default.

**Required correction**
1. Add a new ordered tenant migration that adds `SchoolSettings.reportReopenPolicy` as non-null text with database default `'flag_outdated'` (or the repository's established safe equivalent).
2. Ensure existing tenant rows receive the default and no existing school settings data is lost.
3. Add migration/schema consistency coverage or a focused migration assertion proving the column exists with the expected default.
4. Update the implementation note to list this migration and explain its effect.
5. Do not edit already-applied migration files.

## Finding 2 — PD-17 silently skips students who already have an open revision

**Evidence**

In `ReportCardLifecycleService.createPositionDrafts()`, the candidate query filters to cards with a released revision and no open revision:

```ts
.filter(c => c.releasedRevision && !c.openRevision && input.positions.has(c.studentId))
```

This excludes every student whose position or class-size value changed but who already has an open revision. The service then creates no correction revision and does not update an existing mutable draft or report the skipped student.

**Risk**

After one student's amendment changes class ranking, another affected student's existing draft may continue to contain the old position/out-of value. The class can therefore contain a mixture of old and recalculated rankings, while the implementation note claims affected students are given correction drafts. The current PD-17 test only covers the no-existing-open-revision case.

**Required correction**
1. Reconcile every affected student, including those with an existing open revision.
2. If the existing open revision is a mutable `draft`, update its position/out-of values and snapshot through the lifecycle service, preserving its remarks and audit history; do not create a second open revision.
3. If the existing revision is non-draft/locked (submitted, under_review, returned, approved), do not mutate it. Define a safe explicit outcome: block/flag the ranking-changing release or record a durable actionable exception that prevents the class from being represented as fully reconciled. Do not silently skip it.
4. Keep already-released revision content immutable.
5. Add PostgreSQL regression tests for both an existing draft and a non-draft open revision when another student's amendment changes rankings.
6. Update the implementation note with the actual handling policy.

## Verification and handoff

- The implementation note reports 2,318 full-suite tests, typecheck and build passing, but these are developer-reported local results, not CI evidence.
- No GitHub Actions workflow run was visible for the latest implementation commit `783f487`.
- Prisma validation/migration drift remains blocked by the previously reported schema-engine HTTP 403. Do not report these as passed.
- After both corrections, run the focused PD-10 migration test and PD-17 PostgreSQL regressions, then the full API suite, typecheck/build, and available CI. Record exact commands/results and distinguish local from CI evidence.
- Do not run live tenant migrations. The R0.2 fail-closed rollout gate remains independently unproven.
- Stay on `feature/report-cards-r2.2`. Do not open a PR, merge, rebase, or start Piece 4. Push the fixes and stop for another independent review.

# R2.2 Piece 2 — verification evidence required

The B4 reconciliation correction in commit `c6b6165` addresses the outstanding logic finding. Source review confirms the predicate now rejects published/sent cards when `unpublishReason` is non-null, independently of the released pointer, and a regression test was added.

Piece 2 is **not yet approved**. Before moving to Piece 3, complete and record the following verification on this same branch.

## Required verification

1. Run the populated-school PostgreSQL backfill suite with `TEST_DATABASE_URL` pointing to a disposable database whose name contains `test`. Use the repository's documented test command and include the exact command, environment prerequisites (do not include secrets), test count, pass/fail/skip totals, and complete relevant output.
2. Ensure the new regression test actually executes (it must not be skipped). It must demonstrate:
   - a published/sent B4 card with a valid released revision and `releasedRevisionId` fails `published_without_released_revision`;
   - after the test clears `unpublishReason`, the same record reconciles successfully;
   - the existing B4 backfill test still proves B4 is created as draft with no released pointer or release stamps.
3. Run the focused non-DB backfill tests and the API TypeScript/typecheck or build command used by CI. Record exact commands and results. If a command cannot run, state the concrete environment/tooling blocker; do not report it as passed.
4. Confirm the test suite's PostgreSQL setup applies all migrations preceding the revisions migration, then applies the expand migration, and exercises real transaction commit/deferred constraints. Do not run this against a live school database.
5. Do not change implementation scope, run tenant migrations in production, rebase/merge, open a PR, or start Piece 3 as part of this verification task.

## Completion report

Push a commit on `feature/report-cards-r2.2` containing any necessary test/implementation corrections and a concise verification report (or link the CI run). Include the commit SHA and exact verification results. Piece 2 remains pending review until the PostgreSQL regression test is demonstrably executed and the results are available.

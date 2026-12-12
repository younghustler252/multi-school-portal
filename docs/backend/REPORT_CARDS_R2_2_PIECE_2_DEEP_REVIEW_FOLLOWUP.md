# R2.2 Piece 2 — deep review follow-up

Review baseline: `feature/report-cards-r2.2` at `8ace8dd1951f8f54063734d7b1022ce2bcc8c6c4` (backfill implementation correction `c6b6165`). The reported PostgreSQL/full-suite/typecheck results are useful, and the B4 reconciliation regression itself is correctly shaped. Piece 2 is **not approved** yet: this review found two issues that should be resolved together before another review.

## Finding 1 — DB tests do not enforce the test-database safety guard (high priority)

Both new PostgreSQL test files create and drop schemas directly:

- `apps/api/tests/report-cards/backfill.db.test.ts`
- `apps/api/tests/report-cards/revision-integrity.db.test.ts`

They import `dbTestsEnabled`, `skipReason`, and `testDatabaseUrl`, but `dbTestsEnabled` only checks whether the environment variable exists. The actual database-name safety assertion in `tests/helpers/test-database.ts` is private and neither test calls it. Their headers claim the database name must contain `test`, but the code does not enforce that. A mistakenly configured `TEST_DATABASE_URL` can therefore cause these tests to create and drop schemas in a non-test database.

Required correction:
1. Extract/export a reusable safety assertion (or add an equivalent shared helper) that parses the URL and refuses any database whose name does not contain `test`.
2. Call it before creating a Pool, opening a connection, creating a schema, or applying migrations in BOTH test files.
3. Add a focused test proving a URL whose database name does not contain `test` is rejected before any database connection or DDL is attempted. Keep the existing safe test-database path working.
4. Do not weaken the guard or rely on comments, CI convention, or a manually named environment variable.

## Finding 2 — B4 precedence is not reflected consistently in inventory (medium priority)

In `report-card-backfill.ts`, `CLASS_SQL` currently checks empty and malformed snapshots before checking `unpublishReason`. Consequently, a card with a non-null `unpublishReason` and a missing/malformed snapshot is reported as B3/invalid rather than B4. The `publishedWithUnpublishReason` anomaly also depends on `CLASS_SQL = 'B4'`, so it misses published/sent B4 cards in those snapshot states.

The approved classification rule is that non-null `unpublishReason` identifies B4 regardless of published/sent status. This must not cause the backfill to invent content: B4 with no usable snapshot remains unbackfilled and must be explicitly surfaced as requiring remediation.

Required correction:
1. Make inventory report B4 precedence for every non-null `unpublishReason`, independent of status and snapshot shape.
2. Preserve separate snapshot-usability information so an unbackfillable B4 (missing or malformed snapshot) is clearly identified and never inserted.
3. Ensure the published/sent unresolved reconciliation check continues to fail for every B4, including B4 with missing/malformed snapshots, regardless of any existing pointer.
4. Add DB regression cases for B4 + NULL snapshot and B4 + malformed snapshot, in both draft and published/sent statuses as relevant. Assert inventory classification/anomaly totals and assert no revision or pointer is fabricated.
5. Retain all existing B1–B4, idempotency, pointer and B4-with-existing-released-pointer tests.

## Verification required after corrections

Run and record exact commands/results:

- Both PostgreSQL suites against a disposable database whose database name contains `test`; verify all relevant tests execute (not skipped).
- The new unsafe-database guard test.
- `npm run typecheck`.
- `npm test` with the disposable test database configured.
- Build check used by CI.
- State explicitly that no live school database or tenant migration was used.

Include test/pass/fail/skip totals and commit SHA in the verification report. If Prisma schema validation/migration drift checks remain blocked by the schema-engine HTTP 403, retain that limitation accurately; do not mark those checks passed.

## Scope and workflow

- Work only on `feature/report-cards-r2.2`.
- Keep changes limited to the backfill inventory/classification and PostgreSQL test safety/coverage needed by these findings.
- Do not begin Piece 3, rebase, merge, open a PR, or run a tenant migration.
- Push the corrections and verification report, then stop for review.

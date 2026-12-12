# R2.2 Piece 2 - verification report

Code under test: commit `c6b6165` (B4 reconciliation correction). No implementation change was made for this report.

## Environment (no secrets)

- PostgreSQL 16, local disposable database `schoolos_test` (name contains `test`), timezone UTC. Variables used: `TEST_DATABASE_URL` (plus `DATABASE_URL`, `NODE_ENV=test`, `TZ=UTC`). Redis is not installed; the suite does not need it. No school database was touched.
- Each backfill test creates its own throwaway schema, applies every tenant migration older than `20261211090000_report_card_revisions`, seeds legacy cards, applies ONLY the expand migration, then runs the backfill with real `BEGIN`/`COMMIT`. The deferred pointer constraint triggers therefore fire at real commit. Schemas are dropped afterwards.

## 1. Populated-school PostgreSQL suite (run from `apps/api`)

`npx tsx --import ./tests/setup/env.ts --test --test-reporter=spec tests/report-cards/backfill.db.test.ts tests/report-cards/revision-integrity.db.test.ts`

Result: tests 38, suites 2, pass 38, fail 0, cancelled 0, skipped 0, todo 0 (16 backfill + 22 integrity).

## 2. The B4 regression test executes and is effective

- Executed (not skipped): `reconcile fails a published/sent B4 card even when a released revision and releasedRevisionId exist (a pointer never overrides B4)` - passed. It builds a published card with an `unpublishReason`, a valid released revision and `releasedRevisionId`; asserts `published_without_released_revision` count = 1; clears `unpublishReason`; asserts reconcile passes.
- Mutation check: with the pre-correction predicate temporarily restored, that test failed (pass 0, fail 1). The fix was restored afterwards (working tree clean before this report).
- The B4 backfill test `B4: any card with an unpublishReason becomes a draft revision, published or not...` passed: published, sent and generated B4 cards get a `draft` revision, no released pointer, no `releasedAt`/`releasedById`/`releaseId`, and no actions.

## 3. Non-DB commands

There are no non-database backfill tests: all backfill tests need PostgreSQL. Run instead:

- `npm run typecheck` (`tsc --noEmit`): exit 0, no errors.
- Build check: `npx tsc --outDir /tmp/claude-0/build-check` (the `npm run build` command, emitted outside the repo): exit 0; `report-card-backfill.js` emitted.
- Full suite `npm test` (`tsx --test`, `tests/**/*.test.ts`): tests 2290, pass 2290, fail 0, skipped 0.

## 4. Limits

`prisma validate` and the migrate drift check could not run locally (Prisma schema-engine download returns HTTP 403); CI must run them. No tenant migration was run anywhere. The R0.2 fail-closed gate remains unproven (see the Rollout section of `docs/backend/modules/report-cards.md`).

---

## Deep review follow-up (code commit `d1441fa4978e9d433715d7b57a96a5a77a12e936`)

Corrections: (1) both report-card DB test files and their cleanup now open the database only through `connectSafeTestDatabase`, which calls the exported `assertSafeDatabase` (database name must contain `test`) before any Pool, connection, schema or migration; (2) inventory classifies every non-null `unpublishReason` as B4 regardless of status or snapshot, reports `b4Backfillable`/`b4Unusable` and lists unusable B4 cards (`b4_snapshot_missing`/`b4_snapshot_invalid`); they are never inserted. While testing, a defect was found and fixed: the snapshot-validity predicate evaluated to NULL (not false) for NULL snapshots, so `NOT valid` was not true for them; it is now `coalesce(..., false)`.

Environment: PostgreSQL 16, disposable database `schoolos_test`, timezone UTC. No live school database and no tenant migration were used. 48 leftover `test_rc_*` schemas from earlier interrupted local runs were dropped from the disposable test database.

| Command (from `apps/api`) | Result |
|---|---|
| `npx tsx --import ./tests/setup/env.ts --test --test-reporter=spec tests/helpers/test-database-guard.test.ts tests/report-cards/backfill.db.test.ts tests/report-cards/revision-integrity.db.test.ts` | tests 44, pass 44, fail 0, skipped 0 (4 guard + 18 backfill + 22 integrity) |
| `TEST_DATABASE_URL=postgres://...:5432/schoolos` (unsafe name) with the two DB files | refused with `Refusing to run: the database name "schoolos" must contain the word "test"`; pass 0; no schema created |
| `npm run typecheck` | exit 0 |
| `npx tsc --outDir /tmp/claude-0/build-check` (build check) | exit 0 |
| `npm test` | tests 2296, pass 2296, fail 0, skipped 0 |

New tests: guard (unsafe names refused for every URL shape, safe names accepted, `connectSafeTestDatabase` refuses before connecting, and reaches the network only for a safe name); B4 precedence (draft/generated/published/sent B4 with NULL or malformed snapshots: inventory totals, anomaly count, unclassified reasons, no revision or pointer fabricated, reconcile count); published B4 with a NULL snapshot still fails reconcile despite a released revision and pointer. All earlier B1-B4, idempotency, pointer and B4-with-pointer tests are retained and pass.

Still blocked: `prisma validate` and the migrate drift check cannot run locally (schema-engine download returns HTTP 403); not marked passed. R0.2 remains unproven.

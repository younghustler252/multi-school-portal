# R5.2 S6.1: read-model persistence contract and evidence

> **Scope:** public-schema persistence only (Issue #182, assignment comment 8169613656). No metric readers, scheduler, worker, refresh execution, lease, API, UI, observability or load claim (S6.2 to S6.6). No tenant-schema change. Design source: `analytics-s6-materialized-read-model-design.md` sections 5 to 7.
> **Environment:** local development plus GitHub CI only; there is no deployed environment, so production role/grant, backup and topology checks remain "not applicable yet" (owner decision on #182, comment 8169570738).

## 1. What S6.1 adds

| Object | Purpose |
|---|---|
| `AnalyticsSchoolMetric` | One **current** value per school x metric x definition version (x persona for T-3). No history (A5). |
| `AnalyticsRefreshRun` | Aggregate summary of a refresh run: counts and closed reason codes only. Retained 30 days (purge is S6.3). |
| Enums `AnalyticsMetricRowStatus`, `AnalyticsFailureReason`, `AnalyticsRunTrigger`, `AnalyticsRunOutcome` | Closed vocabularies. `changed_during_request` is a request-time state and is deliberately not storable. |
| `modules/analytics/read-model/` | TypeScript mirrors of the vocabularies and the key pattern, plus `readModelStore(client)`, the only place that touches the delegates. No logic. |
| Migration `20261229120000_analytics_read_model_persistence` | Creates the above in the **public** schema. |
| `prisma/rollbacks/<migration>.down.sql` | Rollback, kept outside `prisma/migrations` so `migrate deploy` never runs it. |

Metric definitions stay in code (design D-S6-03); there is no definitions table. Tenants are keyed by `schoolId` only; no schema name is stored.

## 2. Stored fields (the approved set, nothing else)

`AnalyticsSchoolMetric`: `id`, `schoolId` (FK School, cascade), `metricKey`, `persona` (nullable, existing `Persona` enum), `definitionVersion`, `value` (non-negative integer; booleans are 0/1), `asOf`, `status` (`ok`/`last_attempt_failed`), `lastFailureReason` (closed enum), `lastAttemptAt`, `refreshRunId` (nullable FK, `ON DELETE SET NULL`), `createdAt`, `updatedAt`.

`AnalyticsRefreshRun`: `id`, `definitionVersion`, `trigger` (`schedule`/`operator`), `startedAt`, `finishedAt`, `outcome` (`complete`/`partial`/`aborted`), `candidateSchools`, `readSchools`, `notProvisionedSchools`, `unreadableSchools` plus five per-reason counts, `createdAt`. No school ids, schema names, per-school values, free text or raw database errors.

## 3. Constraints and indexes

| Name | Rule |
|---|---|
| `AnalyticsSchoolMetric_current_nopersona_key` (partial unique, `persona IS NULL`) | (`schoolId`, `metricKey`, `definitionVersion`) |
| `AnalyticsSchoolMetric_current_persona_key` (partial unique, `persona IS NOT NULL`) | (`schoolId`, `metricKey`, `definitionVersion`, `persona`). Two partial indexes instead of `NULLS NOT DISTINCT` so nothing needs PostgreSQL 15+. |
| `_schoolId_idx` | Per-school cleanup (A5: rows removed within 15 min of deactivation) and the FK cascade. The partial unique indexes cannot serve a `schoolId`-only predicate. |
| `_definitionVersion_metricKey_idx` | Platform read of one metric across schools. |
| `_refreshRunId_idx` | FK `SET NULL` when a run is purged. |
| `AnalyticsRefreshRun_startedAt_idx` | Retention purge and latest-run lookup. |
| CHECK `key_format` | `metricKey ~ '^[a-z][a-z0-9_]{0,63}$'` (registry identifiers, never ids or schema names; same pattern as `METRIC_KEY_PATTERN`). |
| CHECK `version`, `value`, `value_asof` | Version >= 1; value >= 0; `value` and `asOf` are both null or both set. |
| CHECK `status` | `ok` needs a value and no failure reason; `last_attempt_failed` needs a reason (a failed row may keep the last good value). |
| Run CHECKs | Counts >= 0; `finishedAt` is null exactly when `outcome` is null; `unreadableSchools` equals the sum of the five reasons; `read + unreadable + notProvisioned <= candidate` (`partition_chk`); and for `outcome = 'complete'` the same sum must **equal** `candidateSchools` (`complete_coverage_chk`), so a complete run cannot persist unaccounted candidates. Partial and aborted runs keep `<=` because unprocessed candidates may legitimately remain. |

The design's "replace only when the new `asOf` is newer" rule is a write-path rule (S6.3); S6.1 only proves in a test that `INSERT ... ON CONFLICT ... WHERE asOf < EXCLUDED.asOf` works on both partial indexes.

## 4. Import boundary (owner decision A2)

Only `modules/analytics/refresh/**` (S6.3) and `modules/analytics/platform-read/**` (S6.4), neither of which exists yet, may import `modules/analytics/read-model/` or name the Prisma delegates, models or tables. Inside the read-model directory the **only** exempt file is `read-model.persistence.ts` (the implementation that holds the two delegates); `read-model.constants.ts`, any new or nested file, and look-alike names are scanned like any other production file, and may not import the persistence file either. `tests/analytics/read-model-import-boundary.test.ts` scans all production code (`src`, minus committed generated clients, and `scripts`): relative, dynamic, `require` and re-export imports are resolved by path; delegate and raw-SQL table names are matched in code (comments ignored). It asserts the real tree is clean, that each prohibited path (school-realm routes and controller, tenant analytics export, container, tenant-aggregation, platform routes/use cases/repository) exists and is clean, and, as a self-test of the scanner, that the same code placed in each of those paths, in a new platform module, a billing module and a script is flagged, while look-alike directories (`refresh-helpers`, `refresh-x`, `platform-reader`, `read-model-extra`, `platform/refresh`) are not allowed. A further block of tests proves that a new, constants, index, nested or `.test`/`.impl`-named file under `read-model/` is flagged for delegates, raw table names and persistence imports, that the persistence file itself is not, and that the directory holds exactly the two known files.

## 5. Evidence (CI run on a throwaway branch, PostgreSQL 16, Prisma 7.10.1)

Throwaway workflow run RUN_ID on `diag/s6-1-client` (workflow not part of this PR), against the final head of this PR. **The rollback below is a disposable-database-only procedure that shows the migration is reversible in test. It is not a production rollback runbook and establishes no production rollback capability.**

- `prisma migrate deploy` applies all migrations including this one; `prisma migrate diff --from-config-datasource --to-schema prisma/public.prisma --exit-code` returns **0** (no drift) after apply and again after the rollback/re-apply cycle. `prisma validate` OK.
- **Up / down / up on the real public schema:** Analytics tables|enums|relations (incl. indexes) = 2|4|10 after up; `down.sql` -> 0|0|0, public table count 40 -> 38; after removing the `_prisma_migrations` row (`migrate resolve --rolled-back` refuses an applied migration with P3012), `migrate deploy` re-applies -> 2|4|10.
- Typecheck exit 0. `npm run check:db-budget`: committed 448 of 472, headroom 24, **unchanged**; the manifest is untouched.
- Read-model tests (static, boundary, database): TEST_COUNT tests, 0 failures. The database test also runs the migration and rollback in an isolated scratch schema, covers every constraint above in both accepting and rejecting directions (including a complete run with a missing candidate, rejected; and partial/aborted runs with unprocessed candidates, accepted), cascade and `SET NULL` behaviour, and confirms nothing named `Analytics*` exists outside `public`.
- No tenant change: no file under `prisma/tenant*` is modified; a static test also checks every migration statement touches only the two new tables, their enums, and FKs to `School`.
- Committed client: regenerated with the CI toolchain (only six files under `src/generated/public` change); the CI "Committed Prisma clients are up to date" step guards it.

### Query plans

Disposable scratch schema, 120 schools (the approved synthetic test target), 840 metric rows (T-1, T-2, T-4 and its input plain, T-3 by three personas), 2,880 run rows, `ANALYZE`d, natural plans (no planner overrides). Plan shape and index usability only; **not a performance or capacity claim** (S6.6).

| Pattern | Plan |
|---|---|
| Lookup school x metric x version | Index Scan `current_nopersona_key`, 3 buffers |
| Same with persona | Index Scan `current_persona_key`, 3 buffers |
| Conditional upsert, plain and persona | Arbiter `current_nopersona_key` / `current_persona_key`; stale write updates 0 rows |
| One metric across schools | Bitmap scan on `definitionVersion_metricKey_idx` (120 rows) |
| All rows of current version | Seq Scan (all rows qualify; correct choice) |
| Per-school cleanup | Bitmap scan on `schoolId_idx` |
| Cleanup of non-candidate schools (anti-join with `School`) | Hash anti join, two seq scans (small tables) |
| Latest run | Index Scan Backward on `startedAt_idx` |
| 30-day purge | Seq Scan: the fixture spaces runs one hour apart, so 2,161 of 2,880 rows qualify and the planner rightly scans. Index usability for the purge is asserted separately with `enable_seqscan = off`. A realistic 15-minute spacing was **not** measured. |

Tables are small (424 kB and 640 kB total); sizes beyond 120 schools were not measured.

## 6. Not verifiable here, and risks

- No deployed environment: production roles, grants and A4 (no non-application principal reads the table) cannot be checked; they apply when a deployment exists. S6.1 adds no grant or role change.
- Prisma cannot run a down migration. The rollback is a SQL file plus a manual `_prisma_migrations` row delete; it destroys derived rows only. Rollback evidence is on a disposable database, not an existing populated one.
- School release is a soft delete (row kept, schema dropped), so the FK cascade does not remove aggregate rows on release; the S6.3 refresh must delete rows of schools that stop being candidates (plan above) within 15 minutes.
- Lease fields, retention purge and the stored-vocabulary mapping from the aggregator's `changed_during_request` belong to S6.3 and need a later additive migration (lease columns) and mapping.
- The upsert, purge and cleanup statements are exercised only in tests and plan scripts; no repository code exists yet.
- PostgreSQL 16 in CI; the production version is unknown. The migration uses nothing newer than PostgreSQL 13 (`gen_random_uuid` appears only in tests).

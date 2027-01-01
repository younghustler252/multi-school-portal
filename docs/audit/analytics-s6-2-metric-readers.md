# R5.2 S6.2: T-1..T-4 metric definitions and per-school readers (evidence and design notes)

> **Scope:** Issue #207. Definitions in code and one pure per-school reader function. No persistence write, no use of `readModelStore`, no worker, scheduler, refresh, retry, lease, upsert, retention, endpoint, observability, load claim, schema/migration/client change or tenant change. T-5, T-6 and P-1..P-11 are not touched.
> **Status of evidence:** synthetic correctness only. Nothing here is a capacity, load or D15 result; D15 remains NOT PASSED, S5 BLOCKED, S6.6 outstanding.

## 1. What was added

| File | Role |
|---|---|
| `apps/api/src/modules/analytics/school-metrics/school-metric.definitions.ts` | Definitions, versions, predicates, fixed persona set, T-4 thresholds |
| `.../school-metric.readings.ts` | The only output shape, run-time guard `validateReadings`, compile-time numbers-only guard, pure `toMetricValues` mapping to the S6.1 storable shape |
| `.../school-metric.readers.ts` | `readSchoolMetrics(session)` |
| `apps/api/tests/analytics/school-metrics.{unit,db}.test.ts`, `school-metrics.helpers.ts` | Tests |

Nothing imports these modules yet (a test asserts it): S6.3 will.

## 2. Definitions and versions

| Id | Key(s) | Predicate | Version |
|---|---|---|---|
| T-1 | `active_students` | `ACTIVE_STUDENT_WHERE` itself (`isActive = true AND graduatedAt IS NULL`) | 1 |
| T-2 | `active_staff` | `isActive = true AND deletedAt IS NULL` | 1 |
| T-3 | `active_memberships` (dimension persona) | `Membership.status = active`, grouped by persona; rows, not people | 1 |
| T-4 | `has_data` (boolean as 0/1) plus `has_data_students`, `has_data_staff`, `has_data_payments` | `students > 0 OR staff > 1 OR payments > 0`, strict, on **total** rows | 1 |

Keys satisfy the S6.1 CHECK pattern (asserted in tests against `METRIC_KEY_PATTERN`); versions are whole numbers >= 1. **Versioning guard:** each definition has a descriptor string; a test pins a fingerprint of `key|version|descriptor`, so changing a predicate (including `ACTIVE_STUDENT_WHERE`) without bumping the version and the pin fails the build. Versions are per metric and never mixed.

## 3. S2 and canonical-predicate compatibility

| Item | Compatibility | Note |
|---|---|---|
| T-1 | Identical to the canonical rule (same constant, pinned by a test) | |
| T-2 | **Differs on purpose** from the plan-limit staff meter and `SchoolTenantRepository.activeCounts` (those filter `isActive` only). It follows the R5.1 analytics rule (`analytics-read.repository.impl.ts`), as the preparation document (T-2) requires. Pinned by a test. | A soft-deleted active staff row is excluded here and included there. |
| T-4 | Same semantics as `SchoolTenantRepository.hasData`: total students, total staff, total payments, no status filter. Pinned by a test. | So `has_data_students` can exceed `active_students` (a graduate or inactive student still counts toward hasData). |
| T-3 | New query; no earlier canonical reader | |
| Reader abstraction | Uses the existing S2 `TenantReadSession` (one READ ONLY transaction, database-side statement timeout, schema chosen by the platform from a School record). No S2 file was modified. | |
| Divergence from S2 aggregator contract | The aggregator's `TenantReadSpec.read` returns `Record<K, number>` (numbers only). T-3 (persona) and the T-4 boolean do not fit a flat numeric record, so `readSchoolMetrics` returns the structured, validated `SchoolMetricReadings`. S6.3 will adapt it (flatten with `toMetricValues`) when it wires the refresh; S2 behaviour is unchanged. | |

The reader does **not** import the S6.1 `read-model` directory (owner decision A2 and the tightened scanner forbid it); the S6.1 vocabularies and key rule are checked against the S6.2 definitions in tests instead.

## 4. Properties and where they are tested

| Property | Mechanism | Test |
|---|---|---|
| Numbers-only output | Output type has only numbers, booleans and the three fixed persona keys; compile-time leaf guard; run-time `validateReadings` rebuilds a frozen copy field by field | Negative cases: school id, schema name, row object, array, name, date, raw error text, extra/missing/raw persona key, NaN, Infinity, negative, fraction, bigint, boolean-as-count, inconsistent hasData; real read with sentinel names/ids/emails in the rows never leaks them |
| Tenant isolation | Takes only the session; no schema name, id or client parameter (`readSchoolMetrics.length === 1`); source scan bans tenant context, pools, Prisma client, schema names | DB: four schemas read concurrently each return their own numbers; mutating school B (with sentinel names) does not change A |
| Read-only | Only `count` and `groupBy`; a fake that rejects any other statement; source scan bans writes and raw SQL | DB: `transaction_read_only = on`, an `INSERT` in the same path is refused, tenant row counts and public `AnalyticsSchoolMetric`/`AnalyticsRefreshRun` counts are unchanged |
| No public read-model use | No import of the read-model layer or names of its tables/delegates (also covered by the S6.1 boundary scan over the whole tree) | Static and boundary tests |
| T-3 completeness | Always STAFF, STUDENT, GUARDIAN in fixed order, zeros included | Unit and DB |
| Unknown persona | Rejects with `SchoolMetricReadError("unknown_persona")`, fixed text, raw value absent from message, JSON and stack | Unit |
| No inferred zeros | A failing statement rejects the whole read with the original error; non-integer, negative, NaN, bigint or unsafe counts reject with `invalid_count` | Unit (each statement failing, timeout, missing column) and DB (dropped `Payment` table gives `TenantReadFailure("schema_error")`, never a zero result) |
| T-4 strict thresholds | `deriveHasData`, staff exactly 1 false and exactly 2 true | Truth table of 36 combinations plus DB schemas B (staff 1), C (staff 2), D |

## 5. PostgreSQL reconciliation (CI, run on the exact head)

PostgreSQL 16.16 (CI service container, `postgres:16`). Four disposable tenant schemas created with the real tenant migrations, plus a fifth used for the failure case, all dropped afterwards. Each reader result is compared with **independent direct SQL counts** over the same schema and with the counts implied by the seeding parameters, using strict equality on integers.

| School | Students (active / inactive / graduated / inactive+graduated) | Staff (active / inactive / active+deleted / inactive+deleted) | Memberships (STAFF a/s/r, STUDENT a/s/r, GUARDIAN a/s/r) | Payments | Purpose |
|---|---|---|---|---|---|
| A | 40 / 15 / 12 / 8 (75) | 20 / 6 / 4 / 2 (32) | 18/3/2, 40/0/5, 30/4/0 (102) | 9 | every status combination, uneven personas |
| B | 0 | 1 | STAFF 1 | 0 | new school: staff exactly 1, hasData false |
| C | 0 | 2 | STAFF 2 | 0 | staff exactly 2, hasData true |
| D | 0 / 0 / 0 / 3 (3) | 0 / 0 / 0 / 1 (1) | STUDENT removed 3 | 1 | no active people but rows exist: T-1 = T-2 = 0, hasData true |

Seeding uses `generate_series` inserts (the fixture sizes are tiny on purpose: this proves predicates, not scale). The CI log lines `[s6.2] PostgreSQL:` and `[s6.2] fixture sizes:` record the version and sizes.

**Commands:** `npm ci`, `npm run prisma:generate -w apps/api`, `git diff --exit-code -- apps/api/src/generated`, `npm run prisma:migrate:deploy:public -w apps/api`, `npm run typecheck -w apps/api`, `npm run check:db-budget -w apps/api`, `npm test -w apps/api` (CI `api` job). Locally the two read-model test files without a database run with `cd apps/api && npx --no-install tsx --import ./tests/setup/env.ts --test tests/analytics/school-metrics.unit.test.ts`.

**Counts:** `school-metrics.unit.test.ts` 40 tests; `school-metrics.db.test.ts` 12 tests (all in the CI api job, none skipped). Full-suite totals and links are in the PR.

## 6. No schema, client, budget or tenant change

No change under `apps/api/prisma`, `apps/api/src/generated`, `db-connection-budget.json`, CI workflow, routes or container. `npm run check:db-budget` is expected and observed unchanged (448 of 472).

## 7. Limitations and risks

- The reader's statements run sequentially in one READ ONLY transaction at the default (READ COMMITTED) isolation, so T-1..T-4 are not a single point-in-time snapshot across statements; S6.3 stores `asOf` as the read time. The T-4 boolean is always consistent with its own three stored inputs (enforced by the guard).
- The reader issues six statements per school; their cost at scale is **not measured** (S6.6). Tables here have at most 102 rows.
- An unknown persona cannot occur through the PostgreSQL enum; it is covered by unit tests with a fake session only. A Prisma enum-deserialisation error from a client/schema mismatch would arrive as a raw error, which S6.3 must map to the closed failure vocabulary (it must not store or log the text).
- Definitions carry a version per metric, while an S6.1 refresh run stores a single `definitionVersion`. S6.3 must decide how a run records a multi-metric version set (today every version is 1).
- Booleans are stored as 0/1 by `toMetricValues`; the S6.1 check allows any non-negative integer, so S6.3 and S6.4 must treat `has_data` as 0/1.
- Only what ran in CI is claimed; nothing was run against a deployed environment or real school data.

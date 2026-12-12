# R0.6: bounded, idempotent all-school job orchestration

Status: **design and plan (written before implementation)**. Issue #111. Builds on R0.5 (bounded tenant pools, PR #102) and R0.7 (worker start-up/shutdown, PR #107). Neither is reopened.

Nothing here claims load readiness. Sections 6 and 8 say exactly what will be measured and what has been.

## 1. Current state (verified on `refactor/modules` @ cb57f30)

The source finding (PR #98) is **confirmed by reading the code**, not by load testing.

| Sweep | Queue / cadence | Retry | Schools source | Per school | Side effects (per school) |
|---|---|---|---|---|---|
| automation | `automation`, every 5 min (`*/5 * * * *`, Lagos) | none (default 1) | `schoolRepository.findMany({isActive, schemaProvisionedAt != null})`, **all rows in memory** | `for` loop, one school at a time, inside `TenantContext.run` | creates default rules, requeues stale messages, claims due rules (atomic compare-and-set of `nextRunAt`), runs them (messages), audit on crash |
| audit-outbox | `audit-outbox`, every 60 s (`every`) | none (`attempts: 1`) | same `findMany`, all in memory | `for` loop, `drainCurrentSchool` (max 50 batches of 200) | copies outbox rows to the public audit log; at-least-once, idempotent by row id; rows claimed with `FOR UPDATE SKIP LOCKED` + 2 min lease |
| ledger-integrity | `ledger-integrity`, nightly 02:30 Lagos | `attempts: 2` | same `findMany`, all in memory | `for` loop, read-only checks | **one `finance.integrity.failed` audit entry per failing school**, with a fresh random id each time (so a replay duplicates it) |

Common to all three: one BullMQ job = one whole sweep; worker `concurrency: 1`; a failing school is caught and recorded (isolation already exists) but a **slow** school delays every school after it, and the whole list is loaded at once. Tenant context is set per school with `TenantContext.run({ tenantSchema, schoolId })`; tenant data is reached only through `getTenantClient()`, which resolves the pool from that context.

Same pattern, **not touched by this PR** (follow-up candidates, listed so the scope decision is visible): event-reminders, recurring-expenses, school-lifecycle, term-lifecycle, billing, payment-reconciliation, webhook-retry (several use the same unbounded `findMany`).

Eligibility today (must stay identical): `isActive = true`, `schemaProvisionedAt IS NOT NULL`, `schemaName IS NOT NULL`. The school repository does not hide soft-deleted rows, so the new query does not either (changing that would be a behaviour change).

Current metrics: one `console.log`/Sentry message at the end with counts; no per-school duration, no occurrence id, no lag, no cursor.

## 2. Findings that shape the design

1. **R0.5 already bounds database connections**: at most `maxTenantPools = 16` pools x 5 connections per worker process (manifest: worker `processBudget` 104). Fan-out cannot exceed that; excess work waits in the pool manager's FIFO and fails with the retryable `TENANT_POOL_CAPACITY` after 5 s. So the question for R0.6 is **fairness and starvation**, not connection safety: how many pools may the three sweeps hold at once so the other tenant jobs (notification 5, provisioning 2, eleven others at 1 = 18 possible concurrent jobs) are not squeezed out.
2. **Each unit of per-school work is already replay-safe** (section 3), except the ledger audit entry, which needs a deterministic id.
3. **No sweep enqueues per-school jobs today**, and the roadmap forbids more workers, higher concurrency, or a new queue system without evidence.

## 3. Recovery model (why no checkpoint table or migration)

A checkpoint table is needed only if replaying a unit of work is unsafe or too expensive. Here:

| Sweep | Replaying a school is... | Why |
|---|---|---|
| automation | safe | rule runs are claimed first by an atomic compare-and-set on `nextRunAt`; a second run finds nothing due. A crash after the claim and before the run loses that one run (existing at-most-once behaviour, unchanged) |
| audit-outbox | safe | rows are claimed with a lease; insert into the public log skips existing ids; delete only the claimed rows |
| ledger-integrity | safe **after one change** | checks are read-only; the audit entry gets a deterministic id derived from the occurrence and school, and is written idempotently, so a replay or a retry cannot duplicate it |

So recovery is **"replay the page"**, with a cheap Redis-side cursor to avoid redoing finished pages:

* The cursor (`{ occurrenceId, after: lastSchoolId, counts }`) is stored with BullMQ `job.updateProgress(...)` **only after every school of a page has finished** (never before). A crash can therefore replay at most one page and can never mark work done that was not done. Nothing is "enqueued", so there is no checkpoint/enqueue split to get wrong.
* A retry or a stalled-job redelivery of the same job reads `job.progress` and resumes after the cursor. A new occurrence (new scheduler tick = new job id) starts from the beginning, which is correct for a recurring sweep.

## 4. Design

```
scheduler tick (unchanged cadence)  ->  one BullMQ job = one sweep OCCURRENCE (job id is stable across retries)
   -> runSchoolSweep()
        page loop: schoolRepository.findSweepPage({ after, limit: pageSize })   keyset, ORDER BY id, select id/name/schemaName only
          -> for each school in the page, at most K at a time (shared process-wide SweepGate):
               TenantContext.run(school) -> per-school work (the existing use-case code, unchanged logic)
               failure is caught, counted, recorded; the other schools carry on
          -> page finished -> job.updateProgress(cursor) -> backpressure check -> next page
```

* **Keyset pagination.** `WHERE <same eligibility> AND id > :after ORDER BY id ASC LIMIT :pageSize`, primary-key ordered, only three columns. At most `pageSize` (default 50) schools are in memory.
* **Bounded concurrency.** One process-wide `SweepGate` with capacity **K** shared by all sweeps in the worker process, so automation + audit-outbox + ledger running together can never hold more than K tenant pools. Derivation (documented and enforced by a test against `config/db-connection-budget.json`):
  * hard ceiling `maxTenantPools = 16` (R0.5, unchanged);
  * sweeps may use at most half the pools, **K <= floor(maxTenantPools / 2) = 8**, leaving at least 8 for the 15 other possible concurrent jobs;
  * default **K = 4** (a quarter), setting `WORKER_SWEEP_TENANT_CONCURRENCY`; startup fails if it exceeds the ceiling.
  * Pool size, `maxTenantPools`, worker concurrency, worker inventory and the manifest are **not changed**.
* **Backpressure.** Before dispatching each school the sweep checks the pool manager snapshot: if requests are waiting for a pool slot or for a connection, it does not start more work and waits (bounded, with backoff) until pressure clears or a maximum wait passes (then it proceeds with one school at a time, so it always makes progress). Because only one page is in flight and nothing is enqueued, a sweep cannot flood Redis by construction.
* **Idempotency keys.** `occurrenceId` = the BullMQ job id (stable across retries and redelivery; duplicate scheduler ticks cannot create two jobs for one slot, and an overlapping slot waits behind the running one because worker concurrency stays 1). Per-school key = `<sweep>:<occurrenceId>:<schoolId>`. It is used as the deterministic audit id for the ledger finding and appears in every log line.
* **Tenant isolation.** The sweep passes `{ tenantSchema, schoolId }` from the school row to `TenantContext.run` and the per-school function receives only that school. A negative test proves a school A job cannot read school B data and that context does not leak between concurrent schools.
* **Shutdown (R0.7 interplay).** When the registry stops accepting work, the sweep stops starting new schools, lets the running ones finish, stores the cursor, and the job fails with `SweepInterruptedError` so it is **retried from the cursor** (ledger has `attempts: 2`; automation and audit-outbox are covered by their next tick, 5 min and 60 s, because every unit is replay-safe). Nothing is lost silently and no job is marked complete when it was interrupted.
* **Operational signals** (one structured log line per sweep, also the job's return value, so Bull Board shows it): sweep, occurrence id, attempt, queue lag (`processedOn - timestamp`), pages, schools discovered / completed / failed, per-school duration (avg, p95, max), cursor, terminal outcome (`completed` / `completed_with_failures` / `interrupted`), pressure waits. Failures carry the school id and a truncated message, never tenant data.

## 5. Out of scope (stated so the PR stays focused)

No new queues or workers, no change to any concurrency, pool size, cadence, retry policy or business rule, no migration, no checkpoint table, no change to the other sweeps listed in section 1.

## 6. Test plan (real PostgreSQL + Redis)

| Acceptance criterion | Evidence (planned) |
|---|---|
| keyset pagination, bounded memory | page boundaries, empty set, exactly-pageSize set, schools added/removed mid-sweep |
| failed school does not block others | one school throws/hangs; the rest complete; failure recorded and retryable |
| duplicate tick / replay / duplicate delivery | same occurrence run twice: no duplicate audit entry, no duplicate message, no second rule run |
| restart / interruption resumes | interrupt after page N; retry resumes after the cursor; crash between page work and cursor write replays one page safely |
| bounded concurrency | observed peak concurrent schools <= K with the three sweeps overlapping; observed tenant pools <= `maxTenantPools` |
| tenant isolation | negative cross-tenant tests |
| backpressure | simulated pool pressure delays dispatch, always makes progress |
| config tied to the budget | test reads the manifest and fails if the default K or page size breaks the derivation |

## 7. Load test (to be measured, not assumed)

Representative profile: N provisioned schools, each its own schema in a real PostgreSQL, real Redis, the real worker code path. N, per-school work, service window and measured results (duration, peak concurrent schools, peak pools and connections from `pg_stat_activity`, comparison with the sequential baseline on the same data, other-queue latency during the sweep) will be filled in here and in the PR once measured. Sandbox numbers are a representative profile, **not** production capacity.

## 8. Results

_To be completed with the implementation (section 7 and the acceptance-criteria table in the PR)._

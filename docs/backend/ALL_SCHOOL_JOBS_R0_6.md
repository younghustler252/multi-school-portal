# R0.6: bounded, idempotent all-school job orchestration

Status: **implemented; review corrections applied (PR #112, second review pass)**. Sections 3, 4, 6, 7 and 8 describe what is built and measured. Issue #111. Builds on R0.5 (bounded tenant pools, PR #102) and R0.7 (worker start-up/shutdown, PR #107). Neither is reopened.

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

So recovery is **"replay what is not done"**, with a cheap Redis-side checkpoint so finished work is not redone:

* The checkpoint lives in BullMQ `job.progress` and is `{ sweep, occurrenceId, after, pending }`: `after` is the keyset cursor, `pending` is the list of schools (id, name, schema) that were tried and **not done** and are still owed a retry. It is written in **one** `updateProgress` call per page, after every school of that page has finished, so the cursor and the pending list can never disagree.
* **The cursor never skips a failed school (review finding 1).** A school that throws is added to `pending` in the same write that moves the cursor past its page. `pending` is retried first, before any new page, on the next attempt of the same job; a school that succeeds leaves `pending` immediately (persisted), so successful work is never replayed. A school that still fails stays pending.
* **A sweep with schools not done is not "completed".** The runner reports outcome `incomplete` (renamed from `completed_with_failures`); the worker logs and reports the summary first and then throws `SweepIncompleteError`, so BullMQ records the job as **failed** and (where the queue allows another attempt) retries the same job with its checkpoint. Interrupted by shutdown is the same, with outcome `interrupted`.
* **Bounded checkpoint.** `pending` holds at most `MAX_PENDING_SCHOOLS = 100` entries. If more than that fail (systemic fault: database down, schema migration broken) the sweep stops, does not persist the page that would overflow it (the durable cursor stays at the last page whose failures fit, so that page is replayed, which is safe), and ends `incomplete` with `circuitBroken: true`. Redis never receives an unbounded list.
* A checkpoint written before this change (no `pending`) is read as an empty pending list.
* A new occurrence (new scheduler tick = new job id) starts from the beginning, which is correct for a recurring sweep.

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
* **Retry policy (review finding 2): unchanged, and described truthfully.** R0.6 does not change any queue's `attempts` or cadence. What each queue really does with a failed job (pinned by `tests/infrastructure/sweep-queue-policy.test.ts`, which reads what the queue modules register):

  | Queue | `attempts` | A sweep left `incomplete` / `interrupted` | Who recovers the not-done schools |
  |---|---|---|---|
  | automation (every 5 min) | default (1) | job FAILS, **no retry** | the next tick starts a new occurrence over all schools (rule runs are claimed atomically, so already-run rules are not repeated) |
  | audit-outbox (every 60 s) | 1 | job FAILS, **no retry** | the next tick (outbox rows stay claimable after their 2 min lease; delivery is idempotent) |
  | ledger-integrity (nightly 02:30 Lagos) | 2 | job FAILS, **retried once as the same occurrence**: attempt 2 runs only `pending` plus the schools after the cursor | the retry; if it also fails, the next night |

  A job that BullMQ redelivers because its worker stopped (stalled-job recovery, `maxStalledCount` 1) is the same job with the same `job.progress`, so it resumes from the checkpoint whatever the queue's `attempts`. Worker log lines read `job.opts.attempts` and say which of these applies ("attempt N of M will resume this occurrence from its checkpoint" or "it will not be retried; the next scheduled run starts a new occurrence"); no comment or log promises a same-occurrence retry the queue does not give. Whether automation and audit-outbox should get a retry is a product decision for a separate change; it is listed in section 5.
* **Shutdown (R0.7 interplay).** When the registry stops accepting work, the sweep stops starting new schools, lets the running ones finish, writes the checkpoint (cursor and pending), and the job fails with `SweepInterruptedError`. Whether that occurrence is resumed by a retry or by the next tick is the table above; nothing is lost silently and no interrupted job is marked complete.
* **Operational signals** (one structured log line per sweep, also the job's return value, so Bull Board shows it): sweep, occurrence id, attempt, queue lag (`processedOn - timestamp`), pages, schools discovered / completed / failed, per-school duration (avg, p95, max), cursor, terminal outcome (`completed` / `incomplete` / `interrupted`), pending and resumed-pending counts, whether the checkpoint circuit tripped, pressure waits. Failures carry the school id and a truncated message, never tenant data.

## 5. Out of scope (stated so the PR stays focused)

No new queues or workers, no change to any concurrency, pool size, cadence, retry policy (`attempts`) or business rule (giving automation or audit-outbox a retry is a possible follow-up needing its own approval), no migration, no checkpoint table, no change to the other sweeps listed in section 1.

## 6. Acceptance criteria and evidence

Run: `cd apps/api && TEST_DATABASE_URL=postgresql://.../<name containing "test"> npm test` (PostgreSQL 16 and Redis 7, as provided by `.github/workflows/ci.yml`; the glob `tests/**/*.test.ts` includes the new files, and in CI a missing `TEST_DATABASE_URL` fails `school-sweep.db.test.ts` instead of skipping it).

| Acceptance criterion | Evidence |
|---|---|
| keyset pagination, bounded memory | `school-sweep.test.ts` (fake source: page boundaries, empty, exactly-pageSize, change mid-sweep); `school-sweep.db.test.ts` "real keyset query" (3 tests: the real `findSweepPage` on PostgreSQL, eligibility, exclusive `after`, equivalence with the old `findMany`, school added/switched off mid-walk) |
| a failed school does not block others | unit + db: the others complete, the failure is recorded |
| **a failed school is never skipped (finding 1)** | unit: cursor and `pending` saved in ONE write; property test over 25 random seeds (no school is ever both past the cursor and not done); retry runs only `pending` first; a still-failing school stays pending; >100 failures trip the circuit and the durable cursor does not pass them; worker fails the job on `incomplete`. db: real BullMQ job, real ledger processor, one school whose schema does not exist yet: attempt 1 FAILS, the checkpoint in Redis keeps the school, attempt 2 (the queue's real `attempts: 2`) runs only that school and completes. Mutation check: removing the `pending.set` line fails 9 tests |
| **retry policy is real and truthfully described (finding 2)** | `sweep-queue-policy.test.ts` pins `attempts` and cadence of all three queues as registered and that no worker/queue comment claims an unavailable retry; unit tests of the worker log text against the real policy; db: `attempts: 1` shutdown-interrupted job FAILS, is not retried, and the next occurrence walks all schools |
| duplicate tick / replay / duplicate delivery | db: ledger audit entry written once per occurrence and school (a new occurrence writes a new one); automation crash recorded once; audit-outbox replay delivers nothing twice |
| restart / interruption resumes | db: shutdown during attempt 1 (real BullMQ, queue `attempts: 2`), attempt 2 resumes after the saved cursor and runs only the remaining schools |
| bounded concurrency | db "overlap of the three sweeps": all three real processors at once over the same schools; peak schools <= K, the gate really queued, tenant pools <= `maxTenantPools`, `pg_stat_activity` connections inside the R0.5 worst case. Section 8 repeats it at 40 schools |
| tenant isolation | db: the sweeps read only their own schema (audit-outbox rows stay with their school), and 30 concurrent school runs always see their own `current_schema()` with no context left behind |
| backpressure | unit: simulated pool pressure delays dispatch and always makes progress |
| config tied to the budget | unit: manifest-derived K and page-size checks; `npm run check:db-budget` unchanged and passing |

## 7. Load test

Reproduce: `cd apps/api && TEST_DATABASE_URL=postgresql://.../<test db> npm run load:sweep` (`SWEEP_LOAD_SCHOOLS=40`, `SWEEP_LOAD_REPEATS=3`, `SWEEP_LOAD_HEAVY_MS=100`, `SWEEP_LOAD_STUCK_MS=6000` are the defaults). Raw numbers: `docs/backend/evidence/r0.6-sweep-load-test.json`. The script builds N real tenant schemas, then runs the same per-school function (the real ledger-integrity check) two ways: the **pre-R0.6 loop** (all schools in memory, one after the other) and the **R0.6 runner** (keyset pages of 50, shared gate K = 4). A real BullMQ worker (concurrency 1) runs a probe job every 100 ms that does one tenant query; its enqueue-to-finish time is the other-queue latency. Profiles: **light** (the check as is), **heavy** (each school also holds its own tenant connection for 100 ms with `pg_sleep`, standing in for a school with real data), **one stuck** (as heavy, but school 21 of 40 holds its connection for 6 s). Light and heavy: 3 repeats each (median shown), one stuck: 1 run. One bounded warm-up run precedes measuring.

## 8. Results (sandbox, 40 schools; not production capacity)

Machine: 2 vCPU Intel Xeon 2.3 GHz, 7.8 GB RAM, Linux 6.18, Node 22.23, PostgreSQL 16.15, Redis 7.0.15, all on one host. Settings: K = 4, page size 50, `maxTenantPools` 10 (the test environment; the worker manifest is 16). Schools take 13.5 s to build (about 0.34 s each).

| Profile | Mode | Duration median (min-max) | Time to last healthy school | Peak schools at once | Peak tenant pools | Peak PG tenant / public connections | Probe p95 / max (idle p95 57, max 145) |
|---|---|---|---|---|---|---|---|
| light | pre-R0.6 sequential | 953 ms (893-1048) | 953 ms | 1 | 10 | 11 / 1 | 8 / 8 ms |
| light | bounded K=4 | 658 ms (558-663) | 658 ms | 4 | 10 | 11 / 1 | 34 / 34 ms |
| heavy | pre-R0.6 sequential | 4882 ms (4824-4965) | 4882 ms | 1 | 10 | 11 / 1 | 3 / 12 ms |
| heavy | bounded K=4 | 1435 ms (1405-1530) | 1435 ms | 4 | 10 | 11 / 1 | 13 / 13 ms |
| one stuck (6 s) | pre-R0.6 sequential | 10776 ms | 10776 ms (waits behind the stuck school) | 1 | 10 | 11 / 1 | 3 / 5 ms |
| one stuck (6 s) | bounded K=4 | 6663 ms | **1712 ms** | 4 | 10 | 11 / 1 | 5 / 7 ms |

What it shows, and what it does not:

* **Faster with the bound.** 1.4x (light), 3.4x (heavy), and with one stuck school every other school is finished after 1.7 s instead of 10.8 s, because a stuck school holds one of K slots instead of the whole sweep.
* **Resources stay bounded.** Peak concurrent schools equal K (4), never more. Tenant pools are at `maxTenantPools` (10) in BOTH modes with 40 schools: the pool ceiling is R0.5's and is unchanged; R0.6 does not raise it and does not lower it. PostgreSQL connections from the process peaked at 11 tenant + 1 public in both modes. Peak RSS 806-825 MB and heap 543-562 MB were the same in both modes (dominated by the 40 loaded Prisma clients, not by the sweep); event-loop delay p99 6-10 ms, max under 15 ms in all runs.
* **Other-queue latency.** The probe stays in the tens of milliseconds in every profile. In the **light** profile bounded was measurably worse (p95 34 ms against 8 ms sequential; idle p95 was 57 ms in a noisy 3 s sample), because four schools contend for pool slots and CPU on a 2-vCPU host. It stayed far below any job timescale here (these queues run in seconds to minutes), but it is a real, small cost of concurrency and is reported rather than hidden.
* **Not shown.** 40 schools on one 2-vCPU host with an empty ledger: no claim about production school counts, data volumes, the 16-pool worker manifest, or a shared database under real tenant traffic. The "heavy" and "stuck" work is simulated with real `pg_sleep` waits. Production sizing (and whether K = 4 is right) needs a run on a production-like data set; until then K stays the conservative quarter of the pool ceiling described in section 4.

# R0.6: bounded, idempotent all-school job orchestration

Status: **implemented; review corrections applied (PR #112, third pass: the two re-review points on the backpressure fallback and on fairness evidence)**. Sections 3, 4, 6, 7 and 8 describe what is built and measured. Issue #111. Builds on R0.5 (bounded tenant pools, PR #102) and R0.7 (worker start-up/shutdown, PR #107). Neither is reopened.

Nothing here claims load readiness. Sections 6 and 8 say exactly what will be measured and what has been.

## 1. R0.6 baseline state (verified on `refactor/modules` @ cb57f30)

This section records the three all-school sweeps and worker inventory measured for the R0.6 baseline. It is historical baseline context, not a description of the post-R4.1.2F worker inventory.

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

1. **R0.5 already bounds database connections**: at most `maxTenantPools = 16` pools x 5 connections per worker process (manifest: worker `processBudget` 104). Fan-out cannot exceed that; excess work waits in the pool manager's FIFO and fails with the retryable `TENANT_POOL_CAPACITY` after 5 s. So the question for R0.6 is **fairness and starvation**, not connection safety: how many pools may the three sweeps hold at once so the other tenant jobs are not squeezed out.

   **The worker can run 18 jobs at once**: notification 5, provisioning 2, and eleven queues at 1 (5 + 2 + 11). **Three of those eleven are the sweeps themselves**, so **15 are not sweeps**. Provisioning's 2 build schemas through their own plain pools (R0.5 `extraConnections`), outside the managed tenant pools, so at most **13 non-sweep jobs** (notification 5 + eight queues at 1) can want a managed tenant pool at the same moment. This is the number the fairness question is about (an earlier draft said 15 in section 4 and 18 here: 18 counts every job, 15 every non-sweep job, 13 the non-sweep jobs that use managed pools). `school-sweep.test.ts` ("the arithmetic in the design document ...") reads these numbers from the worker files, so they cannot drift from the code.

   > **Update (R4.1.2E integration, #225).** `auth-welcome` adds one job at concurrency 1 that uses only the public database and takes no tenant pool. The number of jobs that can want a managed tenant pool is unchanged by it.

   > **Update (analytics integration, #218).** The analytics refresh added one worker at concurrency 1, so the current figures are 19 jobs at once, 16 that are not sweeps and 14 that can want a managed tenant pool. The competing-jobs test now includes it. The measured results further down were recorded with 13 competing jobs and were not re-recorded. The refresh is not one of the three R0.6 sweeps: it does not pass through the sweep gate and has its own database lease, reading one school at a time.

   > **Update (R4.1.2F integration, #225).** The invitation-reconciliation worker adds one sweep at concurrency 1: 20 jobs at once by this document's count, 4 of them sweeps and 16 not, of which 14 can want a managed tenant pool. The R0.6 measurements cover only the three original sweeps.
2. **Each unit of per-school work is already replay-safe** (section 3), except the ledger audit entry, which needs a deterministic id.
3. **The three R0.6 all-school sweeps do not enqueue per-school jobs.** The R0.6 design did not add queues or workers for those sweeps. The separately approved R4.1.2F invitation-reconciliation recovery process adds its own dedicated queue and worker; that later addition does not alter the historical R0.6 measurements.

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
  * sweeps may use at most half the pools, **K <= floor(maxTenantPools / 2) = 8**, leaving at least 8 pools for the non-sweep jobs. That is a ceiling on the sweeps' share, **not** a promise that all 13 non-sweep jobs that can want a managed pool each have one at every instant: at the default K = 4 the worst case is 13 + 4 = 17 pools wanted against 16. It works because a job holds its pool only while a query runs, an idle pool is closed to make room for a waiter, and a waiter is refused only after 5 s (`DB_TENANT_POOL_CAPACITY_WAIT_MS`). Section 8.2 measures exactly this situation, including sweep schools stuck for longer than those 5 s;
  * default **K = 4** (a quarter), setting `WORKER_SWEEP_TENANT_CONCURRENCY`; startup fails if it exceeds the ceiling.
  * Pool size, `maxTenantPools`, worker concurrency, worker inventory and the manifest are **not changed**.
* **Backpressure and its one-school-at-a-time fallback (re-review point 1).** Before dispatching each school the sweep checks the pool manager snapshot: if requests are waiting for a tenant pool or for a connection, it does not start the school and waits in growing steps (25 ms, doubling, up to 500 ms per step) for at most `pressureMaxWaitMs` (default 2 s). If the squeeze is **still there when that wait expires**, the sweep asks the shared gate for **one school at a time** (`SweepGate.enterFallback`) and carries on that way for the rest of the pressure episode, **without waiting again for every school** (so a long squeeze cannot cost a sweep 2 s per school). The first time the database is seen relieved, the full capacity K returns. Details that matter:
  * the gate is shared by all three sweeps, so while any one sweep holds the fallback, **all sweeps together run at most one school**; schools already running are not interrupted, and no new one starts until fewer than one is running;
  * the fallback is released when the sweep ends **however it ends** (finished, interrupted, circuit-broken, or an unexpected error), so the shared gate can never be left reduced;
  * it only ever **lowers** sweep concurrency: no pool size, pool count, worker setting, cadence or retry policy changes, and the sweep still always makes progress (one school at a time is still progress);
  * the report counts `pressureFallbacks` (episodes) and `fallbackSchools` (schools started one at a time), next to the existing `pressureWaits`, `pressureWaitMs` and `pressureTimeouts`.
  Because only one page is in flight and nothing is enqueued, a sweep cannot flood Redis by construction.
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
* **Operational signals** (one structured log line per sweep, also the job's return value, so Bull Board shows it): sweep, occurrence id, attempt, queue lag (`processedOn - timestamp`), pages, schools discovered / completed / failed, per-school duration (avg, p95, max), cursor, terminal outcome (`completed` / `incomplete` / `interrupted`), pending and resumed-pending counts, whether the checkpoint circuit tripped, pressure waits, timeouts, fallbacks and schools run one at a time. Failures carry the school id and a truncated message, never tenant data.

## 5. Out of scope (stated so the PR stays focused)

For the R0.6 implementation, no new queues or workers were added for the three all-school sweeps, and no change was made to their concurrency, pool size, cadence, retry policy (`attempts`) or business rules (giving automation or audit-outbox a retry is a possible follow-up needing its own approval). This is a historical R0.6 scope statement, not a current claim that the repository has no later queue/worker additions: R4.1.2F separately adds the dedicated invite-reconciliation queue and worker. R0.6 added no migration or checkpoint table and did not change the other sweeps listed in section 1.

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
| backpressure, including the documented fallback | unit, `school-sweep.test.ts` suite "backpressure fallback: one school at a time while the pressure lasts" (7 tests) and the `SweepGate` fallback test. **Pressure kept active beyond the timeout: peak concurrent schools is 1 with a gate of 4** and every school still completes; the waiting is bounded (no second wait per school); full capacity returns when the pressure ends (schools started during it ran alone, schools after it ran up to K); the gate is shared (two sweeps together run at most 1 while one holds the fallback); released after an unexpected error and after a shutdown interrupt; no fallback when the pressure clears inside the wait. Mutation checks: never entering the fallback fails 5 tests, not releasing it fails 4. **Limit of this evidence:** the fallback is driven by a controllable pressure probe. No real PostgreSQL run in this PR built a sustained pool squeeze (the sweeps reported 0 fallbacks in every run in section 8), so it is not shown end to end against a genuinely squeezed pool |
| **other jobs are not starved (re-review point 2)** | `tests/infrastructure/school-sweep.competing.db.test.ts` (2 tests, real PostgreSQL 16 + Redis 7, the worker manifest's 16 tenant pools x 5 connections, K = 4): the 13 non-sweep jobs that can want a managed pool run concurrently with all three real sweep processors overlapping, then with K sweep schools stuck for 6 s. Every job finishes in its own tenant, no capacity or acquisition timeout, no job waits as long as the 5 s give-up time, sweeps stay at <= K, pools and connections stay inside R0.5. Measured in section 8.2. Scope and limits there |
| config tied to the budget | unit: manifest-derived K and page-size checks; the R0.6 historical 18 / 3 / 15 / 13 worker arithmetic and the current 19 / 4 / 15 inventory read from the worker files; `npm run check:db-budget` unchanged and passing |

## 7. Load test

Two measurements: section 8.1 compares the sweep with the old loop (`npm run load:sweep`, one probe queue); section 8.2 measures the competing non-sweep workload (`school-sweep.competing.db.test.ts`, run as part of `npm test`).

### 7.1 Sweep against the old loop

Reproduce: `cd apps/api && TEST_DATABASE_URL=postgresql://.../<test db> npm run load:sweep` (`SWEEP_LOAD_SCHOOLS=40`, `SWEEP_LOAD_REPEATS=3`, `SWEEP_LOAD_HEAVY_MS=100`, `SWEEP_LOAD_STUCK_MS=6000` are the defaults). Raw numbers: `docs/backend/evidence/r0.6-sweep-load-test.json`. The script builds N real tenant schemas, then runs the same per-school function (the real ledger-integrity check) two ways: the **pre-R0.6 loop** (all schools in memory, one after the other) and the **R0.6 runner** (keyset pages of 50, shared gate K = 4). A real BullMQ worker (concurrency 1) runs a probe job every 100 ms that does one tenant query; its enqueue-to-finish time is the other-queue latency. Profiles: **light** (the check as is), **heavy** (each school also holds its own tenant connection for 100 ms with `pg_sleep`, standing in for a school with real data), **one stuck** (as heavy, but school 21 of 40 holds its connection for 6 s). Light and heavy: 3 repeats each (median shown), one stuck: 1 run. One bounded warm-up run precedes measuring.

## 8. Results (sandbox; not production capacity)

### 8.1 Sweep against the old loop (40 schools)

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
* **Other-queue latency (one probe queue).** This probe is a single canary queue running one tiny query at a time, so it shows comparative latency for one extra job, **not** that up to 13 other tenant jobs are not starved; that wider claim is section 8.2. The probe stays in the tens of milliseconds in every profile. In the **light** profile bounded was measurably worse (p95 34 ms against 8 ms sequential; idle p95 was 57 ms in a noisy 3 s sample), because four schools contend for pool slots and CPU on a 2-vCPU host. It stayed far below any job timescale here (these queues run in seconds to minutes), but it is a real, small cost of concurrency and is reported rather than hidden.
* **Not shown.** 40 schools on one 2-vCPU host with an empty ledger: no claim about production school counts, data volumes, the 16-pool worker manifest, or a shared database under real tenant traffic. The "heavy" and "stuck" work is simulated with real `pg_sleep` waits. Production sizing (and whether K = 4 is right) needs a run on a production-like data set; until then K stays the conservative quarter of the pool ceiling described in section 4.

### 8.2 Competing non-sweep workload while all three sweeps overlap

Test: `apps/api/tests/infrastructure/school-sweep.competing.db.test.ts` (included in `npm test`; in CI a missing `TEST_DATABASE_URL` fails it instead of skipping). Same sandbox as 8.1 (2 vCPU, PostgreSQL 16, Redis 7, one host), but with the **worker manifest's limits**: 16 tenant pools x 5 connections (8.1 used the API group's 10), K = 4, page size 2.

What is real: the three sweep processors over real tenant schemas; the real tenant pool manager; real BullMQ queues and workers that stand in for the other queues of the worker process with the concurrency the worker files declare (notification 5 + eight queues at 1 = **13 jobs at once**; the test asserts this equals what the worker files say). What is shaped: the competing jobs' own work is a short loop of 8 queries of 40 ms (`pg_sleep`) inside **their own school's** tenant context, one school per concurrently running job, so 13 jobs need 13 different tenant pools at the same moment. With K = 4 sweep schools that is **17 pools wanted against 16**: the limit is genuinely contended. 52 jobs per phase (4 per concurrency slot), so every queue has a backlog for the whole phase.

Results: range over six runs on the final code (the last three also print the stuck case's connection counts and enqueue-to-finish p95, so those two cells cover three runs; the sweep window covers the first three):

| | 13 competing jobs alone | same jobs, 3 sweeps overlapping | same jobs, K = 4 sweep schools stuck 6 s |
|---|---|---|---|
| jobs finished / failed | 52 / 0 | 52 / 0 | 52 / 0 |
| competing jobs running at once (peak) | 13 | 13 | 13 |
| job duration p50 | 335-356 ms | 418-480 ms | 340-353 ms |
| job duration p95 / max | 682-1014 / 690-1096 ms | 479-608 / 499-617 ms | 374-390 / 380-399 ms |
| enqueue-to-finish p95 | 1.54-1.78 s | 1.80-2.02 s | 1.40-1.42 s |
| waits for a tenant pool (count / longest) | 3 / 2-17 ms | 15-28 / 5-17 ms | 15-20 / 6-17 ms |
| tenant-pool capacity timeouts, connection timeouts | 0, 0 | 0, 0 | 0, 0 |
| sweep schools at once (gate peak, of K = 4) | n/a | 4 | 4 |
| peak tenant pools | 16 of 16 | 16 of 16 | 16 of 16 |
| peak PostgreSQL connections, tenant + public (R0.5 ceiling for tenant: 16 x 5 = 80) | 29-31 + 1 | 31-33 + 4 | 28-30 + 4 |
| sweep window | n/a | 1.95-2.11 s | 12.1 s |

The sweeps' own reports in these runs: 0 backpressure fallbacks, 0 pressure timeouts.

**What this shows.** With all three real sweeps overlapping the 13 non-sweep jobs that can want a managed tenant pool, at the worker's pool limit and K = 4: every competing job completed in its own tenant schema; none was refused a pool or a connection; the longest wait for a tenant pool was 17 ms against a 5 s give-up time; the sweeps never worked on more than K schools at once and queued behind each other at the gate; pools and PostgreSQL connections stayed inside the R0.5 limits. The third column is the adverse case for the 17-against-16 arithmetic: all K sweep schools holding their connections for 6 s, longer than the 5 s give-up time. The competing jobs were still never refused, because a competing job holds a pool only while a query runs and the pool manager closes idle pools to make room, so the 13 jobs shared the 12 pools the stuck schools left.

**The cost, reported not hidden.** With the sweeps overlapping, the median competing job took 21-41 % longer (about +75 to +140 ms on about 345 ms) and its enqueue-to-finish p95 rose by 0.05-0.47 s (3-30 %), because pool waits went from 3 to 15-27 and CPU and connections are shared. The p95 of the job duration did not rise in these runs (the baseline's p95 is dominated by its first wave of jobs, which all open pools at once), so the median and the enqueue-to-finish figures are the honest ones to read.

**What this does not show.**
* The claim is scoped to **no starvation of the 13 non-sweep jobs that use managed tenant pools in this profile**. It is not a statement about production capacity, data volumes, school counts, or a shared database under real tenant traffic.
* The competing jobs run a synthetic query loop, not the real notification, billing, class-pdf, webhook-retry, payment-reconciliation, event-reminders, school-lifecycle, term-lifecycle and recurring-expenses jobs. Provisioning (2 of the 15 non-sweep jobs) was not exercised: it uses its own plain pools, so it does not compete for the managed ones, but its connections do count in the R0.5 budget, which `check:db-budget` covers separately.
* The competing jobs are spread over 13 different schools to need 13 pools at once. Real jobs often share a school's pool, which is easier on the limit, but a real burst could also hold a pool longer than 40 ms per query.
* Only K = 4 was measured. Other values of K, and the pool limit 10 used in 8.1, were not.
* The "stuck" column replaces the sweeps' per-school work with a stuck function (real runner, real gate, real pools). It shows what stuck sweep schools do to other jobs, not that real schools get stuck that way.
* The backpressure fallback itself was **not** triggered by real pool pressure in any of these runs (see the limit stated in section 6).

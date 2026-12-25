# R5.2 / D15: tenant aggregation performance remediation proposal (design only)

Issue #182. **Documentation only.** Nothing here changes runtime behaviour, thresholds, schema, indexes or API contracts. D15 did **not** pass, so S5 (tenant-derived metrics) stays blocked. S6 is compared here as an option; it is not designed or started.

Labels used throughout: **[Fact]** verified in code or in the committed evidence; **[Derived]** arithmetic on facts; **[Hypothesis]** plausible, not measured; **[Proposal]** what I suggest; **[Unavailable]** evidence that does not exist.

## 1. What was inspected

| Item | Value |
|---|---|
| Branch / head inspected | `analytics-module` `673da0f0b6696b61418b2e7ea70fb63ff0d230c6` (squash merge of PR #181), re-fetched immediately before work |
| D15 harness PR | #181, final tested head `97d400791fe04ea499b8dadd1e763983410f98e0` |
| S2 / S3 / S4 merges | `7d1ae9f063991dfffa98b3100cb115779a2e2649` / `2d0dc594acc58f55bbbf13f603a29e971b5b7078` / `6578e35c3bb0712e33e4700384ae7bfc8de01ade` |
| `git diff 6578e35 673da0f -- apps/api/src` | empty: PR #181 changed no application code, so the runtime measured is the S2/S3/S4 runtime |
| Evidence run A (default pools, run id `2564a89d`) | `docs/backend/evidence/d15-120/run-default-pools-2564a89d.json` (blob `abee6a3`); workflow run 51537517672, head `84cff8b`, artifact `d15-120` id 17749250125 |
| Evidence run B (exploratory 24 pools x 2, run id `d33a2b7d`) | `docs/backend/evidence/d15-120/run-exploratory-24x2-d33a2b7d.json` (blob `e0f99e4`); workflow run 51539165867, head `c644399`, artifact id 17748977352 |
| Evidence write-up | `docs/backend/evidence/r5.2-d15-120-school-measurement.md` (blob `3f3fa55`) |
| Harness | `apps/api/scripts/tenant-aggregation-harness.ts`, `apps/api/scripts/lib/harness-stats.ts` |
| Design authority | `docs/audit/analytics-r5.2-platform-preparation.md` sections 8.4 (D15 thresholds), S5, S6, D9 |

Runtime files read: `apps/api/src/modules/analytics/tenant-aggregation/{tenant-aggregator,prisma-tenant-read.runner,classify-tenant-error,prisma-tenant-population.source,create-tenant-aggregator}.ts`, `apps/api/src/infrastructure/database/prisma/{prisma.client,tenant.context}.ts`, `.../pool/{tenant-pool-manager,managed-pg-adapter,pool.settings,connection-budget}.ts`, `apps/api/config/db-connection-budget.json`, `docs/backend/DATABASE_CONNECTIONS.md`, `docs/backend/evidence/r5.2.2-adapter-verification.md`.

## 2. Observed results (committed evidence)

Environment of both runs **[Fact]**: one GitHub-hosted runner (4 vCPU AMD EPYC 9V74, 16.8 GB) running the load generator, the application pools and the PostgreSQL 16.16 service container together; PostgreSQL defaults (`max_connections` 100, `shared_buffers` 128 MB, `work_mem` 4 MB); 120 synthetic schools, `medium` profile (1,000 `Student` and 1,000 `AuditOutbox` rows per school, every other tenant table empty, 86 tables per schema); aggregator `maxConcurrency` 5, per-school timeout 2,000 ms, request deadline 5,000 ms; 20 school clients over 6 active schools, 2 aggregation clients; 2 control/treatment pairs of 60 s plus a 30 s saturation phase at 4x clients. Not production-equivalent.

| Measure | Run A: 10 pools x 5 | Run B: 24 pools x 2 (exploratory) |
|---|---|---|
| Effective gate K (`min(5, floor(pools/2))`) | 5 | **5** (unchanged; `floor(24/2)` = 12 is above the requested 5) |
| Idle sequential runs 1-2 (cold, right after provisioning) | 5,026 and 5,020 ms; 100 and 98 of 120 read; 19-22 `timeout` | 5,058 and 5,041 ms; 96 and 97 read; 21 `timeout`, 2-3 `pool_capacity` |
| Idle sequential runs 3-10 | 3,629-4,839 ms (median about 4.2 s), all 120 read | 3,880-4,630 ms (median about 4.3 s), all 120 read |
| Idle runs: `maxCapacityWaiters`, `pressureLimitedLaunches` | 0, 0 | 0, 0 |
| Warm single-school request (control arm, no aggregation) | p50 3 ms, p95 10-12 ms | p50 3 ms, p95 10 ms |
| School requests during aggregation (treatment arm) | p50 63-66 ms, p95 203-236 ms | p50 23 ms, p95 85-95 ms |
| School-request errors, all phases | 0 | 0 |
| Treatment aggregation p50 / p95 / max | about 5.0 s / 5.03-5.12 s / 5.12 s (22 requests per phase) | 4.6-4.7 s / 4.92-5.02 s / 5.03 s (24 per phase) |
| Treatment complete vs incomplete responses | 20 / 24 | 44 / 4 |
| Deadline violations (wall time above 5,000 ms) | 23 of 44, worst +124 ms | 4 of 48, worst +32 ms |
| `capacityWaiters` steady state | 6 in both treatment phases | 0 |
| Peak `connections.waiting` (pg pool queues), treatment | 4-5 | 16 |
| Saturation (4x clients) | 0 of 48 complete; 42 deadline violations; peak connections waiting 37; school errors 0 | 8 of 48 complete; 35 violations; peak connections waiting 56; school errors 0 |
| Error-rate increase vs control | 0 pp, 95% upper bound 0.008 pp | 0 pp, upper bound 0.006 pp |
| D15 criteria | p95 failed, deadline failed, `capacityWaiters` failed, semantics failed (deadline under saturation), error rate met, **p99 inconclusive (44 requests, below the 100 minimum)** | p95 failed, deadline failed, `capacityWaiters` met, semantics failed, error rate met, p99 inconclusive (48 requests) |

Source of every value: the per-phase and `perRun` entries of the two JSON files above. p99 is **not** interpreted as pass or fail anywhere in this document.

### What the evidence can and cannot establish

It **can** establish: an aggregation over 120 synthetic schools with this runtime, on this runner, takes about 3.6-5.0 s even with no school traffic, so it sits at the deadline; school traffic and a saturated pool make it worse; the coverage rules held in every response checked (0 invariant violations); school requests did not fail; the deadline is exceeded by at most 124 ms.

It **cannot** establish: where the per-school time goes (no decomposition was recorded); whether more concurrency helps (K was 5 in both runs); whether a dedicated database host would change the result; behaviour with realistic table sizes in tables other than `Student`/`AuditOutbox`; the cost of the platform population read (the harness passes a fixed candidate list, so `listCandidates`/`stillUnchanged` on the public pool were not in the measured path); anything about production. One run per configuration, so run-to-run variance is unknown.

## 3. Runtime call path and connection-budget analysis

Request path **[Fact]** (all symbols at head `673da0f`):

1. `TenantAggregator.aggregate()` (`tenant-aggregator.ts:119`) validates the spec, reads the candidate population once (`population.listCandidates`, a bounded read on the public pool; the harness replaces this with a fixed list), then fans out with `launch`/`pump` (`:155`, `:172`).
2. Gate: `resolveConcurrencyLimit` (`:46`) gives `K = min(requested, floor(maxTenantPools/2))`. **K is per request**: nothing counts aggregations already running in the process. Under pressure (`capacityWaiters > 0` or `connectionsWaiting > 0`) `pump` allows one school at a time (`:180-181`). The deadline only stops starting new schools (`:173-176`).
3. `PrismaTenantReadRunner.read()` (`prisma-tenant-read.runner.ts`) enters `TenantContext.run({tenantSchema, schoolId})` and calls `withTenantTransaction` with `maxWait` and `timeout` equal to the school's remaining budget (the client timeout gets +1,000 ms slack, `CLIENT_TIMEOUT_SLACK_MS`).
4. `withTenantTransaction` (`prisma.client.ts:133`) calls `getTenantClient()` then `tenantPoolManager.getClient(schema)` (`tenant-pool-manager.ts:77`): a cached `TenantPrismaClient` per schema (`new TenantPrismaClient({adapter})`, `prisma.client.ts:33`), created without opening a connection, then `client.$transaction(...)`.
5. First operation on a slot: `PoolSlot.begin()` -> `ensureInner()` -> `open()` (`managed-pg-adapter.ts:145-151`): if the slot is closing, wait for that close; `host.admit(slot)` (`tenant-pool-manager.ts:107`): immediate when `live.size < maxTenantPools` and nobody is queued, otherwise queue as a waiter (this is `capacityWaiters`), call `makeRoom()` which closes the least recently used **idle** pool (`:142-148`), and wait until that pool is confirmed closed (`closeUntilConfirmed`, `managed-pg-adapter.ts:232`; `adapter.dispose()` then `pool.end()`). Then `new MeteredPool(...)` (`:161`), `new PrismaPg(pool, {schema}).connect()`, and a new PostgreSQL connection is opened with startup option `-c search_path="<schema>",public`.
6. Inside the transaction: Prisma issues `BEGIN`; the runner sends `SET TRANSACTION READ ONLY`, then `SELECT set_config('statement_timeout', <remaining ms>, true)`, then the two counts, then Prisma sends `COMMIT` (about six round trips, plus pool/connection setup if the slot had no pool).
7. `ManagedTransaction.commit()/rollback()` call `release()`, the slot's `inflight` drops, and the slot becomes eligible for LRU eviction again.

Connection budget **[Fact]**: defaults are `publicPoolMax 20`, `tenantPoolMax 5`, `maxTenantPools 10`, `capacityWaitMs 5,000` (`pool.settings.ts`), worst case 20 + 10 x 5 = 70 per process; `apps/api/config/db-connection-budget.json` declares PostgreSQL `max_connections` 500, 2 API replicas (+1 rolling surge) at `processBudget` 70, and a worker at 16 pools (104). These are per-process ceilings, not coordinated across processes. With 120 schools and 10 pools **[Derived]**, at most 10 of 120 schools can hold a pool at once, so a full pass needs at least 110 pool opens plus the matching closes even before school traffic competes for slots (school traffic pins up to 6 of the 10 in the evidence workload).

Cancellation and release **[Fact, from code and `r5.2.2-adapter-verification.md`]**: the database timeout is applied per statement with `set_config('statement_timeout', ..., true)`; PostgreSQL cancels the statement itself (SQLSTATE 57014, classified as `timeout` in `classify-tenant-error.ts`); the runner contains no `Promise.race`; commit/rollback release the slot; DB tests assert the setting does not leak to other pooled connections and that a `pg_sleep` platform read is cancelled at its budget. **[Fact, gaps]**: `statement_timeout` starts only when the first `set_config` statement runs, so time spent waiting for a pool slot, opening a pool or connection, `BEGIN` and `SET TRANSACTION` is bounded only by Prisma's `maxWait`/`timeout` (client side), not by the database; and no committed evidence measures how long connection release takes after a cancellation. The harness did not record `elapsedMs` from the aggregator's own diagnostics for load requests, only caller wall time.

## 4. Evidence-ranked bottleneck analysis

Ranked by how strongly the evidence supports them.

| # | Finding | Status | Support |
|---|---|---|---|
| 1 | The time is per-school overhead, not query cost. Idle warm aggregation costs about 4.2 s x 5 slots / 120 schools = **about 175 ms of gate-slot time per school**, against **3 ms** for a school request on an already-open pool. The statement itself is a count over 1,000 rows. | Derived from facts; the split of the 175 ms is **unmeasured** | `perRun` (A, B) and control-arm `latencyMs.p50` |
| 2 | Pool capacity queueing is **not** the cause of the idle-run latency. Idle runs in A had `maxCapacityWaiters` 0 and `pressureLimitedLaunches` 0 and still took 3.6-5.0 s. Run B removed capacity waits and the latency did not change. | Fact | `poolPressure`, `perRun` in both files |
| 3 | Run B does not test concurrency. K stayed 5 because the request asked for 5. Whether larger K scales is unknown. | Fact | `environment.aggregator`, `concurrencyLimit` via `resolveConcurrencyLimit` |
| 4 | With 120 schools and fewer pools than schools, every pass opens and closes about 110+ pools (admission, LRU close, `pool.end()`, new connection, new search_path). Likely the dominant share of finding 1. | **Hypothesis** | Code path in section 3; `poolsOpened`, `capacityEvictions`, `capacityWaitMsTotal`, `acquisition.*` exist in `snapshot().tenant.counters` but the harness did not record them |
| 5 | Other candidate components of the 175 ms: PostgreSQL backend start and first-query catalog/relcache build per new connection on a 10,320-table catalog; JavaScript work of Prisma client/transaction setup per school; Node event-loop contention (20-80 school clients, 2-8 aggregation clients, Prisma and `pg` in one thread, on 4 shared vCPUs). | **Hypotheses**, none measured | No event-loop lag, CPU or `pg_stat_*` data recorded |
| 6 | The first two idle runs (about 5.0 s, partial) are slower than later ones (about 4.2 s). Consistent with cold caches after provisioning, not proven. | Observation, cause unknown | `perRun[0..1]` vs `[2..9]` |
| 7 | K is per request, so concurrent aggregations multiply pool demand beyond the intended `floor(pools/2)` ceiling. Two aggregation clients plus 6 pinned school pools give demand above 10 slots, matching `capacityWaiters` 6 in A treatment. | Code fact; effect size inferred from pool peaks (`peakPools` 10, waiters 6) | `tenant-aggregator.ts:181`, run A treatment pool summary |
| 8 | Aggregation slows school requests (p50 3 ms -> 63-66 ms in A; 23 ms in B) but does not make them fail (0 errors). The 0.1 pp error-rate criterion does not capture this latency impact. | Fact | phase `schoolRequests` in both files |
| 9 | The deadline overrun is small (at most 124 ms). Possible contributors: post-cancellation rollback and release, work after the last statement, scheduling; the DB statement timeout does not cover pool wait/connection open (section 3). | Fact for size; cause **hypothesis** | `deadlineViolations`, `max` |
| 10 | Under saturation the aggregation answers at the deadline with incomplete results while school requests stay error-free: the pressure gate (one school at a time) protects school traffic but cuts aggregation throughput to roughly one school per cycle. | Partly fact (A: 0 of 48 complete); mechanism inferred from `pump` | saturation entries |

Not a finding: query shape. The two `count` statements and four control statements are cheap relative to 175 ms; collapsing them into one statement is unlikely to matter unless the decomposition shows round trips dominate (it should not on a local database, but the shared-runner evidence cannot say for a remote one).

## 5. Remediation options (not implemented, not chosen)

### Option A: conservative synchronous tuning

| Sub-option | Expected benefit | Risks / costs | Evidence still needed |
|---|---|---|---|
| A1. More tenant pools and a higher K via environment settings only (for example 20-24 pools with `DB_TENANT_POOL_CONNECTIONS` 2, K up to 10-12) | If cost is parallelisable, latency falls roughly in proportion to K (4.2 s -> about 2.1 s at K=10) **[Hypothesis, linear scaling assumed]**; eliminates most capacity waits (run B) | Process worst case grows (20 + 24 x 2 = 68 stays near the current 70, but only because per-pool connections fall); more simultaneous backends on a shared database; CPU on the Node process may cap scaling; `DB_TENANT_POOL_CONNECTIONS` doc says to lower, not raise | Run with K > 5; connection budget check (`npm run check:db-budget`) must still pass |
| A2. Process-wide admission for aggregation (one gate across requests) and school-traffic priority | Removes finding 7, protects school traffic, makes pool pressure predictable | New runtime code and state in the aggregator; does not reduce per-school cost | Treatment run with 2-8 aggregation clients showing waiters stay 0 |
| A3. Cheaper per-school access path (for example fewer pool creations per pass by a dedicated, bounded reader path) | Targets finding 4 directly | Touches the pool manager invariants (bounded pools, isolation by connection `search_path`); needs its own review; larger blast radius than A1/A2 | Decomposition proving pool open/close dominates |
| A4. Query shape (one statement instead of six round trips) | Likely small (finding "not a finding") | Low risk, low value | Decomposition showing round trips are a measurable share |
| A5. Deadline/timeout mechanics (stop starting a school when its expected cost exceeds the time left; include pool-open time in the database-side budget) | Can remove the 32-124 ms overruns and the saturation violations | **Does not fix p95**; lowering the deadline would "pass" latency by returning incomplete, null-total answers, which is not a D15 pass in spirit and must not be used to redefine the thresholds | Overrun decomposition (section 4 item 9) |

Consistency/freshness: current-time reads, same as today. Tenant isolation: unchanged for A1, A2, A4, A5; A3 changes pool lifecycle code, so it needs isolation tests. Schema changes: none for A1, A2, A4, A5.

### Option B: materialised aggregate (S6-style read model) refreshed by a bounded background sweep

| Aspect | Assessment |
|---|---|
| Expected benefit | Endpoint latency independent of school count (a platform-table read) **[Hypothesis; not measured, the platform-metrics endpoints have not been load-tested at 120 schools either]**; school traffic is shielded from request-time fan-out |
| Consistency / freshness | Each school's figure has its own `asOf`; staleness tolerance is an owner decision (no number exists); coverage rules map to missing or stale rows; response contract section 7.3 already allows `asOf` |
| Code and schema | New platform-owned table, indexes, migration, a refresh job (the `refactor/modules` sweep framework is not integrated; D9 chose a purpose-built aggregator, so the executor needs a decision), response changes; all excluded from this task and needs separate owner-approved design |
| Operational complexity | Job scheduling, checkpoints, retries, monitoring, backfill for new schools, handling of deleted/suspended schools |
| Tenant isolation | The sweep still reads each tenant schema through the same runner, then writes numbers only (no ids beyond `schoolId`) to a platform table. Needs a privacy/permissions review of a platform table holding derived tenant counts |
| Cost caveat | The sweep pays the same per-school cost (about 175 ms of slot time per school at K=5 in this environment); it moves the cost off the request path and can run with low concurrency, but the cost is not removed |
| Evidence still needed | The per-school cost decomposition (it sizes the sweep), the owner's staleness tolerance, whether synchronous metrics are still wanted for any small population |

### Option C: others

- **Write-time counters maintained inside each tenant (events/triggers):** not supported by current architecture evidence (touches every student/staff/membership write path); not recommended.
- **A connection pooler in front of PostgreSQL:** `docs/backend/DATABASE_CONNECTIONS.md` mentions it for budget reasons. Per-connection `search_path` is set through a startup option; compatibility with a transaction-pooling mode is **unverified [Hypothesis]**; not enough evidence to propose.
- **Running aggregation in the worker process:** isolates API latency, belongs with Option B.

## 6. Recommendation

1. **Do not choose a runtime change yet.** The evidence supports ruling out pool capacity queueing as the main cause (finding 2) and shows the cost is per-school overhead (finding 1), but it cannot say which part. A runtime change picked now would be a guess.
2. **Next step: one controlled diagnostic-plus-treatment experiment** (section 7), which needs harness changes only (recording, no application code) and environment settings. It decides between "investigate a specific bottleneck" and "prepare the S6 design".
3. **In parallel, the owner may start the separate S6 design review**: D15 section 8.4 says S6 needs its own approval if synchronous fan-out cannot meet the gate, and Option B has long lead time. This is a recommendation to decide, not to implement.
4. S5 stays blocked until D15 demonstrably passes.

## 7. Next safe experiment protocol

All of it runs against an approved disposable database with synthetic data (the existing disposable-database guard stays); no production, staging or live data.

**Environment [Proposal].** Repeat the CI run as a baseline, and add at least one run where PostgreSQL and the load generator are **not** on the same host or are on a larger dedicated machine (owner decision; the harness guard currently allows only `localhost`/`127.0.0.1`/`::1`, port 5432, databases `schoolos_test`/`core_test`, so a separate-host run needs a guard decision, or a dedicated runner with a local database). Record Node and PostgreSQL versions, hardware, `max_connections`, `shared_buffers`, and every `DB_*` pool setting (the harness already records these).

**Data profile [Proposal].** 120 schools plus a second population of 30 schools for scaling shape. Keep `medium` and add a `wide` profile that populates the tenant tables the S5 metrics will read (T-1 `Student`, T-2 `Staff`, T-3 `Membership` grouped by persona, T-4 `hasData` using students, staff and `Payment`; see `docs/backend/analytics-metrics.md`), with rows sized by owner-approved assumptions and labelled synthetic. Tables no S5 metric reads (for example ledger, payroll, bank reconciliation) may stay empty; that exclusion is a stated limitation, though they still exist in every schema and enlarge the catalog.

**Instrumentation [Proposal, harness only].** Per run record: `getDatabasePoolMetrics().tenant.counters` before/after (pools opened/closed, capacity evictions, capacity waits and wait ms, acquisition count/avg/max, timeouts); per-school duration split by wrapping the runner in the harness (time in pool/connection acquisition vs transaction vs statements); Node event-loop delay (`perf_hooks.monitorEventLoopDelay`) and process CPU; runner CPU and `pg_stat_activity` / `pg_stat_database` session counts sampled on the admin pool; the aggregator's own `diagnostics.elapsedMs` next to caller wall time; and aggregator wall time for requests that hit the deadline.

**Arms [Proposal].** Same database, workload and seed in every arm; order alternated; warm-up 10-30 s discarded and the cold first runs reported separately.

| Arm | Purpose | Settings |
|---|---|---|
| T0 | Baseline | 10 pools x 5, K=5 |
| T1 | Pool churn lever without concurrency | 24 pools x 2, K=5 (this is run B; repeat for variance) |
| T2 | Concurrency lever | 24 pools x 2, K=12 |
| T3 | Both within budget | pools and K chosen so process worst case is no higher than the budget file allows |
| T4 | Process-wide effect | T2/T3 with 1, 2 and 4 aggregation clients |
| C | Control for every arm | school traffic only, same seed |

**Repetitions and sizes [Proposal].** At least 3 repetitions per arm. Per arm and repetition at least **100 treatment aggregation requests** (the harness minimum for p99; raise duration or lower think time until met), and a school-request sample large enough that the 95% upper bound of the error-rate increase can fall below 0.1 pp (the current evidence reached 0.006-0.008 pp with about 44,000 control and 15,000-23,000 treatment requests). Report confidence limits with each result, and variance across repetitions.

**Thresholds.** Unchanged D15 criteria (`apps/api/scripts/lib/harness-stats.ts` `D15_THRESHOLDS`: p95 <= 3 s, p99 <= 5 s, no request over the hard deadline, `capacityWaiters` 0 and not growing, error-rate increase <= 0.1 pp, semantics correct under saturation). Minimum-sample rule applied as in PR #181.

**Cleanup proof.** The harness's post-drop catalog check (`schemasRemaining: 0`) and a final leftover query in the workflow, as in runs A and B.

## 8. Decision gates

| Gate | Criterion | Decision |
|---|---|---|
| G0: decomposition | One component accounts for at least half of per-school time (pool/connection setup and eviction, transaction round trips, queries, or Node CPU) | Names the bottleneck; otherwise state that it is unattributed and do not tune |
| G1: go to a runtime-change proposal | A setting or change in an arm passes **all** D15 criteria in **every** repetition with the minimum sample sizes, with `check:db-budget` passing for the proposed pools, and school-request latency impact reported | Separate owner-approved implementation task; D15 re-run on the implemented change |
| G2: no-go for synchronous | The best arm still misses p95 or the deadline criterion, **or** passes only with settings above the connection budget in `apps/api/config/db-connection-budget.json` | Prepare the S6 design for separate owner approval; do not ship synchronous tenant metrics (D15 rule) |
| G3: representativeness | The owner states whether a result from the chosen environment counts as representative | A pass in an environment the owner does not accept does not unblock S5 |
| Always | S5 stays blocked until D15 demonstrably passes; no implementation of tuning, S5 or S6 happens under this issue | |

Evidence sufficient to re-evaluate D15: a full report (school count, table row sizes, concurrency, pool settings, hardware/runtime, latency distribution, deadline observations, control/treatment error rates, confidence/limitations) showing every criterion `met`, none `inconclusive`, in repeated runs.

## 9. Unresolved questions and unavailable evidence

- **[Unavailable]** Breakdown of the 175 ms per school; pool counters; event-loop and CPU data; PostgreSQL backend-start and catalog cache costs; first-two-runs cold effect.
- **[Unavailable]** Any run with K above 5, more than 2 aggregation clients in the non-saturation phase, a non-shared database host, populated non-Student tables, or the real population read on the public pool.
- **[Unavailable]** Run-to-run variance (one run per configuration).
- Owner questions: is a dedicated or larger test host acceptable as "representative"? Is "exceeds the hard deadline" measured by caller wall time (as the harness does, stricter) or by the aggregator's `elapsedMs`? What staleness would be acceptable for S6? Which tenant tables should the `wide` profile populate and at what sizes? Is a separate-host run permitted under the disposable-database guard?
- Not assessed: multi-replica behaviour (the pool bound is per process), interaction with normal API traffic on the same Node process, and any production configuration.

## 10. How this report was validated

Documentation only. Checks made: every runtime symbol and line number cited was read at `673da0f`; `git diff 6578e35 673da0f -- apps/api/src` is empty; every figure in section 2 was extracted from the two committed JSON files by script and compared with the PR #181 evidence write-up; the PR contains only this file. No application test is affected, and none was changed.

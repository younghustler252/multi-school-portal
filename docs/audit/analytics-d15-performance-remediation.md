# R5.2 / D15: tenant aggregation performance remediation proposal (design only)

Issue #182. **Documentation only.** Nothing here changes runtime behaviour, thresholds, schema, indexes or API contracts. D15 did **not** pass, so S5 (tenant-derived metrics) stays blocked. S6 is compared here as an option; it is not designed or started.

**Versions.** v1 (sections 1-10): original proposal, PR #183, based on the PR #181 measurements. **v2 (section 11, dated 2026-12-26): evidence update from PR #188**, which supersedes the recommendation in sections 6-7 and the "unavailable evidence" list in section 9 wherever section 11 says so. Sections 1-10 are kept unchanged below as the record of what was known at v1.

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

> **Superseded by section 11.7 (v2).** Kept as the v1 record.

1. **Do not choose a runtime change yet.** The evidence supports ruling out pool capacity queueing as the main cause (finding 2) and shows the cost is per-school overhead (finding 1), but it cannot say which part. A runtime change picked now would be a guess.
2. **Next step: one controlled diagnostic-plus-treatment experiment** (section 7), which needs harness changes only (recording, no application code) and environment settings. It decides between "investigate a specific bottleneck" and "prepare the S6 design".
3. **In parallel, the owner may start the separate S6 design review**: D15 section 8.4 says S6 needs its own approval if synchronous fan-out cannot meet the gate, and Option B has long lead time. This is a recommendation to decide, not to implement.
4. S5 stays blocked until D15 demonstrably passes.

## 7. Next safe experiment protocol

> **Executed as Issue #184 / PR #188; results in section 11.** Kept as the v1 protocol.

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

> **v2 note:** PR #188 now provides the per-school decomposition, pool counters, event-loop and CPU data, K above 5, up to 4 aggregation clients, populated non-Student tables (`wide`) and 3 repetitions per arm. Still unavailable: a non-shared host, the public population read, latency confidence intervals, and anything about production (section 11.4).

- **[Unavailable]** Breakdown of the 175 ms per school; pool counters; event-loop and CPU data; PostgreSQL backend-start and catalog cache costs; first-two-runs cold effect.
- **[Unavailable]** Any run with K above 5, more than 2 aggregation clients in the non-saturation phase, a non-shared database host, populated non-Student tables, or the real population read on the public pool.
- **[Unavailable]** Run-to-run variance (one run per configuration).
- Owner questions: is a dedicated or larger test host acceptable as "representative"? Is "exceeds the hard deadline" measured by caller wall time (as the harness does, stricter) or by the aggregator's `elapsedMs`? What staleness would be acceptable for S6? Which tenant tables should the `wide` profile populate and at what sizes? Is a separate-host run permitted under the disposable-database guard?
- Not assessed: multi-replica behaviour (the pool bound is per process), interaction with normal API traffic on the same Node process, and any production configuration.

## 10. How this report was validated (v1)

Documentation only. Checks made: every runtime symbol and line number cited was read at `673da0f`; `git diff 6578e35 673da0f -- apps/api/src` is empty; every figure in section 2 was extracted from the two committed JSON files by script and compared with the PR #181 evidence write-up; the PR contains only this file. No application test is affected, and none was changed.

## 11. Evidence update v2 (2026-12-26): PR #188 controlled diagnostic and treatment experiment

Added under the follow-up assignment on Issue #182. Sections 1-10 above are version 1 (PR #183) and are kept as written, so the PR #181 baseline stays visible; where section 11 supersedes something, the superseded place carries a pointer. **D15 remains NOT PASSED and S5 remains blocked.** Thresholds are unchanged (section 7, `D15_THRESHOLDS`). Nothing in this update authorises runtime tuning, S5 or S6 implementation, deployment or any threshold change, and none of it is a production capacity claim.

### 11.1 Two experiment generations

| | Generation 1: PR #181 (sections 1-10) | Generation 2: PR #188 (this section) |
|---|---|---|
| Merge / head | `673da0f` (squash of #181), final tested head `97d4007` | `c818cdc3ac008fe41344d1e678bc8a2969e24b09` (squash of #188); PR head `4ac7cc3ee23a9c6a945bd1c1f347ec9964d7c23b` |
| Arms | 2 runs (A: 10 x 5, B: 24 x 2, both K=5, 2 clients) | 15 arms (13 at 120 schools, 2 at 30 schools), see 11.2 |
| Repetitions / samples | 2 pairs; 44-48 treatment requests (p99 inconclusive) | 3 repetitions; 100-103 treatment requests per repetition for every 120-school arm (p99 evaluated, none inconclusive) |
| Instrumentation | caller wall time, pool snapshots | adds pool counter deltas, per-school timing split, aggregator `elapsedMs`, event-loop delay, process/host CPU, `pg_stat_*` samples |
| Profiles | `medium` only | `medium`, plus `wide` (1000 Student, 60 Staff, 1060 Membership, 3000 Payment, 1 LedgerAccount per school) and a 30-school population |
| Concurrency levers | K=5 only | K=5, 12, 24; 1, 2 and 4 aggregation clients |
| Runners | each run on one runner | each arm on its own runner, arms in parallel (see 11.4) |

Inspected: `analytics-module` re-fetched at `c818cdc` before work; `git diff 673da0f c818cdc -- apps/api/src` is empty, so the application runtime measured in both generations is the same S2/S3/S4 runtime (PR #188 changed only `apps/api/scripts/`, tests, docs and evidence). Evidence: `docs/backend/evidence/d15-experiment/` (15 per-arm JSON files, `summary.json`, `build-summary.mjs`) and `docs/audit/analytics-d15-diagnostic-experiment.md`. Actions runs: R1 `51817924227`, R2 `51859692375`, R3 `51865288653`. Full raw per-sample files exist only as workflow artifacts (`arm-<id>`); the committed files are trimmed and the artifacts were not re-inspected for this update.

### 11.2 Measured results (PR #188) [Fact]

Common settings: 120 schools (`medium` unless the arm name starts with W120), per-school timeout 2,000 ms, request deadline 5,000 ms, identical seed, 6 active schools, 20 school clients, aggregation think time 500 ms, 3 repetitions each alternating control/treatment order, 10 s warm-up discarded, school-traffic-only control for every arm. "n per rep" is treatment aggregation requests; latencies in ms; p50 is pooled over the repetitions (about 300 requests), p95 and p99 per repetition. "Runner CPU" is the CPU model recorded in that arm's evidence file.

| Arm | Pools x conns | K | Agg. clients | Runner CPU | Run | n per rep | p50 (pooled) | p95 per rep | p99 per rep | max | Over deadline per rep | Steady-state waiters per rep | School p95 ms control -> treatment | Failed criteria |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| T0 | 10x5 | 5 | 2 | EPYC 9V74 | R1 | 100/100/100 | 5022 | 5126/5112/5080 | 5330/5246/5095 | 5368 | 82/82/78 | 6/6/6 | 10/12/11 -> 221/214/218 | p95, p99, deadline, capacityWaiters, semantics |
| T1 | 24x2 | 5 | 2 | EPYC 9V74 | R1 | 100/100/100 | 4402 | 4765/4529/4688 | 4958/4549/4729 | 4964 | 0/0/0 | 0/0/0 | 10/9/7 -> 83/82/82 | p95, semantics |
| T2 | 24x2 | 12 | 2 | EPYC 9V45 | R1 | 101/101/101 | 3847 | 5041/5059/5070 | 5121/5247/5213 | 5257 | 12/10/8 | 6/6/6 | 8/8/6 -> 264/230/256 | p95, p99, deadline, capacityWaiters, semantics |
| T2-c1 | 24x2 | 12 | 1 | Intel Xeon 6975P-C | R2 | 100/100/100 | 2804 | 2942/3005/3076 | 3002/3045/3108 | 3117 | 0/0/0 | 0/0/0 | 8/7/5 -> 144/148/148 | p95, semantics |
| T2-c4 | 24x2 | 12 | 4 | EPYC 9V74 | R2 | 103/103/103 | 5004 | 5253/5096/5280 | 5314/5220/5401 | 5529 | 62/38/80 | 15/14/16 | 8/8/8 -> 277/202/276 | p95, p99, deadline, capacityWaiters, semantics |
| T3a | 48x1 | 12 | 2 | EPYC 7763 | R2 | 100/100/100 | 4911 | 5126/5026/5086 | 5286/5114/5146 | 5359 | 40/27/40 | 0/0/0 | 8/9/9 -> 116/120/112 | p95, p99, deadline, semantics |
| T3a-c1 | 48x1 | 12 | 1 | EPYC 7763 | R3 | 100/100/100 | 5013 | 5143/5128/5130 | 5279/5208/5195 | 5330 | 63/68/62 | 0/0/0 | 9/8/7 -> 105/98/101 | p95, p99, deadline, semantics |
| T3a-c4 | 48x1 | 12 | 4 | EPYC 9V45 | R3 | 103/103/103 | 3608 | 4054/5051/4749 | 5010/5130/5342 | 5434 | 3/9/5 | 0/0/0 | 7/8/5 -> 103/93/92 | p95, p99, deadline, semantics |
| T3b | 48x1 | 24 | 2 | EPYC 9V74 | R2 | 101/101/101 | 5014 | 5368/5363/5344 | 5729/5586/5517 | 5761 | 61/65/59 | 6/6/6 | 10/9/7 -> 192/204/197 | p95, p99, deadline, capacityWaiters, semantics |
| T3b-c1 | 48x1 | 24 | 1 | Intel Xeon 6973P-C | R3 | 100/100/100 | 2956 | 3065/3031/3205 | 3211/3100/3327 | 3341 | 0/0/0 | 0/0/0 | 5/5/6 -> 114/110/122 | p95, semantics |
| T3b-c4 | 48x1 | 24 | 4 | EPYC 9V74 | R3 | 103/103/103 | 4869 | 5382/5391/5396 | 5456/5529/5744 | 5990 | 57/32/47 | 7/4/3 | 7/8/7 -> 197/173/181 | p95, p99, deadline, capacityWaiters, semantics |
| W120-T0 | 10x5 | 5 | 2 | EPYC 9V74 | R1 | 100/101/101 | 5015 | 5097/5079/5086 | 5302/5153/5133 | 5380 | 57/63/77 | 6/6/6 | 12/10/8 -> 204/198/189 | p95, p99, deadline, capacityWaiters, semantics |
| W120-T2 | 24x2 | 12 | 2 | Intel Xeon 6975P-C | R1 | 101/100/101 | 3736 | 5076/5092/5057 | 5139/5341/5088 | 5354 | 13/15/15 | 6/6/6 | 8/9/6 -> 204/206/186 | p95, p99, deadline, capacityWaiters, semantics |

Thirty-school comparison arms (not D15 evidence; the criterion applies at 120 schools):

| Arm | Runner CPU | n per rep | p50 | p95 per rep | p99 per rep | max | Failed criteria |
|---|---|---|---|---|---|---|---|
| C30-T0 | EPYC 9V74 | 148/147/153 | 299 | 389/400/333 | 535/473/355 | 594 | capacityWaiters (not a 120-school result) |
| C30-T2 | EPYC 9V74 | 170/170/166 | 216 | 243/260/261 | 262/306/379 | 394 | capacityWaiters (not a 120-school result) |

Further measured facts:

- **Samples and criteria.** Every 120-school repetition reached at least 100 treatment requests, so no criterion was inconclusive; every 120-school arm has verdict `threshold_failed`. p95 failed in all 13 120-school arms (2 of 3 repetitions in T2-c1, all 3 repetitions in every other arm).
- **Deadline.** Requests over 5,000 ms: 0 in T1, T2-c1 and T3b-c1; 3-82 per repetition in the other arms; worst case 5,990 ms (+990 ms, T3b-c4). Generation 1 saw at most +124 ms, so the overrun is not bounded by that figure at higher concurrency.
- **Error rate.** Zero school-request errors in control and treatment in every arm; increase 0.00 pp, 95 % upper bound 0.0018-0.0033 pp (limit 0.1 pp).
- **School-traffic impact.** School-request p95 rises from 5-12 ms (control) to 82-277 ms (treatment), about 8-43x at 120 schools, in every arm; school p50 from 2-4 ms to 5-75 ms. Errors do not rise. D15 has no latency criterion for school traffic.
- **Saturation (4x clients, 30 s).** 15-77 requests over the deadline in every 120-school arm, out of 24-96 (for example 45 of 48 in T0, 15 of 24 in T2-c1, 77 of 96 in T2-c4); responses stayed honest (`complete:false`, `null` totals, no invariant violations in 346-640 responses per arm). The stuck-tenant scenario ended 3-15 ms past the deadline in 11 of 15 arms (passed in C30-T0, C30-T2, T2-c1, T3b-c1).
- **Cold vs warm.** First idle aggregation 4,895-5,116 ms in every 120-school arm; warm median 3,075-5,035 ms.
- **Cleanup.** All 15 arms `schemasRemaining: 0`; every job's final catalog query printed 0. Only CI-provisioned disposable `schoolos_test` containers were used.
- **Budget.** `npm run check:db-budget` passed unchanged in every job; the harness preflight accepted every candidate (T0 70 connections per process, all others 68) and no requested arm was rejected.

Where the time goes (treatment windows, median over the three windows; start = pool admission + new connection + `BEGIN`):

| Arm | Pools opened per window | Start p50 ms | Statements p50 ms | Per-school total p50 ms | Event-loop delay p99 ms (max of windows) | Process CPU cores | Host CPU % |
|---|---|---|---|---|---|---|---|
| T0 | 14295/13974/14116 | 115.12 | 24.87 | 163.68 | 125.83 | 1.3 | 61.86 |
| T1 | 5805/5809/5783 | 71.99 | 26.02 | 118.17 | 114.23 | 1.31 | 49.73 |
| T2 | 12865/12776/12730 | 135.45 | 18.25 | 187.5 | 296.75 | 1.52 | 56.07 |
| T2-c1 | 13707/13612/13549 | 131.71 | 17.17 | 192.49 | 220.86 | 1.32 | 43.6 |
| T2-c4 | 10061/10233/10594 | 86.8 | 25.91 | 130.67 | 262.93 | 1.37 | 60.23 |
| T3a | 6130/7033/6323 | 50.61 | 16.66 | 77.91 | 313.26 | 1.34 | 49.77 |
| T3a-c1 | 11122/11118/11212 | 213.09 | 17.26 | 235.67 | 360.45 | 1.48 | 50.9 |
| T3a-c4 | 4728/4709/4482 | 27.93 | 10.75 | 38.83 | 233.7 | 1.35 | 50.28 |
| T3b | 8977/9165/8978 | 182.27 | 28.43 | 238.92 | 778.57 | 1.58 | 54.36 |
| T3b-c1 | 11606/11570/11573 | 328.22 | 21.93 | 352.24 | 487.59 | 1.54 | 47.68 |
| T3b-c4 | 6855/6504/6671 | 65.77 | 23.14 | 98.36 | 481.3 | 1.4 | 53.43 |
| W120-T0 | 15061/15159/14495 | 71.97 | 54.43 | 158.47 | 119.28 | 1.23 | 69.91 |
| W120-T2 | 13362/13319/13085 | 121.4 | 49.91 | 209.69 | 228.33 | 1.39 | 52.13 |

- **Decomposition [Fact].** The per-school time is dominated by the start phase: 61-93 % of the per-school median in the medium arms (90-93 % in T3a-c1 and T3b-c1; 45 % and 58 % in the wide arms W120-T0 and W120-T2, where statements cost 50-54 ms), statements 11-28 ms in medium arms and 50-54 ms in wide arms. The caller's wall time equals the aggregator's own `elapsedMs` within 0-5 ms. Measured per-school total (T0: 164 ms median) agrees with the 175 ms estimate derived in section 4 finding 1.
- **Pool churn [Fact].** In T0 one treatment window opened 14,295 pools, every one evicted for capacity, about 140 opens per aggregation request (this count includes pools opened by school traffic). 24 pools (T1) cut opens to 5,805 per window. No tested shape within the budget removes churn, because the pool cap (10-48) is below 120 schools [Derived].
- **Host load [Fact].** Process CPU 1.2-1.6 cores and host CPU 44-70 % on the 4-vCPU runners; Node event-loop delay p99 in the worst treatment window of each arm 114-779 ms (16 ms in C30-T0). **[Hypothesis]** the single JavaScript thread, not the database, limits how fast pools and connections can be set up at higher K; this experiment did not separate it from PostgreSQL backend start-up.

### 11.3 Consistency with the PR #181 baseline [Fact / Derived]

Run A and T0 used the same configuration (10 x 5, K=5) on the same runner CPU model (EPYC 9V74): p95 5,063 ms against 5,080-5,126 ms. This reproduces the headline. It does not reproduce every figure: run A saw 23 of 44 requests over the deadline (52 %), T0 saw 242 of 300 (81 %); the two experiments used different window lengths and sample sizes, and I did not establish the reason. Run B and T1 (24 x 2, K=5, also on EPYC 9V74) agree on the direction (no capacity waiters, p95 about 5.0 s versus 4.5-4.8 s) but differ in deadline violations (4 of 48 versus 0 of 300).

### 11.4 Evidence-quality caveats (read before using any comparison)

1. **Runner hardware was not uniform.** The evidence files record five CPU models across the 15 arms (8 on EPYC 9V74, 2 on EPYC 7763, 2 on EPYC 9V45, 2 on Xeon 6975P-C, 1 on Xeon 6973P-C; 16.5-16.8 GB RAM). The original PR #188 experiment report has been corrected in this PR branch: it now records the per-arm CPU mapping rather than describing all arms as one Intel Xeon 6975P-C runner. The arm-to-CPU mapping is also shown in the table in 11.2.
2. **Consequence.** Same-model arms are more comparable than different-model arms, but are not controlled comparisons: each arm ran on a separate, concurrently executing runner, and runner state/co-tenancy was not controlled. For context, T0 vs T1 (both 9V74) shows fewer pool opens and no deadline violations for T1, while p95 remains 4.5-5.1 s; T0 vs W120-T0 (both 9V74) shows the wide profile adds about 30 ms of statement time per school without changing the D15 outcome; T2-c4, T3b and T3b-c4 (all 9V74, K 12-24, 2-4 clients) all fail with p95 5.25-5.39 s. These are descriptive same-model observations, not randomized or crossover comparisons. The client-count series are additionally confounded by CPU model: T2 uses Xeon 6975P-C at 1 client, EPYC 9V45 at 2, and EPYC 9V74 at 4; T3a uses EPYC 7763 at 1 and 2, EPYC 9V45 at 4; T3b uses Xeon 6973P-C at 1, EPYC 9V74 at 2 and 4. The two near-pass 1-client arms ran on Intel Xeon runners, while T3a at 1 and 2 clients ran on EPYC 7763 and at 4 clients on EPYC 9V45. Hardware differences may contribute to the observed pattern, but the experiment did not test that hypothesis; do not attribute the T3a pattern to CPU model or concurrency alone.
3. **T2 client-count interpretation remains unresolved** [Fact / Limitation]: T2-c1 (medium profile, one client, Xeon 6975P-C) gave p95 2.94-3.08 s; T2 (medium, two clients, EPYC 9V45) gave 5.04-5.07 s; W120-T2 (wide, two clients, Xeon 6975P-C) gave 5.06-5.09 s. The one-client and wide two-client arms share a CPU model and pool/K settings but differ in data profile and ran on separate runners; the medium two-client arm ran on another CPU model. These observations cannot isolate client-count effects.
4. **Other documented limitations.** Arms ran in parallel on separate runners, so order alternates only inside each arm, not across arms. Latency confidence intervals were not calculated (only the error-rate bound); per-repetition values are shown instead, three repetitions per arm share one runner, and p99 rests on about 100 requests. Synthetic uniform schools, one shared host for load generator, pools and PostgreSQL, default PostgreSQL settings, a fixed candidate list (the public-schema population read is unmeasured), no `pg_stat_statements`, no network latency to the database, and 4-vCPU CI runners that say nothing about production hardware.

### 11.5 What PR #188 proves and does not prove

**Proves (within this synthetic environment):**

- With this runtime, no tested synchronous configuration meets D15 on any of the runner types observed: pools x connections 10 x 5, 24 x 2, 48 x 1; K 5, 12, 24; 1, 2 and 4 aggregation clients; `medium` and `wide` data. The criteria that fail are p95 (always), the saturation semantics (always) and, in most arms, p99, the deadline and waiters.
- The closest results (T2-c1 and T3b-c1: p99 3.0-3.3 s, no deadline violations, zero waiters, p95 2.94-3.21 s) need a single aggregation client, miss p95 in 5 of 6 repetitions by up to 7 %, and still produce 15-18 deadline-violating responses under saturation. They ran on Xeon runners (11.4).
- Per-school pool/connection start-up, not SQL, is the largest measured share of per-school time (finding 1, finding 4 and finding 5 of section 4 move from hypothesis to measured for pool churn; PostgreSQL backend start versus JavaScript set-up cost remain inseparable).
- Capacity-wait queueing is not the main cause (consistent with finding 2); K per request multiplies pressure (finding 7: 14-16 steady-state waiters at 4 clients for T2).
- Aggregation raises school-request latency by about 8-43x at 120 schools without raising errors (finding 8, now quantified).

**Does not prove:**

- That any configuration is better than another on equal hardware beyond the descriptive same-model observations in 11.4; the T2 versus T3 and client-count rankings in the PR #188 report should be read as indicative only.
- That synchronous aggregation could never meet D15 on a dedicated or larger host, with a connection pooler, or with a different pool design; the 30-school arms show the same runtime finishes in 0.24-0.40 s at p95.
- Anything about production capacity, real schools, real table sizes in tables other than the five populated, the public population read, multiple API replicas, or interaction with normal traffic on the same process.
- What a bounded reader path (section 5 A3) or a materialised read model (section 5 B) would achieve; neither was built or measured.

### 11.6 Reassessment of the two options

**Decision gates from section 8, applied to the PR #188 evidence**

| Gate | Result | Basis |
|---|---|---|
| G0 decomposition | Met for pool/connection set-up in the medium arms | Start phase is 61-93 % of per-school time in the medium arms (45-58 % in the wide arms); it is not split further into pool admission, backend creation and JavaScript set-up |
| G1 go to a runtime-change proposal | **Not met** | No arm passes all criteria in every repetition |
| G2 no-go for synchronous | **Triggered** | The best arms still miss p95 and the saturation/deadline semantics (the 4-client T3a arm lowers p50 to 3.6 s but still fails p95, p99 and the deadline) |
| G3 representativeness | **Open (owner decision)** | The runners were shared and heterogeneous; the owner has not stated that this environment is representative |

**Option A, synchronous remediation**

| Sub-option | Status after PR #188 |
|---|---|
| A1 pools and K through environment settings | **Tested and exhausted within the budget.** Five pool/K shapes (10 x 5 K5, 24 x 2 K5, 24 x 2 K12, 48 x 1 K12, 48 x 1 K24), most at 1, 2 and 4 clients (11 medium-profile arms plus 2 wide): none passes. More pools help churn (T1) but raising K or client count did not scale on these runners |
| A2 process-wide admission and school-traffic priority | **Untested.** It would pin aggregation to one concurrent request, the closest measured shape, which still misses p95 narrowly and fails saturation. It does not reduce per-school cost, so it cannot be expected to pass on its own **[Hypothesis]** |
| A3 bounded reader path that avoids a new pool and connection per school | **Targets the measured bottleneck but is unproven.** Pool set-up is the largest share of per-school time, so it is the only synchronous lever aimed at it. It touches the pool manager's invariants (bounded pools, per-connection `search_path` isolation), so it needs its own review, and no evidence says what it would deliver. If set-up cost vanished, per-school time would approach the 11-28 ms statement time **[Hypothesis, upper bound, ignores contention]** |
| A4 query shape | Still low value: statements are 11-28 ms against 118-240 ms per school |
| A5 deadline and timeout mechanics | Still useful for the deadline overruns (up to +990 ms observed at K=24 with 4 clients) but cannot fix p95 and must not redefine the thresholds |

**Option B, materialised read model (S6-style)**

- Supported by PR #188: the cost of reading one school through the current path is now measured (about 118-240 ms per school, 14-29 s of gate-slot time for a full pass at K=1 **[Derived]**), which is acceptable for a background sweep but not for a request; the aggregation measurably slows school traffic (8-43x p95), so a sweep would need low concurrency and throttling **[Hypothesis]**; coverage and honesty semantics held everywhere, so they can be reused.
- Not supported or measured: no S6 component was built or load-tested; staleness tolerance is still an owner decision; the platform-table read, the refresh job, backfill, the privacy review of a platform table holding derived tenant counts and the executor choice (section 5 B) are unchanged open questions. B does not remove the per-school cost; it moves it off the request path.

### 11.7 Recommendation (supersedes sections 6 and 7 where they differ)

1. **An S6 design review is now the more defensible next planning step.** Gate G2 is triggered, the synchronous levers that need only settings are exhausted, and the closest synchronous shape needs one concurrent aggregation, still misses p95 and fails the saturation criterion. Request the review from the owner as a separate approval; this report does not design or start S6.
2. **A further synchronous runtime proposal is not evidence-supported as a committed remedy.** A3 is the only synchronous idea aimed at the measured bottleneck. Treat it as an alternative to be compared inside the S6 design review (so one decision covers both), not as a separate runtime-change task, unless the owner wants it scoped on its own.
3. This **differs from the PR #188 report**, which recommended a separately scoped runtime-change proposal (option a). The change is deliberate: it rests on G2 and on the hardware finding in 11.4, which was not available when that report was written.
4. **Before relying on any client-count or T2-versus-T3 ranking**, repeat the near-pass arms (T2-c1, T3b-c1) and a T3a arm on identical, ideally dedicated, hardware, with latency percentile intervals. This is a diagnostic, not a prerequisite for the S6 review, because the G2 conclusion does not depend on the ranking: the best arms ran on Xeon runners and still missed.
5. D15 stays **not passed**; S5 stays blocked; no production capacity may be inferred from 120 synthetic schools on shared 4-vCPU runners.

### 11.8 Open items for the owner

- Is a dedicated or larger test host an acceptable "representative" environment (G3)? Which latency criterion applies to saturation responses that end a few milliseconds after the deadline?
- The original experiment report hardware statement has been corrected in this PR branch; verify the per-arm mapping against the committed evidence before acceptance.
- Staleness tolerance and sweep ownership for any S6 design (unchanged from section 9).
- Delete the throwaway branches `diag/d15-diagnostic-r1`, `-r2`, `-r3` and older `diag/*` (the sandbox cannot delete branches).

### 11.9 Validation of this update

Documentation only. Every figure in 11.2-11.4 was produced by script from the committed per-arm JSON and `summary.json` (CPU model from each file's `environment.cpuModel`; start share from `perSchoolMs`; overrun from pooled `max`), and the tables were generated rather than typed. `git diff 673da0f c818cdc -- apps/api/src` is empty. The PR #181 figures in 11.3 were read from the two committed generation-1 JSON files. No application test applies and none was changed.

# R5.2 / D15 controlled tenant aggregation diagnostic and treatment experiment (Issue #184)

**SYNTHETIC MEASUREMENT. Not production data and not a production-capacity claim.**
All numbers come from a disposable `postgres:16` service container on a shared GitHub Actions runner, synthetic schemas, and the existing harness. D15 remains **NOT PASSED**. This report authorizes no S5, S6, runtime tuning, deployment or threshold change.

Labels used below: **[measured]** read directly from the committed evidence; **[derived]** arithmetic on measured values; **[hypothesis]** an explanation not proven by this experiment; **[unavailable]** not observable here.

## 1. What was run

- Harness: `apps/api/scripts/tenant-aggregation-harness.ts` (extended in place, harness-only). Code under test: PR #188 head `a2c19a7ecc0f48406ad0d47878f161504a1ee444` (both rounds printed this SHA); base `analytics-module` `34c7a4ae0513ef87be2102c3dfe7b89b80ce0feb`.
- Runs: round 1 = Actions run `51817924227` (branch `diag/d15-diagnostic-r1`), round 2 = run `51859692375` (branch `diag/d15-diagnostic-r2`). Each arm ran in its own job with its own fresh PostgreSQL container, so arms ran in parallel on separate runners, not in alternating order. Order alternates **inside** each arm (control/treatment pair 1, treatment/control pair 2, control/treatment pair 3).
- Identical seed (`--run-id d15e0001`), 6 active schools, 20 school-traffic clients, aggregation think time 500 ms, per-school timeout 2000 ms, request deadline 5000 ms, 3 repetitions per arm, 10 sequential idle runs (first = cold, rest = warm), treatment windows extended until at least 100 aggregation requests (cap 600 s), control window 60 s, 10 s warm-up discarded, one saturation phase (4x clients, 30 s) and four fault scenarios per arm.
- Control = the same school traffic with no aggregation. Error rates are compared with a one-sided 95 % upper bound.
- Evidence: `docs/backend/evidence/d15-experiment/` (`r1-*.json`, `r2-*.json` per arm, trimmed of raw per-sample arrays; `summary.json` is derived from them by script). Full raw files were uploaded as workflow artifacts `arm-<id>` (artifact download is blocked from my sandbox, so they are not re-verified here).

### Arms

| Arm | Schools | Profile / read | Pools x conns | Requested K -> effective K | Agg. clients | Round |
|---|---|---|---|---|---|---|
| T0 | 120 | medium / Student | 10 x 5 (70) | 5 -> 5 | 2 | 1 |
| T1 | 120 | medium / Student | 24 x 2 (68) | 5 -> 5 | 2 | 1 |
| T2 | 120 | medium / Student | 24 x 2 (68) | 12 -> 12 | 2 | 1 |
| T3a | 120 | medium / Student | 48 x 1 (68) | 12 -> 12 | 2 | 2 |
| T3b | 120 | medium / Student | 48 x 1 (68) | 24 -> 24 | 2 | 2 |
| T4 (T2 @ 1 client) | 120 | medium / Student | 24 x 2 | 12 | 1 | 2 |
| T4 (T2 @ 2 clients) | = T2 above | | | | 2 | 1 |
| T4 (T2 @ 4 clients) | 120 | medium / Student | 24 x 2 | 12 | 4 | 2 |
| C30-T0 / C30-T2 | 30 | medium / Student | as T0 / T2 | 5 / 12 | 2 | 1 |
| W120-T0 / W120-T2 | 120 | wide / S5-shaped | as T0 / T2 | 5 / 12 | 2 | 1 |

The pool-size figure in brackets is public pool 20 + tenant pools x connections, the per-process worst case. T3 was chosen from round 1: fewer connections per pool (T1 vs T0) cut connection start-up time, so T3a/T3b push that to one connection per pool within the budget. T3 did **not** improve results (section 3), so T2 with one client is the best measured budget-compliant configuration. T4 was run on T2 (the T3 variants were not carried into T4 because they were worse).

### Budget checks (the checker was not bypassed)

- `npm run check:db-budget` ran unchanged in every job and passed: `max_connections 500 - reserved 28 = available 472`, committed 448, headroom 24.
- The harness preflight evaluated each candidate with the same `evaluateDeploymentBudget` against an in-memory copy of the manifest (real file untouched) plus the live `max_connections` (100): T0 = 70, T1/T2/T3/T4 = 68 per process, all within the api `processBudget` 70 and the live limit. No arm was rejected. A candidate above 70 (for example 24 x 5 = 140) is rejected by the preflight with exit code 3 and nothing is run (unit-tested; not run as an arm).

### Environment [measured]

Node v22.24.0, 4 vCPU Intel Xeon 6975P-C, 16.5 GB, PostgreSQL 16.16 default settings (`max_connections 100`, `shared_buffers 128MB`, `work_mem 4MB`), load generator, application pools and PostgreSQL on the same host. Synthetic row counts per school: medium profile = documented in the PR #181 write-up; wide profile = 1000 Student, 60 Staff, 1060 Membership, 3000 Payment (+1 LedgerAccount), every school identical (`data.rowCountsPerSchool` in each wide evidence file). Pool settings per arm are in `environment.pool` and `environment.poolEnvOverrides`.

## 2. Results (treatment arm, per repetition) [measured]

p95 / p99 / max in ms; n = treatment aggregation requests per repetition; viol = requests over the 5000 ms deadline; waiters = steady-state `capacityWaiters` maximum.

| Arm | n | p95 (3 reps) | p99 (3 reps) | max | viol | waiters | School p95 ms ctrl -> treat | Error delta (upper 95 %) | Failed D15 checks |
|---|---|---|---|---|---|---|---|---|---|
| T0 | 100 | 5126, 5112, 5080 | 5330, 5246, 5095 | 5368 | 82, 82, 78 | 6 | 10-12 -> 214-221 | 0.00 pp (0.0021) | p95, p99, deadline, waiters, semantics |
| T1 | 100 | 4765, 4529, 4688 | 4958, 4549, 4729 | 4964 | 0, 0, 0 | 0 | 7-10 -> 82-83 | 0.00 pp (0.0019) | p95, semantics |
| T2 | 101 | 5041, 5059, 5070 | 5121, 5247, 5213 | 5257 | 12, 10, 8 | 6 | 6-8 -> 230-264 | 0.00 pp (0.0024) | p95, p99, deadline, waiters, semantics |
| T3a | 100 | 5126, 5026, 5086 | 5286, 5114, 5146 | 5359 | 40, 27, 40 | 0 | 8-9 -> 112-120 | 0.00 pp (0.0020) | p95, p99, deadline, semantics |
| T3b | 101 | 5368, 5363, 5344 | 5729, 5586, 5517 | 5761 | 61, 65, 59 | 6 | 7-10 -> 192-204 | 0.00 pp (0.0023) | p95, p99, deadline, waiters, semantics |
| T2 @ 1 client | 100 | **2942, 3005, 3076** | **3002, 3045, 3108** | 3117 | 0, 0, 0 | 0 | 5-8 -> 144-148 | 0.00 pp (0.0019) | p95 (reps 2, 3), semantics |
| T2 @ 4 clients | 103 | 5253, 5096, 5280 | 5314, 5220, 5401 | 5529 | 62, 38, 80 | 14-16 | 8 -> 202-277 | 0.00 pp (0.0033) | p95, p99, deadline, waiters, semantics |
| W120-T0 (wide) | 100 | 5097, 5079, 5086 | 5302, 5153, 5133 | 5380 | 57, 63, 77 | 6 | 8-12 -> 189-204 | 0.00 pp (0.0021) | p95, p99, deadline, waiters, semantics |
| W120-T2 (wide) | 101 | 5076, 5092, 5057 | 5139, 5341, 5088 | 5354 | 13, 15, 15 | 6 | 6-9 -> 186-206 | 0.00 pp (0.0023) | p95, p99, deadline, waiters, semantics |
| C30-T0 (30 schools) | 148 | 389, 400, 333 | 535, 473, 355 | 594 | 0 | 1-2 | 9-12 -> 68-71 | 0.00 pp (0.0031) | waiters (and only 30 schools) |
| C30-T2 (30 schools) | 170 | 243, 260, 261 | 262, 306, 379 | 394 | 0 | 1 | 6-7 -> 36-38 | 0.00 pp (0.0026) | waiters (and only 30 schools) |

- Sample sizes meet the minimums (p95 20, p99 100, pool samples 20) in every 120-school arm, so p99 is evaluated, not inconclusive. T2 @ 1 client rep 1 had p95 2942 ms (under 3000) but reps 2 and 3 did not, and the pooled p95 over 300 requests was 3024 ms.
- Error rate: zero errors in control and treatment in every arm; the increase is 0.00 pp with an upper 95 % bound of 0.002-0.003 pp, within the 0.1 pp limit.
- Cold vs warm (10 sequential, idle runs): cold first run 4895-5090 ms for every 120-school arm (at the deadline, so the first request after start is partial or at the limit); warm median 3075 ms (T2 @ 1 client) to 5035 ms (T3b). At 30 schools cold was 1147-1373 ms and warm 121-156 ms.
- Coverage/timeout semantics: all 346-373 checked responses per arm had zero invariant violations (partial coverage always carried `complete:false` and a `null` total; the 503 path was well formed). Scenarios "partial unreadable", "all unreadable -> 503" and "deadline" passed in every arm. The **stuck-tenant** scenario failed in every arm except T2 @ 1 client: coverage was correct (119 schools read, 1 timeout, `null` total) but the request ended at 5003-5015 ms, 3-15 ms past the 5000 ms deadline; with one client it ended at 4248-4813 ms and passed. Saturation (4x clients) produced 15-77 deadline violations per arm (section 4).

## 3. Where the time goes [measured, per school, median over the 3 treatment windows]

| Arm | Pools opened per window | Start (pool admission + connect + BEGIN) | Body (statements) | Total per school | Event-loop p99 (max over windows) | Host CPU | Process cores |
|---|---|---|---|---|---|---|---|
| T0 | 14116 | 115 ms | 25 ms | 164 ms | 126 ms | 62 % | 1.3 |
| T1 | 5805 | 72 ms | 26 ms | 118 ms | 114 ms | 50 % | 1.3 |
| T2 | 12776 | 135 ms | 18 ms | 188 ms | 297 ms | 56 % | 1.5 |
| T3a | 6323 | 51 ms | 17 ms | 78 ms | 313 ms | 50 % | 1.3 |
| T3b | 8978 | 182 ms | 28 ms | 239 ms | 779 ms | 54 % | 1.6 |
| T2 @ 1 client | 13612 | 132 ms | 17 ms | 192 ms | 221 ms | 44 % | 1.3 |
| T2 @ 4 clients | 10233 | 87 ms | 26 ms | 131 ms | 263 ms | 60 % | 1.4 |
| C30-T0 | 5361 | 31 ms | 16 ms | 51 ms | 16 ms | 71 % | 0.9 |

- [measured] Aggregation work per school is dominated by "start" (about 70-80 % of the school's time), not by the statements (17-28 ms) or COMMIT/release (2-3 ms). In T0 every opened pool was evicted for capacity (14295 opened, 14295 capacity evictions, ~14000 capacity waits in one window): pools are created and closed continuously.
- [measured] The caller's wall time and the aggregator's own `diagnostics.elapsedMs` agree to within 0-5 ms, so the time is inside the aggregation, not in HTTP or queueing outside it.
- [derived] Pool churn is structural for any cap below the school count: 120 schools cycle through 10-48 pool slots, so almost every school read needs a new pool. T1 (24 pools) opens about 60 % fewer pools than T0 and lost its deadline violations; more pools only help while the runner can open connections fast enough.
- [measured] Raising K did not scale: from K=5 to K=12 (T1 -> T2) the per-school start time rose (72 -> 135 ms), the event-loop p99 rose (114 -> 297 ms) and capacity waiters returned. K=24 (T3b) was worse (start 182 ms, event-loop p99 779 ms). With 48 x 1 (T3a) start time was low (51 ms) but the single connection per pool starves the school traffic path under load.
- [measured] The aggregation raises school-request p95 by 10-30x in every 120-school arm (for example 10 ms -> 220 ms in T0, 5-8 -> 144-148 ms in T2 @ 1 client) with unchanged error rates. D15 has no school-latency criterion, so this does not fail D15, but it is a cost the owner should weigh.
- [hypothesis] The per-school start cost is mostly PostgreSQL backend creation (fork, authentication) plus Node pool object creation on a shared 4-vCPU runner (process 1.3-1.6 cores, host 44-71 %). PostgreSQL backend start-up and the pool opens contend for CPU with the load generator. The experiment cannot separate those two costs and cannot say how a production host with network latency or a connection pooler would behave.
- [unavailable] Per-statement server-side timings (no `pg_stat_statements`), network latency between application and database (same host), and a production-sized database host.

## 4. D15 criteria

Criteria exactly as in the roadmap (thresholds unchanged in `harness-stats.ts`): 120 schools, p95 <= 3000 ms, p99 <= 5000 ms, no request over the hard deadline, `capacityWaiters` zero and not growing at steady state, error-rate increase <= 0.1 pp, correct coverage/timeout semantics under saturation.

- **No arm passes.** Overall verdict `threshold_failed` for every 120-school arm.
- Best case, T2 with one aggregation client: p99 met (3.0-3.1 s), deadline met, waiters met, error rate met, but p95 is 2942 / 3005 / 3076 ms (pooled 3024 ms): failed by 1-3 %. Its stuck-tenant scenario passed, but the saturation phase (4 clients) still produced 15 deadline violations, and a result with more than one client already fails.
- T1 has no deadline violations and zero waiters at 2 clients, but p95 is 4.5-4.8 s and saturation produced 35 deadline violations.
- Saturation behaviour is correct in coverage terms (all responses honest) but, in every arm, many saturated requests end at or past the deadline (see per-arm `semantics.saturation`).

## 5. Findings

1. [measured] D15 latency is not met with synchronous aggregation under any tested pool shape; the closest case needs a single aggregation client and is still over p95 by a few percent.
2. [measured] The aggregation cost is dominated by per-school pool/connection start-up (about 115-135 ms of a ~165-190 ms school read at default-like settings), not by SQL (17-28 ms) and not by the wide S5 tables (wide body time 50-54 ms vs 17-25 ms, but the same ~5 s deadline outcome).
3. [measured] Within the 70-connection process budget the pool cap (10-48) is below 120 schools, so pools are opened and closed on almost every read. No budget-compliant pool shape tested removes that.
4. [measured] Concurrency hurts: 1 client p95 ~3.0 s, 2 clients ~4.5-5.1 s, 4 clients ~5.1-5.3 s with growing waiters (14-16 at 4 clients). On this runner the shared CPU, not the pool size, becomes the limit above one client.
5. [measured] Wide S5-shaped tables add ~30 ms of statement time per school and do not change the pass/fail outcome.
6. [measured] 30 schools run in 0.3-0.4 s p95 with K=5, so the problem scales with school count and pool churn.

## 6. Limitations

- One shared runner per arm (4 vCPU, load generator + PostgreSQL + app pools on the same host); results describe this environment only. Arms ran on different runners at the same time, so small cross-arm differences (a few percent) are not meaningful; only the large effects above should be relied on.
- Three repetitions per arm and ~100 treatment requests per repetition (just enough for p99); p99 estimates are noisy. Confidence limits are given for error rates only.
- Synthetic, uniform schools (every school has the same row counts); no production tenant, no customer data, and no claim that 120 real schools exist.
- The harness reads a fixed candidate list; the public-schema population read is not measured. The deadline check treats any request over 5000 ms as a violation (3-15 ms of timer slack counted), as in PR #181.
- `pg_stat_statements` is not available; PostgreSQL observations are `pg_stat_activity` / `pg_stat_database` samples only.
- T3 explored only 48 x 1 (plus K 12 and 24); other budget-compliant shapes (for example fewer public connections) were not run because the public pool size is outside this issue's scope.

## 7. Cleanup evidence [measured]

Every arm reported `cleanup: { schemasRemaining: 0 }` (11 of 11 arms; 30-school arms created 30 schemas, the others 120) and each job's final query `select count(*) from pg_namespace where nspname like 'harness\_s2\_%'` printed `0`. No production, staging or customer database was touched; only the CI-provisioned `schoolos_test` containers, discarded with the jobs. The throwaway branches `diag/d15-diagnostic-r1` and `diag/d15-diagnostic-r2` must be deleted by the owner (branch deletion is blocked from my sandbox).

## 8. Recommendation

Choose **(a): a separately scoped runtime-change proposal backed by the measured bottleneck**, to be reviewed by the owner before any code is written. The evidence says time goes to creating a tenant pool and connection per school, so pool sizing alone cannot meet D15 within the connection budget. A proposal would examine avoiding a new pool per school read (for example one bounded set of long-lived connections per process that switches schema per school), and must prove it against the same D15 criteria and the same budget gate. Do this as a design/proposal only; this experiment authorizes no implementation.

If that proposal cannot meet D15 on a representative host, move to **(b)**, a separate S6 design review (asynchronous or precomputed aggregation). Diagnostics need not be extended first except for one item: re-running T2 at one client on a production-like host would show whether the ~3.0 s p95 is a runner artefact.

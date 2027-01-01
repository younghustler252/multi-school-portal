# R5.2 / D15 controlled tenant aggregation diagnostic and treatment experiment (Issue #184)

**SYNTHETIC MEASUREMENT. Not production data and not a production-capacity claim.**
All numbers come from disposable `postgres:16` service containers on shared GitHub Actions runners, synthetic schemas, and the existing harness. D15 remains **NOT PASSED** in all 15 arms. This report authorizes no S5, S6, runtime tuning, deployment or threshold change.

Labels: **[measured]** read directly from the committed evidence; **[derived]** arithmetic on measured values; **[hypothesis]** an explanation this experiment did not prove; **[unexplained]** observed but not explained; **[unavailable]** not observable here. Every table below was generated from `docs/backend/evidence/d15-experiment/summary.json`, which `build-summary.mjs` derives from the per-arm files in the same directory.

## 1. What was run

- Harness: `apps/api/scripts/tenant-aggregation-harness.ts` (extended in place, harness only). Base `analytics-module` `34c7a4ae0513ef87be2102c3dfe7b89b80ce0feb`. Rounds 1 and 2 ran the harness at PR commit `a2c19a7ecc0f48406ad0d47878f161504a1ee444`; round 3 ran at `b7a7d02f229ea149f8704a88bfcd7331b5343b48`, which differs from it only in documentation and evidence files (`git diff a2c19a7 b7a7d02 -- apps .github` is empty). The SHA each job checked out is printed at the top of its log.
- Actions runs: round 1 `51817924227` (T0, T1, T2, C30, W120), round 2 `51859692375` (T3a/T3b at 2 clients, T2 at 1 and 4 clients), round 3 `51865288653` (T3a/T3b at 1 and 4 clients). Round 3 was added after owner review found T3 had only been run at 2 clients.
- Each arm ran in its own job with its own fresh PostgreSQL container. Arms therefore ran in parallel on separate runners, **not** in alternating order across arms. Order alternates **inside** each arm: control/treatment, treatment/control, control/treatment.
- Identical seed (`--run-id d15e0001`), 6 active schools, 20 school-traffic clients, aggregation think time 500 ms, per-school timeout 2000 ms, request deadline 5000 ms, 3 repetitions, 10 sequential idle runs (first = cold, remaining = warm), 10 s warm-up discarded, one saturation phase (4x clients, 30 s) and four fault scenarios per arm. Treatment windows run until at least 100 aggregation requests were recorded: cap 600 s in rounds 1-2, 900 s in round 3 (T3 at one client needs more time). Every 120-school repetition reached 100 requests (100-103). Control windows are 60 s.
- Control = the same school traffic with no aggregation. Error rates use add-half pseudo-counts and a one-sided 95 % upper bound.
- Evidence: `docs/backend/evidence/d15-experiment/` (`r1-*`, `r2-*`, `r3-*` per arm, trimmed of raw per-sample arrays; `summary.json`; `build-summary.mjs`). Full raw files were uploaded as workflow artifacts `arm-<id>`; artifact download is blocked from my sandbox, so the committed trimmed files are what I checked.

### Arms

T0, T1, T2 are the issue's configurations. **T3 is two budget-compliant variants, T3a and T3b, chosen from round 1**: T1 vs T0 showed that fewer connections per pool lowered connection start-up time, so T3 moves to one connection per pool (48 pools x 1) at K=12 (T3a) and K=24 (T3b). T3 was then measured to be **not better overall than T2** (section 3); that does not change the fact that it is T3 and was run as the issue asked. **T4** = T2 and both T3 variants at 1, 2 and 4 aggregation clients.

| Arm | Schools | Profile / read | Pools x conns (per-process worst case) | Effective K | Aggregation clients |
|---|---|---|---|---|---|
| T0 | 120 | medium / Student | 10 x 5 (70) | 5 | 2 |
| T1 | 120 | medium / Student | 24 x 2 (68) | 5 | 2 |
| T2 (T4 @ 2) / T2-c1 / T2-c4 | 120 | medium / Student | 24 x 2 (68) | 12 | 2 / 1 / 4 |
| T3a (T4 @ 2) / T3a-c1 / T3a-c4 | 120 | medium / Student | 48 x 1 (68) | 12 | 2 / 1 / 4 |
| T3b (T4 @ 2) / T3b-c1 / T3b-c4 | 120 | medium / Student | 48 x 1 (68) | 24 | 2 / 1 / 4 |
| C30-T0, C30-T2 | 30 | medium / Student | as T0, T2 | 5, 12 | 2 |
| W120-T0, W120-T2 | 120 | wide / S5-shaped | as T0, T2 | 5, 12 | 2 |

In every arm the requested K equalled the effective K (`aggregator.concurrencyLimit`, recorded in `load.effectiveConcurrency`): K = min(requested, floor(maxTenantPools / 2)), so 12 for 24 pools and 24 for 48.

### Budget checks (the checker was not bypassed)

- `npm run check:db-budget` ran unchanged in every job and passed (`max_connections 500 - reserved 28 = available 472`, committed 448, headroom 24).
- The harness preflight judged each candidate with the same `evaluateDeploymentBudget` against an in-memory copy of the manifest (the real file is untouched; unit-tested) and the live `max_connections` (100): T0 = 70, all others 68 per process, within the api `processBudget` of 70. No requested arm was rejected, so none had to be recorded as rejected. A candidate above 70 (for example 24 x 5 = 140) is rejected with exit code 3 and writes the rejection as its result without running anything (unit-tested only; it was not run as an arm).

### Environment and data [measured]

Node v22.24.0, 4 vCPU per runner, 16.5-16.8 GB RAM, PostgreSQL 16.16 with default settings (`max_connections 100`, `shared_buffers 128MB`, `work_mem 4MB`); load generator, application pools and PostgreSQL share the same host within each arm. **The 15 arms did not all run on one CPU model.** The committed per-arm `environment.cpuModel` values map as follows: AMD EPYC 9V74 — T0, T1, T2-c4, T3b, T3b-c4, W120-T0, C30-T0, C30-T2 (8 arms); AMD EPYC 7763 — T3a, T3a-c1 (2); AMD EPYC 9V45 — T2, T3a-c4 (2); Intel Xeon 6975P-C — T2-c1, W120-T2 (2); Intel Xeon 6973P-C — T3b-c1 (1). Pool settings per arm are in `environment.pool` and `environment.poolEnvOverrides` of each evidence file (other pool settings are the runtime defaults).

Synthetic row counts per school (identical in every school; `data.rowCountsPerSchool`): **medium** profile 1000 Student (300 bytes padding) and 1000 AuditOutbox (500-byte payload) rows, other tenant tables empty (120 schools: 4.75 MB per school, 805 MB database, 10 320 tables); **wide** profile 1000 Student, 60 Staff (every 10th inactive), 1060 Membership (every 10th suspended), 3000 Payment (all CONFIRMED) and one LedgerAccount, AuditOutbox empty. These are planning assumptions, not customer measurements.

## 2. Results, all arms (treatment aggregation, per repetition) [measured]

p50 is pooled over the three repetitions; p95 / p99 are shown per repetition with the pooled value (n about 300). Latencies in ms. "School p95" is the school-traffic p95 in the control window of each repetition, then in the treatment window.

| Arm | Pools x conns | K | Agg. clients | n per rep | p50 pooled | p95 per rep | p99 per rep | max | Deadline violations per rep | Steady-state waiters per rep | School p95 ms control -> treatment (per rep) | Error delta pp (95 % upper) | Failed D15 checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| T0 | 10x5 | 5 | 2 | 100 / 100 / 100 | 5022 | 5126 / 5112 / 5080 (pooled 5098) | 5330 / 5246 / 5095 (pooled 5264) | 5368 | 82 / 82 / 78 | 6 / 6 / 6 | 10 / 12 / 11 -> 221 / 214 / 218 | 0 (0.0021) | p95, p99, deadline, capacityWaiters, semantics |
| T1 | 24x2 | 5 | 2 | 100 / 100 / 100 | 4402 | 4765 / 4529 / 4688 (pooled 4676) | 4958 / 4549 / 4729 (pooled 4784) | 4964 | 0 / 0 / 0 | 0 / 0 / 0 | 10 / 9 / 7 -> 83 / 82 / 82 | 0 (0.0019) | p95, semantics |
| T2 | 24x2 | 12 | 2 | 101 / 101 / 101 | 3847 | 5041 / 5059 / 5070 (pooled 5054) | 5121 / 5247 / 5213 (pooled 5213) | 5257 | 12 / 10 / 8 | 6 / 6 / 6 | 8 / 8 / 6 -> 264 / 230 / 256 | 0 (0.0024) | p95, p99, deadline, capacityWaiters, semantics |
| T2-c1 | 24x2 | 12 | 1 | 100 / 100 / 100 | 2804 | 2942 / 3005 / 3076 (pooled 3024) | 3002 / 3045 / 3108 (pooled 3084) | 3117 | 0 / 0 / 0 | 0 / 0 / 0 | 8 / 7 / 5 -> 144 / 148 / 148 | 0 (0.0019) | p95, semantics |
| T2-c4 | 24x2 | 12 | 4 | 103 / 103 / 103 | 5004 | 5253 / 5096 / 5280 (pooled 5250) | 5314 / 5220 / 5401 (pooled 5358) | 5529 | 62 / 38 / 80 | 15 / 14 / 16 | 8 / 8 / 8 -> 277 / 202 / 276 | 0 (0.0033) | p95, p99, deadline, capacityWaiters, semantics |
| T3a | 48x1 | 12 | 2 | 100 / 100 / 100 | 4911 | 5126 / 5026 / 5086 (pooled 5086) | 5286 / 5114 / 5146 (pooled 5225) | 5359 | 40 / 27 / 40 | 0 / 0 / 0 | 8 / 9 / 9 -> 116 / 120 / 112 | 0 (0.002) | p95, p99, deadline, semantics |
| T3a-c1 | 48x1 | 12 | 1 | 100 / 100 / 100 | 5013 | 5143 / 5128 / 5130 (pooled 5140) | 5279 / 5208 / 5195 (pooled 5208) | 5330 | 63 / 68 / 62 | 0 / 0 / 0 | 9 / 8 / 7 -> 105 / 98 / 101 | 0 (0.0018) | p95, p99, deadline, semantics |
| T3a-c4 | 48x1 | 12 | 4 | 103 / 103 / 103 | 3608 | 4054 / 5051 / 4749 (pooled 5003) | 5010 / 5130 / 5342 (pooled 5135) | 5434 | 3 / 9 / 5 | 0 / 0 / 0 | 7 / 8 / 5 -> 103 / 93 / 92 | 0 (0.0027) | p95, p99, deadline, semantics |
| T3b | 48x1 | 24 | 2 | 101 / 101 / 101 | 5014 | 5368 / 5363 / 5344 (pooled 5363) | 5729 / 5586 / 5517 (pooled 5727) | 5761 | 61 / 65 / 59 | 6 / 6 / 6 | 10 / 9 / 7 -> 192 / 204 / 197 | 0 (0.0023) | p95, p99, deadline, capacityWaiters, semantics |
| T3b-c1 | 48x1 | 24 | 1 | 100 / 100 / 100 | 2956 | 3065 / 3031 / 3205 (pooled 3161) | 3211 / 3100 / 3327 (pooled 3296) | 3341 | 0 / 0 / 0 | 0 / 0 / 0 | 5 / 5 / 6 -> 114 / 110 / 122 | 0 (0.002) | p95, semantics |
| T3b-c4 | 48x1 | 24 | 4 | 103 / 103 / 103 | 4869 | 5382 / 5391 / 5396 (pooled 5391) | 5456 / 5529 / 5744 (pooled 5563) | 5990 | 57 / 32 / 47 | 7 / 4 / 3 | 7 / 8 / 7 -> 197 / 173 / 181 | 0 (0.0031) | p95, p99, deadline, capacityWaiters, semantics |
| W120-T0 | 10x5 | 5 | 2 | 100 / 101 / 101 | 5015 | 5097 / 5079 / 5086 (pooled 5093) | 5302 / 5153 / 5133 (pooled 5302) | 5380 | 57 / 63 / 77 | 6 / 6 / 6 | 12 / 10 / 8 -> 204 / 198 / 189 | 0 (0.0021) | p95, p99, deadline, capacityWaiters, semantics |
| W120-T2 | 24x2 | 12 | 2 | 101 / 100 / 101 | 3736 | 5076 / 5092 / 5057 (pooled 5072) | 5139 / 5341 / 5088 (pooled 5154) | 5354 | 13 / 15 / 15 | 6 / 6 / 6 | 8 / 9 / 6 -> 204 / 206 / 186 | 0 (0.0023) | p95, p99, deadline, capacityWaiters, semantics |
| C30-T0 | 10x5 | 5 | 2 | 148 / 147 / 153 | 299 | 389 / 400 / 333 (pooled 370) | 535 / 473 / 355 (pooled 452) | 594 | 0 / 0 / 0 | 2 / 1 / 1 | 9 / 12 / 11 -> 70 / 71 / 68 | 0 (0.0031) | capacityWaiters |
| C30-T2 | 24x2 | 12 | 2 | 170 / 170 / 166 | 216 | 243 / 260 / 261 (pooled 255) | 262 / 306 / 379 (pooled 306) | 394 | 0 / 0 / 0 | 1 / 1 / 1 | 6 / 7 / 6 -> 37 / 36 / 38 | 0 (0.0026) | capacityWaiters |

- Sample sizes meet the minimums (p95 20, p99 100, pool samples 20) in every arm, so p99 is evaluated rather than inconclusive; no D15 check was inconclusive.
- Error rate: zero errors in control and treatment in every arm (pooled over the three repetitions: 65 800-68 900 control and 40 500-243 600 treatment school requests per arm); increase 0.00 pp, 95 % upper bound 0.0018-0.0033 pp, within the 0.1 pp limit.
- Cold vs warm (10 sequential idle aggregations, `latencyMs.coldFirstRunMs` and `latencyMs.p50` in each file): in 120-school arms the cold first run was 4895-5116 ms (at or near the 5 s deadline) and the warm median 3075-5035 ms; at 30 schools cold 1147-1373 ms and warm 121-156 ms.
- Coverage/timeout semantics [measured]: all 346-640 responses checked per arm (all 15 arms: zero invariant violations) had zero invariant violations (partial coverage always carried `complete:false` and a `null` total; the 503 path was well formed). The "partial unreadable", "all unreadable -> 503" and "deadline" scenarios passed in every arm. The **stuck-tenant** scenario passed only in C30-T0, C30-T2, T2-c1 and T3b-c1. In the other 11 arms it failed because the request ended at 5003-5015 ms (3-15 ms past the 5000 ms deadline) in one or more of its three runs, even though coverage was correct (119 read, 1 timeout, `null` total); in T3b (2 clients) two of three runs also left 21-22 schools unread by timeout, still honestly reported.
- Saturation (4x clients, 30 s): 15-77 aggregation requests per arm ended over the deadline in every 120-school arm (counts in the next tables); coverage was honest in all of them. At 30 schools there were none.
- Even at 30 schools steady-state `capacityWaiters` was 1-2 [measured], so the "zero waiters" criterion is not met at that size either.

## 3. T2 vs T3 at 1, 2 and 4 aggregation clients [measured]

| Clients | Config | n | p50 | p95 (3 reps) | p99 (3 reps) | max | Deadline violations (3 reps) | Steady-state waiters | Pools opened per window | School p50 ctrl -> treat | School p95 ctrl -> treat | School p99 treat | Saturation: requests over deadline | Failed checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | T2 (24x2, K=12) | 300 | 2804 | 2942 / 3005 / 3076 | 3002 / 3045 / 3108 | 3117 | 0 / 0 / 0 | 0 / 0 / 0 | 13707 / 13612 / 13549 | 3 / 3 / 3 -> 12 / 13 / 13 | 8 / 7 / 5 -> 144 / 148 / 148 | 283 / 326 / 290 | 15 of 24 | p95, semantics |
| 1 | T3a (48x1, K=12) | 300 | 5013 | 5143 / 5128 / 5130 | 5279 / 5208 / 5195 | 5330 | 63 / 68 / 62 | 0 / 0 / 0 | 11122 / 11118 / 11212 | 3 / 3 / 3 -> 15 / 14 / 14 | 9 / 8 / 7 -> 105 / 98 / 101 | 382 / 380 / 379 | 15 of 24 | p95, p99, deadline, semantics |
| 1 | T3b (48x1, K=24) | 300 | 2956 | 3065 / 3031 / 3205 | 3211 / 3100 / 3327 | 3341 | 0 / 0 / 0 | 0 / 0 / 0 | 11606 / 11570 / 11573 | 2 / 2 / 2 -> 5 / 5 / 6 | 5 / 5 / 6 -> 114 / 110 / 122 | 389 / 347 / 392 | 18 of 24 | p95, semantics |
| 2 | T2 (24x2, K=12) | 303 | 3847 | 5041 / 5059 / 5070 | 5121 / 5247 / 5213 | 5257 | 12 / 10 / 8 | 6 / 6 / 6 | 12865 / 12776 / 12730 | 2 / 2 / 3 -> 33 / 30 / 29 | 8 / 8 / 6 -> 264 / 230 / 256 | 386 / 382 / 376 | 37 of 48 | p95, p99, deadline, capacityWaiters, semantics |
| 2 | T3a (48x1, K=12) | 300 | 4911 | 5126 / 5026 / 5086 | 5286 / 5114 / 5146 | 5359 | 40 / 27 / 40 | 0 / 0 / 0 | 6130 / 7033 / 6323 | 3 / 3 / 3 -> 20 / 22 / 20 | 8 / 9 / 9 -> 116 / 120 / 112 | 351 / 352 / 349 | 38 of 48 | p95, p99, deadline, semantics |
| 2 | T3b (48x1, K=24) | 303 | 5014 | 5368 / 5363 / 5344 | 5729 / 5586 / 5517 | 5761 | 61 / 65 / 59 | 6 / 6 / 6 | 8977 / 9165 / 8978 | 3 / 3 / 3 -> 31 / 37 / 36 | 10 / 9 / 7 -> 192 / 204 / 197 | 575 / 753 / 719 | 33 of 48 | p95, p99, deadline, capacityWaiters, semantics |
| 4 | T2 (24x2, K=12) | 309 | 5004 | 5253 / 5096 / 5280 | 5314 / 5220 / 5401 | 5529 | 62 / 38 / 80 | 15 / 14 / 16 | 10061 / 10233 / 10594 | 3 / 3 / 3 -> 63 / 49 / 67 | 8 / 8 / 8 -> 277 / 202 / 276 | 519 / 420 / 507 | 77 of 96 | p95, p99, deadline, capacityWaiters, semantics |
| 4 | T3a (48x1, K=12) | 309 | 3608 | 4054 / 5051 / 4749 | 5010 / 5130 / 5342 | 5434 | 3 / 9 / 5 | 0 / 0 / 0 | 4728 / 4709 / 4482 | 2 / 2 / 2 -> 16 / 16 / 16 | 7 / 8 / 5 -> 103 / 93 / 92 | 297 / 267 / 324 | 40 of 96 | p95, p99, deadline, semantics |
| 4 | T3b (48x1, K=24) | 309 | 4869 | 5382 / 5391 / 5396 | 5456 / 5529 / 5744 | 5990 | 57 / 32 / 47 | 7 / 4 / 3 | 6855 / 6504 / 6671 | 2 / 2 / 3 -> 39 / 33 / 37 | 7 / 8 / 7 -> 197 / 173 / 181 | 521 / 495 / 529 | 60 of 96 | p95, p99, deadline, capacityWaiters, semantics |

Reading the comparison (measured unless marked):

- **1 client.** T2 and T3b both nearly reach the latency limits (T2 p95 2942 / 3005 / 3076 ms, T3b 3065 / 3031 / 3205 ms; p99 3.0-3.3 s; no deadline violations; zero steady-state waiters). Neither meets p95 <= 3000 ms in all repetitions (pooled 3024 ms and 3161 ms). T3a at 1 client is far worse (p95 5.1 s, 62-68 of 100 requests over the deadline).
- **2 clients.** All three fail p95, p99 and the deadline criterion; T2 and T3b also have steady-state waiters (6), T3a has none but 27-40 violations per repetition.
- **4 clients.** T2 degrades further (p95 5.1-5.3 s, 14-16 waiters), while T3a improves markedly (p50 3608 ms, pools opened 4.5-4.7 k versus 10-10.6 k for T2, 3-9 violations per repetition, zero waiters) but still fails p95 (4054 / 5051 / 4749 ms), p99 and the deadline criterion. T3b at 4 clients fails everything (p95 5.4 s).
- **Pool pressure.** T2 shows steady-state waiters at 2 and 4 clients (6, 14-16); T3a shows none at any client count; T3b shows waiters at 2 and 4 clients. T3 variants open fewer pools than T2 at 2 and 4 clients but not at 1 client (T3a/T3b 11.1-11.6 k versus T2 13.6 k).
- **School-request impact.** Aggregation raises school-request latency in every arm: school p95 goes from 5-10 ms (control) to 92-120 ms for T3a, 110-204 ms for T3b and 144-277 ms for T2 (treatment), and school p50 from 2-3 ms to 5-67 ms. T3a interferes least at every client count; T3b is between T3a and T2 at 2 and 4 clients and the lowest of all at 1 client for p50. Error rates are unchanged (0.00 pp) for all.
- **Result.** No T2 or T3 arm meets D15 at any client count. The closest are T2 and T3b at one client (p95 above the limit in 5 of their 6 repetitions, by up to 7 %). The pattern is not monotonic in clients: T2 and T3b get worse with more clients, T3a gets better.
- [unexplained] T3a at 1 client is slower than T3a at 4 clients (p50 5013 vs 3608 ms) although per-school times at one client are not slower in a way that accounts for it (mean 245 ms per school; 117 schools x 245 ms / K=12 would take about 2.4 s, yet requests took about 5 s, so effective parallelism was about half of K). 46 schools failed before starting in the first treatment window. The evidence records peak `connectionsWaiting` of 20 in every T3 one-client window, as it does for T3b-c1 which was fast, so that alone does not explain it. [hypothesis] with several clients reading the same schools in the same order, a pool opened for one request is reused by the next, which would explain the lower pool-open counts and start times at 4 clients; this was not tested directly.

## 4. Where the time goes [measured, per school, median over the three treatment windows]

| Arm | Pools opened per window (med.) | Start ms p50 | Body ms p50 | Total per school ms p50 | Event-loop p99 ms (max) | Host CPU % | Process cores |
|---|---|---|---|---|---|---|---|
| T0 | 14116 | 115.12 | 24.87 | 163.68 | 125.83 | 61.86 | 1.3 |
| T1 | 5805 | 71.99 | 26.02 | 118.17 | 114.23 | 49.73 | 1.31 |
| T2 | 12776 | 135.45 | 18.25 | 187.5 | 296.75 | 56.07 | 1.52 |
| T2-c1 | 13612 | 131.71 | 17.17 | 192.49 | 220.86 | 43.6 | 1.32 |
| T2-c4 | 10233 | 86.8 | 25.91 | 130.67 | 262.93 | 60.23 | 1.37 |
| T3a | 6323 | 50.61 | 16.66 | 77.91 | 313.26 | 49.77 | 1.34 |
| T3a-c1 | 11122 | 213.09 | 17.26 | 235.67 | 360.45 | 50.9 | 1.48 |
| T3a-c4 | 4709 | 27.93 | 10.75 | 38.83 | 233.7 | 50.28 | 1.35 |
| T3b | 8978 | 182.27 | 28.43 | 238.92 | 778.57 | 54.36 | 1.58 |
| T3b-c1 | 11573 | 328.22 | 21.93 | 352.24 | 487.59 | 47.68 | 1.54 |
| T3b-c4 | 6671 | 65.77 | 23.14 | 98.36 | 481.3 | 53.43 | 1.4 |
| W120-T0 | 15061 | 71.97 | 54.43 | 158.47 | 119.28 | 69.91 | 1.23 |
| W120-T2 | 13319 | 121.4 | 49.91 | 209.69 | 228.33 | 52.13 | 1.39 |
| C30-T0 | 5361 | 30.86 | 16.29 | 51.34 | 15.84 | 70.79 | 0.89 |

- [measured] Aggregation time per school is dominated by "start" (pool admission, new connection and BEGIN) rather than by the statements (11-28 ms in medium arms; 50-54 ms in wide arms) or COMMIT and release (2-3 ms). In T0 every opened pool was evicted for capacity (14 295 opened, 14 295 capacity evictions, 13 987 capacity waits in one window).
- [measured] Caller wall time and the aggregator's own `diagnostics.elapsedMs` agree within 0-5 ms (`callerMinusElapsedMax` in each treatment window), so the time is inside the aggregation, not in queueing outside it.
- [derived] Pool churn is structural while the pool cap (10-48) is below the school count (120): schools cycle through the pool slots, so most reads need a new pool. T1 opens about 59 % fewer pools than T0 (5805 vs 14 116 per window) and loses its deadline violations.
- [measured] Raising K did not scale on this runner: T1 to T2 (K 5 to 12) raised per-school start time (72 to 135 ms) and event-loop p99 (114 to 297 ms) and brought back waiters; K=24 with 48 x 1 (T3b) reached event-loop p99 of 779 ms at 2 clients.
- [measured] Aggregation raises school-request p95 by about 5-43x in every arm (for example 10 to 220 ms in T0; 30-school arms 5-8x, 120-school arms 8-43x). D15 has no school-latency criterion, so this does not fail D15, but the owner should weigh it.
- [hypothesis] The start cost is mostly PostgreSQL backend creation plus Node pool creation on a shared 4-vCPU host (process 1.2-1.6 cores in the 120-school arms, host CPU 44-71 %). This experiment cannot separate the two, nor predict behaviour on a production host with network latency or a connection pooler.
- [unavailable] Per-statement server-side timings (no `pg_stat_statements`), application-to-database network latency (same host), production-sized hardware.

## 5. D15 criteria

Criteria as in the roadmap and unchanged in `harness-stats.ts`: 120 schools, p95 <= 3000 ms, p99 <= 5000 ms, no request over the hard deadline, `capacityWaiters` zero and not growing at steady state, error-rate increase <= 0.1 pp, correct coverage/timeout semantics under saturation.

- **No arm passes**; every 120-school arm has verdict `threshold_failed`. The "semantics" check fails in all 120-school arms because saturation produced deadline violations (and, in most, the stuck-tenant request ended a few ms past the deadline).
- Closest to passing: T2 at 1 client (fails p95 in 2 of 3 repetitions, by up to 2.5 %; pooled 3024 ms; semantics fail through 15 saturation deadline violations) and T3b at 1 client (p95 3031-3205 ms; semantics fail through 18). For both, p99, deadline, waiters and error rate are met.
- Best result at more than one client: T3a at 4 clients (p50 3.6 s, p95 4.1-5.1 s). It fails p95, p99 and the deadline criterion.

## 6. Findings

1. [measured] D15 latency is not met by synchronous aggregation under any tested pool shape or client count.
2. [measured] Time is dominated by per-school pool/connection start-up, not SQL; the wide S5 tables add about 30 ms of statement time per school and do not change the outcome.
3. [measured] Within the 70-connection process budget the pool cap is below 120 schools, so pools are opened and closed on most reads; no budget-compliant shape tested removes this.
4. [measured] Behaviour under more clients depends on the configuration (T2 and T3b degrade, T3a improves); there is no single "best concurrency". [unexplained] why T3a behaves this way (section 3).
5. [measured] 30 schools run in 0.24-0.40 s p95 (K=5/12, per repetition), so cost scales with school count and pool churn.

## 7. Limitations

- Each arm used one 4-vCPU shared runner (load generator, PostgreSQL and application pools on that arm's host). The 15 runners were heterogeneous: EPYC 9V74 (8 arms), EPYC 7763 (2), EPYC 9V45 (2), Xeon 6975P-C (2), and Xeon 6973P-C (1), with 16.5-16.8 GB RAM. Arms ran in parallel on separate runners; control/treatment order alternated only within each arm, not across arms. CPU model and runner conditions therefore confound cross-arm comparisons. Matching CPU model is useful context but does not make separate runners controlled or equivalent; treat between-arm differences as descriptive, not causal. The three repetitions inside each arm share one runner and are not independent of that runner's condition.
- Three repetitions and about 100 treatment requests each (just enough for p99); the p99 estimates are noisy. Confidence limits are computed for error rates only; latency percentiles are reported per repetition so spread can be read directly.
- Synthetic, uniform schools; no production tenant, no customer data, no claim that 120 real schools exist. The harness reads a fixed candidate list (the public-schema population read is not measured).
- The deadline check counts any request over 5000 ms (3-15 ms of timer slack included), as in PR #181.
- Only 48 x 1 was explored for T3; other budget-compliant shapes (for example a smaller public pool) were not run because the public pool size is outside this issue.

## 8. Cleanup evidence [measured]

Every arm (15 of 15) reported `cleanup: { schemasRemaining: 0 }` (30-school arms created 30 schemas, the others 120) and the final query `select count(*) from pg_namespace where nspname like 'harness\_s2\_%'` printed `0` in every job log. No production, staging or customer database was used; only the CI-provisioned `schoolos_test` containers, discarded with their jobs. The disposable-database guard was not changed. The owner must delete the throwaway branches `diag/d15-diagnostic-r1`, `diag/d15-diagnostic-r2` and `diag/d15-diagnostic-r3` (branch deletion is blocked from my sandbox).

## 9. Recommendation

Choose **(a): a separately scoped runtime-change proposal backed by the measured bottleneck**, for owner review before any code is written. Time goes to creating a tenant pool and connection per school, and no pool shape or concurrency level within the connection budget met D15. A proposal could examine avoiding a new pool per school read (for example a bounded set of long-lived connections per process that switches schema per school) and must prove itself against the same D15 criteria and budget gate. This experiment authorizes no implementation.

If that proposal cannot meet D15 on a representative host, move to **(b)**, a separate S6 design review. One further diagnostic is worth doing first because two points here are unexplained: re-run the T2 and T3b one-client arms and the T3a arms on a production-like host to see whether the ~3.0 s p95 and the T3a client-count pattern are runner artefacts.

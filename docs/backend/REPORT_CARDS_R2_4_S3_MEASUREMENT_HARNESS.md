# R2.4 S3: staging measurement harness (preparation only)

**Status:** prepared for review. **Not run.** Running it needs separate owner authorization. It adds no S3 admission or scheduling code, no schema or migration change, no dependency and no runtime default. PostgreSQL + Prisma only; MongoDB and Mongoose are out of scope. Every number below is a **measurement-protocol bound for the harness itself** (how much load a run may apply). None is a class-PDF production limit and none approves any D-1 to D-7 value.

Code: `apps/api/scripts/s3-measure/` (`run.ts` CLI, `config.ts` gate and plan, `worker.ts`, `proc-metrics.ts`, `samplers.ts`, `summary.ts`, `derive.ts`, `config.example.json`). Tests: `apps/api/tests/report-cards/s3-measure-harness.test.ts` and `s3-measure-harness.redis.test.ts`.

## 1. What it exercises

The real job body (`ClassPdfJobRunner` inside the school's `TenantContext`, the real renderer, `PdfGeneratorService`, `BrowserService`, `PdfCacheService`, Supabase storage cache) through a real BullMQ queue and worker built with the same S2 job and worker options (`class-pdf.settings.ts`: attempts, backoff, lock, stall, `concurrency: 1`).

The one deliberate difference is the **queue name**: `s3h-<runId>-class-pdf`. A staging worker therefore never picks up harness jobs, and the harness never reads or writes the real `report-card-class-pdf` queue. The harness modules do not import `class-pdf.queue` or `class-pdf.worker` (a test enforces this), and the queue helper refuses the real name.

Known fidelity limits (state them when reporting results): the harness process runs only the class-PDF worker, not the other 12 workers and schedulers that share the real worker process (`apps/api/src/infrastructure/jobs/index.ts`), so event-loop lag and CPU contention are a lower bound. Run it in a container with the same CPU and memory limits and image as the staging worker to approximate them.

## 2. What it records per job

| Metric | How |
|---|---|
| End-to-end: enqueue to cache-readable | enqueue timestamp to first successful, `%PDF-`-valid read of the cache object |
| Queue wait | enqueue to the worker's job start |
| Job time | worker start to finish |
| Database gather + plan | job start to the first cache read (items query, branding context, content hash; includes hashing CPU) |
| Cache read, render, cache write, cache evict | wrapped store and generator calls (`peek`/`get`, `generateReportCardsPdf`, `put`, `listFolder` + `deleteMany`) |
| PDF size | bytes passed to the cache write |
| Worker RSS, Chromium RSS, combined peak | sampled every 250 ms (`process.memoryUsage().rss`, `/proc` descendants) |
| CPU and throttling | `process.cpuUsage()` and cgroup v2 `cpu.stat` (`nr_throttled`, `throttled_usec`) deltas, `null` when unavailable |
| Event-loop lag | `perf_hooks.monitorEventLoopDelay` p50/p99/max |
| Redis memory, peak, command latency | `INFO memory` and `PING` round trip every second (read-only) |
| Database connections | one `pg_stat_activity` count per second for the current database (read-only), total and active |

Per run it also writes `environment.json` (Node, CPU model and count, cgroup limits, Redis version and `maxmemory-policy` when readable, the S2 settings in force, config hash, `GIT_SHA` if exported). Per-query database timing is not collected: database time is the gather phase above; per-statement timings need `pg_stat_statements`, which is a staging-owner decision and not assumed.

## 3. Measurement matrix

Targets are real staging classes the operator prepares (section 6). The harness checks that each class has exactly the declared number of cards and stops otherwise.

| Dimension | Values |
|---|---|
| Cards | 20, 40, 60, 100; 150 only with `--include-headroom` (see abort criteria) |
| Images | `none`, `branding` (logo/stamp/signature), `branding_photos` (branding plus representative student photos) |
| Browser | `cold` (browser shut down before the run, so launch is included) and `warm` |
| Cold samples | 10 per cell (max 20) |
| Warm-up | 3 discarded runs per cell (max 10) |
| Warm samples | 30 per cell (max 60) |
| Soak | back-to-back warm jobs on the 60-card `branding_photos` target for 30 min (max 60) to expose memory growth |
| S2 kill and stall recovery | 3 repetitions (max 5): a separate worker process is SIGKILLed while the job is active, a replacement starts, and the harness records time to completion or failure, attempts made, failure reason and whether the PDF became readable. Only processes the harness started are signalled |

Cold here means a fresh browser inside a running process. A fully cold process (new container) is an operator action; record it separately if wanted.

Sequential only: exactly one job in flight (`MAX_IN_FLIGHT_JOBS = 1`). Concurrency and fairness are S3 behaviour and are not measured here.

## 4. From results to D-1..D-7 proposals

Three lists are kept apart and labelled so a reader cannot mistake one for another:

1. **Measured facts**: `summary.json` (per cell n, min, p50, p95, p99, max for every metric above; failures counted separately and excluded from timings).
2. **Assumptions** (owner-supplied, no defaults): PD-5 inputs (active schools, max class size, acceptable wait), live slots, worker memory limit, render timeout, sandbox baseline p95 per card count. They go in an inputs file read by `derive`.
3. **Proposal inputs**: `npm run s3:derive -w apps/api -- summary.json inputs.json out.json` prints a banner "PROPOSAL INPUTS ONLY" and then:
   - multiplier `k`: staging warm render p95 divided by the sandbox baseline p95 at the same card count; maximum over cells, rounded up to 0.1 (cold cells are reported, not used for sizing);
   - per-job end-to-end p95 per cell;
   - D-3 candidate (max cards): the largest measured size where peak combined RSS x 1.25 fits the worker memory limit and render p95 is at most half the render timeout, capped at PD-5 max class x 1.25;
   - D-2/D-6 inputs: worst-case wait = queued cap x active schools x slowest per-job p95 / live slots, for each candidate queue depth, and the largest of them as a floor for the queued TTL;
   - D-1, D-4, D-5, D-7 are not computed: they depend on PD-5 burst figures, the verified live slot count and a measured baseline, and are left to the owner with the above as evidence.

If p95 / p50 exceeds 1.5 in a cell, use the soak p99 for that size and say so.

## 5. Safety gates

The run does nothing unless all of these hold; otherwise it prints every reason and exits 2 before connecting to anything:

- the config is not the shipped example and its `targetLabel` contains `staging`;
- the operator types the same label with `--confirm-target` and passes `--execute` (without `--execute` the command is a dry run that connects to nothing and prints the plan, the job count and whether the gate would pass);
- `S3H_STAGING_ONLY=1` is exported (explicit acknowledgement);
- `NODE_ENV` is not `production`;
- the Redis, PostgreSQL and storage hosts the process is actually configured with equal the hosts declared in the config, and none of them appears in the config's mandatory `forbiddenHosts` list of production hostnames.

Bounded load and cleanup:

- one job at a time, sample counts capped (maxima above), 150-card runs opt-in;
- required abort thresholds with **no defaults** (`abort.*` in the config): combined RSS, event-loop p99, consecutive failures, total minutes, database connections, Redis used memory. A breach stops the run, shuts Chromium down and exits 3 after cleanup;
- cleanup always runs: the run's own queue is obliterated, its workers and child processes stopped, and the cache objects of the target classes that the harness deleted and regenerated are removed (deletion is limited to `schools/<schoolId>/report-cards/<termId>/classes/<classId>/` of a configured target; anything else is refused). The harness deletes the existing cache object of a target class before each cold or warm run to force a render, so targets must be staging classes whose cached PDF may be discarded.

**This harness must not target production.** It reads Redis (`PING`, `INFO memory`, `CONFIG GET maxmemory-policy`, `INFO server`) and PostgreSQL (`pg_stat_activity`) read-only; it writes only its own queue keys and the target classes' cache objects.

## 6. Prerequisites still needed before anyone runs it

| Needed | Why |
|---|---|
| Staging worker container CPU and memory requests and limits, image and Chromium build | the whole point of the multiplier; unknown in the repository |
| Staging Redis configuration parity with production (persistence, `maxmemory`, policy, version, provider, scripting allowed) | Redis memory and latency numbers are meaningless otherwise; production values themselves are still unknown |
| Staging classes with exactly 20/40/60/100 (and 150) published cards in each image mode | the matrix |
| Representative assets in staging storage: logo, stamp, signature and student photos at production-typical sizes and counts | image mode costs are network and decode time |
| PD-5 inputs: typical and max students per class, classes per term, peak active schools, peak burst, acceptable wait | needed by `derive` and by D-1..D-7 |
| Sandbox baseline p95 per size (the figures in the #177 decision table, or a committed rerun) | the multiplier denominator |
| Staging database and storage credentials and an owner-named run window | execution authorization |
| `REDIS_HOST`, `DATABASE_URL` and the storage URL exported for staging in the shell that runs it | the gate compares them with the config |

## 7. How to run it (only after separate authorization)

```
cp apps/api/scripts/s3-measure/config.example.json /secure/location/s3-staging.json   # fill in staging values, remove "_example"
export S3H_STAGING_ONLY=1 GIT_SHA=$(git rev-parse HEAD)                                # plus the staging REDIS_HOST, DATABASE_URL and storage env
npm run s3:measure -w apps/api -- --config /secure/location/s3-staging.json            # dry run
npm run s3:measure -w apps/api -- --config /secure/location/s3-staging.json --confirm-target <targetLabel> --execute
npm run s3:derive -w apps/api -- <out>/summary.json inputs.json <out>/derive.json
```

Output goes to `s3-measure-out/<runId>/` (`runs.jsonl`, `summary.json`, `environment.json`), which is not committed.

## 8. Validation of the harness itself (no staging)

`s3-measure-harness.test.ts` (19 tests: gate, config bounds, plan expansion, abort criteria, statistics, parsers, summaries, derivation, isolation from the real queue, no production defaults) and `s3-measure-harness.redis.test.ts` (real Redis and BullMQ: isolated queue, S2 options, timings returned, queue removed). The CLI dry run and gate refusal were exercised locally without connecting to anything. What is **not** validated: any run against real staging infrastructure, the Chromium process sampler against a real browser, the kill case, and cgroup readings, because executing the harness is not authorized.

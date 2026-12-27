# R2.4 S3: staging measurement harness (preparation only)

**Status:** prepared for review. **Not run.** Running it needs separate owner authorization. It adds no S3 admission or scheduling code, no schema or migration change, no dependency and no runtime default. PostgreSQL + Prisma only; MongoDB and Mongoose are out of scope. Every number below is a **measurement-protocol bound for the harness itself** (how much load a run may apply). None is a class-PDF production limit and none approves any D-1 to D-7 value.

Code: `apps/api/scripts/s3-measure/` (`run.ts` CLI, `config.ts` gate and plan, `target.ts`, `trusted-env.ts`, `worker.ts`, `child.ts`, `kill-case.ts`, `proc-metrics.ts`, `samplers.ts`, `summary.ts`, `derive.ts`, `config.example.json`). Tests: `apps/api/tests/report-cards/s3-measure-harness.test.ts` and `s3-measure-harness.redis.test.ts`.

## 1. What it exercises

The real job body (`ClassPdfJobRunner` inside the school's `TenantContext`, the real renderer, `PdfGeneratorService`, `BrowserService`, `PdfCacheService`, Supabase storage cache) through a real BullMQ queue and worker built with the same S2 job and worker options (`class-pdf.settings.ts`: attempts, backoff, lock, stall, `concurrency: 1`).

The one deliberate difference is the **queue name**: `s3h-<runId>-class-pdf`. A staging worker therefore never picks up harness jobs, and the harness never reads or writes the real `report-card-class-pdf` queue. The harness modules do not import `class-pdf.queue` or `class-pdf.worker` (a test enforces this), and the queue helper refuses the real name.

The render worker runs in its own child process; the controller enqueues, polls and reads shared services, so its work is not in the worker's figures.

Known fidelity limits (state them when reporting results): the worker process runs only the class-PDF worker, not the other 12 workers and schedulers that share the real worker process (`apps/api/src/infrastructure/jobs/index.ts`), so event-loop lag and CPU contention are a lower bound. Run it in a container with the same CPU and memory limits and image as the staging worker to approximate them.

## 2. What it records per job

| Metric | How |
|---|---|
| End-to-end: enqueue to cache-readable | enqueue timestamp to first successful, `%PDF-`-valid read of the cache object |
| Queue wait | enqueue to the worker's job start |
| Job time | worker start to finish |
| Database gather + plan | job start to the first cache read (items query, branding context, content hash; includes hashing CPU) |
| Cache read, render, cache write, cache evict | wrapped store and generator calls (`peek`/`get`, `generateReportCardsPdf`, `put`, `listFolder` + `deleteMany`) |
| PDF size | bytes passed to the cache write |
| Worker RSS, Chromium RSS, other children, total | sampled every 250 ms **inside the render worker process**: its own RSS, then its `/proc` descendants split into Chromium (a Chromium process and everything under it) and other helpers. Shared pages are counted per process, so sums overstate memory |
| Worker CPU and container throttling | the worker process's `process.cpuUsage()` (**Chromium CPU is not included**) and cgroup v2 `cpu.stat` deltas for the whole container, `null` when unavailable |
| Worker event-loop lag | `perf_hooks.monitorEventLoopDelay` p50/p99/max in the render worker process |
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
| S2 kill and stall recovery | 3 repetitions (max 5). A case counts only if the victim announced the job, the queue said `active` just before the kill **and after the process had exited**, the PDF was not already cached, and a replacement was seen processing the job again (or the queue failed it as stalled). Otherwise the case is recorded `ok: false` with reasons and the run exits 4. Process IDs and state transitions are recorded |

Cold here means a fresh browser inside a running process. A fully cold process (new container) is an operator action; record it separately if wanted.

Sequential only: exactly one job in flight (`MAX_IN_FLIGHT_JOBS = 1`). Concurrency and fairness are S3 behaviour and are not measured here.

## 4. From results to D-1..D-7 proposals

Three lists are kept apart and labelled so a reader cannot mistake one for another:

1. **Measured facts**: `summary.json` (per cell n, min, p50, p95, p99, max for every metric above; failures counted separately and excluded from timings).
2. **Assumptions** (owner-supplied, no defaults): PD-5 inputs (active schools, max class size, acceptable wait), live slots, worker memory limit, render timeout, sandbox baseline p95 per card count. They go in an inputs file read by `derive`.
3. **Proposal inputs**: `npm run s3:derive -w apps/api -- summary.json inputs.json out.json` prints a banner "PROPOSAL INPUTS ONLY" and then:
   - multiplier `k`: staging warm render sizing time (p95, or soak p99 under the tail rule below) divided by the sandbox baseline p95 at the same card count; maximum over cells, rounded up to 0.1 (cold cells are reported, not used for sizing);
   - per-job end-to-end sizing time per cell (same tail rule);
   - D-3 candidate (max cards): each size is judged by its **worst image mode**; all three must be measured, with no failed runs, peak RSS x 1.25 within the worker memory limit and render time at most half the render timeout. The candidate is the largest measured size where it and every smaller measured size pass, not above floor(PD-5 max class x 1.25). The cap and the reasons per size are listed;
   - D-2/D-6 inputs: worst-case wait = queued cap x active schools x slowest per-job p95 / live slots, for each candidate queue depth, and the largest of them as a floor for the queued TTL;
   - D-1, D-4, D-5, D-7 are not computed: they depend on PD-5 burst figures, the verified live slot count and a measured baseline, and are left to the owner with the above as evidence.

**Tail rule.** If p95 / p50 exceeds 1.5 in a warm cell, `derive` uses the soak p99 for the same size and image mode and says so in `tailRule`. If there is no such soak data the cell is `unresolved`, and every figure that depends on it (multiplier maximum, wait model, TTL floor, that size as a candidate) is withheld for manual analysis. The default plan soaks only one size, so a wide tail elsewhere will withhold figures.

## 5. Safety gates

The run does nothing unless all of these hold; otherwise it prints every reason and exits 2 before connecting to anything:

- the config is not the shipped example and its `targetLabel` contains `staging`;
- the operator types the same label with `--confirm-target` and passes `--execute` (without `--execute` the command is a dry run that connects to nothing and prints the plan, the job count and whether the gate would pass);
- `S3H_STAGING_ONLY=1` is exported (explicit acknowledgement);
- `NODE_ENV` is set and is not `production` (unset is refused);
- the Redis, PostgreSQL and storage hosts the process is configured with equal the hosts declared in the run config, and none is in its `forbiddenHosts`;
- the **full identity** of each target (`host:port/db`, `user@host:port/database`, `host:port/bucket`) is on the trusted staging allowlist and not on the trusted production denylist. Both come from the protected environment, not from the run config, and are read before any `.env` file is loaded:

```
S3H_TRUSTED_STAGING_TARGETS='{"redis":["host:6379/0"],"postgres":["user@host:5432/database"],"storage":["host:443/bucket"]}'
S3H_PRODUCTION_DENYLIST='prod-redis-host,prod-postgres-host,prod-storage-host'
```

The owner should set these on the staging platform. They protect against a mistaken run file, not against an operator who can rewrite the environment.

Bounded load and cleanup:

- one job at a time, sample counts capped (maxima above), 150-card runs opt-in;
- required abort thresholds with **no defaults** (`abort.*` in the config): worker process tree RSS, worker event-loop p99, consecutive failures, total minutes, database connections, Redis used memory. A breach stops the run, shuts Chromium down and exits 3 after cleanup;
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
| `REDIS_HOST`, `DATABASE_URL`, the storage URL and bucket, and the two trusted lists (section 5) set in the staging environment | the gate checks them |

## 6a. Measurement image and preflight

The harness is TypeScript run by `tsx` (a development dependency) and lives outside the production build. It runs only from its own image, `apps/api/s3-measure.Dockerfile`, which installs the lockfile **with** development dependencies on purpose. This is not the production image and must never be deployed. No production image or deployment file is changed.

The image holds: Node (from `NODE_IMAGE`, default `node:22-bookworm-slim`), the repository at one commit, locked npm packages, the Chrome build that the installed Puppeteer expects, its system libraries, and the generated Prisma clients. Set `NODE_IMAGE` to the staging worker's base image, by digest if possible. Operating-system packages are not version-pinned, so keep the built image digest with the results.

```bash
docker build -f apps/api/s3-measure.Dockerfile --build-arg GIT_SHA="$(git rev-parse HEAD)" -t s3-measure .
docker run --rm --init --network none s3-measure            # preflight; must print "ok": true
```

The preflight checks the Node major version against `.nvmrc`, that `/proc` is readable, that Chromium is the build Puppeteer expects, and that a killed worker leaves no browser behind. It prints the Node, Puppeteer and Chromium versions. CI builds the image and runs this.

## 6b. Container rules, cleanup and abort

- One fresh container per run, with `--init`, the staging worker's CPU and memory limits, and nothing else running in it. The harness refuses to start if a browser process already exists.
- Puppeteer starts Chromium in its own process group, so killing a worker leaves it running. After every worker stop, kill or crash, the harness finds that worker's processes (parent chain, an inherited `S3H_PROC_TAG` variable, process groups), kills them and waits at most 5 seconds.
- A survivor aborts the run; a browser still present at the end gives exit code 5. Remove the container; do not reuse it. Kill-case records carry `cleanup` (found, survivors, ms).
- This covers the harness container only. It says nothing about orphan handling in the production worker.
- Other exit codes: 1 harness error, 2 refused (nothing run), 3 aborted, 4 a kill case failed. If the controller itself is killed, remove the container.

## 6c. What the artifacts say, and what they cannot

`environment.json` records `node`, `browser` (Puppeteer version, expected Chrome build, actual browser version, executable path), `redis`, `operatorSupplied`, `limitations` and `git`. Each `redis` entry has `status` (`ok`, `permission-denied`, `unavailable`), `value` and `source`. `value` is `null` unless `status` is `ok`; `maxmemoryBytes` of `0` with `ok` means no limit.

The harness reads persistence flags, role and replica count only as Redis reports them. It cannot establish the persistence guarantee, failover behaviour or instance capacity. State those in the run config (optional, no secrets):

```json
"operatorEvidence": { "redisPersistence": "...", "redisHighAvailability": "...", "instanceCapacity": "..." }
```

Anything omitted is written as `not supplied`.

**Not production parity** (also written into `environment.json` and `summary.json`):
- only the class-PDF worker runs; production shares one process with 12 other workers and the schedulers, so event-loop, CPU and memory figures are a lower bound;
- `NODE_ENV` cannot be `production`, so the production database pool budget is not enforced.

## 7. How to run it (only after separate authorization)

Needs: the preflight passed, the items in section 6, staging-scoped variables in a file outside the repository, the run config outside the repository, and a directory for results writable by the container user (`node`, uid 1000).

```bash
docker run --rm --init --cpus <staging> --memory <staging> --env-file <staging.env> \
  -v <config-dir>:/config:ro -v <results-dir>:/app/apps/api/s3-measure-out s3-measure \
  npm run s3:measure -- --config /config/s3-staging.json                                       # dry run
# same command plus:  --confirm-target <targetLabel> --execute
# then:               npm run s3:derive -- s3-measure-out/<runId>/summary.json <inputs.json> s3-measure-out/<runId>/derive.json
```

Expected artifacts in `<results-dir>/<runId>/`: `runs.jsonl`, `summary.json`, `environment.json` (and `derive.json`). They contain tenant identifiers: do not commit them, and restrict who can read them.

## 8. Validation of the harness itself (no staging)

`s3-measure-harness.test.ts` (pure: gate and trusted lists, config bounds, plan, abort criteria, statistics, parsers, process-tree split, summaries, tail and max-card rules, queue isolation) and `s3-measure-harness.redis.test.ts` (real Redis and BullMQ with real child processes and a fake job body: isolated queue, measurement inside the worker process, a proven kill and reclaim, and a rejected case where the job finished first). What is **not** validated: any run against real staging infrastructure, sampling against a real Chromium, and cgroup readings, because executing the harness is not authorized.

Hardening tests (`tests/report-cards/s3-measure-hardening.test.ts`): detached-child cleanup after kill, stop and crash; isolation between workers; the time limit; a real Chromium kill; refused and unavailable Redis values. CI also builds the measurement image and runs its preflight with no network.

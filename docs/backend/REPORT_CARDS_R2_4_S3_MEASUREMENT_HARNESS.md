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

## 7. Delivery form: how the harness is run

`npm run s3:measure` uses `tsx`, a devDependency, and `npm run build` compiles only `src/` (`tsconfig.json` includes `src/**/*`), so neither the production build nor a production-style `npm ci --omit=dev` image can run the harness. The supported form is a separate compiled build that leaves the production build and worker image untouched:

| Step | Command (from `apps/api`) | Notes |
|---|---|---|
| Build | `npm run s3:build` | `tsc -p tsconfig.s3-measure.json`: compiles `src/` and `scripts/s3-measure/` into `dist-s3/` (git-ignored). Needs the generated Prisma client, like `npm run build`. |
| Verify the environment | `npm run s3:verify-env -- --expect-node-major 22 --expect-chromium-major <n> --expect-puppeteer <x.y.z>` | Prints Node, platform, Puppeteer version, resolved Chromium path (and whether `PUPPETEER_EXECUTABLE_PATH` set it), `browser.version()`, cgroup CPU and memory limits. Exit 2 on any mismatch or if Chromium cannot launch. Connects to no Redis, database or storage. |
| Dry run | `npm run s3:measure:dist -- --config <file> --operator-evidence <file>` | Prints the plan, the gate result, `platformSupported`, the operator-evidence verdict and the parity limitations. Connects to nothing. |
| Execute (only after separate authorization) | `... --confirm-target <targetLabel> --execute --operator-evidence <file>` | See sections 5 and 10. |
| Derive | `npm run s3:derive:dist -- <out>/summary.json inputs.json <out>/derive.json` | |

The tsx scripts (`s3:measure`, `s3:derive`) still work in a full development install; they are not the supported form for the measurement image.

### What the measurement image must contain

- Linux (the run needs `/proc` to prove cleanup; other platforms are refused) and **Node 22** (`.nvmrc`), named by an operator-chosen, digest-pinned base image.
- `dist-s3/` from `npm run s3:build`, production dependencies only (`npm ci --omit=dev`; no tsx, no accidental dev install), the generated Prisma client, and a Chromium that Puppeteer can launch (system libraries installed, or a Puppeteer-managed download, or `PUPPETEER_EXECUTABLE_PATH`).
- The staging environment variables of section 5, injected at run time, never baked into the image.
- A writable output directory and a non-root user.

`apps/api/scripts/s3-measure/container/Dockerfile` is a template of exactly that. **It is unverified: no container daemon was available, so it has never been built.** It has no default base image, is not the production worker image and changes no deployment configuration. What *was* verified locally: the compiled output starts and loads with a production-only dependency tree (`npm ci --omit=dev`, no tsx) and `verify-env` reports versions from it (see the PR for the evidence).

Node, Chromium and Puppeteer versions are verified twice: by `verify-env` before a run (fail on mismatch with the expectations the operator states) and in `environment.json` of every run (section 9).

## 8. How to run it (only after separate authorization)

```
cd apps/api
npm run s3:build
cp scripts/s3-measure/config.example.json /secure/location/s3-staging.json                     # fill in staging values, remove "_example"
cp scripts/s3-measure/operator-evidence.example.json /secure/location/s3-evidence.json          # operator fills in, remove "_example"
export S3H_STAGING_ONLY=1 GIT_SHA=<sha>                                                         # plus the staging env and the trusted lists (section 5)
npm run s3:verify-env -- --expect-node-major 22 --expect-chromium-major <n> --expect-puppeteer <x.y.z>
npm run s3:measure:dist -- --config /secure/location/s3-staging.json --operator-evidence /secure/location/s3-evidence.json            # dry run
npm run s3:measure:dist -- --config /secure/location/s3-staging.json --operator-evidence /secure/location/s3-evidence.json --confirm-target <targetLabel> --execute
npm run s3:derive:dist -- <out>/summary.json inputs.json <out>/derive.json
```

Output goes to `s3-measure-out/<runId>/` (`runs.jsonl`, `summary.json`, `environment.json`), which is not committed.

### Operator evidence (required to execute)

The harness must not guess what it cannot safely read. These facts are supplied by the operator who owns the staging platform in a JSON file (`operator-evidence.example.json`): environment label (must equal `targetLabel`), who attested and when, Redis provider, **persistence** (`aof`, `rdb`, `aof+rdb`, `none`), **HA topology** (`single`, `replica`, `sentinel`, `cluster`, `provider-managed`), **instance memory**, optional expected `maxmemory`, policy and version, and the worker image, CPU limit, memory limit, replicas and rolling surge. The shipped example is refused. A Redis `maxmemory-policy` that is *read* from the live server and is not `noeviction` refuses the run (exit 2) before any queue job or worker is started; the evidence and the discrepancy are kept in `refused.json`. An unreadable policy stays `permission_denied`/`unavailable` (neither safe nor confirmed unsafe) and the operator evidence stays required. A missing or invalid file stops the run before anything is started (exit 2). The file's SHA-256 and content are recorded in `environment.json`; where the harness did read a value and it disagrees with the file, the difference is recorded under `discrepancies` and is never silently resolved. A policy other than `noeviction` is always listed as a discrepancy (BullMQ requires it).

## 9. Recorded metadata (`environment.json`)

- `chromium`: `{status:"ok", puppeteerVersion, executablePath, executablePathFromEnv, browserVersion}` read from the browser the worker actually launched, or `{status:"unavailable", detail}`.
- `redis`: each of `version`, `mode`, `maxmemoryBytes`, `maxmemoryPolicy` is `{status:"ok", value, source}` (from `INFO`, falling back to `CONFIG GET`), `{status:"permission_denied", detail}` or `{status:"unavailable", detail}`. A real `maxmemory 0` ("no limit") is `ok` with value 0 and a note; an unreadable value is never recorded as 0.
- `metadata.completeness`: `"complete"` or `"partial: ..."`. Partial metadata does not weaken any gate; the unknown fields are listed as unknown and the operator evidence stays the authority for persistence, HA and capacity.
- `operatorEvidence` (content and SHA-256) and `discrepancies`; `runsFromCompiledJs`, `arch`, Node, cgroup limits, git SHA, and `limitations`.

## 10. Worker kill, Chromium orphans, cleanup and abort

Finding (checked with a real Chromium on Linux): SIGKILL of the worker cannot run its shutdown code. Puppeteer starts Chromium in its own process group, so Chromium is **not** killed with the worker; it is re-parented to PID 1 and keeps running. The `chrome_crashpad_handler` processes were never descendants of the worker, so scanning descendants cannot find them either.

Design (Linux only):
1. Before spawning workers the controller sets `S3H_HARNESS_RUN=<runId>`. Every process the worker starts inherits it, wherever it sits in the process tree.
2. `procs.ts` finds processes of a run by reading `/proc/<pid>/environ`, SIGKILLs them only while their start time is known and unchanged, and re-scans until none is left or a deadline (5 s) passes. **Every scan reports its coverage and fails closed:** an unlistable `/proc`, or a process whose environment or start time cannot be read for any reason other than having just exited (ENOENT/ESRCH, an ordinary race), makes the scan *incomplete*. Processes of another user cannot be the harness's (same uid) and are only counted. An incomplete scan is never read as "nothing there": the start-up preflight refuses, the kill case fails, and cleanup is not clean. A pid first seen with start time A that later shows start time B (pid reuse) is **not signalled again** and stays in `remaining` with status `pid-reused` (a process whose start time is unreadable is `identity-unverified`); either keeps cleanup from being clean.
3. The S2 kill case reaps immediately after the kill, before the replacement starts, records `orphansFoundAfterKill` and `orphansRemaining`, and **fails the case** if any process remains.
4. At start, the run refuses if any process carries a harness run marker (leftovers of an earlier run would break isolation) and tells the operator to clear them. At the end (and on abort or error) the controller reaps again; a survivor makes the run exit with code **5**. `summary.json` records `endOfRunProcesses`.
5. Exit codes: 1 harness error, 2 refused (gate, config, evidence, platform or stale processes), 3 aborted by an abort criterion, 4 kill case failed, 5 cleanup not clean at the end: processes of the run remained, a pid was reused, an identity could not be verified, or the scan was incomplete (takes precedence over 3 and 4).

What is and is not claimed: the marker scan was verified by tests with real processes (a detached grandchild and, where Chromium can start, real Chromium incl. crashpad) and with a fake `/proc` (pid reuse, deadline, remaining). Cleanup is process-by-process via the marker, not a process-group or cgroup kill; a process that clears its own environment would not be found. The test that uses real Chromium skips when Chromium cannot start in the test environment; where it skips, that case was not exercised there.

## 11. Production-parity limitations (also written into `environment.json`, `summary.json` and the derive output)

1. Only the class-PDF worker runs, alone in its process. Production runs it with 12 other workers and the schedulers in one process, so event-loop, CPU, memory and connection contention from those are **not** reproduced.
2. The gate refuses `NODE_ENV=production`, and the app's `DB_PROCESS_CONNECTION_BUDGET` is enforced only when `NODE_ENV=production` (`apps/api/src/config/env.ts`). The production database pool limit is therefore **not** enforced or exercised; the harness only samples the database connection count. App runtime behaviour was not altered to change this.
3. One job at a time: no concurrency, fairness, admission or scheduling is measured.
4. A queue unique to the run, sharing Redis and storage with other staging traffic.
5. Worker CPU excludes Chromium; throttling comes from the container the harness runs in.
6. These are staging figures, not production capacity. The 120-school readiness target is neither exercised nor a workload limit, and nothing here approves a D-1..D-7 value.

## 12. Correction matrix

| # | Item | Files | Tests | Evidence |
|---|---|---|---|---|
| 1 | Runnable in a supported isolated environment | `tsconfig.s3-measure.json`, `package.json` scripts, `verify-env.ts`, `container/Dockerfile`, `.gitignore` | hardening: "delivery form", "verify-env expectations" (incl. a real `tsc -p tsconfig.s3-measure.json`) | compiled build run with production-only deps; Dockerfile unbuilt |
| 2 | Chromium/Puppeteer and Redis metadata | `browser-info.ts`, `redis-meta.ts`, `operator-evidence.ts`, `child.ts`, `run.ts`, `operator-evidence.example.json` | hardening: metadata, tri-state Redis, operator evidence | tests |
| 3 | Worker kill and Chromium orphans | `procs.ts`, `kill-case.ts`, `run.ts`, `types.ts` | hardening: fake /proc, real detached child, real Chromium; redis test: kill case with reap, failing reap | local real-Chromium run; CI result in the PR |
| 4 | Production-parity limitations | `limitations.ts`, `run.ts`, `derive.ts`, this runbook | hardening: "parity limitations" | tests |
| 5 | Tests and runbook | `tests/report-cards/s3-measure-harness*.test.ts`, fixtures `s3-orphan-parent.cjs`, `s3-chromium-parent.cjs`, this runbook | all of the above | full suite count in the PR |

## 13. Validation of the harness itself (no staging)

`s3-measure-harness.test.ts` (pure: gate and trusted lists, config bounds, plan, abort criteria, statistics, parsers, process-tree split, summaries, tail and max-card rules, queue isolation) and `s3-measure-harness.redis.test.ts` (real Redis and BullMQ with real child processes and a fake job body: isolated queue, measurement inside the worker process, a proven kill and reclaim, and a rejected case where the job finished first). What is **not** validated: any run against real staging infrastructure, sampling against a real Chromium, and cgroup readings, because executing the harness is not authorized.

`s3-measure-harness.hardening.test.ts` adds process cleanup with fake and real processes, metadata, operator evidence, limitations and the delivery form (no Redis needed).

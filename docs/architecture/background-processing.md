# Background Processing Architecture

> **Status:** Current source-checked architecture snapshot.
> **Source snapshot:** `refactor/modules`, commit `23a5e0a5538f747de27ddff29b24a913791eaac2` (2026-11-05).
> **Authority:** Worker, queue, scheduler and job implementations are authoritative; inspect them before changing operational behavior.

## Process boundaries

CORE runs the HTTP API and background worker as separate processes:

| Process | Entry point |
|---|---|
| API | `apps/api/src/server.ts` |
| Worker | `apps/api/src/worker.ts` |

Background work uses Redis and BullMQ. Worker registration is located at:

`apps/api/src/infrastructure/jobs/index.ts`

The API and worker have separate startup responsibilities. Do not assume starting the API also starts the worker.

## Worker lifecycle (R0.7)

Source: `apps/api/src/infrastructure/jobs/lifecycle/` (`resource-registry.ts`, `worker-lifecycle.ts`) and `apps/api/src/worker.ts`.

### Resource registry

Every BullMQ `Queue` and `Worker` is created through `createQueue()` / `createWorker()` from `resource-registry.ts`, never with `new Queue` / `new Worker`. The registry records each one when it is created, so shutdown can close all of them, including queues that are created late (for example by a dynamic import inside a job that is still draining). `tests/infrastructure/job-resource-guard.test.ts` fails the build if `new Queue(` / `new Worker(` / `new QueueEvents(` / `new FlowProducer(` appears anywhere else in `src/`. Inventory: 18 queues and 17 workers (the analytics refresh added one of each to the 14 and 13 at R0.7, and the individual report PDF added one of each after it)  R4.1.2E added the `auth-welcome` queue and worker; R4.1.2F added the `invite-reconciliation` queue and worker (concurrency 1, every 60 seconds) (one of the queues, `subscription-expiry`, exists only so its retired scheduler can be removed at start-up). `createWorker` wraps the processor only to count running jobs; the job, token and abort signal are passed through unchanged and the processor's declared arity is kept. Queue names, worker options (concurrency, lock settings) and scheduler definitions are unchanged.

The report export consumer (`jobs/report-export.runner.ts`) is not a BullMQ worker: it takes class jobs from the fair export dispatcher, and only when `REPORT_EXPORT_DISPATCH_ENABLED=true` (off by default). It registers itself with the resource registry (`registerLoop`, `runTracked`), so shutdown stops it, drains the item it is rendering and closes nothing under it. When dispatch is enabled it is one more concurrent tenant-pool consumer than the 17 workers above, and the competing-load test does not include it.

New queue or worker: use the factory, add the worker file to `initWorkers()` in `jobs/index.ts`. Workers can only be created while the registry is `open`; creation is rejected as soon as draining begins. Queues may still be created while existing jobs drain, and late queues are re-checked and closed before Redis disconnects. Once the registry enters `closing`, creation of either resource is rejected.

### Start-up

`worker.ts` runs `lifecycle.start()`: create the workers, wait until each is connected to Redis, then `await initSchedulers()`. "Worker process started" is logged only after all of that has finished. Start-up is bounded by `WORKER_STARTUP_TIMEOUT_MS` (default 30 s; Redis being unreachable would otherwise wait forever). If any step fails or times out, everything already created (workers, queues, the Redis connection, database pools) is closed, the original error is rethrown into the `startWorker().catch(...)` handler in `worker.ts`, which logs "Worker process failed to start" and exits 1. Scheduler registrations that succeeded before the failure stay in Redis; they are upserts, so the next start replaces them.

Start-up and shutdown never overlap. The start-up work is tracked as one promise and receives a cancel signal (`ctx.signal`); `initSchedulers({ signal })` and `waitUntilWorkersReady({ signal })` observe it, and the signal is checked before each scheduler registration. If a SIGTERM/SIGINT or the start-up deadline arrives while start-up is still running, the signal is aborted and shutdown **waits for the start-up work to finish before it pauses, closes or disconnects anything**. A registration that is already running (for example an `upsertJobScheduler` call) cannot be cancelled, so it is awaited while Redis and the queues are still open, and the next registration never begins.

**The guarantee, and what happens when it cannot be met:** teardown only ever runs once start-up has finished. The wait lasts until only 2 seconds of the shutdown budget (`WORKER_SHUTDOWN_TIMEOUT_MS`) are left, so the normal teardown still has its reserve. If start-up work is *still* running at that point, the process does **not** tear anything down underneath it: it logs an error and **hard-exits with code 1** without closing workers, queues, Redis or the databases (the operating system closes the sockets). Nothing is paused, closed or flushed in that case, so the guarantee is never traded for a clean-looking shutdown. The same applies to a start-up timeout: the original timeout error is reported and the process exits 1 (after the same wait, with the same hard exit if start-up is still stuck).

**Workers are only created before shutdown begins.** Once the registry leaves the open state (at the start of `stopAcceptingWork()` / `closeAll()`), creating a Worker throws, because the worker list is closed in one pass and a late worker would never be closed. Creating a Queue is still allowed while jobs drain (a draining job may need a queue it has not used yet); late queues are re-checked and closed too.

**Exit code for a signal during start-up:** it is a requested stop, not a failure. The process cleans up and exits **0** if the cleanup was clean, **1** if it was not. A start-up that fails or times out always exits **1**.

### Shutdown (SIGTERM, SIGINT)

One idempotent coordinator. Repeated signals or calls return the same shutdown and never run cleanup twice. Order, where each step waits for the previous one so nothing is closed while jobs still use it:

1. Stop accepting work: every worker is paused (no new job is fetched).
2. Drain: wait for running jobs for at most `WORKER_DRAIN_TIMEOUT_MS`.
3. Close workers (normal close if the drain finished; **forced close** if the deadline passed, see below).
4. Close queues (`queue.close()` only; recurring scheduler definitions are **not** removed).
5. Close the shared Redis connection (QUIT, waits for the socket to end; drops the socket if that hangs).
6. `disconnectPrisma()` (public pool and every tenant pool).
7. `Sentry.flush()` with the remaining budget.
8. Exit.

| Variable | Default | Meaning |
|---|---|---|
| `WORKER_SHUTDOWN_TIMEOUT_MS` | 25000 | Whole budget, signal to exit (2000 to 120000). A watchdog exits 1 if it is exceeded. **Keep it below the platform's kill timeout** (Kubernetes `terminationGracePeriodSeconds` defaults to 30 s; docker stop to 10 s, so set `stop_grace_period` or lower these values there). |
| `WORKER_DRAIN_TIMEOUT_MS` | 15000 | Part of that budget in which running jobs may finish. Must leave at least 2000 ms of the total for closing connections; the worker refuses to start with a value that does not. |
| `WORKER_STARTUP_TIMEOUT_MS` | 30000 | Start-up deadline (1000 to 300000). |

Exit codes: **0** = every job finished and everything closed cleanly (this includes a SIGTERM/SIGINT during start-up whose cleanup was clean). **1** = jobs were abandoned at the drain deadline, a close failed or timed out, or the budget ran out (also start-up failure or start-up timeout). A non-zero exit after SIGTERM is expected in the forced case; read the log lines "Drain deadline ... passed with N job(s) unfinished" (worker name, job id, running time) to see what was abandoned.

### Drain deadline expired: recovery

Node cannot cancel a running async job, so after the drain deadline the unfinished jobs are abandoned, not killed cleanly. The coordinator logs them, then closes the workers with `force`: BullMQ stops renewing their locks and does not wait. Nothing moves the jobs itself. They stay `active` and locked by the dead worker, so no other worker can start them while this process might still be running them. When the lock expires (`lockDuration`, BullMQ default 30 s), the stalled-job check of any running worker (every `stalledInterval`, default 30 s) moves them back to `waiting`, and they run again. Existing policy applies unchanged: recovery takes up to about `lockDuration + stalledInterval` (about 60 s with the defaults) after the exit; a stalled recovery does not consume a retry `attempt`; but a job that stalls more than `maxStalledCount` times (BullMQ default 1) is **failed** with "job stalled more than allowable limit" instead of retried.

Because an abandoned job may have done part of its work, every job must be safe to run twice. The existing jobs document this (idempotent upserts, per-row leases, one-expense-per-template-per-day constraint). Check this before adding a job.

Proof: `worker-lifecycle.redis.test.ts` ("DRAIN TIMEOUT ...") forces the deadline with a real BullMQ job on real Redis, then shows a second worker completing it after the lock expires. Those tests use a 1 s lock so they run in seconds; the production workers keep BullMQ's defaults.

### Failure and recovery from a hard kill

SIGKILL, an out-of-memory kill or a crash skips all of this. Jobs recover through the same stalled-job path; database connections close when the process dies. Process-level `uncaughtException` / `unhandledRejection` handlers are not part of the worker (Node's default for an unhandled rejection is to crash).

### Operations checklist

- Deploy the worker with a grace period longer than `WORKER_SHUTDOWN_TIMEOUT_MS`.
- Watch for "Drain deadline ... passed" and for exit code 1 after a deploy: it means jobs were abandoned and will be re-run after the lock expires. If it happens routinely, the longest job is longer than the drain; raise the drain and the grace period together (do not raise concurrency to compensate).
- Rolling deploys: the old worker keeps its recurring schedulers in Redis; the new one upserts the same definitions, so nothing is duplicated.

## Current worker areas

The current worker set includes jobs for:

- School provisioning.
- Notifications.
- Automation.
- Billing.
- School lifecycle.
- Term lifecycle.
- Payment reconciliation.
- Ledger integrity.
- Recurring expenses.
- Class PDF work.
- Audit outbox relay and webhook auto-retry.
- Invitation reconciliation (expired `CLAIMED` release and `USER_READY` P3/P4 roll-forward; no session or welcome-email side effects).

This is a high-level inventory, not a complete queue/job contract. Inspect the job registration and implementation for exact queue names, payloads, retry policy, concurrency, idempotency and failure handling.

## Scheduler initialization

The worker starts scheduler initialization separately. Inspect the current scheduler implementation before changing cadence, timezone assumptions or deployment expectations. Do not infer scheduler behavior solely from the presence of a job processor.

## Tenant context

Workers performing tenant-owned operations must establish the correct tenant context before accessing tenant data. An HTTP middleware chain does not run automatically for a background job.

When adding or changing a tenant job, verify:

1. How the job identifies the target school.
2. How the tenant context/client is established.
3. Whether retries are safe and the operation is idempotent.
4. How failures are recorded and surfaced.
5. Whether the job needs audit records or notifications.
6. Whether scheduler/worker deployment configuration includes the new work.

## Related guides

- [Multi-tenancy and database architecture](multi-tenancy-and-database.md)
- [Finance architecture and invariants](finance-architecture.md)

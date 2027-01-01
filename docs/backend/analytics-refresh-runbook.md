# Platform analytics refresh: operations runbook (R5.2 S6.5, MVP)

Scope: the 15-minute refresh of the platform analytics read model and the `GET /platform/analytics/tenant` read path. Local-dev and CI facts only.
Nothing here describes a deployed environment (none exists yet); items marked **pre-deployment** must be re-checked when one does.

## What runs

| Item | Value |
|---|---|
| Queue / scheduler | BullMQ queue `analytics-refresh`, scheduler `analytics-refresh-sweep`, on the existing worker process (`npm run worker`). No separate deployment. |
| Schedule | minutes 2, 17, 32, 47 of every hour, zone `Africa/Lagos` (`2,17,32,47 * * * *`) |
| Payload | empty. Schools are resolved inside the worker. Retries: `attempts: 1` (the next sweep is the retry) |
| Lease | the open (`finishedAt IS NULL`) `AnalyticsRefreshRun` row; expires after 12 min; lives in PostgreSQL, so a Redis reset cannot cause an overlap |
| Concurrency | one school at a time (constant K = 1), no extra DB connection or pool |
| Limits | 2 s per school (database-side `statement_timeout`), 10 min run deadline, pressure pause 500 ms steps, 10 s per school / 120 s per run, then abort |
| Freshness targets (policy, not measured) | sweep 15 min, stale after 30 min, hard-stale (no longer counted as read) after 2 h |
| Retention | run summaries 30 days; current rows only (no history); a school's rows are removed on the first sweep after it stops being a provisioned active/suspended school |

## Signals (aggregate only)

Each sweep writes `[analytics-refresh] {json}` lines: `run_started`, `run_finished`, `run_skipped`, `pressure_degraded`. Fields are counts, durations,
booleans and closed words only (`outcome` complete|partial|aborted, `stopReason`, `reason`, failure counts by closed code, `pressurePauses`, `degraded`,
`queueLagMs`, `expiredLeasesRecovered`). They never contain school ids, schema names, person ids, row values, raw database errors or queue payloads
(a sanitizer drops everything else). Sentry receives a sanitized message **only** for an aborted run or a failed job.

The run table is the durable record: `SELECT outcome, "startedAt", "finishedAt", "candidateSchools", "readSchools", "unreadableSchools", "notProvisionedSchools" FROM "AnalyticsRefreshRun" ORDER BY "startedAt" DESC LIMIT 10;` (counts only).

## Alert definitions (hooks, not configured here)

The repo supports Sentry only. Suggested rules once a Sentry project exists (**pre-deployment**): (1) any event `Analytics refresh run aborted` or `Analytics refresh job failed`;
(2) no `run_finished` line for 45 minutes (log-based; needs a log sink that does not exist yet); (3) `outcome=partial` on 3 consecutive sweeps. No hosted monitoring stack is assumed or invented.

## Locally observable now vs pre-deployment

| Observable in local dev / CI | Pre-deployment (not verifiable here) |
|---|---|
| run rows, outcomes, counts; console signals; unit/DB tests of lease, pause, disable, retention, privacy | real Redis behaviour under restart, Sentry delivery, alert routing, on-call, production roles/grants, backups, real topology, any throughput or capacity figure (S6.6) |

## Procedures

**Stalled or missing sweeps.** 1) Is the worker running (`worker.ts` logs "Background workers started")? 2) Is the queue paused (see Pause)? 3) Is `ANALYTICS_REFRESH_ENABLED` false? 4) Latest run row: `finishedAt` null and older than 12 min = dead run (see Lease).
The scheduler is idempotent (`upsertJobScheduler`); restarting the worker re-registers it.

**Partial sweeps.** `outcome=partial` = some schools unreadable, not provisioned or not reached before the deadline. Counts by closed code are on the run row. Each failed school keeps its last good value, which ages to stale (30 min) and then out of `read` (2 h);
the next sweep retries it first (oldest attempt first). `schema_error` for a school means its schema is missing or changed: a lifecycle problem to handle through the existing school-lifecycle procedures, not by editing analytics rows.

**Lease recovery.** Nothing to do: a run row left open by a crashed worker is closed as `aborted` by the next sweep once it is older than 12 minutes. Do not delete or edit run rows by hand.

**Safe resume.** Resuming is just the next sweep: schools are ordered by oldest `lastAttemptAt`, so work continues where it stopped and no school starves. There is no separate resume command.

**Emergency disable / pause.** Live: pause the BullMQ queue `analytics-refresh` (honoured between schools; the running sweep ends `aborted`). Persistent: set `ANALYTICS_REFRESH_ENABLED=false` and restart the worker (new sweeps are skipped, a running sweep stops between schools).
The read path keeps serving stored rows until they age out (stale, then hard-stale = no longer counted); no data is deleted by disabling. Resume = unpause / set the flag to `true` and restart.

**Cleanup.** Automatic: superseded-version rows after a `complete` run, non-candidate school rows every sweep, run summaries after 30 days. No manual cleanup is expected.

**Verification after a change.** `npm test -w apps/api -- tests/analytics/refresh-*.test.ts tests/analytics/platform-tenant-read.*.test.ts` (DB tests need `TEST_DATABASE_URL` on a disposable database), then `npm run check:db-budget -w apps/api` (must stay 448 of 472).

## Manual or operator action

There is **no** user-facing refresh and **no** operator endpoint, script or trigger. Recovery is the automatic next sweep, the pause/flag above, or a worker restart. These are deployment/configuration actions, not data operations; no analytics rows are edited by hand.
The `analytics-refresh` queue is not registered in Bull Board (`bull-board.ts`), so its UI offers no add/retry action for it; do not register it there or add jobs by other means: a human-triggered run would bypass the required security audit event and would be recorded as a scheduled run. If a human-triggered refresh is ever needed, it must be built with the approved audit event first (not part of S6.3-S6.5).

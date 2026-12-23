# Report Cards R2.4 S2: bounded PDF retry and recovery

Issue #168. Branch `feature/report-cards-r2.4-s2-retry-recovery`, base `fe8932d` (S1 tip). Queue/worker/cache-validation only. No schema, migration, dependency or S3+ change.

## Settings (provisional under D6, owner-approved 2026-12-23)
Defined in `infrastructure/jobs/queues/class-pdf.settings.ts`, overridable by environment (a non-positive-integer value is refused at load). All are **provisional** until PD-5 volumes and render times are measured.

| Setting | Value | Env |
|---|---|---|
| Attempts | 2 | `CLASS_PDF_ATTEMPTS` |
| Backoff | exponential, 5 s | `CLASS_PDF_BACKOFF_MS` |
| Failed-job retention | 24 h and at most 500 | `CLASS_PDF_FAILED_RETENTION_SECONDS`, `CLASS_PDF_FAILED_RETENTION_COUNT` |
| Completed-job retention | 1 h and at most 500 | `CLASS_PDF_COMPLETED_RETENTION_SECONDS`, `CLASS_PDF_COMPLETED_RETENTION_COUNT` |
| `lockDuration` | 30 s (BullMQ default kept) | `CLASS_PDF_LOCK_DURATION_MS` |
| `stalledInterval` | 30 s | `CLASS_PDF_STALLED_INTERVAL_MS` |
| `maxStalledCount` | 1 | `CLASS_PDF_MAX_STALLED_COUNT` |
| Cleanup | at most 100 jobs per pass | `CLASS_PDF_CLEANUP_LIMIT` |

The one-hour completed retention applies to **BullMQ job records only**. It is not the class-PDF cache period (D5), which remains an undecided owner item; cache eviction is unchanged.

## Lifecycle (one job per exact S1 scope id)
1. **Request** (`ClassPdfUseCase`): cache peek. A hit that is a real PDF (non-empty, `%PDF-` header) is served, no job. Anything else is a miss.
2. **Enqueue** (`enqueueClassPdf`): no record, add (`added`). Waiting, active or delayed job: left alone (`existing`), so duplicates share it. Completed or failed record: removed and re-added (`replaced`); BullMQ otherwise ignores an add for a retained id. A locked (active) job cannot be removed by BullMQ; that is treated as `existing`. Concurrent requests may each try the removal; at most one job exists afterwards and an active one is never removed. The returned outcome label is advisory under a race.
3. **Run** (worker, concurrency 1): `attempts` tries with exponential backoff. Writes are idempotent by path. The worker re-renders over a cached file that is not a valid PDF. Sentry fires on the final failure.
4. **Terminal**: `completed` or `failed`. A failed job exhausted its attempts, or stalled beyond `maxStalledCount`.
5. **Retention**: BullMQ trims by age and count on each finish. A finished job also triggers one bounded cleanup pass (`cleanClassPdfJobs`): completed records older than the retention age first, then failed, at most 100 in total per pass, never waiting/delayed/active jobs.
6. **Recovery**: a worker that dies leaves an active job whose lock lapses after `lockDuration`; the stalled check (every `stalledInterval`) returns it to waiting once (`maxStalledCount` 1) and another worker runs it. A second stall past the limit does not retry it: the job fails with "job stalled more than allowable limit" when a free worker next takes it (observed with real BullMQ 5.79.2; stalling does not consume the remaining attempt). A new request then re-enqueues it.

## Externally visible states
Poll `GET /report-cards/class-pdf/status/:jobId` (S1 gates and indistinguishable 404 unchanged):
- `queued`: waiting, delayed or running.
- `done`: the job completed **and** the PDF for the class's current content is cached and valid. A completed record alone never means done. The status use case requires the renderer and cache service; any error while validating (storage or key computation) reports `unknown`, never `done`.
- `unknown`: the job completed but no usable PDF is cached (deleted, invalid, or content changed since). Repeat the class-pdf request: it starts a fresh job.
- `failed`: terminal. Repeating the class-pdf request retries it as a new job.
- 404: absent, expired, foreign or out-of-scope (S1).

## Limitations
- Every new request after a failure starts a fresh job with a fresh set of attempts. There is no request rate limit or per-school cap until S3, so repeated requests can repeat failing work.
- Status `done` costs one class gather and a cache read per poll of a completed job.
- A stall past the limit stays "waiting" until a free worker takes it. With a single worker process it is failed on that worker's next pickup.
- The cleanup pass runs after job completion or failure events in the worker, not on a timer: a quiet system keeps finished records until the next job finishes (BullMQ trimming also runs then).
- Single-card PDFs are unchanged (still trust any cached object).
- Real worker, Chromium rendering and storage were not exercised.

## Tests
- `class-pdf-settings.test.ts`: approved values, option mapping, env override and refusal.
- `class-pdf-recovery.redis.test.ts` (real BullMQ + Redis, uniquely named queues): retry exhaustion, failed re-enqueue, completed re-enqueue, duplicate safety, active-job protection (enqueue and cleanup), retention by count and by age, bounded cleanup, stalled recovery, stall-limit failure.
- `render.test.ts`: done-status cache validation, invalid cached bytes as a miss, worker re-render over a bad file.

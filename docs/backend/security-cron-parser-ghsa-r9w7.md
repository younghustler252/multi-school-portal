# Security note: cron-parser 4.9.0 remains installed (GHSA-r9w7-75q6-r884)

**It has NOT been upgraded.**

| | |
|---|---|
| Advisory | GHSA-r9w7-75q6-r884, CVE-2026-137058 |
| Severity | Moderate (CVSS 5.3) |
| Affected / fixed | `<= 5.10.0` / `5.10.1` |
| Path | `apps/api` -> `bullmq@5.79.2` -> `cron-parser@4.9.0` |

## Preconditions
An attacker must get their own cron string parsed. A field made of many repeated wildcards (about 1.6 MB) exhausts the heap and kills the process. The API accepts JSON bodies up to 10 MB.

## Paths to the parser
| Path | Covered by |
|---|---|
| `upsertJobScheduler` in `src/` | `cron-pattern-boundary.test.ts`: reviewed files, literal values only |
| `.add` / `.addBulk` with `repeat` in queue files | Same test (now includes `createQueue` files) |
| Bull Board `POST /admin/queues/api/queues/:queue/add` | **Was open** to any user with `platform.queues.view`. Now refused by `blockDashboardJobAdd` |
| Workers computing the next run from a pattern stored in Redis | **Not covered.** Needs Redis write access |

## Limits of the guard test
It reads source text in `src/` only. It does not follow aliases, options built in a variable and passed in, or third-party code. It is a tripwire, not proof. The dashboard row above was found by reading Bull Board, not by the test.

## Why not upgrade
Every `bullmq` 5.x release checked (up to 5.81.6) pins 4.9.0. The fix needs `bullmq` 6 (6.9.1 uses `cron-parser` 5.10.7), a major upgrade. Forcing `cron-parser` 5 under `bullmq` 5 is unsafe: `bullmq` 5 calls `parseExpression`, the 4.x API. Track the `bullmq` 6 upgrade separately.

## Why `npm audit` passes
CI runs `npm audit --omit=dev --audit-level=high`. This advisory is moderate, so it is still listed but does not fail the job. A passing audit does not mean it is fixed.

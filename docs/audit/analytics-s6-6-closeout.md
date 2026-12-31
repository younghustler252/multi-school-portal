# Analytics S6.6: CI verification and rollout disposition (#212)

## Disposition

| Item | Status |
|---|---|
| S6.1 to S6.5 implementation | **Complete for local development and CI** |
| D15 | **NOT PASSED** |
| S5 | **BLOCKED** |
| S6.6 representative performance | **NOT VERIFIED** |
| Deployment / rollout | **NOT VERIFIED / NO-GO** |

SchoolOS has local development and GitHub CI only. There is no hosted API, worker, PostgreSQL or Redis, so environment inputs C5/C6 ([G0 closure](./analytics-s6-g0-closure.md)) are unresolved. No threshold has been changed.

## Verified in shared CI (correctness and bounded behaviour only)

`apps/api/tests/analytics/s6-6-integrated.verify.ts` (`npm run test:s6-6 -w apps/api`), 120 synthetic schools on disposable PostgreSQL, C1 status mixes and C2 table sizes, production refresh limits. It is not part of `npm test`; it runs alone, needs an empty migrated database, and fails if it leaves synthetic schools, rows or schemas behind:

| Check | Evidence |
|---|---|
| Candidate accounting and totals reconciliation; active and suspended | 96 + 24 primary population |
| Unprovisioned lifecycle, pending/deactivated excluded, row removal | 90 + 20 + 5 + 5 lifecycle population |
| Overlap/lease, disable mid-run, resume order, expired-lease recovery | integrated sweeps |
| Env kill switch | skipped, no run row |
| Freshness, suppression | read use case at advanced clock; four contributing schools |
| Sanitized failure, last good value retained | one broken tenant table |
| Privacy | no school id or schema name in the response or signals |

Already covered by existing suites and not duplicated: HTTP platform-read contract and audit event (`platform-tenant-read.http.test.ts`), queue job failure sanitizing and pause handling with fakes (`refresh-engine.unit.test.ts`), connection budget (`check:db-budget`).

Fixture assumption: C2 gives a membership total per school; the test splits it as STAFF = staff count and the rest half STUDENT, half GUARDIAN. Every tenth student, staff and membership row is inactive or suspended.

The sweep duration printed by the test is informational. It is **not** evidence for the 12-minute gate.

## NOT VERIFIED

- p95 school-request regression (upper 95% CI <= 10%), matched control/treatment, A/A calibration and protocol P1 to P9. None of it was run.
- The C3 request mix at the C4 20/60/120 concurrent sessions. No traffic was generated.
- Every valid full refresh <= 12 minutes.
- D15 read-path gates and error-rate increase <= 0.1 percentage points.
- Worker-job latency and pool pressure under school traffic.
- Real BullMQ queue pause, Redis restart, Sentry delivery and alert routing.
- Production roles and grants, backups, topology and capacity.

## CI evidence

| Item | Value |
|---|---|
| Verified code commit | `b3e64ea8adaa5e7aec92b9e19838f0d17b804d28` (includes `analytics-module` at `df7b38d4`) |
| Run | <https://github.com/younghustler252/multi-school-portal/actions/runs/53039081947> |
| `api` (S6.6 step, typecheck, DB budget, full suite) | pass |
| `web`, `audit`, GitGuardian | pass |

CI evidence is the step and job conclusions; the job logs were not downloaded. The commit that adds this section changes documentation only, and its SHA and CI result are recorded in the #215 description.

## Cleanup behaviour

- The database target is checked with `assertDisposableTarget` before any connection is opened.
- `createTestSchool` drops its schema when a tenant migration fails (`test-database-cleanup.test.ts`).
- Teardown attempts every step, checks for leftovers regardless, and lists what failed and what remains.
- Node 22 exits 0 when only an `after` hook fails. The teardown sets the exit status itself and `test:s6-6` runs the file directly, so a cleanup failure fails the CI step. Evidence recorded before `b3e64ea8` did not have this property.

Checked locally (PostgreSQL 16), not in CI: a clean run (8/8) left no schools, metric rows, run rows or tenant schemas; an unapproved target was refused; one forced schema-drop failure still dropped the other 119, exited 1 and named the remaining schema.

## Next phase: representative measurement

D15 stays NOT PASSED and S5 stays BLOCKED until the gates below pass on an approved environment. Thresholds are unchanged: `D15_THRESHOLDS` (`apps/api/scripts/lib/harness-stats.ts`) and P1 to P9 ([G0 closure](./analytics-s6-g0-closure.md)).

### Environment inputs required (owner / operator)

| # | Input | Status |
|---|---|---|
| E1 | Named disposable environment, who owns the test, permission to run load on it | required (C5) |
| E2 | Hardware: CPU model and count, RAM, storage type, shared or dedicated | required (C5) |
| E3 | Target Node, PostgreSQL and Redis versions (local uses PostgreSQL 15, CI 16) | required (C6) |
| E4 | PostgreSQL settings: `max_connections`, `shared_buffers`, `work_mem`, autovacuum, default `statement_timeout` | required |
| E5 | Pool and budget settings, including `DB_PROCESS_CONNECTION_BUDGET` and `DB_EXTRA_CONNECTIONS`; real connection headroom | required |
| E6 | Topology: API and worker as separate processes, and placement of database, Redis and load generator | required |
| E7 | If the database is on another host: a reviewed way to authorise that run (the disposable-database guard allows loopback only) | decision required if applicable (G0-F2) |

### Tooling gaps to close before measuring

The existing `tenant-aggregation-harness.ts` cannot judge the S6.6 gates as it stands:

- its treatment arm runs on-request `aggregate()` calls, not the S6.3 refresh sweep;
- its school traffic is one kind of small read with a fixed think time, not the C3 mix with C4 jitter;
- it times school requests in whole milliseconds (P7 needs sub-millisecond);
- it has no A/A mode or paired bootstrap interval (P2, P4, P5);
- it does not seed the C2 small/medium/large mix (the S6.6 test does).

Extending it needs a separately approved task. It should reuse the harness and the S6.6 fixtures.

### Measurement checklist

- [ ] E1 to E7 recorded with the evidence.
- [ ] Tooling gaps closed and reviewed.
- [ ] `check:db-budget` passes against the environment's `max_connections`.
- [ ] C1 and C2 seeded and reconciled; actual row counts recorded.
- [ ] C3 mix at C4 baseline 20, peak 60 and stress 120 sessions, identical seeded sequences for control and treatment. The 10% gate applies at baseline and peak.
- [ ] A/A calibration: 95% interval half-width <= 5% (P5), otherwise inconclusive.
- [ ] At least 10 matched pairs, up to 30, alternating order (P1, P3); paired bootstrap (P4). Upper bound <= 1.10 passes; lower bound > 1.10 fails; anything else is inconclusive.
- [ ] Every valid full refresh <= 12 minutes (P9).
- [ ] All D15 read-path gates; error-rate increase <= 0.1 percentage points.
- [ ] Worker-job latency and pool pressure reported (P8).
- [ ] Queue pause, env switch, worker crash recovery and Redis restart exercised on the real worker.
- [ ] Sentry delivery, alert rules ([runbook](../backend/analytics-refresh-runbook.md)), database grants and backup handling verified.
- [ ] No synthetic schema remains.
- [ ] Explicit owner go/no-go recorded.

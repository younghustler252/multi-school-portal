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
- The 20/60/120 session traffic mix. No traffic was generated.
- Every valid full refresh <= 12 minutes.
- D15 read-path gates and error-rate increase <= 0.1 percentage points.
- Worker-job latency and pool pressure under school traffic.
- Real BullMQ queue pause, Redis restart, Sentry delivery and alert routing.
- Production roles and grants, backups, topology and capacity.

## Pre-deployment checks

1. Name and provision a disposable representative environment; record hardware, runtime versions, PostgreSQL settings, pool settings and topology (C5/C6).
2. If the database is on a separate host, decide and review how that run is authorised. The disposable-database guard allows loopback only and must not be widened casually (G0-F2).
3. Run `check:db-budget` against the environment's `max_connections`.
4. Seed C1/C2 (record actual row counts) and run the 20/60/120 session mix.
5. Run A/A calibration; the interval half-width must be <= 5% (P5).
6. Run at least 10 matched pairs, up to 30 (P3), with sub-millisecond timing; apply the paired bootstrap rule (P4). Inconclusive is not a pass.
7. Confirm every valid full refresh finishes within 12 minutes (P9), and apply the D15 read-path and error-rate gates.
8. Exercise queue pause, the env switch, worker crash recovery and Redis restart on the real worker.
9. Verify Sentry delivery and the alert rules in the [refresh runbook](../backend/analytics-refresh-runbook.md), database grants, and backup handling.
10. Record results, then take an explicit owner go/no-go decision.

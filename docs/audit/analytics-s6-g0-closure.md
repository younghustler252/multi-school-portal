# R5.2 S6 G0 readiness closure: evidence and outstanding confirmations

> **Status:** documentation only. **G0 is NOT closed by this document.** It records what the repository proves for each G0 item, what it cannot prove, and the exact owner or operator confirmation that would close each item. **S6.1 has not been started and is not authorized.** No runtime, schema, migration, worker, queue, API, permission, registry, pool or concurrency change; no deployment; no production, staging or live tenant database access; no real school data.
> **Issue:** #182. Plan: comment [#8144228321](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8144228321). Owner decisions: [#8146377146](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8146377146), [#8168615577](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8168615577), [#8168620162](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8168620162). Baseline: design `docs/audit/analytics-s6-materialized-read-model-design.md`, readiness `docs/audit/analytics-s6-readiness-package.md`, decisions D-S6-01..13 (comments #8121945831, #8122349590).
> **Base inspected:** `analytics-module` at `2395a196122f95e1f5fb1944ff92040fa55b24a5` (merge of PR #197).
> **D15 is NOT PASSED. S5 remains blocked. D15 thresholds, tenant isolation, privacy suppression and the approved S6 metric scope are unchanged.**

Labels: **[Verified]** read in the repository at the base SHA or in committed evidence; **[Derived]** arithmetic on verified values; **[Cannot verify here]** not in the repository and not assumed; **[Proposal]** for the owner to accept, change or reject. A confirmation is **not** counted as given until it is posted on Issue #182 by the named owner or operator; nothing here counts an assumption as approval.

---

## 1. G0 outcome

| Gate | Outcome | What closes it |
|---|---|---|
| **G0-A** Privacy and access review | **BLOCKED** | Operator evidence for database roles and grants, backup and Redis handling, BI/replica/console access; owner decisions on cleanup/retention design and legal retention (section 2); small-population disclosure and trigger approach are now decided |
| **G0-B** Worker ownership and connection-budget review | **BLOCKED** | Named operations owner, alert routing, deployed topology, worker capacity, and an explicit answer on K=1 in the shared worker (section 3) |
| **G0-C** Representative environment and statistical protocol | **BLOCKED** | C1–C4 synthetic test inputs and P1–P9 are owner-decided; named/provisioned environment, topology and runtime versions (C5/C6) remain outstanding |
| **G0 as a whole** | **NOT CLOSED** | All three gates need an explicit evidence-backed pass. Until then S6.1, S6.3 and the performance gate stay not started |

Repository-verifiable parts of every gate are complete and are listed below; the remaining items are operational or owner facts the repository cannot contain.

---

## 2. G0-A: privacy and access review

### 2.1 Items, evidence and what remains

| # | Item | Repository evidence [Verified] | Cannot verify here | Closing confirmation (named role) | Counts as pass when |
|---|---|---|---|---|---|
| A1 | Which database role can read and write the per-school rows | One connection string, `DATABASE_URL` (`apps/api/src/config/env.ts` line 37), serves the public pool and every tenant pool in the API and the worker; `docs/backend/DATABASE_CONNECTIONS.md` states all schemas share one database role ("Isolation is by routing, not by privilege"); no `GRANT`, `REVOKE`, `CREATE ROLE`, `ALTER ROLE` or `ALTER DEFAULT PRIVILEGES` statement exists anywhere in the repository; the only compose file (`docker-compose.yml`) is local development (postgres:15, user `postgres`) | Whether production uses the same single role, whether any read-only or reporting roles exist, who holds superuser | **Operator** posts the role and grant listing of the target environment (names, `LOGIN`, `SUPERUSER`, schema-level privileges, default privileges; no passwords) | The listing is posted and the owner records that the new table's reader/writer set is acceptable, **or** the owner accepts the application-level boundary (A2) as an implementation acceptance criterion; actual role/grant evidence remains required |
| A2 | Application-level boundary around the new table | A precedent exists: `tests/analytics/platform-metrics.unit.test.ts` line 202 asserts that no S3 file imports the aggregator, tenant client, tenant context or pools | No such guard exists for a future S6 table | **Owner** accepts, as an implementation-plan acceptance criterion, an import-boundary test restricting the table's repository to the S6 refresh and read modules | Criterion recorded on Issue #182 (it is a requirement for S6.1/S6.4, not a deliverable now) |
| A3 | Backup and restore handling | `apps/api/scripts/backup-database.ts` runs `pg_dump "$DATABASE_URL" -F c` of the **whole** database; `restore-database.ts` uses `pg_restore --clean`; `docs/GO_LIVE_CHECKLIST.md` says to run `npm run db:backup` first; `docs/engineering/ci-and-merge-gates.md` states backup/restore and production connection settings "remain" unverified | Production backup mechanism, encryption, retention, who can read dumps, whether deleted aggregate rows persist in backups | **Operator** describes the production backup mechanism, retention and access | Description posted; owner records acceptance that derived per-school counts follow existing backup handling (they add no new exposure class: the dump already holds the tenant data they derive from) |
| A4 | Exports, BI, replicas, database console | A repository search found no BI, warehouse or reporting integration; the only analytics export is the school-realm, tenant-scoped, aggregate-only CSV (`usecases/analytics-export.usecase.ts`), which stores nothing | Any BI tool, read replica, ad-hoc console or analyst access outside the repository | **Operator** lists every principal and tool with database read access outside the application | List posted and the owner records that no non-application path may read the new table (or approves a named exception) |
| A5 | Retention and cleanup of deleted/deactivated schools | School release is a soft delete: `run-school-lifecycle.usecase.ts` lines 55 to 77 drop the schema, then update the `School` row (`deletedAt`, `status = deactivated`, `schemaName = null`); the row is never removed (no `school.delete` call in `apps/api/src`); so no foreign-key cascade will remove aggregate rows. The read path ignores non-candidates (design 6.4) | Legal or audit retention rules; the cleanup mechanism is not yet designed | **Owner** approves a cleanup design requirement (who deletes, when, and the 30-day run-summary purge) and states any legal/audit retention rule | Requirement and rule recorded; cleanup becomes an S6.3 acceptance criterion |
| A6 | Small-population disclosure and differencing (finding F-3) | `domain/cohort-privacy.ts` states the D11 rule applies to school-count cells, leaves totals untouched, and is "not a disclosure-control guarantee"; design 7.2.2 returns `observed` whenever `total` is null | Nothing further; this is a decision | **Owner decision recorded** in Issue #182 comment #8146377146 | Decision recorded; S6.4 acceptance criteria written from it |
| A7 | No ids, schema names, values or raw errors in logs, job data, Redis, Sentry | `sentry.ts` has no `beforeSend` scrubbing; existing workers send error objects and ids to Sentry (`notification.worker.ts` line 41 sends `recipientId` and `schoolId`); `removeOnFail: 50` retains failed jobs and reasons in Redis; Bull Board exposes 8 of 13 queues to `platform.queues.view` holders (`src/app.ts`, lines 108 to 113); `classify-tenant-error.ts` maps to a closed vocabulary but its comment says the raw error is kept "for the server log only" | Redis persistence and access; what Sentry and log sinks actually receive in production | **Owner** accepts the requirement as S6.3/S6.5 acceptance criteria (sanitize before throw, no ids in job data, a log-capture test); **operator** confirms Redis access and retention | Criteria recorded; operator statement posted |
| A8 | Audit of human-triggered refresh | `AuditService.log` with redaction (`audit-redaction.ts`); one `platform.analytics.read` event per served read. D-S6-07 and D-S6-13 require a security audit event for any human-triggered refresh | The operator-trigger mechanism is undefined (finding F-8) | **Owner decision recorded** in Issue #182 comment #8146377146 | Mechanism chosen and recorded |

### 2.2 Owner decision: small populations (A6)

**[Owner decision]** Apply the five-school suppression threshold to the number of contributing/read schools, not merely candidate schools. For each overall metric and each T-3 persona cell:
- Require at least five contributing schools.
- Below five, return both aggregate total and observed as null; coverage metadata may remain but must not disclose a suppressed aggregate.
- Keep the no-per-school API/export boundary.
- Residual differencing across successive qualifying aggregates is acknowledged as a limitation. The threshold is not a complete disclosure-control guarantee.

This resolves the owner decision only. Implementation and privacy tests remain part of the separately authorized S6.4 slice.

### 2.3 Owner decision: operator-trigger mechanism (A8, finding F-8)

**[Owner decision]** Preserve D-S6-13: no user-facing manual refresh. V1 recovery may be triggered only through a restricted internal operator runbook using a maintenance script, with a security audit event for every human-triggered invocation. No public endpoint is permitted. The named operator, credentials/access controls and operational route remain G0 blockers. This decision does not authorize building the script before S6.3 is separately authorized.

### 2.4 Owner decisions recorded on 2026-12-29

- **A2:** import-boundary and negative tests are mandatory for S6.1/S6.4.
- **A3:** use the existing whole-database backup/restore path; no separate aggregate export/backup path. Actual encryption, access and retention still require operator evidence.
- **A4:** no non-application BI, replica, analyst or console access to per-school aggregates in v1; any exception requires separate owner approval.
- **A5:** remove per-school rows within one 15-minute refresh interval after deactivation, deletion or schema loss; retain only aggregate run summaries/closed failure codes for 30 days; legal exceptions require separate review.
- **A7:** sanitize queue payloads and errors before logs/Sentry; add payload/log/capture tests; no raw DB errors or tenant identifiers in general telemetry.

### 2.5 Operator evidence template (G0-A)

> **Environment:** (name, purpose) **Date:** **Answered by:** (role)
> 1. Database roles, `LOGIN`/`SUPERUSER` flags, and schema privileges for the public and tenant schemas (no secrets).
> 2. Whether API, worker and scripts use the same role in this environment.
> 3. Every principal or tool with database read access besides the application (BI, replica, console, analysts).
> 4. Production backup mechanism, schedule, encryption, retention, and who may read or restore dumps.
> 5. Redis: persistence mode, who can connect, retention of failed jobs.
> 6. Where application logs and Sentry events go, who can read them, and retention.

---

## 3. G0-B: worker ownership and connection-budget review

### 3.1 Verified from the repository

| Fact | Source | Note |
|---|---|---|
| The worker is a separate process that registers **13** BullMQ workers with combined concurrency **18** (5 + 2 + 11 x 1) **[Derived]** | `apps/api/src/worker.ts`, `infrastructure/jobs/index.ts`, `workers/*` | `docs/backend/DATABASE_CONNECTIONS.md` still says 10 workers and 15 (finding F-7; not corrected here) |
| Tenant-looping jobs already run continuously: `audit-outbox` (every 60 s, `TenantContext.run` per school, `audit-outbox-relay.service.ts` line 49), `automation` and `event-reminders` (`*/5`), plus nightly jobs | schedulers and queues | Tenant-pool use by other jobs is continuous, not only overnight |
| Manifest topology: PostgreSQL `max_connections` 500; reserved 28; **api** 2 replicas + 1 surge, `processBudget` 70; **worker** 1 replica + 1 surge, `publicPoolMax` 20, `maxTenantPools` 16, `tenantPoolMax` 5, `extraConnections` 4, `processBudget` 104; **maintenance-script** 1 replica, 28; **migration-job** 1 replica, 2 | `apps/api/config/db-connection-budget.json` | This is the **declared** topology, not proof of what is deployed |
| Committed worst case is 3 x 70 + 2 x 104 + 28 + 2 = **448** against 472 available (500 minus 28 reserved), so manifest **headroom is 24 connections** **[Derived]**; the same numbers appear in the committed experiment record (`budgetPreflight`: committed 448, available 472, headroom 24) | manifest arithmetic; `docs/backend/evidence/d15-experiment/r1-C30-T0.json` | |
| `npm run check:db-budget` runs in CI (`.github/workflows/ci.yml`, step "Deployment connection budget (manifest fits max_connections, including rolling-deploy overlap)") and succeeded for the PR #197 head `6d806e2` (api job of run 52145983134) | CI job steps | It checks the manifest, not the live database; it could not be run in this sandbox because dependencies are not installed |
| K=1 in the existing worker needs one tenant pool slot and the public pool, so it adds **no** connections beyond `processBudget` 104 **[Derived]** | design 6.3 and 9.3 | Safety under shared-pool pressure is **[Unmeasured]** |
| A **dedicated** worker group would need `2 x processBudget` (one replica plus surge) within the 24-connection headroom, i.e. `processBudget` at most 12 **[Derived]**, or a reduced budget elsewhere | manifest arithmetic | A dedicated process with 20 public connections cannot fit without shrinking another group |
| Ownership: `CODEOWNERS` lists a single owner for the whole repository (`* @younghustler252`) and says a second reviewer is not yet confirmed | `CODEOWNERS` | No operations owner, rota or alert owner is recorded anywhere in the repository |
| Monitoring: the only integration is Sentry initialisation (`sentry.ts`); no alert rule, dashboard, pager or on-call definition exists in the repository; `deploy/` holds only `Caddyfile.example` and `verify-host-forwarding.sh`; no deployment manifest | search of docs, workflows, config and `deploy/` | Pool metrics exist in code (`getDatabasePoolMetrics`, `pool-health.ts`); their production consumers are unknown |
| Disable control: none exists; the nearest pattern is the scheduler registration itself (`upsertJobScheduler`) | `jobs/queues/*` | A flag is a design proposal (design 10.3), not an existing mechanism |

### 3.2 Items, status and closing confirmation

| # | Item | Status | Closing confirmation (named role) | Counts as pass when |
|---|---|---|---|---|
| B1 | Named owner for S6 worker correctness and a named platform-operations owner for worker/DB alert response (D-S6-08) | **BLOCKED** (repository names a single code owner only) | **Owner** names both roles and a backup | Names recorded on Issue #182 |
| B2 | Alert routing: where alerts go, who is paged, acknowledgement expectations | **BLOCKED** | **Operations owner** states the alert channel and escalation | A described, tested route exists (a failure-injection test in S6.5 proves it) |
| B3 | Deployed topology and real limits: worker replica count, surge, `max_connections`, pool env values, `DB_PROCESS_CONNECTION_BUDGET` | **BLOCKED** | **Operations owner** posts the deployed values and confirms they match the manifest | Values posted and equal to the manifest, or the manifest is corrected in a separate reviewed change |
| B4 | Connection headroom: is 24 connections of declared headroom accurate, and is any reservation for S6 needed | **BLOCKED** | **Operations owner** confirms actual current connection use (peak from `pg_stat_activity`, by `application_name`) | Peak figures posted showing room for K=1; "no extra reservation" confirmed |
| B5 | Shared-worker capacity: current pool pressure (`capacityWaiters`, evictions) and job runtimes in the shared worker | **BLOCKED** | **Operations owner** posts recent pool-pressure observations, or states they are not collected | Observation posted; if none are collected, collecting them becomes an S6.5 precondition |
| B6 | Does K=1 in the existing worker go ahead, or is a dedicated process required | **Owner starting choice recorded; operations capacity confirmation BLOCKED** | **Owner** approved shared worker, K=1; **operations owner** must confirm B4/B5 capacity evidence | Shared worker, K=1 is the starting choice; no dedicated group or extra connection reservation without a separate reviewed budget decision |
| B7 | Emergency disable and recovery procedure and who may run it | **BLOCKED** | **Operations owner** states who has authority; mechanism is an implementation-plan requirement (design 10.3) | Authority named; mechanism accepted as an S6.3 acceptance criterion |
| B8 | Redis persistence and access for BullMQ data | **BLOCKED** | **Operator** (same as A7) | Statement posted |
| B9 | Schedule placement | **Repository-verified, decision small** | **Owner** accepts that the 15-minute schedule uses an offset avoiding the `*/5` and hourly-minute-5 jobs | Recorded as a tuning detail in the S6.3 plan |

### 3.3 Operator evidence template (G0-B)

> **Environment:** **Date:** **Answered by:** (role)
> 1. Named operations owner and alert route for worker and database alerts.
> 2. Deployed worker replicas, surge, PostgreSQL `max_connections`, and the pool/budget env values actually set.
> 3. Peak connection counts over the last 14 days by `application_name`, and the largest single-minute peak.
> 4. Recent worker pool pressure: waiters, capacity evictions, `connectionsWaiting`, or a statement that they are not collected.
> 5. Run times of the existing tenant-looping jobs (`audit-outbox`, `automation`, `event-reminders`, ledger-integrity, billing) at current school count.
> 6. Whether a dedicated worker group is operationally acceptable.
> 7. Who may disable the refresh in an emergency, and how quickly they can act.

---

## 4. G0-C: representative environment and statistical protocol

### 4.1 Verified from the repository

| Fact | Source |
|---|---|
| **120 synthetic schools** is the approved initial disposable-environment target, a **test target only**: not 120 real schools and not a capacity claim; capacity beyond 120 or with real table sizes is unmeasured | Owner statement on PR #197; `D15_THRESHOLDS` (`harness-stats.ts`) |
| The existing harness records an **environment block** in every result: Node version, platform, CPU count and model, memory, whether CI, PostgreSQL full version string and `maxConnections`, `sharedBuffers`, `workMem`, pool and env overrides, aggregator settings, and a budget preflight (committed, available, headroom, live fit) | `docs/backend/evidence/d15-experiment/r1-C30-T0.json` (`environment`) |
| The block does **not** record: process topology (API and worker as separate processes), Redis, storage type, network placement, the load generator host, autovacuum and WAL settings, or whether the host is dedicated | same file; its own `runnerNote` says load generator, pools and PostgreSQL share one host |
| The **disposable-database guard** permits only `localhost`, `127.0.0.1` or `::1`, port 5432, database exactly `schoolos_test` or `core_test`; it must not be widened | `apps/api/scripts/lib/disposable-database.ts` lines 19 to 21 and 47 |
| Consequence of the guard: the harness can only run with the **database on the same machine as the harness**, which differs from a production shape where the database is on its own host. A separate-host topology needs a separately reviewed mechanism (a decision for S6.6, **not** a change to the guard) | guard source |
| Local development uses PostgreSQL 15 (`docker-compose.yml`), CI uses PostgreSQL 16 (`ci.yml`; experiment evidence shows 16.16); the production version is **[Cannot verify here]** | `docker-compose.yml`, `ci.yml`, evidence |
| The harness exercises `TenantAggregator` and school requests; **the S6 refresh job and read path do not exist**, so no S6 benchmark can run before S6.2 to S6.4 exist. The protocol below is therefore only a definition until then | `tenant-aggregation-harness.ts` |
| Control-baseline noise in PR #188 (13 arms at 120 schools): control school-request p95 was 5 to 12 ms (whole milliseconds), with between-repetition spread up to 43% of the median | `summary.json` (computed in the readiness package, section 5.8) |

### 4.2 Owner-decided synthetic inputs and remaining environment inputs

| # | Input | Status | Approved test specification / remaining evidence |
|---|---|---|---|
| C1 | 120-school status mix | **Owner decision recorded** | Primary fixture: 96 active provisioned + 24 suspended provisioned. Lifecycle fixture: 90 active provisioned + 20 suspended provisioned + 5 active unprovisioned + 5 suspended unprovisioned; pending/deactivated excluded. |
| C2 | Synthetic tenant table sizes | **Owner decision recorded** | Small: 80 schools × 250 students/25 staff/250 memberships/1,000 payments; medium: 30 × 1,000/100/1,000/5,000; large: 10 × 3,000/300/3,000/20,000. Seeded and reconciled; record actual rows. |
| C3 | School-request mix | **Owner decision recorded** | Fixed matched mix: 50% dashboard/home, 20% student/attendance, 15% finance/payment, 10% report cards, 5% other authenticated school reads. |
| C4 | Concurrency and traffic profile | **Owner decision recorded** | Baseline 20, peak 60, stress 120 concurrent sessions; mean 5-second think time with jitter; identical seeded sequences for matched control/treatment. |
| C5 | Named disposable environment, topology and test ownership | **Unresolved** | Owner and operator must name/provision the environment and record hardware, runtime, Redis, database/load-generator placement and cleanup proof. |
| C6 | PostgreSQL and Node versions to mirror | **Unresolved** | Operator must identify deployed/target versions; do not infer production versions from local or CI. |

C1–C4 are owner-decided synthetic inputs. C5/C6 remain external environment confirmations; the approved 120-school target does not establish representativeness.

### 4.3 Owner-decided synthetic fixture and workload (C1–C4)

The initial synthetic profile is fixed by Issue #182 comment #8168615577. It is an engineering stress fixture, not a measured customer distribution or production-capacity claim.

- **C1 population:** primary complete-coverage fixture has 96 active provisioned and 24 suspended provisioned schools. A separate lifecycle/partial-coverage fixture has 90 active provisioned, 20 suspended provisioned, 5 active unprovisioned and 5 suspended unprovisioned schools; all 10 unprovisioned candidates must be represented as unavailable/incomplete. Pending and deactivated schools are excluded.
- **C2 sizes:** 80 small schools (250 students, 25 staff, 250 memberships, 1,000 payments each); 30 medium schools (1,000, 100, 1,000, 5,000); 10 large schools (3,000, 300, 3,000, 20,000). Seed data and membership/persona counts must reconcile; report actual row counts.
- **C3 request mix:** 50% dashboard/home, 20% student/attendance, 15% finance/payment, 10% report cards, 5% other authenticated school reads. Use identical endpoint weights for control and treatment; exclude platform analytics from the school-request denominator.
- **C4 traffic:** baseline 20, peak 60 and stress 120 concurrent sessions, mean 5-second think time with jitter. Use identical seeded request sequences and alternate control/treatment order. The 10% p95 regression gate applies at baseline and peak; stress is diagnostic and must still report applicable D15 safety checks.

These are owner-decided test inputs only. They must not be described as representative customer percentiles until validated against appropriate anonymized operational evidence.

### 4.4 Environment record the evidence must carry

Hardware (CPU model and count, RAM, storage type, shared or dedicated host); runtime (OS, Node, PostgreSQL version and settings including `max_connections`, `shared_buffers`, `work_mem`, autovacuum, default `statement_timeout`); pool and budget settings (the existing `environment` block plus `DB_PROCESS_CONNECTION_BUDGET` and `DB_EXTRA_CONNECTIONS`, and the `npm run check:db-budget` result); topology (API and worker as separate processes, Redis, database host, load generator host, network placement); data (the C1 to C4 inputs, generated synthetically); teardown proof (no synthetic schema remains). The existing block covers the first three groups in part; the rest are additions for S6.6.

### 4.5 Statistical protocol: approval table

**[Owner decision]** The 10% school-request p95 regression limit and 12-minute full-refresh limit remain unchanged. Protocol P1–P9 below is approved in Issue #182 comment #8146377146. *Inconclusive* is distinct from *pass* and *fail*.

| # | Protocol element | Owner decision | Acceptance interpretation |
|---|---|---|---|
| P1 | Matched-control design | Same-environment matched control/treatment pairs; alternate order across pairs; hold workload/profile fixed | Comparisons must be paired and use the same documented environment and workload |
| P2 | A/A calibration | Mandatory before treatment comparisons | A/A establishes whether the environment can resolve the 10% regression limit |
| P3 | Minimum matched pairs | At least 10; continue up to 30 if needed to meet precision | If precision remains insufficient at 30 pairs, result is inconclusive |
| P4 | Interval method | Paired bootstrap 95% confidence interval for treatment/control school-request p95 ratio | Pass only if upper bound <=1.10; fail if lower bound >1.10; otherwise inconclusive |
| P5 | Validity rule | A/A 95% interval half-width must be <=5% around its ratio estimate | If wider, environment is inconclusive and treatment cannot pass |
| P6 | Absolute tolerance for low baselines | No absolute-millisecond exception | If timer resolution/noise cannot resolve the relative limit, report inconclusive; do not relax 10% |
| P7 | Timer resolution | Monotonic high-resolution timer with sub-millisecond precision | Preserve raw precision; do not round to whole milliseconds for the gate |
| P8 | Worker-job latency and pool-pressure limits | Report metrics; no additional numeric v1 thresholds | All applicable D15 thresholds remain mandatory and unchanged |
| P9 | Repetition of the 12-minute gate | Every valid full-refresh repetition must complete within 12 minutes | Do not pass on an average; document invalid infrastructure runs and classify them as inconclusive pending rerun |

### 4.6 What is verified now for G0-C

- The harness's environment block, budget preflight, guard and cleanup evidence exist and are reusable as the record (4.1).
- The two approved limits, 120-school target, and C1–C4 synthetic fixture/workload decisions are recorded in Issue #182.
- Statistical protocol P1–P9 is owner-approved. C5/C6 (named environment, topology and runtime versions) remain **unresolved**; protocol approval and synthetic profile choices do not establish representativeness or performance.

---

## 5. Findings from this round

| Id | Finding | Evidence | Needed |
|---|---|---|---|
| G0-F1 | Declared manifest headroom is only 24 connections, so a dedicated S6 worker group could not fit with default-sized pools (a group of one replica plus surge needs `processBudget` at most 12) | manifest arithmetic (3.1) | Operations confirmation of real headroom (B4); the shared worker at K=1 is consistent with D-S6-08 |
| G0-F2 | The disposable-database guard forces the database and harness onto one host; a representative separate-host topology cannot run under the guard and the guard must not be widened | `disposable-database.ts` | Owner decision for S6.6 on how a separate-host test is authorised and reviewed |
| G0-F3 | The repository contains no deployment manifests, alert definitions, backup configuration or role definitions, and records a single code owner; every operational G0 fact is therefore outside the repository | `deploy/`, `CODEOWNERS`, searches | The operator and owner confirmations in sections 2.4 and 3.3 |
| G0-F4 | Local development uses PostgreSQL 15 and CI uses 16, so any performance evidence must name the version and the production version must be confirmed | `docker-compose.yml`, `ci.yml` | C6 |

Earlier findings (F-1 to F-11 in the readiness package) are unchanged; where this document adds evidence to one it says so (A6 to F-3, A8 to F-8, A7 to F-4, A5 to F-6, B-items to F-7 and F-9).

---

## 6. Sequencing implications (from the plan in comment #8144228321)

- **S6.1 stays blocked** until G0-A and G0-B each have an explicit evidence-backed outcome. This document lists exactly which confirmations those are.
- **S6.3 stays blocked** until B1 to B7 are answered by operations.
- **The performance gate is not judged** until the approved P1–P9 protocol is applied in an agreed, provisioned environment. C1–C4 are owner-decided synthetic inputs; C5/C6 remain blocked pending environment and operator confirmation.
- Nothing here changes D15, S5, the approved cadence, stale age, hard-stale age, 12-minute limit, 10% limit, K=1 start, metric scope or privacy suppression.

---

## 7. Validation performed

- Read-only repository inspection at base `2395a196122f95e1f5fb1944ff92040fa55b24a5`: `CODEOWNERS`, `docker-compose.yml`, `deploy/`, `.github/workflows/ci.yml`, `apps/api/config/db-connection-budget.json`, `apps/api/scripts/lib/disposable-database.ts`, `apps/api/scripts/backup-database.ts`, `restore-database.ts`, `docs/GO_LIVE_CHECKLIST.md`, `docs/engineering/ci-and-merge-gates.md`, `docs/architecture/background-processing.md`, `docs/backend/DATABASE_CONNECTIONS.md`, `docs/backend/evidence/d15-experiment/r1-C30-T0.json`, and the sources cited in the readiness package.
- Arithmetic checked: 3 x 70 + 2 x 104 + 28 + 2 = 448; 500 - 28 = 472; 472 - 448 = 24; 2 x 12 = 24; 5 + 2 + 11 = 18. The committed experiment record reports the same 448, 472 and 24.
- `npm run check:db-budget` could not be run in this sandbox (dependencies are not installed); its CI result is cited from the PR #197 head's api job.
- No code was executed against a database; no environment was contacted. This PR changes one documentation file and nothing else.
- CI results for the exact head of this PR are recorded in the PR description, not inferred from any other commit.

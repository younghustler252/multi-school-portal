# R5.2 S6 pre-implementation readiness package

> **Status:** documentation and read-only source inspection only, for owner review. **It authorizes nothing.** No S6 implementation, application code, schema, migration, index, generated client, worker, queue, endpoint, UI, permission, registry or pool/concurrency change is made or proposed for immediate action. No production, staging or live tenant database was accessed. No deployment or `refactor/modules` integration.
> **Issue:** #182. Assignment: comment [#8122349590](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8122349590). Related: readiness review [#8121988302](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121988302), decision approval [#8121945831](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121945831), decision proposal [#8121926237](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121926237).
> **Base inspected:** `analytics-module` at `2130cabb3751275b03bc6b831e26ea3b2e603dcf` (merge of PR #194; re-fetched before work started).
> **D15 is NOT PASSED. S5 remains blocked. D15 thresholds are unchanged.** The 120-school evidence is synthetic, from shared CI runners, and is not production or representative capacity evidence.

Labels: **[Fact]** verified in source or committed evidence at the base SHA; **[Derived]** arithmetic on facts; **[Unmeasured]** nothing in the repository measures it; **[Needs confirmation]** an operator or owner fact that is not in the repository and is **not assumed**; **[Proposal]** a suggestion for the owner to accept or change.

---

## 1. Summary

| Gate | Result | One-line reason |
|---|---|---|
| R1. Owner decisions D-S6-01 to D-S6-13 | **PASS** | Approved and recorded (comments #8121945831, #8122349590); synced into the design document by this PR |
| R2. Design document synchronized | **PASS in this PR (effective on merge)** | Sections 6, 10.3, 11.4, 12, 13, 14 updated; evidence: the diff |
| R3. Privacy and access review | **BLOCKED** | Source-level review done (section 3); database role grants, backup/export handling, BI paths and a small-population disclosure rule need owner/privacy and operator confirmation |
| R4. Operations and connection budget | **BLOCKED** | Topology and budget reviewed from source (section 4); alert routing, worker capacity, headroom and ownership are not in the repository |
| R5. Performance acceptance limits | **PARTIAL, BLOCKED for judging** | Limits approved (10% p95, 12 minutes); the **120-synthetic-school test target is approved**, but the status mix, per-table row counts, request mix, concurrency and traffic profile are **unresolved**, and the 10% gate is **not currently judgeable**: its statistical rule is a **proposal awaiting owner approval** (finding F-10) |
| R6. Representative test environment and protocol | **BLOCKED** | Protocol defined here (section 5); the environment is not agreed or provisioned |
| R7. First-deployment permission gate (D3) | **BLOCKED for rollout only** | Needs an inventory in the target environment and separate owner approval; does not stop isolated development or test work |
| R8. Bounded implementation plan | **NOT STARTED** | By the owner's sequence it follows review of this package and separate authorization |
| D15 / S5 | **D15 NOT PASSED; S5 BLOCKED** | Unchanged |

Eleven findings (F-1 to F-11) that the previous documents did not state are in section 6; the ones that change what must be decided are F-3 (small-population disclosure), F-5 (stale-age margin), F-8 (no operator-trigger mechanism defined) and F-10 (10% gate versus noise).

---

## 2. Design document synchronization (gate R2)

`docs/audit/analytics-s6-materialized-read-model-design.md` was updated, documentation only:

- **Header:** status now says the design is merged (`2130cab`), the 13 decisions are approved, approval is not implementation authorization; links to the four Issue #182 comments; revision note says approved values are objectives to validate, not measured results.
- **Section 1, item 5:** replaced "what the owner must decide" with the approved summary and a pointer here.
- **Section 6.2:** approved 15/30/120-minute values stated as objectives; added the derived stale-margin note (F-5).
- **Section 6.3:** K=1 recorded as the approved start; pressure-aware pause/degrade stated to be new behaviour that does not exist in `tenant-aggregator.ts`.
- **Section 6.4 and run entity:** "manual" refresh removed to match D-S6-13; the first-build and recovery path is an operator-triggered runbook action with a security audit event, with the mechanism flagged as undefined (F-8); `trigger` values are `schedule` or `operator`.
- **Section 11.4:** the 10% and 12-minute gates added as item 6, additional to D15.
- **Section 12:** the options table is replaced by the **approved decision record** (values preserved, status per decision, outstanding gates named).
- **Section 13:** S6.0 marked complete; slices stated as not authorized; the A3 harness row states it is excluded from v1 and needs separate approval.
- **Section 14:** two risk rows updated to the approved state.

Sections that analyse rather than decide (3, 4, 5, 7, 8, 9) are unchanged. The approved values are copied from the owner's comments without modification.

---

## 3. Privacy and access review (gate R3)

**Scope:** per-school aggregate rows in the public database (D-S6-06), and everything that could read, copy, log or retain them. Method: read-only inspection of source, configuration and tests at the base SHA. Nothing was run against a database.

### 3.1 Access paths traced

| Path | Verified source-level fact | Consequence for S6 |
|---|---|---|
| Application database role | One connection string, `DATABASE_URL` (`apps/api/src/config/env.ts`, line 37), for the public pool and every tenant pool. `docs/backend/DATABASE_CONNECTIONS.md` (section on risks, "Isolation is by routing, not by privilege") states that all schemas share **one database role** and that a fully qualified query to another schema works. A search of `apps/api/prisma` and the repository for `GRANT`, `REVOKE`, `CREATE ROLE`, `ALTER ROLE` and `ALTER DEFAULT PRIVILEGES` found no statement (no SQL file defines roles or grants) **[Fact]** | "Restricted to the application service role" is **already the case for every table and gives no extra protection**: any code running with that role can read the new table, and the API, the worker and the maintenance scripts all use it. Real protection must come from application structure (F-1) and from roles the operator manages outside the repository **[Needs confirmation]** |
| API routes | Platform analytics routes need `platform.analytics.view` (STAFF only, scope ALL; `routes/analytics.platform.routes.ts`, `analytics.permissions.ts`). No platform route serves per-school or tenant data today; `TenantAggregator` is not wired to any endpoint **[Fact]**. School-realm analytics export (`usecases/analytics-export.usecase.ts`) is tenant-scoped, aggregate-only, "nothing is stored for later download" and audit-logged **[Fact]** | A school-realm user has no route to platform tables. `grantsAll` platform roles inherit `platform.analytics.view` automatically (`Access.can`, prep doc 11.3), so aggregate S6 output reaches every `grantsAll` holder: that is why gate R7 (D3) matters for rollout |
| Import isolation | `platform-metrics.usecases.ts` and `platform-metrics.repository.ts` state no tenant dependency, and `tests/analytics/platform-metrics.unit.test.ts` line 202 checks the imports of the S3 files **[Fact]** | The same pattern can bound which modules may touch the new table (F-1); it does not exist yet |
| Bull Board | `/admin/queues` requires `authenticate` and `platform.queues.view` (`src/app.ts`, lines 108 to 113). It lists **8 of the 13 registered queues** (billing, notification, automation, event-reminders, provisioning, school-lifecycle, term-lifecycle, class-pdf; not ledger-integrity, audit-outbox, payment-reconciliation, recurring-expenses, webhook-retry) **[Fact]** | Job payloads and failure reasons are visible to holders of `platform.queues.view`. An S6 queue must carry no school id or value in job data, and its failure messages must be sanitized (F-4). It would not appear in Bull Board unless added |
| Backups | `npm run db:backup` runs `pg_dump "$DATABASE_URL" -F c` for the **whole database** into `backups/` (gitignored) (`apps/api/scripts/backup-database.ts`); restore is `pg_restore --clean` (`restore-database.ts`) **[Fact]** | A dump already contains every tenant schema, so per-school aggregates add **no new class of exposure** to a dump (they are derived from data the dump already holds). The production backup mechanism, encryption, retention and who can read dumps are not in the repository **[Needs confirmation]** |
| Exports and BI | A search of the repository for BI and warehouse tools found none; the analytics CSV export is the school-realm one above **[Fact]** | No in-repo BI or export path would expose the table. External BI, replicas or database console access are outside the repository **[Needs confirmation]** |
| Logs and error tracking | Sentry is initialised without a `beforeSend` filter or scrubbing (`src/infrastructure/monitoring/sentry.ts`); worker failure handlers pass the error and ids to Sentry (for example `notification.worker.ts` line 41 sends `recipientId` and a school id; `ledger-integrity.worker.ts` sends the error) **[Fact]**. `removeOnFail: 50` keeps failed jobs and their reasons in Redis for queues such as ledger-integrity **[Fact]** | D-S6-07 (no school ids, schema names, values or free-text DB errors in general logs) is **not met by the existing worker pattern**; the S6 job must classify errors to the closed vocabulary before anything is thrown, logged or sent (F-4) |
| Audit | `AuditService.log` redacts values through `redactAuditValue` (`modules/audit/services/audit-redaction.ts`) **[Fact]**. Platform reads write one `platform.analytics.read` event with route, period and outcome only | Human-triggered refresh needs its own audit action (D-S6-07); the redaction helper exists but does not decide what an event may contain |

### 3.2 Retention and deletion lifecycle [Fact]

- School "release" is a **soft delete**: `run-school-lifecycle.usecase.ts` (`release`, lines 55 to 77) runs `DROP SCHEMA ... CASCADE`, then updates the `School` row to `deletedAt = now`, `status = deactivated`, `isActive = false`, `schemaName = null` and anonymised subdomain/email. The row stays. No `school.delete` call exists in `apps/api/src` (the only matches are in the generated client) **[Fact: search result]**.
- Consequences for S6: (a) aggregate rows keyed by `schoolId` are **not removed by any foreign-key cascade** after a release, so D-S6-05's "cleanup for deactivated and deleted schools" needs an explicit mechanism (a cleanup step in the refresh run, or a retention job) that is **not yet designed**; (b) the read path already ignores rows whose school is not a current candidate (design section 6.4), so stale rows cannot be counted; (c) the one-current-value-per-school rule keeps storage bounded to schools x metrics x versions.
- Run summaries and closed failure codes are kept 30 days (D-S6-05); the purge mechanism for them is also not yet designed. Whether any legal or audit rule requires longer or shorter retention is **[Needs confirmation]** (the decision itself says "confirm before implementation").

### 3.3 Cohort suppression and differencing: the existing rule does not cover S6 (F-3)

`src/modules/analytics/domain/cohort-privacy.ts` states that the D11 cohort unit is a **school**, that totals are **not** touched, and that the rule "does not prevent differencing ... is not a disclosure-control guarantee and must not be described as one" (accepted residual inference, PR #155 review). For S6:

1. **A tenant total over few schools is a single school's value.** With `candidateSchools` of 1 to 4, `total` (and `observed`) equals one school's active-student count or the sum of a handful. The D11 rule never suppresses totals, and the design's `observed` aggregate is returned precisely when coverage is partial, so `observed` over `readSchools` of 1 to 4 would expose small groups.
2. **`observed` can be differenced across reads.** Two reads that differ by one school entering or leaving `readSchools` (one refresh apart, 15 minutes) isolate that school's value as the difference of `observed`. This is the same accepted residual as S3 for categorical counts, but here it applies to *values*, not only school counts.
3. **T-3 persona cells count memberships, not schools**, so D11's school-count unit does not apply to them as written; a persona cell with few memberships in a small cohort is not governed by any rule. **T-4** (`hasData`) is a per-school boolean; its published share is a cohort cell over schools and is governed by D11, but only when coverage is complete (prep doc 6.2).

**What the review can and cannot say.** The design (section 9.2) already flagged differencing as a residual hypothesis. The approved D-S6-06 retains "cohort suppression under five" but does not say what happens to totals and `observed` when fewer than five schools contribute. **This needs an explicit owner/privacy decision** [Proposal for the reviewer to accept or change: withhold `total` and `observed` (return `null` with the coverage counts) while `readSchools` is below the cohort threshold; state in the contract that differencing across reads is an accepted residual or define a mitigation]. This is a blocker for the read-path slice, not for a database-free design review.

### 3.4 What cannot be verified without the disposable or target environment

| Control | Why not verifiable from source | Evidence required later |
|---|---|---|
| Actual PostgreSQL roles, grants and default privileges in each environment | No role or grant is defined in the repository (3.1) | Role/grant listing from the target environment, reviewed by the owner or operator |
| That ordinary staff, school users, exports and BI cannot read per-school rows at the database level | The only barrier in source is application routing | Role inventory plus a documented statement of who holds database console, replica and dump access |
| Backup encryption, retention, restore access and deletion behaviour for the new table | Backup scripts only invoke `pg_dump` | Operator statement of the production backup mechanism and retention |
| Redis persistence and access for BullMQ job data | Not in repository | Operator confirmation |
| Absence of ids, schema names, values and raw DB errors in all logs and Sentry events | Needs a running job and captured outputs | A log-capture test in the disposable environment (section 5.9) |

### 3.5 Tests that exist and tests that would be needed

Existing and relevant **[Fact]**: `tests/analytics/cohort-privacy.test.ts` (D11 rule), `tests/analytics/platform-metrics.unit.test.ts` line 202 (no S3 file imports the aggregator, tenant client, context or pools), `tests/analytics/tenant-aggregator.unit.test.ts`, `tests/analytics/tenant-aggregation.db.test.ts` (real-DB cancellation and coverage), `tests/analytics/platform-metrics.http.test.ts` (audit event contains no metric value; known date-pattern flake, section 6, F-11), `tests/analytics/platform-capabilities.http.test.ts`. **Needed later (not written here):** a response-body scan for school ids and schema names, an import-boundary test for the new table (F-1), a log-capture test for the refresh job, a small-population suppression test, and a cleanup test for released schools.

### 3.6 Privacy review record

| Item (from comment #8121988302, finding C) | Status |
|---|---|
| Exact role that can read and write the rows | **BLOCKED**: one shared application role in source; the real role and any separation are **[Needs confirmation]** |
| Ordinary staff, school users, exports, BI cannot read per-school rows | **Source level: no route or export reads them (none exist yet). Database level: BLOCKED** |
| Backup/export treatment and retention/deletion behaviour | **BLOCKED**: scripts verified; production mechanism **[Needs confirmation]**; cleanup mechanism **not yet designed** (3.2) |
| Cohort suppression and differencing, including small total populations | **BLOCKED on an owner/privacy decision** (3.3) |
| No ids, schema names, values or raw errors in logs or responses | **Not met by existing worker pattern; must be built and tested** (F-4) |

---

## 4. Operations and connection-budget review (gate R4)

### 4.1 Worker topology [Fact]

`apps/api/src/worker.ts` calls `initWorkers()` and `initSchedulers()`. `infrastructure/jobs/index.ts` registers **13** workers:

| Worker | Concurrency | Schedule (where in source) | Touches tenant schemas (by import of tenant context in its use case) |
|---|---|---|---|
| provision-schema | `PROVISION_JOB_CONCURRENCY` = 2 (`pool/unmanaged-pool.ts`) | on demand | uses its own bounded plain pools, not the manager |
| notification | 5 | on demand | yes |
| automation | 1 | `*/5 * * * *` | yes |
| event-reminders | 1 | `*/5 * * * *` | yes |
| billing | 1 | `5 * * * *` | no direct tenant-context reference in `billing-lifecycle.service.ts` (indirect use not checked) |
| school-lifecycle | 1 | `0 3 * * *` | no tenant-context reference in the use case; public DB (drops schemas) |
| term-lifecycle | 1 | `0 7 * * *` | yes |
| payment-reconciliation | 1 | every 60 s | yes |
| ledger-integrity | 1 | `30 2 * * *` | yes, sequential over all schools |
| recurring-expenses | 1 | `0 5 * * *` | yes |
| class-pdf | 1 | on demand | yes |
| audit-outbox | 1 | every 60 s | **yes**: `audit-outbox-relay.service.ts` line 49 runs `TenantContext.run` per school |
| webhook-retry | 1 | every 60 s | no tenant-context reference in `auto-retry.usecase.ts` (indirect use not checked) |

Combined registered concurrency is 5 + 2 + 11 x 1 = **18** **[Derived]**. `docs/backend/DATABASE_CONNECTIONS.md` still says "10 BullMQ workers with a combined concurrency of 15" and "Set its `DB_TENANT_POOL_MAX_TENANTS` to at least 15": the document is **out of date** against the code (F-7). The last column comes from searching each job's use case or service file for `TenantContext`, `withTenant` or `getTenantClient`; indirect use through other files was not traced, and the number of jobs that hold a tenant pool at the same time is **[Unmeasured]**. Two schedules already loop over schools every minute or five minutes (audit-outbox, automation, event-reminders), so tenant-pool use by other jobs is continuous, not only nightly.

### 4.2 Connection budget [Fact + Derived]

`apps/api/config/db-connection-budget.json`: PostgreSQL `max_connections` 500; reserved 28 (superuser 3, backup 10, admin 10, monitoring 5); **worker:** 1 replica + 1 rolling surge, `publicPoolMax` 20, `maxTenantPools` 16, `tenantPoolMax` 5, `extraConnections` 4, `processBudget` 104 (20 + 16 x 5 + 4); API: 2 replicas + 1 surge, 10 tenant pools, `processBudget` 70. `npm run check:db-budget` runs in CI. Worst-case worker connections are 104 per process, and the rolling surge doubles the worker during a deploy.

- The approved K=1 reads **one school at a time**, so the sweep needs one tenant pool slot and one connection plus the public pool for writes. That is **no increase** to `maxTenantPools`, `tenantPoolMax` or `processBudget` **[Derived]**; the sweep would compete for the existing 16 pool slots with other jobs (up to 18 registered concurrent jobs against 16 slots, so pressure is possible without S6) **[Derived]**.
- **Can the existing worker safely host K=1?** On source evidence alone: *the budget arithmetic permits it* (no new connections, `check:db-budget` unaffected), but *safety is not established*: pressure behaviour of the shared 16 slots under S6 plus the existing jobs is **[Unmeasured]**, the approved pause/degrade behaviour does not exist yet (F-9), and the operator facts in 4.5 are not known. This gate stays **BLOCKED**.
- No pool ceiling or worker concurrency is changed or proposed here (owner boundary).

### 4.3 Scheduling and overlap [Fact + Proposal]

The BullMQ scheduler pattern is `upsertJobScheduler` with a cron `pattern` and `tz: "Africa/Lagos"` (for example `ledger-integrity.queue.ts`: `30 2 * * *`, `attempts: 2`, `removeOnComplete: 20`, `removeOnFail: 50`). The ledger-integrity job visits all schools sequentially, which is the nearest precedent for a sweep. A 15-minute S6 schedule would coincide on the quarter hours with the `*/5` automation and event-reminder jobs and with the hourly billing job at minute 5 **[Derived]**. [Proposal] choose a minute offset that avoids the busiest minutes, as a tuning detail for the implementation slice.

### 4.4 Pause/degrade, disable and recovery requirements (what must exist before launch)

| Requirement | Source of requirement | Current state | Status |
|---|---|---|---|
| Pressure-aware pause/degrade at K=1 | D-S6-08 | The aggregator only lowers K to 1 under pressure (`resolveConcurrencyLimit`, `tenant-aggregator.ts` line 46; pressure test at line 180); there is no "pause" | **New behaviour** (F-9) |
| Emergency disable | Readiness review D | No S6 flag exists. Design 10.3 proposes a runtime flag checked between schools | Not built; the flag mechanism and who may flip it are **[Needs confirmation]** |
| Overlap protection | Design 6.3 | None exists; BullMQ job ids alone do not survive a Redis reset | Design proposes a database lease; not built |
| Recovery after worker restart | Design 6.3 | The aggregator has no checkpoint; a restart redoes the pass (the PR #188 per-school times, 118 to 240 ms on small synthetic tables on shared runners, give 14 to 29 s of single-slot work at 120 schools **[Derived]**) | Duration at representative table sizes and at larger populations is **[Unmeasured]**; whether restart-from-the-start is acceptable must be re-confirmed there |
| Operator-triggered recovery | D-S6-13 and D-S6-07 | No mechanism defined (F-8) | **Undefined** |
| Alert routing | D-S6-08 | The only monitoring integration in source is Sentry initialisation (`sentry.ts`); no alert rule, pager, on-call or dashboard definition exists in the repository (search of docs, workflows and config) | **[Needs confirmation]** |

### 4.5 Operator and owner confirmations required (not assumed)

1. Who is the named platform-operations owner for worker and database alerts, and where alerts are routed (the repository has no routing).
2. Whether production runs one worker replica as in the manifest, and the real `max_connections`, replica count and surge actually deployed.
3. Whether current worker pool pressure (waiters, evictions) is observed today, and where those metrics are read (`getDatabasePoolMetrics` exists in source; its consumers in production are unknown).
4. Whether the shared worker can absorb K=1 or a dedicated worker/process is required (D-S6-08 leaves this to measurement).
5. The emergency-disable procedure and who may run it.
6. Redis persistence, access and retention for BullMQ data.
7. Production backup mechanism, encryption and retention (privacy gate overlap).

---

## 5. Performance protocol (gate R6)

**Approval status of this section.** Approved by the owner: the D15 thresholds (unchanged), the **10% school-request p95 regression limit** against a matched control run, the **12-minute full-refresh limit**, and **120 synthetic schools as the initial disposable-environment test target**. **Everything else in this section is a proposal requiring explicit owner approval**: the paired 95% confidence-interval rule, the A/A validity threshold, the number of pairs, the repetition counts, any absolute tolerance, the A/A calibration procedure and the "inconclusive" classification. Until the owner approves a statistical rule, **the 10% gate is not currently judgeable**, and no result may be reported as passing it. An *inconclusive* result is a separate outcome from *pass* and *fail* and is never counted as a pass.

This protocol is the repeatable procedure for the S6 load-test gate. **Nothing in it has been run.** It does not change any D15 threshold, adds the two approved refresh gates, and treats the existing 120-school harness as a smoke test.

### 5.1 What the 120-school harness is and is not [Fact]

`apps/api/scripts/tenant-aggregation-harness.ts` with `scripts/lib/harness-stats.ts`, `scripts/lib/budget-preflight.ts` and `scripts/lib/disposable-database.ts` creates **synthetic** schemas (medium and wide profiles) in a disposable local PostgreSQL (guard: localhost, port 5432, database `schoolos_test` or `core_test`), drives closed-loop school requests (control versus treatment) and aggregation clients, and cleans up (`schemasRemaining: 0` in all 15 PR #188 arms). Its limits: arms ran in parallel on shared, heterogeneous CI runners (five CPU models); school requests and aggregation share one Node process and one tenant pool manager; tables are small (statements 11 to 28 ms); percentile confidence intervals were not computed. It is a **smoke and diagnostic tool**. It is **not** a representative capacity test, and the disposable-database guard must **not** be widened to reach a target-sized or non-local environment; a representative environment needs its own reviewed harness mode or protocol (decision for the implementation plan).

### 5.2 Environment requirements (D-S6-11)

A disposable, non-production environment, **dedicated hosts or at least identical, non-shared runners**, recorded in the evidence file for every run:

- Hardware per host: CPU model and count, RAM, storage type; for virtualised hosts, whether CPU is shared.
- Runtime: operating system, Node version, PostgreSQL version and relevant settings (`max_connections`, `shared_buffers`, `work_mem`, `statement_timeout` default, autovacuum state), Prisma and driver versions.
- Pool and budget settings: `DB_PUBLIC_POOL_MAX`, `DB_TENANT_POOL_MAX_TENANTS`, `DB_TENANT_POOL_CONNECTIONS`, `DB_PROCESS_CONNECTION_BUDGET`, `DB_EXTRA_CONNECTIONS`, `DB_APPLICATION_NAME` per process, and the output of `npm run check:db-budget` for the topology.
- Topology: API process(es) and the worker as **separate processes** (the production shape), database host, Redis, the load generator host; network placement.
- Data: representative tenant-table sizes (section 5.3), generated synthetically, no personal data, no copy of any real database.
- No staging, production or live tenant database. Teardown with proof that no synthetic schema remains.

### 5.3 Target population and dataset

**Approved:** **120 synthetic schools** is the initial disposable-environment test target (the owner's approved D15/S6 measurement target, consistent with `D15_THRESHOLDS`). It is a **test target only**: the schools are generated synthetic tenants, not 120 real schools, and it is **not a production-capacity claim**. Capacity above 120 schools, or with real table sizes, is **unmeasured**.

**Still unresolved (separate outstanding inputs, owner to specify before the test can be called representative; F-11):**

1. The status mix of the 120 schools (active, suspended, unprovisioned active/suspended, and any `pending` or `deactivated` schools outside the candidate population).
2. Row counts for **each tenant table touched by T-1 to T-4** (students, staff, memberships by persona, payments).
3. The school-request mix (request classes and their weights).
4. School-request concurrency, think times and traffic profile.

The 12-minute gate (G-R12) is judged at 120 synthetic schools with data shaped by items 1 and 2; until those are specified, a result is a smoke measurement, not a representative one. The per-school timings from PR #188 (118 to 240 ms) came from small synthetic tables on heterogeneous shared CI runners and are **not used here to project capacity or headroom at any population**. For reference only, the approved 12-minute limit corresponds to 720 s for the whole run at K=1.

### 5.4 Workload

- **School traffic (control and treatment identical):** closed-loop clients issuing the representative request mix against a number of schools, at a stated concurrency, with think times; the mix, concurrency and request weights recorded and fixed for all runs of a comparison. Baseline for the whole protocol: p95 and p99 per request class, not only one small read.
- **Refresh:** the S6 refresh job in the worker process at K=1, the approved cadence trigger, the approved per-school timeout (measured, not guessed), the real read functions, writing to the real read-model table.
- **Platform read path:** concurrent platform analytics reads at a stated rate, after the refresh has populated the table.
- **Concurrent worker jobs:** the production schedule of the other 12 worker jobs running at normal load during the refresh, so contention for the 16 tenant-pool slots and for the database is part of the measurement.

### 5.5 Matched control design

1. **Matched pairs** (the "matched control run" is the owner's wording; the pairing and alternation details are a [Proposal, needs owner approval]): for each repetition, one **control** period (school traffic only; the refresh scheduler disabled) and one **treatment** period (same traffic, refresh running), run **back to back on the same hosts**, with the order **alternated** (control, treatment, treatment, control, ...) to cancel drift.
2. **Same everything else:** data, pool settings, traffic seed, durations, warm-up discarded, measurement window covering **at least one full refresh run** per treatment period.
3. **A/A calibration first [Proposal, needs owner approval]:** before any treatment run, run control against control (same procedure) for the same number of pairs to measure the noise of the p95 ratio on that environment.
4. **Repetitions [Proposal, needs owner approval]:** at least 10 matched pairs per configuration for the headline comparison (the owner may require more or fewer). The number of school requests per period must meet the minimum for the percentile (D15 floors: p95 at least 20 samples, p99 at least 100) and, for the 10% gate, enough that the A/A interval is narrow (section 5.6).
5. **Isolation:** no other load on the hosts; record any anomaly and exclude a pair only by a rule stated in advance.

### 5.6 Pass rules per gate (each reported separately; passing one does not imply another)

| Gate | Statistic | Pass rule | Source |
|---|---|---|---|
| **G-P10 School-request p95 regression** | Ratio of treatment p95 to matched-control p95, per request class and overall, over the pairs | **Approved:** treatment p95 no more than 10% above the matched control run. **Proposed, not approved:** judge it by the upper bound of a paired 95% confidence interval of the ratio being at most 1.10. Absolute control and treatment p95 are reported for every pair | Limit: owner, comment #8122349590. Statistical rule: **proposal** |
| **G-P10-valid Gate validity** | A/A ratio interval | **Proposed, not approved:** if the A/A interval half-width exceeds 10%, G-P10 cannot be judged on that environment and the result is recorded as **"inconclusive"**, a third outcome distinct from pass and fail and never counted as a pass (F-10) | **Proposal**, needs owner approval |
| **G-R12 Refresh duration** | Wall-clock time from the first school read to the last committed row (including the retry pass), per run | **Every** measured run within 12 minutes (the maximum, not the mean), under concurrent school traffic and normal worker load, at 120 synthetic schools with the data shape the owner still has to specify (5.3); the run's `partial`, retry and failure counts reported | Owner limit |
| **G-ERR Error rate** | School-request error rate, treatment minus control | At most **0.1 percentage points** increase, with the interval reported (D15 limit, unchanged) | D15 |
| **G-D15-READ Platform read path** | p95, p99, deadline, pool waiters on the table read | p95 at most 3,000 ms, p99 at most 5,000 ms, no request over its hard deadline, steady-state `capacityWaiters` zero and not growing on the **public pool**, correct coverage/stale semantics under saturation (saturation defined as bounded public-pool wait with no growing waiters, D-S6-02) | D15, unchanged |
| **G-WORKER Worker-job latency** | Latency (queue wait and run time) of the other worker jobs, control versus treatment | Reported with intervals; **no numeric limit has been approved**, so it cannot pass or fail until the owner sets one (listed as a required decision, section 8) | D-S6-02 requires measuring it |
| **G-POOL Pool pressure** | Worker `capacityWaiters`, capacity evictions, `connectionsWaiting` over the treatment period | Reported; no waiters growing at steady state is expected [Proposal]; **no approved numeric limit beyond D15's read-path rule** | D-S6-08 |

### 5.7 Statistics and reporting requirements

- Report p50, p95, p99 and maximum per period; **percentile confidence intervals** by bootstrap over requests within period and over pairs (PR #188 reported none; the protocol proposes them, subject to owner approval); the method and the random seed recorded.
- [Proposal, needs owner approval] The ratio interval for G-P10 is computed on **pairs** (paired bootstrap), with the A/A interval alongside.
- Report absolute values next to every relative figure. Latencies must be recorded at a resolution finer than 1 ms so that a baseline of a few milliseconds is not rounded (the PR #188 evidence is in whole milliseconds, where one millisecond is 10 to 20% of a 5 to 10 ms p95).
- Record cold versus warm first run separately, as in PR #188.
- Each result file carries the environment record of 5.2, the commit SHA, configuration, and the verdict per gate as `pass`, `fail` or `inconclusive`, never a bare number.

### 5.8 Why the 10% gate needs the validity rule (F-10) [Fact + Derived]

In the PR #188 evidence (`docs/backend/evidence/d15-experiment/summary.json`, 13 arms at 120 schools) the **control** school-request p95 was between **5 and 12 ms**, and between repetitions of the *same arm* its spread reached **43% of the median** (for example T2-c1 `[8, 7, 5]`, T3a-c4 `[7, 8, 5]`); recorded in whole milliseconds. A 10% regression on a 8 ms p95 is 0.8 ms, below both the whole-millisecond resolution and the run-to-run spread on those shared runners. With a heavier, representative request mix the baseline may be larger and steadier **[Unmeasured]**, which is why the protocol **proposes** A/A calibration runs and an "inconclusive" outcome for a gate that cannot be resolved. Whether to adopt that rule, and whether to add an absolute tolerance for low baselines, are **owner decisions not made here**. Until then the 10% limit is approved but not judgeable.

### 5.9 Correctness and safety checks to run in the same environment

Aggregate reconciliation, tenant isolation, replayed and concurrent refreshes, partial coverage, stale data, worker interruption and recovery, privacy suppression (design section 11.3), plus: a **log and error-tracking capture** of a failing refresh (no ids, schema names, values or raw DB errors), a small-population response test (section 3.3), and cleanup after a school release (section 3.2).

### 5.10 Evidence output

One committed, machine-readable summary per run set and a short report, following the PR #188 pattern (`docs/backend/evidence/d15-experiment/`), stating plainly which gates passed, failed or were inconclusive and that the environment is non-production. No production capacity claim.

---

## 6. Findings not previously stated

| Id | Finding | Evidence | Needed |
|---|---|---|---|
| F-1 | The database gives no privilege separation for the new table: one role serves API, worker and scripts, and isolation is by routing | `DATABASE_CONNECTIONS.md` ("Isolation is by routing, not by privilege"); `env.ts` line 37; no `GRANT`/`ROLE` in the repository | Application-level import boundary plus a test (modelled on `platform-metrics` no-tenant-import test); operator role review |
| F-2 | Backups are whole-database `pg_dump` runs; per-school aggregates add no new exposure class but are retained in dumps after deletion | `scripts/backup-database.ts`, `restore-database.ts` | Production backup mechanism and retention **[Needs confirmation]** |
| F-3 | D11 does not govern totals or `observed`; with fewer than five contributing schools a total is one school's value, and `observed` can be differenced across reads | `cohort-privacy.ts` header comment; design 7.2 and 9.2 | Owner/privacy decision (section 8, item 3) |
| F-4 | Existing worker error handling sends error objects and ids to Sentry and keeps failed-job reasons in Redis (`removeOnFail: 50`); the classifier comment says the raw error is "kept by the caller for the server log only" | `sentry.ts`; `notification.worker.ts` line 41; `ledger-integrity.worker.ts` line 27; `classify-tenant-error.ts` header | S6 job must classify to the closed vocabulary before throwing, logging or reporting, and carry no ids in job data; a log-capture test |
| F-5 | With the 12-minute refresh limit fully used, a healthy value can be 15 + 12 = 27 minutes old, leaving 3 minutes before the 30-minute stale age; one failed per-school attempt followed by success on the next pass makes that school stale, and because `total` is `null` unless every school is fresh, **one school's single transient failure nulls the platform total** | Derived from D-S6-01, the 12-minute limit and design 7.2.2 | Owner to confirm that outcome is intended, or accept a mitigation (retry within the run, a longer stale age, or a tolerance rule). Approved values are **not** changed here |
| F-6 | School release is a soft delete, so no cascade removes aggregate rows; cleanup is undefined | `run-school-lifecycle.usecase.ts` lines 55 to 77; no `school.delete` in `src` | Cleanup mechanism in the implementation plan |
| F-7 | `DATABASE_CONNECTIONS.md` says 10 workers and concurrency 15; the code registers 13 workers with combined concurrency 18; Bull Board shows 8 of 13 queues | `jobs/index.ts`, worker files, `bull-board.ts` | A separate documentation fix (not made here); a new S6 queue would need adding to Bull Board if visibility is wanted |
| F-8 | D-S6-13 and D-S6-07 require operator-triggered recovery through an audited internal runbook, but no mechanism is defined (a maintenance script uses the `maintenance-script` budget group of 28 connections; an enqueue from outside the worker needs Redis access) | `db-connection-budget.json`; design 6.4 | Mechanism decision in the implementation plan |
| F-9 | "Pressure-aware pause/degrade" is not existing behaviour; at K=1 the current gate rule has no effect | `tenant-aggregator.ts` lines 46, 180 | New slice behaviour with its own tests |
| F-10 | The 10% p95 gate sits below the measured baseline noise and the whole-millisecond resolution of the PR #188 data | `summary.json` control p95 5 to 12 ms, spread up to 43% | A/A calibration and the "inconclusive" rule (5.6); owner may add an absolute tolerance |
| F-11 | The 120-synthetic-school target is approved, but these inputs are undefined: status mix, row counts per tenant table touched by T-1 to T-4, request mix, concurrency and traffic profile, and numeric limits for worker-job latency and pool pressure. Separately, the known pre-existing flake in `tests/analytics/platform-metrics.http.test.ts` ("exactly ONE audit event per served request", the pattern `\b12\b` matches the date `2026-12-01`) failed one CI api job on the PR #194 head `f565e58` and passed on re-run; it is out of scope here | Sections 5.3 and 5.6; CI history | Owner decisions (section 8); the flake is a candidate for a separate small fix |

---

## 7. Readiness decision matrix

| # | Gate | State | Evidence | Owner | Exact action needed |
|---|---|---|---|---|---|
| R1 | Owner decisions D-S6-01 to D-S6-13 | **PASS** | Comments #8121945831 and #8122349590; design section 12 | Owner | None |
| R2 | Design document synchronized | **PASS in this PR, effective on merge** | The diff to `analytics-s6-materialized-read-model-design.md` (section 2) | Owner | Review and merge this PR |
| R3a | DB role and read/write path for per-school rows | **BLOCKED** | Source: single shared role, no grants (3.1) | Operator + owner | Provide the real role/grant inventory; decide whether an application-level boundary (F-1) is sufficient |
| R3b | Backup, export, BI, retention and deletion | **BLOCKED** | Backup scripts verified; soft delete verified; production facts absent (3.1, 3.2) | Operator + owner | Confirm production backup/retention and any BI/replica access; approve a cleanup design in the plan; confirm legal/audit retention |
| R3c | Cohort suppression and differencing for small populations | **BLOCKED** | `cohort-privacy.ts`; design 9.2 (3.3) | Owner / privacy reviewer | Decide the minimum contributing schools for `total` and `observed`, T-3 cell rule, and the accepted differencing residual |
| R3d | No ids, names, values or raw errors in logs/responses | **BLOCKED (not yet built)** | Existing worker pattern fails it (F-4) | Owner | Accept the requirement into the plan; verify later with the log-capture test |
| R4a | Worker topology, workloads, budget | **PASS as review** (documented) | Section 4.1, 4.2 | n/a | None |
| R4b | Alert ownership, routing, worker capacity, connection headroom | **BLOCKED** | Not in repository (4.4, 4.5) | Operator | Answer the seven confirmations in 4.5 |
| R4c | Pause/degrade, disable, recovery | **BLOCKED (not built)** | F-9, 4.4 | Owner | Include as acceptance criteria in the plan; decide the disable mechanism |
| R4d | Can the existing worker host K=1 | **BLOCKED** | Budget arithmetic permits it; safety unmeasured | Operator | Measure in the representative environment; decide dedicated worker if needed |
| R5a | Numeric limits (10% p95, 12 minutes) | **PASS (limits approved)** | Comment #8122349590 | Owner | None |
| R5b | Test target and dataset | **PARTIAL**: target approved, representativeness inputs unresolved | 120 synthetic schools approved as the initial test target (test target only, not 120 real schools, no capacity claim); status mix, row counts per table touched by T-1 to T-4, request mix, concurrency and traffic profile not specified (5.3) | Owner | Specify the four outstanding inputs |
| R5c | Statistical rule for the 10% gate | **NOT APPROVED (proposal only); the 10% gate is not currently judgeable** | The 10% limit is approved; the paired 95% CI rule, A/A validity threshold, number of pairs and any absolute tolerance are proposals (5.5 to 5.8, F-10). *Inconclusive* is kept distinct from pass and fail | Owner | Approve, change or reject each proposed element explicitly |
| R5d | Worker-job latency and pool-pressure limits | **BLOCKED** | No approved numbers (5.6) | Owner | Set limits or confirm "report only" |
| R6a | Representative environment | **BLOCKED** | Not agreed or provisioned | Owner + operator | Name and provision the disposable environment to the 5.2 record |
| R6b | Test protocol | **PASS as a definition** (not executed) | Section 5 | n/a | Owner review of section 5 |
| R7 | D3 first-deployment permission gate | **BLOCKED for rollout** | Prep doc 11.3; role inventory needs the target environment | Owner | Inventory roles, `grantsAll` and members in the target environment; separate owner approval; not required for isolated development or test |
| R8 | Bounded implementation plan | **NOT STARTED** | By the owner's sequence | Owner | Authorize after review of this package |
| R9 | D15 / S5 | **D15 NOT PASSED; S5 BLOCKED** | PRs #181, #183, #188, #191 | Owner | None; S6 measurement does not unblock S5 |

No gate above is marked passed without evidence; "PASS" appears only where the evidence is a recorded owner decision, a diff in this PR, or a completed documentation review.

---

## 8. Unresolved owner and operator confirmations

**Owner decisions needed**

1. For the approved 120-synthetic-school target: the status mix, row counts for each tenant table touched by T-1 to T-4, request mix, concurrency and traffic profile (5.3). These are four separate outstanding inputs.
2. Approve, change or reject each **proposed** element of the 10% gate's statistical rule: the paired 95% confidence-interval upper bound, the A/A validity threshold, the number of pairs, the "inconclusive" outcome and any absolute tolerance (5.5 to 5.8). None is approved today.
3. Disclosure rule for small populations: minimum contributing schools for `total` and `observed`, the rule for T-3 persona cells, and whether differencing across reads remains an accepted residual (3.3).
4. Whether the F-5 outcome (one school's transient failure makes the platform total `null`) is intended, or which mitigation to adopt. Approved values stay as they are until the owner says otherwise.
5. Numeric limits, or "report only", for worker-job latency and worker pool pressure (5.6).
6. Cleanup mechanism for deactivated and released schools and for the 30-day run-summary purge (3.2); the operator-trigger mechanism (F-8); the disable mechanism and who may use it.
7. Legal or audit retention requirements for per-school aggregates (D-S6-05's own caveat).
8. Authorization to prepare a bounded S6.1 to S6.6 plan after reviewing this package.

**Operator confirmations needed** (section 4.5): alert owner and routing; deployed replica and `max_connections` facts; current pool-pressure observation; worker capacity and K=1 safety; emergency-disable procedure; Redis persistence and access; production backup mechanism and retention; actual database roles and grants; database console, replica and BI access.

**Product confirmation needed:** that 15-minute refresh, 30-minute stale and 2-hour hard-stale are acceptable (a gate in comment #8121926237).

---

## 9. Validation performed

- **Source reading only**, at base `2130cabb3751275b03bc6b831e26ea3b2e603dcf`; no code was executed, no database was opened, no environment was contacted.
- Source paths consulted: `apps/api/src/config/env.ts`; `apps/api/src/worker.ts`; `apps/api/src/app.ts`; `apps/api/src/infrastructure/jobs/` (`index.ts`, `bull-board.ts`, `queues/*`, `workers/*`, `schedulers/*`); `apps/api/src/infrastructure/monitoring/sentry.ts`; `apps/api/src/infrastructure/database/prisma/pool/unmanaged-pool.ts`; `apps/api/src/modules/analytics/` (routes, tenant-aggregation, domain `cohort-privacy.ts`, `usecases/analytics-export.usecase.ts`); `apps/api/src/modules/school/usecases/platform/run-school-lifecycle.usecase.ts`; `apps/api/src/modules/audit/services/audit-redaction.ts`; `apps/api/scripts/backup-database.ts`, `restore-database.ts`; `apps/api/config/db-connection-budget.json`; `docs/backend/DATABASE_CONNECTIONS.md`; `docs/audit/analytics-r5.2-platform-preparation.md` (D3, section 11.3); `docs/backend/evidence/d15-experiment/summary.json` (control p95 figures in 5.8 were computed from it).
- Figures marked [Derived] are arithmetic on cited values: 18 = 5 + 2 + 11; 27 = 15 + 12; 14.2 to 28.8 s = 120 schools x 118 to 240 ms (restart-cost reference in 4.4 only). No population or headroom projection is made from these timings (5.3).
- Not verified because they are not in the repository: everything marked **[Needs confirmation]**.
- **CI evidence:** CI results are recorded in the PR description against the exact head SHA, with links to the individual check runs for that SHA. Nothing is inferred from an earlier commit or a different head. This document cannot contain the CI result of the commit that contains it.
- Documentation-only diff: two files (this document and the design document). No code, schema, migration, index, generated client, worker, queue, endpoint, UI, permission, registry or configuration file is changed.

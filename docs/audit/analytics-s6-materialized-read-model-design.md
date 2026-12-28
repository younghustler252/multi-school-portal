# R5.2 S6 design review: materialized read model compared with the bounded reader (A3)

> **Status:** design merged in PR #194 (merge commit `2130cabb3751275b03bc6b831e26ea3b2e603dcf`). **S6.0 owner decisions D-S6-01 to D-S6-13 are approved and recorded** (section 12). **Documentation only.** Nothing in this document is implemented or scheduled, and approval of the decisions is **not** implementation authorization: no S6 code, schema, migration, worker, API or deployment is authorized (readiness gates: `docs/audit/analytics-s6-readiness-package.md`).
> **Decision records:** approval comment [#8121945831](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121945831) (proposal: [#8121926237](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121926237)); performance limits comment [#8122349590](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8122349590); readiness review [#8121988302](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121988302).
> **Revision note (readiness sync, 2026-12-27):** sections 6.2, 6.3, 6.4, 10.3, 11.4, 12, 13 and 14 were updated to record the approved decisions and limits. Sections that describe analysis (3, 4, 5, 7, 8, 9) are unchanged. Approved values are **objectives to validate, not measured results**; nothing here was measured. Items still labelled **[Proposal]** that no D-S6 decision covers (for example observability, alerts, the lease design and the read-path field names) remain proposals for the implementation plan.
> **Issue:** #182, S6 design-only assignment (comment 8086342362).
> **Inspected branch / base:** `analytics-module` at `7b9d9f197c9c5d0d2ff6ba2bda600eecdcf7e8dd` (re-fetched immediately before work started).
> **D15 status:** **NOT PASSED** (unchanged). **S5 remains blocked.** D15 thresholds are unchanged (`D15_THRESHOLDS` in `apps/api/scripts/lib/harness-stats.ts`).
> **Data caveat:** all load evidence cited here comes from 120 *synthetic* schools on shared, heterogeneous CI runners. It supports no production capacity claim.

Labels used throughout: **[Fact]** verified in code, docs or committed evidence at the SHA above; **[Derived]** arithmetic on facts; **[Hypothesis]** reasoned but unmeasured; **[Proposal]** a design suggestion, not a decision; **[Unmeasured]** nothing in the repository measures it.

---

## 1. Executive recommendation

1. **Recommended direction [Proposal, conditional]:** take the S6 materialized read model forward to an *owner-approved, measured prototype gate*, refreshed by a **bounded scheduled sweep that runs in the worker process**, with a per-school retry pass (a hybrid; section 6). Keep **A3** (a bounded reader path that avoids a new pool and connection per school) as the *named alternative and fallback*, not as a rejected idea.
2. **Why S6 is the better next step on current evidence [Fact + Derived]:** no synchronous arm passed D15 in PR #188 (13 arms at 120 schools; gate G2 "no-go for synchronous" triggered, remediation report section 11.6). The best arms (T2 and T3b at one client) missed p95 by up to 7% in 5 of 6 repetitions and failed the saturation semantics, and they only get there by allowing one aggregation at a time. A materialized read moves the per-school cost (118 to 240 ms per school, so 14 to 29 s of single-slot time for a 120-school pass **[Derived]**) off the request path.
3. **Why this is not a claim that S6 passes D15 [Unmeasured]:** no S6 component exists. The read path, the refresh job and the effect of a background sweep on school traffic have never been measured. D15's thresholds were written for synchronous fan-out; the owner decided (D-S6-02, section 12) that they stay unchanged for the applicable read-path checks, with separate refresh-impact limits. Until that read path is measured against the unchanged numbers, S6 must not be described as meeting D15.
4. **Why A3 is not chosen now:** A3 is the only synchronous lever aimed at the measured bottleneck (pool and connection start is 61 to 93% of per-school time in the medium arms), but it changes the pool manager's invariants (bounded pools, per-connection `search_path` isolation), has no measurement of what it would deliver, and even in the best case keeps every request exposed to school-count-dependent latency and to school-traffic interference. It is cheaper to *test* than to *adopt*; section 8 proposes a bounded A3 prototype as a comparison measurement, only if the owner wants one.
5. **Owner decisions (approved 2026-12-27):** the 13 S6.0 decisions are recorded in section 12 (15-minute cadence, 30-minute stale, 2-hour hard-stale, M1 rows, metrics T-1 to T-4, K=1 in the existing worker, no manual refresh in v1, A3 excluded from v1). They are targets and design constraints to validate. The remaining pre-implementation gates (privacy/access review, operations and connection budget, representative test environment, implementation plan) are tracked in `docs/audit/analytics-s6-readiness-package.md`.

### 1.1 Architecture and data flow (proposed, not built)

```mermaid
flowchart LR
  subgraph Worker["worker process (BullMQ, existing)"]
    SCH["Scheduler (upsertJobScheduler)"] --> RUN["S6 refresh run job"]
    RUN -->|"population read (public DB)"| POP["candidate schools"]
    RUN -->|"bounded K, per-school timeout"| AGG["tenant reader (TenantContext.run, read-only tx)"]
    AGG -->|"numbers only"| W["upsert per-school aggregate rows"]
  end
  subgraph Tenants["tenant schemas (read only)"]
    T1["school A"]
    T2["school B"]
    T3["... N schools"]
  end
  AGG --> T1
  AGG --> T2
  AGG --> T3
  subgraph PublicDB["public database"]
    ST["platform-owned read-model table(s)"]
    SC["School (status, schemaName, schemaProvisionedAt)"]
  end
  W --> ST
  POP --> SC
  subgraph API["API process"]
    EP["GET /platform/analytics/... (platform.analytics.view)"] --> RD["read-model reader (public DB only)"]
    RD --> ST
    RD --> SC
    EP --> AUD["one platform.analytics.read audit event"]
  end
```

The API read path touches only the public database. Only the worker's refresh run touches tenant schemas, and it does so through the existing tenant read mechanism. Nothing in the diagram exists yet.

---

## 2. Inspected sources and evidence SHAs

| Item | Value |
|---|---|
| Branch inspected | `analytics-module` |
| Base / HEAD at start of this work | `7b9d9f197c9c5d0d2ff6ba2bda600eecdcf7e8dd` |
| Merge of the remediation report v2 (PR #191) | `7b9d9f197c9c5d0d2ff6ba2bda600eecdcf7e8dd` (head `59b6b96e9f55306d772208d9568476a5c68c456c`) |
| Merge of the D15 diagnostic experiment (PR #188) | `c818cdc3ac008fe41344d1e678bc8a2969e24b09` (head `4ac7cc3ee23a9c6a945bd1c1f347ec9964d7c23b`) |
| Experiment CI runs (evidence provenance) | R1 `51817924227`, R2 `51859692375`, R3 `51865288653` |
| Committed machine-readable evidence | `docs/backend/evidence/d15-experiment/` (15 arm files, `summary.json`, `build-summary.mjs`) |

Documents read in full or in the relevant sections: `docs/audit/analytics-d15-performance-remediation.md` (v2, sections 1 to 11), `docs/audit/analytics-d15-diagnostic-experiment.md` (hardware statement as corrected by the owner), `docs/audit/analytics-r5.2-platform-preparation.md` (sections 4, 6.2, 6.3, 7.3, 7.3.1, 8, 9), `docs/backend/DATABASE_CONNECTIONS.md`, `docs/backend/analytics-api-contract.md`, `apps/api/config/db-connection-budget.json`.

**Documentation inconsistency found [Fact].** The preparation document (risk RK-12, decision D9, slice S6) says the job/sweep infrastructure exists only on `refactor/modules`. At this base that is only half true: `apps/api/src/infrastructure/jobs/` **does** contain BullMQ `queues/`, `workers/`, `schedulers/`, `connection.ts` and `bull-board.ts`, and `apps/api/src/worker.ts` starts them, but there is **no** `jobs/sweep` directory (checked: the path does not exist). So a scheduler and worker pattern is available, while the checkpointed sweep framework the preparation document refers to is not. This design therefore assumes BullMQ plus the existing tenant reader, not the `refactor/modules` sweep framework (see D-S6-09).

---

## 3. Current state

### 3.1 Tenant aggregation [Fact]

All paths under `apps/api/src/modules/analytics/tenant-aggregation/`.

| Piece | File and symbol | What it does |
|---|---|---|
| Fan-out | `tenant-aggregator.ts`, `TenantAggregator`; gate `resolveConcurrencyLimit` (line 46) | K = min(requested, floor(`maxTenantPools` / 2)), **per request**; nothing counts aggregations already running in the process. Under pressure (`capacityWaiters > 0 \|\| connectionsWaiting > 0`, line 180) the gate drops to 1. The deadline stops *starting* schools; it does not cancel a running one. |
| Per-school read | `prisma-tenant-read.runner.ts` | One read-only transaction per school; `set_config('statement_timeout', ms, true)` so PostgreSQL cancels the statement; no `Promise.race`. |
| Population | `prisma-tenant-population.source.ts` | Selects `id, schemaName, schemaProvisionedAt` from public `School`; *provisioned* means both fields set. |
| Coverage | `tenant-aggregation.types.ts`, `TenantAggregationCoverage` | `candidateSchools, readSchools, unreadableSchools, notProvisionedSchools, complete, unreadableByReason`; closed `UNREADABLE_REASONS`. |
| Privacy by type | `RESULT_HOLDS_ONLY_NUMBERS_AND_BOOLEANS` | Compile-time guard that the result holds only numbers, booleans or null (no ids, names or schema names). |
| Platform read with DB-side budget | `platform-bounded-read.ts`, `runBoundedPlatformRead` | Same statement-timeout mechanism against the public DB. Reusable for the read-model read path. |
| Defaults | `DEFAULT_AGGREGATION_CONFIG` | K = 2, per-school 2,000 ms, request deadline 5,000 ms (documented as conservative starting values, not optima). |

**`TenantAggregator` is not wired to any endpoint.** The only consumer is `apps/api/scripts/tenant-aggregation-harness.ts` (checked by search). `platform-metrics.usecases.ts` and `platform-metrics.repository.ts` have no tenant dependency, and a test asserts their imports. No platform route serves a tenant-derived metric today.

### 3.2 Platform analytics endpoints, authorization and audit [Fact]

`routes/analytics.platform.routes.ts`, mounted at `/platform/analytics`: `GET /capabilities`, `/overview`, `/schools`, `/users` require `platform.analytics.view`; `GET /subscriptions` additionally requires `platform.subscriptions.view`. The key is PLATFORM realm, scope ALL, STAFF only, sensitive (`analytics.permissions.ts`). Each served request writes one `platform.analytics.read` audit event after the read, carrying route, period and outcome only. Responses use `Cache-Control: no-store` and the `X-Analytics-Generated-At` header (`platform-analytics.controller.ts`). The capabilities use case lists a `tenant` section; `not_requested` is reserved for a later `include=tenant` (`docs/backend/analytics-api-contract.md`, section on capabilities).

### 3.3 Tenant context, pool manager and connection budget [Fact]

- Tenant access is only through `TenantContext.run({ tenantSchema, schoolId }, ...)` (`infrastructure/database/prisma/tenant.context`), which selects a per-schema pool by `search_path`.
- Per-process worst case is `publicPoolMax + maxTenantPools x tenantPoolMax` (`docs/backend/DATABASE_CONNECTIONS.md`; default 20 + 10 x 5 = 70).
- `apps/api/config/db-connection-budget.json`: `postgresMaxConnections` 500; `api` 2 replicas +1 surge, `maxTenantPools` 10, `processBudget` 70; **`worker` 1 replica +1 surge, `publicPoolMax` 20, `maxTenantPools` 16, `tenantPoolMax` 5, `extraConnections` 4, `processBudget` 104**. `npm run check:db-budget` runs in CI.
- **Current source-code count:** the worker registers 13 BullMQ workers with combined configured concurrency 18 (`apps/api/src/infrastructure/jobs/index.ts` and the registered worker modules under `apps/api/src/infrastructure/jobs/workers/`). **Stale documentation:** `docs/backend/DATABASE_CONNECTIONS.md` still says 10 workers / concurrency 15 and asks for `DB_TENANT_POOL_MAX_TENANTS >= 15`; that documentation figure is not the current code count (readiness package finding F-7). Configured concurrency is not proof that 18 jobs simultaneously hold tenant pools: actual concurrent tenant-pool use remains **[Unmeasured]**. A refresh job in the existing worker may compete for tenant pools with billing, ledger, provisioning and other jobs; this remains an operational constraint.
- Precedent for an all-school job: `ledger-integrity.queue.ts` registers a nightly scheduler (`upsertJobScheduler`, `30 2 * * *`, `Africa/Lagos`, `attempts: 2`); `ledger-integrity.worker.ts` (concurrency 1) calls `RunLedgerIntegrityForAllSchoolsUseCase`, which visits schools **sequentially** with `TenantContext.run`.

### 3.4 School lifecycle states [Fact]

`prisma/public.prisma`: `School.status` is `pending | active | suspended | deactivated`; `deletedAt`; `schemaName String? @unique`; `schemaProvisionedAt`. The preparation document defines the population (D6): `candidateSchools` = non-deleted schools with status in (`active`, `suspended`) (so `pending` and `deactivated` schools are not candidates); `eligibleSchools` = candidates with schema provisioned; `complete` true only when `read = candidate`. The preparation document's synchronous invariant is `candidate = read + unreadable + notProvisioned`; S6 adds a `missingSchools` bucket (a provisioned candidate with no stored value yet, which a request-time read never has), so the S6 partition is `candidate = read + missing + unreadable + notProvisioned` (section 7.2.1).

### 3.5 D15 evidence summary (PR #188 and PR #181) [Fact unless marked]

- 13 arms at 120 schools plus two 30-school arms, 3 repetitions, 100 to 103 treatment requests each. **No arm passes D15**: p95 fails in every arm; the saturation semantics fail in every arm.
- Closest: T2-c1 and T3b-c1 (one client): p99 3.0 to 3.3 s, no deadline violations, zero waiters, p95 above 3,000 ms in 5 of 6 repetitions by up to 7%, 15 to 18 saturation deadline violations. Two clients: p95 about 4.5 to 5.4 s. T2 at four clients: 14 to 16 steady-state waiters.
- Per-school time is dominated by pool/connection start (61 to 93% in the medium arms, 45 to 58% in the wide arms); statements take 11 to 28 ms (50 to 54 ms wide). T0 opened about 14,000 pools per repetition window (13,974 to 14,295), about 140 per aggregation request.
- Aggregation raises school-request p95 from 5 to 12 ms to 82 to 277 ms (about 8 to 43 times in the 120-school arms) with no measured error-rate increase (0.00 pp, 95% upper bound 0.0018 to 0.0033 pp). In the harness the school requests and the aggregation share **one Node process and one tenant pool manager** (`tenant-aggregation-harness.ts`, `schoolRequest` near lines 373 to 425), so the effect combines in-process pool and event-loop contention with database load. How much of it survives moving the work to another process is **[Unmeasured]**.
- Hardware: five CPU models across arms (EPYC 9V74 x8, 7763 x2, 9V45 x2, Xeon 6975P-C x2, Xeon 6973P-C x1); only same-CPU pairs are fair comparisons; no latency confidence intervals.
- Cleanup: all 15 arms ended with zero synthetic schemas remaining.

### 3.6 What the evidence supports for S6, and what it does not

| Question | Status |
|---|---|
| Cost of reading one school through the current path | **Measured**: 118 to 240 ms per school, statements 11 to 28 ms |
| A background pass over 120 schools at K=1 is feasible | **Derived**: 14 to 29 s of slot time; a sweep cadence of minutes is far above that |
| Coverage and timeout semantics are reusable | **Measured**: honest-coverage semantics held in every arm (the failures were deadline-related, not coverage-related) |
| Read latency of a platform-table read at 120 schools | **[Unmeasured]** (the existing platform-metrics endpoints have not been load-tested at 120 schools either) |
| Effect of a worker-side sweep on school-request latency | **[Unmeasured]**; PR #188 measured an in-process effect only |
| Worker-side pool competition with other jobs | **[Unmeasured]** |
| Behaviour above 120 schools | **[Unmeasured]** (the per-school cost grows linearly in the pass length only if per-school cost holds, which is untested) |

---

## 4. Read-model boundary

### 4.1 Candidate metric inventory

Definitions are the preparation document's (section 6.2); this review does not change them.

| Id | Metric | Source | Materialize? | Notes |
|---|---|---|---|---|
| T-1 | Active students (`isActive = true AND graduatedAt IS NULL`, `ACTIVE_STUDENT_WHERE`) | tenant | **Yes, candidate** | Snapshot, not flow |
| T-2 | Active staff (`isActive = true AND deletedAt IS NULL`) | tenant | **Yes, candidate** | Snapshot |
| T-3 | Memberships by persona (`status = active`; memberships, not people) | tenant | **Yes, candidate** | Fixed small persona set; counts of memberships, not people |
| T-4 | Schools holding data (`hasData`: students > 0 OR staff > 1 OR payments > 0) | tenant, derived per school | **Yes, candidate**, as a per-school boolean plus the three inputs it needs | Shared only when coverage is complete (prep doc rule) |
| T-5 | Engagement | tenant | **No (deferred)** | Not defined enough to size |
| T-6 | Distinct people across schools | tenant | **No (deferred)** | Needs identity resolution across schools; privacy risk |
| P-1..P-11 | Platform-owned metrics (schools, users, subscriptions, revenue) | public DB | **No, stay on the public DB** | Already served from the public DB by S3/S4; they have no tenant dependency |

[Proposal] **Boundary rule:** materialize only metrics that (a) need a tenant read, (b) are a count or boolean, and (c) can be computed from a tenant schema in one read-only transaction. Everything derivable from the public database stays where it is, so S6 never becomes a second path for P-metrics. Adding a metric later is a new metric-definition version (section 6.6), not a schema change per metric, *if* the long-form model is chosen (section 5).

### 4.2 Privacy boundary [Proposal]

- The reader returns numbers and booleans only (the existing type guard). No student, guardian or staff identifiers, names, schema names or row-level values ever leave the tenant transaction.
- The stored row carries a `schoolId` (a public-DB key that already exists in `School`) because per-school freshness and partial failure need per-school state. **A platform table holding per-school derived counts is new**: it makes a table where a `schoolId` sits next to a student count. The public API must still return **cohort aggregates only** (prep doc D11: suppress cells under 5 schools, no per-school rows). The privacy review item is therefore *storage*, not *API*: who may query that table directly (database roles, BI tools, backups, exports) (D-S6-06).
- Failure detail stays internal. `unreadableByReason` stays a closed vocabulary of counts. No failed school id appears in any response (prep doc D10). Per-school failure state, if stored, stays in the platform database and in logs, not in API bodies.
- Free-text columns are excluded by design: error text from PostgreSQL can contain identifiers, so only the closed reason code is stored.

---

## 5. Read-model alternatives and the proposed logical model

This is **not** a schema decision. It presents alternatives so the owner can choose.

| Option | Shape | For | Against |
|---|---|---|---|
| **M1. Per-school, per-metric rows** (long form) | One row per (school, metric key, definition version) with value, `asOf`, status | New metric = new definition version, no migration; per-school staleness and retries are natural; reconciliation is a plain `GROUP BY` | More rows (about schools x metrics, tens of rows per school); read does a join and aggregate over them |
| **M2. Per-school wide row** | One row per school, one column per metric | Simple read; one row per school | A new or changed metric is a schema migration; definition versioning is awkward |
| **M3. Run-level snapshot only** | One row per refresh run with totals and coverage | Smallest read; atomic consistency per run | Cannot retry one school, cannot show per-school staleness, a partial run overwrites nothing, so a failed school silently drops from the total or the whole run is discarded |
| **M4. M1 plus a published run pointer** | M1 for state, plus a small row that names the last completed run | Reader can serve a consistent *generation* (all rows from one run) instead of mixed ages; supports atomic publish | One more moving part; needs a rule when the newest run is incomplete |

[Approved, D-S6-03a] **M1 mixed-age per-school rows with explicit oldest/newest `asOf`.** M4 generation publishing is deferred; revisit only if consumers require cross-school generation consistency. Reason: the assignment requires partial totals not to be mistaken for complete ones and per-school failure to be retryable; M3 cannot do the second and M2 makes metric growth a migration.

**Logical entities [Proposal]** (names are placeholders):

- *School aggregate state*: `schoolId` (public FK), `metricKey`, `definitionVersion`, `value` (non-negative integer or boolean as 0/1), `asOf` (time the tenant read committed), `refreshRunId`, `status` (`ok` or `last_attempt_failed`), `lastFailureReason` (closed vocabulary only), `lastAttemptAt`. Tenant keying is by `schoolId`, never by schema name; the schema name is read from `School` at refresh time and is never copied.
- *Refresh run*: `runId`, `definitionVersion`, `trigger` (`schedule` or `operator`), `startedAt`, `finishedAt`, population counts (candidate, read, unreadable by reason, not provisioned), `outcome` (`complete`, `partial`, `aborted`), lease owner and expiry (overlap protection).
- *Metric definition registry* is **code**, not a table: key, version, tenant read function, unit. A version bump is a code change reviewed like any metric definition.

**Ownership:** the tables are platform-owned (public database), written only by the refresh job and read only by the analytics read path. No tenant schema is altered (a requirement of the design: no triggers, no write-time counters; the remediation report already rejects those as touching every write path).

**Aggregation grain:** school x metric, **snapshot** ("as of `asOf`"). No history is proposed (no time series); trend data would be a separate decision with retention consequences (D-S6-05). The platform-level cohort grain (counts by cohort of schools) is computed at read time from school rows, never stored per cohort.

**Dimensions:** persona for T-3; none otherwise. Any additional dimension (term, branch, plan tier) multiplies rows and must be a deliberate decision.

---

## 6. Refresh lifecycle, consistency and failure handling

### 6.1 Refresh strategies compared

| Aspect | R1 Scheduled bounded sweep | R2 Queue-driven per-school refresh | R3 Hybrid (recommended to prototype) |
|---|---|---|---|
| Mechanism | Scheduler enqueues one run job; the job walks all candidates with bounded K | A job per school, enqueued by schedule or by events | Scheduler enqueues a run job; failed or stale schools are re-enqueued as individual retry jobs after the main pass |
| Freshness | Same age for all schools within a run | Per school, can be event-driven | Scheduled baseline plus targeted catch-up |
| Concurrency control | In the run job (existing aggregator gate) | BullMQ worker concurrency and a limiter | Run job gate for the pass; retry jobs at concurrency 1 |
| Partial failure | Needs in-job tracking | Native (each job retries alone) | Native for retries, simple for the main pass |
| Recovery after worker restart | Needs a checkpoint, or restart from the start (a pass is 14 to 29 s at K=1 for 120 schools **[Derived]**, so a restart-from-start is cheap *at this size*) | Native (jobs are persisted) | Main pass restarts from the start; retries persisted |
| Operational burden | Lowest | Highest (many jobs, queue depth, per-school metrics) | Medium |
| Event-driven freshness | None | Possible, but requires a trigger per tenant write path, which the remediation report rejected | None (cadence only) |

[Proposal] **R3**: at the measured size, a full pass is short enough that a *checkpoint* is optional; persist the run record and per-school rows as they commit, and make the pass idempotent so a restart simply redoes unfinished schools. Revisit with R2 only if the population grows enough that a pass no longer fits a cadence comfortably (**[Unmeasured]** above 120 schools). Event-driven freshness is **not** proposed.

### 6.2 Freshness and staleness (approved objectives, D-S6-01)

The owner approved (comment #8121945831) a scheduled full sweep every **15 minutes**, stale after **30 minutes**, hard-stale after **2 hours**. These are **target objectives to validate, not demonstrated guarantees**; none has been measured. The three quantities are:

- **Target cadence** (how often a full pass starts): 15 minutes.
- **Stale age** (30 minutes): a stored value older than this is *stale* (still usable for coverage, but it blocks a numeric total; section 7.2).
- **Hard-stale age** (2 hours): a stored value older than this is *not usable*; the school then falls out of `readSchools` into `unreadableSchools` or `missingSchools` (precise rule in section 7.2.1).

The relationship `stale age < hard-stale age` and `hard-stale age >= 2 x cadence` holds for the approved values (120 minutes is 8 cadences). One operational consequence is analysed in the readiness package (finding F-5): a healthy value can be up to 15 + 12 = 27 minutes old when the 12-minute refresh limit is fully used **[Derived]**, which leaves 3 minutes before the 30-minute stale age.

### 6.3 Bounded execution [Proposal unless noted]

| Concern | Design |
|---|---|
| Concurrency | Reuse the aggregator gate semantic (K capped at floor(`maxTenantPools` / 2) [Fact]); **approved start: K = 1** (D-S6-08), treated as a value to validate. At K = 1 the existing gate's drop-to-1-under-pressure rule changes nothing, so the approved *pressure-aware pause/degrade* behaviour (pause new school reads while worker pool pressure persists, degrade by skipping rather than failing other jobs) is **new behaviour, not present in `tenant-aggregator.ts`** [Fact]; it belongs to a future slice. |
| Per-school timeout | Database-side `statement_timeout` through the existing runner [Fact]; the per-school budget is a refresh-specific config (a sweep can allow more than a request's 2,000 ms), set after measurement. |
| Run deadline | A run has a maximum duration; on expiry no new school starts and the run finishes as `partial`. Unread schools keep their previous values (see 6.4). |
| Retry and backoff | Per-school retry with exponential backoff and jitter, a small attempt cap, and a closed failure vocabulary (the existing `UNREADABLE_REASONS` [Fact]). `changed_during_request` is not applicable to a background read and should be dropped from the stored vocabulary. |
| Idempotency | Writes are upserts keyed by (school, metric, definition version). A replayed or duplicated job rewrites the same key with the newer `asOf`; the write rule must be "only replace when the new `asOf` is newer" so a late duplicate cannot roll a value backwards. |
| Overlapping refresh | A single *lease* on the refresh run (row-level lease with expiry, or a BullMQ job id per scheduled slot plus a database lease; the database lease is the one that survives a Redis reset). A second run that cannot take the lease exits without reading tenants. |
| Cancellation | There is no `AbortSignal` in the current aggregator [Fact: no occurrence in `tenant-aggregator.ts`]; cancellation is the database-side statement timeout plus "stop starting schools" at the deadline. The same applies to the sweep; the run checks a *disable flag* between schools (section 10.3). |
| Worker restart | The lease expires, the next scheduled run (or an operator-triggered recovery, section 6.4) resumes by redoing schools whose rows are older than the target cadence. No partial state is trusted without its `asOf`. |
| Isolation from school traffic | Worker process only; K and per-school timeout bounded; pressure rule (gate to 1) retained. Database-server contention is **[Unmeasured]**; section 11 defines the measurement. |

### 6.4 Lifecycle cases [Proposal]

| Case | Behaviour |
|---|---|
| First build / backfill | **No user-facing manual refresh in v1 (D-S6-13).** The first scheduled sweep populates rows; a faster first build or recovery is an operator-triggered run through an internal runbook, which must emit a security audit event (D-S6-07). The mechanism for that operator trigger is **not yet defined** (readiness package, finding F-8). Until coverage is complete the read path reports `incomplete` and `total: null` (section 7). |
| New school | Becomes a candidate when its status is `active` or `suspended`. While its schema is not provisioned it is `notProvisioned`; once provisioned and before the first successful read it is *missing* (not zero). |
| Pending | **Excluded from the candidate population** (D6: only non-deleted `active` and `suspended` schools are candidates, section 3.4). Not counted in `candidateSchools` or in any bucket, including `notProvisionedSchools`; never read; no row is written. It enters the population only when its status becomes `active` or `suspended`. |
| Active or suspended, schema not provisioned | A candidate counted in `notProvisionedSchools` (the only schools that bucket can hold); never read until `schemaName` and `schemaProvisionedAt` are set. |
| Suspended | In the candidate population (prep doc D6); read like active schools. |
| Deactivated or soft-deleted | Not candidates; their rows are ignored by the read path (population is always taken from `School`, never from the rows) and removed by retention. Hard-deleted school: rows orphaned, removed by retention; the read path must never count a row whose school is not a current candidate. |
| Tenant schema behind on migrations or unreadable | Recorded as `schema_error` or `connection_error`; last good value kept with its old `asOf`; status shows the failure; never zeroed. |
| Metric definition change | `definitionVersion` is part of the key. The read path serves only the *current* version. A stored value of an older version is never usable, so after a bump a school is `missing` (or `unreadable` if its latest attempt failed) until a pass completes for the new version, and coverage is incomplete meanwhile. Serving the previous version flagged `superseded` is **not** part of the proposed contract; D-S6-03c approved never mixing definition versions, so it would need a new owner decision. |
| Reads that race a refresh | The reader sees committed rows only; with M1 it can see mixed ages across schools, which is why `asOf` oldest and newest are part of the contract (section 7). With M4 it can serve one generation. |

---

## 7. Read path and API contract

### 7.1 Principles [Proposal]

1. The request path performs **no tenant reads and no fan-out**; it reads platform tables only (and reuses `runBoundedPlatformRead` for a database-side budget [Fact: exists]).
2. The existing authorization and audit boundary is unchanged: `authenticate` then `requirePermission("platform.analytics.view")`, one `platform.analytics.read` audit event per served request, `Cache-Control: no-store`.
3. A partial or stale total can never look complete: **`total` is numeric only when coverage is complete AND freshness is `fresh`**; in every other case `total` is `null`, a labelled `observed` aggregate is returned, and `freshness` says which condition failed.
4. Small-cell suppression (under 5 schools) and aggregate-only output are applied to the *read result*, exactly as the preparation document specifies, regardless of what is stored.

### 7.2 Contract additions (additive; not implemented)

The preparation document's envelope (section 7.3) is the base. S6 adds, per tenant section:

| Field | Meaning |
|---|---|
| `generatedAt` | When the response was built (as today) |
| `asOf` | `{ oldest, newest }`: the oldest and newest per-school `asOf` that contributed |
| `freshness` | `fresh`, `stale` or `incomplete` (closed vocabulary; derived, see 7.2.2) |
| `coverage` | `candidateSchools`, `readSchools`, `missingSchools`, `unreadableSchools`, `notProvisionedSchools`, `complete`, `unreadableByReason`, plus the diagnostic subset `staleSchools` (never a partition bucket) |
| `total` | Number **only when `complete = true` and `freshness = "fresh"`**; otherwise `null` |
| `observed` | Present whenever `total` is `null`: the aggregate over the `readSchools` values only (fresh and stale), labelled as covering `readSchools` of `candidateSchools` schools. With `readSchools = 0` it is `0` and `coverage` shows why |
| `definitionVersion` | The metric definition the values follow |
| `refresh` | `{ lastRunFinishedAt, lastRunOutcome }`: platform-level only, no school ids |

#### 7.2.1 Mutually exclusive coverage buckets [Proposal]

Every candidate school (non-deleted, status `active` or `suspended`, as in section 3.4) is placed in **exactly one** bucket, evaluated in this order for the *current* `definitionVersion`:

1. **`notProvisionedSchools`**: an `active` or `suspended` candidate with no provisioned tenant schema (`schemaName` or `schemaProvisionedAt` unset), as in the existing population contract. Never read. `pending` schools are not candidates and are never in this bucket.
2. **`readSchools`**: a successful stored value exists whose age is at most the hard-stale age. This **includes** a value that is older than the stale age, and it includes a *retained last-good value* whose latest refresh attempt failed (the value is still within the hard-stale age, so it stays usable).
3. **`unreadableSchools`**: not in bucket 1 or 2, and the school's latest recorded attempt failed (no usable value remains: none ever stored for this version, or the last-good value is older than the hard-stale age). Each is counted once in `unreadableByReason` by the latest failure reason.
4. **`missingSchools`**: everything else: no stored value for this version and no failed attempt recorded (never attempted, newly added, or version just bumped), or an over-age value with no recorded failure.

`staleSchools` is a **diagnostic subset of `readSchools`**: read schools whose value is older than the stale age. It is reported for visibility and is **never added again** in the partition equation.

Invariants to test (every response, every example, every synthetic profile):

- Partition: `candidateSchools = readSchools + missingSchools + unreadableSchools + notProvisionedSchools`.
- Subset: `0 <= staleSchools <= readSchools`.
- `sum(unreadableByReason) = unreadableSchools`.
- `complete = true` if and only if `missingSchools = 0 AND unreadableSchools = 0 AND notProvisionedSchools = 0`, equivalently `readSchools = candidateSchools` (the existing prep-doc rule `complete` iff `read = candidate`).

The failing-attempt state of a *read* school (retained last-good value) is visible through `refresh` and logs, not as a coverage bucket, so it cannot overlap another bucket.

#### 7.2.2 Freshness and total rule [Proposal, single rule]

- `complete` describes **coverage only**.
- `freshness = "incomplete"` when `complete = false`; otherwise `"stale"` when `staleSchools > 0`; otherwise `"fresh"`.
- `total` is numeric only when `complete = true` **and** `freshness = "fresh"`. In the other two states `total = null` and `observed` is returned.
- `asOf.oldest` and `asOf.newest` are taken over the `readSchools` values.
- Exception (503): when every provisioned candidate is `unreadable` (so `readSchools = 0`, `missingSchools = 0` and `unreadableSchools > 0`), the response is the 503 `TENANT_AGGREGATION_UNAVAILABLE` of prep doc section 7.3. A first build with all schools `missing` is **not** a 503: it is a normal response with `freshness = "incomplete"`, `total = null`, `observed = 0`.

The owner approved this rule in D-S6-03 (M1 rows, `total` null unless complete and fresh, no mixed versions); this section is the contract the future read-path slice must implement.

### 7.3 Compatibility strategy

No platform endpoint currently serves a tenant metric [Fact], and the capabilities response reserves `not_requested` for a future `include=tenant` [Fact]. So the S6 fields are *additions to a section that does not exist yet*; **no existing response contract (S1 to S4) needs to change**, and this design does not change any. If the owner later chooses to expose the tenant section behind `include=tenant`, the existing P-metric responses stay byte-compatible by default. The `asOf` addition already anticipated in the preparation document's S6 slice is consistent with this.

### 7.4 Partial-result semantics (examples to carry into the contract)

Worked examples for 120 candidate schools (every row satisfies the partition equation and `staleSchools <= readSchools`):

| # | Situation | read | stale (subset) | missing | unreadable | notProv. | `complete` | `freshness` | `total` | `observed` |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | All values within the stale age | 120 | 0 | 0 | 0 | 0 | true | `fresh` | number | not required (may repeat the total) |
| 2 | All have values, 7 older than the stale age but within the hard-stale age | 120 | 7 | 0 | 0 | 0 | true | `stale` | **`null`** | aggregate over the 120 read values |
| 3 | 3 schools never read yet, rest fresh | 117 | 0 | 3 | 0 | 0 | false | `incomplete` | `null` | aggregate over 117 |
| 4 | 2 schools failing with no value ever stored, 5 more whose last-good value is past the hard-stale age and whose latest attempt failed, rest fresh (each of the 7 counted once, by latest reason) | 113 | 0 | 0 | 7 | 0 | false | `incomplete` | `null` | aggregate over 113 |
| 5 | A school failed last pass but keeps a last-good value within the hard-stale age (so it is usable), all else fresh | 120 | 0 | 0 | 0 | 0 | true | `fresh` | number | not required |
| 6 | 4 active/suspended candidates with no provisioned schema, rest fresh (any `pending` schools are outside the 120) | 116 | 0 | 0 | 0 | 4 | false | `incomplete` | `null` | aggregate over 116 |
| 7 | Stale and incomplete together: 10 stale values, 2 missing | 118 | 10 | 2 | 0 | 0 | false | `incomplete` | `null` | aggregate over 118 (the stale diagnostic stays visible in `coverage.staleSchools`) |
| 8 | First build, nothing stored | 0 | 0 | 116 | 0 | 4 | false | `incomplete` | `null` | `0` |
| 9 | Every provisioned candidate failing, none usable | 0 | 0 | 0 | 116 | 4 | false | HTTP 503 `TENANT_AGGREGATION_UNAVAILABLE` with `Retry-After` (prep doc 7.3) | n/a | n/a |
| 10 | Definition version just bumped, no pass finished yet | 0 | 0 | 116 | 0 | 4 | false | `incomplete` | `null` | `0` |

Example 5 matters: a failed latest attempt does not move a school out of `readSchools` while its last-good value is usable, so it cannot be double-counted as `unreadable`.


---

## 8. A3 versus S6

### 8.1 What A3 is, for this comparison

A3, from the remediation report: a dedicated, bounded reader path that avoids creating a new pool and connection for each school, targeting the measured pool-start cost. It remains synchronous: it runs on the request path.

### 8.2 Comparison matrix

| Dimension | A3 (bounded reader, synchronous) | S6 (materialized read model, scheduled sweep) | Evidence status |
|---|---|---|---|
| Request latency | Per-school time could approach the 11 to 28 ms statement time if set-up cost vanished, so a 120-school pass could drop toward seconds at K=1 **[Hypothesis, upper bound, ignores contention]**; still grows with school count | Read of a platform table, independent of school count **[Hypothesis]** | Neither measured. PR #188 measured only the status quo |
| D15 relevance | Directly subject to D15 as written (p95, p99, deadline, waiters, saturation semantics) | D15 was written for synchronous fan-out; owner decision D-S6-02: unchanged for applicable read-path checks, plus separate refresh-impact limits | D15 NOT PASSED; no claim for either |
| School-traffic impact | Aggregation shares the process and pools with school requests (8 to 43x school p95 in PR #188, in-process); A3 could reduce pool churn but still competes | Moves work to the worker; DB-server contention remains; request-path impact is a table read | S6 effect **[Unmeasured]**; A3 effect **[Unmeasured]** |
| Freshness | Always current at request time | Bounded by cadence and refresh success; stale data possible | By design |
| Consistency | One request sees schools read at slightly different moments; no cross-school atomicity today either | Same, plus mixed ages unless M4 generations are used | By design |
| Complexity | One concentrated change in the pool manager (invariant-sensitive) | New tables, job, lease, contract fields; more parts, each simpler | Judgment |
| Operational burden | Low (no new jobs) | Higher (scheduler, lease, alerts, backfill, runbooks) | Judgment |
| Failure modes | Pool-manager bug can break *all* tenant access (blast radius: every school request) | Stale or missing data; a stuck refresh; worker pool starvation of other jobs; read model drift from tenant truth | Judgment |
| Tenant isolation | Changes how connections and `search_path` are managed: highest isolation risk | Reuses the existing isolated reader; adds a platform table that stores derived tenant counts (storage privacy review) | Judgment |
| Connection use | Request-path connections scale with concurrent platform requests | Worker-only, bounded by K, inside the worker `processBudget` 104; API budget unchanged | Budget arithmetic in section 9.3 |
| Schema / migration impact | None | New platform tables and indexes: public migration, rollout and rollback plan | Fact: S6 needs schema; this task changes none |
| Testability | Needs isolation tests for the pool manager plus the D15 harness | Deterministic correctness tests (reconciliation, replay, partial coverage) plus a load test; the logic is testable without load | Section 11 |
| Reuse | Reuses the request-time coverage contract | Reuses the reader and the coverage vocabulary | Fact |
| Capacity ceiling | Latency grows with schools | Pass duration grows with schools; request latency does not | Hypothesis |

### 8.3 Decision logic [Proposal]

- **If the owner's freshness tolerance is "minutes or longer"** (D-S6-01), S6 meets the need without touching pool invariants; this is the premise of the recommendation.
- **If the owner needs current-at-request values**, S6 cannot give that and A3 (or the status quo) is the only family left. D15 would still have to be met by measurement.
- **A3 is not mutually exclusive:** a cheaper per-school read path also makes S6's refresh pass faster and gentler on the worker. A3 as a *component of S6's reader* is the lowest-risk way to use it, but it still carries the pool-manager risk, so it needs its own review.
- **Optional comparison measurement [Proposal, requires owner approval]:** a harness-only A3 prototype using the existing disposable-database guard, measured with the same arms as PR #188. This is the only way to replace the A3 hypothesis with evidence. It is not required for the S6 design review.

---

## 9. Security, privacy, tenant isolation and connection budget

### 9.1 Tenant isolation [Proposal, consistent with prep doc section 8.1]

Tenant data is read only through `TenantContext.run`; no hand-qualified schema SQL; results leave the transaction as numbers only; each read is a read-only transaction with a database-side timeout. The refresh job adds no new tenant access mechanism and does not write to any tenant schema.

### 9.2 Leakage review

| Leak path | Control |
|---|---|
| School identity in API bodies | Cohort aggregates only; no per-school rows; suppression under 5 schools (D11) |
| Schema names | Read from `School` at refresh time; never stored, logged at info level, or returned |
| Row-level or personal data | The reader reduces to counts inside the transaction; type guard keeps non-numeric leaves out of results |
| Failure detail | Closed reason code only; no PostgreSQL error text stored |
| Differencing via repeated reads | Cohort suppression applies to the read result; a cohort that changes by one school between reads could reveal that school's value; this is **[Hypothesis, residual risk]** and is why D11 also needs a rule for small total populations |
| Platform table access | New storage of per-school counts; restrict to the application role, exclude from analytics exports unless the owner decides otherwise (D-S6-06) |
| Audit | Unchanged: one `platform.analytics.read` event per request; refresh runs get operational logs, and a decision whether refresh runs themselves are audit events (D-S6-07) |

### 9.3 Connection budget [Fact + Derived + Proposal]

- API process: unchanged. The read path adds platform-table reads on the existing public pool (`publicPoolMax` 20). **No tenant pool is used on the request path**, so the API `processBudget` 70 is unaffected.
- Worker process: refresh starts with the owner-approved K = 1, so the sweep itself uses at most one tenant pool at a time, plus the existing public pool. The worker budget allows 16 tenant pools (`db-connection-budget.json`). Current source registers 13 BullMQ workers with combined configured concurrency 18 (`infrastructure/jobs/index.ts` and its worker registrations); `DATABASE_CONNECTIONS.md` is stale at 10 / 15. Configured job concurrency does not establish simultaneous tenant-pool occupancy, which remains **[Unmeasured]**. The sweep shares the worker's tenant-pool manager with other jobs and may delay or evict another job's pool; therefore the hard K cap, pressure-aware pause/degrade behaviour (not yet implemented), and worker `capacityWaiters` alert remain required design constraints.
- The sweep must not raise `maxTenantPools` or `tenantPoolMax`. If K and pool sizing change, `apps/api/config/db-connection-budget.json` and `npm run check:db-budget` must pass **in the same future change**. This design changes neither.
- `DB_APPLICATION_NAME` should distinguish sweep connections in `pg_stat_activity` (documented practice for the worker).
- A dedicated worker replica or process for the sweep is an option (D-S6-08) that costs a new budget group (its own `processBudget`), but isolates the sweep from other jobs entirely.

---

## 10. Operations

### 10.1 Observability [Proposal]

Per run: duration, candidate/read/unreadable-by-reason/not-provisioned counts, K and peak concurrency, pressure waits, per-school duration percentiles (without school ids in metrics labels), run outcome. Per read: row count, `asOf` oldest/newest, freshness status. Gauges: age of the oldest usable value, `staleSchools`, `missingSchools`, `unreadableSchools`, last successful run time, worker `capacityWaiters`.

### 10.2 Alerts and runbooks [Proposal]

Alerts: no successful run within N cadences; oldest value older than the hard-stale age; sustained `incomplete`; run duration approaching cadence; worker pool waiters; lease held beyond expiry. Runbooks: stuck lease, repeated `schema_error` for one school, backfill after a definition bump, worker pool pressure, emergency disable.

### 10.3 Disable and rollback [Proposal]

A runtime flag stops new runs and makes the run check it between schools (no new code path in the API). The read path keeps serving stored rows with honest `asOf`, until they pass the hard-stale age; after that the schools leave `readSchools` and the response reports `incomplete` with `total: null`. Rollback of the feature removes the section from the API response; stored tables can remain unread. A migration rollback plan is a prerequisite of the schema slice (section 13), not a part of this document.

---

## 11. Verification and rollout protocol (future; nothing here is run by this PR)

### 11.1 Environment

Disposable synthetic data only, through the existing disposable-database guard (`apps/api/scripts/lib/disposable-database.ts`: localhost, port 5432, database `schoolos_test` or `core_test`; not to be widened). No staging, production or live tenant database. Record for every load run: hardware (CPU model per runner), Node and PostgreSQL versions, `max_connections`, pool settings, K, per-school timeout, number of repetitions, and confidence intervals on percentiles (PR #188 had none; this is a known weakness to fix). Prefer a dedicated or identical host for any comparison (D15 representativeness, owner decision G3 in the remediation report).

### 11.2 Synthetic profiles

Reuse the PR #188 profiles (medium and wide schemas at 30 and 120 schools). Add: tenant tables covering every table each T-metric reads (so a reader error on a missing table shows up), a school with a schema behind on migrations, a pending school (must appear in no bucket), an active school without a provisioned schema, a suspended school, a deactivated school, a soft-deleted school.

### 11.3 Correctness tests

| Test | Pass condition |
|---|---|
| Aggregate reconciliation | Read-model total equals a direct count over the same synthetic tenants, for every metric and dimension |
| Tenant isolation | A reader run for school A cannot read B's rows; cross-schema seeded sentinel values never appear in another school's row |
| Duplicate and replayed jobs | Same inputs produce the same state; a stale duplicate never overwrites a newer `asOf` |
| Concurrent refreshes | Second run cannot take the lease and reads no tenant |
| Partition invariant | For every response in every profile: `candidateSchools = readSchools + missingSchools + unreadableSchools + notProvisionedSchools`; `0 <= staleSchools <= readSchools`; `sum(unreadableByReason) = unreadableSchools`; each candidate in exactly one bucket (property test over randomized lifecycle, age and failure states) |
| Partial coverage | `total` is `null` and `observed` is present whenever `complete = false`; examples 3, 4, 6, 7, 8 and 10 in section 7.4 reproduce exactly |
| Stale data | `complete = true` with `staleSchools > 0` gives `freshness = "stale"`, `total = null` and `observed` present (example 2); `total` is numeric only for `complete = true` and `freshness = "fresh"` |
| Retained last-good value | A school whose latest attempt failed but whose value is within the hard-stale age stays in `readSchools` and is never also counted unreadable (example 5); once the value passes the hard-stale age it moves to `unreadable` exactly once |
| All-unreadable | Only when `readSchools = 0` and `missingSchools = 0` and `unreadableSchools > 0` is the response 503 (example 9); a first build is not (example 8) |
| Worker interruption | Kill the worker mid-run: lease expires, next run completes, no zeroed or mixed-version value is served as complete |
| Definition version bump | Old and new versions never mix in one total |
| Privacy suppression | Cohorts under 5 schools are suppressed; no response contains a school id, schema name or per-school value (response-body scan, as in the existing audit-event test style) |
| Lifecycle | New, pending, suspended, deactivated, deleted and unprovisioned active/suspended schools follow section 6.4; a pending school changes no coverage count |
| Audit | Exactly one `platform.analytics.read` event per served request (note the known flake in `platform-metrics.http.test.ts`, section 14) |

### 11.4 Load tests

1. **Read-path latency** at 120 synthetic schools against the **unchanged** D15 numbers (p95 at most 3,000 ms, p99 at most 5,000 ms, no request over the hard deadline, `capacityWaiters` zero at steady state and not growing, error-rate increase at most 0.1 pp versus control), with the minimum sample sizes in `harness-stats.ts` (p95 20, p99 100, pool samples 20). Whether these are the *right* gates for a table read is D-S6-02; they are not relaxed here.
2. **Refresh impact on school requests**: closed-loop school traffic as in the PR #188 harness, control versus sweep running in a *separate process*, same hardware class, repeated three times, with intervals. Report school p50, p95, p99 and error rate. D15 has no school-latency criterion [Fact]; the owner must set one for S6 (D-S6-02).
3. **Refresh duration** at 30 and 120 schools for several K, per-school timeout, retry rate, worker pool waiters, and effect on other jobs sharing the worker.
4. **Failure injection**: slow schools, schools with failing schema, pressure, mid-run kill.
5. **Cadence feasibility**: pass duration as a fraction of cadence with the measured per-school cost.
6. **Approved S6 refresh gates (comment #8122349590), additional to D15 and relaxing nothing:** school-request p95 during a refresh run at most 10% above a matched control run under the same representative workload (absolute p95 values reported too); a full scheduled refresh completes within 12 minutes against the agreed target population and representative dataset. The exact repeatable protocol is in `docs/audit/analytics-s6-readiness-package.md` (section 5). These are acceptance limits to test, not demonstrated capability; passing one category does not imply passing the other.

### 11.5 Rollout gates [Proposal]

Design approved -> schema slice reviewed -> refresh job behind a disabled flag -> correctness suite green -> load tests meet the owner's S6 criteria on representative hardware -> read path behind `include=tenant` -> staged enablement with the disable flag proven. **D15 remains NOT PASSED and S5 remains blocked until the owner records otherwise.**

---

## 12. Decision register: S6.0 owner decisions (approved)

**Status: approved and recorded 2026-12-27.** Source: proposal comment [#8121926237](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121926237), owner approval comment [#8121945831](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8121945831), numeric limits comment [#8122349590](https://github.com/younghustler252/multi-school-portal/issues/182#issuecomment-8122349590). The approved values are **target objectives and design constraints that must be validated during implementation and testing; none is a measured result.** Approval is **not** implementation authorization.

| Id | Approved decision | Status |
|---|---|---|
| D-S6-01 | **Freshness:** scheduled full sweep every 15 minutes; stale after 30 minutes; hard-stale after 2 hours | Approved (objective, unmeasured) |
| D-S6-02 | **Acceptance:** D15 thresholds unchanged for applicable read-path checks; refresh impact on school-request p95 and error rate and worker-job latency measured separately; read-path saturation defined as bounded public-DB pool wait with no growing waiters. **Numeric limits added by the owner (#8122349590):** school-request p95 regression at most 10% against a matched control run (absolute values also reported), and a full refresh within 12 minutes; D15's error-rate limit of 0.1 percentage points is unchanged | Approved (limits to test) |
| D-S6-03 | **Consistency:** (a) M1 mixed-age per-school rows with oldest/newest `asOf`; (b) `total` is `null` unless coverage is complete and fresh (section 7.2.2); (c) metric-definition versions are never mixed | Approved |
| D-S6-04 | **Scope:** T-1 active students, T-2 active staff, T-3 active memberships by persona, T-4 `hasData`; T-5 engagement and T-6 cross-school distinct people deferred | Approved |
| D-S6-05 | **Retention:** one current value per school, metric and definition version; refresh-run summaries and closed failure codes kept 30 days; no historical time series in v1; cleanup defined for deactivated and deleted schools | Approved; cleanup mechanism and legal/audit retention check outstanding (readiness package) |
| D-S6-06 | **Privacy:** per-school aggregate rows only in the public DB, restricted to the application service role; no per-school API, BI/export or broad staff access; cohort suppression under five kept | Approved; privacy/access review outstanding (readiness package, section 3) |
| D-S6-07 | **Audit:** operational logs and metrics for scheduled runs; a security audit event for any human-triggered refresh; no school ids, schema names, row values or free-text DB errors in general logs | Approved |
| D-S6-08 | **Ownership and resources:** analytics owns correctness and runbooks; platform operations owns worker/DB alert response; start in the existing worker with K=1, pressure-aware pause/degrade and a measured per-school timeout; no extra connection reservation before the budget review | Approved; operator confirmations outstanding (readiness package, section 4) |
| D-S6-09 | **Executor:** existing BullMQ scheduler/worker and the `TenantContext` reader; no dependency on the `refactor/modules` sweep framework | Approved |
| D-S6-10 | **A3:** excluded from v1; any comparison needs separate approval and stays harness-only | Approved |
| D-S6-11 | **Representativeness:** disposable non-production environment with documented hardware, runtime, PostgreSQL, pool and topology, representative tenant-table sizes and concurrent school traffic; shared CI runners are smoke tests only | Approved; environment not yet agreed or provisioned |
| D-S6-12 | **Population:** non-deleted `active` and `suspended` schools are candidates; `pending` and `deactivated` excluded; unprovisioned active/suspended candidates prevent complete coverage | Approved (unchanged D6) |
| D-S6-13 | **Manual refresh:** no user-facing manual refresh in v1; operator-triggered recovery only through an internal runbook until a separate permission, audit and rate-limit design is approved | Approved |

Remaining pre-implementation gates (not decisions already made): privacy/access review, operations and connection-budget confirmation, representative test environment and protocol, and a bounded implementation plan. See `docs/audit/analytics-s6-readiness-package.md`.

---

## 13. Possible future implementation slices (not tasks, not issues, not started)

Each is independently reviewable. **None is authorized.** Implementation starts only after the readiness package is reviewed and the owner separately authorizes a bounded plan.

| Slice | Content | Depends on | Acceptance criteria |
|---|---|---|---|
| S6.0 | Owner decisions D-S6-01 to D-S6-13 recorded | This review | **Complete 2026-12-27:** decisions approved and recorded on Issue #182 (comments #8121945831, #8122349590) |
| S6.1 | Public migration for the read-model tables, with rollback plan and query-plan evidence | S6.0 | Migration applies to a disposable DB and rolls back; no tenant migration; committed Prisma client check passes |
| S6.2 | Metric definitions and per-school reader functions (pure, tested) | S6.0 | Reconciliation tests on synthetic tenants; numbers-only type guard passes |
| S6.3 | Refresh run job: lease, bounded gate, retry, idempotent upsert, disable flag | S6.1, S6.2 | Replay, overlap, interruption and partial-failure tests; `check:db-budget` passes |
| S6.4 | Read path and contract (`include=tenant`), suppression, audit | S6.1, S6.2 | Authorization, audit, suppression and partial-coverage tests; existing P-metric responses unchanged |
| S6.5 | Observability, alerts, runbooks | S6.3 | Alerts fire in a failure-injection test; runbooks reviewed |
| S6.6 | Verification: load and failure tests on representative hardware | S6.3, S6.4 | Results reported against the owner's criteria with intervals |
| A3-P | Harness-only A3 prototype measurement | D-S6-10 | **Excluded from v1; needs separate owner approval.** If approved: same arms as PR #188; evidence committed; no runtime change |

---

## 14. Risks and assumptions

| Risk or assumption | Type | Mitigation |
|---|---|---|
| Approved 15/30/120-minute freshness objectives may not be achievable or acceptable to the product | Assumption, unmeasured | Product confirmation gate; validate in the representative environment (readiness package) |
| Worker pool competition slows other jobs | Risk, **[Unmeasured]** | K cap, pressure rule, alert, option of a dedicated process |
| Per-school cost at higher school counts | Assumption: 118 to 240 ms holds | Measure at the target population |
| Stored per-school counts widen the privacy surface | Risk | D-S6-06 approved; privacy/access review outstanding (readiness package, section 3) |
| Read model drifts from tenant truth after a bug | Risk | Reconciliation test, `asOf` on every value, periodic full pass |
| Mixed ages mislead consumers | Risk | `asOf` oldest/newest and `freshness` in every response |
| Synthetic, shared-runner evidence is not capacity evidence | Fact | No production claim; G3 decision |
| Differencing between reads of a suppressed cohort | Risk, **[Hypothesis]** | D11 rule for small populations |
| Known test flake: `tests/analytics/platform-metrics.http.test.ts` "exactly ONE audit event per served request" fails when a metric value is 12, because its `\b12\b` pattern matches the date `2026-12-01` in the audit JSON | Pre-existing [Fact from earlier CI runs], out of scope | Suggested as a separate small fix; any S6 audit test should avoid numeric-pattern matching on dated JSON |
| Documentation inconsistency about sweep infrastructure (section 2) | [Fact] | Correct the preparation document's RK-12/D9 wording in a future docs change if the owner agrees; not changed here |

---

## 15. How this document was validated

Documentation only. Paths, symbols and line numbers were checked against the tree at `7b9d9f1`; figures from PR #188 were taken from the committed report and `summary.json` (not recomputed; derived pass durations are 120 x 118 ms = 14.2 s and 120 x 240 ms = 28.8 s). No application code was run and no database was used. No code, schema, migration, index, permission, role-template, registry, API-contract, UI or workflow file is changed by this PR.

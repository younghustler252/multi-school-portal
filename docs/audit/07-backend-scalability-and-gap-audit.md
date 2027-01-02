# 07 — Backend Scalability and Roadmap Gap Audit

| Field | Value |
|---|---|
| Repository | `younghustler252/multi-school-portal` |
| Baseline | `refactor/modules` at `fadad1b917e3c613688171a920102084c329fe27` |
| Review date | 2026-12-08 |
| Scope | Multi-tenant connection lifecycle, scheduled work, worker lifecycle, Redis/rate limiting, API request/health handling, timezone readiness, documentation/backlog completeness |
| Change policy | Read-only source review. No application code, schema, migration, or existing test changed. |

## 1. Executive conclusion

The backend has a credible modular foundation, a public platform schema plus school-specific tenant schemas, transaction-aware tenant access, and BullMQ workers for long-running work. That is a reasonable starting architecture for a Nigerian multi-school SaaS.

However, **the current backend has not yet demonstrated that it can scale safely as the number of schools grows**. The most important concern is not whether individual controllers are fast. It is the infrastructure multiplication caused by tenant-specific database pools and the way recurring jobs fan out across every school.

The earlier roadmap is useful but is not yet complete enough to be called locked. It needs explicit work packages for:

1. Bounded tenant database connection management.
2. Bounded, observable all-school background-job fan-out.
3. Worker lifecycle and scheduler startup/shutdown correctness.
4. Production Redis security and distributed rate-limit configuration.
5. Capacity/performance testing and database-query/index review.
6. Complete reconciliation of the 117-item remediation register against the current baseline.
7. Completion of the remaining module audits and the missing Events module guide.

These findings do **not** mean the application must be rewritten or split into microservices. The recommended direction is to retain the modular monolith and improve its resource management, job orchestration, operational controls, and evidence.

No P0 finding is established by this review. No production load test or runtime reproduction was performed; findings below distinguish source-confirmed behavior from scale impact that still requires measurement.

## 2. Findings

### SCALE-01 — Tenant PostgreSQL pools grow with every school touched by a process

- **Priority:** P1 before meaningful multi-school scale; scale impact not load-tested.
- **Status:** Source-confirmed architecture.
- **Evidence:** `apps/api/src/infrastructure/database/prisma/prisma.client.ts` maintains process-wide `tenantClients` and `tenantPools` maps keyed by tenant schema. On the first access to a schema, `getTenantClient()` creates a new `pg.Pool` with `max: 5`, a schema-specific search path, a Prisma adapter and a tenant Prisma client. The maps have no visible size bound, idle eviction, or per-tenant pool disposal. Pools are closed only by the global `disconnectPrisma()` shutdown path. The public pool separately allows `max: 20`.
- **Why it matters:** A process that serves more schools over time retains a pool/client entry for each school. Pools open connections lazily, so the configured maxima are not all consumed immediately; nevertheless, the theoretical tenant-pool capacity is five connections per touched school per process, plus the public pool. API replicas and worker processes multiply that capacity. A workload that visits hundreds of schools can therefore consume a large part of the PostgreSQL connection budget even when simultaneous request concurrency is modest.
- **Risk:** PostgreSQL connection exhaustion, connection wait queues, elevated latency, and an outage affecting multiple schools. The current pool design ties resource consumption to the number of tenants seen over process lifetime rather than to a deliberate global connection budget.
- **Recommended action:** Design a bounded tenant-client/pool manager. Set an explicit connection budget across API replicas, workers, migration jobs and administrative processes. Consider a bounded LRU/idle-eviction policy, conservative per-tenant pool sizing, and a compatible PostgreSQL pooler where appropriate. Dispose evicted Prisma clients and pools safely. Preserve tenant isolation: do not replace schema-specific connections with a shared mutable `search_path` implementation unless transaction scoping and isolation are proven.
- **Acceptance criteria:**
  - A documented maximum connection budget exists for the expected deployment topology.
  - Tenant client/pool count is bounded per process and idle pools are safely evicted.
  - Pool limits, idle timeout, connection timeout and shutdown cleanup are explicit.
  - A concurrent multi-tenant test proves tenant A cannot execute against tenant B's schema.
  - A load test over the agreed number of schools shows bounded PostgreSQL connections and no pool leak after tenants become idle.
  - Metrics expose pool count, total/idle/waiting connections, acquisition wait and connection errors.

### SCALE-02 — Recurring all-school jobs scan schools sequentially

- **Priority:** P2 scale and reliability risk.
- **Status:** Source-confirmed; runtime duration not measured.
- **Evidence:**
  - `RunAutomationsForAllSchoolsUseCase.execute()` in `apps/api/src/modules/automation/usecases/automation.usecases.ts` loads all active/provisioned schools and processes them in a sequential `for...of` loop.
  - `RunLedgerIntegrityForAllSchoolsUseCase.execute()` in `apps/api/src/modules/ledger/usecases/ledger-integrity.usecases.ts` does the same for the nightly integrity scan.
  - `AuditOutboxRelay.drainAll()` in `apps/api/src/modules/audit/services/audit-outbox-relay.service.ts` loops through the supplied schools sequentially. The worker loads the full active/provisioned school list before calling it.
  - Automation is scheduled every five minutes, audit outbox every minute, and ledger integrity nightly. Their workers use concurrency 1.
- **Why it matters:** Each scheduled run is a global sweep. Work duration grows with school count and with each school's data volume. A slow or unusually large school delays every school behind it. The automation tick also runs stale-notification requeue work and evaluates each school's due rules. The audit relay can drain up to 50 batches of 200 rows for each school during one pass.
- **Risk:** Scheduled jobs can run close to or beyond their next interval, creating queue backlog and delayed work. A single sequential worker is also a throughput ceiling. Loading the full school list into memory is avoidable.
- **Recommended action:** Move to bounded fan-out: page through the school registry, enqueue school-scoped work with stable idempotency keys, and process with a configured concurrency limit. Persist progress/checkpoints where a run must resume. Prevent overlapping runs for the same school/task, isolate failures per school, and apply backpressure so background work cannot starve interactive API traffic. Do not use unbounded Promise.all.
- **Acceptance criteria:**
  - School lists are paginated/keyset-scanned rather than loaded without a bound.
  - Work is distributed in bounded batches with a documented concurrency and database-connection budget.
  - A failed school can be retried without rerunning successful schools or duplicating side effects.
  - Repeated scheduler ticks cannot create duplicate work for the same school and occurrence.
  - Queue age, per-school duration, failed/retried work and total sweep duration are observable.
  - A load test proves scheduled work completes within its service window at the agreed school count and data volume.

### SCALE-03 — Worker startup does not await scheduler initialization; worker shutdown is not graceful

- **Priority:** P2 operational reliability.
- **Status:** Source-confirmed.
- **Evidence:** `apps/api/src/worker.ts` calls `initSchedulers()` without awaiting its returned Promise. The surrounding `startWorker().catch(...)` therefore does not catch scheduler initialization failures. The worker starts and logs success even if one or more scheduler registrations later reject. The file also has no SIGTERM/SIGINT shutdown path to close BullMQ workers, queues, Redis connections and Prisma clients cleanly.
- **Risk:** A worker can appear healthy while scheduled jobs were not registered. Deployments/restarts can terminate in-flight jobs without a controlled drain, complicating retries and database connection cleanup.
- **Recommended action:** Await scheduler initialization and fail startup if required schedules cannot be registered. Add a single idempotent shutdown coordinator that stops accepting new jobs, closes all Worker instances, closes Queue instances and Redis connections, disconnects Prisma pools, and flushes telemetry within a bounded timeout.
- **Acceptance criteria:** A forced scheduler-registration failure makes the worker startup fail visibly. SIGTERM drains or safely releases in-flight jobs, closes all connections and exits within the configured timeout. Restart tests prove unfinished jobs are recovered according to queue policy.

### SCALE-04 — Redis production connection/security settings are incomplete

- **Priority:** P2 production deployment gap.
- **Status:** Source-confirmed configuration limitation.
- **Evidence:** `apps/api/src/config/env.ts` exposes Redis host and port only. `apps/api/src/infrastructure/jobs/connection.ts` constructs the BullMQ Redis connection with host/port and no password, TLS or URL-based configuration. The rate-limit store creates a separate Redis client with host/port only. The local `docker-compose.yml` uses an unauthenticated Redis service, which is acceptable only as a local-development default.
- **Risk:** A production Redis deployment that requires authentication or TLS cannot be configured through the current validated environment contract. Queue traffic, rate-limit state and operational controls should not depend on an unauthenticated public network path.
- **Recommended action:** Support a validated Redis URL or explicit password/TLS configuration, keep secrets out of logs, and document private-network requirements. Make production deployment validation reject insecure/missing Redis configuration where the hosting environment requires it.
- **Acceptance criteria:** Production can connect to an authenticated TLS Redis instance; invalid credentials fail clearly; connection settings are documented and secret-safe; local development remains simple.

### SCALE-05 — Rate limiting is process-local unless explicitly switched to Redis

- **Priority:** P2 before horizontal API scaling.
- **Status:** Source-confirmed configuration behavior.
- **Evidence:** `apps/api/src/infrastructure/middleware/rate-limit.middleware.ts` defaults to the express-rate-limit in-memory store. Shared Redis counters are enabled only when `RATE_LIMIT_STORE=redis`. The Redis store is configured to pass requests when the store errors (`passOnStoreError: true`).
- **Risk:** With multiple API replicas, each process has independent counters unless Redis mode is configured. A caller can receive a larger aggregate allowance by spreading requests across replicas. When Redis is unavailable, limits intentionally fail open.
- **Recommended action:** Make the production policy explicit: require shared Redis rate limiting for multi-replica deployments, decide which endpoints may fail open, and alert on limiter-store failures. Keep per-user and per-IP dimensions appropriate for shared school networks; do not assume every school user has a unique public IP.
- **Acceptance criteria:** A multi-replica integration test proves counters are shared. Redis outage behavior is deliberate, documented and observable. Auth/OTP/feedback/upload and paid-provider lookup limits are tested independently.

### SCALE-06 — No demonstrated system-wide capacity or query-performance envelope

- **Priority:** P2 before onboarding beyond a small pilot.
- **Status:** Verification gap; not a claim that every query is inefficient.
- **Evidence:** The current roadmap has targeted tests for finance and Analytics, but no system-wide capacity test for tenant count, concurrent school users, database connection consumption, scheduled job backlog, report-card PDF load, or large class/student datasets. The central backend review also found that the 35 module guides are not 35 complete module audits; several modules remain partial, and Events has no dedicated guide.
- **Risk:** Performance problems may first appear under real school usage. Unit tests and in-memory repository tests do not establish query plans, index effectiveness, pool contention or acceptable p95/p99 latency.
- **Recommended action:** Define realistic school-size profiles (students, staff, classes, attendance rows, invoices, report cards, concurrent users) with the product owner. Audit high-volume list/report/aggregate queries for pagination, stable ordering, N+1 patterns, full materialization and missing composite indexes. Use PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` on representative datasets. Establish a small load-test suite and explicit service objectives.
- **Acceptance criteria:**
  - Agreed baseline, growth and stress school profiles are documented.
  - Critical API workflows have latency/error targets.
  - High-volume queries have reviewed plans and supporting indexes.
  - Tests include simultaneous schools and concurrent users, not just one tenant.
  - Queue throughput and PDF generation have measured limits and backpressure.
  - Results and known ceilings are recorded; scaling decisions are based on measurements rather than guesses.

### SCALE-07 — Global Lagos timezone assumptions conflict with the per-school timezone field

- **Priority:** P2 if multi-country support is intended; lower priority for a Nigeria-only first release.
- **Status:** Source-confirmed behavior documented in the remediation register.
- **Evidence:** The public School model has a per-school `timezone` field defaulting to `Africa/Lagos`. The existing remediation register records finance and automation paths that still use a global Lagos timezone (REM-021, REM-030 and REM-089).
- **Risk:** Schools outside Nigeria can see incorrect due-date boundaries, financial summaries or scheduled notification times. A fixed UTC offset also cannot model daylight-saving changes.
- **Recommended action:** Decide whether the product is Nigeria-only for the initial release or supports schools in other timezones. If multi-country is in scope, use a validated IANA timezone from the school record consistently for finance date windows, automation scheduling, reporting and period boundaries. Keep `Africa/Lagos` as the default.
- **Acceptance criteria:** One shared school-clock abstraction is used by all date-sensitive modules. Tests cover Lagos and at least one non-Lagos timezone, including a DST boundary where applicable. If Nigeria-only, document the product restriction and avoid presenting the existing timezone field as fully supported.

### SCALE-08 — Request body parsing allows 10 MB before authentication

- **Priority:** P2 security/availability hardening.
- **Status:** Source-confirmed.
- **Evidence:** `apps/api/src/app.ts` applies the global rate limiter, then parses JSON and URL-encoded bodies with a 10 MB limit, and only afterwards runs optional authentication and tenant resolution. The same general body limit is used for ordinary routes.
- **Risk:** Unauthenticated requests can consume memory and parsing time with large bodies before identity and tenant checks. A global 10 MB limit may also be unnecessarily permissive for ordinary JSON endpoints.
- **Recommended action:** Use smaller global JSON limits, route-specific larger limits only where justified, explicit upload handling, request timeouts and reverse-proxy body limits. Preserve raw-body handling for signed webhooks. Monitor rejected payloads and avoid parsing bodies on routes that do not need them.
- **Acceptance criteria:** Oversized unauthenticated JSON is rejected at the edge/application boundary with a stable response; required upload and webhook flows continue to work; limits are documented per route class.

### SCALE-09 — Health checks are not separated into liveness and readiness

- **Priority:** P2 operational hardening.
- **Status:** Source-confirmed middleware ordering; deployment impact requires topology review.
- **Evidence:** `/api/v1/health` is registered after the global limiter, body parsing, optional authentication, tenant resolution and tenant ownership middleware. It checks PostgreSQL and Redis, but not whether required workers/schedulers are ready. The health endpoint therefore shares application middleware and rate limiting rather than providing a minimal liveness endpoint and a separate dependency readiness endpoint.
- **Risk:** Orchestrators may restart a healthy process because an external dependency is temporarily unavailable, or route traffic to a process whose required dependencies/schedulers are not ready. Health probes may also be affected by ordinary rate limits or host-to-tenant resolution.
- **Recommended action:** Separate liveness (process is alive) from readiness (required dependencies and startup tasks are ready). Keep readiness lightweight, host-independent and excluded from user-facing rate limits. Decide whether worker health is reported separately or through a worker heartbeat/queue-lag signal.
- **Acceptance criteria:** Deployment probes have documented semantics; liveness does not depend on PostgreSQL/Redis; readiness reflects required dependencies and startup state; worker health/lag is observable independently.

## 3. Existing roadmap coverage and omissions

The existing roadmap already contains important work: PostgreSQL-backed CI, branch gates, API build proof, migration-runner correctness, route contract reconciliation, Report Cards, finance, auth, Analytics, frontend work, and operations/backup/restore preparation.

The following should be added explicitly rather than left as vague future hardening:

| Proposed addition | Recommended placement | Why it belongs |
|---|---|---|
| Bounded tenant pool manager and connection budget | New R0.5; implement before onboarding at meaningful scale | The current per-tenant pool map grows with every school touched by a process. |
| Bounded all-school job fan-out | New R0.6; after DB-backed CI is available | Automation, audit relay and ledger checks sweep every school sequentially. |
| Await scheduler startup and graceful worker shutdown | New R0.7; infrastructure foundation | Required schedules can fail without failing worker startup; worker has no graceful close path. |
| Redis authentication/TLS and multi-replica rate-limit policy | R7 operations | Current env contract cannot express secure Redis settings; rate-limit sharing is optional. |
| Liveness/readiness split and worker heartbeat | R7 operations | Current health endpoint does not prove scheduler/worker readiness. |
| Capacity profiles, query/index review and load testing | New R7 capacity work package | No system-wide scale envelope has been demonstrated. |
| Smaller route-specific body limits/timeouts | R7 security/operations hardening | 10 MB bodies are parsed before authentication. |
| School timezone policy and consistent school clock | R3/R7 product + backend decision | A timezone field exists, but date-sensitive modules still assume Lagos. |
| Full remediation-register reconciliation | R7 documentation/quality work | The 117-item register and `needs-attention.md` have stale status statements and must be mapped to current source. |
| Complete remaining module audits | R7 documentation/quality work | Existing module guides vary in depth; Events has no dedicated guide. |

### Specific register-to-roadmap concern

The current roadmap says to reconcile the 117-item remediation register, but its R3.3 work-package list is not a verified disposition of every entry. Examples not explicitly assigned as separate decisions/work items in the current roadmap include REM-004 (grades approval policy), REM-020/021/030 (finance settings/timezone behavior), REM-031 (system-account registry documentation), REM-076 (settlement-date validation), and parts of the notifications dispatch/recovery work (REM-093/094/097/098). Some register entries may already be fixed in the baseline, so they must not be copied blindly into the active backlog. Each item needs one current disposition: resolved in baseline, open and scheduled, product decision, superseded, duplicate, or runtime verification required.

The register's historical resolution notes often refer to remediation branches as "not yet merged", while the current `needs-attention.md` and source code show later states. This is exactly why a source-by-source reconciliation is necessary before treating the backlog as authoritative.

## 4. Architecture recommendations — what not to do

1. **Do not split the backend into microservices now.** The current modular monolith is a reasonable architecture for the present stage. The immediate bottlenecks are resource lifecycle, scheduled-work orchestration, tests and operational readiness—not module boundaries.
2. **Do not introduce a distributed cache simply to claim scalability.** First measure query plans, pool contention, queue latency and repeated reads. Add caching only where the consistency and invalidation rules are clear.
3. **Do not increase every pool size or worker concurrency as a quick fix.** That can multiply database connections and worsen contention. Concurrency must be bounded by a global connection and CPU/memory budget.
4. **Do not move to database-per-school prematurely.** Schema-per-school can remain viable for an initial and moderate tenant population. Define measurable thresholds—connection pressure, migration duration, database size, restore requirements and noisy-neighbor impact—before deciding whether to shard or separate databases.
5. **Do not treat green unit tests as scale evidence.** Use real PostgreSQL, Redis and realistic multi-tenant datasets for the relevant acceptance tests.

## 5. Recommended sequence adjustment

The previous sequencing principle remains correct: continuous development foundations first; final production verification after feature work and code freeze.

Recommended additional sequence:

1. Establish PostgreSQL-backed CI and merge safeguards (existing R0.3/R0.4).
2. Add the bounded tenant-pool design and tests (new R0.5). This should be implemented before onboarding a meaningful number of schools; it need not block unrelated feature design work.
3. Add bounded all-school job fan-out and idempotent checkpoints (new R0.6).
4. Correct worker startup/shutdown lifecycle (new R0.7).
5. Continue API contract reconciliation, Report Cards, finance, auth, Analytics and frontend work in the agreed order.
6. Reconcile every remediation-register entry and complete the remaining module audits as planned work, not as an informal cleanup.
7. Before the first production pilot, complete Redis security/rate-limit configuration, health probes, body-size limits, backup/restore and deployment runbooks.
8. After the feature set is frozen, run the complete load/capacity suite, migration replay/upgrade tests, API/worker build/start checks, tenant-isolation tests and recovery rehearsal.

## 6. Verification limits and next audit work

This was a source-level architecture/gap review. It did not run:
- A multi-school load test or benchmark.
- A PostgreSQL connection-exhaustion test.
- A Redis TLS/auth integration test.
- A scheduler outage/restart test.
- An API/worker production build or process-start test.
- A full 117-item remediation-register reconciliation.
- The remaining nine-point audit for every backend module.

Those are explicit outstanding verification tasks, not assumed passes.

**Audit result:** The backend should retain its current modular-monolith direction, but the roadmap needs the additions above before it is considered complete. The most urgent scalability correction is bounded tenant database connection management, followed by bounded all-school job orchestration. Neither should be replaced by speculative rewrites or premature microservices.

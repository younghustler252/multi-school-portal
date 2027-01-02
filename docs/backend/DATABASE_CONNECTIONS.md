# Database connections: bounded tenant pools

Status: implemented in R0.5. **The default values below are starting values. None of them has been measured under load, and nothing in this document claims a scale improvement.** What is proved is behavior (bounds, safety, shutdown) against a real PostgreSQL; see "Evidence".

## 1. The problem this solves

Each school has its own PostgreSQL schema and its own Prisma client with its own connection pool (`search_path` is set when the connection is created, so a school's connections can only resolve names in that school's schema plus `public`). Before R0.5 every school's client and pool was cached in a process-wide map **until shutdown**, with up to 5 connections each and no bound on the number of pools. A process that touched many schools could therefore hold an unbounded number of pools, and a burst across many schools could open `schools x 5` connections.

## 2. Design

```
getTenantClient()  ->  stable Prisma client  ->  ManagedAdapter  ->  PoolSlot  ->  one pg.Pool (opened on demand, closed when idle)
   (synchronous, unchanged)                      (counts every operation)           (admission control)
```

**Why the boundary is below the Prisma client.** `getTenantClient()` is synchronous and has 68 call sites; callers keep the client across awaits (`const db = getTenantClient()`), and several `TenantContext.run()` callbacks return before their async work finishes (`() => { work().then(resolve, reject); }`). Nothing above the client can say when it is "finished with", so reference counting or scope-based eviction would be guesses, and a wrong guess kills a live query. The adapter is the one place where every database operation starts and ends, so the accounting there is exact. `getTenantClient()` stays synchronous and no call site changed.

Rules (all enforced in `apps/api/src/infrastructure/database/prisma/pool/`):

1. **Bound.** At most `maxTenantPools` tenant pools exist in a process (open, being opened, or being closed). A pool being closed counts until it is **confirmed** closed (pg reports the pool `ended`). A `pool.end()` that rejects is not a confirmed close: it is counted (`closeFailures`) and retried every `DB_POOL_CLOSE_GUARD_MS` while the slot stays reserved. The same rule covers a pool that was created but whose adapter failed to connect: its slot is released only after that pool is confirmed closed. A close that is slow or hangs is never given up on: callers stop waiting after `DB_POOL_CLOSE_GUARD_MS` (counted as `closeTimeouts`), but the slot stays counted, new work for it fails with the retryable capacity error instead of hanging, and shutdown still returns. So the bound is on real sockets, even when PostgreSQL or the network misbehaves.
2. **Never evict active work.** A pool is closed only when nothing is running on it, no connection is checked out, nobody waits for a connection, and it is not being opened. An interactive transaction counts from `startTransaction` until commit or rollback. The check and the detach are one synchronous step.
3. **Admission.** A request that needs a new pool when all slots are taken waits in a first-in-first-out queue. A slot is freed by closing the least recently used *idle* pool. If nothing frees up within `capacityWaitMs` the request fails with `TenantPoolCapacityError` (code `TENANT_POOL_CAPACITY`), which the API returns as HTTP 503 with `Retry-After`.
4. **Bounded connection wait.** `connectionTimeoutMs` (default 10 s) limits how long a query waits for a connection inside one pool. pg's own default is to wait forever.
5. **Idle eviction.** A pool idle for `idleTtlMs` is closed and its client dropped from the cache. Cached clients are also capped softly by `maxCachedClients` (busy ones are never dropped).
6. **Stale references are safe.** A client that someone still holds after its pool was closed reopens a pool through the same admission control on its next query. It can never exceed the bound.
7. **Shutdown.** `disconnectPrisma()` stops admitting new pools, lets running work finish (up to `drainTimeoutMs`, default 10 s, shared), then closes every tenant pool and the public pool, with at most 4 closing at a time. If work outlives the drain time the pool is detached and returns after a 2 s guard; its last connections close when that work ends (counted as `forcedCloses`). Afterwards the manager is usable again (tests and scripts call disconnect and carry on).
8. **Isolation unchanged.** One pool per schema, each created with `-c search_path="<schema>",public`. Nothing sets `search_path` on a shared connection.

## 3. Settings

| Environment variable | Default | Meaning |
|---|---|---|
| `DB_PUBLIC_POOL_MAX` | 20 | Connections of the public-schema pool (unchanged from before). |
| `DB_TENANT_POOL_CONNECTIONS` | 5 | Connections per tenant pool (unchanged from before). Lower it, do not raise it. |
| `DB_TENANT_POOL_MAX_TENANTS` | 10 | Tenant pools one process may hold at once. |
| `DB_TENANT_CLIENT_CACHE_MAX` | 100 | Soft limit on cached tenant clients (no connections; cheap). Must be at least `DB_TENANT_POOL_MAX_TENANTS`. |
| `DB_TENANT_POOL_IDLE_TTL_MS` | 60000 | Idle time before a tenant pool is closed. |
| `DB_TENANT_POOL_SWEEP_MS` | 15000 | How often idle pools are looked for. |
| `DB_TENANT_POOL_CAPACITY_WAIT_MS` | 5000 | How long a request waits for a new-pool slot. |
| `DB_POOL_CONNECTION_TIMEOUT_MS` | 10000 | How long a query waits for a connection inside a pool. |
| `DB_PROCESS_CONNECTION_BUDGET` | unset in development; **required when `NODE_ENV=production`** (startup fails without it) | **Enforced at startup.** The most connections ONE process of this kind may hold. If public pool + tenant pools x size + `DB_EXTRA_CONNECTIONS` could exceed it, the process refuses to start with a message naming the numbers. Set it per process kind (API, worker) from your deployment budget (section 4). |
| `DB_EXTRA_CONNECTIONS` | 0 | Connections this process opens outside the managed pools. On the worker set it to 2 provisioning jobs x `DB_PROVISION_POOL_MAX` = 4. |
| `DB_PROVISION_POOL_MAX` | 2 | Max connections of the pool one schema-provisioning job opens (the job uses one connection; 2 leaves a spare). |
| `DB_SCRIPT_POOL_MAX` | 3 | Max connections of the plain pool every maintenance script opens. All six scripts read it (a test fails if a script uses a literal). Keep the manifest's `maintenance-script` extra equal to it. |
| `DB_POOL_CLOSE_GUARD_MS` | 10000 | How long callers wait for a closing pool. The slot is released only when the pool really closes, however long that takes. |
| `DB_APPLICATION_NAME` | `schoolos-api` | `application_name` in `pg_stat_activity` (`<name>:public` / `<name>:tenant`). Give the worker its own value so its connections can be counted separately. |

Bad values stop startup with a message naming the setting.

## 4. Connection budget

```
worst case of one process  = DB_PUBLIC_POOL_MAX + DB_TENANT_POOL_MAX_TENANTS x DB_TENANT_POOL_CONNECTIONS + extra connections
deployment worst case      = sum over every kind of process of (replicas x worst case of one process)
available                  = PostgreSQL max_connections - connections kept back
requirement                = deployment worst case <= available
```

This is a **ceiling, not a forecast**: connections open only when there is work, and idle ones close after 10 s. It is the number that cannot be exceeded, which is why it is the one to budget. `connection-budget.ts` implements the arithmetic (`computeConnectionBudget`, `maxTenantPoolsWithinBudget`); it is unit-tested and has no side effects. Each process logs its own worst case at startup (outside tests).

**Deployment gate.** `apps/api/config/db-connection-budget.json` lists every kind of process (API, worker, maintenance scripts, migration job), how many run at once **including the extra replicas of a rolling deploy** (`rollingSurge`), the pool settings, and the ceiling each is deployed with as `DB_PROCESS_CONNECTION_BUDGET` (`processBudget`). `npm run check:db-budget -w apps/api` (CI runs it on every change to prove the manifest's arithmetic; the **deploy step must run it with `-- --live` against the production database**, which also fails when the real `SHOW max_connections` is lower than the manifest assumes. CI's throwaway PostgreSQL has a different `max_connections`, so `--live` is not run there) fails when a group's pools exceed its ceiling or when the ceilings, summed over everything that can run at the same time, exceed `max_connections` minus the declared reserve. The reserve must declare superuser, backup and restore, admin sessions and monitoring separately. Because every process refuses to start above its own ceiling, and production refuses to start without one, the sum cannot be exceeded at runtime if the manifest's replica counts are true. The gate **fails closed**: every number must be a whole number in range (a negative or fractional pool size or `extraConnections`, a missing field, or `replicas: 0` is an error, never counted as a smaller number), and each of the four process kinds (`api`, `worker`, `maintenance-script`, `migration-job`) must appear exactly once, because a kind left out would be counted as zero connections. The worker also refuses to start, when a process budget is set, if `DB_EXTRA_CONNECTIONS` is lower than provisioning concurrency x `DB_PROVISION_POOL_MAX`. A test pins the manifest to the code's defaults, so changing a pool default without updating the manifest fails CI.

**Count every kind of process that opens connections:**

| Process | Opens | Notes |
|---|---|---|
| API (`npm start`, `server.ts`) | public pool + tenant pools, via the manager | Replicas x worst case. During a rolling deploy count old and new replicas together. |
| Worker (`npm run start:worker`, `worker.ts`) | public pool + tenant pools, via the manager | The worker has 17 BullMQ workers with a combined concurrency of 22 (notification 5, provisioning 2, fifteen others 1 each). `auth-welcome` uses only the public database, so up to 21 tenant-capable jobs can run at once. The four sweep jobs (invitation reconciliation is one) share one gate of 4 schools, so at most 19 schools are in work at once: 15 other jobs plus 4. The R0.5 manifest configures the worker with `maxTenantPools: 16` (tenant pool size 5), which is **three less than that bound of 19** (unchanged by the invitation workers; the pool settings were not changed). The opt-in report export loop (`REPORT_EXPORT_DISPATCH_ENABLED`, off by default) and raising `REPORT_DOCUMENT_WORKER_CONCURRENCY` add to it. This is the existing, deliberate connection budget and R0.7 does not change it. If more than 16 jobs for different schools run at the same moment, the extra jobs wait for a free tenant-pool slot; a job that waits longer than `DB_TENANT_POOL_CAPACITY_WAIT_MS` (5 s) fails and is retried by BullMQ. Raising the cap is a connection-budget decision (each extra tenant pool adds 5 connections to the worker's worst case) and belongs in a separately reviewed R0.5/R0.6 change, not here. |
| Schema provisioning (inside the worker) | its own pool per job, **bounded** by `createBoundedPool` (`pool/unmanaged-pool.ts`), named `<app>:provision`, ended when the job ends | `DB_PROVISION_POOL_MAX` (2) x concurrency 2 = **extra 4** on the worker. Not managed by the tenant pool manager, but no longer unbounded. |
| Maintenance scripts that import the Prisma client (`apply-migration-to-existing-schools`, `backfill-migration-tracking`, `sync-school-roles`, `repair-schema-names`, `report-*`) | the **public Prisma pool (max 20)** plus their own plain pool, **bounded** to `DB_SCRIPT_POOL_MAX` (3), named `<app>:script` | Worst case per script = 20 + 3 (+ tenant pools if a script uses the tenant client). Classified as the `maintenance-script` group in the manifest, not as "3". |
| Backup, restore, `psql` sessions, `pg_dump`, monitoring | outside the app | Not app pools: represented by the **reserve** in the manifest (`backupAndRestore`, `adminSessions`, `monitoring`, `superuser`). `scripts/reset-test-database.ts` (test only) opens a single connection. |

**Worked example** (arithmetic you can check with `computeConnectionBudget`): PostgreSQL `max_connections = 300`, 20 kept back, so 280 available.

| Group | Replicas | Per process | Total |
|---|---:|---|---:|
| API: public 20 + 10 tenant pools x 5 | 3 | 70 | 210 |
| Worker: public 20 + 16 tenant pools x 5 + 4 provisioning | 1 | 104 | 104 |
| Migration job: its own bounded pool | 1 | 3 | 3 |
| **Total worst case** | | | **317** |

317 is over 280 by 37, so this deployment is **not** within budget. Options, in order of preference: raise PostgreSQL `max_connections` (check memory first), put a connection pooler in front, run 2 API replicas (140, total 247, within budget), or lower `DB_TENANT_POOL_MAX_TENANTS` on the API (7 pools gives 55 per replica, 165, total 272, within; 5 pools gives 45 per replica, 135, total 242, within). Do not fix a shortfall by raising pool sizes.

## 5. Metrics

`getDatabasePoolMetrics()` (exported from `prisma.client.ts`) returns a snapshot; the health endpoint `GET /api/v1/health` includes the aggregate part (no school names) as `databasePools`: pool counts and capacity waiters, plus `tenant.acquisition` / `public.acquisition` (`count`, `avgMs`, `maxMs`, `timeouts`, `connectionErrors`), `tenant.capacity` (waiters, waits, average and max wait, timeouts) and `tenant.lifecycle` (opened, closed, evictions, `closeTimeouts`, `closeErrors`, `forcedCloses`). Built by `pool/pool-health.ts`.

| Field | Meaning |
|---|---|
| `tenant.pools` / `maxPools` | Pools holding one unit of the bound (open + opening + closing) and the bound. |
| `tenant.openPools`, `closingPools`, `cachedClients` | Breakdown. |
| `tenant.capacityWaiters` | Requests waiting for a new-pool slot right now. |
| `tenant.connections.total / idle / active / waiting` | Sum over tenant pools; `waiting` = queries queued for a connection inside a pool. `worstCase` = bound x connections per pool. |
| `tenant.acquisition` | Connection acquisition: `count`, `avgMs`, `maxMs`, `timeouts`, `connectionErrors`. |
| `tenant.counters` | `poolsOpened/Closed`, `idleEvictions`, `capacityEvictions`, `clientsDropped`, `capacityWaits`, `capacityWaitMsTotal/Max`, `capacityTimeouts`, `acquisitionTimeouts`, `connectionErrors`, `idleClientErrors`, `closeErrors`, `forcedCloses`. |
| `public.*` | Same idea for the public pool. |

Suggested alerts (starting points, to be tuned from real data): `capacityWaiters > 0` for more than a minute; any `capacityTimeouts` or `acquisitionTimeouts`; `connections.active` close to `worstCase`; `connectionErrors` rising.

## 6. Known limitations

- **Per process, not per cluster.** Bounds apply to one Node process. Cross-process limits come from the budget above, not from coordination.
- **Unmanaged pools are bounded but not managed.** The provisioning job and the maintenance scripts use plain pg pools with an explicit max, a connection timeout and an `application_name` (section 4). They are not evicted by the tenant pool manager; they live for one job or script run and are ended at the end.
- **Deployment-wide enforcement rests on a declared manifest.** The app cannot count the replicas an operator starts. What is enforced: each process refuses to start above its own ceiling (`DB_PROCESS_CONNECTION_BUDGET`, mandatory in production); the manifest gate fails CI and the deploy step when the declared replicas (rolling-deploy overlap included) times those ceilings do not fit `max_connections` minus the reserve. If more replicas run than the manifest declares, the guarantee no longer holds. `DB_EXTRA_CONNECTIONS` must be set to what the process's unmanaged pools can hold (worker: 4).
- **Isolation is by routing, not by privilege.** Each school's pool resolves unqualified names in its own schema. A query that writes a fully qualified `"school_other".table` still works, because all schemas share one database role. This change does not add per-school roles.
- **Capacity waits are at query time, not at `getTenantClient()`.** The accessor never waits or throws for capacity. A request that cannot get a slot fails when it runs its first query. Interactive transactions also have Prisma's own `maxWait` (5 s in `withTenantTransaction`), which is the same as the default capacity wait; a transaction can therefore report Prisma's start timeout instead of the capacity error under pressure.
- **A forced shutdown can cut work.** After the drain time, work still running on a detached pool is not guaranteed to finish.
- **No measurements.** Defaults were chosen to keep today's pool sizes and add bounds, not from load tests. Choose real values from production metrics.

## 7. Evidence

PostgreSQL-backed tests: `apps/api/tests/infrastructure/tenant-pool-manager.db.test.ts` (11 tests). Pure tests: `connection-budget.test.ts`, `error-handler-pool.test.ts`.

```
cd apps/api
TEST_DATABASE_URL=postgresql://... npx tsx --import ./tests/setup/env.ts --test --test-reporter=spec tests/infrastructure/tenant-pool-manager.db.test.ts
npm test        # the full API suite, as CI runs it
```

import type { PoolMetricsSnapshot } from "./tenant-pool-manager";

/*
| What /api/v1/health reports about database connections. Aggregate numbers only: no school or schema names, no SQL.
| Includes the acquisition metrics R0.5 requires (how long getting a connection takes, timeouts, connection errors) plus
| the capacity numbers that say whether tenant pools are being squeezed. Times are milliseconds.
*/
const round = (n: number) => Math.round(n * 10) / 10;

export function summarizePoolMetrics(m: PoolMetricsSnapshot) {
    const c = m.tenant.counters;
    return {
        // kept as before, so existing readers keep working
        tenantPools: m.tenant.pools, maxTenantPools: m.tenant.maxPools, capacityWaiters: m.tenant.capacityWaiters,
        tenantConnections: { total: m.tenant.connections.total, active: m.tenant.connections.active, waiting: m.tenant.connections.waiting },
        publicConnections: { total: m.public.connections.total, active: m.public.connections.active, waiting: m.public.connections.waiting },
        // added
        tenant: {
            pools: { open: m.tenant.openPools, closing: m.tenant.closingPools, max: m.tenant.maxPools, cachedClients: m.tenant.cachedClients },
            connections: { ...m.tenant.connections },
            acquisition: { count: m.tenant.acquisition.count, avgMs: round(m.tenant.acquisition.avgMs), maxMs: round(m.tenant.acquisition.maxMs),
                           timeouts: m.tenant.acquisition.timeouts, connectionErrors: m.tenant.acquisition.connectionErrors },
            capacity: { waiters: m.tenant.capacityWaiters, waits: c.capacityWaits, avgWaitMs: round(c.capacityWaits ? c.capacityWaitMsTotal / c.capacityWaits : 0),
                        maxWaitMs: round(c.capacityWaitMsMax), timeouts: c.capacityTimeouts },
            lifecycle: { poolsOpened: c.poolsOpened, poolsClosed: c.poolsClosed, idleEvictions: c.idleEvictions, capacityEvictions: c.capacityEvictions,
                         closeTimeouts: c.closeTimeouts, closeFailures: c.closeFailures, closeErrors: c.closeErrors, forcedCloses: c.forcedCloses, idleClientErrors: c.idleClientErrors },
        },
        public: {
            open: m.public.open,
            connections: { ...m.public.connections },
            acquisition: { count: m.public.acquisition.count, avgMs: round(m.public.acquisition.avgMs), maxMs: round(m.public.acquisition.maxMs),
                           timeouts: m.public.acquisition.timeouts, connectionErrors: m.public.acquisition.connectionErrors },
        },
    };
}

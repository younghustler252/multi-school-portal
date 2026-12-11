/*
|--------------------------------------------------------------------------
| DATABASE POOL SETTINGS
| One place that says how many PostgreSQL connections one Node process may hold, and when idle tenant pools are
| released. The defaults are STARTING VALUES. They keep the existing pool sizes (public 20, tenant 5) and add
| bounds; none of them is a measured optimum. Use connection-budget.ts to check them against the database's
| max_connections before changing anything. See docs/backend/DATABASE_CONNECTIONS.md.
|--------------------------------------------------------------------------
*/
import { processWorstCase } from "./connection-budget";

export interface PoolSettings {
    databaseUrl:             string;
    /** Shown in pg_stat_activity.application_name ("<name>:public" / "<name>:tenant"), so connections can be counted per process kind. */
    applicationName:         string;
    /** Max connections of the one public-schema pool. Unchanged from before: 20. */
    publicPoolMax:           number;
    /** Max connections of EACH tenant pool. Unchanged from before: 5. Lower it, do not raise it. */
    tenantPoolMax:           number;
    /** Max tenant pools that may exist (open, being opened or being closed) in this process at the same time. */
    maxTenantPools:          number;
    /** Soft limit on cached tenant clients (cheap objects with no connections). Idle ones are dropped first. */
    maxCachedClients:        number;
    /** A tenant pool idle this long is closed, and its client is dropped from the cache. */
    idleTtlMs:               number;
    /** How often idle pools are looked for. */
    sweepIntervalMs:         number;
    /** How long a request for a NEW tenant pool waits for a free slot before failing with TenantPoolCapacityError. */
    capacityWaitMs:          number;
    /** How long a query waits for a free connection inside one pool before failing (pg's own default is: forever). */
    connectionTimeoutMs:     number;
    /** pg closes a connection idle this long (pg's own default, written down so it is visible). */
    idleConnectionTimeoutMs: number;
    /** How long a caller waits for a closing pool to finish. A close that takes longer keeps its slot counted until it REALLY ends (never released on a timeout). */
    closeGuardMs:            number;
    /** Connections this process opens OUTSIDE the managed pools (provisioning jobs, scripts). Counted in the budget. */
    extraConnections:        number;
    /** Most connections this one process may hold in total. When set, startup FAILS if the settings above could exceed it. */
    processConnectionBudget?: number;
}

export const DEFAULT_POOL_SETTINGS: Omit<PoolSettings, "databaseUrl"> = {
    applicationName:         "schoolos-api",
    publicPoolMax:           20,
    tenantPoolMax:           5,
    maxTenantPools:          10,
    maxCachedClients:        100,
    idleTtlMs:               60_000,
    sweepIntervalMs:         15_000,
    capacityWaitMs:          5_000,
    connectionTimeoutMs:     10_000,
    idleConnectionTimeoutMs: 10_000,
    closeGuardMs:            10_000,
    extraConnections:        0,
};

const positiveInt = (name: string, value: number): void => {
    if (!Number.isInteger(value) || value < 1) throw new Error(`Database pool setting ${name} must be a whole number of at least 1 (got ${value}).`);
};

/** Fills in defaults and refuses nonsense, so a bad value stops startup with a clear message instead of misbehaving later. */
export function resolvePoolSettings(overrides: Partial<PoolSettings> & { databaseUrl: string }): PoolSettings {
    const merged: PoolSettings = { ...DEFAULT_POOL_SETTINGS, ...stripUndefined(overrides) };
    for (const key of ["publicPoolMax", "tenantPoolMax", "maxTenantPools", "maxCachedClients", "idleTtlMs", "sweepIntervalMs", "capacityWaitMs", "connectionTimeoutMs", "idleConnectionTimeoutMs", "closeGuardMs"] as const) {
        positiveInt(key, merged[key]);
    }
    if (!Number.isInteger(merged.extraConnections) || merged.extraConnections < 0) throw new Error(`Database pool setting extraConnections must be a whole number, 0 or more (got ${merged.extraConnections}).`);
    if (merged.processConnectionBudget !== undefined) {
        positiveInt("processConnectionBudget", merged.processConnectionBudget);
        const worst = processWorstCase(merged);
        if (worst > merged.processConnectionBudget) {
            throw new Error(
                `Database connection budget exceeded: this process could hold ${worst} connections ` +
                `(public ${merged.publicPoolMax} + ${merged.maxTenantPools} tenant pools x ${merged.tenantPoolMax} + ${merged.extraConnections} extra) ` +
                `but DB_PROCESS_CONNECTION_BUDGET is ${merged.processConnectionBudget}. Lower DB_TENANT_POOL_MAX_TENANTS or the pool sizes, or raise the budget after checking max_connections.`,
            );
        }
    }
    if (merged.maxCachedClients < merged.maxTenantPools) {
        throw new Error(`Database pool setting maxCachedClients (${merged.maxCachedClients}) must be at least maxTenantPools (${merged.maxTenantPools}).`);
    }
    return merged;
}

const stripUndefined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

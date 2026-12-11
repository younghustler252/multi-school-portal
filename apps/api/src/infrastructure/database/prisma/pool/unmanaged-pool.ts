import pg from "pg";

/*
|--------------------------------------------------------------------------
| BOUNDED PLAIN pg POOLS
| The managed tenant pools (tenant-pool-manager.ts) cover everything that goes through Prisma. A few places still
| need a plain pg connection: the schema-provisioning job (it runs raw migration SQL) and the maintenance scripts.
| They used to call `new Pool({ connectionString })`, which means pg's default of 10 connections, no wait limit and
| no name in pg_stat_activity. This helper gives them an explicit maximum, a connection timeout and a visible
| application_name. Their worst case is counted in the connection budget as DB_EXTRA_CONNECTIONS
| (see docs/backend/DATABASE_CONNECTIONS.md). Always end() the pool when the job or script is finished.
|--------------------------------------------------------------------------
*/
/** How many provisioning jobs the worker runs at once. Each opens one bounded pool, so the worker's extra connections = this x DB_PROVISION_POOL_MAX. */
export const PROVISION_JOB_CONCURRENCY = 2;

export interface BoundedPoolOptions {
    connectionString:     string;
    /** Short label, shown as application_name "<app>:<purpose>" in pg_stat_activity. */
    purpose:              string;
    /** Most connections this pool may hold. Required on purpose: no hidden default. */
    max:                  number;
    applicationName?:     string;
    connectionTimeoutMs?: number;
}

export function createBoundedPool(options: BoundedPoolOptions): pg.Pool {
    if (!Number.isInteger(options.max) || options.max < 1) throw new Error(`Pool "${options.purpose}": max must be a whole number of at least 1 (got ${options.max}).`);
    const pool = new pg.Pool({
        connectionString:        options.connectionString,
        max:                     options.max,
        connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
        idleTimeoutMillis:       10_000,
        application_name:        `${options.applicationName ?? "schoolos-api"}:${options.purpose}`,
    });
    // pg emits "error" when an IDLE connection breaks (server restart, network drop). Unhandled, that would crash the process.
    pool.on("error", (error) => console.error(`⚠️  Idle database connection error in pool "${options.purpose}": ${error.message}`));
    return pool;
}

/**
 * pool.connect() that cleans up after itself: when the first connection attempt fails (database down, bad password,
 * connection timeout) the pool is ended before the error is rethrown, so a failed job never leaves a pool object behind.
 * On success the caller owns the client AND the pool: release the client, then end() the pool, in a finally block.
 */
export async function acquireClientOrEnd(pool: pg.Pool): Promise<pg.PoolClient> {
    try {
        return await pool.connect();
    } catch (error) {
        await pool.end().catch(() => undefined);
        throw error;
    }
}

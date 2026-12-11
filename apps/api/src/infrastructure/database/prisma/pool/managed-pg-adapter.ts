import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import type { SqlDriverAdapter, Transaction } from "@prisma/driver-adapter-utils";

/*
|--------------------------------------------------------------------------
| MANAGED PG ADAPTER
|
| WHY THIS LAYER EXISTS
| getTenantClient() is synchronous and returns a long-lived Prisma client. Callers keep it across awaits, and many
| TenantContext.run() callbacks return before their async work ends, so nothing above this layer can say when a
| client is "finished with". Evicting on a guess would cut live queries.
|
| So the lifecycle boundary is placed BELOW the Prisma client, at the driver adapter, where every database operation
| passes and where start and end are exact:
|
|   Prisma client  ->  ManagedAdapter  ->  PoolSlot  ->  one pg.Pool (created on demand, closed when idle)
|
|  - Every operation increments `inflight` synchronously BEFORE its first await, and decrements it when it ends.
|    A transaction counts from startTransaction until commit or rollback.
|  - The pool is closed only when inflight is 0 AND no connection is checked out AND nobody waits for one. That
|    decision is taken in one synchronous step (no await between the check and the detach), so no operation can
|    slip in between.
|  - A client that is used after its pool was closed just opens a new pool through admission control. A stale
|    reference is therefore never an error, and it can never open more pools than the configured bound.
|--------------------------------------------------------------------------
*/
export type SqlAdapter     = SqlDriverAdapter;      // the public interface Prisma calls (type-only import, erased at runtime)
export type SqlTransaction = Transaction;
type IsolationLevel        = Parameters<SqlAdapter["startTransaction"]>[0];
type SqlQuery              = Parameters<SqlAdapter["queryRaw"]>[0];

export class TenantPoolCapacityError extends Error {
    readonly code = "TENANT_POOL_CAPACITY";
    readonly retryable = true;
    constructor(readonly waitedMs: number, readonly maxTenantPools: number) {
        super(`All ${maxTenantPools} tenant database pools are busy; no slot became free within ${waitedMs} ms. Try again shortly.`);
        this.name = "TenantPoolCapacityError";
    }
}
export class TenantPoolShuttingDownError extends Error {
    readonly code = "TENANT_POOL_SHUTTING_DOWN";
    constructor() { super("The database connection manager is shutting down."); this.name = "TenantPoolShuttingDownError"; }
}

/** Plain counters. Read through the manager's snapshot(); nothing here talks to the outside world. */
export class PoolCounters {
    poolsOpened = 0; poolsClosed = 0;
    idleEvictions = 0; capacityEvictions = 0; clientsDropped = 0;
    capacityWaits = 0; capacityWaitMsTotal = 0; capacityWaitMsMax = 0; capacityTimeouts = 0;
    acquisitions = 0; acquisitionMsTotal = 0; acquisitionMsMax = 0;
    acquisitionTimeouts = 0;     // a query waited connectionTimeoutMs for a free connection and gave up
    connectionErrors = 0;        // could not get a connection for any other reason (unreachable server, auth, ...)
    idleClientErrors = 0;        // an idle connection broke (server restart, network drop)
    closeErrors = 0;
    closeFailures = 0;          // a close attempt ended without the pool being confirmed closed (rejected end(), pool still open): retried, slot stays counted
    closeTimeouts = 0;          // a close took longer than closeGuardMs: callers stopped waiting, the slot STAYS counted until the pool really ends
    forcedCloses = 0;           // shutdown closed a pool whose work had not finished within the drain time

    recordAcquire(ms: number, error: Error | null): void {
        this.acquisitions++; this.acquisitionMsTotal += ms; this.acquisitionMsMax = Math.max(this.acquisitionMsMax, ms);
        if (!error) return;
        if (/timeout exceeded when trying to connect/i.test(error.message)) this.acquisitionTimeouts++;
        else this.connectionErrors++;
    }
    recordCapacityWait(ms: number): void { this.capacityWaits++; this.capacityWaitMsTotal += ms; this.capacityWaitMsMax = Math.max(this.capacityWaitMsMax, ms); }
}

/** A pg.Pool that times every connection request. pg's own pool.query() goes through connect(), so one override covers both paths. */
export class MeteredPool extends pg.Pool {
    constructor(config: pg.PoolConfig, private readonly counters: PoolCounters) { super(config); }

    connect(...args: any[]): any {
        const started = performance.now();
        const callback = args[0];
        if (typeof callback === "function") {
            return (super.connect as any)((err: Error | undefined, client: unknown, done: unknown) => {
                this.counters.recordAcquire(performance.now() - started, err ?? null);
                callback(err, client, done);
            });
        }
        return (super.connect() as Promise<pg.PoolClient>).then(
            (client) => { this.counters.recordAcquire(performance.now() - started, null); return client; },
            (error)  => { this.counters.recordAcquire(performance.now() - started, error); throw error; },
        );
    }
}

export interface SlotHost {
    readonly counters: PoolCounters;
    now(): number;
    /** How long a caller waits for a closing pool before giving up on waiting (the slot stays counted either way). */
    readonly closeGuardMs: number;
    /** What a request waiting for a closing slot waits, and the bound it is reported against. */
    readonly capacityWaitMs: number;
    readonly maxTenantPools: number;
    /** Reserve room for one more open pool. Resolves when there is room; rejects after the capacity wait or during shutdown. */
    admit(slot: PoolSlot): Promise<void>;
    /** The pool was not created after all (connection setup failed); give the room back. */
    releaseReservation(slot: PoolSlot): void;
    /** The pool is fully closed; the room is free again. */
    poolClosed(slot: PoolSlot): void;
    /** Something just finished on this slot; a waiter may now be able to take an idle pool's place. */
    slotIdled(slot: PoolSlot): void;
}

export interface SlotConfig {
    name:    string;
    schema:  string | null;            // null = public
    bounded: boolean;                  // true: counts against maxTenantPools
    pg:      pg.PoolConfig;
}

interface Inner { pool: MeteredPool; adapter: SqlAdapter }

export class PoolSlot {
    inflight = 0;
    lastUsedAt: number;
    private inner:   Inner | null = null;
    private opening: Promise<Inner> | null = null;
    private closing: Promise<void>  | null = null;

    constructor(readonly config: SlotConfig, private readonly host: SlotHost) { this.lastUsedAt = host.now(); }

    get name(): string { return this.config.name; }
    hasPool():   boolean { return this.inner !== null; }
    isClosing(): boolean { return this.closing !== null; }
    /** Holds (or is waiting to hold) one unit of the pool bound. */
    isOpeningOrOpen(): boolean { return this.inner !== null || this.opening !== null; }

    stats(): { total: number; idle: number; waiting: number } {
        const p = this.inner?.pool;
        return { total: p?.totalCount ?? 0, idle: p?.idleCount ?? 0, waiting: p?.waitingCount ?? 0 };
    }

    /** Nothing is running, nothing is being opened or closed, no connection is checked out and nobody waits for one. */
    isIdle(): boolean {
        if (this.inflight > 0 || this.opening || this.closing) return false;
        const p = this.inner?.pool;
        return !p || (p.waitingCount === 0 && p.totalCount === p.idleCount);
    }

    private touch(): void { this.lastUsedAt = this.host.now(); }

    private async ensureInner(): Promise<Inner> {
        if (this.inner) return this.inner;
        this.opening ??= this.open().finally(() => { this.opening = null; });
        return this.opening;
    }

    private async open(): Promise<Inner> {
        if (this.closing) {                                         // never two pools for one slot: wait for the old one to REALLY close
            if (!(await this.waitFor(this.closing, this.host.capacityWaitMs))) {
                this.host.counters.capacityTimeouts++;
                throw new TenantPoolCapacityError(this.host.capacityWaitMs, this.host.maxTenantPools);
            }
        }
        if (this.config.bounded) await this.host.admit(this);       // may wait for room; throws TenantPoolCapacityError / ShuttingDown
        let pool: MeteredPool | null = null;
        try {
            pool = new MeteredPool(this.config.pg, this.host.counters);
            const adapter = await new PrismaPg(pool, {
                ...(this.config.schema ? { schema: this.config.schema } : {}),
                onPoolError: () => { this.host.counters.idleClientErrors++; },
            }).connect();
            this.inner = { pool, adapter };
            this.host.counters.poolsOpened++;
            return this.inner;
        } catch (error) {
            // A pool object that was created but never adopted must not leak sockets or timers. Its slot is released ONLY once the
            // pool is confirmed closed (same rule as detach): a close that rejects or hangs keeps the reservation counted and is retried.
            if (pool) await this.waitFor(this.beginClose(pool, null, false), this.host.closeGuardMs);
            else if (this.config.bounded) this.host.releaseReservation(this);
            throw error;
        }
    }

    /** Runs one operation with exact accounting. inflight is raised BEFORE the first await, so a check made in the same tick sees it. */
    async run<T>(operation: (adapter: SqlAdapter) => Promise<T>): Promise<T> {
        this.inflight++; this.touch();
        try {
            const { adapter } = await this.ensureInner();
            return await operation(adapter);
        } finally { this.finish(); }
    }

    /** Starts something that outlives one call (a transaction). The caller must call the returned release() exactly once, when it is over. */
    async begin(): Promise<{ adapter: SqlAdapter; release: () => void }> {
        this.inflight++; this.touch();
        let released = false;
        const release = () => { if (released) return; released = true; this.finish(); };
        try { return { adapter: (await this.ensureInner()).adapter, release }; }
        catch (error) { release(); throw error; }
    }

    private finish(): void { this.inflight--; this.touch(); this.host.slotIdled(this); }

    /**
     * Closes the pool only if it is idle. The check and the detach happen in one synchronous step: after `this.inner = null`
     * any new operation opens a fresh pool, and this one is closed in the background. Returns null when it was NOT idle.
     */
    tryClose(): Promise<void> | null {
        if (!this.inner || !this.isIdle()) return null;
        return this.detach();
    }

    /**
     * Detaches the pool and closes it in the background. The slot's reservation is released ONLY when the pool is CONFIRMED
     * closed (pool.ended): a close that is slow, hangs, or is rejected keeps counting against the bound and is retried, so a
     * replacement pool can never push the live pool count over it. Callers wait at most `guardMs` for the result.
     */
    private detach(guardMs: number = this.host.closeGuardMs): Promise<void> {
        const { pool, adapter } = this.inner!;
        this.inner = null;
        return this.waitFor(this.beginClose(pool, adapter, true), guardMs).then(() => undefined);
    }

    /** Starts closing `pool` and holds the slot until it is confirmed closed. `opened` = it was counted in poolsOpened. */
    private beginClose(pool: MeteredPool, adapter: SqlAdapter | null, opened: boolean): Promise<void> {
        this.closing = this.closeUntilConfirmed(pool, adapter).finally(() => {
            this.closing = null;
            if (opened) this.host.counters.poolsClosed++;       // counted only after confirmation
            if (this.config.bounded) this.host.poolClosed(this);
        });
        return this.closing;
    }

    /**
     * Resolves only when the pool is confirmed closed (pg sets `ended` once its last connection is gone). A rejected or
     * incomplete attempt is counted and retried every closeGuardMs; it is never treated as closed.
     */
    private async closeUntilConfirmed(pool: MeteredPool, adapter: SqlAdapter | null): Promise<void> {
        let firstAttempt = true;
        for (;;) {
            if (firstAttempt && adapter) { try { await adapter.dispose(); } catch { this.host.counters.closeErrors++; } }
            try { if (!pool.ending) await pool.end(); } catch { this.host.counters.closeErrors++; }
            if (pool.ended) return;
            this.host.counters.closeFailures++;
            firstAttempt = false;
            await new Promise<void>(resolve => { const t = setTimeout(resolve, this.host.closeGuardMs); t.unref?.(); });
        }
    }

    /** Waits for `promise` up to `ms`. Returns false when time ran out (and counts it); the promise itself keeps running. */
    private async waitFor(promise: Promise<void>, ms: number): Promise<boolean> {
        try { await withTimeout(promise, ms); return true; }
        catch { this.host.counters.closeTimeouts++; return false; }
    }

    /** Waits for running work to end (up to drainTimeoutMs), then closes the pool whether or not it ended. Used by shutdown only. */
    async shutdown(drainTimeoutMs: number): Promise<void> {
        const deadline = this.host.now() + drainTimeoutMs;
        while ((this.inflight > 0 || this.opening) && this.host.now() < deadline) await sleep(15);
        const forced = this.inflight > 0;                      // work is still running after the drain time
        if (this.opening) await this.opening.catch(() => undefined);
        if (this.closing) await this.waitFor(this.closing, this.host.closeGuardMs);
        // pool.end() lets a checked-out connection finish and then closes it. When we are forcing, do not wait long for that:
        // the pool is detached and ending, and its last connections close as soon as their query ends.
        if (this.inner) await this.detach(forced ? Math.min(2_000, this.host.closeGuardMs) : this.host.closeGuardMs);
        if (forced) this.host.counters.forcedCloses++;
    }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("pool close timed out")), ms); timer.unref?.(); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** What Prisma sees. Every method is a thin, counted delegation to the slot's current pool. */
export class ManagedAdapter implements SqlAdapter {
    readonly provider    = "postgres" as const;
    readonly adapterName = "schoolos-managed-pg";
    constructor(private readonly slot: PoolSlot, private readonly drainTimeoutMs: number) {}

    queryRaw(query: SqlQuery)         { return this.slot.run(a => a.queryRaw(query)); }
    executeRaw(query: SqlQuery)       { return this.slot.run(a => a.executeRaw(query)); }
    executeScript(script: string)     { return this.slot.run(a => a.executeScript(script)); }

    async startTransaction(isolationLevel?: IsolationLevel): Promise<SqlTransaction> {
        const { adapter, release } = await this.slot.begin();       // counted from here until commit/rollback
        try { return new ManagedTransaction(await adapter.startTransaction(isolationLevel), release); }
        catch (error) { release(); throw error; }
    }

    getConnectionInfo() { return { schemaName: this.slot.config.schema ?? undefined, supportsRelationJoins: true }; }

    /** Prisma calls this on $disconnect(). The slot stays usable: the next operation opens a new pool. */
    async dispose(): Promise<void> { await this.slot.shutdown(this.drainTimeoutMs); }
}

class ManagedTransaction implements SqlTransaction {
    readonly provider = "postgres" as const;
    readonly adapterName: string;
    createSavepoint?:     (name: string) => Promise<void>;
    rollbackToSavepoint?: (name: string) => Promise<void>;
    releaseSavepoint?:    (name: string) => Promise<void>;

    constructor(private readonly tx: SqlTransaction, private readonly release: () => void) {
        this.adapterName = tx.adapterName;
        if (tx.createSavepoint)     this.createSavepoint     = (n) => tx.createSavepoint!(n);
        if (tx.rollbackToSavepoint) this.rollbackToSavepoint = (n) => tx.rollbackToSavepoint!(n);
        if (tx.releaseSavepoint)    this.releaseSavepoint    = (n) => tx.releaseSavepoint!(n);
    }
    get options()                      { return this.tx.options; }
    queryRaw(query: SqlQuery)          { return this.tx.queryRaw(query); }
    executeRaw(query: SqlQuery)        { return this.tx.executeRaw(query); }
    async commit():   Promise<void>    { try { await this.tx.commit();   } finally { this.release(); } }
    async rollback(): Promise<void>    { try { await this.tx.rollback(); } finally { this.release(); } }
}

/** The object handed to `new PrismaClient({ adapter })`. Each (re)connect of the client gets a fresh view of the same slot. */
export const managedAdapterFactory = (slot: PoolSlot, drainTimeoutMs: number) => ({
    provider:    "postgres" as const,
    adapterName: "schoolos-managed-pg",
    connect:     async (): Promise<SqlAdapter> => new ManagedAdapter(slot, drainTimeoutMs),
});

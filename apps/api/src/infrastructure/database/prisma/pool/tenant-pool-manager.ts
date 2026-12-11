import { PoolCounters, PoolSlot, SlotHost, TenantPoolCapacityError, TenantPoolShuttingDownError, managedAdapterFactory } from "./managed-pg-adapter";
import { PoolSettings } from "./pool.settings";
import { processWorstCase } from "./connection-budget";

/*
|--------------------------------------------------------------------------
| TENANT POOL MANAGER
|
| Keeps the number of PostgreSQL pools a process can hold bounded, per school schema, without changing how callers
| use getTenantClient(). See managed-pg-adapter.ts for why the boundary is at the driver adapter.
|
| The rules, in one place:
|  1. At most `maxTenantPools` tenant pools exist at once (open, being opened, or being closed). A pool being closed
|     still counts until it is fully ended, so the bound is on real sockets, not on bookkeeping.
|  2. A pool is closed only when it is idle (nothing running, no connection checked out, nobody waiting). Never otherwise.
|  3. A request that needs a NEW pool when all slots are taken waits in a first-in-first-out queue. A slot is made
|     free by closing the least recently used idle pool. If nothing frees up within `capacityWaitMs` the request fails
|     with TenantPoolCapacityError (retryable) instead of hanging.
|  4. Idle pools are closed after `idleTtlMs`; their client objects are dropped from the cache. Cached clients are
|     also capped (softly: busy ones are never dropped).
|  5. shutdown() stops admission, lets running work finish (up to a deadline), then closes everything. Afterwards the
|     manager can be used again (tests and scripts call disconnect and then keep going).
|
| Schema isolation is unchanged: each school still has its own pool whose connections are created with
| `-c search_path="<schema>",public`. Nothing here sets search_path on a shared connection.
|--------------------------------------------------------------------------
*/
export interface ManagedClient { $disconnect(): Promise<void> }
export type AdapterFactory = ReturnType<typeof managedAdapterFactory>;

interface Entry<C> { schema: string; client: C; slot: PoolSlot }
interface Waiter   { slot: PoolSlot; since: number; resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export interface PoolMetricsSnapshot {
    takenAt: string;
    tenant: {
        /** Pools holding one unit of the bound: open + being opened + being closed. This is the number that is capped. */
        pools: number; openPools: number; closingPools: number; maxPools: number;
        cachedClients: number; maxCachedClients: number;
        /** Requests waiting for a free tenant-pool slot right now. */
        capacityWaiters: number;
        connections: { total: number; idle: number; active: number; waiting: number; maxPerPool: number; worstCase: number };
        acquisition: { count: number; avgMs: number; maxMs: number; timeouts: number; connectionErrors: number };
        counters: Omit<PoolCounters, "recordAcquire" | "recordCapacityWait">;
    };
    public: {
        open: boolean;
        connections: { total: number; idle: number; active: number; waiting: number; max: number };
        acquisition: { count: number; avgMs: number; maxMs: number; timeouts: number; connectionErrors: number };
    };
}

export class TenantPoolManager<C extends ManagedClient> implements SlotHost {
    readonly counters       = new PoolCounters();
    private readonly publicCounters = new PoolCounters();
    private readonly entries = new Map<string, Entry<C>>();       // schema -> entry, oldest use first
    private readonly live    = new Set<PoolSlot>();               // slots that hold one unit of the bound
    private waiters:  Waiter[] = [];
    private timer:    NodeJS.Timeout | null = null;
    private stopping = false;
    private publicSlot: PoolSlot | null = null;

    constructor(
        private readonly settings: PoolSettings,
        private readonly createClient: (adapter: AdapterFactory) => C,
        private readonly clock: () => number = Date.now,
    ) {}

    now(): number { return this.clock(); }
    get closeGuardMs(): number    { return this.settings.closeGuardMs; }
    get capacityWaitMs(): number  { return this.settings.capacityWaitMs; }
    get maxTenantPools(): number  { return this.settings.maxTenantPools; }

    // ───────────────────────── clients ─────────────────────────

    /** Synchronous and cheap. Returns the cached client for the schema, creating it (without opening any connection) if needed. */
    getClient(schema: string): C {
        const known = this.entries.get(schema);
        if (known) { this.entries.delete(schema); this.entries.set(schema, known); return known.client; }      // most recently used goes last

        const slot = new PoolSlot({
            name: schema, schema, bounded: true,
            pg: { connectionString: this.settings.databaseUrl, options: `-c search_path="${schema}",public`, max: this.settings.tenantPoolMax,
                  connectionTimeoutMillis: this.settings.connectionTimeoutMs, idleTimeoutMillis: this.settings.idleConnectionTimeoutMs,
                  application_name: `${this.settings.applicationName}:tenant` },
        }, this);
        const client = this.createClient(managedAdapterFactory(slot, 10_000));
        this.entries.set(schema, { schema, client, slot });
        this.startTimer();
        this.trimCache();
        return client;
    }

    /** The public-schema client: one pool, never evicted while the process runs, closed by shutdown(). */
    createPublicClient<P extends ManagedClient>(create: (adapter: AdapterFactory) => P): P {
        this.publicSlot ??= new PoolSlot({
            name: "public", schema: null, bounded: false,
            pg: { connectionString: this.settings.databaseUrl, max: this.settings.publicPoolMax,
                  connectionTimeoutMillis: this.settings.connectionTimeoutMs, idleTimeoutMillis: this.settings.idleConnectionTimeoutMs,
                  application_name: `${this.settings.applicationName}:public` },
        }, new PublicHost(this.publicCounters, this.clock, this.settings));
        return create(managedAdapterFactory(this.publicSlot, 10_000));
    }

    // ───────────────────────── capacity ─────────────────────────

    admit(slot: PoolSlot): Promise<void> {
        if (this.stopping) return Promise.reject(new TenantPoolShuttingDownError());
        if (this.live.size < this.settings.maxTenantPools && this.waiters.length === 0) { this.live.add(slot); return Promise.resolve(); }
        return new Promise<void>((resolve, reject) => {
            const waiter: Waiter = {
                slot, since: this.now(), resolve, reject,
                timer: setTimeout(() => {
                    this.waiters = this.waiters.filter(w => w !== waiter);
                    this.counters.capacityTimeouts++;
                    reject(new TenantPoolCapacityError(this.settings.capacityWaitMs, this.settings.maxTenantPools));
                }, this.settings.capacityWaitMs),
            };
            waiter.timer.unref?.();
            this.waiters.push(waiter);
            this.makeRoom();
        });
    }

    releaseReservation(slot: PoolSlot): void { this.live.delete(slot); this.dispatch(); }
    poolClosed(slot: PoolSlot):          void { this.live.delete(slot); this.dispatch(); }
    slotIdled(): void { if (this.waiters.length > 0) this.makeRoom(); }

    /** Hands freed slots to waiters in arrival order; if there are still waiters, tries to free another slot. */
    private dispatch(): void {
        while (this.waiters.length > 0 && this.live.size < this.settings.maxTenantPools) {
            const waiter = this.waiters.shift()!;
            clearTimeout(waiter.timer);
            this.live.add(waiter.slot);
            this.counters.recordCapacityWait(this.now() - waiter.since);
            waiter.resolve();
        }
        if (this.waiters.length > 0) this.makeRoom();
    }

    /** Closes the least recently used pool that is idle. Busy pools are never candidates. */
    private makeRoom(): void {
        let victim: PoolSlot | null = null;
        for (const slot of this.live) {
            if (!slot.hasPool() || !slot.isIdle()) continue;
            if (!victim || slot.lastUsedAt < victim.lastUsedAt) victim = slot;
        }
        if (victim && victim.tryClose()) this.counters.capacityEvictions++;
    }

    // ───────────────────────── idle eviction ─────────────────────────

    private startTimer(): void {
        if (this.timer || this.stopping) return;
        this.timer = setInterval(() => this.sweep(), this.settings.sweepIntervalMs);
        this.timer.unref?.();                        // an idle manager must never keep the process alive
    }

    /** Public so tests can run it on demand. Closes pools idle past the TTL, then drops their clients on a later pass. */
    sweep(): void {
        const now = this.now();
        for (const entry of [...this.entries.values()]) {
            const slot = entry.slot;
            if (!slot.isIdle() || now - slot.lastUsedAt < this.settings.idleTtlMs) continue;
            if (slot.hasPool()) { if (slot.tryClose()) this.counters.idleEvictions++; }
            else this.dropEntry(entry);
        }
        // A client that was dropped from the cache but is still held by a caller can reopen its pool. That pool is no longer
        // reachable through `entries`, yet it still holds one unit of the bound: close it when idle past the TTL as well.
        const cached = new Set<PoolSlot>([...this.entries.values()].map(e => e.slot));
        for (const slot of [...this.live]) {
            if (cached.has(slot) || !slot.hasPool() || !slot.isIdle() || now - slot.lastUsedAt < this.settings.idleTtlMs) continue;
            if (slot.tryClose()) this.counters.idleEvictions++;
        }
    }

    private trimCache(): void {
        if (this.entries.size <= this.settings.maxCachedClients) return;
        for (const entry of [...this.entries.values()]) {                    // oldest first
            if (this.entries.size <= this.settings.maxCachedClients) break;
            if (!entry.slot.isIdle()) continue;                              // never touch a busy one
            if (entry.slot.hasPool()) { if (entry.slot.tryClose()) this.counters.idleEvictions++; }
            else this.dropEntry(entry);
        }
    }

    private dropEntry(entry: Entry<C>): void {
        if (this.entries.get(entry.schema) !== entry) return;
        this.entries.delete(entry.schema);
        this.counters.clientsDropped++;
        // No $disconnect() on purpose: the client owns no connection (its pool is already closed). Anything still holding it
        // keeps working, because the next operation opens a pool through admission. Unreferenced, it is garbage collected.
    }

    // ───────────────────────── shutdown ─────────────────────────

    /**
     * Stops admitting new pools, lets running work finish (up to drainTimeoutMs in total), then closes every pool of this
     * manager (including pools reopened by stale clients). The manager is usable again afterwards.
     */
    async shutdown(options: { drainTimeoutMs?: number } = {}): Promise<void> {
        const drainTimeoutMs = options.drainTimeoutMs ?? 10_000;
        this.stopping = true;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        for (const waiter of this.waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(new TenantPoolShuttingDownError()); }
        try {
            const deadline = this.now() + drainTimeoutMs;
            const slots = new Set<PoolSlot>([...this.entries.values()].map(e => e.slot));
            for (const slot of this.live) slots.add(slot);
            this.entries.clear();
            await forEachLimit([...slots], 4, slot => slot.shutdown(Math.max(0, deadline - this.now())));
            if (this.publicSlot) await this.publicSlot.shutdown(Math.max(0, deadline - this.now()));
        } finally { this.stopping = false; }
    }

    // ───────────────────────── metrics ─────────────────────────

    snapshot(): PoolMetricsSnapshot {
        let open = 0, closing = 0, total = 0, idle = 0, waiting = 0;
        for (const slot of this.live) {
            if (slot.hasPool()) open++;
            if (slot.isClosing()) closing++;
            const s = slot.stats(); total += s.total; idle += s.idle; waiting += s.waiting;
        }
        const ps = this.publicSlot?.stats() ?? { total: 0, idle: 0, waiting: 0 };
        const { recordAcquire: _a, recordCapacityWait: _b, ...plain } = this.counters;
        return {
            takenAt: new Date(this.now()).toISOString(),
            tenant: {
                pools: this.live.size, openPools: open, closingPools: closing, maxPools: this.settings.maxTenantPools,
                cachedClients: this.entries.size, maxCachedClients: this.settings.maxCachedClients,
                capacityWaiters: this.waiters.length,
                connections: { total, idle, active: total - idle, waiting, maxPerPool: this.settings.tenantPoolMax,
                               worstCase: this.settings.maxTenantPools * this.settings.tenantPoolMax },
                acquisition: acquisitionOf(this.counters),
                counters: plain as PoolMetricsSnapshot["tenant"]["counters"],
            },
            public: {
                open: this.publicSlot?.hasPool() ?? false,
                connections: { total: ps.total, idle: ps.idle, active: ps.total - ps.idle, waiting: ps.waiting, max: this.settings.publicPoolMax },
                acquisition: acquisitionOf(this.publicCounters),
            },
        };
    }

    /** What this process can hold at most: public pool + maxTenantPools x tenantPoolMax. The number to budget (see connection-budget.ts). */
    worstCaseConnections(): number {
        return processWorstCase({ publicPoolMax: this.settings.publicPoolMax, maxTenantPools: this.settings.maxTenantPools, tenantPoolMax: this.settings.tenantPoolMax, extraConnections: this.settings.extraConnections });
    }
}

const acquisitionOf = (c: PoolCounters) => ({
    count: c.acquisitions, avgMs: c.acquisitions ? c.acquisitionMsTotal / c.acquisitions : 0, maxMs: c.acquisitionMsMax,
    timeouts: c.acquisitionTimeouts, connectionErrors: c.connectionErrors,
});

/** The public pool is not part of the tenant bound: admission is immediate and nothing evicts it. */
class PublicHost implements SlotHost {
    constructor(readonly counters: PoolCounters, private readonly clock: () => number, private readonly settings: PoolSettings) {}
    now() { return this.clock(); }
    get closeGuardMs()   { return this.settings.closeGuardMs; }
    get capacityWaitMs() { return this.settings.capacityWaitMs; }
    get maxTenantPools() { return this.settings.maxTenantPools; }
    admit(): Promise<void> { return Promise.resolve(); }
    releaseReservation(): void {}
    poolClosed(): void {}
    slotIdled(): void {}
}

/** Runs fn over items with at most `limit` in progress at a time (never an unbounded Promise.all). */
async function forEachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async () => { while (next < items.length) { const item = items[next++]; await fn(item).catch(() => undefined); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/*
|--------------------------------------------------------------------------
| SWEEP GATE (R0.6)
| One process-wide limit on how many SCHOOLS the all-school sweeps (automation, audit-outbox, ledger-integrity) work on
| at the same time, no matter how many sweeps overlap. First come, first served; a finished school hands its slot straight
| to the next waiter, so the number of running schools can never exceed `capacity`.
|
| The hard limit on database connections is R0.5's (maxTenantPools x pool size). This gate is the fairness rule on top of it:
| the sweeps may hold at most a fixed share of those tenant pools (see sweep-settings.ts), so they cannot starve the other
| jobs that also need a tenant pool.
|
| ONE-AT-A-TIME FALLBACK (backpressure). When the database stays squeezed after the bounded wait, a sweep asks the gate to
| let only ONE school run at a time (`enterFallback(owner)`), and gives that back when the squeeze is over (`leaveFallback(owner)`).
| The gate is shared by every sweep in the process, so while ANY sweep holds the fallback, ALL sweeps together run at most one
| school. This only ever LOWERS the limit below `capacity`: it never raises it, and it changes no pool size or worker setting.
| Schools already running are not interrupted; no new one starts until fewer than the (reduced) limit are running.
|--------------------------------------------------------------------------
*/
export class SweepGate {
    private active = 0;
    private peak = 0;
    private readonly waiters: Array<() => void> = [];
    private readonly fallbackOwners = new Set<object>();

    constructor(readonly capacity: number) {
        if (!Number.isInteger(capacity) || capacity < 1) throw new Error(`SweepGate capacity must be a whole number of at least 1 (got ${capacity}).`);
    }

    /** Runs `fn` when a slot is free. The slot is always given back, even if `fn` throws. */
    async run<T>(fn: () => Promise<T>): Promise<T> {
        await this.acquire();
        try { return await fn(); } finally { this.release(); }
    }

    /** How many schools may run right now: `capacity`, or 1 while any sweep holds the fallback. */
    get limit(): number { return this.fallbackOwners.size > 0 ? 1 : this.capacity; }

    /** True while at least one sweep has asked for one-school-at-a-time. */
    get inFallback(): boolean { return this.fallbackOwners.size > 0; }

    /** `owner` asks for one school at a time. Safe to call again; returns true only the first time for this owner. */
    enterFallback(owner: object): boolean {
        if (this.fallbackOwners.has(owner)) return false;
        this.fallbackOwners.add(owner);
        return true;
    }

    /** `owner` gives the fallback back. Full capacity returns once NO owner holds it, and waiting schools start at once. */
    leaveFallback(owner: object): void {
        if (this.fallbackOwners.delete(owner)) this.drain();
    }

    snapshot(): { capacity: number; active: number; waiting: number; peak: number } {
        return { capacity: this.capacity, active: this.active, waiting: this.waiters.length, peak: this.peak };
    }

    private acquire(): Promise<void> {
        if (this.active < this.limit) { this.active++; if (this.active > this.peak) this.peak = this.active; return Promise.resolve(); }
        return new Promise<void>(resolve => this.waiters.push(resolve));
    }

    private release(): void {
        this.active--;
        this.drain();
    }

    /** Starts waiting schools while there is room under the CURRENT limit (so a freed slot goes straight to the next waiter, and a lowered limit is respected). */
    private drain(): void {
        while (this.waiters.length > 0 && this.active < this.limit) {
            this.active++; if (this.active > this.peak) this.peak = this.active;
            this.waiters.shift()!();
        }
    }
}

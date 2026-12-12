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
|--------------------------------------------------------------------------
*/
export class SweepGate {
    private active = 0;
    private peak = 0;
    private readonly waiters: Array<() => void> = [];

    constructor(readonly capacity: number) {
        if (!Number.isInteger(capacity) || capacity < 1) throw new Error(`SweepGate capacity must be a whole number of at least 1 (got ${capacity}).`);
    }

    /** Runs `fn` when a slot is free. The slot is always given back, even if `fn` throws. */
    async run<T>(fn: () => Promise<T>): Promise<T> {
        await this.acquire();
        try { return await fn(); } finally { this.release(); }
    }

    snapshot(): { capacity: number; active: number; waiting: number; peak: number } {
        return { capacity: this.capacity, active: this.active, waiting: this.waiters.length, peak: this.peak };
    }

    private acquire(): Promise<void> {
        if (this.active < this.capacity) { this.active++; if (this.active > this.peak) this.peak = this.active; return Promise.resolve(); }
        return new Promise<void>(resolve => this.waiters.push(resolve));
    }

    private release(): void {
        const next = this.waiters.shift();
        if (next) next();            // the slot moves to the next waiter: `active` is unchanged, so it can never exceed `capacity`
        else this.active--;
    }
}

import { env } from "../../../config/env";
import { getDatabasePoolMetrics } from "../../database/prisma/prisma.client";
import { SweepGate } from "./sweep-gate";

/*
|--------------------------------------------------------------------------
| SWEEP SETTINGS (R0.6)
| How many schools the sweeps may work on at once, and how many schools are read per page. Derived from the R0.5 limits:
|
|   hard ceiling   maxTenantPools           (R0.5, per process; the worker manifest sets 16)
|   sweep ceiling  floor(maxTenantPools / 2) the sweeps may use AT MOST HALF of the tenant pools, leaving the other half for
|                                            the other jobs (the worker can run 18 jobs at once in total)
|   default        4                          a quarter of the manifest's 16 pools
|
| These are stated policy values, not measured optima. Nothing here changes any pool size, pool count, worker concurrency or
| cadence: the pool manager still enforces the real connection bound whatever these say.
|--------------------------------------------------------------------------
*/
export const DEFAULT_SWEEP_TENANT_CONCURRENCY = 4;
export const DEFAULT_SWEEP_PAGE_SIZE = 50;
export const MAX_SWEEP_PAGE_SIZE = 500;

export const maxSweepConcurrency = (maxTenantPools: number): number => Math.max(1, Math.floor(maxTenantPools / 2));

export interface SweepSettings { tenantConcurrency: number; pageSize: number }

export function resolveSweepSettings(input: { tenantConcurrency: number; pageSize: number; maxTenantPools: number }): SweepSettings {
    const { tenantConcurrency, pageSize, maxTenantPools } = input;
    if (!Number.isInteger(tenantConcurrency) || tenantConcurrency < 1) throw new Error(`WORKER_SWEEP_TENANT_CONCURRENCY must be a whole number of at least 1 (got ${tenantConcurrency}).`);
    const ceiling = maxSweepConcurrency(maxTenantPools);
    if (tenantConcurrency > ceiling) {
        throw new Error(`WORKER_SWEEP_TENANT_CONCURRENCY is ${tenantConcurrency} but the sweeps may use at most half of the ${maxTenantPools} tenant pools (${ceiling}), so the other jobs keep the rest. Lower it, or raise DB_TENANT_POOL_MAX_TENANTS only after updating the connection budget.`);
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_SWEEP_PAGE_SIZE) throw new Error(`WORKER_SWEEP_PAGE_SIZE must be a whole number from 1 to ${MAX_SWEEP_PAGE_SIZE} (got ${pageSize}).`);
    return { tenantConcurrency, pageSize };
}

let current: { settings: SweepSettings; gate: SweepGate } | undefined;

/** Reads the environment once, validates it against the live pool limit, and returns the shared settings and gate. Throws on bad values (called at worker start-up). */
export function getSweepRuntime(): { settings: SweepSettings; gate: SweepGate } {
    if (!current) {
        const settings = resolveSweepSettings({ tenantConcurrency: env.sweep.tenantConcurrency, pageSize: env.sweep.pageSize, maxTenantPools: getDatabasePoolMetrics().tenant.maxPools });
        current = { settings, gate: new SweepGate(settings.tenantConcurrency) };
    }
    return current;
}

/** Fills in the shared gate and page size for a caller that did not pass its own. */
export function sweepDefaults(control: { gate?: SweepGate; pageSize?: number } = {}): { gate: SweepGate; pageSize: number } {
    if (control.gate && control.pageSize) return { gate: control.gate, pageSize: control.pageSize };
    const rt = getSweepRuntime();
    return { gate: control.gate ?? rt.gate, pageSize: control.pageSize ?? rt.settings.pageSize };
}

/** Tests only: forget the cached runtime. */
export const resetSweepRuntimeForTests = (): void => { current = undefined; };

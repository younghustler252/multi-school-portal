import { prisma, tenantPoolManager, withTenantTransaction } from "../../../infrastructure/database/prisma/prisma.client";
import type { PoolPressureProbe } from "./tenant-aggregation.ports";
import type { TenantAggregationConfig } from "./tenant-aggregation.types";
import { TenantAggregator } from "./tenant-aggregator";
import { PrismaTenantPopulationSource, type SchoolPopulationDb } from "./prisma-tenant-population.source";
import { PrismaTenantReadRunner } from "./prisma-tenant-read.runner";

/** Pressure comes from the process's real tenant pools (the same numbers /health exposes, aggregate only). */
export const tenantPoolPressureProbe: PoolPressureProbe = {
    get maxTenantPools() { return tenantPoolManager.maxTenantPools; },
    sample() {
        const t = tenantPoolManager.snapshot().tenant;
        return { capacityWaiters: t.capacityWaiters, connectionsWaiting: t.connections.waiting };
    },
};

/**
 * The production composition: platform School table -> per-school read-only transactions on the managed tenant pools.
 * S2 ships NO caller of this: there is no endpoint and no container registration (S5 wires it, behind its own gates).
 * Tests and the evidence harness call it against a disposable test database only.
 */
export function createTenantAggregator(config: Partial<TenantAggregationConfig> = {}): TenantAggregator {
    return new TenantAggregator({
        population: new PrismaTenantPopulationSource(prisma as unknown as SchoolPopulationDb),
        runner:     new PrismaTenantReadRunner((fn, options) => withTenantTransaction(fn, options)),
        pressure:   tenantPoolPressureProbe,
        config,
    });
}

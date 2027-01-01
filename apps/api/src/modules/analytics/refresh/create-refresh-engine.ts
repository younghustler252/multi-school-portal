import { prisma, withTenantTransaction } from "../../../infrastructure/database/prisma/prisma.client";
import { PrismaTenantPopulationSource } from "../tenant-aggregation/prisma-tenant-population.source";
import { PrismaTenantReadRunner } from "../tenant-aggregation/prisma-tenant-read.runner";
import { tenantPoolPressureProbe } from "../tenant-aggregation/create-tenant-aggregator";
import { PrismaReadModelStore } from "./read-model.store";
import { PrismaSchoolMetricsReader } from "./prisma-school-metrics.reader";
import { DEFAULT_REFRESH_LIMITS, type RefreshLimits } from "./refresh.config";
import type { RefreshEngineDeps } from "./refresh-engine";
import type { RefreshSignals } from "./refresh.signals";
import type { RunControl } from "./refresh.ports";

/** The production composition: existing public + tenant pools, K = 1, no new connection or pool. Called only by the existing BullMQ worker. */
export function createRefreshEngineDeps(control: RunControl, signals: RefreshSignals, limits: RefreshLimits = DEFAULT_REFRESH_LIMITS): RefreshEngineDeps {
    return {
        store: new PrismaReadModelStore(prisma),
        population: new PrismaTenantPopulationSource((fn, options) => prisma.$transaction(fn, options)),
        reader: new PrismaSchoolMetricsReader(new PrismaTenantReadRunner((fn, options) => withTenantTransaction(fn, options))),
        pressure: tenantPoolPressureProbe,
        control, signals, limits,
    };
}

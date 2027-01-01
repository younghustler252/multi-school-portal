// R5.2 S6.1: the ONLY place that touches the read-model Prisma delegates. Persistence access only: no refresh, read or serving logic.
//
// Import boundary (owner decision A2, enforced by tests/analytics/read-model-import-boundary.test.ts): only the designated S6 refresh
// module (modules/analytics/refresh/**, S6.3) and platform-read module (modules/analytics/platform-read/**, S6.4) may import this
// directory. School-realm routes, tenant analytics exports and unrelated platform modules must not.
import type { PrismaClient } from "../../../generated/public/client";

export function readModelStore(client: PrismaClient) {
    return {
        metrics: client.analyticsSchoolMetric,
        runs: client.analyticsRefreshRun,
    };
}
export type ReadModelStore = ReturnType<typeof readModelStore>;

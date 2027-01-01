import { TenantReadFailure } from "./tenant-aggregation.errors";
import { classifyTenantError } from "./classify-tenant-error";

/*
| A PLATFORM (public database) read with a DATABASE-SIDE time budget: the same mechanism as the per-school runner.
| One read-only transaction; SET TRANSACTION READ ONLY first; then set_config('statement_timeout', <left ms>, true), which lasts until
| COMMIT/ROLLBACK. PostgreSQL cancels the statement itself. The public client uses the same ManagedAdapter transaction path as the
| tenant clients (tenant-pool-manager.createPublicClient -> managedAdapterFactory), and tests/analytics/tenant-aggregation.db.test.ts
| proves the cancellation against the real public pool. No Promise.race, and no unbounded fallback: with < 1 ms left nothing is sent.
*/
export interface PlatformReadTx {
    $executeRawUnsafe(sql: string): Promise<unknown>;
    $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
}
export type PlatformTransactionRunner = <T>(fn: (tx: any) => Promise<T>, options: { maxWait: number; timeout: number }) => Promise<T>;

/** Client-side transaction timeout is only a backstop, this long AFTER the database timeout. */
const CLIENT_TIMEOUT_SLACK_MS = 1_000;

export async function runBoundedPlatformRead<Tx extends PlatformReadTx, T>(
    transaction: PlatformTransactionRunner, limits: { timeoutMs: number }, read: (tx: Tx) => Promise<T>, clock: () => number = Date.now,
): Promise<T> {
    const budget = Math.floor(limits.timeoutMs);
    if (!(budget >= 1)) throw new TenantReadFailure("timeout");
    const startedAt = clock();
    try {
        return await transaction(async (tx: Tx) => {
            const left = budget - (clock() - startedAt);                  // time spent waiting for a connection comes out of the same budget
            if (left < 1) throw new TenantReadFailure("timeout");
            await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");      // constant text; first statement
            await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(Math.floor(left))}, true)`;
            return read(tx);
        }, { maxWait: budget, timeout: budget + CLIENT_TIMEOUT_SLACK_MS });
    } catch (error) {
        throw error instanceof TenantReadFailure ? error : new TenantReadFailure(classifyTenantError(error), error);
    }
}

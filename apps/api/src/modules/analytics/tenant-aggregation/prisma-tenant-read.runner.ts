import { isValidSchemaName } from "../../../shared/utils/schema-name";
import { TenantContext, type TenantTransactionClient } from "../../../infrastructure/database/prisma/tenant.context";
import type { TenantCandidate, TenantReadLimits, TenantReadRunner } from "./tenant-aggregation.ports";
import type { TenantReadSession, TenantReadSpec } from "./tenant-aggregation.types";
import { TenantReadFailure } from "./tenant-aggregation.errors";
import { classifyTenantError } from "./classify-tenant-error";

/*
|--------------------------------------------------------------------------
| PRISMA TENANT READ RUNNER: reads ONE school inside ONE read-only transaction with a database-side timeout.
|
| What it relies on, and where that is verified (docs/backend/evidence/r5.2.2-adapter-verification.md):
|  - `withTenantTransaction` opens `$transaction` on the school's own pool (search_path fixed per connection).
|    @prisma/adapter-pg runs only `BEGIN` (then an optional isolation SET) before the callback, so
|    `SET TRANSACTION READ ONLY` as the FIRST statement is legal.
|  - `set_config('statement_timeout', '<ms>', true)` is the parameterised form of `SET LOCAL statement_timeout`: it lasts
|    until COMMIT/ROLLBACK, which Prisma's TransactionManager sends through the adapter before the connection is released,
|    so the setting cannot leak onto another request's pooled connection (the DB tests assert this).
|  - PostgreSQL cancels the running statement itself (SQLSTATE 57014). Nothing here uses Promise.race as cancellation.
|
| The schema name comes from a School record (never from a request) and is checked with the existing
| ^[a-z][a-z0-9_]*$ rule before the tenant context is entered. No SQL here contains a schema name.
|--------------------------------------------------------------------------
*/
export type TenantTransactionRunner = <T>(
    fn: (tx: TenantTransactionClient) => Promise<T>,
    options: { maxWait: number; timeout: number },
) => Promise<T>;

/** Extra time the client-side transaction timeout gets beyond the school's budget, so the DATABASE timeout always fires first. */
const CLIENT_TIMEOUT_SLACK_MS = 1_000;

export class PrismaTenantReadRunner implements TenantReadRunner {
    constructor(private readonly transaction: TenantTransactionRunner, private readonly clock: () => number = Date.now) {}

    async read<K extends string>(candidate: TenantCandidate, spec: TenantReadSpec<K>, limits: TenantReadLimits): Promise<Record<K, number>> {
        const schema = candidate.schemaName;
        if (!schema || !isValidSchemaName(schema)) throw new TenantReadFailure("schema_error");

        const schoolDeadline = Math.min(this.clock() + limits.perSchoolTimeoutMs, limits.deadlineAt);
        const remaining = () => schoolDeadline - this.clock();
        if (remaining() < 1) throw new TenantReadFailure("timeout");

        try {
            return await TenantContext.run({ tenantSchema: schema, schoolId: candidate.id }, () =>
                this.transaction(async (tx) => {
                    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");        // constant text; must be the first statement

                    const session: TenantReadSession = {
                        run: async (statement) => {
                            const ms = Math.floor(remaining());
                            if (ms < 1) throw new TenantReadFailure("timeout");     // out of budget: do not even send the statement
                            await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(ms)}, true)`;
                            return statement(tx);
                        },
                    };
                    return spec.read(session);
                }, { maxWait: Math.max(1, Math.floor(remaining())), timeout: Math.max(1, Math.floor(remaining())) + CLIENT_TIMEOUT_SLACK_MS }),
            );
        } catch (error) {
            throw error instanceof TenantReadFailure ? error : new TenantReadFailure(classifyTenantError(error), error);
        }
    }
}

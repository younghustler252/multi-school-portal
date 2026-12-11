import { isValidSchemaName } from "../../../shared/utils/schema-name";
// infrastructure/database/prisma/prisma.client.ts
import { env } from "../../../config/env";
import { PrismaClient as PublicPrismaClient } from "../../../generated/public/client";
import { PrismaClient as TenantPrismaClient } from "../../../generated/tenant/client";
import type { Prisma as TenantPrisma } from "../../../generated/tenant";
import { TenantContext, TenantTransactionClient } from "./tenant.context";
import { TenantPoolManager } from "./pool/tenant-pool-manager";
import { resolvePoolSettings } from "./pool/pool.settings";

const databaseUrl = env.DATABASE_URL;
if (!databaseUrl) {
    throw new Error("🚨 FATAL: DATABASE_URL environment variable is missing inside your .env configuration file.");
}

/*
|--------------------------------------------------------------------------
| CONNECTION POOLS (bounded; see docs/backend/DATABASE_CONNECTIONS.md)
|--------------------------------------------------------------------------
| PUBLIC client (School, User, Plan, Subscription, AuditLog, ...): one pool (max 20), resolves against the
| database's default "public" schema.
|
| TENANT clients: one per school schema, each with its OWN pool whose connections are created with
| `-c search_path="<schema>",public` (schema isolation is by connection, never by switching search_path on a
| shared connection). At most `maxTenantPools` tenant pools exist per process; idle ones are closed; the Prisma
| client objects are cheap and stable, so getTenantClient() stays synchronous. Why that is safe:
| pool/managed-pg-adapter.ts.
*/
const poolSettings = resolvePoolSettings({ databaseUrl, ...env.databasePool });

export const tenantPoolManager = new TenantPoolManager<TenantPrismaClient>(
    poolSettings,
    (adapter) => new TenantPrismaClient({ adapter }),
);
export const prisma = tenantPoolManager.createPublicClient((adapter) => new PublicPrismaClient({ adapter }));

if (env.NODE_ENV !== "test") {
    console.log(
        `🗄️  Database pools: public max ${poolSettings.publicPoolMax}, up to ${poolSettings.maxTenantPools} tenant pools x ${poolSettings.tenantPoolMax} ` +
        `= at most ${tenantPoolManager.worstCaseConnections()} connections from this process (budget it across replicas and workers).`,
    );
}

/** Pool counts, connections, acquisition waits and errors. Aggregate numbers only (no school names). */
export const getDatabasePoolMetrics = () => tenantPoolManager.snapshot();

/*
|--------------------------------------------------------------------------
| TRANSACTION-AWARE TENANT CLIENT
| Inside withTenantTransaction (below) getTenantClient() returns the open transaction instead of the plain
| client, so repositories that call getTenantClient() on every query (all of them do) join the transaction
| with no change. The object returned there is the transaction client wrapped in one small shim: it has no
| $connect / $disconnect, and a $transaction call made inside it simply runs inside the transaction already
| open (so existing code that opens its own transaction keeps working when called from a bigger one).
|--------------------------------------------------------------------------
*/
const wrappedTransactions = new WeakMap<object, TenantPrismaClient>();

const asTransactionalClient = (tx: TenantTransactionClient): TenantPrismaClient => {
    const known = wrappedTransactions.get(tx);
    if (known) return known;

    const wrapped = new Proxy(tx as object, {
        get(target, prop) {
            if (prop === "$transaction") {
                return async (arg: unknown) => {
                    if (typeof arg === "function") return (arg as (client: unknown) => unknown)(tx);
                    const results: unknown[] = [];
                    for (const query of arg as PromiseLike<unknown>[]) results.push(await query);
                    return results;
                };
            }
            const value = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
        },
    }) as unknown as TenantPrismaClient;

    wrappedTransactions.set(tx, wrapped);
    return wrapped;
};

export const getTenantClient = (): TenantPrismaClient => {
    // Inside withTenantTransaction: use the open transaction
    const openTransaction = TenantContext.getTransaction();
    if (openTransaction) return asTransactionalClient(openTransaction);

    const schema = TenantContext.getSchema();

    if (schema === "public") {
        throw new Error(
            "getTenantClient() was called outside a school tenant context. " +
            "Use the `prisma` (public) client instead, or ensure this route " +
            "sits behind requireTenant middleware."
        );
    }

    if (!isValidSchemaName(schema)) {
        throw new Error(`Invalid tenant schema name: ${schema}`);
    }

    return tenantPoolManager.getClient(schema);
};

/*
|--------------------------------------------------------------------------
| withTenantTransaction
| Runs fn inside ONE database transaction on the current school's schema. If fn throws, everything it wrote
| is rolled back; if it returns, everything is saved together. Finance uses it so a payment and its
| journal are saved together or not at all.
|
|   const payment = await withTenantTransaction(async () => {
|       const payment = await paymentRepository.create(...);     // repositories join automatically
|       await postingService.post(...);
|       return payment;
|   });
|
| Rules:
|  - Calling it inside another withTenantTransaction joins that one (no second transaction, no nesting error).
|  - Keep it short. It holds one of the school's database connections (5 per tenant pool) until it ends.
|  - Do NOT send emails, SMS, queue jobs or call Paystack inside it: those cannot be rolled back. Do them
|    after it returns.
|  - Do not start work inside it that you do not await (fire and forget): when the transaction ends, that
|    work would hit a closed transaction.
|  - Defaults: wait up to 5 s for a connection and run up to 20 s (Prisma's own defaults are 2 s and 5 s).
|--------------------------------------------------------------------------
*/
export interface TenantTransactionOptions {
    maxWait?:        number;
    timeout?:        number;
    isolationLevel?: TenantPrisma.TransactionIsolationLevel;
}

export const withTenantTransaction = async <T>(
    fn:      (tx: TenantTransactionClient) => Promise<T>,
    options: TenantTransactionOptions = {},
): Promise<T> => {
    const context = TenantContext.get();            // throws outside a school context, like getTenantClient()

    if (context.tx) return fn(context.tx);          // already inside one: join it

    const client = getTenantClient();               // no transaction open here, so this is the real client

    return client.$transaction(
        (tx) => TenantContext.run({ ...context, tx }, () => fn(tx)),
        {
            maxWait: options.maxWait ?? 5_000,
            timeout: options.timeout ?? 20_000,
            ...(options.isolationLevel && { isolationLevel: options.isolationLevel }),
        },
    );
};

/*
|--------------------------------------------------------------------------
| DISCONNECT
|--------------------------------------------------------------------------
*/
/**
 * Lets running queries finish (up to drainTimeoutMs, default 10 s), then closes every pool this process holds: the public
 * pool and all tenant pools. Safe to call more than once, and the clients can be used again afterwards (the next query opens a pool).
 */
export const disconnectPrisma = async (options: { drainTimeoutMs?: number } = {}): Promise<void> => {
    await tenantPoolManager.shutdown(options);
    await prisma.$disconnect();
};

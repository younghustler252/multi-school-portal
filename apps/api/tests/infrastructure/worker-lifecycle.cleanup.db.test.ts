/* R0.7 — shutdown closes the REAL Redis connection and the REAL PostgreSQL pools (disconnectPrisma), verified from the servers' side:
   CLIENT LIST on Redis and pg_stat_activity on PostgreSQL. Needs TEST_DATABASE_URL and Redis (both provided in CI). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";

const APP = `r07-cleanup-${process.pid}-${Date.now() % 100000}`;
process.env.DB_APPLICATION_NAME = APP;
const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = parseInt(process.env.REDIS_PORT ?? "6379", 10);
const CLIENT_NAME = `r07-cleanup-${process.pid}`;

describe("shutdown closes the real Redis connection and the real database pools", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let admin: Pool; let observer: Redis;
    before(async () => {
        admin = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        observer = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null });
        observer.on("error", () => {});
    });
    after(async () => { await admin.end(); observer.disconnect(); });

    const pgConnections = async () => (await admin.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE application_name LIKE $1`, [`${APP}:%`])).rows[0].n as number;
    const redisConnections = async () => ((await observer.client("LIST")) as string).split("\n").filter(l => l.includes(`name=${CLIENT_NAME}`)).length;
    const waitForZero = async (fn: () => Promise<number>) => { const end = Date.now() + 5_000; while (await fn() !== 0 && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return fn(); };

    it("after shutdown: no PostgreSQL connection and no Redis connection of this process remains, the databases were closed AFTER the running job, and the exit code is 0", async () => {
        const { JobResourceRegistry } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        const { WorkerLifecycle, closeSharedRedis } = await import("../../src/infrastructure/jobs/lifecycle/worker-lifecycle");
        const { disconnectPrisma, prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");

        const connection = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null, connectionName: CLIENT_NAME });
        connection.on("error", () => {});
        const registry = new JobResourceRegistry();
        const order: string[] = [];
        const exits: number[] = [];
        const lifecycle = new WorkerLifecycle({
            registry,
            closeRedis: async () => { order.push("redis"); await closeSharedRedis(connection as any); },
            disconnectRedisNow: () => connection.disconnect(),
            disconnectDatabase: async (o) => { order.push("prisma"); await disconnectPrisma(o); },
            flushTelemetry: async () => { order.push("sentry"); },
            exit: (c) => { exits.push(c); },
            log: { info: () => {}, warn: () => {}, error: () => {} },
        }, { shutdownTimeoutMs: 6_000, drainTimeoutMs: 2_000, startupTimeoutMs: 5_000 });

        const queue = registry.createQueue("cleanup-q", { connection: connection as any, prefix: `r07c-${process.pid}` });
        registry.createWorker("cleanup-q", async () => {
            await prisma.$queryRawUnsafe(`SELECT 1`);               // the job really uses the database and Redis while shutdown is waiting for it
            await new Promise(r => setTimeout(r, 300));
            await prisma.$queryRawUnsafe(`SELECT 2`);
            order.push("job-done");
        }, { connection: connection as any, prefix: `r07c-${process.pid}` }).on("error", () => {});
        await registry.waitUntilWorkersReady();
        await queue.add("go", {});
        const end = Date.now() + 5_000;
        while (registry.activeJobs().length === 0 && Date.now() < end) await new Promise(r => setTimeout(r, 20));
        assert.equal(registry.activeJobs().length, 1);
        assert.ok(await pgConnections() >= 1, "the job opened a database connection");
        assert.ok(await redisConnections() >= 1, "this process holds Redis connections");

        const result = await lifecycle.shutdown("SIGTERM");

        assert.equal(result.exitCode, 0); assert.deepEqual(exits, [0]);
        assert.deepEqual(order, ["job-done", "redis", "prisma", "sentry"], "nothing was closed while the job was still using it");
        assert.equal(await waitForZero(pgConnections), 0, "no PostgreSQL connection of this process survives shutdown");
        assert.equal(await waitForZero(redisConnections), 0, "no Redis connection of this process (shared + every worker's blocking connection) survives shutdown");
        const keys = await observer.keys(`r07c-${process.pid}:*`); if (keys.length) await observer.del(...keys);
    });
});

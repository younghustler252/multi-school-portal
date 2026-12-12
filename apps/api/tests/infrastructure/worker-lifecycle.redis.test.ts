/* R0.7 — the registry and the lifecycle coordinator against REAL BullMQ and a REAL Redis.
   Proves: every registered worker and queue is closed, recurring scheduler definitions survive, running jobs drain, and a job abandoned at the
   drain deadline is recovered by BullMQ (stalled-job check) and completed by another worker. Needs Redis at REDIS_HOST:REDIS_PORT (CI provides one). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Redis } from "ioredis";
import { Queue, Worker } from "bullmq";
import { JobResourceRegistry } from "../../src/infrastructure/jobs/lifecycle/resource-registry";
import { WorkerLifecycle, closeSharedRedis, type LifecycleDeps, type WorkerLifecycleConfig } from "../../src/infrastructure/jobs/lifecycle/worker-lifecycle";

const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = parseInt(process.env.REDIS_PORT ?? "6379", 10);
const PREFIX = `r07-${process.pid}-${Date.now() % 1_000_000}`;       // every key of this file lives under this prefix
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return; await sleep(25); }
    assert.fail(`timed out waiting for ${what}`);
};

let redisUp = false;
const probe = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null, lazyConnect: true, retryStrategy: () => null });
probe.on("error", () => {});
/** Skips when Redis is absent on a developer machine; in CI (which provides Redis) absence is a FAILURE, never a silent skip. */
const redisIt = (name: string, fn: () => Promise<void>) => it(name, async (t) => {
    if (!redisUp) return t.skip(`Redis is not reachable at ${HOST}:${PORT}`);
    await fn();
});

/** One isolated world: its own registry, its own shared Redis connection, its own lifecycle with controllable exit. */
function world(config: Partial<WorkerLifecycleConfig> = {}) {
    const connection = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null, lazyConnect: true });
    connection.on("error", () => {});
    const registry = new JobResourceRegistry();
    const exits: number[] = [];
    const events: string[] = [];
    const deps: LifecycleDeps = {
        registry,
        closeRedis: async () => { events.push("redis-close"); await closeSharedRedis(connection as any); },
        disconnectRedisNow: () => connection.disconnect(),
        disconnectDatabase: async () => { events.push("database-close"); },
        flushTelemetry: async () => { events.push("telemetry-flush"); },
        exit: (c) => { exits.push(c); },
        log: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const lifecycle = new WorkerLifecycle(deps, { shutdownTimeoutMs: 4_000, drainTimeoutMs: 1_500, startupTimeoutMs: 5_000, ...config });
    const q = <T = any>(name: string) => registry.createQueue<T>(name, { connection: connection as any, prefix: PREFIX });
    const w = <T = any>(name: string, fn: (job: any) => Promise<any>, opts: Record<string, any> = {}) => {
        const worker = registry.createWorker<T>(name, fn as any, { connection: connection as any, prefix: PREFIX, ...opts });
        worker.on("error", () => {});
        return worker;
    };
    return { connection, registry, lifecycle, exits, events, q, w };
}

/** A queue reader that is not part of any world, used to look at Redis from outside. */
const outsider = (name: string) => { const c = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null }); c.on("error", () => {}); return { c, queue: new Queue(name, { connection: c as any, prefix: PREFIX }) }; };

describe("job resource registry + lifecycle against real BullMQ/Redis", () => {
    before(async () => {
        try { await probe.connect(); await probe.ping(); redisUp = true; }
        catch (err) { if (process.env.CI) throw new Error(`CI must provide Redis at ${HOST}:${PORT}; these tests must not silently skip there (${(err as Error).message})`); }
    });
    after(async () => {
        if (!redisUp) return;
        const keys = await probe.keys(`${PREFIX}:*`);
        if (keys.length) await probe.del(...keys);
        probe.disconnect();
    });

    redisIt("every registered worker and queue is closed on shutdown, and the shared Redis connection ends", async () => {
        const x = world();
        const queues = ["a", "b", "c"].map(n => x.q(`all-${n}`));
        const workers = ["a", "b", "c"].map(n => x.w(`all-${n}`, async () => "ok"));
        await x.registry.waitUntilWorkersReady();
        assert.deepEqual(x.registry.queueNames().sort(), ["all-a", "all-b", "all-c"]);
        assert.deepEqual(x.registry.workerNames().sort(), ["all-a", "all-b", "all-c"]);

        const result = await x.lifecycle.shutdown("SIGTERM");
        assert.equal(result.exitCode, 0); assert.deepEqual(x.exits, [0]);
        for (const w of workers) { assert.ok((w as any).closing, `worker ${w.name} was asked to close`); assert.equal(w.isRunning(), false, `worker ${w.name} stopped`); }
        for (const q of queues) assert.ok(await q.closing || (q as any).closing, `queue ${q.name} was closed`);
        assert.equal(x.connection.status, "end", "the shared Redis connection is closed");
        assert.equal(x.registry.state, "closed");
        assert.throws(() => x.q("too-late"), /shutting down/);
        assert.throws(() => x.w("too-late", async () => 1), /shutting down/);
    });

    redisIt("a queue created late (by a job that is still draining) is tracked and closed too", async () => {
        const x = world();
        const first = x.q("late-first");
        let lateQueue: Queue | undefined;
        x.w("late-first", async () => { await sleep(150); lateQueue = x.registry.createQueue("late-second", { connection: x.connection as any, prefix: PREFIX }); await lateQueue.add("x", {}); });
        await x.registry.waitUntilWorkersReady();
        await first.add("go", {});
        await until("job to start", () => x.registry.activeJobs().length === 1);
        const result = await x.lifecycle.shutdown("SIGTERM");
        assert.equal(result.exitCode, 0);
        assert.ok(lateQueue, "the draining job finished and created its queue");
        assert.deepEqual(x.registry.queueNames().sort(), ["late-first", "late-second"]);
        assert.ok((lateQueue as any).closing, "the late queue was closed as well");
    });

    redisIt("a Worker cannot be created once shutdown has begun (a job that is still draining tries): it is rejected, queues are still allowed, and every worker that exists is closed before Redis", async () => {
        const x = world();
        const first = x.q("wlate-first");
        let lateWorkerError: Error | undefined; let lateQueue: Queue | undefined;
        x.w("wlate-first", async () => {
            await sleep(150);
            try { x.w("wlate-never", async () => 1); } catch (e) { lateWorkerError = e as Error; }
            lateQueue = x.registry.createQueue("wlate-queue", { connection: x.connection as any, prefix: PREFIX });
        });
        await x.registry.waitUntilWorkersReady();
        await first.add("go", {});
        await until("job to start", () => x.registry.activeJobs().length === 1);

        const result = await x.lifecycle.shutdown("SIGTERM");
        assert.equal(result.exitCode, 0);
        assert.match(lateWorkerError?.message ?? "", /Cannot create worker "wlate-never".*shutdown has begun/, "the late worker was rejected, not silently left running");
        assert.deepEqual(x.registry.workerNames(), ["wlate-first"], "no worker exists that the registry does not close");
        assert.ok(lateQueue && (lateQueue as any).closing, "the late QUEUE is still allowed and was closed");
        for (const w of x.registry.workers()) assert.equal(w.isRunning(), false);
        assert.ok(x.events.indexOf("redis-close") >= 0 && x.connection.status === "end");
    });

    redisIt("a Worker cannot be added while closeAll() is already closing the existing workers (the registry leaves 'open' at the very start of closeAll)", async () => {
        const x = world();
        x.q("wclose-a"); x.w("wclose-a", async () => "ok");
        await x.registry.waitUntilWorkersReady();
        const closing = x.registry.closeAll({ force: false, perCloseTimeoutMs: 3_000 });   // no stopAcceptingWork() first
        assert.equal(x.registry.state, "draining");
        assert.throws(() => x.w("wclose-sneak", async () => 1), /Cannot create worker "wclose-sneak".*shutdown has begun/);
        await closing;
        assert.deepEqual(x.registry.workerNames(), ["wclose-a"]);
        await x.connection.quit().catch(() => {});
    });

    redisIt("closing the queues does NOT delete the recurring scheduler definitions (they must survive a restart)", async () => {
        const x = world();
        const queue = x.q("sched");
        x.w("sched", async () => "ok");
        await queue.upsertJobScheduler("every-minute", { every: 60_000 }, { name: "tick", opts: { removeOnComplete: 5 } });
        await queue.upsertJobScheduler("nightly", { pattern: "30 2 * * *", tz: "Africa/Lagos" }, { name: "run" });
        await x.lifecycle.shutdown("SIGTERM");

        const seen = outsider("sched");
        const schedulers = await seen.queue.getJobSchedulers();
        assert.deepEqual(schedulers.map(s => s.key).sort(), ["every-minute", "nightly"]);
        assert.equal(schedulers.find(s => s.key === "nightly")?.tz, "Africa/Lagos");
        await seen.queue.close(); seen.c.disconnect();
    });

    redisIt("a running job is allowed to finish before anything is closed; the next job is not started once shutdown begins", async () => {
        const x = world();
        const queue = x.q("drain");
        const finishedAt: number[] = [];
        x.w("drain", async (job) => { if (job.name === "slow") { await sleep(400); finishedAt.push(Date.now()); } return job.name; });
        await x.registry.waitUntilWorkersReady();
        await queue.add("slow", {}, { jobId: "slow-1" });
        await until("slow job to start", () => x.registry.activeJobs().length === 1);

        const down = x.lifecycle.shutdown("SIGTERM");
        await sleep(30);
        await queue.add("late", {}, { jobId: "late-1" });          // arrives after shutdown began: must stay queued
        const result = await down;

        assert.equal(result.exitCode, 0); assert.equal(result.forced, false);
        assert.equal(finishedAt.length, 1, "the running job completed");
        const seen = outsider("drain");
        assert.equal(await (await seen.queue.getJob("slow-1"))!.getState(), "completed");
        assert.equal(await (await seen.queue.getJob("late-1"))!.getState(), "waiting", "no new work was accepted after shutdown began");
        await seen.queue.close(); seen.c.disconnect();
    });

    redisIt("Redis is closed only after the running job has finished (the job's own completion is written to Redis)", async () => {
        const x = world();
        const queue = x.q("order");
        x.w("order", async () => { await sleep(300); x.events.push("job-finished"); });
        await x.registry.waitUntilWorkersReady();
        await queue.add("go", {});
        await until("job to start", () => x.registry.activeJobs().length === 1);
        await x.lifecycle.shutdown("SIGTERM");
        assert.deepEqual(x.events, ["job-finished", "redis-close", "database-close", "telemetry-flush"]);
    });

    redisIt("DRAIN TIMEOUT: an unfinished job is abandoned safely - exit 1, unfinished jobs reported - and BullMQ gives it to another worker after the lock expires", async () => {
        // The real workers use BullMQ's default lock (30 s) and stalled check (30 s). Shorter values are used HERE only so the proof runs in seconds;
        // the mechanism (lock stops being renewed -> stalled check -> job returns to waiting) is the same one.
        const lock = { lockDuration: 1_000, stalledInterval: 400, maxStalledCount: 1 };
        const a = world({ drainTimeoutMs: 150, shutdownTimeoutMs: 3_000 });
        const queue = a.q("recover");
        let releaseA!: () => void;
        const aHolds = new Promise<void>(r => { releaseA = r; });
        const ranOnA: string[] = [];
        a.w("recover", async (job) => { ranOnA.push(job.id); await aHolds; return "A-finished-too-late"; }, lock);
        await a.registry.waitUntilWorkersReady();
        await queue.add("long", { n: 1 }, { jobId: "long-1" });
        await until("job to be active on A", () => a.registry.activeJobs().length === 1);

        const began = Date.now();
        const result = await a.lifecycle.shutdown("SIGTERM");
        assert.ok(Date.now() - began < 3_000, "shutdown finished inside its budget");
        assert.equal(result.forced, true); assert.equal(result.clean, false); assert.equal(result.exitCode, 1); assert.deepEqual(a.exits, [1]);
        assert.deepEqual(result.unfinished.map(j => [j.worker, j.jobId]), [["recover", "long-1"]]);
        assert.equal(a.connection.status, "end", "Redis was still closed");

        // The abandoned job is still "active" in Redis, locked by the dead worker: nobody else may run it yet.
        const seen = outsider("recover");
        assert.equal(await (await seen.queue.getJob("long-1"))!.getState(), "active");

        // A replacement process starts. After the lock expires BullMQ's stalled check moves the job back to waiting and the new worker completes it.
        const b = world();
        const ranOnB: string[] = [];
        b.q("recover");
        b.w("recover", async (job) => { ranOnB.push(job.id); return "B-finished"; }, lock);
        await until("the job to be recovered and completed by the replacement worker", async () => (await (await seen.queue.getJob("long-1"))!.getState()) === "completed", 15_000);
        const job = (await seen.queue.getJob("long-1"))!;
        assert.deepEqual(ranOnB, ["long-1"]); assert.equal(job.returnvalue, "B-finished");
        assert.equal(await job.getState(), "completed", "recovered, not failed");
        assert.equal(job.attemptsMade, 1, "stalled recovery did not consume a retry attempt");

        releaseA();                                                   // A's abandoned processor now returns; its late completion must not corrupt the job
        await sleep(300);
        const after = (await seen.queue.getJob("long-1"))!;
        assert.equal(after.returnvalue, "B-finished"); assert.equal(await after.getState(), "completed");
        await b.lifecycle.shutdown("SIGTERM");
        await seen.queue.close(); seen.c.disconnect();
    });

    redisIt("start-up failure after SOME resources exist: every resource already created is closed, the original error is thrown, and nothing exits", async () => {
        const x = world();
        const boom = new Error("scheduler registration failed: billing");
        let created: { queues: Queue[]; workers: Worker[] } = { queues: [], workers: [] };
        await assert.rejects(x.lifecycle.start(async () => {
            created.queues  = [x.q("boot-a"), x.q("boot-b")];
            created.workers = [x.w("boot-a", async () => 1), x.w("boot-b", async () => 1)];
            await x.registry.waitUntilWorkersReady();
            await created.queues[0].upsertJobScheduler("ok-one", { every: 60_000 }, { name: "t" });
            throw boom;
        }), (e) => e === boom);
        assert.equal(x.lifecycle.isStarted, false);
        assert.deepEqual(x.exits, [], "the process-level handler decides the exit");
        for (const w of created.workers) assert.equal(w.isRunning(), false);
        for (const q of created.queues) assert.ok((q as any).closing);
        assert.equal(x.connection.status, "end");
        assert.equal(x.registry.state, "closed");
    });

    redisIt("a rejecting upsertJobScheduler (simulating Redis refusing the write) fails start() and cleans up", async () => {
        const x = world();
        let queue!: Queue;
        const original = Queue.prototype.upsertJobScheduler;
        try {
            await assert.rejects(x.lifecycle.start(async () => {
                queue = x.q("sched-fail");
                x.w("sched-fail", async () => 1);
                await x.registry.waitUntilWorkersReady();
                (queue as any).upsertJobScheduler = async () => { throw new Error("READONLY You can't write against a read only replica"); };
                await queue.upsertJobScheduler("x", { every: 1000 }, { name: "t" });
            }), /READONLY/);
        } finally { Queue.prototype.upsertJobScheduler = original; }
        assert.equal(x.lifecycle.isStarted, false);
        assert.ok((queue as any).closing); assert.equal(x.connection.status, "end");
    });

    redisIt("shutdown of a realistic number of resources (13 workers, 14 queues) finishes well inside its deadline", async () => {
        const x = world({ shutdownTimeoutMs: 5_000, drainTimeoutMs: 1_000 });
        for (let i = 0; i < 14; i++) x.q(`bulk-${i}`);
        for (let i = 0; i < 13; i++) x.w(`bulk-${i}`, async () => 1);
        await x.registry.waitUntilWorkersReady();
        const began = Date.now();
        const result = await x.lifecycle.shutdown("SIGINT");
        const took = Date.now() - began;
        assert.equal(result.exitCode, 0); assert.ok(took < 5_000, `took ${took} ms of 5000`);
        assert.equal(x.registry.workers().filter(w => w.isRunning()).length, 0);
    });

    redisIt("repeated shutdown signals while closing do not run the cleanup twice", async () => {
        const x = world();
        x.q("rep"); x.w("rep", async () => 1);
        await x.registry.waitUntilWorkersReady();
        await Promise.all([x.lifecycle.shutdown("SIGTERM"), x.lifecycle.shutdown("SIGINT"), x.lifecycle.shutdown("SIGTERM")]);
        assert.deepEqual(x.exits, [0]);
        assert.equal(x.events.filter(e => e === "redis-close").length, 1);
    });
});

/* R0.7 — the REAL worker process (src/worker.ts): start-up, SIGTERM/SIGINT shutdown, and start-up failure.
   Spawns the actual entry point against the local Redis, so what is proved is what production runs, not a stand-in.
   Needs Redis at REDIS_HOST:REDIS_PORT (CI provides one). The recurring scheduler definitions it registers are the real ones; they are
   idempotent (upsert) and are checked to SURVIVE shutdown. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { Redis } from "ioredis";

const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = process.env.REDIS_PORT ?? "6379";
const ROOT = process.cwd();                                    // npm test runs from apps/api
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let redis: Redis; let redisUp = false;
before(async () => {
    redis = new Redis({ host: HOST, port: Number(PORT), maxRetriesPerRequest: null, lazyConnect: true, retryStrategy: () => null });
    redis.on("error", () => {});
    try { await redis.connect(); await redis.ping(); redisUp = true; }
    catch (err) { if (process.env.CI) throw new Error(`CI must provide Redis at ${HOST}:${PORT} (${(err as Error).message})`); }
});
after(async () => { redis?.disconnect(); });

interface Run { child: ChildProcess; out: () => string; exited: Promise<{ code: number | null; signal: string | null; ms: number }>; waitFor: (text: string, ms?: number) => Promise<void>; startedAt: number }
function run(env: Record<string, string> = {}, preload: string[] = []): Run {
    let out = "";
    const child = spawn(process.execPath, ["--import", "tsx", "--import", "./tests/setup/env.ts", ...preload.flatMap(p => ["--require", p]), "src/worker.ts"], {
        cwd: ROOT, env: { ...process.env, REDIS_HOST: HOST, REDIS_PORT: PORT, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", d => { out += d; }); child.stderr!.on("data", d => { out += d; });
    const startedAt = Date.now();
    const exited = new Promise<{ code: number | null; signal: string | null; ms: number }>(resolve => child.on("exit", (code, signal) => resolve({ code, signal, ms: Date.now() - startedAt })));
    const waitFor = async (text: string, ms = 60_000) => {
        const end = Date.now() + ms;
        while (!out.includes(text)) { if (Date.now() > end) { child.kill("SIGKILL"); assert.fail(`timed out waiting for "${text}". Output so far:\n${out.slice(-3000)}`); } await sleep(50); }
    };
    return { child, out: () => out, exited, waitFor, startedAt };
}
const schedulerKeys = async () => (await redis.keys("bull:*:repeat")).sort();

describe("real worker process (src/worker.ts)", { concurrency: false }, () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
        it(`starts only after schedulers are registered; ${signal} drains, closes everything, exits 0 inside the deadline; scheduler definitions survive`, async (t) => {
            if (!redisUp) return t.skip("Redis is not reachable");
            const w = run({ WORKER_SHUTDOWN_TIMEOUT_MS: "6000", WORKER_DRAIN_TIMEOUT_MS: "2000" });
            await w.waitFor("Worker process started");
            const out = w.out();
            assert.ok(out.indexOf("Job schedulers initialized") !== -1 && out.indexOf("Job schedulers initialized") < out.indexOf("Worker process started"), "success is reported only after schedulers were initialised");
            const before = await schedulerKeys();
            assert.ok(before.length >= 10, `the recurring schedulers are registered in Redis (${before.length})`);

            const sent = Date.now();
            w.child.kill(signal);
            const { code, ms } = await w.exited;
            assert.equal(code, 0, `exit code. Output:\n${w.out().slice(-2000)}`);
            assert.ok(Date.now() - sent < 6_000, `shutdown took ${Date.now() - sent} ms, budget 6000 (process ran ${ms} ms)`);
            assert.match(w.out(), /Shutdown started \(/); assert.match(w.out(), /Shutdown finished \(clean\)/);
            assert.deepEqual(await schedulerKeys(), before, "recurring scheduler definitions are still in Redis after shutdown");
        });
    }

    it("a repeated SIGTERM does not run the cleanup twice", async (t) => {
        if (!redisUp) return t.skip("Redis is not reachable");
        const w = run({ WORKER_SHUTDOWN_TIMEOUT_MS: "6000", WORKER_DRAIN_TIMEOUT_MS: "2000" });
        await w.waitFor("Worker process started");
        w.child.kill("SIGTERM"); w.child.kill("SIGTERM"); w.child.kill("SIGTERM");
        const { code } = await w.exited;
        assert.equal(code, 0);
        assert.equal((w.out().match(/Shutdown started \(/g) ?? []).length, 1);
        assert.equal((w.out().match(/Shutdown finished/g) ?? []).length, 1);
    });

    it("START-UP FAILURE: one scheduler registration fails -> the process never reports started, cleans up what it created, reports the error through the process-level handler and exits 1", async (t) => {
        if (!redisUp) return t.skip("Redis is not reachable");
        const w = run({ FAIL_SCHEDULER_QUEUE: "ledger-integrity", WORKER_SHUTDOWN_TIMEOUT_MS: "6000", WORKER_DRAIN_TIMEOUT_MS: "2000" }, [join(ROOT, "tests/helpers/fail-one-scheduler.cjs")]);
        const { code, ms } = await w.exited;
        const out = w.out();
        assert.equal(code, 1, out.slice(-2000));
        assert.doesNotMatch(out, /Worker process started/, "must not report success");
        assert.doesNotMatch(out, /Job schedulers initialized/);
        assert.match(out, /Worker process failed to start:[\s\S]*injected scheduler failure for "ledger-integrity"/, "the original error reached the existing process-level handler");
        assert.match(out, /Worker start-up failed; cleaning up/); assert.match(out, /Shutdown finished \(clean\)/, "workers, queues, Redis and databases were closed before exit");
        assert.ok(ms < 30_000);
    });

    it("START-UP FAILURE: Redis unreachable -> start-up fails at WORKER_STARTUP_TIMEOUT_MS instead of hanging, cleans up and exits 1", async (t) => {
        if (!redisUp) return t.skip("Redis is not reachable");
        const w = run({ REDIS_PORT: "1", WORKER_STARTUP_TIMEOUT_MS: "1500", WORKER_SHUTDOWN_TIMEOUT_MS: "5000", WORKER_DRAIN_TIMEOUT_MS: "1000" });
        const { code } = await w.exited;
        assert.equal(code, 1, w.out().slice(-2000));
        assert.match(w.out(), /did not finish within 1500 ms/); assert.doesNotMatch(w.out(), /Worker process started/);
        assert.match(w.out(), /Worker process failed to start/);
    });
});

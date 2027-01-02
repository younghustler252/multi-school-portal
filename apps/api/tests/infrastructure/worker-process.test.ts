/* R0.7 — the REAL worker process (src/worker.ts): start-up, SIGTERM/SIGINT shutdown, and start-up failure.
   Spawns the actual entry point against the local Redis, so what is proved is what production runs, not a stand-in.
   Needs Redis at REDIS_HOST:REDIS_PORT (CI provides one). The recurring scheduler definitions it registers are the real ones; they are
   idempotent (upsert) and are checked to SURVIVE shutdown.
   The worker runs in its own Redis logical database: it must not consume jobs that other test files enqueue while it is up. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { Redis } from "ioredis";
import { createIsolatedDatabase } from "../helpers/isolated-database";

const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = process.env.REDIS_PORT ?? "6379";
const ROOT = process.cwd();                                    // npm test runs from apps/api
const WORKER_DB = 15;                                          // nothing else in the suite uses it
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let redis: Redis; let redisUp = false;
// The real worker runs real recurring jobs, some of which change whole tables. It gets its own database so it cannot alter other suites' rows.
let ownDb: { url: string; drop: () => Promise<void> } | null = null;
before(async () => { if (process.env.TEST_DATABASE_URL) ownDb = await createIsolatedDatabase(process.env.TEST_DATABASE_URL, "worker_process_test"); });
after(async () => { await ownDb?.drop(); });
before(async () => {
    redis = new Redis({ host: HOST, port: Number(PORT), maxRetriesPerRequest: null, lazyConnect: true, retryStrategy: () => null, db: WORKER_DB });
    redis.on("error", () => {});
    try { await redis.connect(); await redis.ping(); await redis.flushdb(); redisUp = true; }
    catch (err) { if (process.env.CI) throw new Error(`CI must provide Redis at ${HOST}:${PORT} (${(err as Error).message})`); }
});
after(async () => { redis?.disconnect(); });

interface Run { child: ChildProcess; out: () => string; exited: Promise<{ code: number | null; signal: string | null; ms: number }>; waitFor: (text: string, ms?: number) => Promise<void>; startedAt: number }
function run(env: Record<string, string> = {}, preload: string[] = []): Run {
    let out = "";
    const child = spawn(process.execPath, ["--import", "tsx", "--import", "./tests/setup/env.ts", ...[join(ROOT, "tests/helpers/isolated-redis-db.cjs"), ...preload].flatMap(p => ["--require", p]), "src/worker.ts"], {
        cwd: ROOT, env: { ...process.env, ...(ownDb ? { TEST_DATABASE_URL: ownDb.url, DATABASE_URL: ownDb.url, PUBLIC_DATABASE_URL: ownDb.url, TENANT_DATABASE_URL: ownDb.url } : {}), REDIS_HOST: HOST, REDIS_PORT: PORT, WORKER_TEST_REDIS_DB: String(WORKER_DB), ...env }, stdio: ["ignore", "pipe", "pipe"],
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

    it("SIGTERM while a scheduler registration is deliberately held open: the registration completes against open Redis, only then does teardown start, nothing runs after closure, and the process exits 0 (a requested stop, clean cleanup)", async (t) => {
        if (!redisUp) return t.skip("Redis is not reachable");
        const w = run({ DELAY_SCHEDULER_QUEUE: "ledger-integrity", DELAY_SCHEDULER_MS: "1500", WORKER_SHUTDOWN_TIMEOUT_MS: "20000", WORKER_DRAIN_TIMEOUT_MS: "2000" }, [join(ROOT, "tests/helpers/delay-one-scheduler.cjs")]);
        await w.waitFor("SCHEDULER_HELD ledger-integrity");
        w.child.kill("SIGTERM");
        w.child.kill("SIGTERM");                                  // a repeat during the same window
        const { code, signal } = await w.exited;
        const out = w.out();
        assert.equal(signal, null, out.slice(-2000));
        assert.equal(code, 0, out.slice(-2000));
        const at = (text: string) => { const i = out.indexOf(text); assert.ok(i >= 0, `missing "${text}" in:\n${out.slice(-2500)}`); return i; };
        assert.ok(at("SCHEDULER_HELD") < at("Shutdown requested (SIGTERM) while start-up is still running"));
        assert.ok(at("SCHEDULER_DONE") < at("Shutdown started (SIGTERM)"), "the registration finished BEFORE any worker, queue, Redis or database was closed");
        assert.doesNotMatch(out, /LATE_USE_AFTER_CLOSE/);
        assert.doesNotMatch(out, /Connection is closed|Cannot create queue|Cannot create worker/i, "no operation hit a closed connection");
        assert.doesNotMatch(out, /Job schedulers initialized/, "the remaining schedulers were never registered after the stop request");
        assert.doesNotMatch(out, /Worker process started/);
        assert.equal((out.match(/Shutdown started \(/g) ?? []).length, 1, "cleanup ran once");
        assert.match(out, /Shutdown finished \(clean\)/);
    });

    it("START-UP TIMEOUT while a scheduler registration is still pending: the deadline fires, the registration is awaited to the end, then everything is closed and the process exits 1", async (t) => {
        if (!redisUp) return t.skip("Redis is not reachable");
        const w = run({ DELAY_SCHEDULER_QUEUE: "ledger-integrity", DELAY_SCHEDULER_MS: "2500", WORKER_STARTUP_TIMEOUT_MS: "1200", WORKER_SHUTDOWN_TIMEOUT_MS: "20000", WORKER_DRAIN_TIMEOUT_MS: "2000" }, [join(ROOT, "tests/helpers/delay-one-scheduler.cjs")]);
        const { code } = await w.exited;
        const out = w.out();
        assert.equal(code, 1, out.slice(-2500));
        const at = (text: string) => { const i = out.indexOf(text); assert.ok(i >= 0, `missing "${text}" in:\n${out.slice(-2500)}`); return i; };
        assert.match(out, /did not finish within 1200 ms/);
        assert.match(out, /Worker process failed to start:/, "reported through the process-level handler");
        assert.ok(at("did not finish within 1200 ms") < at("SCHEDULER_DONE") && at("SCHEDULER_DONE") < at("Shutdown started ("), "deadline, then the held registration completes, then teardown");
        assert.doesNotMatch(out, /LATE_USE_AFTER_CLOSE/);
        assert.doesNotMatch(out, /Connection is closed/i);
        assert.doesNotMatch(out, /Worker process started|Job schedulers initialized/);
        assert.match(out, /Shutdown finished \(clean\)/);
    });

    it("SIGTERM while a scheduler registration stays pending LONGER than the wait allowance: hard exit 1, no teardown underneath it (nothing closed, no Shutdown started), no use of a closed connection", async (t) => {
        if (!redisUp) return t.skip("Redis is not reachable");
        const w = run({ DELAY_SCHEDULER_QUEUE: "ledger-integrity", DELAY_SCHEDULER_MS: "9000", WORKER_SHUTDOWN_TIMEOUT_MS: "4000", WORKER_DRAIN_TIMEOUT_MS: "1000" }, [join(ROOT, "tests/helpers/delay-one-scheduler.cjs")]);   // allowance = 4000 - 2000 = 2 s
        await w.waitFor("SCHEDULER_HELD ledger-integrity");
        const sentAt = Date.now();
        w.child.kill("SIGTERM");
        const { code, signal } = await w.exited;
        const out = w.out();
        assert.equal(signal, null, out.slice(-1500));
        assert.equal(code, 1, out.slice(-2000));
        assert.ok(Date.now() - sentAt < 6_000, "exited at the end of the allowance, not after the 9 s registration");
        assert.match(out, /WITHOUT closing workers, queues, Redis or the databases/);
        assert.doesNotMatch(out, /Shutdown started \(/, "teardown never began");
        assert.doesNotMatch(out, /Shutdown finished/);
        assert.doesNotMatch(out, /SCHEDULER_DONE|LATE_USE_AFTER_CLOSE|Connection is closed/i);
    });

    it("START-UP TIMEOUT while a registration stays pending longer than the wait allowance: the original timeout error is reported, exit 1, and nothing was closed underneath the registration", async (t) => {
        if (!redisUp) return t.skip("Redis is not reachable");
        const w = run({ DELAY_SCHEDULER_QUEUE: "ledger-integrity", DELAY_SCHEDULER_MS: "12000", WORKER_STARTUP_TIMEOUT_MS: "1000", WORKER_SHUTDOWN_TIMEOUT_MS: "4000", WORKER_DRAIN_TIMEOUT_MS: "1000" }, [join(ROOT, "tests/helpers/delay-one-scheduler.cjs")]);
        const { code, ms } = await w.exited;
        const out = w.out();
        assert.equal(code, 1, out.slice(-2000));
        assert.ok(ms < 9_000, "did not wait for the 12 s registration");
        assert.match(out, /did not finish within 1000 ms/);
        assert.match(out, /Worker process failed to start:/);
        assert.match(out, /WITHOUT closing workers, queues, Redis or the databases/);
        assert.doesNotMatch(out, /Shutdown started \(|Shutdown finished/);
        assert.doesNotMatch(out, /SCHEDULER_DONE|LATE_USE_AFTER_CLOSE|Connection is closed|Worker process started/i);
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

/* R0.7 — worker start-up and shutdown coordinator, with controlled fakes (no Redis, no database, no timers longer than ~200 ms).
   The same coordinator against real BullMQ + Redis is in worker-lifecycle.redis.test.ts. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
    WorkerLifecycle, StartupTimeoutError, StartupInterruptedError, validateLifecycleConfig, closeSharedRedis, MIN_CLEANUP_RESERVE_MS,
    type LifecycleDeps, type WorkerLifecycleConfig,
} from "../../src/infrastructure/jobs/lifecycle/worker-lifecycle";

const CONFIG: WorkerLifecycleConfig = { shutdownTimeoutMs: 3_000, drainTimeoutMs: 200, startupTimeoutMs: 300 };
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

/** A registry whose drain and close behaviour the test controls, plus a call log shared by every collaborator. */
function harness(over: { config?: Partial<WorkerLifecycleConfig>; active?: Array<{ worker: string; jobId: string }>; closeAll?: (o: any) => Promise<any> } = {}) {
    const calls: string[] = [];
    const exits: number[] = [];
    const signals = new EventEmitter();
    let active = [...(over.active ?? [])].map(a => ({ ...a, jobName: "run", startedAt: Date.now() }));
    let idleResolve: (() => void) | undefined;
    const closeAllArgs: any[] = [];
    const flushBudgets: number[] = [];
    const dbArgs: any[] = [];
    let torn = false;                                       // true from the first moment anything is closed
    /** What a start-up step calls when it uses Redis/a queue. Using it after teardown began is recorded as LATE-USE. */
    const useResource = (label: string) => { calls.push(torn ? `LATE-USE(${label})` : `use(${label})`); };

    const deps: LifecycleDeps = {
        registry: {
            stopAcceptingWork: async () => { calls.push("pause"); },
            waitForIdle: (ms: number) => {
                calls.push("drain-wait");
                if (active.length === 0) return Promise.resolve(true);
                return new Promise<boolean>(resolve => {
                    const timer = setTimeout(() => resolve(false), ms);
                    idleResolve = () => { clearTimeout(timer); active = []; resolve(true); };
                });
            },
            activeJobs: () => active,
            closeAll: async (o: any) => { torn = true; closeAllArgs.push(o); calls.push(`close-all(force=${o.force})`); return over.closeAll ? over.closeAll(o) : { failed: [] }; },
        } as any,
        closeRedis: async () => { torn = true; calls.push("redis"); },
        disconnectRedisNow: () => { calls.push("redis-hard"); },
        disconnectDatabase: async (o) => { dbArgs.push(o); calls.push("prisma"); },
        flushTelemetry: async (ms) => { flushBudgets.push(ms); calls.push("sentry"); },
        exit: (code) => { exits.push(code); calls.push(`exit(${code})`); },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        signals,
    };
    const lifecycle = new WorkerLifecycle(deps, { ...CONFIG, ...over.config });
    return { lifecycle, deps, calls, exits, signals, useResource, closeAllArgs, flushBudgets, dbArgs, finishJobs: () => idleResolve?.() };
}

describe("start-up", () => {
    it("is not reported successful until the (async) scheduler initialisation has finished", async () => {
        const h = harness();
        let release!: () => void;
        const schedulersDone = new Promise<void>(r => { release = r; });
        let startedResolved = false;
        const started = h.lifecycle.start(async () => { await schedulersDone; }).then(() => { startedResolved = true; });
        await tick(30);
        assert.equal(startedResolved, false, "start() must still be pending while schedulers are initialising");
        assert.equal(h.lifecycle.isStarted, false);
        release();
        await started;
        assert.equal(h.lifecycle.isStarted, true);
        assert.deepEqual(h.calls, [], "a successful start cleans nothing up");
    });

    it("a scheduler-registration failure rejects start() with the ORIGINAL error (so worker.ts's process-level handler gets it) and is never reported as started", async () => {
        const h = harness();
        const boom = new Error("upsertJobScheduler failed: billing");
        await assert.rejects(h.lifecycle.start(async () => { await tick(5); throw boom; }), (e) => e === boom);
        assert.equal(h.lifecycle.isStarted, false);
    });

    it("a failed start-up cleans up what was already created: pause, close workers+queues, Redis, Prisma, Sentry - and does not exit by itself", async () => {
        const h = harness();
        await assert.rejects(h.lifecycle.start(async () => { throw new Error("third scheduler failed"); }), /third scheduler failed/);
        assert.deepEqual(h.calls, ["pause", "drain-wait", "close-all(force=false)", "redis", "prisma", "sentry"]);
        assert.deepEqual(h.exits, [], "the caller's catch handler decides the exit, not the lifecycle");
    });

    it("a start-up that never finishes is stopped by the start-up deadline, cleaned up, and reported as a StartupTimeoutError", async () => {
        const h = harness({ config: { startupTimeoutMs: 60 } });
        const began = Date.now();
        await assert.rejects(
            h.lifecycle.start(({ signal }) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))),
            (e) => e instanceof StartupTimeoutError,
        );
        assert.ok(Date.now() - began < 1_000);
        assert.ok(h.calls.includes("close-all(force=false)") && h.calls.includes("redis") && h.calls.includes("prisma"));
    });

    it("START-UP TIMEOUT while a scheduler registration is still pending: the work is told to stop, teardown WAITS for it, and nothing is used after closure", async () => {
        const h = harness({ config: { startupTimeoutMs: 40 } });
        let finishRegistration!: () => void;
        const registrationGate = new Promise<void>(r => { finishRegistration = r; });
        let sawAbort: unknown;
        const p = h.lifecycle.start(async ({ signal }) => {
            h.calls.push("register-1:begin");
            await registrationGate;                       // a registration that is slow to answer (cannot be cancelled mid-flight)
            h.useResource("register-1:upsert-reply");     // still uses Redis/the queue after the deadline passed
            h.calls.push("register-1:end");
            sawAbort = signal.reason;
            signal.throwIfAborted();                      // the next registration must never begin
            h.useResource("register-2");
        });
        const outcome = p.then(() => "resolved", (e) => e);

        await tick(120);                                  // deadline (40 ms) has passed; the registration is still pending
        assert.deepEqual(h.calls, ["register-1:begin"], "no teardown step ran while the registration was still pending");
        assert.deepEqual(h.exits, []);
        assert.equal(h.lifecycle.isStarted, false);

        finishRegistration();
        const err = await outcome;
        assert.ok(err instanceof StartupTimeoutError, "start() rejects with the ORIGINAL timeout error");
        assert.ok(sawAbort instanceof StartupTimeoutError, "the running work saw the cancel signal, with the timeout as its reason");
        assert.deepEqual(h.calls, [
            "register-1:begin", "use(register-1:upsert-reply)", "register-1:end",   // the in-flight registration finished against open resources
            "pause", "drain-wait", "close-all(force=false)", "redis", "prisma", "sentry",
        ]);
        assert.ok(!h.calls.some(c => c.startsWith("LATE-USE")) && !h.calls.includes("use(register-2)"), "nothing was used or created after closure began");
        assert.deepEqual(h.exits, [], "a start-up failure leaves the exit to worker.ts (exit 1)");
    });

    it("START-UP STILL PENDING PAST THE WAIT ALLOWANCE (timeout path): teardown NEVER begins underneath it - hard exit path, nothing closed, and the late completion finds Redis and the queues still open", async () => {
        const h = harness({ config: { startupTimeoutMs: 30, shutdownTimeoutMs: 2_150, drainTimeoutMs: 50 } });   // wait allowance = 2150 - 2000 = ~150 ms
        let finishRegistration!: () => void;
        const gate = new Promise<void>(r => { finishRegistration = r; });
        const outcome = h.lifecycle.start(async () => {
            h.calls.push("register:begin");
            await gate;                                       // an upsertJobScheduler that is still waiting for Redis well after the allowance
            h.useResource("register:upsert-reply");
            h.calls.push("register:end");
        }).then(() => "resolved", (e) => e);

        const err = await outcome;                            // deadline (30 ms) + allowance (~150 ms) pass; start() gives up
        assert.ok(err instanceof StartupTimeoutError, "start() rejects with the ORIGINAL timeout error");
        assert.deepEqual(h.calls, ["register:begin"], "the allowance ran out while the registration was still pending: NOTHING was paused, closed or disconnected");
        assert.deepEqual(h.exits, [], "worker.ts's catch handler is what exits (1); the lifecycle did not tear anything down");

        finishRegistration();                                 // the registration finally answers
        await tick(50);
        assert.deepEqual(h.calls, ["register:begin", "use(register:upsert-reply)", "register:end"], "it used Redis/the queue while they were still OPEN (no LATE-USE), and no teardown started afterwards either");
    });

    it("START-UP STILL PENDING PAST THE WAIT ALLOWANCE (signal path): exit 1 straight away, nothing torn down underneath the registration, repeat signals change nothing", async () => {
        const h = harness({ config: { startupTimeoutMs: 5_000, shutdownTimeoutMs: 2_150, drainTimeoutMs: 50 } });
        let finishRegistration!: () => void;
        const gate = new Promise<void>(r => { finishRegistration = r; });
        const outcome = h.lifecycle.start(async () => {
            h.calls.push("register:begin");
            await gate;
            h.useResource("register:upsert-reply");
        }).then(() => "resolved", (e) => e);
        await tick(20);

        h.signals.emit("SIGTERM");
        await tick(80);                                       // inside the allowance (~150 ms): still waiting, nothing closed, no exit
        h.signals.emit("SIGTERM");
        assert.deepEqual(h.calls, ["register:begin"]);
        assert.deepEqual(h.exits, []);

        await tick(250);                                      // allowance exhausted -> hard exit
        assert.deepEqual(h.exits, [1], "hard exit with code 1");
        assert.deepEqual(h.calls, ["register:begin", "exit(1)"], "no pause, no close, no Redis or Prisma teardown, no flush - exit only");
        assert.ok((await outcome) instanceof StartupInterruptedError);

        finishRegistration();
        await tick(50);
        assert.deepEqual(h.calls, ["register:begin", "exit(1)", "use(register:upsert-reply)"], "teardown did not start later either; the registration was never cut off");
        assert.ok(!h.calls.some(c => c.startsWith("LATE-USE")));
    });

    it("a registration that finishes INSIDE the wait allowance gets a normal, complete teardown afterwards (exit 0)", async () => {
        const h = harness({ config: { startupTimeoutMs: 5_000, shutdownTimeoutMs: 2_600, drainTimeoutMs: 50 } });   // allowance ~600 ms
        let finishRegistration!: () => void;
        const gate = new Promise<void>(r => { finishRegistration = r; });
        const outcome = h.lifecycle.start(async () => { await gate; h.useResource("register:upsert-reply"); }).then(() => "resolved", (e) => e);
        await tick(10); h.signals.emit("SIGTERM");
        await tick(200); finishRegistration();
        assert.ok((await outcome) instanceof StartupInterruptedError);
        await tick(30);
        assert.deepEqual(h.calls, ["use(register:upsert-reply)", "pause", "drain-wait", "close-all(force=false)", "redis", "prisma", "sentry", "exit(0)"]);
    });

    it("can only be started once", async () => {
        const h = harness();
        await h.lifecycle.start(async () => {});
        await assert.rejects(h.lifecycle.start(async () => {}), /only run once/);
    });
});

describe("signals", () => {
    for (const signal of ["SIGTERM", "SIGINT"]) {
        it(`${signal} triggers the full shutdown and exits 0 when everything finished`, async () => {
            const h = harness();
            await h.lifecycle.start(async () => {});
            h.signals.emit(signal);
            await tick(50);
            assert.deepEqual(h.calls, ["pause", "drain-wait", "close-all(force=false)", "redis", "prisma", "sentry", "exit(0)"]);
        });
    }
    it("handlers stay installed while shutdown is draining; a second SIGTERM/SIGINT joins the same shutdown (cleanup once, full drain window, exit only after cleanup)", async () => {
        const h = harness({ active: [{ worker: "billing", jobId: "1" }], config: { drainTimeoutMs: 400 } });
        await h.lifecycle.start(async () => {});
        assert.equal(h.signals.listenerCount("SIGTERM"), 1); assert.equal(h.signals.listenerCount("SIGINT"), 1);

        h.signals.emit("SIGTERM");
        await tick(40);                                   // first shutdown is now draining the running job
        h.signals.emit("SIGTERM"); h.signals.emit("SIGINT");   // orchestrator retries; operator presses Ctrl-C
        await tick(40);

        assert.equal(h.signals.listenerCount("SIGTERM"), 1, "SIGTERM handler still installed mid-shutdown");
        assert.equal(h.signals.listenerCount("SIGINT"), 1, "SIGINT handler still installed mid-shutdown");
        assert.deepEqual(h.calls, ["pause", "drain-wait"], "still draining: one pause, one drain, nothing closed, no exit");
        assert.deepEqual(h.exits, []);

        await tick(150);                                  // well past the first signal's start, inside the 400 ms drain window
        assert.deepEqual(h.calls, ["pause", "drain-wait"], "the job still has its full drain window; the repeat did not force a close");

        h.finishJobs();                                   // the job finishes inside the window
        await tick(50);
        assert.deepEqual(h.calls, ["pause", "drain-wait", "close-all(force=false)", "redis", "prisma", "sentry", "exit(0)"], "cleanup ran exactly once, exit came last");
        assert.deepEqual(h.exits, [0]);
        assert.equal(h.signals.listenerCount("SIGTERM"), 0, "handlers are removed only after cleanup has finished");
        assert.equal(h.signals.listenerCount("SIGINT"), 0);
    });
    it("SIGTERM during a deliberately delayed scheduler registration: the registration finishes first, teardown starts only afterwards, the next registration never begins, exit follows cleanup (0 when clean)", async () => {
        const h = harness();
        let finishRegistration!: () => void;
        const registrationGate = new Promise<void>(r => { finishRegistration = r; });
        const p = h.lifecycle.start(async ({ signal }) => {
            h.calls.push("register-1:begin");
            await registrationGate;
            h.useResource("register-1:upsert-reply");
            h.calls.push("register-1:end");
            signal.throwIfAborted();                      // aborted by the SIGTERM -> the next registration never begins
            h.useResource("register-2");
        });
        const outcome = p.then(() => "resolved", (e) => e);
        await tick(20);

        h.signals.emit("SIGTERM");
        await tick(100);
        assert.deepEqual(h.calls, ["register-1:begin"], "SIGTERM arrived, but nothing is paused, closed or disconnected while the registration is in flight");
        assert.deepEqual(h.exits, []);

        h.signals.emit("SIGINT");                         // a repeat signal in the same window joins the same shutdown
        await tick(30);
        assert.deepEqual(h.calls, ["register-1:begin"]);

        finishRegistration();
        const err = await outcome;
        assert.ok(err instanceof StartupInterruptedError, "start() rejects with StartupInterruptedError");
        assert.match((err as Error).message, /Shutdown began during start-up/);
        assert.deepEqual(h.calls, [
            "register-1:begin", "use(register-1:upsert-reply)", "register-1:end",
            "pause", "drain-wait", "close-all(force=false)", "redis", "prisma", "sentry", "exit(0)",
        ]);
        assert.ok(!h.calls.some(c => c.startsWith("LATE-USE")) && !h.calls.includes("use(register-2)"), "no resource used or created after closure began");
        assert.equal(h.calls.filter(c => c === "redis").length, 1, "cleanup ran once");
        assert.deepEqual(h.exits, [0]);
        assert.equal(h.lifecycle.isStarted, false);
    });

    it("EXIT CONTRACT: a signal during start-up is a requested stop - exit 0 when the cleanup was clean, exit 1 when it was not", async () => {
        const clean = harness();
        const p1 = clean.lifecycle.start(({ signal }) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
        await tick(10); clean.signals.emit("SIGTERM");
        await assert.rejects(p1, (e) => e instanceof StartupInterruptedError);
        assert.deepEqual(clean.exits, [0]);

        const dirty = harness({ closeAll: async () => ({ failed: [{ kind: "queue", name: "billing", error: "boom" }] }) });
        const p2 = dirty.lifecycle.start(({ signal }) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
        await tick(10); dirty.signals.emit("SIGTERM");
        await assert.rejects(p2, (e) => e instanceof StartupInterruptedError);
        assert.deepEqual(dirty.exits, [1]);
    });

    it("a signal that arrives right after start-up finished is an ordinary shutdown", async () => {
        const h = harness();
        await h.lifecycle.start(async () => {});
        h.signals.emit("SIGTERM");
        await tick(50);
        assert.deepEqual(h.exits, [0]);
    });
});

describe("idempotence", () => {
    it("repeated shutdown() calls and repeated signals run the cleanup ONCE and exit ONCE; every caller gets the same result", async () => {
        const h = harness();
        await h.lifecycle.start(async () => {});
        const results = await Promise.all([h.lifecycle.shutdown("SIGTERM"), h.lifecycle.shutdown("SIGTERM"), h.lifecycle.shutdown("manual")]);
        h.signals.emit("SIGINT"); h.signals.emit("SIGTERM");
        await h.lifecycle.shutdown("again after finish");
        await tick(20);
        for (const name of ["pause", "close-all(force=false)", "redis", "prisma", "sentry", "exit(0)"]) assert.equal(h.calls.filter(c => c === name).length, 1, `${name} ran exactly once`);
        assert.ok(results[0] === results[1] && results[1] === results[2], "same result object");
        assert.equal(results[0].reason, "SIGTERM", "the first reason wins");
    });
    it("a second signal while jobs are still draining does not start a second cleanup or shorten the drain", async () => {
        const h = harness({ active: [{ worker: "billing", jobId: "1" }], config: { drainTimeoutMs: 400 } });
        await h.lifecycle.start(async () => {});
        const first = h.lifecycle.shutdown("SIGTERM");
        await tick(40);
        void h.lifecycle.shutdown("SIGTERM");
        await tick(40);
        assert.equal(h.calls.filter(c => c === "drain-wait").length, 1);
        assert.ok(!h.calls.includes("close-all(force=false)") && !h.calls.includes("redis"), "still draining");
        h.finishJobs();
        assert.equal((await first).exitCode, 0);
    });
});

describe("draining", () => {
    it("active jobs are allowed to finish; Redis, Prisma and the queues stay open until they have", async () => {
        const h = harness({ active: [{ worker: "notification", jobId: "n1" }], config: { drainTimeoutMs: 600 } });
        await h.lifecycle.start(async () => {});
        const done = h.lifecycle.shutdown("SIGTERM");
        await tick(100);
        assert.deepEqual(h.calls, ["pause", "drain-wait"], "paused, waiting; nothing has been closed while a job is running");
        h.finishJobs();
        const result = await done;
        assert.deepEqual(h.calls, ["pause", "drain-wait", "close-all(force=false)", "redis", "prisma", "sentry", "exit(0)"]);
        assert.equal(result.forced, false); assert.equal(result.clean, true); assert.deepEqual(result.unfinished, []);
        assert.equal(h.closeAllArgs[0].force, false, "workers closed normally, not forced");
    });
});

describe("drain deadline expires (documented recoverable forced path)", () => {
    it("closes workers with force, reports the unfinished jobs, still closes Redis, Prisma and Sentry (in that order, after the workers), and exits 1", async () => {
        const h = harness({ active: [{ worker: "ledger-integrity", jobId: "42" }], config: { drainTimeoutMs: 80 } });
        await h.lifecycle.start(async () => {});
        const result = await h.lifecycle.shutdown("SIGTERM");
        assert.deepEqual(h.calls, ["pause", "drain-wait", "close-all(force=true)", "redis", "prisma", "sentry", "exit(1)"]);
        assert.equal(result.forced, true); assert.equal(result.clean, false); assert.equal(result.exitCode, 1);
        assert.deepEqual(result.unfinished.map(j => [j.worker, j.jobId]), [["ledger-integrity", "42"]]);
    });
    it("the drain wait never exceeds drainTimeoutMs", async () => {
        const h = harness({ active: [{ worker: "x", jobId: "1" }], config: { drainTimeoutMs: 120 } });
        const began = Date.now();
        await h.lifecycle.shutdown("SIGTERM");
        const took = Date.now() - began;
        assert.ok(took >= 100 && took < 600, `took ${took} ms for a 120 ms drain`);
    });
});

describe("budget and failures", () => {
    it("a stuck close is bounded: shutdown still completes inside shutdownTimeoutMs and exits 1", async () => {
        const h = harness({ config: { shutdownTimeoutMs: 2_100, drainTimeoutMs: 0 }, closeAll: () => new Promise(() => {}) });
        const began = Date.now();
        const result = await h.lifecycle.shutdown("SIGTERM");
        const took = Date.now() - began;
        assert.ok(took < 2_100 + 250, `shutdown took ${took} ms, budget 2100`);
        assert.equal(result.exitCode, 1); assert.equal(h.exits[0], 1);
    });
    it("a Redis close that hangs falls back to dropping the socket; the rest of the cleanup still runs", async () => {
        const h = harness({ config: { shutdownTimeoutMs: 2_100, drainTimeoutMs: 0 } });
        (h.deps as any).closeRedis = () => new Promise(() => {});
        const result = await h.lifecycle.shutdown("SIGTERM");
        assert.ok(h.calls.includes("redis-hard") && h.calls.includes("prisma") && h.calls.includes("sentry"));
        assert.equal(result.exitCode, 1); assert.match(result.errors.join("\n"), /close Redis/);
    });
    it("a failing step is recorded and does not stop the later steps (Prisma and Sentry still run)", async () => {
        const h = harness();
        (h.deps as any).closeRedis = async () => { throw new Error("redis boom"); };
        const result = await h.lifecycle.shutdown("SIGTERM");
        assert.ok(h.calls.includes("redis-hard") && h.calls.includes("prisma") && h.calls.includes("sentry"));
        assert.equal(result.exitCode, 1);
    });
    it("a worker or queue that fails to close makes the exit code 1 but the databases are still disconnected", async () => {
        const h = harness({ closeAll: async () => ({ failed: [{ kind: "queue", name: "billing", error: "close timed out" }] }) });
        const result = await h.lifecycle.shutdown("SIGTERM");
        assert.equal(result.exitCode, 1); assert.match(result.errors[0], /close queue billing/);
        assert.ok(h.calls.includes("prisma"));
    });
    it("Prisma and Sentry receive budgets that fit inside what is left, never more than the whole budget", async () => {
        const h = harness();
        await h.lifecycle.shutdown("SIGTERM");
        assert.ok(h.dbArgs[0].drainTimeoutMs > 0 && h.dbArgs[0].drainTimeoutMs <= CONFIG.shutdownTimeoutMs);
        assert.ok(h.flushBudgets[0] > 0 && h.flushBudgets[0] <= CONFIG.shutdownTimeoutMs);
    });
});

describe("configuration", () => {
    it("accepts the shipped defaults (25 s total, 15 s drain)", () => {
        validateLifecycleConfig({ shutdownTimeoutMs: 25_000, drainTimeoutMs: 15_000, startupTimeoutMs: 30_000 });
    });
    it("refuses a drain that leaves less than the cleanup reserve, and nonsense numbers", () => {
        assert.throws(() => validateLifecycleConfig({ shutdownTimeoutMs: 10_000, drainTimeoutMs: 10_000 - MIN_CLEANUP_RESERVE_MS + 1, startupTimeoutMs: 1000 }), /largest allowed drain is 8000/);
        assert.throws(() => validateLifecycleConfig({ shutdownTimeoutMs: 0, drainTimeoutMs: 0, startupTimeoutMs: 1000 }));
        assert.throws(() => validateLifecycleConfig({ shutdownTimeoutMs: 5000, drainTimeoutMs: -1, startupTimeoutMs: 1000 }));
        assert.throws(() => validateLifecycleConfig({ shutdownTimeoutMs: 5000, drainTimeoutMs: 1.5, startupTimeoutMs: 1000 }));
        assert.throws(() => validateLifecycleConfig({ shutdownTimeoutMs: 5000, drainTimeoutMs: 1000, startupTimeoutMs: 0 }));
    });
    it("a drain of 0 is allowed (close immediately, force whatever is running)", () => {
        validateLifecycleConfig({ shutdownTimeoutMs: 5000, drainTimeoutMs: 0, startupTimeoutMs: 1000 });
    });
});

describe("closeSharedRedis", () => {
    const fake = (status: string) => { const log: string[] = []; const c: any = { status, quit: async () => { log.push("quit"); setTimeout(() => { c.status = "end"; c.cb?.(); }, 5); }, disconnect: () => { log.push("disconnect"); }, once: (_e: string, cb: () => void) => { c.cb = cb; } }; return { log, c }; };
    it("sends QUIT to a connected client and returns only after the socket has really ended", async () => { const f = fake("ready"); await closeSharedRedis(f.c); assert.deepEqual(f.log, ["quit"]); assert.equal(f.c.status, "end"); });
    it("drops a client that never connected (lazyConnect) without opening a connection just to close it", async () => { const f = fake("wait"); await closeSharedRedis(f.c); assert.deepEqual(f.log, ["disconnect"]); });
});

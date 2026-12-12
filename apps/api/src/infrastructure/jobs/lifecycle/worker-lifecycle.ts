import type { JobResourceRegistry, InFlightJob } from "./resource-registry";

/*
|--------------------------------------------------------------------------
| WORKER LIFECYCLE (R0.7)
| start():    runs the start-up steps under a deadline. If any step fails or the deadline passes, everything already created
|             is cleaned up and the ORIGINAL error is rethrown, so the caller's process-level handler (worker.ts) reports it and exits.
| shutdown(): one idempotent coordinator for SIGTERM, SIGINT and start-up failure. Every caller gets the same promise.
|
| Start-up and shutdown never overlap. The start-up work is tracked as one promise and gets a cancel signal (`ctx.signal`). If a signal or the
| start-up deadline arrives while it is still running, the signal is aborted and shutdown WAITS for that work to finish before it pauses,
| closes or disconnects ANYTHING. An operation that is already running (an `upsertJobScheduler` call, say) cannot be cancelled, so it is
| awaited, against Redis and queues that are still open. The wait lasts until only MIN_CLEANUP_RESERVE_MS of the shutdown budget is left.
| If start-up has still not stopped by then, shutdown does NOT tear anything down underneath it: it HARD-EXITS with code 1 and leaves the
| resources to the operating system (process exit closes every socket). Teardown therefore only ever runs when start-up is finished.
| Exit contract for a signal that arrives DURING start-up: it is a requested stop, not a failure. start() rejects with
| StartupInterruptedError, cleanup runs, and the exit code follows the cleanup (0 = clean, 1 = not clean). A start-up that FAILS or times
| out rejects with its original error and worker.ts exits 1.
|
| Shutdown order (each later step waits for the one before, so nothing is closed while jobs still use it):
|   0 settle start-up        only when start-up was still running: abort it and wait for it to stop (until MIN_CLEANUP_RESERVE_MS is left);
|                           if it has not stopped by then: hard exit 1, no teardown at all
|   1 stop accepting work   every Worker is paused: no new job is fetched, running jobs continue
|   2 drain                 wait for running jobs, at most `drainTimeoutMs`
|   3 close workers         if the drain finished: normal close. If the deadline passed: FORCED close (the unfinished jobs are
|                           logged, BullMQ stops renewing their locks and recovers them as stalled jobs - see docs)
|   4 close queues          queue.close() only: recurring scheduler definitions stay in Redis
|   5 close Redis           the shared connection
|   6 disconnect databases  disconnectPrisma(): public pool and every tenant pool
|   7 flush Sentry          with whatever budget remains
|   8 exit                  0 = everything finished and closed cleanly; 1 = jobs were abandoned, a close failed, or the budget ran out
| The whole sequence is bounded by `shutdownTimeoutMs`; a watchdog exits 1 if it is ever exceeded.
| SIGTERM/SIGINT handlers stay installed until cleanup has finished, so a repeated signal joins the same in-flight shutdown (it never
| starts a second cleanup and never falls through to Node's default "terminate now").
|--------------------------------------------------------------------------
*/
export interface WorkerLifecycleConfig {
    /** Whole budget, signal to exit. */
    shutdownTimeoutMs: number;
    /** Part of the budget in which running jobs may finish. */
    drainTimeoutMs:    number;
    /** Deadline for start() */
    startupTimeoutMs:  number;
}

/** Time that must remain after the drain for closing workers, queues, Redis, the databases and Sentry. */
export const MIN_CLEANUP_RESERVE_MS = 2_000;

export function validateLifecycleConfig(c: WorkerLifecycleConfig): WorkerLifecycleConfig {
    const whole = (v: number, min: number) => Number.isSafeInteger(v) && v >= min;
    if (!whole(c.shutdownTimeoutMs, 1)) throw new Error("WORKER_SHUTDOWN_TIMEOUT_MS must be a whole number of milliseconds, at least 1");
    if (!whole(c.drainTimeoutMs, 0))    throw new Error("WORKER_DRAIN_TIMEOUT_MS must be a whole number of milliseconds, 0 or more");
    if (!whole(c.startupTimeoutMs, 1))  throw new Error("WORKER_STARTUP_TIMEOUT_MS must be a whole number of milliseconds, at least 1");
    if (c.drainTimeoutMs > c.shutdownTimeoutMs - MIN_CLEANUP_RESERVE_MS) {
        throw new Error(`WORKER_DRAIN_TIMEOUT_MS (${c.drainTimeoutMs}) must leave at least ${MIN_CLEANUP_RESERVE_MS} ms of WORKER_SHUTDOWN_TIMEOUT_MS (${c.shutdownTimeoutMs}) for closing connections; the largest allowed drain is ${Math.max(0, c.shutdownTimeoutMs - MIN_CLEANUP_RESERVE_MS)}`);
    }
    return c;
}

export interface LifecycleLogger { info(msg: string, extra?: unknown): void; warn(msg: string, extra?: unknown): void; error(msg: string, extra?: unknown): void }
export interface SignalSource { on(signal: string, handler: () => void): unknown; off(signal: string, handler: () => void): unknown }

export interface LifecycleDeps {
    registry:           Pick<JobResourceRegistry, "stopAcceptingWork" | "waitForIdle" | "closeAll" | "activeJobs">;
    /** Closes the shared Redis connection gracefully. Must reject or hang if it cannot; the lifecycle bounds it and then calls disconnectRedisNow. */
    closeRedis:         () => Promise<void>;
    /** Last resort: drop the Redis socket immediately. */
    disconnectRedisNow: () => void;
    /** disconnectPrisma */
    disconnectDatabase: (opts: { drainTimeoutMs: number }) => Promise<void>;
    /** Sentry.flush */
    flushTelemetry:     (timeoutMs: number) => Promise<unknown>;
    exit:               (code: number) => void;
    log:                LifecycleLogger;
    signals?:           SignalSource;
    now?:               () => number;
}

export interface ShutdownResult {
    reason:     string;
    clean:      boolean;
    /** The drain deadline passed with jobs still running. */
    forced:     boolean;
    unfinished: InFlightJob[];
    errors:     string[];
    durationMs: number;
    exitCode:   0 | 1;
}

const withTimeout = <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
    let timer: NodeJS.Timeout;
    return Promise.race([
        work,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), Math.max(1, ms)); }),
    ]).finally(() => clearTimeout(timer));
};

/** What start() hands to the start-up function. Every awaited step should observe `signal` (or call throwIfCancelled) between its operations. */
export interface StartupContext {
    /** Aborted when start-up must stop: the deadline passed or a shutdown signal arrived. `signal.reason` is the error to throw. */
    signal: AbortSignal;
    throwIfCancelled(): void;
}

/** Shutdown (SIGTERM/SIGINT) began while start-up was still running. This is a requested stop, not a start-up failure. */
export class StartupInterruptedError extends Error {
    constructor(reason: string) { super(`Shutdown began during start-up (${reason})`); this.name = "StartupInterruptedError"; }
}

export class StartupTimeoutError extends Error {
    constructor(ms: number) { super(`Worker start-up did not finish within ${ms} ms (WORKER_STARTUP_TIMEOUT_MS)`); this.name = "StartupTimeoutError"; }
}

export class WorkerLifecycle {
    private readonly config: WorkerLifecycleConfig;
    private readonly now: () => number;
    private shutdownPromise?: Promise<ShutdownResult>;
    private uninstall: Array<() => void> = [];
    private started = false;
    private startup?: { abort: AbortController; settled: Promise<void>; done: boolean };

    constructor(private readonly deps: LifecycleDeps, config: WorkerLifecycleConfig) {
        this.config = validateLifecycleConfig(config);
        this.now = deps.now ?? Date.now;
    }

    get isShuttingDown(): boolean { return this.shutdownPromise !== undefined; }
    get isStarted(): boolean { return this.started; }

    /**
     * Runs `init` (create workers, register schedulers, ...). Resolves only when it has finished. On failure or timeout everything that
     * was created is cleaned up first, then the original error is thrown. Signal handlers are installed first, so a SIGTERM during
     * start-up also cleans up.
     */
    async start(init: (ctx: StartupContext) => Promise<void>): Promise<void> {
        if (this.started || this.isShuttingDown) throw new Error("WorkerLifecycle.start() can only run once");
        this.installSignalHandlers();

        const abort = new AbortController();
        const ctx: StartupContext = { signal: abort.signal, throwIfCancelled: () => abort.signal.throwIfAborted() };
        // The one tracked start-up promise. Run it from a microtask so a synchronous throw in `init` is also a rejection.
        const running = Promise.resolve().then(() => init(ctx));
        const state = { abort, done: false, settled: Promise.resolve() };
        state.settled = running.then(
            () => { state.done = true; },
            (err) => { state.done = true; if (!abort.signal.aborted) return; this.deps.log.warn("Start-up work stopped after cancellation", err instanceof Error ? err.message : err); },
        );
        this.startup = state;

        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                const err = new StartupTimeoutError(this.config.startupTimeoutMs);
                abort.abort(err);                     // tell the in-flight work to stop; cleanup waits for it before closing anything
                reject(err);
            }, this.config.startupTimeoutMs);
        });
        const interrupted = new Promise<never>((_, reject) => { this.onStartupInterrupted = (why) => reject(new StartupInterruptedError(why)); });
        interrupted.catch(() => {});                // may never be awaited if start-up wins the race
        try {
            await Promise.race([running, deadline, interrupted]);
            if (this.isShuttingDown) throw new StartupInterruptedError("signal arrived as start-up finished");
            this.started = true;
        } catch (err) {
            if (err instanceof StartupInterruptedError) this.deps.log.warn(`Start-up interrupted: ${err.message}`);
            else this.deps.log.error("Worker start-up failed; cleaning up what was already created", err);
            await this.runShutdown(err instanceof StartupInterruptedError ? "interrupted-startup" : "startup-failure");
            throw err;
        } finally {
            if (timer) clearTimeout(timer);
            this.onStartupInterrupted = undefined;
        }
    }

    private onStartupInterrupted?: (reason: string) => void;

    /** Called at the very start of every cleanup: if start-up is still running, tell it to stop. */
    private cancelStartup(reason: string): void {
        const s = this.startup;
        if (!s || s.done) return;
        if (!s.abort.signal.aborted) s.abort.abort(new StartupInterruptedError(reason));
        this.onStartupInterrupted?.(reason);
    }

    installSignalHandlers(): void {
        const source = this.deps.signals;
        if (!source || this.uninstall.length) return;
        for (const signal of ["SIGTERM", "SIGINT"] as const) {
            const handler = () => { void this.shutdown(signal); };
            source.on(signal, handler);
            this.uninstall.push(() => source.off(signal, handler));
        }
    }

    /** Cleans up and then exits the process. Safe to call any number of times, from any number of signals. */
    shutdown(reason: string): Promise<ShutdownResult> {
        if (this.shutdownPromise) {
            this.deps.log.warn(`Shutdown already in progress; ignoring repeated "${reason}"`);
            return this.shutdownPromise;
        }
        const run = this.runShutdown(reason).then(result => { this.deps.exit(result.exitCode); return result; });
        this.shutdownPromise = run;           // set synchronously: a second signal in the same tick sees it
        return run;
    }

    /** The cleanup itself, without exit(). Used directly by start() so the caller's error handler decides the exit. */
    private runShutdown(reason: string): Promise<ShutdownResult> {
        if (this.shutdownPromise) return this.shutdownPromise;
        this.cancelStartup(reason);           // synchronous, before cleanup's first await
        const run = this.cleanup(reason);
        this.shutdownPromise = run;
        return run;
    }

    private async cleanup(reason: string): Promise<ShutdownResult> {
        const { deps, config } = this;
        const startedAt = this.now();
        const deadline  = startedAt + config.shutdownTimeoutMs;
        const remaining = () => Math.max(0, deadline - this.now());
        const errors: string[] = [];
        const note = (step: string, err: unknown) => { const m = `${step}: ${err instanceof Error ? err.message : String(err)}`; errors.push(m); deps.log.error(m, err); };
        // The SIGTERM/SIGINT handlers stay installed for the whole shutdown window: a repeated signal reaches shutdown(),
        // which returns this same in-flight promise. They are removed only in the `finally` below, after cleanup has finished.

        let watchdog: NodeJS.Timeout | undefined;
        const budgetExceeded = new Promise<ShutdownResult>(resolve => {
            watchdog = setTimeout(() => {
                deps.log.error(`Shutdown exceeded its ${config.shutdownTimeoutMs} ms budget; exiting now`);
                resolve({ reason, clean: false, forced: true, unfinished: deps.registry.activeJobs(), errors: [...errors, "shutdown budget exceeded"], durationMs: this.now() - startedAt, exitCode: 1 });
            }, config.shutdownTimeoutMs);
        });

        const sequence = async (): Promise<ShutdownResult> => {
            // 0. start-up still running? It must be completely finished BEFORE anything is closed: a running Redis command (for example an
            //    upsertJobScheduler) cannot be cancelled, so it is awaited with Redis and the queues still open. If it has not finished by the
            //    time only the cleanup reserve is left, do NOT tear down underneath it: hard exit (exit 1), the OS closes the sockets.
            const startup = this.startup;
            if (startup && !startup.done) {
                const waitMs = Math.max(1, remaining() - MIN_CLEANUP_RESERVE_MS);
                deps.log.info(`Shutdown requested (${reason}) while start-up is still running; waiting up to ${waitMs} ms for it to finish before closing anything`);
                let waitTimer: NodeJS.Timeout | undefined;
                const stopped = await Promise.race([
                    startup.settled.then(() => true),
                    new Promise<boolean>(resolve => { waitTimer = setTimeout(() => resolve(false), waitMs); }),
                ]);
                if (waitTimer) clearTimeout(waitTimer);
                if (!stopped) {
                    note("start-up work still running at the shutdown deadline", new Error(`not finished after ${waitMs} ms; hard exit, nothing was closed underneath it`));
                    deps.log.error("Start-up work cannot be cancelled and is still running; exiting now WITHOUT closing workers, queues, Redis or the databases (the operating system closes them)");
                    return { reason, clean: false, forced: true, unfinished: deps.registry.activeJobs(), errors, durationMs: this.now() - startedAt, exitCode: 1 };
                }
            }

            // Logged here, after step 0, so "started" means the teardown itself (pausing, closing) begins now.
            deps.log.info(`Shutdown started (${reason}); drain ${config.drainTimeoutMs} ms of ${config.shutdownTimeoutMs} ms`);

            // 1. stop accepting work
            try { await deps.registry.stopAcceptingWork(); } catch (err) { note("stop accepting work", err); }

            // 2. drain
            const drainBudget = Math.min(config.drainTimeoutMs, remaining());
            const drained = await deps.registry.waitForIdle(drainBudget);
            const unfinished = drained ? [] : deps.registry.activeJobs();
            if (!drained) {
                deps.log.warn(`Drain deadline (${config.drainTimeoutMs} ms) passed with ${unfinished.length} job(s) unfinished; forcing close so BullMQ can recover them`,
                    unfinished.map(j => ({ worker: j.worker, jobId: j.jobId, runningForMs: this.now() - j.startedAt })));
            }

            // 3 + 4. workers, then queues
            try {
                const { failed } = await deps.registry.closeAll({ force: !drained, perCloseTimeoutMs: Math.max(1, Math.floor(remaining() * 0.4)) });
                for (const f of failed) note(`close ${f.kind} ${f.name}`, f.error);
            } catch (err) { note("close workers and queues", err); }

            // 5. Redis
            try { await withTimeout(deps.closeRedis(), Math.max(1, Math.floor(remaining() * 0.25)), "close Redis"); }
            catch (err) { note("close Redis", err); try { deps.disconnectRedisNow(); } catch { /* already gone */ } }

            // 6. databases
            try {
                const budget = Math.max(1, Math.floor(remaining() * 0.6));
                await withTimeout(deps.disconnectDatabase({ drainTimeoutMs: Math.max(1, Math.floor(budget * 0.8)) }), budget, "disconnect databases");
            } catch (err) { note("disconnect databases", err); }

            // 7. telemetry
            try { await withTimeout(deps.flushTelemetry(remaining()), remaining() + 1, "flush telemetry"); } catch (err) { note("flush telemetry", err); }

            const clean = drained && errors.length === 0;
            const result: ShutdownResult = { reason, clean, forced: !drained, unfinished, errors, durationMs: this.now() - startedAt, exitCode: clean ? 0 : 1 };
            deps.log.info(`Shutdown finished (${clean ? "clean" : "NOT clean"}) in ${result.durationMs} ms`);
            return result;
        };

        try { return await Promise.race([sequence(), budgetExceeded]); }
        finally {
            if (watchdog) clearTimeout(watchdog);
            this.removeSignalHandlers();
        }
    }

    private removeSignalHandlers(): void {
        for (const off of this.uninstall.splice(0)) off();
    }
}

/**
 * Closes an ioredis client. A client that never connected (lazyConnect) is dropped without connecting: sending QUIT would open a
 * connection just to close it. A connected client gets QUIT, which lets queued replies arrive first.
 */
export async function closeSharedRedis(client: { status: string; quit(): Promise<unknown>; disconnect(): void; once(event: "end", cb: () => void): unknown }, endWaitMs = 1_000): Promise<void> {
    if (client.status === "wait" || client.status === "end" || client.status === "close") { client.disconnect(); return; }
    await client.quit();
    // QUIT is answered before the socket is closed; wait for the real close so "closed" means closed.
    if (client.status !== "end") {
        await new Promise<void>(resolve => {
            const timer = setTimeout(() => { client.disconnect(); resolve(); }, endWaitMs);
            client.once("end", () => { clearTimeout(timer); resolve(); });
        });
    }
}

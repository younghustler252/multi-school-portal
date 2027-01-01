import { Queue, Worker, type Job, type QueueOptions, type WorkerOptions, type Processor } from "bullmq";

/*
|--------------------------------------------------------------------------
| JOB RESOURCE REGISTRY (R0.7)
| The ONLY place allowed to construct a BullMQ Queue or Worker. Every queue and worker is recorded here the moment it is
| created, so shutdown (or a failed start-up) can close every one of them, including queues that are created late
| (for example by a dynamic import inside a running job).
|
| States:   open -> draining -> closing -> closed
|   open             : creating a Queue or a Worker is allowed
|   draining         : creating a Queue is still allowed (a job that is still draining may need a queue it has not used yet) but creating a
|                      WORKER throws: shutdown has begun, the worker list is closed once and a late worker would never be closed
|   closing / closed: creating either throws, because nothing would ever close it
| A test (tests/infrastructure/job-resource-registry.test.ts) fails if `new Queue(` / `new Worker(` appears anywhere else in src/.
|--------------------------------------------------------------------------
*/
export type RegistryState = "open" | "draining" | "closing" | "closed";

export interface InFlightJob { worker: string; jobId: string | undefined; jobName: string; startedAt: number }

/** A long-running consumer that is not a BullMQ Worker (the report export loop). `stop()` ends the taking of new work; `done` settles once it has returned. */
export interface BackgroundLoop { stop(): void; done: Promise<void> }

export class JobResourceRegistry {
    private readonly queueList  = new Map<string, Queue>();
    private readonly workerList = new Map<string, Worker>();
    private readonly inFlight   = new Map<symbol, InFlightJob>();
    private readonly loopList   = new Map<string, BackgroundLoop>();
    private readonly idleWaiters = new Set<() => void>();
    private current: RegistryState = "open";

    get state(): RegistryState { return this.current; }
    queues(): Queue[]   { return [...this.queueList.values()]; }
    workers(): Worker[] { return [...this.workerList.values()]; }
    queueNames(): string[]  { return [...this.queueList.keys()]; }
    workerNames(): string[] { return [...this.workerList.keys()]; }
    activeJobs(): InFlightJob[] { return [...this.inFlight.values()]; }

    private assertCanCreate(kind: string, name: string): void {
        if (this.current === "closing" || this.current === "closed") {
            throw new Error(`Cannot create ${kind} "${name}": job resources are ${this.current} (the process is shutting down)`);
        }
        if (kind === "worker" && this.current !== "open") {
            throw new Error(`Cannot create worker "${name}": job resources are ${this.current} (shutdown has begun; workers can only be created before it starts, queues may still be created while jobs drain)`);
        }
    }

    /** Creates and records a Queue. Same arguments as `new Queue(name, opts)`. */
    createQueue<T = any>(name: string, opts: QueueOptions): Queue<T> {
        this.assertCanCreate("queue", name);
        if (this.queueList.has(name)) throw new Error(`Queue "${name}" is already registered`);
        const queue = new Queue<T>(name, opts);
        this.queueList.set(name, queue as Queue);
        return queue;
    }

    /**
     * Creates and records a Worker. Same arguments as `new Worker(name, processor, opts)`. The processor is wrapped only to
     * count the jobs it is running (so shutdown can wait for them); the job, token and signal are passed through untouched and the
     * wrapper keeps the processor's declared arity (BullMQ only passes an abort signal to processors that declare three arguments).
     */
    createWorker<T = any, R = any>(name: string, processor: Processor<T, R>, opts: WorkerOptions): Worker<T, R> {
        this.assertCanCreate("worker", name);
        if (this.workerList.has(name)) throw new Error(`Worker "${name}" is already registered`);
        const tracked = this.track(name, processor);
        const worker = new Worker<T, R>(name, tracked, opts);
        this.workerList.set(name, worker as Worker);
        return worker;
    }

    /** Records a loop so shutdown stops it with the workers and closes nothing while it is still returning. */
    registerLoop(name: string, loop: BackgroundLoop): void {
        this.assertCanCreate("worker", name);
        if (this.loopList.has(name)) throw new Error(`Loop "${name}" is already registered`);
        this.loopList.set(name, loop);
    }

    /** Runs one unit of loop work so the drain waits for it, exactly like a BullMQ job. */
    async runTracked<R>(name: string, jobName: string, fn: () => Promise<R>): Promise<R> {
        const key = Symbol(name);
        this.inFlight.set(key, { worker: name, jobId: undefined, jobName, startedAt: Date.now() });
        try { return await fn(); }
        finally {
            this.inFlight.delete(key);
            if (this.inFlight.size === 0) for (const wake of [...this.idleWaiters]) wake();
        }
    }

    private track<T, R>(name: string, processor: Processor<T, R>): Processor<T, R> {
        const wrapper = (async (job: Job<T, R>, ...rest: any[]) => {
            const key = Symbol(name);
            this.inFlight.set(key, { worker: name, jobId: job?.id, jobName: job?.name, startedAt: Date.now() });
            try { return await (processor as any)(job, ...rest); }
            finally {
                this.inFlight.delete(key);
                if (this.inFlight.size === 0) for (const wake of [...this.idleWaiters]) wake();
            }
        }) as Processor<T, R>;
        Object.defineProperty(wrapper, "length", { value: processor.length });
        return wrapper;
    }

    /**
     * Resolves when every registered worker has connected to Redis. Rejects if one cannot. With `signal`, it also rejects as soon as the
     * signal aborts (with the signal's reason). The readiness checks themselves cannot be cancelled; they are cleaned up when the workers close.
     */
    async waitUntilWorkersReady(opts: { signal?: AbortSignal } = {}): Promise<void> {
        const { signal } = opts;
        signal?.throwIfAborted();
        const ready = Promise.all(this.workers().map(w => w.waitUntilReady())).then(() => undefined);
        if (!signal) return ready;
        await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
            ready.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
        });
    }

    /** Stops handing out new work: every worker stops fetching jobs. Jobs already running continue. Creating queues is still allowed during draining, but creating workers is rejected once draining begins. */
    async stopAcceptingWork(): Promise<void> {
        if (this.current === "open") this.current = "draining";
        for (const loop of this.loopList.values()) loop.stop();
        const results = await Promise.allSettled(this.workers().map(w => w.pause(true)));
        const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failed.length) throw new AggregateError(failed.map(f => f.reason), `${failed.length} worker(s) could not be paused`);
    }

    /** Resolves true when no job is running, false when `timeoutMs` passes first. Never rejects. */
    waitForIdle(timeoutMs: number): Promise<boolean> {
        if (this.inFlight.size === 0) return Promise.resolve(true);
        return new Promise<boolean>(resolve => {
            const timer = setTimeout(() => { this.idleWaiters.delete(onIdle); resolve(false); }, Math.max(0, timeoutMs));
            const onIdle = () => { clearTimeout(timer); this.idleWaiters.delete(onIdle); resolve(true); };
            this.idleWaiters.add(onIdle);
        });
    }

    /**
     * Closes every worker, then every queue (queue.close() leaves recurring job-scheduler definitions in Redis; nothing here removes them).
     * Each close is bounded by `perCloseTimeoutMs` so one stuck connection cannot hold the rest. With `force`, workers are closed without
     * waiting for their running jobs: BullMQ stops renewing their locks and recovers them through its stalled-job check.
     * Returns the names that failed to close.
     */
    async closeAll(opts: { force: boolean; perCloseTimeoutMs: number }): Promise<{ failed: Array<{ kind: "worker" | "queue"; name: string; error: string }> }> {
        const failed: Array<{ kind: "worker" | "queue"; name: string; error: string }> = [];
        const bounded = async (kind: "worker" | "queue", name: string, fn: () => Promise<unknown>) => {
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    fn(),
                    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`close timed out after ${opts.perCloseTimeoutMs} ms`)), Math.max(1, opts.perCloseTimeoutMs)); }),
                ]);
            } catch (err) { failed.push({ kind, name, error: err instanceof Error ? err.message : String(err) }); }
            finally { if (timer) clearTimeout(timer); }
        };

        // From here no new worker can be registered (see assertCanCreate), so this one pass covers every worker that will ever exist.
        if (this.current === "open") this.current = "draining";
        await Promise.all(this.workers().map(w => bounded("worker", w.name, () => w.close(opts.force))));
        // Loops: stop, then wait for them to return. A forced close does not wait: an abandoned item is recovered through its lease.
        for (const loop of this.loopList.values()) loop.stop();
        if (!opts.force) await Promise.all([...this.loopList.entries()].map(([name, loop]) => bounded("worker", name, () => loop.done)));
        // A job that was still draining may have created a queue after the loop above began, so repeat until nothing new appears.
        this.current = "draining";
        const closedQueues = new Set<string>();
        for (;;) {
            const pending = [...this.queueList.entries()].filter(([name]) => !closedQueues.has(name));
            if (pending.length === 0) break;
            pending.forEach(([name]) => closedQueues.add(name));
            await Promise.all(pending.map(([name, q]) => bounded("queue", name, () => q.close())));
        }
        this.current = "closing";
        this.current = "closed";
        return { failed };
    }
}

/** The process-wide registry used by every queue and worker file. */
export const jobResources = new JobResourceRegistry();
export const createQueue  = <T = any>(name: string, opts: QueueOptions) => jobResources.createQueue<T>(name, opts);
export const createWorker = <T = any, R = any>(name: string, processor: Processor<T, R>, opts: WorkerOptions) => jobResources.createWorker<T, R>(name, processor, opts);

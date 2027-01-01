/*
| The render worker runs in its own process, so memory, CPU and event-loop figures are the worker's and not the controller's.
| serveWorker is the child side; WorkerChild is the controller side. They talk over the Node IPC channel.
*/
import { spawn, type ChildProcess } from "node:child_process";
import type { ClassPdfQueueSettings } from "../../src/infrastructure/jobs/queues/class-pdf.settings";
import { ProcessSampler } from "./proc-metrics";
import type { ProcessMetrics } from "./types";
import { createHarnessWorker, type RunJob } from "./worker";
import type { BrowserInfo } from "./browser-info";

type Command = { type: "begin" } | { type: "end" } | { type: "cold" } | { type: "abort" } | { type: "stop" } | { type: "info" };
export type ChildMessage =
	| { type: "ready" } | { type: "begun" } | { type: "cooled" }
	| { type: "active"; jobId: string }
	| { type: "sample"; rssMb: number; eventLoopP99Ms: number }
	| { type: "metrics"; metrics: ProcessMetrics }
	| { type: "info"; info: BrowserInfo | null; error?: string };

export function serveWorker(o: { queueName: string; connection: unknown; runJob: RunJob; settings?: ClassPdfQueueSettings; closeBrowser: () => Promise<void>; browserInfo: () => Promise<BrowserInfo> }): void {
	const send = (m: ChildMessage) => { if (process.connected) process.send?.(m); };
	const sampler = new ProcessSampler((rssMb, eventLoopP99Ms) => send({ type: "sample", rssMb, eventLoopP99Ms }));
	const worker = createHarnessWorker(o.queueName, o.connection, o.runJob, o.settings, jobId => send({ type: "active", jobId }));
	const stop = async () => { await worker.close(true).catch(() => undefined); await o.closeBrowser().catch(() => undefined); process.exit(0); };
	process.on("message", (m: Command) => {
		if (m.type === "begin") { sampler.begin(); send({ type: "begun" }); }
		else if (m.type === "end") send({ type: "metrics", metrics: sampler.end() });
		else if (m.type === "cold") void o.closeBrowser().catch(() => undefined).then(() => send({ type: "cooled" }));
		else if (m.type === "info") void o.browserInfo().then(info => send({ type: "info", info }), e => send({ type: "info", info: null, error: (e as Error).message }));
		else if (m.type === "abort") void o.closeBrowser().catch(() => undefined);
		else void stop();
	});
	process.on("SIGTERM", () => { void stop(); }); process.on("SIGINT", () => { void stop(); });
	process.on("disconnect", () => { void stop(); }); // never outlive the controller
	send({ type: "ready" });
}

export class WorkerChild {
	private readonly messages: ChildMessage[] = [];
	private readonly listeners = new Set<() => void>();
	private constructor(readonly process: ChildProcess) {}

	static async start(args: string[], onSample?: (rssMb: number, eventLoopP99Ms: number) => void, readyMs = 60_000): Promise<WorkerChild> {
		const proc = spawn(process.execPath, [...process.execArgv, ...args], { env: process.env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
		const child = new WorkerChild(proc);
		proc.on("message", (m: ChildMessage) => {
			if (m.type === "sample") return onSample?.(m.rssMb, m.eventLoopP99Ms);
			child.messages.push(m); child.listeners.forEach(f => f());
		});
		proc.on("exit", () => child.listeners.forEach(f => f()));
		if (!(await child.waitFor("ready", readyMs))) { proc.kill("SIGKILL"); throw new Error("child worker did not become ready"); }
		return child;
	}

	get pid(): number | null { return this.process.pid ?? null; }
	get exited(): boolean { return this.process.exitCode !== null || this.process.signalCode !== null; }

	/** The first unread matching message, or null on timeout or if the child has gone. */
	waitFor<T extends ChildMessage["type"]>(type: T, timeoutMs: number, match: (m: Extract<ChildMessage, { type: T }>) => boolean = () => true): Promise<Extract<ChildMessage, { type: T }> | null> {
		return new Promise(resolve => {
			const done = (value: Extract<ChildMessage, { type: T }> | null) => { clearTimeout(timer); this.listeners.delete(check); resolve(value); };
			const check = () => {
				const i = this.messages.findIndex(m => m.type === type && match(m as Extract<ChildMessage, { type: T }>));
				if (i >= 0) done(this.messages.splice(i, 1)[0] as Extract<ChildMessage, { type: T }>);
				else if (this.exited) done(null);
			};
			const timer = setTimeout(() => done(null), timeoutMs);
			this.listeners.add(check);
			check();
		});
	}

	private send(command: Command): void { if (this.process.connected) this.process.send(command); }
	async begin(): Promise<void> { this.send({ type: "begin" }); if (!(await this.waitFor("begun", 10_000))) throw new Error("worker process did not start sampling"); }
	async end(): Promise<ProcessMetrics | null> { this.send({ type: "end" }); return (await this.waitFor("metrics", 10_000))?.metrics ?? null; }
	async info(): Promise<{ info: BrowserInfo | null; error?: string }> { this.send({ type: "info" }); const m = await this.waitFor("info", 60_000); return m ? { info: m.info, error: m.error } : { info: null, error: "worker did not answer the browser info request" }; }
	async cool(): Promise<void> { this.send({ type: "cold" }); if (!(await this.waitFor("cooled", 60_000))) throw new Error("worker process did not close its browser"); }
	abort(): void { this.send({ type: "abort" }); }

	async kill(signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
		if (this.exited) return;
		const gone = new Promise<void>(r => this.process.once("exit", () => r()));
		this.process.kill(signal);
		await gone;
	}

	async stop(graceMs = 5000): Promise<void> {
		if (this.exited) return;
		const gone = new Promise<void>(r => this.process.once("exit", () => r()));
		this.send({ type: "stop" });
		const timer = setTimeout(() => this.process.kill("SIGKILL"), graceMs);
		await gone;
		clearTimeout(timer);
	}
}

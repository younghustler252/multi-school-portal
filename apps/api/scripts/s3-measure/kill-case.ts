/*
| One S2 kill/stall case. A case only counts when it is PROVEN that the process was killed while actively processing the job:
| the victim announced the job, the queue said "active" just before the kill and still said so after the process had exited,
| and the output was not already cached. Recovery then has to be observed: a replacement taking the same job (or the queue failing it as stalled).
*/
import type { JobsOptions, Queue } from "bullmq";
import type { WorkerChild } from "./child";
import type { KillCaseRecord, KillTransition } from "./types";

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const FINAL = ["completed", "failed"];

export interface KillCaseOptions {
	queue: Queue<any>;
	jobId: string;
	data: unknown;
	jobOptions: JobsOptions;
	targetId: string;
	index: number;
	spawnWorker: () => Promise<WorkerChild>;
	isCacheReadable: () => Promise<boolean>;
	activeTimeoutMs: number;
	recoveryBudgetMs: number;
	/** How long the victim is left working before the kill. */
	settleMs: number;
	/** Kills and verifies the end of every process of the run that the worker left behind (Chromium, crashpad). Called right after the kill, before any replacement starts. */
	reap: () => Promise<{ found: number[]; remaining: number[]; /** True when the scan could not see every process it needed to: cleanup cannot be shown to be complete. */ scanIncomplete?: boolean }>;
}

export async function runKillCase(o: KillCaseOptions): Promise<KillCaseRecord> {
	const problems: string[] = [];
	const transitions: KillTransition[] = [];
	const note = (event: string, pid: number | null = null) => transitions.push({ atMs: Date.now(), event, pid });
	let orphansFound = 0, orphansRemaining = 0;
	let killedAtMs: number | null = null, replacement: WorkerChild | null = null, reclaimed = false, finalState = "not-run";
	const victim = await o.spawnWorker();
	let victimPid = victim.pid;
	try {
		const job = await o.queue.add("render", o.data, { ...o.jobOptions, jobId: o.jobId });
		note("enqueued");
		const active = await victim.waitFor("active", o.activeTimeoutMs, m => m.jobId === o.jobId);
		if (!active) problems.push("the victim never started the job");
		else {
			note("active", victim.pid);
			await sleep(o.settleMs);
			const before = await job.getState();
			note(`state before kill: ${before}`);
			if (before !== "active") problems.push(`the job was "${before}", not active, at the kill`);
			else if (await o.isCacheReadable()) problems.push("the output was already cached, so the kill did not interrupt the work");
		}
		if (!problems.length) {
			killedAtMs = Date.now();
			await victim.kill("SIGKILL");
			note("killed", victim.pid);
			const after = await job.getState();
			note(`state after exit: ${after}`);
			if (after !== "active") problems.push(`the job was "${after}" once the process had exited, so it finished before dying`);
			const reaped = await o.reap();
			orphansFound = reaped.found.length; orphansRemaining = reaped.remaining.length;
			note(`orphans after the kill: ${orphansFound} found, ${orphansRemaining} remaining`);
			if (reaped.scanIncomplete) problems.push("the process scan after the kill was incomplete, so it cannot be shown that no browser process of this run is left");
			if (orphansRemaining) problems.push(`${orphansRemaining} browser/worker process(es) of this run are still alive after the reap; the run is not isolated`);
		}
		if (!problems.length) {
			replacement = await o.spawnWorker();
			note("replacement ready", replacement.pid);
			const stop = Date.now() + o.recoveryBudgetMs;
			let state = "";
			for (;;) {
				state = await job.getState();
				if (!reclaimed && (await replacement.waitFor("active", 1, m => m.jobId === o.jobId))) { reclaimed = true; note("reclaimed: replacement is processing", replacement.pid); }
				if (FINAL.includes(state) || Date.now() > stop) break;
				await sleep(100);
			}
			if (!reclaimed && (await replacement.waitFor("active", 500, m => m.jobId === o.jobId))) { reclaimed = true; note("reclaimed: replacement is processing", replacement.pid); }
			finalState = FINAL.includes(state) ? state : "timeout";
			note(`final: ${finalState}`);
			const stalledOut = state === "failed" && /stalled/i.test((await o.queue.getJob(o.jobId))?.failedReason ?? "");
			if (!reclaimed && !stalledOut) problems.push("no reclaim or further attempt was observed");
			if (!FINAL.includes(state)) problems.push("the job did not finish within the recovery budget");
		}
		const final = await o.queue.getJob(o.jobId);
		if (finalState === "not-run") finalState = (await final?.getState()) ?? "unknown";
		const cacheReadable = await o.isCacheReadable();
		const ok = problems.length === 0;
		const recovered = ok && finalState === "completed" && cacheReadable;
		const recoveredAtMs = recovered ? Date.now() : null;
		return {
			kind: "kill", targetId: o.targetId, index: o.index, ok, problems, victimPid, replacementPid: replacement?.pid ?? null, transitions,
			killedAtMs, recoveredAtMs, recoveryMs: recoveredAtMs && killedAtMs ? recoveredAtMs - killedAtMs : null,
			finalState, attemptsMade: final?.attemptsMade ?? null, failedReason: final?.failedReason ?? null, cacheReadable,
			orphansFoundAfterKill: orphansFound, orphansRemaining,
		};
	} finally {
		await victim.kill("SIGKILL");
		await replacement?.stop();
		await o.reap().catch(() => undefined);
	}
}

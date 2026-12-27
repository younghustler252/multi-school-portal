/*
| Harness worker against a REAL Redis and BullMQ, using a uniquely named harness queue and a fake job body (no browser, no database, no storage):
| the job runs with the S2 job and worker options, returns its timings through the job record, and the queue can be removed again.
| Redis comes from REDIS_HOST / REDIS_PORT; if it cannot be reached the test skips locally and FAILS in CI.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Queue, Worker } from "bullmq";
import { RUN_ENV, reapProcesses } from "../../scripts/s3-measure/procs";
import { WorkerChild } from "../../scripts/s3-measure/child";
import { runKillCase } from "../../scripts/s3-measure/kill-case";
import { createHarnessQueue, createHarnessWorker, harnessJobOptions, isolatedQueueName } from "../../scripts/s3-measure/worker";
import { classPdfWorkerOptions } from "../../src/infrastructure/jobs/queues/class-pdf.settings";

let conn: any, ok = false, why = "";
let queue: Queue | undefined, worker: Worker | undefined;

describe("harness worker on an isolated queue (real Redis)", () => {
	before(async () => {
		({ redisConnection: conn } = await import("../../src/infrastructure/jobs/connection"));
		try {
			if (conn.status === "wait") await conn.connect();
			else if (conn.status !== "ready") await new Promise<void>((res, rej) => { const t = setTimeout(() => rej(new Error(`Redis not ready (${conn.status})`)), 5000); conn.once("ready", () => { clearTimeout(t); res(); }); });
			await conn.ping(); ok = true;
		} catch (e) { why = (e as Error).message; if (process.env.CI) throw e; }
	});
	const fixture = path.resolve(__dirname, "fixtures/s3-fake-worker.ts");
	const data = { schoolId: "s", tenantSchema: "school_x", termId: "t", classId: "c", include: "published" as const };

	const killCase = async (jobMs: number, settleMs: number) => {
		const name = isolatedQueueName(randomBytes(4).toString("hex"));
		const q = createHarnessQueue(name, conn);
		const runId = `t${randomBytes(4).toString("hex")}`;
		process.env[RUN_ENV] = runId;
		try {
			return await runKillCase({
				reap: async () => { const r = await reapProcesses({ runId }); return { found: r.found, remaining: r.remaining.map(p => p.pid) }; },
				queue: q, jobId: "k1", data, jobOptions: harnessJobOptions(), targetId: "t", index: 0,
				spawnWorker: () => WorkerChild.start([fixture, name, String(jobMs)]),
				isCacheReadable: async () => (await q.getJob("k1"))?.returnvalue != null,
				activeTimeoutMs: 20_000, settleMs, recoveryBudgetMs: 30_000,
			});
		} finally {
			delete process.env[RUN_ENV];
			await q.obliterate({ force: true }).catch(() => undefined);
			await q.close();
		}
	};

	it("measures inside the worker process, not the controller", async (t) => {
		if (!ok) return t.skip(why);
		const child = await WorkerChild.start([fixture, isolatedQueueName(randomBytes(4).toString("hex")), "1"]);
		try {
			await child.begin();
			const metrics = await child.end();
			assert.equal(metrics!.workerPid, child.pid);
			assert.notEqual(metrics!.workerPid, process.pid);
			assert.ok(metrics!.workerRssPeakMb > 0);
		} finally { await child.stop(); }
	});

	it("records a recovery only after killing a processing job and seeing it reclaimed", async (t) => {
		if (!ok) return t.skip(why);
		const rec = await killCase(3000, 200);
		assert.deepEqual(rec.problems, []);
		assert.equal(rec.ok, true);
		assert.equal(rec.finalState, "completed");
		assert.ok(rec.victimPid && rec.replacementPid && rec.victimPid !== rec.replacementPid);
		const events = rec.transitions.map(e => e.event);
		assert.ok(events.includes("state before kill: active") && events.includes("state after exit: active"));
		assert.ok(events.includes("reclaimed: replacement is processing"));
		assert.ok(rec.recoveryMs! > 0);
		assert.equal(rec.orphansRemaining, 0);
		assert.ok(events.some(e => /^orphans after the kill: \d+ found, 0 remaining$/.test(e)));
	});

	it("fails the case when the process scan after the kill was incomplete", async (t) => {
		if (!ok) return t.skip(why);
		const name = isolatedQueueName(randomBytes(4).toString("hex"));
		const q = createHarnessQueue(name, conn);
		try {
			const rec = await runKillCase({
				queue: q, jobId: "k3", data, jobOptions: harnessJobOptions(), targetId: "t", index: 0,
				spawnWorker: () => WorkerChild.start([fixture, name, "3000"]),
				isCacheReadable: async () => false, activeTimeoutMs: 20_000, settleMs: 200, recoveryBudgetMs: 30_000,
				reap: async () => ({ found: [], remaining: [], scanIncomplete: true }),
			});
			assert.equal(rec.ok, false);
			assert.match(rec.problems.join(" "), /scan after the kill was incomplete/);
		} finally { await q.obliterate({ force: true }).catch(() => undefined); await q.close(); }
	});

	it("fails the case when a process of the run survives the cleanup", async (t) => {
		if (!ok) return t.skip(why);
		const name = isolatedQueueName(randomBytes(4).toString("hex"));
		const q = createHarnessQueue(name, conn);
		try {
			const rec = await runKillCase({
				queue: q, jobId: "k2", data, jobOptions: harnessJobOptions(), targetId: "t", index: 0,
				spawnWorker: () => WorkerChild.start([fixture, name, "3000"]),
				isCacheReadable: async () => false, activeTimeoutMs: 20_000, settleMs: 200, recoveryBudgetMs: 30_000,
				reap: async () => ({ found: [4242], remaining: [4242] }),
			});
			assert.equal(rec.ok, false);
			assert.equal(rec.orphansRemaining, 1);
			assert.match(rec.problems.join(" "), /still alive/);
		} finally { await q.obliterate({ force: true }).catch(() => undefined); await q.close(); }
	});

	it("fails the case when the job finished before the kill", async (t) => {
		if (!ok) return t.skip(why);
		const rec = await killCase(20, 800);
		assert.equal(rec.ok, false);
		assert.equal(rec.killedAtMs, null);
		assert.equal(rec.recoveredAtMs, null);
		assert.match(rec.problems.join(" "), /not active/);
	});

	after(async () => { await worker?.close(true).catch(() => undefined); await queue?.obliterate({ force: true }).catch(() => undefined); await queue?.close().catch(() => undefined); conn?.disconnect?.(); });

	it("runs a job with the S2 options and returns timings; the queue is removable", async (t) => {
		if (!ok) return t.skip(why);
		const name = isolatedQueueName(randomBytes(4).toString("hex"));
		queue = createHarnessQueue(name, conn);
		worker = createHarnessWorker(name, conn, async () => ({ gatherPlanMs: 1, cacheReadMs: 2, renderMs: 3, cacheWriteMs: 4, cacheEvictMs: 5, pdfBytes: 6, rendered: true }));
		assert.equal((worker.opts as { concurrency?: number }).concurrency, classPdfWorkerOptions().concurrency);
		const opts = harnessJobOptions();
		const job = await queue.add("render", { schoolId: "s", tenantSchema: "school_x", termId: "t", classId: "c", include: "published" }, { jobId: "j1", ...opts });
		assert.equal(job.opts.attempts, opts.attempts);
		for (const stop = Date.now() + 10000; Date.now() < stop && (await job.getState()) !== "completed";) await new Promise(r => setTimeout(r, 50));
		const done = await queue.getJob("j1");
		assert.equal(await done!.getState(), "completed");
		assert.equal(done!.returnvalue.phases.renderMs, 3);
		assert.ok(done!.returnvalue.finishedAtMs >= done!.returnvalue.startedAtMs);
		await worker.close(true);
		await queue.obliterate({ force: true });
		assert.equal((await queue.getJobCounts()).completed, 0);
	});
});

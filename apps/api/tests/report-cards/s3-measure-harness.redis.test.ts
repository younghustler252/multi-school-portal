/*
| Harness worker against a REAL Redis and BullMQ, using a uniquely named harness queue and a fake job body (no browser, no database, no storage):
| the job runs with the S2 job and worker options, returns its timings through the job record, and the queue can be removed again.
| Redis comes from REDIS_HOST / REDIS_PORT; if it cannot be reached the test skips locally and FAILS in CI.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Queue, Worker } from "bullmq";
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

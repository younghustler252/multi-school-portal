/*
| R2.4 S2 against a REAL Redis and REAL BullMQ: failed and completed re-enqueue, retry exhaustion, duplicate safety, active-job protection,
| retention by count and by age with a bounded cleanup, and stalled-job recovery. Each test uses its own uniquely named queue, so nothing here
| can touch the production queue or be picked up by a real worker. Times are shortened through the same settings object production reads.
| Redis comes from REDIS_HOST / REDIS_PORT. If it cannot be reached the tests skip locally and FAIL in CI.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Queue, Worker, type Job } from "bullmq";
import { classPdfJobId } from "../../src/modules/report-cards/services/class-pdf-job-id";
import { CLASS_PDF_QUEUE_DEFAULTS, classPdfWorkerOptions, type ClassPdfQueueSettings } from "../../src/infrastructure/jobs/queues/class-pdf.settings";
import type { ClassPdfJob } from "../../src/infrastructure/jobs/queues/class-pdf.queue";

let reachable = false, reason = "";
let redisConnection: any, enqueueClassPdf: typeof import("../../src/infrastructure/jobs/queues/class-pdf.queue").enqueueClassPdf, cleanClassPdfJobs: typeof import("../../src/infrastructure/jobs/queues/class-pdf.queue").cleanClassPdfJobs;
const queues: Queue<ClassPdfJob>[] = [];
const workers: Worker[] = [];

const fast = (o: Partial<ClassPdfQueueSettings> = {}): ClassPdfQueueSettings => ({ ...CLASS_PDF_QUEUE_DEFAULTS, backoffDelayMs: 50, ...o });
const newQueue = () => { const q = new Queue<ClassPdfJob>(`test-class-pdf-${randomUUID()}`, { connection: redisConnection }); queues.push(q); return q; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => Promise<boolean>, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await sleep(50); } throw new Error(`timed out waiting for ${what}`); };
const data = (): ClassPdfJob => ({ schoolId: randomUUID(), tenantSchema: "school_x", termId: randomUUID(), classId: randomUUID(), template: "classic", include: "published" });
const idOf = (d: ClassPdfJob, hash = "0123456789abcdef") => classPdfJobId({ ...d, template: d.template!, contentHash: hash });
const work = (q: Queue<ClassPdfJob>, fn: (job: Job<ClassPdfJob>) => Promise<unknown>, s: ClassPdfQueueSettings = fast(), extra: object = {}) => {
	const w = new Worker<ClassPdfJob>(q.name, fn as never, { connection: redisConnection, ...classPdfWorkerOptions(s), ...extra });
	w.on("error", () => undefined);
	workers.push(w);
	return w;
};
const stateOf = async (q: Queue<ClassPdfJob>, id: string) => (await q.getJob(id))?.getState();

describe("class PDF retry and recovery against real BullMQ and Redis", () => {
	before(async () => {
		({ redisConnection } = await import("../../src/infrastructure/jobs/connection"));
		({ enqueueClassPdf, cleanClassPdfJobs } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue"));
		try {
			if (redisConnection.status === "wait") await redisConnection.connect();
			else if (redisConnection.status !== "ready") await new Promise<void>((resolve, reject) => { const t = setTimeout(() => reject(new Error(`Redis not ready (${redisConnection.status})`)), 5000); redisConnection.once("ready", () => { clearTimeout(t); resolve(); }); });
			assert.equal(await redisConnection.ping(), "PONG"); reachable = true;
		}
		catch (e) { reason = (e as Error).message; if (process.env.CI) throw new Error(`Redis is required in CI for the R2.4 S2 tests: ${reason}`); }
	});
	after(async () => {
		await Promise.all(workers.map(w => w.close(true).catch(() => undefined)));
		for (const q of queues) { if (reachable) await q.obliterate({ force: true }).catch(() => undefined); await q.close().catch(() => undefined); }
		const { classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		await classPdfQueue.close().catch(() => undefined);
		redisConnection.disconnect();
	});
	const run = (name: string, fn: () => Promise<void>) => it(name, async t => { if (!reachable) { t.skip(`Redis not reachable (${reason})`); return; } await fn(); });

	run("retry exhaustion: a job that always fails runs exactly `attempts` times, then stays failed", async () => {
		const q = newQueue(), d = data(), id = idOf(d);
		let runs = 0;
		work(q, async () => { runs++; throw new Error("render failed"); });
		assert.equal(await enqueueClassPdf(id, d, q, fast()), "added");
		await until("terminal failure", async () => (await stateOf(q, id)) === "failed");
		await sleep(400);
		assert.equal(runs, 2, "bounded: exactly the configured attempts");
		const job = await q.getJob(id);
		assert.equal(job!.attemptsMade, 2);
		assert.match(job!.failedReason, /render failed/);
	});

	run("a failed job is re-enqueued by a new request and can then succeed (the retention window no longer blocks it)", async () => {
		const q = newQueue(), d = data(), id = idOf(d);
		let healthy = false, runs = 0;
		work(q, async () => { runs++; if (!healthy) throw new Error("boom"); });
		await enqueueClassPdf(id, d, q, fast());
		await until("failed", async () => (await stateOf(q, id)) === "failed");
		assert.equal(await q.add("render", d, { jobId: id }).then(j => j.id).then(async () => stateOf(q, id)), "failed", "plain BullMQ add is ignored while the failed record is retained");
		healthy = true;
		const before = runs;
		assert.equal(await enqueueClassPdf(id, d, q, fast()), "replaced");
		await until("completed", async () => (await stateOf(q, id)) === "completed");
		assert.ok(runs > before, "the job really ran again");
	});

	run("a completed record is replaced when its PDF is missing, so the render runs again", async () => {
		const q = newQueue(), d = data(), id = idOf(d);
		let runs = 0;
		work(q, async () => { runs++; });
		await enqueueClassPdf(id, d, q, fast());
		await until("completed", async () => (await stateOf(q, id)) === "completed");
		assert.equal(runs, 1);
		assert.equal(await enqueueClassPdf(id, d, q, fast()), "replaced");
		await until("second run", async () => runs === 2 && (await stateOf(q, id)) === "completed");
	});

	run("duplicate requests are safe: concurrent adds make one job, and an active job is neither duplicated nor removed", async () => {
		const q = newQueue(), d = data(), id = idOf(d);
		const outcomes = await Promise.all(Array.from({ length: 10 }, () => enqueueClassPdf(id, d, q, fast())));
		assert.ok(outcomes.every(o => o === "added" || o === "existing"), "the outcome label is advisory under a race; the single job below is what matters");
		assert.equal((await q.getJobs(["waiting", "active", "delayed"])).filter(j => j.id === id).length, 1);

		let release!: () => void, started = 0;
		const gate = new Promise<void>(r => (release = r));
		work(q, async () => { started++; await gate; });
		await until("active", async () => (await stateOf(q, id)) === "active");
		const again = await Promise.all(Array.from({ length: 5 }, () => enqueueClassPdf(id, d, q, fast())));
		assert.deepEqual([...new Set(again)], ["existing"]);
		assert.equal(await stateOf(q, id), "active", "the running job was not removed");
		await assert.rejects((await q.getJob(id))!.remove(), /lock/i, "BullMQ itself refuses to remove a locked job");
		release();
		await until("completed", async () => (await stateOf(q, id)) === "completed");
		assert.equal(started, 1, "one run for all the duplicate requests");
	});

	run("cleanup never touches an active job, even when every age limit has passed", async () => {
		const q = newQueue(), d = data(), id = idOf(d);
		let release!: () => void;
		const gate = new Promise<void>(r => (release = r));
		const s = fast({ completedRetentionAgeSeconds: 1, failedRetentionAgeSeconds: 1 });
		work(q, async () => { await gate; }, s);
		await enqueueClassPdf(id, d, q, s);
		await until("active", async () => (await stateOf(q, id)) === "active");
		const waiting = data(); await enqueueClassPdf(idOf(waiting), waiting, q, s);
		await sleep(1200);
		assert.deepEqual(await cleanClassPdfJobs(q, s), { completed: 0, failed: 0 });
		assert.equal(await stateOf(q, id), "active");
		release();
		await until("completed", async () => (await stateOf(q, id)) === "completed");
	});

	run("retention by count: only the newest `count` finished records are kept", async () => {
		const q = newQueue(), s = fast({ completedRetentionCount: 3, failedRetentionCount: 2 });
		const done: string[] = [];
		work(q, async job => { if ((job.data as any).fail) throw new Error("x"); }, { ...s, attempts: 1 });
		for (let i = 0; i < 6; i++) { const d = data(); const id = idOf(d); done.push(id); await enqueueClassPdf(id, d, q, { ...s, attempts: 1 }); await until(`job ${i}`, async () => (await stateOf(q, id)) === "completed"); }
		await sleep(300);
		assert.equal(await q.getCompletedCount(), 3);
		assert.equal(await q.getJob(done[0]), undefined, "the oldest was trimmed");
		assert.ok(await q.getJob(done[5]), "the newest is kept");
	});

	run("retention by age is applied by BullMQ itself when later jobs finish", async () => {
		const q = newQueue(), s = fast({ attempts: 1, completedRetentionAgeSeconds: 1 });
		work(q, async () => undefined, s);
		const first = data(), firstId = idOf(first), second = data(), secondId = idOf(second);
		await enqueueClassPdf(firstId, first, q, s); await until("first", async () => (await stateOf(q, firstId)) === "completed");
		await sleep(1300);
		await enqueueClassPdf(secondId, second, q, s); await until("second", async () => (await stateOf(q, secondId)) === "completed");
		await sleep(200);
		assert.equal(await q.getJob(firstId), undefined, "older than the age limit: trimmed");
		assert.ok(await q.getJob(secondId));
	});

	run("bounded cleanup by age: at most `cleanupLimit` per pass across completed and failed, fresh records stay", async () => {
		const retain = fast({ attempts: 1 });
		const sweep = fast({ attempts: 1, completedRetentionAgeSeconds: 1, failedRetentionAgeSeconds: 1, cleanupLimit: 3 });
		const q = newQueue();
		let failNext = false;
		work(q, async () => { if (failNext) throw new Error("x"); }, retain);
		for (let i = 0; i < 4; i++) { const d = data(), id = idOf(d); await enqueueClassPdf(id, d, q, retain); await until("c", async () => (await stateOf(q, id)) === "completed"); }
		failNext = true;
		for (let i = 0; i < 3; i++) { const d = data(), id = idOf(d); await enqueueClassPdf(id, d, q, retain); await until("f", async () => (await stateOf(q, id)) === "failed"); }
		await sleep(1300);
		failNext = false;
		const fresh = data(), freshId = idOf(fresh); await enqueueClassPdf(freshId, fresh, q, retain); await until("fresh", async () => (await stateOf(q, freshId)) === "completed");

		assert.deepEqual(await cleanClassPdfJobs(q, sweep), { completed: 3, failed: 0 }, "the bound is 3 in total, completed records first");
		assert.deepEqual(await cleanClassPdfJobs(q, sweep), { completed: 1, failed: 2 });
		assert.deepEqual(await cleanClassPdfJobs(q, sweep), { completed: 0, failed: 1 });
		assert.deepEqual(await cleanClassPdfJobs(q, sweep), { completed: 0, failed: 0 });
		assert.equal(await q.getCompletedCount(), 1);
		assert.ok(await q.getJob(freshId), "a record younger than the age limit survives");
		assert.equal(await q.getFailedCount(), 0);
	});

	run("stalled recovery: a job whose worker died is picked up again and completes", async () => {
		const q = newQueue(), d = data(), id = idOf(d);
		const s = fast({ lockDurationMs: 600, stalledIntervalMs: 300, maxStalledCount: 1 });
		work(q, async () => { await new Promise(() => undefined); }, s, { skipLockRenewal: true });
		await enqueueClassPdf(id, d, q, s);
		await until("active on the doomed worker", async () => (await stateOf(q, id)) === "active");
		let rescued = 0;
		work(q, async () => { rescued++; }, s);
		await until("recovered and completed", async () => (await stateOf(q, id)) === "completed", 20000);
		assert.equal(rescued, 1, "the replacement worker ran the job once");
	});

	run("stalled more than maxStalledCount times: the job is failed (not retried, even with attempts left) the next time a free worker takes it, and a new request re-enqueues it", async () => {
		const q = newQueue(), d = data(), id = idOf(d);
		const s = fast({ attempts: 2, lockDurationMs: 500, stalledIntervalMs: 250, maxStalledCount: 1 });
		work(q, async () => { await new Promise(() => undefined); }, s, { skipLockRenewal: true });
		work(q, async () => { await new Promise(() => undefined); }, s, { skipLockRenewal: true });
		await enqueueClassPdf(id, d, q, s);
		await until("stalled twice and back in the queue", async () => ((await q.getJob(id)) as any)?.stalledCounter >= 2 && (await stateOf(q, id)) === "waiting", 25000);
		let ran = 0;
		work(q, async () => { ran++; }, s);
		await until("failed by the stall limit", async () => (await stateOf(q, id)) === "failed", 20000);
		assert.match((await q.getJob(id))!.failedReason, /stalled more than allowable limit/i);
		assert.equal(ran, 0, "the over-limit job was failed, not run again");
		assert.equal(await enqueueClassPdf(id, d, q, s), "replaced");
		await until("the fresh job completes", async () => (await stateOf(q, id)) === "completed", 20000);
		assert.equal(ran, 1);
	});
});

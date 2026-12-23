/*
| R2.4 S1 against a REAL Redis and the REAL BullMQ queue the application uses (report-card-class-pdf), not a fake. No worker runs, so jobs stay "waiting".
| Redis comes from REDIS_HOST / REDIS_PORT (the CI service). If it cannot be reached the tests are skipped on a developer machine and FAIL in CI.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { classPdfJobId, CLASS_PDF_JOB_ID_PATTERN, type ClassPdfJobScope } from "../../src/modules/report-cards/services/class-pdf-job-id";

let reachable = false;
let unreachableReason = "";
const made: string[] = [];

const scopeOf = (o: Partial<ClassPdfJobScope> = {}): ClassPdfJobScope => ({
	schoolId: randomUUID(), tenantSchema: `school_${randomUUID().slice(0, 8)}`, termId: randomUUID(), classId: randomUUID(), template: "classic", include: "published", contentHash: "0123456789abcdef", ...o,
});
const dataOf = (s: ClassPdfJobScope) => ({ schoolId: s.schoolId, tenantSchema: s.tenantSchema, termId: s.termId, classId: s.classId, include: s.include });

describe("class PDF job identity against real BullMQ and Redis", () => {
	before(async () => {
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		try {
			await redisConnection.connect();
			assert.equal(await redisConnection.ping(), "PONG");
			reachable = true;
		} catch (e) {
			unreachableReason = (e as Error).message;
			if (process.env.CI) throw new Error(`Redis is required in CI for the R2.4 S1 tests: ${unreachableReason}`);
		}
	});
	after(async () => {
		const { classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		if (reachable) for (const id of made) await classPdfQueue.remove(id).catch(() => undefined);
		await classPdfQueue.close().catch(() => undefined);
		redisConnection.disconnect();
	});

	const run = (name: string, fn: () => Promise<void>) => it(name, async t => { if (!reachable) { t.skip(`Redis not reachable (${unreachableReason})`); return; } await fn(); });

	run("BullMQ accepts the production id and the queue finds the job with its own data", async () => {
		const { enqueueClassPdf, classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const { bullClassPdfQueue } = await import("../../src/modules/report-cards/usecases/report-card-render.usecases");
		const s = scopeOf(), id = classPdfJobId(s);
		assert.match(id, CLASS_PDF_JOB_ID_PATTERN);
		made.push(id);
		await enqueueClassPdf(id, dataOf(s));
		assert.equal((await classPdfQueue.getJob(id))?.id, id, "BullMQ kept the custom id exactly");
		const handle = await bullClassPdfQueue().find(id);
		assert.deepEqual(handle?.data, { schoolId: s.schoolId, tenantSchema: s.tenantSchema, termId: s.termId, classId: s.classId, template: undefined, include: s.include });
		assert.equal(await handle?.state(), "queued");
		assert.equal(await bullClassPdfQueue().find(classPdfJobId(scopeOf())), null, "an id nobody queued is simply absent");
	});

	run("the same complete scope is one job, even for concurrent duplicate requests", async () => {
		const { enqueueClassPdf, classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const s = scopeOf(), id = classPdfJobId(s);
		made.push(id);
		await Promise.all(Array.from({ length: 12 }, () => enqueueClassPdf(id, dataOf(s))));
		const jobs = (await classPdfQueue.getJobs(["waiting", "active", "delayed", "prioritized"], 0, -1)).filter(j => j.id === id);
		assert.equal(jobs.length, 1);
	});

	run("changing the school, term, class, effective template, include mode or content hash gives an independent job each time", async () => {
		const { enqueueClassPdf } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const { bullClassPdfQueue } = await import("../../src/modules/report-cards/usecases/report-card-render.usecases");
		const s = scopeOf();
		const variants: ClassPdfJobScope[] = [
			s, scopeOf({ ...s, schoolId: randomUUID(), tenantSchema: `school_${randomUUID().slice(0, 8)}` }), { ...s, termId: randomUUID() }, { ...s, classId: randomUUID() },
			{ ...s, template: "modern" }, { ...s, include: "all" }, { ...s, contentHash: "fedcba9876543210" },
		];
		const ids = variants.map(classPdfJobId);
		assert.equal(new Set(ids).size, variants.length);
		for (let i = 0; i < variants.length; i++) { made.push(ids[i]); await enqueueClassPdf(ids[i], dataOf(variants[i])); }
		for (let i = 0; i < variants.length; i++) {
			const h = await bullClassPdfQueue().find(ids[i]);
			assert.deepEqual(h?.data, { schoolId: variants[i].schoolId, tenantSchema: variants[i].tenantSchema, termId: variants[i].termId, classId: variants[i].classId, template: undefined, include: variants[i].include }, `variant ${i} kept its own data`);
		}
	});

	run("identical content in two schools makes two independent jobs with independent status", async () => {
		const { enqueueClassPdf, classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const { bullClassPdfQueue } = await import("../../src/modules/report-cards/usecases/report-card-render.usecases");
		const shared = { termId: randomUUID(), classId: randomUUID(), contentHash: "aaaaaaaaaaaaaaaa" };
		const a = scopeOf(shared), b = scopeOf(shared);
		const idA = classPdfJobId(a), idB = classPdfJobId(b);
		assert.notEqual(idA, idB);
		made.push(idA, idB);
		await Promise.all([enqueueClassPdf(idA, dataOf(a)), enqueueClassPdf(idB, dataOf(b)), enqueueClassPdf(idA, dataOf(a)), enqueueClassPdf(idB, dataOf(b))]);
		const q = bullClassPdfQueue();
		const [ha, hb] = [await q.find(idA), await q.find(idB)];
		assert.equal(ha?.data.schoolId, a.schoolId);
		assert.equal(hb?.data.schoolId, b.schoolId);
		const job = await classPdfQueue.getJob(idB);
		await job!.moveToFailed(new Error("render failed"), "0", false).catch(() => undefined);
		const stateA = await (await q.find(idA))!.state();
		assert.equal(stateA, "queued", "a state change in one school's job is not visible in the other's");
	});

	run("BullMQ itself rejects custom ids with a colon, and ids that are only digits (the library limits the id format is built around)", async () => {
		const { classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const s = scopeOf();
		for (const bad of [`${s.schoolId}:0123456789abcdef`, "school1:deadbeefdeadbeef", "123456", "1234567890123456"]) {
			await assert.rejects(classPdfQueue.add("render", dataOf(s) as never, { jobId: bad }), (e: Error) => /Custom Id cannot/i.test(e.message), bad);
			assert.equal(await classPdfQueue.getJob(bad), undefined, `${bad} was not queued`);
		}
	});
});

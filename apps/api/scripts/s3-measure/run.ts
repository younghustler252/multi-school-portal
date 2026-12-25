/*
| R2.4 S3 staging measurement harness (PREPARATION ONLY: not authorized to run until the owner says so).
|
|   tsx scripts/s3-measure/run.ts --config <file>                                     dry run: validates, prints the plan and the gate result, connects to nothing
|   tsx scripts/s3-measure/run.ts --config <file> --confirm-target <label> --execute   runs the measurements against STAGING
|
| STAGING ONLY. The run refuses unless the operator names the environment, acknowledges it (S3H_STAGING_ONLY=1) and the hosts this process would
| connect to equal the declared staging hosts and none of the declared production hosts. It runs one job at a time, on a queue unique to this run.
| See docs/backend/REPORT_CARDS_R2_4_S3_MEASUREMENT_HARNESS.md.
*/
import "../../src/config/env";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { env } from "../../src/config/env";
import { HarnessConfigError, MAX_IN_FLIGHT_JOBS, configHash, evaluateAbort, evaluateGate, expandPlan, validateConfig, type Step } from "./config";
import { summarizeRuns } from "./summary";
import type { JobResult, KillCaseRecord, PhaseTimings, RunMetrics, RunRecord, TargetSpec } from "./types";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const actualTarget = () => ({
	redisHost: env.redis.host,
	postgresHost: (() => { try { return new URL(env.DATABASE_URL as string).hostname; } catch { return ""; } })(),
	storageHost: (() => { try { return new URL(env.supabase.url).hostname; } catch { return ""; } })(),
	nodeEnv: process.env.NODE_ENV,
	stagingOnlyAck: process.env.S3H_STAGING_ONLY,
});

async function main(): Promise<number> {
	const role = opt("--role") ?? "parent";
	const configPath = opt("--config");
	if (!configPath) { console.error("usage: run.ts --config <file> [--confirm-target <label>] [--execute] [--out <dir>] [--only <targetId>]"); return 2; }
	let loaded: ReturnType<typeof validateConfig>;
	try { loaded = validateConfig(JSON.parse(readFileSync(configPath, "utf8"))); } catch (e) { console.error(e instanceof HarnessConfigError ? e.message : `cannot read config: ${(e as Error).message}`); return 2; }
	const { config, plan } = loaded;
	if (opt("--only")) config.targets = config.targets.filter(t => t.id === opt("--only"));
	if (flag("--include-headroom")) plan.includeHeadroom = true;

	const steps = expandPlan(config, plan);
	const gate = evaluateGate(config, actualTarget(), opt("--confirm-target"));
	if (role === "parent" && !flag("--execute")) {
		console.log(JSON.stringify({ mode: "dry-run (nothing connected, nothing run)", targetLabel: config.targetLabel, configHash: configHash(config), plan, maxInFlightJobs: MAX_IN_FLIGHT_JOBS, jobs: summarizeSteps(steps), gateWouldPass: gate.length === 0, gateProblems: gate }, null, 2));
		return 0;
	}
	if (gate.length) { console.error(`Gate refused; nothing was run:\n- ${gate.join("\n- ")}`); return 2; }

	const { createHarnessQueue, createHarnessWorker, harnessJobOptions, isolatedQueueName } = await import("./worker");
	const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
	const { initContainer, container, disposeContainer } = await import("../../src/container");
	const { TenantContext } = await import("../../src/infrastructure/database/prisma/tenant.context");
	const { loadClassPdfItems } = await import("../../src/modules/report-cards/services/class-pdf-items");
	const { PdfCacheService, isUsablePdf } = await import("../../src/modules/report-cards/services/pdf-cache.service");
	const { browserService } = await import("../../src/infrastructure/pdf/browser.service");
	const { classPdfSettings } = await import("../../src/infrastructure/jobs/queues/class-pdf.settings");
	const { asValue } = await import("awilix");
	initContainer();

	const runId = opt("--run-id") ?? randomBytes(4).toString("hex");
	const queueName = isolatedQueueName(runId);

	const keyFor = async (t: TargetSpec) => TenantContext.run({ tenantSchema: t.tenantSchema, schoolId: t.schoolId }, async () => {
		const scope = container.createScope();
		const { items } = await loadClassPdfItems(scope.resolve<any>("reportCardsRepository"), t.termId, t.classId, t.include);
		const k = await scope.resolve<any>("reportCardRenderer").classPdfKey(t.schoolId, t.termId, t.classId, items, t.template);
		return { cards: items.length, path: `${k.folder}/${k.hash}.pdf`, folder: k.folder };
	});

	const runJob = async (data: Parameters<Parameters<typeof createHarnessWorker>[2]>[0]): Promise<PhaseTimings> => {
		const t0 = Date.now();
		const rootStore = container.resolve<any>("pdfCacheStore");
		const mark: Record<string, number> = { readStart: 0, readMs: 0, writeMs: 0, evictMs: 0, bytes: 0, renderMs: 0, rendered: 0 };
		const timed = <T>(key: string, fn: () => Promise<T>) => { const s = Date.now(); return fn().finally(() => { mark[key] += Date.now() - s; }); };
		const store = {
			get: (p: string) => { if (!mark.readStart) mark.readStart = Date.now(); return timed("readMs", () => rootStore.get(p)); },
			put: (p: string, d: Buffer) => { mark.bytes = d.length; return timed("writeMs", () => rootStore.put(p, d)); },
			listFolder: (f: string) => timed("evictMs", () => rootStore.listFolder(f)),
			deleteMany: (ps: string[]) => timed("evictMs", () => rootStore.deleteMany(ps)),
		};
		const realGen = container.resolve<any>("pdfGeneratorService");
		const gen = { generateReportCardsPdf: (...a: unknown[]) => { mark.rendered = 1; return timed("renderMs", () => (realGen.generateReportCardsPdf as (...x: unknown[]) => Promise<Buffer>)(...a)); }, html: realGen.html.bind(realGen) };
		await TenantContext.run({ tenantSchema: data.tenantSchema, schoolId: data.schoolId }, async () => {
			const scope = container.createScope();
			scope.register({ pdfCacheService: asValue(new PdfCacheService(store as never)), pdfGeneratorService: asValue(gen) });
			await scope.resolve<any>("classPdfJobRunner").run(data.schoolId, data.termId, data.classId, data.include, data.template);
		});
		return { gatherPlanMs: (mark.readStart || Date.now()) - t0, cacheReadMs: mark.readMs, renderMs: mark.renderMs, cacheWriteMs: mark.writeMs, cacheEvictMs: mark.evictMs, pdfBytes: mark.bytes, rendered: mark.rendered === 1 };
	};

	if (role === "worker") {
		const w = createHarnessWorker(opt("--queue")!, redisConnection, runJob);
		console.log("READY");
		const stop = async () => { await w.close(true).catch(() => undefined); await browserService.shutdown().catch(() => undefined); process.exit(0); };
		process.on("SIGTERM", () => { void stop(); }); process.on("SIGINT", () => { void stop(); });
		await new Promise(() => undefined);
		return 0;
	}

	// ---- parent
	const out = path.resolve(opt("--out") ?? `s3-measure-out/${runId}`);
	mkdirSync(out, { recursive: true });
	const runsFile = path.join(out, "runs.jsonl");
	const started = Date.now();
	const { InfraPoller } = await import("./samplers");
	const { ProcessSampler } = await import("./proc-metrics");
	const { createBoundedPool } = await import("../../src/infrastructure/database/prisma/pool/unmanaged-pool");
	const pool = createBoundedPool({ connectionString: env.DATABASE_URL as string, purpose: "script", max: 1, applicationName: "s3-measure-harness" });
	const poller = new InfraPoller(redisConnection.duplicate(), pool);
	await poller.start();

	let aborted: string | null = null;
	let failuresInARow = 0;
	const abortState = (rssMb: number, lag: number) => ({ rssMb, eventLoopP99Ms: lag, consecutiveFailures: failuresInARow, elapsedMinutes: (Date.now() - started) / 60000, redisUsedMb: poller.probes().redisUsedMb(), dbConnections: poller.probes().dbConnections() });
	const sampler = new ProcessSampler(poller.probes(), (rss, lag) => {
		const why = evaluateAbort(config.abort, abortState(rss, lag));
		if (why && !aborted) { aborted = why; console.error(`ABORT: ${why}`); void browserService.shutdown().catch(() => undefined); }
	});

	const queue = createHarnessQueue(queueName, redisConnection);
	const worker = createHarnessWorker(queueName, redisConnection, runJob);
	const written: string[] = [];
	let seq = 0;

	const environment = async () => {
		const read = (p: string) => { try { return readFileSync(p, "utf8").trim(); } catch { return null; } };
		const redisCfg: Record<string, unknown> = {};
		try { const c = await redisConnection.duplicate().config("GET", "maxmemory-policy"); redisCfg.maxmemoryPolicy = c[1]; } catch { redisCfg.maxmemoryPolicy = "unreadable"; }
		try { const info = await redisConnection.info("server"); redisCfg.version = /redis_version:(\S+)/.exec(info)?.[1]; } catch { redisCfg.version = "unreadable"; }
		return { runId, queueName, targetLabel: config.targetLabel, configHash: configHash(config), startedAt: new Date(started).toISOString(), node: process.version, platform: process.platform, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemMb: Math.round(os.totalmem() / 1048576), cgroup: { memoryMax: read("/sys/fs/cgroup/memory.max"), cpuMax: read("/sys/fs/cgroup/cpu.max") }, redis: redisCfg, class_pdf_settings: classPdfSettings, git: process.env.GIT_SHA ?? null };
	};

	const clearCache = async (t: TargetSpec) => {
		const k = await keyFor(t);
		if (k.cards !== t.cards) throw new Error(`target ${t.id} declares ${t.cards} cards but the class has ${k.cards}; fix the config`);
		const prefix = `schools/${t.schoolId}/report-cards/${t.termId}/classes/${t.classId}/`;
		if (!k.path.startsWith(prefix)) throw new Error("refusing to delete outside the target class cache folder");
		await container.resolve<any>("pdfCacheStore").deleteMany([k.path]);
		written.push(k.path);
		return k;
	};

	const measureOne = async (kind: RunRecord["kind"], t: TargetSpec, index: number, cold: boolean): Promise<RunRecord> => {
		if (cold) await browserService.shutdown();
		const k = await clearCache(t);
		sampler.begin();
		const enqueuedAtMs = Date.now();
		let rec: RunRecord;
		try {
			const job = await queue.add("render", { schoolId: t.schoolId, tenantSchema: t.tenantSchema, termId: t.termId, classId: t.classId, template: t.template, include: t.include }, { jobId: `${runId}-${++seq}`, ...harnessJobOptions() });
			let result: JobResult | null = null, state = "";
			const deadline = Date.now() + 10 * 60_000;
			for (;;) {
				state = await job.getState();
				if (state === "completed") { result = (await queue.getJob(job.id!))!.returnvalue as JobResult; break; }
				if (state === "failed") throw new Error((await queue.getJob(job.id!))?.failedReason ?? "job failed");
				if (aborted || Date.now() > deadline) throw new Error(aborted ? `aborted: ${aborted}` : "job did not finish within 10 minutes");
				await sleep(50);
			}
			let readableAt: number | null = null;
			const store = container.resolve<any>("pdfCacheStore");
			for (const stop = Date.now() + 60_000; Date.now() < stop;) { const b = await store.get(k.path).catch(() => null); if (isUsablePdf(b)) { readableAt = Date.now(); break; } await sleep(100); }
			const metrics = sampler.end();
			rec = { kind, targetId: t.id, cards: t.cards, imageMode: t.imageMode, browser: cold ? "cold" : "warm", index, ok: readableAt !== null, error: readableAt === null ? "PDF not readable from cache within 60 s" : undefined, enqueuedAtMs, cacheReadableAtMs: readableAt, e2eMs: readableAt === null ? null : readableAt - enqueuedAtMs, queueWaitMs: result!.startedAtMs - enqueuedAtMs, jobMs: result!.finishedAtMs - result!.startedAtMs, phases: result!.phases, metrics };
		} catch (e) {
			const metrics: RunMetrics = sampler.end();
			rec = { kind, targetId: t.id, cards: t.cards, imageMode: t.imageMode, browser: cold ? "cold" : "warm", index, ok: false, error: (e as Error).message, enqueuedAtMs, cacheReadableAtMs: null, e2eMs: null, queueWaitMs: null, jobMs: null, phases: null, metrics };
		}
		failuresInARow = rec.ok ? 0 : failuresInARow + 1;
		appendFileSync(runsFile, `${JSON.stringify(rec)}\n`);
		return rec;
	};

	const children: ChildProcess[] = [];
	const spawnWorker = async (): Promise<ChildProcess> => {
		const c = spawn(process.execPath, [...process.execArgv, __filename, "--role", "worker", "--queue", queueName, "--config", configPath, "--confirm-target", opt("--confirm-target")!, "--execute"], { env: process.env, stdio: ["ignore", "pipe", "inherit"] });
		children.push(c);
		await new Promise<void>((resolve, reject) => { const t = setTimeout(() => reject(new Error("child worker did not become ready")), 60_000); c.stdout!.on("data", d => { if (String(d).includes("READY")) { clearTimeout(t); resolve(); } }); c.once("exit", () => reject(new Error("child worker exited early"))); });
		return c;
	};
	const stopChild = async (c: ChildProcess) => { if (c.exitCode !== null || c.killed) return; c.kill("SIGTERM"); await Promise.race([new Promise(r => c.once("exit", r)), sleep(5000)]); if (c.exitCode === null) c.kill("SIGKILL"); };

	const killCase = async (t: TargetSpec, index: number): Promise<KillCaseRecord> => {
		await worker.close(true).catch(() => undefined);
		const k = await clearCache(t);
		const a = await spawnWorker();
		const job = await queue.add("render", { schoolId: t.schoolId, tenantSchema: t.tenantSchema, termId: t.termId, classId: t.classId, template: t.template, include: t.include }, { jobId: `${runId}-k${index}`, ...harnessJobOptions() });
		for (const stop = Date.now() + 60_000; Date.now() < stop && (await job.getState()) !== "active";) await sleep(25);
		await sleep(500);
		const killedAtMs = Date.now();
		a.kill("SIGKILL");
		const b = await spawnWorker();
		const budget = classPdfSettings.stalledIntervalMs * (classPdfSettings.maxStalledCount + 2) + classPdfSettings.lockDurationMs + 5 * 60_000;
		let state = "";
		for (const stop = Date.now() + budget; Date.now() < stop;) { state = await job.getState(); if (state === "completed" || state === "failed") break; await sleep(250); }
		const final = (await queue.getJob(job.id!))!;
		const store = container.resolve<any>("pdfCacheStore");
		const readable = isUsablePdf(await store.get(k.path).catch(() => null));
		await stopChild(b);
		const rec: KillCaseRecord = { kind: "kill", targetId: t.id, index, killedAtMs, recoveredAtMs: state === "completed" ? Date.now() : null, recoveryMs: state === "completed" ? Date.now() - killedAtMs : null, finalState: state || "timeout", attemptsMade: final.attemptsMade ?? null, failedReason: final.failedReason ?? null, cacheReadable: readable };
		appendFileSync(runsFile, `${JSON.stringify(rec)}\n`);
		return rec;
	};

	let exitCode = 0;
	const records: RunRecord[] = [];
	try {
		writeFileSync(path.join(out, "environment.json"), JSON.stringify(await environment(), null, 2));
		let lastCold: string | null = null;
		for (const step of steps as Step[]) {
			if (aborted) break;
			if (step.type === "soak") {
				const until = Date.now() + plan.soakMinutes * 60_000;
				for (let i = 0; Date.now() < until && !aborted; i++) records.push(await measureOne("soak", step.target, i, false));
			} else if (step.type === "kill") {
				await killCase(step.target, step.index);
				if (step.index === plan.killCaseRuns - 1) { /* worker was closed for the kill cases; none follow */ }
			} else {
				const cold = step.type === "cold";
				lastCold = cold ? step.target.id : lastCold;
				records.push(await measureOne(step.type, step.target, step.index, cold));
			}
			writeFileSync(path.join(out, "summary.json"), JSON.stringify({ aborted, ...summarizeRuns(records) }, null, 2));
		}
		if (aborted) exitCode = 3;
	} catch (e) { console.error(`harness error: ${(e as Error).message}`); exitCode = 1; }
	finally {
		poller.stop();
		for (const c of children) await stopChild(c);
		await worker.close(true).catch(() => undefined);
		await queue.obliterate({ force: true }).catch(() => undefined);
		await queue.close().catch(() => undefined);
		try { const k = new Set(written); if (k.size) await container.resolve<any>("pdfCacheStore").deleteMany([...k]); } catch { /* best effort */ }
		await browserService.shutdown().catch(() => undefined);
		await pool.end().catch(() => undefined);
		writeFileSync(path.join(out, "summary.json"), JSON.stringify({ aborted, runs: records.length, ...summarizeRuns(records) }, null, 2));
		await disposeContainer().catch(() => undefined);
	}
	console.log(`done. output: ${out}${aborted ? ` (ABORTED: ${aborted})` : ""}`);
	return exitCode;
}

function summarizeSteps(steps: Step[]) {
	const counts: Record<string, number> = {};
	for (const s of steps) { const k = s.type === "soak" || s.type === "kill" ? `${s.type}:${s.target.id}` : `${s.type}:${s.target.id}`; counts[k] = (counts[k] ?? 0) + 1; }
	return { totalSteps: steps.length, byStep: counts };
}

main().then(code => process.exit(code), e => { console.error(e); process.exit(1); });

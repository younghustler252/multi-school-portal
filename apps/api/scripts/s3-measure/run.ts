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
import { TRUSTED_ENV } from "./trusted-env"; // must stay first: snapshots the environment before any .env file is loaded
import "../../src/config/env";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { env } from "../../src/config/env";
import { HarnessConfigError, MAX_IN_FLIGHT_JOBS, configHash, evaluateAbort, evaluateGate, expandPlan, validateConfig, type Step } from "./config";
import { summarizeRuns } from "./summary";
import { postgresIdentity, redisIdentity, storageIdentity } from "./target";
import { RUN_ENV, reapProcesses, staleHarnessScan } from "./procs";
import { parityLimitations } from "./limitations";
import { captureRedisMeta } from "./redis-meta";
import { compareEvidence, evictionBlock, evidenceHash, validateOperatorEvidence } from "./operator-evidence";
import { collectBrowserInfo } from "./browser-info";
import type { JobResult, KillCaseRecord, PhaseTimings, RunMetrics, RunRecord, TargetSpec } from "./types";

class RunRefused extends Error {}

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const actualTarget = () => ({
	redis: redisIdentity(env.redis.host, env.redis.port),
	postgres: postgresIdentity(env.DATABASE_URL as string),
	storage: storageIdentity(env.supabase.url, env.supabase.bucket),
	nodeEnv: TRUSTED_ENV.nodeEnv,
	stagingOnlyAck: TRUSTED_ENV.stagingOnlyAck,
});

function loadEvidence(file: string | undefined, label: string): { evidence: import("./operator-evidence").OperatorEvidence | null; problems: string[]; text: string } {
	if (!file) return { evidence: null, problems: [], text: "" };
	try { const text = readFileSync(file, "utf8"); return { ...validateOperatorEvidence(JSON.parse(text), label), text }; } catch (e) { return { evidence: null, problems: [`cannot read operator evidence: ${(e as Error).message}`], text: "" }; }
}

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
	const gate = evaluateGate(config, actualTarget(), opt("--confirm-target"), TRUSTED_ENV);
	if (role === "parent" && !flag("--execute")) {
		const ev = loadEvidence(opt("--operator-evidence"), config.targetLabel);
		console.log(JSON.stringify({ mode: "dry-run (nothing connected, nothing run)", platformSupported: process.platform === "linux", operatorEvidence: { path: opt("--operator-evidence") ?? null, valid: ev.evidence !== null, problems: ev.problems }, limitations: parityLimitations({ nodeEnv: TRUSTED_ENV.nodeEnv, processConnectionBudgetSet: process.env.DB_PROCESS_CONNECTION_BUDGET !== undefined }), targetLabel: config.targetLabel, configHash: configHash(config), plan, maxInFlightJobs: MAX_IN_FLIGHT_JOBS, jobs: summarizeSteps(steps), gateWouldPass: gate.length === 0, gateProblems: gate }, null, 2));
		return 0;
	}
	if (gate.length) { console.error(`Gate refused; nothing was run:\n- ${gate.join("\n- ")}`); return 2; }
	if (role === "parent") {
		const pre: string[] = [];
		if (process.platform !== "linux") pre.push("this run needs Linux (/proc) to verify that no browser process is left behind");
		const ev = loadEvidence(opt("--operator-evidence"), config.targetLabel);
		if (!ev.evidence) pre.push(...(ev.problems.length ? ev.problems.map(p => `operator evidence: ${p}`) : ["--operator-evidence <file> is required"]));
		const scan = process.platform === "linux" ? staleHarnessScan() : null;
		const stale = scan?.processes ?? [];
		if (scan && !scan.coverage.complete) pre.push(`the process scan is incomplete, so it cannot be shown that no harness process is left over: ${scan.coverage.gaps.slice(0, 5).map(g => `${g.pid ?? "/proc"} ${g.reason}`).join("; ")}`);
		if (stale.length) pre.push(`stale harness processes from an earlier run are still alive (${stale.map(s => `${s.pid} run ${s.runId} ${s.cmd}`).join("; ")}); stop them and start again`);
		if (pre.length) { console.error(`Pre-run checks refused; nothing was run:\n- ${pre.join("\n- ")}`); return 2; }
	}

	const { createHarnessQueue, harnessJobOptions, isolatedQueueName } = await import("./worker");
	const { WorkerChild, serveWorker } = await import("./child");
	const { runKillCase } = await import("./kill-case");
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
	if (role === "parent") process.env[RUN_ENV] = runId; // every process the worker starts, Chromium included, inherits this marker (procs.ts)

	const keyFor = async (t: TargetSpec) => TenantContext.run({ tenantSchema: t.tenantSchema, schoolId: t.schoolId }, async () => {
		const scope = container.createScope();
		const { items } = await loadClassPdfItems(scope.resolve<any>("reportCardsRepository"), t.termId, t.classId, t.include);
		const k = await scope.resolve<any>("reportCardRenderer").classPdfKey(t.schoolId, t.termId, t.classId, items, t.template);
		return { cards: items.length, path: `${k.folder}/${k.hash}.pdf`, folder: k.folder };
	});

	const runJob = async (data: Parameters<import("./worker").RunJob>[0]): Promise<PhaseTimings> => {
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
		serveWorker({
			queueName: opt("--queue")!, connection: redisConnection, runJob, closeBrowser: () => browserService.shutdown(),
			browserInfo: async () => { const puppeteer = (await import("puppeteer")).default; return collectBrowserInfo({ browser: await browserService.getBrowser(), puppeteer, puppeteerEntry: require.resolve("puppeteer") }); },
		});
		await new Promise(() => undefined);
		return 0;
	}

	// ---- parent
	const out = path.resolve(opt("--out") ?? `s3-measure-out/${runId}`);
	mkdirSync(out, { recursive: true });
	const runsFile = path.join(out, "runs.jsonl");
	const started = Date.now();
	const { InfraPoller, InfraWindow } = await import("./samplers");
	const { createBoundedPool } = await import("../../src/infrastructure/database/prisma/pool/unmanaged-pool");
	const pool = createBoundedPool({ connectionString: env.DATABASE_URL as string, purpose: "script", max: 1, applicationName: "s3-measure-harness" });
	const poller = new InfraPoller(redisConnection.duplicate(), pool);
	await poller.start();
	const infra = new InfraWindow(poller.probes());

	let aborted: string | null = null;
	let failuresInARow = 0;
	let measurer = null as import("./child").WorkerChild | null;
	const abortState = (rssMb: number, lag: number) => ({ rssMb, eventLoopP99Ms: lag, consecutiveFailures: failuresInARow, elapsedMinutes: (Date.now() - started) / 60000, redisUsedMb: poller.probes().redisUsedMb(), dbConnections: poller.probes().dbConnections() });
	// Samples arrive from the worker process while a job is being measured.
	const onSample = (rss: number, lag: number) => {
		const why = evaluateAbort(config.abort, abortState(rss, lag));
		if (why && !aborted) { aborted = why; console.error(`ABORT: ${why}`); measurer?.abort(); }
	};
	const workerArgs = [__filename, "--role", "worker", "--queue", queueName, "--config", configPath, "--confirm-target", opt("--confirm-target")!, "--execute"];

	const queue = createHarnessQueue(queueName, redisConnection);
	const written: string[] = [];
	let seq = 0;

	const evidence = loadEvidence(opt("--operator-evidence"), config.targetLabel);
	const limitations = parityLimitations({ nodeEnv: TRUSTED_ENV.nodeEnv, processConnectionBudgetSet: process.env.DB_PROCESS_CONNECTION_BUDGET !== undefined });
	let meta: Record<string, unknown> = {};
	const environment = async () => {
		const read = (p: string) => { try { return readFileSync(p, "utf8").trim(); } catch { return null; } };
		const redis = await captureRedisMeta(redisConnection.duplicate());
		const unsafe = evictionBlock(redis);
		if (unsafe) {
			writeFileSync(path.join(out, "refused.json"), JSON.stringify({ refusedAt: new Date().toISOString(), reason: unsafe, redis, discrepancies: compareEvidence(evidence.evidence!, redis), limitations }, null, 2));
			throw new RunRefused(unsafe);
		}
		measurer ??= await WorkerChild.start(workerArgs, onSample);
		const browser = await measurer.info();
		const discrepancies = compareEvidence(evidence.evidence!, redis);
		const incomplete = [redis.maxmemoryBytes, redis.maxmemoryPolicy, redis.version].some(p => p.status !== "ok") || browser.info === null;
		meta = { completeness: incomplete ? "partial: some metadata could not be read (see the status of each field)" : "complete", chromium: browser.info ? { status: "ok", ...browser.info } : { status: "unavailable", detail: browser.error }, redis, discrepancies };
		return { runId, queueName, targetLabel: config.targetLabel, configHash: configHash(config), startedAt: new Date(started).toISOString(), node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemMb: Math.round(os.totalmem() / 1048576), cgroup: { memoryMax: read("/sys/fs/cgroup/memory.max"), cpuMax: read("/sys/fs/cgroup/cpu.max") }, ...meta, operatorEvidence: { sha256: evidenceHash(evidence.text), supplied: evidence.evidence }, runsFromCompiledJs: __filename.endsWith(".js"), class_pdf_settings: classPdfSettings, git: process.env.GIT_SHA ?? null, limitations };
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
		measurer ??= await WorkerChild.start(workerArgs, onSample);
		if (cold) await measurer.cool();
		const k = await clearCache(t);
		await measurer.begin();
		infra.begin();
		const finish = async (): Promise<RunMetrics | null> => { const shared = infra.end(); const own = await measurer!.end(); return own && { ...own, ...shared }; };
		const enqueuedAtMs = Date.now();
		const base = { kind, targetId: t.id, cards: t.cards, imageMode: t.imageMode, browser: cold ? "cold" as const : "warm" as const, index, enqueuedAtMs };
		let rec: RunRecord;
		try {
			const job = await queue.add("render", { schoolId: t.schoolId, tenantSchema: t.tenantSchema, termId: t.termId, classId: t.classId, template: t.template, include: t.include }, { jobId: `${runId}-${++seq}`, ...harnessJobOptions() });
			let result: JobResult | null = null, state = "";
			const deadline = Date.now() + 10 * 60_000;
			for (;;) {
				state = await job.getState();
				if (state === "completed") { result = (await queue.getJob(job.id!))!.returnvalue as JobResult; break; }
				if (state === "failed") throw new Error((await queue.getJob(job.id!))?.failedReason ?? "job failed");
				if (measurer.exited) throw new Error("the worker process exited");
				if (aborted || Date.now() > deadline) throw new Error(aborted ? `aborted: ${aborted}` : "job did not finish within 10 minutes");
				await sleep(50);
			}
			let readableAt: number | null = null;
			const store = container.resolve<any>("pdfCacheStore");
			for (const stop = Date.now() + 60_000; Date.now() < stop;) { const b = await store.get(k.path).catch(() => null); if (isUsablePdf(b)) { readableAt = Date.now(); break; } await sleep(100); }
			const metrics = await finish();
			rec = { ...base, ok: readableAt !== null && metrics !== null, error: readableAt === null ? "PDF not readable from cache within 60 s" : metrics === null ? "the worker process reported no metrics" : undefined, cacheReadableAtMs: readableAt, e2eMs: readableAt === null ? null : readableAt - enqueuedAtMs, queueWaitMs: result!.startedAtMs - enqueuedAtMs, jobMs: result!.finishedAtMs - result!.startedAtMs, phases: result!.phases, metrics };
		} catch (e) {
			const metrics = await finish();
			rec = { ...base, ok: false, error: (e as Error).message, cacheReadableAtMs: null, e2eMs: null, queueWaitMs: null, jobMs: null, phases: null, metrics };
		}
		if (measurer.exited) measurer = null;
		failuresInARow = rec.ok ? 0 : failuresInARow + 1;
		appendFileSync(runsFile, `${JSON.stringify(rec)}\n`);
		return rec;
	};

	const killCase = async (t: TargetSpec, index: number): Promise<KillCaseRecord> => {
		await measurer?.stop(); // only the victim, then its replacement, may consume the queue
		measurer = null;
		const k = await clearCache(t);
		await queue.obliterate({ force: true });
		const store = container.resolve<any>("pdfCacheStore");
		const rec = await runKillCase({
			queue, jobId: `${runId}-k${index}`, data: { schoolId: t.schoolId, tenantSchema: t.tenantSchema, termId: t.termId, classId: t.classId, template: t.template, include: t.include },
			jobOptions: harnessJobOptions(), targetId: t.id, index, spawnWorker: () => WorkerChild.start(workerArgs),
			isCacheReadable: async () => isUsablePdf(await store.get(k.path).catch(() => null)),
			activeTimeoutMs: 60_000, settleMs: 500,
			reap: async () => { const x = await reapProcesses({ runId }); return { found: x.found, remaining: x.remaining.map(p => p.pid), scanIncomplete: !x.coverage.complete }; },
			recoveryBudgetMs: classPdfSettings.stalledIntervalMs * (classPdfSettings.maxStalledCount + 2) + classPdfSettings.lockDurationMs + 5 * 60_000,
		});
		await queue.obliterate({ force: true });
		appendFileSync(runsFile, `${JSON.stringify(rec)}\n`);
		return rec;
	};

	let exitCode = 0;
	let leftovers: Awaited<ReturnType<typeof reapProcesses>> = { found: [], remaining: [], coverage: { complete: true, gaps: [], skippedForeignUid: 0, vanished: 0 }, clean: true };
	const records: RunRecord[] = [];
	const kills: KillCaseRecord[] = [];
	try {
		writeFileSync(path.join(out, "environment.json"), JSON.stringify(await environment(), null, 2));
		let lastCold: string | null = null;
		for (const step of steps as Step[]) {
			if (aborted) break;
			if (step.type === "soak") {
				const until = Date.now() + plan.soakMinutes * 60_000;
				for (let i = 0; Date.now() < until && !aborted; i++) records.push(await measureOne("soak", step.target, i, false));
			} else if (step.type === "kill") {
				const rec = await killCase(step.target, step.index);
				kills.push(rec);
				if (!rec.ok) console.error(`kill case ${step.index} failed: ${rec.problems.join("; ")}`);
			} else {
				const cold = step.type === "cold";
				lastCold = cold ? step.target.id : lastCold;
				records.push(await measureOne(step.type, step.target, step.index, cold));
			}
			writeFileSync(path.join(out, "summary.json"), JSON.stringify({ aborted, limitations, metadata: meta, ...summarizeRuns(records) }, null, 2));
		}
		if (kills.some(k => !k.ok)) exitCode = 4;
		if (aborted) exitCode = 3;
	} catch (e) { console.error(e instanceof RunRefused ? `Run refused; no queue job or worker was started: ${e.message}` : `harness error: ${(e as Error).message}`); exitCode = e instanceof RunRefused ? 2 : 1; }
	finally {
		poller.stop();
		await measurer?.stop().catch(() => undefined);
		leftovers = await reapProcesses({ runId });
		await queue.obliterate({ force: true }).catch(() => undefined);
		await queue.close().catch(() => undefined);
		try { const k = new Set(written); if (k.size) await container.resolve<any>("pdfCacheStore").deleteMany([...k]); } catch { /* best effort */ }
		await browserService.shutdown().catch(() => undefined);
		await pool.end().catch(() => undefined);
		writeFileSync(path.join(out, "summary.json"), JSON.stringify({ aborted, runs: records.length, killCases: { run: kills.length, failed: kills.filter(k => !k.ok).length, orphansFound: kills.reduce((n, k) => n + k.orphansFoundAfterKill, 0), orphansRemaining: kills.reduce((n, k) => n + k.orphansRemaining, 0) }, endOfRunProcesses: { reaped: leftovers.found.length, remaining: leftovers.remaining.map(p => ({ pid: p.pid, status: p.status, runId: p.runId })), scanComplete: leftovers.coverage.complete, scanGaps: leftovers.coverage.gaps.slice(0, 20), clean: leftovers.clean }, limitations, metadata: meta, ...summarizeRuns(records) }, null, 2));
		await disposeContainer().catch(() => undefined);
	}
	if (leftovers.found.length) console.error(`${leftovers.found.length} process(es) of this run were still alive at the end and were killed; ${leftovers.remaining.length} remain`);
	if (!leftovers.clean) { console.error(`cleanup is not clean: ${leftovers.remaining.length} unresolved process(es)${leftovers.coverage.complete ? "" : ", and the process scan was incomplete"}`); exitCode = 5; }
	console.log(`done. output: ${out}${aborted ? ` (ABORTED: ${aborted})` : ""}`);
	return exitCode;
}

function summarizeSteps(steps: Step[]) {
	const counts: Record<string, number> = {};
	for (const s of steps) { const k = s.type === "soak" || s.type === "kill" ? `${s.type}:${s.target.id}` : `${s.type}:${s.target.id}`; counts[k] = (counts[k] ?? 0) + 1; }
	return { totalSteps: steps.length, byStep: counts };
}

main().then(code => process.exit(code), e => { console.error(e); process.exit(1); });

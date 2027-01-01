/*
| R2.4 S3 measurement harness: tests of the harness itself (safety gate, bounds, plan, statistics, parsers, derivation). Pure: no Redis, no database, no browser, no network.
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HarnessConfigError, IMAGE_MODES, MAX_IN_FLIGHT_JOBS, PLAN_DEFAULTS, PLAN_MAXIMA, evaluateAbort, evaluateGate, expandPlan, validateConfig } from "../../scripts/s3-measure/config";
import { percentile, summarize } from "../../scripts/s3-measure/stats";
import { descendantsRssKb, parseCgroupCpuStat, parseStatPpid, parseVmRssKb } from "../../scripts/s3-measure/proc-metrics";
import { parseRedisInfoMemory } from "../../scripts/s3-measure/samplers";
import { summarizeRuns } from "../../scripts/s3-measure/summary";
import { derive, validateInputs, BANNER } from "../../scripts/s3-measure/derive";
import { isolatedQueueName, createHarnessQueue, REAL_CLASS_PDF_QUEUE_NAME } from "../../scripts/s3-measure/worker";
import { postgresIdentity, redisIdentity, storageIdentity } from "../../scripts/s3-measure/target";
import type { RunRecord } from "../../scripts/s3-measure/types";

const dir = path.resolve(__dirname, "../../scripts/s3-measure");
const target = (over: object = {}) => ({ id: "c60", cards: 60, imageMode: "branding_photos", schoolId: "school-aaaa", tenantSchema: "school_a", termId: "term-aaaa", classId: "class-aaaa", include: "published", ...over });
const goodConfig = (over: object = {}) => ({
	targetLabel: "staging-eu", expectedHosts: { redis: "r.stg", postgres: "p.stg", storage: "s.stg" }, forbiddenHosts: ["r.prod", "p.prod", "s.prod"],
	targets: [target()], abort: { maxRssMb: 1, maxEventLoopLagP99Ms: 1, maxConsecutiveFailures: 2, maxTotalMinutes: 1, maxDbConnections: 1, maxRedisUsedMb: 1 }, ...over,
});
const pg = (host = "p.stg", db = "app", user = "stg") => postgresIdentity(`postgresql://${user}:secret@${host}:5432/${db}`);
const actual = (over: object = {}) => ({ redis: redisIdentity("r.stg", 6379), postgres: pg(), storage: storageIdentity("https://s.stg", "pdfs"), nodeEnv: "development" as string | undefined, stagingOnlyAck: "1" as string | undefined, ...over });
const trusted = (over: object = {}) => ({ allowlist: JSON.stringify({ redis: ["r.stg:6379/0"], postgres: ["stg@p.stg:5432/app"], storage: ["s.stg:443/pdfs"] }) as string | undefined, denylist: "r.prod,p.prod,s.prod" as string | undefined, ...over });

describe("config validation", () => {
	it("accepts a complete staging config and applies the documented plan defaults", () => {
		const { plan } = validateConfig(goodConfig());
		assert.deepEqual(plan, PLAN_DEFAULTS);
	});
	it("refuses the shipped example file", () => {
		const example = JSON.parse(readFileSync(path.join(dir, "config.example.json"), "utf8"));
		assert.throws(() => validateConfig(example), (e: HarnessConfigError) => e.problems.some(p => p.includes("_example")));
	});
	it("requires every abort threshold (no defaults) and a staging label and production host list", () => {
		assert.throws(() => validateConfig(goodConfig({ abort: {} })), (e: HarnessConfigError) => e.problems.filter(p => p.startsWith("abort.")).length === 6);
		assert.throws(() => validateConfig(goodConfig({ targetLabel: "prod-eu" })), HarnessConfigError);
		assert.throws(() => validateConfig(goodConfig({ forbiddenHosts: [] })), HarnessConfigError);
	});
	it("caps sample counts, card sizes and duplicate ids", () => {
		assert.throws(() => validateConfig(goodConfig({ plan: { warmRuns: PLAN_MAXIMA.warmRuns + 1 } })), HarnessConfigError);
		assert.throws(() => validateConfig(goodConfig({ plan: { soakMinutes: PLAN_MAXIMA.soakMinutes + 1 } })), HarnessConfigError);
		assert.throws(() => validateConfig(goodConfig({ targets: [target({ cards: 500 })] })), HarnessConfigError);
		assert.throws(() => validateConfig(goodConfig({ targets: [target(), target()] })), HarnessConfigError);
		assert.throws(() => validateConfig(goodConfig({ targets: [target({ tenantSchema: "x; drop" })] })), HarnessConfigError);
	});
});

describe("target gate", () => {
	const cfg = (over: object = {}) => validateConfig(goodConfig(over)).config;
	const gate = (a = actual(), t = trusted(), label: string | undefined = "staging-eu") => evaluateGate(cfg(), a, label, t);
	const refusedFor = (why: string[], part: string) => assert.ok(why.some(r => r.includes(part)), `expected "${part}" in ${JSON.stringify(why)}`);

	it("passes only for allowlisted staging targets, the typed label and the acknowledgement", () => {
		assert.deepEqual(gate(), []);
	});
	it("refuses production NODE_ENV, a missing NODE_ENV, a missing acknowledgement and a wrong or missing label", () => {
		refusedFor(gate(actual({ nodeEnv: "production" })), "production");
		refusedFor(gate(actual({ nodeEnv: undefined })), "NODE_ENV is not set");
		refusedFor(gate(actual({ nodeEnv: " " })), "NODE_ENV is not set");
		refusedFor(gate(actual({ stagingOnlyAck: undefined })), "S3H_STAGING_ONLY");
		assert.ok(gate(actual(), trusted(), "staging-us").length > 0);
		assert.ok(evaluateGate(cfg(), actual(), undefined, trusted()).length > 0);
	});
	it("cannot be talked into production by the run config", () => {
		const config = cfg({ expectedHosts: { redis: "r.prod", postgres: "p.prod", storage: "s.prod" }, forbiddenHosts: ["unrelated"] });
		const prod = actual({ redis: redisIdentity("r.prod", 6379), postgres: pg("p.prod"), storage: storageIdentity("https://s.prod", "pdfs") });
		const why = evaluateGate(config, prod, "staging-eu", trusted());
		refusedFor(why, "trusted production denylist");
		refusedFor(why, "not on the trusted staging allowlist");
	});
	it("compares the whole identity, not only the host", () => {
		refusedFor(gate(actual({ redis: redisIdentity("r.stg", 6379, 3) })), "Redis target");
		refusedFor(gate(actual({ redis: redisIdentity("r.stg", 6380) })), "Redis target");
		refusedFor(gate(actual({ postgres: pg("p.stg", "other") })), "PostgreSQL target");
		refusedFor(gate(actual({ postgres: pg("p.stg", "app", "postgres.prodref") })), "PostgreSQL target");
		refusedFor(gate(actual({ storage: storageIdentity("https://s.stg", "other-bucket") })), "storage target");
		refusedFor(gate(actual(), trusted({ denylist: "stg@p.stg:5432/app" })), "denylist");
	});
	it("fails closed without trusted lists or an identifiable target", () => {
		for (const t of [trusted({ allowlist: undefined }), trusted({ allowlist: "not json" }), trusted({ allowlist: "{}" }), trusted({ denylist: undefined }), trusted({ denylist: " , " })]) assert.ok(gate(actual(), t).length > 0);
		refusedFor(gate(actual({ postgres: postgresIdentity("postgresql://stg@p.stg/app?host=p.prod") })), "cannot be identified");
		refusedFor(gate(actual({ redis: redisIdentity("", 6379) })), "cannot be identified");
	});
	it("snapshots the trusted environment before any .env file can be loaded", () => {
		const run = readFileSync(path.join(dir, "run.ts"), "utf8");
		assert.ok(run.indexOf('from "./trusted-env"') < run.indexOf('import "../../src/config/env"'));
	});
	it("reports every reason at once", () => {
		assert.ok(gate(actual({ nodeEnv: "production", redis: redisIdentity("r.prod", 6379), stagingOnlyAck: "0" }), trusted(), "nope").length >= 4);
	});
});

describe("plan and abort criteria", () => {
	it("is sequential and bounded to one job in flight", () => { assert.equal(MAX_IN_FLIGHT_JOBS, 1); });
	it("expands cold, warm-up, warm, soak and kill steps; headroom only when enabled", () => {
		const targets = [target({ id: "a", cards: 20 }), target({ id: "b", cards: 60 }), target({ id: "h", cards: 150 })];
		const { config, plan } = validateConfig(goodConfig({ targets, plan: { coldRuns: 2, warmupRuns: 1, warmRuns: 3, soakMinutes: 5, killCaseRuns: 1 } }));
		const steps = expandPlan(config, plan);
		const count = (t: string, id?: string) => steps.filter(s => s.type === t && (!id || s.target.id === id)).length;
		assert.equal(count("cold", "a"), 2); assert.equal(count("warmup", "b"), 1); assert.equal(count("warm", "b"), 3);
		assert.equal(steps.filter(s => s.target.id === "h").length, 0);
		assert.equal(count("soak"), 1); assert.equal(count("kill"), 1);
		assert.ok(expandPlan(config, { ...plan, includeHeadroom: true }).some(s => s.target.id === "h"));
	});
	it("aborts on each breached criterion and not otherwise", () => {
		const a = validateConfig(goodConfig({ abort: { maxRssMb: 100, maxEventLoopLagP99Ms: 50, maxConsecutiveFailures: 2, maxTotalMinutes: 10, maxDbConnections: 20, maxRedisUsedMb: 30 } })).config.abort;
		const ok = { rssMb: 10, eventLoopP99Ms: 1, consecutiveFailures: 0, elapsedMinutes: 1, redisUsedMb: 1, dbConnections: 1 };
		assert.equal(evaluateAbort(a, ok), null);
		assert.equal(evaluateAbort(a, { ...ok, redisUsedMb: null, dbConnections: null }), null);
		for (const bad of [{ rssMb: 101 }, { eventLoopP99Ms: 51 }, { consecutiveFailures: 2 }, { elapsedMinutes: 11 }, { redisUsedMb: 31 }, { dbConnections: 21 }]) assert.ok(evaluateAbort(a, { ...ok, ...bad }));
	});
});

describe("statistics, parsers and summaries", () => {
	it("computes nearest-rank percentiles and ignores missing values", () => {
		const v = Array.from({ length: 100 }, (_, i) => i + 1);
		assert.equal(percentile(v, 50), 50); assert.equal(percentile(v, 95), 95); assert.equal(percentile(v, 99), 99);
		assert.equal(summarize([null, undefined]), null);
		assert.deepEqual(summarize([5, null, 1]), { n: 2, min: 1, p50: 1, p95: 5, p99: 5, max: 5 });
	});
	it("parses /proc and cgroup text", () => {
		assert.equal(parseStatPpid("123 (chrome (child) x) S 77 1 2"), 77);
		assert.equal(parseVmRssKb("Name:\tx\nVmRSS:\t  2048 kB\n"), 2048);
		assert.deepEqual(parseCgroupCpuStat("usage_usec 10\nuser_usec 1\nnr_throttled 3\nthrottled_usec 400\n"), { usageUsec: 10, nrThrottled: 3, throttledUsec: 400 });
		assert.equal(parseCgroupCpuStat("nothing"), null);
	});
	it("parses Redis INFO memory", () => {
		const m = parseRedisInfoMemory("# Memory\r\nused_memory:1048576\r\nused_memory_peak:2097152\r\nmaxmemory:0\r\n");
		assert.deepEqual(m, { usedMb: 1, peakMb: 2, maxMemoryMb: 0 });
		assert.equal(parseRedisInfoMemory("x"), null);
	});
	const rec = (over: Partial<RunRecord>): RunRecord => ({ kind: "warm", targetId: "t", cards: 60, imageMode: "none", browser: "warm", index: 0, ok: true, enqueuedAtMs: 0, cacheReadableAtMs: 1, e2eMs: 100, queueWaitMs: 5, jobMs: 90,
		phases: { gatherPlanMs: 10, cacheReadMs: 5, renderMs: 60, cacheWriteMs: 8, cacheEvictMs: 2, pdfBytes: 1000, rendered: true },
		metrics: { workerPid: 1, workerRssPeakMb: 200, chromiumRssPeakMb: 800, otherChildRssPeakMb: 0, rssPeakMb: 1000, workerCpuUserMs: 1, workerCpuSystemMs: 1, cgroupThrottledMs: null, cgroupThrottledPeriods: null, workerEventLoopP50Ms: 1, workerEventLoopP99Ms: 2, workerEventLoopMaxMs: 3, redisUsedPeakMb: 5, redisPingP99Ms: 1, dbConnectionsPeak: 4, dbActivePeak: 1 }, ...over });
	it("discards warm-ups, counts failures separately and groups by cell", () => {
		const s = summarizeRuns([rec({}), rec({ e2eMs: 300 }), rec({ kind: "warmup", e2eMs: 9999 }), rec({ ok: false, e2eMs: null }), rec({ kind: "cold", browser: "cold", e2eMs: 700 })]);
		assert.equal(s.cells["60c-none|warm"].e2eMs!.n, 2); assert.equal(s.cells["60c-none|warm"].e2eMs!.max, 300);
		assert.equal(s.failures["60c-none|warm"], 1); assert.equal(s.cells["60c-none|cold"].e2eMs!.p50, 700);
	});
	it("derives proposal inputs, always labelled not approved, and refuses missing owner inputs", () => {
		const { cells } = summarizeRuns([20, 60, 150].flatMap(cards => IMAGE_MODES.map(imageMode => rec({ cards, imageMode, e2eMs: cards * 10, phases: { ...rec({}).phases!, renderMs: cards * 16 }, metrics: { ...rec({}).metrics!, rssPeakMb: cards * 15 } }))));
		const inputs = validateInputs({ activeSchools: 5, liveSlots: 1, queuedCapCandidates: [10, 30], maxClassCardsPd5: 60, workerMemoryLimitMb: 2000, renderTimeoutMs: 120000, baselineP95Ms: { "20": 400, "60": 1000, "150": 2400 } });
		const out = derive({ cells }, inputs);
		assert.equal(out.banner, BANNER);
		assert.equal(out.proposalInputs.maxCardsCandidate.value, 60);
		assert.equal(out.proposalInputs.waitModel.length, 2);
		assert.ok(out.proposalInputs.multiplierK.max !== null);
		assert.throws(() => validateInputs({}), /derive refused/);
	});
});

describe("process metrics", () => {
	it("counts Chromium and everything under it apart from other helper processes", () => {
		const proc = mkdtempSync(path.join(os.tmpdir(), "s3h-proc-"));
		const add = (pid: number, ppid: number, comm: string, kb: number) => {
			mkdirSync(path.join(proc, String(pid)));
			writeFileSync(path.join(proc, String(pid), "stat"), `${pid} (${comm}) S ${ppid} 0 0`);
			writeFileSync(path.join(proc, String(pid), "comm"), `${comm}\n`);
			writeFileSync(path.join(proc, String(pid), "status"), `VmRSS:\t${kb} kB\n`);
		};
		try {
			add(10, 1, "node", 999); add(11, 10, "esbuild", 5); add(12, 10, "chrome", 100); add(13, 12, "chrome_crashpad", 10); add(14, 12, "zygote", 20); add(15, 1, "chrome", 5000);
			assert.deepEqual(descendantsRssKb(10, proc), { chromiumKb: 130, otherKb: 5 });
		} finally { rmSync(proc, { recursive: true, force: true }); }
	});
});

describe("sizing rules", () => {
	const stat = (p50: number, p95 = p50, p99 = p95) => ({ n: 30, min: p50, p50, p95, p99, max: p99 });
	const cell = (render: ReturnType<typeof stat>, rss = 100) => ({ renderMs: render, e2eMs: render, rssPeakMb: stat(rss) });
	const size = (cards: number, render = stat(100), rss = 100) => Object.fromEntries(IMAGE_MODES.map(m => [`${cards}c-${m}|warm`, cell(render, rss)]));
	const inputs = validateInputs({ activeSchools: 1, liveSlots: 1, queuedCapCandidates: [60], maxClassCardsPd5: 100, workerMemoryLimitMb: 2000, renderTimeoutMs: 100_000, baselineP95Ms: { "20": 100, "60": 100, "100": 100 } });

	it("uses the soak p99 for a cell whose p95 / p50 exceeds 1.5", () => {
		const out = derive({ cells: { "60c-none|warm": cell(stat(100, 151)), "60c-none|soak": cell(stat(100, 200, 300)) } }, inputs);
		assert.equal(out.proposalInputs.multiplierK.max, 3);
		assert.equal(out.proposalInputs.perJobSizingMs["60c-none|warm"], 300);
		assert.equal(out.proposalInputs.waitModel[0].worstCaseWaitMinutes, 0.3);
		assert.equal(out.tailRule[0].source, "soak p99");
	});
	it("keeps the warm p95 at a ratio of exactly 1.5", () => {
		const out = derive({ cells: { "60c-none|warm": cell(stat(100, 150)), "60c-none|soak": cell(stat(100, 900, 900)) } }, inputs);
		assert.equal(out.proposalInputs.perJobSizingMs["60c-none|warm"], 150);
	});
	it("withholds figures when a wide tail has no soak data for that size", () => {
		const out = derive({ cells: { ...size(20), "60c-none|warm": cell(stat(100, 400)), "20c-none|soak": cell(stat(100)) } }, inputs);
		assert.equal(out.proposalInputs.multiplierK.max, null);
		assert.deepEqual(out.proposalInputs.waitModel, []);
		assert.equal(out.proposalInputs.queuedTtlFloorMinutes, null);
	});
	it("judges each size by its worst image mode and never skips past a failing size", () => {
		const cells = { ...size(20), ...size(60), "100c-none|warm": cell(stat(100)), "60c-branding_photos|warm": cell(stat(100), 1900) };
		const out = derive({ cells }, inputs);
		assert.equal(out.proposalInputs.maxCardsCandidate.value, 20);
		assert.deepEqual(out.proposalInputs.maxCardsCandidate.bySize["60"], ["branding_photos: memory"]);
		assert.equal(derive({ cells: { ...cells, ...size(60), ...size(100) } }, inputs).proposalInputs.maxCardsCandidate.value, 100);
		assert.equal(derive({ cells: { ...size(20), ...size(60, stat(100), 1900), ...size(100) } }, inputs).proposalInputs.maxCardsCandidate.value, 20);
	});
	it("requires every image mode and no failed runs", () => {
		assert.equal(derive({ cells: { "100c-none|warm": cell(stat(100)) } }, inputs).proposalInputs.maxCardsCandidate.value, null);
		assert.equal(derive({ cells: { ...size(20), ...size(60) }, failures: { "60c-branding|warm": 1 } }, inputs).proposalInputs.maxCardsCandidate.value, 20);
	});
	it("shows the PD-5 cap and proposes only a measured size within it", () => {
		const out = derive({ cells: { ...size(20), ...size(60), ...size(100) } }, { ...inputs, maxClassCardsPd5: 70 });
		assert.equal(out.proposalInputs.maxCardsCandidate.pd5Cap, 87);
		assert.equal(out.proposalInputs.maxCardsCandidate.value, 60);
	});
});

describe("isolation from the production class-PDF queue", () => {
	it("uses a per-run queue name and refuses the real queue name", () => {
		assert.match(isolatedQueueName("abc123ef"), /^s3h-abc123ef-class-pdf$/);
		assert.throws(() => isolatedQueueName("BAD NAME"));
		assert.throws(() => createHarnessQueue(REAL_CLASS_PDF_QUEUE_NAME, {}), /refusing queue/);
	});
	it("never imports the real class-PDF queue or worker modules, nor touches the real queue name", () => {
		for (const f of readdirSync(dir).filter(n => n.endsWith(".ts") && n !== "worker.ts")) {
			const src = readFileSync(path.join(dir, f), "utf8");
			assert.doesNotMatch(src, /class-pdf\.queue|class-pdf\.worker|"report-card-class-pdf"/, f);
		}
		const w = readFileSync(path.join(dir, "worker.ts"), "utf8");
		assert.doesNotMatch(w, /from "[^"]*class-pdf\.(queue|worker)"/);
	});
	it("contains no production defaults, MongoDB or Mongoose, and no hard-coded hosts", () => {
		for (const f of [...readdirSync(dir).filter(n => n.includes(".")), "container/Dockerfile"]) {
			const src = readFileSync(path.join(dir, f), "utf8");
			assert.doesNotMatch(src, /mongo/i, f);
			assert.doesNotMatch(src, /process\.env\.(REDIS_HOST|DATABASE_URL)\s*=/, f);
		}
	});
});

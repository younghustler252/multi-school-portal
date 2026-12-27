/*
| R2.4 S3 measurement harness hardening: process cleanup (real processes), Redis/Chromium metadata, operator evidence, parity limitations, delivery form.
| No Redis, database or network. The real-Chromium test skips when Chromium cannot start in the environment and says so.
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { RUN_ENV, listHarnessProcesses, parseStat, reapProcesses, runIdOf, scanHarnessProcesses, staleHarnessProcesses, staleHarnessScan } from "../../scripts/s3-measure/procs";
import { captureRedisMeta, isKnown } from "../../scripts/s3-measure/redis-meta";
import { compareEvidence, evictionBlock, evidenceHash, validateOperatorEvidence } from "../../scripts/s3-measure/operator-evidence";
import { collectBrowserInfo, puppeteerPackageVersion } from "../../scripts/s3-measure/browser-info";
import { parityLimitations } from "../../scripts/s3-measure/limitations";
import { checkExpectations, parseArgs } from "../../scripts/s3-measure/verify-env";
import { derive } from "../../scripts/s3-measure/derive";

const apiRoot = path.resolve(__dirname, "../..");
const scripts = path.join(apiRoot, "scripts/s3-measure");
const fixtures = path.join(__dirname, "fixtures");
const alive = (pid: number) => {
	try { process.kill(pid, 0); } catch { return false; }
	try { return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
};
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const onLinux = process.platform === "linux";
const runIdFor = () => `t${randomBytes(5).toString("hex")}`;

async function startParent(script: string, runId: string): Promise<{ proc: ChildProcess; line: string }> {
	const proc = spawn(process.execPath, [path.join(fixtures, script)], { env: { ...process.env, [RUN_ENV]: runId }, stdio: ["ignore", "pipe", "inherit"] });
	const line = await new Promise<string>((resolve, reject) => {
		let buf = "";
		const t = setTimeout(() => reject(new Error("fixture did not report in time")), 30_000);
		proc.stdout!.on("data", d => { buf += d; const nl = buf.indexOf("\n"); if (nl >= 0) { clearTimeout(t); resolve(buf.slice(0, nl)); } });
		proc.once("exit", () => { clearTimeout(t); resolve(buf.trim() || "EXIT"); });
	});
	return { proc, line };
}
const killAndWait = (proc: ChildProcess) => new Promise<void>(r => { if (proc.exitCode !== null || proc.signalCode) return r(); proc.once("exit", () => r()); proc.kill("SIGKILL"); });

describe("process parsing (fake /proc)", () => {
	it("parses ppid and start time after the LAST ')' so odd command names cannot shift fields", () => {
		const rest = "S 77 1 1 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 3 0 99999 1000 2000";
		assert.deepEqual(parseStat(`1234 (we) ird) ${rest}`), { ppid: 77, startTicks: "99999" });
		assert.equal(parseStat("garbage"), null);
	});
	it("reads the run id from a NUL-separated environment block", () => {
		assert.equal(runIdOf(`A=1\0${RUN_ENV}=run42\0B=2\0`), "run42");
		assert.equal(runIdOf(`A=1\0${RUN_ENV}=\0`), null);
		assert.equal(runIdOf("A=1\0"), null);
	});
	const fakeProc = (entries: Array<{ pid: number; run: string | null; start: string }>) => {
		const root = mkdtempSync(path.join(os.tmpdir(), "s3h-proc-"));
		for (const e of entries) {
			const d = path.join(root, String(e.pid)); mkdirSync(d);
			writeFileSync(path.join(d, "environ"), e.run ? `X=1\0${RUN_ENV}=${e.run}\0` : "X=1\0");
			writeFileSync(path.join(d, "stat"), `${e.pid} (chrome) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${e.start} 1 1`);
			writeFileSync(path.join(d, "cmdline"), "/usr/bin/chrome\0--headless\0");
		}
		mkdirSync(path.join(root, "self"));
		return root;
	};
	it("lists only processes of the asked run, ignores others and non-numeric entries", () => {
		const root = fakeProc([{ pid: 900001, run: "a", start: "10" }, { pid: 900002, run: "b", start: "11" }, { pid: 900003, run: null, start: "12" }]);
		try {
			assert.deepEqual(listHarnessProcesses({ procRoot: root, runId: "a" }).map(p => p.pid), [900001]);
			assert.deepEqual(listHarnessProcesses({ procRoot: root }).map(p => p.pid).sort(), [900001, 900002]);
			assert.deepEqual(staleHarnessProcesses(root).map(p => p.runId).sort(), ["a", "b"]);
			assert.deepEqual(listHarnessProcesses({ procRoot: root, excludePids: [900001] }).map(p => p.pid), [900002]);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
	it("a reused pid is never signalled again and stays visible as unresolved (not clean)", async () => {
		const root = fakeProc([{ pid: 900010, run: "r", start: "100" }]);
		const killed: number[] = [];
		try {
			let round = 0;
			const result = await reapProcesses({
				runId: "r", procRoot: root, deadlineMs: 500, intervalMs: 1,
				kill: pid => killed.push(pid),
				sleep: async () => { if (++round === 1) writeFileSync(path.join(root, "900010", "stat"), "900010 (x) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555 1 1"); },
			});
			assert.deepEqual(killed, [900010], "signalled once with the verified identity, never after the start time changed");
			assert.deepEqual(result.found, [900010]);
			assert.equal(result.remaining.length, 1);
			assert.deepEqual([result.remaining[0].pid, result.remaining[0].status, result.remaining[0].startTicks, result.remaining[0].firstSeenStartTicks], [900010, "pid-reused", "555", "100"]);
			assert.equal(result.clean, false);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
	it("a marker process whose start time cannot be read is unverified: not signalled, not clean", async () => {
		const root = fakeProc([{ pid: 900011, run: "r", start: "100" }]);
		rmSync(path.join(root, "900011", "stat")); mkdirSync(path.join(root, "900011", "stat"));
		const killed: number[] = [];
		try {
			const scan = scanHarnessProcesses({ procRoot: root, runId: "r" });
			assert.equal(scan.processes[0].startTicks, null);
			assert.equal(scan.coverage.complete, false);
			const result = await reapProcesses({ runId: "r", procRoot: root, deadlineMs: 100, intervalMs: 1, kill: pid => killed.push(pid) });
			assert.deepEqual(killed, []);
			assert.equal(result.remaining[0].status, "identity-unverified");
			assert.equal(result.clean, false);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
	it("is bounded: a process that never dies is reported as remaining after the deadline", async () => {
		const root = fakeProc([{ pid: 900020, run: "r", start: "100" }]);
		try {
			const t0 = Date.now();
			const result = await reapProcesses({ runId: "r", procRoot: root, deadlineMs: 150, intervalMs: 10, kill: () => undefined });
			assert.ok(Date.now() - t0 < 2000);
			assert.deepEqual(result.remaining.map(p => p.pid), [900020]);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
	it("reports nothing found for an empty run", async () => {
		const root = fakeProc([]);
		try { const r = await reapProcesses({ runId: "none", procRoot: root, deadlineMs: 50 }); assert.deepEqual([r.found, r.remaining, r.clean, r.coverage.complete], [[], [], true, true]); } finally { rmSync(root, { recursive: true, force: true }); }
	});
});

describe("the /proc scan reports its coverage and fails closed", () => {
	const root = () => mkdtempSync(path.join(os.tmpdir(), "s3h-cov-"));
	const addProc = (r: string, pid: number, environ: "ok" | "unreadable" | "absent", run = "a") => {
		const d = path.join(r, String(pid)); mkdirSync(d);
		if (environ === "ok") writeFileSync(path.join(d, "environ"), `X=1\0${RUN_ENV}=${run}\0`);
		if (environ === "unreadable") mkdirSync(path.join(d, "environ"));
		writeFileSync(path.join(d, "stat"), `${pid} (c) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 77 1 1`);
	};
	it("an unlistable proc root is an incomplete scan, not an empty one", async () => {
		const missing = path.join(os.tmpdir(), "s3h-no-such-proc");
		const scan = scanHarnessProcesses({ procRoot: missing });
		assert.deepEqual([scan.processes.length, scan.coverage.complete, scan.coverage.gaps[0].pid], [0, false, null]);
		assert.equal(staleHarnessScan(missing).coverage.complete, false, "the stale-process preflight cannot report a clean state");
		const result = await reapProcesses({ runId: "a", procRoot: missing, deadlineMs: 50 });
		assert.deepEqual([result.remaining.length, result.clean, result.coverage.complete], [0, false, false], "nothing found, yet not clean");
	});
	it("a process that cannot be read for a reason other than exiting is a gap", () => {
		const r = root();
		try {
			addProc(r, 900101, "unreadable");
			const scan = scanHarnessProcesses({ procRoot: r, runId: "a", ownUid: statSync(r).uid });
			assert.equal(scan.coverage.complete, false);
			assert.equal(scan.coverage.gaps[0].pid, 900101);
			assert.match(scan.coverage.gaps[0].reason, /environ/);
		} finally { rmSync(r, { recursive: true, force: true }); }
	});
	it("a process that exited mid-scan (ENOENT) is an ordinary race and keeps the scan complete", () => {
		const r = root();
		try {
			addProc(r, 900102, "absent"); addProc(r, 900103, "ok");
			const scan = scanHarnessProcesses({ procRoot: r, runId: "a" });
			assert.deepEqual([scan.coverage.complete, scan.coverage.vanished, scan.processes.map(p => p.pid)], [true, 1, [900103]]);
		} finally { rmSync(r, { recursive: true, force: true }); }
	});
	it("an unreadable process owned by another user cannot be ours and does not make the scan incomplete, but is counted", () => {
		const r = root();
		try {
			addProc(r, 900104, "unreadable");
			const scan = scanHarnessProcesses({ procRoot: r, ownUid: statSync(r).uid + 1 });
			assert.deepEqual([scan.coverage.complete, scan.coverage.skippedForeignUid, scan.coverage.gaps.length], [true, 1, 0]);
		} finally { rmSync(r, { recursive: true, force: true }); }
	});
	it("an incomplete final scan makes the cleanup not clean even when no process was found", async () => {
		const r = root();
		try {
			addProc(r, 900105, "unreadable");
			const result = await reapProcesses({ runId: "a", procRoot: r, ownUid: statSync(r).uid, deadlineMs: 50 });
			assert.deepEqual([result.remaining.length, result.coverage.complete, result.clean], [0, false, false]);
		} finally { rmSync(r, { recursive: true, force: true }); }
	});
});

describe("worker kill leaves a detached child alive, and the reap removes it (real processes)", () => {
	it("SIGKILL of the parent does not stop a detached grandchild; the marker finds it; reap ends it", async (t) => {
		if (!onLinux) return t.skip("needs /proc");
		const runId = runIdFor();
		const { proc, line } = await startParent("s3-orphan-parent.cjs", runId);
		const grandchild = Number(/^READY (\d+)$/.exec(line)?.[1]);
		assert.ok(grandchild > 0, `fixture said: ${line}`);
		try {
			await killAndWait(proc);
			assert.equal(alive(grandchild), true, "documented behaviour: the grandchild survives the SIGKILL of its parent");
			const found = listHarnessProcesses({ runId });
			assert.ok(found.some(p => p.pid === grandchild), "found through the inherited marker although it is no longer a descendant");
			assert.equal(found.find(p => p.pid === grandchild)!.ppid !== proc.pid, true);
			const result = await reapProcesses({ runId });
			assert.ok(result.found.includes(grandchild));
			assert.deepEqual(result.remaining, []);
			assert.equal(listHarnessProcesses({ runId }).length, 0);
			for (let i = 0; i < 40 && alive(grandchild); i++) await sleep(25);
			assert.equal(alive(grandchild), false);
		} finally { await reapProcesses({ runId }).catch(() => undefined); }
	});
	it("a later run is isolated: reaping run B never touches run A, and run A's leftovers are reported as stale", async (t) => {
		if (!onLinux) return t.skip("needs /proc");
		const a = runIdFor(), b = runIdFor();
		const pa = await startParent("s3-orphan-parent.cjs", a);
		const ga = Number(/^READY (\d+)$/.exec(pa.line)?.[1]);
		try {
			await killAndWait(pa.proc);
			const staleIds = staleHarnessProcesses().map(p => p.runId);
			assert.ok(staleIds.includes(a), "a new run would refuse to start while run A's processes exist");
			const resultB = await reapProcesses({ runId: b, deadlineMs: 200 });
			assert.deepEqual([resultB.found, resultB.remaining], [[], []]);
			assert.equal(alive(ga), true, "run B's cleanup left run A alone");
		} finally { await reapProcesses({ runId: a }).catch(() => undefined); }
	});
	it("the harness's own pid is never a reap target", () => {
		const prev = process.env[RUN_ENV];
		process.env[RUN_ENV] = "self-run";
		try { assert.ok(!listHarnessProcesses({ runId: "self-run" }).some(p => p.pid === process.pid)); } finally { if (prev === undefined) delete process.env[RUN_ENV]; else process.env[RUN_ENV] = prev; }
	});
});

describe("real Chromium after a worker SIGKILL", () => {
	it("is left alive (crashpad included) and is removed by the run-marker reap", async (t) => {
		if (!onLinux) return t.skip("needs /proc");
		const runId = runIdFor();
		const { proc, line } = await startParent("s3-chromium-parent.cjs", runId);
		if (!line.startsWith("READY")) { await killAndWait(proc); return t.skip(`Chromium could not start here (${line}); the real-browser case was NOT exercised in this environment`); }
		const chromePid = Number(line.split(" ")[1]);
		try {
			await killAndWait(proc);
			assert.equal(alive(chromePid), true, "Chromium survives the worker's SIGKILL");
			const before = listHarnessProcesses({ runId });
			assert.ok(before.length >= 1 && before.some(p => p.pid === chromePid));
			const result = await reapProcesses({ runId, deadlineMs: 10_000 });
			assert.deepEqual(result.remaining, []);
			assert.equal(listHarnessProcesses({ runId }).length, 0);
		} finally { await reapProcesses({ runId, deadlineMs: 10_000 }).catch(() => undefined); }
	});
});

describe("Redis metadata is tri-state and never turns 'unreadable' into 0", () => {
	const info = (map: Record<string, string>) => async (s?: string) => { if (!(s! in map)) throw new Error("ERR unknown"); return map[s!]; };
	it("reads maxmemory, policy and version from INFO", async () => {
		const m = await captureRedisMeta({ info: info({ server: "redis_version:7.2.4\r\nredis_mode:standalone\r\n", memory: "maxmemory:268435456\r\nmaxmemory_policy:noeviction\r\n" }), config: async () => { throw new Error("unused"); } });
		assert.deepEqual([m.version.status, m.maxmemoryBytes.status, m.maxmemoryPolicy.status], ["ok", "ok", "ok"]);
		assert.equal(isKnown(m.maxmemoryBytes) && m.maxmemoryBytes.value, 268435456);
	});
	it("records a real maxmemory 0 as ok with an explanation, distinct from unreadable", async () => {
		const m = await captureRedisMeta({ info: info({ server: "redis_version:7.2.4\r\n", memory: "maxmemory:0\r\nmaxmemory_policy:noeviction\r\n" }), config: async () => [] });
		assert.deepEqual(m.maxmemoryBytes, { status: "ok", value: 0, source: "INFO memory" });
		assert.ok(m.notes.some(n => /no memory limit/.test(n)));
	});
	it("classifies a permission error as permission_denied and any other failure as unavailable, never as a number", async () => {
		const denied = await captureRedisMeta({ info: async () => { throw new Error("NOPERM this user has no permissions to run the 'info' command"); }, config: async () => { throw new Error("NOPERM no permissions to run config"); } });
		assert.equal(denied.maxmemoryBytes.status, "permission_denied");
		assert.equal(denied.version.status, "permission_denied");
		const down = await captureRedisMeta({ info: async () => { throw new Error("connect ECONNREFUSED"); }, config: async () => { throw new Error("connect ECONNREFUSED"); } });
		assert.equal(down.maxmemoryBytes.status, "unavailable");
		assert.ok(!("value" in down.maxmemoryBytes));
	});
	it("falls back to CONFIG GET when INFO lacks the field", async () => {
		const m = await captureRedisMeta({ info: info({ server: "redis_version:7.0.0\r\n", memory: "used_memory:1\r\n" }), config: async (_g: string, key: string) => [key, key === "maxmemory" ? "1048576" : "noeviction"] });
		assert.equal(isKnown(m.maxmemoryBytes) && m.maxmemoryBytes.value, 1048576);
		assert.equal(isKnown(m.maxmemoryBytes) && m.maxmemoryBytes.source, "CONFIG GET maxmemory");
		assert.equal(isKnown(m.maxmemoryPolicy) && m.maxmemoryPolicy.value, "noeviction");
	});
	it("a non-numeric maxmemory is unavailable, not 0", async () => {
		const m = await captureRedisMeta({ info: info({ server: "redis_version:7.0.0\r\n", memory: "maxmemory:abc\r\n" }), config: async () => [] });
		assert.equal(m.maxmemoryBytes.status, "unavailable");
	});
});

describe("a confirmed eviction policy other than noeviction blocks the run", () => {
	const meta = (memory: string) => captureRedisMeta({ info: async s => (s === "server" ? "redis_version:7.2.4\r\n" : memory), config: async () => [] });
	it("passes only for a read noeviction", async () => {
		assert.equal(evictionBlock(await meta("maxmemory:0\r\nmaxmemory_policy:noeviction\r\n")), null);
	});
	it("blocks every other confirmed policy and names the value", async () => {
		for (const p of ["allkeys-lru", "volatile-lru", "allkeys-lfu", "volatile-ttl", "allkeys-random"]) assert.match(evictionBlock(await meta(`maxmemory_policy:${p}\r\n`))!, new RegExp(`"${p}".*noeviction`));
	});
	it("does not treat an unreadable policy as confirmed-unsafe or as safe: it stays tri-state", async () => {
		const denied = await captureRedisMeta({ info: async () => { throw new Error("NOPERM"); }, config: async () => { throw new Error("NOPERM"); } });
		assert.equal(denied.maxmemoryPolicy.status, "permission_denied");
		assert.equal(evictionBlock(denied), null);
		const missing = await meta("used_memory:1\r\n");
		assert.equal(missing.maxmemoryPolicy.status, "unavailable");
		assert.equal(evictionBlock(missing), null);
	});
	it("run.ts checks it before any worker is started, refuses with exit 2 and preserves the discrepancy in refused.json", () => {
		const run = readFileSync(path.join(scripts, "run.ts"), "utf8");
		const gate = run.indexOf("evictionBlock(redis)");
		assert.ok(gate > 0 && gate < run.indexOf("measurer ??= await WorkerChild.start(workerArgs, onSample);\n\t\tconst browser"), "the gate precedes the worker start");
		assert.match(run, /refused\.json[\s\S]*discrepancies: compareEvidence/);
		assert.match(run, /exitCode = e instanceof RunRefused \? 2 : 1/);
		assert.match(run, /scanIncomplete: !x\.coverage\.complete/);
		assert.match(run, /!leftovers\.clean[\s\S]*exitCode = 5/);
		assert.match(run, /scan && !scan\.coverage\.complete/);
	});
});

describe("operator evidence (fail closed)", () => {
	const good = () => ({
		environmentLabel: "staging-eu", attestedBy: "ops@example.test", attestedAt: "2026-12-01T10:00:00Z",
		redis: { provider: "managed", persistence: "aof", haTopology: "replica", instanceMemoryMb: 1024, maxmemoryBytes: 0, maxmemoryPolicy: "noeviction", version: "7.2" },
		worker: { image: "registry.example/worker@sha256:abc", cpuLimit: "2", memoryLimitMb: 2048, replicas: 2, rollingSurge: 1 },
	});
	it("accepts complete evidence for the same environment", () => assert.deepEqual(validateOperatorEvidence(good(), "staging-eu").problems, []));
	it("refuses evidence for another environment, and each missing or invalid field", () => {
		assert.ok(validateOperatorEvidence(good(), "staging-us").problems.some(p => /environmentLabel/.test(p)));
		const bad = good() as any; bad.redis.persistence = "maybe"; bad.redis.haTopology = ""; delete bad.worker.image; bad.attestedAt = "soon"; bad.redis.instanceMemoryMb = 0;
		const { evidence, problems } = validateOperatorEvidence(bad, "staging-eu");
		assert.equal(evidence, null);
		for (const re of [/persistence/, /haTopology/, /worker\.image/, /attestedAt/, /instanceMemoryMb/]) assert.ok(problems.some(p => re.test(p)), String(re));
		assert.ok(validateOperatorEvidence({ ...good(), _example: true }, "staging-eu").problems.some(p => /shipped example/.test(p)));
		const shipped = JSON.parse(readFileSync(path.join(scripts, "operator-evidence.example.json"), "utf8"));
		assert.equal(validateOperatorEvidence(shipped, shipped.environmentLabel).evidence, null);
		assert.equal(validateOperatorEvidence(null, "x").evidence, null);
		assert.equal(validateOperatorEvidence("text", "x").evidence, null);
	});
	it("hashes the exact file text", () => { assert.equal(evidenceHash("a"), evidenceHash("a")); assert.notEqual(evidenceHash("a"), evidenceHash("a ")); assert.match(evidenceHash("a"), /^[0-9a-f]{64}$/); });
	it("reports disagreements with what the harness read, and ignores what it could not read", async () => {
		const ev = good();
		const read = await captureRedisMeta({ info: async s => (s === "server" ? "redis_version:6.2.0\r\n" : "maxmemory:1000\r\nmaxmemory_policy:allkeys-lru\r\n"), config: async () => [] });
		const d = compareEvidence(ev as any, read).join(" | ");
		assert.match(d, /maxmemory: operator says 0, harness read 1000/);
		assert.match(d, /maxmemory-policy: operator says noeviction/);
		assert.match(d, /redis version/);
		assert.match(d, /BullMQ requires noeviction/);
		const unreadable = await captureRedisMeta({ info: async () => { throw new Error("NOPERM"); }, config: async () => { throw new Error("NOPERM"); } });
		assert.deepEqual(compareEvidence(ev as any, unreadable), []);
	});
});

describe("Chromium and Puppeteer metadata", () => {
	it("collects versions, awaits the async executablePath and flags an env override", async () => {
		const info = await collectBrowserInfo({ browser: { version: async () => "Chrome/158.0.1" }, puppeteer: { executablePath: async () => "/x/chrome" }, puppeteerEntry: require.resolve("puppeteer"), env: { PUPPETEER_EXECUTABLE_PATH: "/x/chrome" } });
		assert.equal(info.browserVersion, "Chrome/158.0.1");
		assert.equal(info.executablePath, "/x/chrome");
		assert.equal(info.executablePathFromEnv, true);
		assert.match(info.puppeteerVersion ?? "", /^\d+\.\d+\.\d+/);
	});
	it("does not fail when the executable path cannot be resolved; a browser that cannot report a version fails the collection", async () => {
		const info = await collectBrowserInfo({ browser: { version: async () => "Chrome/1" }, puppeteer: { executablePath: () => { throw new Error("none"); } }, puppeteerEntry: "/nowhere/index.js", env: {} });
		assert.equal(info.executablePath, null);
		assert.equal(info.puppeteerVersion, null);
		await assert.rejects(collectBrowserInfo({ browser: { version: async () => { throw new Error("no browser"); } }, puppeteer: { executablePath: async () => "/x" }, puppeteerEntry: "/nowhere/index.js" }), /no browser/);
	});
	it("finds the puppeteer package version by walking up from its entry file", () => {
		assert.equal(puppeteerPackageVersion("/a/b/c/index.js", p => (p === "/a/b/package.json" ? JSON.stringify({ name: "puppeteer", version: "9.9.9" }) : (() => { throw new Error("ENOENT"); })())), "9.9.9");
	});
});

describe("verify-env expectations", () => {
	const base = { node: "v22.1.0", platform: "linux", puppeteerVersion: "25.8.0", browserVersion: "Chrome/158.0.1" };
	it("passes when every expectation matches", () => assert.deepEqual(checkExpectations(base, { nodeMajor: 22, chromiumMajor: 158, puppeteer: "25.8.0" }), []));
	it("reports each mismatch and non-Linux platforms", () => {
		const p = checkExpectations({ ...base, platform: "darwin" }, { nodeMajor: 20, chromiumMajor: 150, puppeteer: "1.0.0" });
		assert.equal(p.length, 4);
		assert.equal(checkExpectations({ ...base, browserVersion: null }, { chromiumMajor: 158 }).length, 1);
	});
	it("parses the command line", () => assert.deepEqual(parseArgs(["--expect-node-major", "22", "--expect-chromium-major", "158", "--expect-puppeteer", "25.8.0"]), { nodeMajor: 22, chromiumMajor: 158, puppeteer: "25.8.0" }));
});

describe("parity limitations are stated in every artifact", () => {
	it("lists the isolated worker, the unenforced DB pool budget, sequential jobs and the not-production statement", () => {
		const l = parityLimitations({ nodeEnv: "development", processConnectionBudgetSet: false });
		assert.deepEqual(l.map(x => x.id), ["isolated-worker", "db-pool-enforcement", "sequential", "isolated-queue", "cpu-scope", "not-production"]);
		assert.match(l[0].text, /12 other workers/);
		assert.match(l[1].text, /NODE_ENV=development/);
		assert.match(l[5].text, /120-school/);
	});
	it("derive carries the limitations of the run, and warns when the summary has none", () => {
		const inputs = { activeSchools: 1, liveSlots: 1, queuedCapCandidates: [1], maxClassCardsPd5: 100, workerMemoryLimitMb: 1000, renderTimeoutMs: 1000, baselineP95Ms: {} };
		const limits = parityLimitations({ nodeEnv: "test", processConnectionBudgetSet: false });
		const withLimits = derive({ cells: {}, limitations: limits }, inputs);
		assert.deepEqual(withLimits.limitations, limits);
		assert.equal(withLimits.limitationsWarning, null);
		const without = derive({ cells: {} }, inputs);
		assert.deepEqual(without.limitations, []);
		assert.match(without.limitationsWarning!, /not produced by a hardened harness/);
	});
	it("run.ts writes limitations into environment.json and summary.json and refuses runs without operator evidence, off Linux, and with stale processes", () => {
		const run = readFileSync(path.join(scripts, "run.ts"), "utf8");
		assert.match(run, /limitations,?\s*};?/);
		assert.match(run, /summary\.json[\s\S]*limitations|limitations[\s\S]*summary\.json/);
		for (const re of [/--operator-evidence/, /process\.platform !== "linux"/, /staleHarnessScan/, /process\.exit\(5\)|exit code 5|exitCode = 5/]) assert.match(run, re);
	});
});

describe("delivery form", () => {
	const pkg = JSON.parse(readFileSync(path.join(apiRoot, "package.json"), "utf8"));
	it("keeps the tsx scripts and adds compiled equivalents, without touching dependencies or the production build", () => {
		assert.equal(pkg.scripts["s3:measure"], "tsx scripts/s3-measure/run.ts");
		assert.equal(pkg.scripts["s3:build"], "tsc -p tsconfig.s3-measure.json");
		assert.equal(pkg.scripts["s3:measure:dist"], "node dist-s3/scripts/s3-measure/run.js");
		assert.equal(pkg.scripts["s3:derive:dist"], "node dist-s3/scripts/s3-measure/derive.js");
		assert.equal(pkg.scripts["s3:verify-env"], "node dist-s3/scripts/s3-measure/verify-env.js");
		assert.equal(pkg.scripts.build, "tsc");
		assert.equal(pkg.scripts["start:worker"], "node dist/worker.js");
		assert.ok(pkg.devDependencies.tsx && !pkg.dependencies.tsx);
	});
	it("the measurement build is separate from the production build and ignored by git", () => {
		const prod = JSON.parse(readFileSync(path.join(apiRoot, "tsconfig.json"), "utf8").replace(/\/\/.*$/gm, ""));
		assert.deepEqual(prod.include, ["src/**/*"]);
		const m = JSON.parse(readFileSync(path.join(apiRoot, "tsconfig.s3-measure.json"), "utf8"));
		assert.equal(m.compilerOptions.outDir, "dist-s3");
		assert.deepEqual(m.include, ["src/**/*", "scripts/s3-measure/**/*"]);
		assert.match(readFileSync(path.resolve(apiRoot, "../../.gitignore"), "utf8"), /^apps\/api\/dist-s3\/$/m);
	});
	it("the measurement container template installs production dependencies only and has no default base image", () => {
		const f = readFileSync(path.join(scripts, "container/Dockerfile"), "utf8");
		assert.match(f, /^ARG NODE_IMAGE$/m);
		assert.match(f, /npm ci --omit=dev/);
		assert.match(f, /npm run s3:build/);
		assert.match(f, /USER \w+/);
		assert.doesNotMatch(f, /ARG NODE_IMAGE=/);
		assert.doesNotMatch(f, /mongo|mongoose/i);
		assert.match(f, /UNVERIFIED/);
	});
	it("the harness sources contain no MongoDB and no production target default", () => {
		for (const f of ["run.ts", "verify-env.ts", "procs.ts", "redis-meta.ts", "operator-evidence.ts", "limitations.ts", "browser-info.ts"]) assert.doesNotMatch(readFileSync(path.join(scripts, f), "utf8"), /mongo/i, f);
	});
	it("the measurement build typechecks (tsc --noEmit -p tsconfig.s3-measure.json)", { timeout: 240_000 }, () => {
		const r = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "--noEmit", "-p", "tsconfig.s3-measure.json"], { cwd: apiRoot, encoding: "utf8" });
		assert.equal(r.status, 0, r.stdout + r.stderr);
	});
});

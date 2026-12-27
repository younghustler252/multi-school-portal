/* Issue #177 hardening: kill cleanup, run isolation, and honest metadata. Real processes; a real Chromium in the preflight case. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { WorkerChild } from "../../scripts/s3-measure/child";
import { validateConfig } from "../../scripts/s3-measure/config";
import { operatorSupplied, readRedisMetadata } from "../../scripts/s3-measure/metadata";
import { preflight } from "../../scripts/s3-measure/preflight";
import { parseProcStat, reapOwned } from "../../scripts/s3-measure/process-tree";

const linux = process.platform === "linux";
const fixture = path.resolve(__dirname, "fixtures/s3-detached-worker.ts");
const running = (pid: number) => { try { return !/^\d+ \(.*\) [ZX]/.test(require("node:fs").readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };

describe("worker kill cleanup", { skip: linux ? false : "needs Linux /proc" }, () => {
	for (const how of ["kill", "stop", "crash"] as const) {
		it(`leaves no detached descendant after ${how}, and the next worker is isolated`, async () => {
			const first = await WorkerChild.start([fixture]);
			const left = first.tree().map(p => p.pid);
			assert.ok(left.length >= 2, `expected a detached child and grandchild, saw ${left}`);
			const second = await WorkerChild.start([fixture]);
			const others = second.tree().map(p => p.pid);
			assert.ok(others.every(p => !left.includes(p)), "the two workers' trees overlap");
			try {
				let report;
				if (how === "crash") {
					const gone = new Promise(r => first.process.once("exit", r));
					first.process.kill("SIGKILL"); await gone;
					assert.ok(left.some(running), "precondition: the detached child outlives the worker");
					report = await first.reap();
				} else report = how === "kill" ? await first.kill() : await first.stop();
				assert.deepEqual(report.survivors, []);
				assert.ok(report.found >= 2);
				assert.deepEqual(left.filter(running), []);
				assert.ok(others.every(running), "cleanup of one worker must not touch another");
			} finally { await first.kill(); await second.kill(); }
		});
	}

	it("is bounded, and reports what it could not remove", async () => {
		const w = await WorkerChild.start([fixture]);
		const known = w.tree();
		try {
			const report = await reapOwned({ tag: "no-such-tag", known, timeoutMs: 300, kill: () => undefined });
			assert.equal(report.survivors.length, known.length);
			assert.ok(report.ms < 3000);
		} finally { await w.kill(); }
	});

	it("parses a process name containing spaces and parentheses", () => {
		assert.deepEqual(parseProcStat("7 (a) b) S 1 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999 0"), { pid: 7, state: "S", ppid: 1, pgrp: 7, start: "999" });
	});

	it("preflight: the app's real Chromium is identified and does not survive a killed worker", { timeout: 120_000 }, async () => {
		const r = await preflight({ exclusiveHost: false });
		assert.deepEqual(r.problems, []);
		assert.ok(r.killSelfTest.started >= 1);
		assert.match(r.browser.browserVersion, /\d+\.\d+/);
		assert.match(r.browser.puppeteerVersion, /^\d+\./);
		assert.match(String(r.browser.expectedChromeBuild), /^\d+\./);
	});
});

describe("metadata", () => {
	const info: Record<string, string> = { server: "redis_version:7.2.0\r\n", memory: "maxmemory:0\r\n", persistence: "aof_enabled:0\r\nrdb_last_bgsave_status:ok\r\n", replication: "role:master\r\nconnected_slaves:0\r\n" };

	it("keeps a real zero apart from refused and unavailable values", async () => {
		const open = await readRedisMetadata({ config: async (_g, k) => [k, k === "maxmemory" ? "0" : "noeviction"], info: async s => info[s!] });
		assert.deepEqual(open.maxmemoryBytes, { status: "ok", value: 0, source: "CONFIG GET maxmemory" });

		const noConfig = await readRedisMetadata({ config: async () => { throw new Error("ERR unknown command 'CONFIG'"); }, info: async s => info[s!] });
		assert.equal(noConfig.maxmemoryPolicy.status, "permission-denied");
		assert.equal(noConfig.maxmemoryPolicy.value, null);
		assert.equal(noConfig.maxmemoryBytes.source, "INFO memory (CONFIG was not readable)");

		const nothing = await readRedisMetadata({ config: async () => { throw new Error("NOPERM no permissions"); }, info: async () => { throw new Error("Connection is closed."); } });
		for (const [k, v] of Object.entries(nothing)) { assert.notEqual(v.status, "ok", k); assert.equal(v.value, null, k); }
		assert.equal(nothing.version.status, "unavailable");
		assert.equal(nothing.maxmemoryBytes.status, "permission-denied");
	});

	it("operator evidence is optional, strictly checked, and shown as not supplied when absent", () => {
		assert.deepEqual(operatorSupplied({ redisPersistence: "AOF everysec" }), { redisPersistence: "AOF everysec", redisHighAvailability: "not supplied", instanceCapacity: "not supplied" });
		assert.throws(() => validateConfig({ operatorEvidence: { extra: "x" } }), /operatorEvidence\.extra is not a known field/);
	});
});

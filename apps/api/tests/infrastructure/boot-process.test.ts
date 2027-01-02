/* The CI boot check must not mistake a killed process for a graceful one (PR #198 review). Real child processes. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const load = () => import(pathToFileURL(path.resolve(__dirname, "../../scripts/boot-process.mjs")).href);
const idle = 'setInterval(() => {}, 1000); console.log("ready");';
const run = async (script: string, limits: { upLimitMs?: number; stopLimitMs?: number } = {}) =>
    (await load()).bootAndStop({ args: ["-e", script], env: { PATH: process.env.PATH }, isUp: (out: string) => out.includes("ready"), upLimitMs: 10_000, stopLimitMs: 10_000, ...limits }) as Promise<string | null>;

describe("boot check start and stop", { skip: process.platform === "win32" ? "needs POSIX signals" : false }, () => {
    it("accepts a process that handles SIGTERM and exits 0", async () => {
        assert.equal(await run(`process.on("SIGTERM", () => process.exit(0)); ${idle}`), null);
    });
    it("REJECTS a process with no handler, which SIGTERM simply kills", async () => {
        assert.match((await run(idle))!, /did not stop gracefully: exit code null, signal SIGTERM/);
    });
    it("rejects a non-zero exit after SIGTERM", async () => {
        assert.match((await run(`process.on("SIGTERM", () => process.exit(1)); ${idle}`))!, /exit code 1, signal null/);
    });
    it("rejects a process that ignores SIGTERM, within the time limit", async () => {
        assert.match((await run(`process.on("SIGTERM", () => {}); ${idle}`, { stopLimitMs: 500 }))!, /did not stop within/);
    });
    it("rejects a process that never comes up or exits early", async () => {
        assert.match((await run("process.exit(0)"))!, /exited/);
        assert.match((await run("setInterval(() => {}, 1000)", { upLimitMs: 500 }))!, /not up after/);
    });
});

// Starts one process, waits until it is up, asks it to stop with SIGTERM, and reports whether it stopped GRACEFULLY.
import { spawn } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Graceful means the process handled the signal and exited by itself with code 0. Being killed by SIGTERM is not that. */
export const stoppedCleanly = ({ code, signal }) => code === 0 && signal === null;

/** Resolves to null on success, otherwise to the reason (with the end of the process output). Never leaves the child running. */
export async function bootAndStop({ args, env, isUp, upLimitMs = 60_000, stopLimitMs = 30_000 }) {
    let out = "";
    let result = null;
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const exited = new Promise((r) => child.on("exit", (code, signal) => { result = { code, signal }; r(result); }));
    const failed = (why) => `${why}\n--- last output ---\n${out.slice(-4000)}`;
    try {
        const deadline = Date.now() + upLimitMs;
        while (!(await isUp(out))) {
            if (result) return failed("exited during start-up");
            if (Date.now() > deadline) return failed(`not up after ${upLimitMs / 1000} s`);
            await sleep(100);
        }
        if (result) return failed("exited by itself before it was asked to stop");
        child.kill("SIGTERM");
        if (!(await Promise.race([exited, sleep(stopLimitMs).then(() => null)]))) return failed(`did not stop within ${stopLimitMs / 1000} s of SIGTERM`);
        return stoppedCleanly(result) ? null : failed(`did not stop gracefully: exit code ${result.code}, signal ${result.signal}`);
    } finally {
        if (!result) { child.kill("SIGKILL"); await exited; }
    }
}

/*
| Process hygiene for the measurement run. SIGKILL of the render worker cannot run its shutdown code, and Chromium is started by Puppeteer in its OWN
| process group, so it survives the worker (checked locally: after the kill, Chromium was re-parented to PID 1 and kept running; the crashpad handlers were
| never children of the worker at all). Tracking descendants therefore cannot find them. Instead the controller exports S3H_HARNESS_RUN=<runId> to the
| worker; every process the worker starts, Chromium and crashpad included, inherits it, and /proc/<pid>/environ reveals it whatever the parent is.
| Linux only: the run is refused elsewhere because it could not verify cleanup.
*/
import { readFileSync, readdirSync } from "node:fs";

export const RUN_ENV = "S3H_HARNESS_RUN";

export interface HarnessProcess { pid: number; ppid: number; startTicks: string; runId: string; cmd: string }

/** ppid (field 4) and starttime (field 22) of /proc/<pid>/stat; the command name may contain spaces or ")" so parse after the LAST ")". */
export function parseStat(stat: string): { ppid: number; startTicks: string } | null {
	const close = stat.lastIndexOf(")");
	if (close < 0) return null;
	const f = stat.slice(close + 2).split(" ");
	const ppid = Number(f[1]);
	return Number.isInteger(ppid) && f[19] ? { ppid, startTicks: f[19] } : null;
}

/** The run id carried in a NUL-separated environment block, or null. */
export function runIdOf(environ: string): string | null {
	for (const entry of environ.split("\0")) if (entry.startsWith(`${RUN_ENV}=`)) return entry.slice(RUN_ENV.length + 1) || null;
	return null;
}

const read = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

export function listHarnessProcesses(o: { procRoot?: string; runId?: string; excludePids?: number[] } = {}): HarnessProcess[] {
	const root = o.procRoot ?? "/proc";
	const skip = new Set([process.pid, ...(o.excludePids ?? [])]);
	let names: string[];
	try { names = readdirSync(root).filter(n => /^\d+$/.test(n)); } catch { return []; }
	const out: HarnessProcess[] = [];
	for (const n of names) {
		const pid = Number(n);
		if (skip.has(pid)) continue;
		const environ = read(`${root}/${n}/environ`);
		const runId = environ ? runIdOf(environ) : null;
		if (!runId || (o.runId !== undefined && runId !== o.runId)) continue;
		const st = parseStat(read(`${root}/${n}/stat`) ?? "");
		if (!st) continue;
		out.push({ pid, ppid: st.ppid, startTicks: st.startTicks, runId, cmd: (read(`${root}/${n}/cmdline`) ?? "").split("\0")[0].slice(-80) });
	}
	return out;
}

export interface ReapResult { found: number[]; remaining: HarnessProcess[] }

/*
| Kills every process of this run (SIGKILL) and verifies, within a bounded time, that none is left. A pid is only signalled while its start time still
| equals the one first seen, so a recycled pid is never killed. `remaining` is empty only if the scan after the last kill found nothing.
*/
export async function reapProcesses(o: { runId: string; procRoot?: string; excludePids?: number[]; deadlineMs?: number; intervalMs?: number; kill?: (pid: number) => void; sleep?: (ms: number) => Promise<void> }): Promise<ReapResult> {
	const kill = o.kill ?? ((pid: number) => { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
	const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
	const seen = new Map<number, string>();
	const stop = Date.now() + (o.deadlineMs ?? 5000);
	let current = listHarnessProcesses({ ...o });
	while (current.length && Date.now() < stop) {
		for (const p of current) { if (!seen.has(p.pid)) seen.set(p.pid, p.startTicks); if (seen.get(p.pid) === p.startTicks) kill(p.pid); }
		await sleep(o.intervalMs ?? 50);
		current = listHarnessProcesses({ ...o });
	}
	return { found: [...seen.keys()], remaining: current.filter(p => seen.get(p.pid) === p.startTicks || !seen.has(p.pid)) };
}

/** Any process carrying a harness run id that this run did not start: left over from an earlier run, so measurements would not be isolated. */
export const staleHarnessProcesses = (procRoot?: string): HarnessProcess[] => listHarnessProcesses({ procRoot });

/*
| Process hygiene for the measurement run. SIGKILL of the render worker cannot run its shutdown code, and Chromium is started by Puppeteer in its OWN
| process group, so it survives the worker (checked locally: after the kill, Chromium was re-parented to PID 1 and kept running; the crashpad handlers were
| never children of the worker at all). Tracking descendants therefore cannot find them. Instead the controller exports S3H_HARNESS_RUN=<runId> to the
| worker; every process the worker starts, Chromium and crashpad included, inherits it, and /proc/<pid>/environ reveals it whatever the parent is.
| Linux only: the run is refused elsewhere because it could not verify cleanup. A scan reports its COVERAGE: if /proc, or the environment or start time of a
| process that could be ours, cannot be read for any reason other than the process having just exited, the scan is incomplete and every caller treats that
| as "unknown", never as "nothing there".
*/
import { readFileSync, readdirSync, statSync } from "node:fs";

export const RUN_ENV = "S3H_HARNESS_RUN";

export interface HarnessProcess { pid: number; ppid: number; startTicks: string | null; runId: string; cmd: string }

export interface ScanGap { pid: number | null; reason: string }
export interface ScanCoverage {
	complete: boolean;
	/** Processes whose environment or start time could not be read (permission or other error), or the whole /proc if it could not be listed. */
	gaps: ScanGap[];
	/** Processes owned by another user: a process the harness started has the harness's uid, so these cannot carry the run marker and do not make the scan incomplete. */
	skippedForeignUid: number;
	/** Processes that exited while being scanned (ENOENT/ESRCH): an ordinary race, not a gap. */
	vanished: number;
}
export interface ScanResult { processes: HarnessProcess[]; coverage: ScanCoverage }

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

type ReadResult = { ok: true; text: string } | { ok: false; vanished: boolean; reason: string };
const read = (p: string): ReadResult => {
	try { return { ok: true, text: readFileSync(p, "utf8") }; } catch (e) {
		const code = (e as NodeJS.ErrnoException).code ?? "unknown";
		return { ok: false, vanished: code === "ENOENT" || code === "ESRCH", reason: `${code}: ${(e as Error).message}`.slice(0, 160) };
	}
};

export interface ScanOptions { procRoot?: string; runId?: string; excludePids?: number[]; ownUid?: number }

export function scanHarnessProcesses(o: ScanOptions = {}): ScanResult {
	const root = o.procRoot ?? "/proc";
	const ownUid = o.ownUid ?? (typeof process.getuid === "function" ? process.getuid() : -1);
	const skip = new Set([process.pid, ...(o.excludePids ?? [])]);
	const coverage: ScanCoverage = { complete: true, gaps: [], skippedForeignUid: 0, vanished: 0 };
	let names: string[];
	try { names = readdirSync(root).filter(n => /^\d+$/.test(n)); } catch (e) {
		coverage.complete = false; coverage.gaps.push({ pid: null, reason: `cannot list ${root}: ${(e as Error).message}`.slice(0, 160) });
		return { processes: [], coverage };
	}
	const processes: HarnessProcess[] = [];
	for (const n of names) {
		const pid = Number(n);
		if (skip.has(pid)) continue;
		const environ = read(`${root}/${n}/environ`);
		if (!environ.ok) {
			if (environ.vanished) { coverage.vanished++; continue; }
			let foreign = false;
			try { foreign = ownUid !== 0 && statSync(`${root}/${n}`).uid !== ownUid; } catch { /* unreadable owner: counts as a gap */ }
			if (foreign) { coverage.skippedForeignUid++; continue; }
			coverage.complete = false; coverage.gaps.push({ pid, reason: `environ: ${environ.reason}` });
			continue;
		}
		const runId = runIdOf(environ.text);
		if (!runId || (o.runId !== undefined && runId !== o.runId)) continue;
		const stat = read(`${root}/${n}/stat`);
		if (!stat.ok && stat.vanished) { coverage.vanished++; continue; }
		const st = stat.ok ? parseStat(stat.text) : null;
		if (!st) coverage.gaps.push({ pid, reason: stat.ok ? "stat: unparseable" : `stat: ${stat.reason}` }), coverage.complete = false;
		const cmd = read(`${root}/${n}/cmdline`);
		processes.push({ pid, ppid: st?.ppid ?? -1, startTicks: st?.startTicks ?? null, runId, cmd: (cmd.ok ? cmd.text : "").split("\0")[0].slice(-80) });
	}
	return { processes, coverage };
}

/** Processes only; use scanHarnessProcesses when "nothing found" must be told apart from "could not look". */
export const listHarnessProcesses = (o: ScanOptions = {}): HarnessProcess[] => scanHarnessProcesses(o).processes;

export type RemainingStatus = "alive" | "pid-reused" | "identity-unverified";
export interface RemainingProcess extends HarnessProcess { status: RemainingStatus; firstSeenStartTicks: string | null }
export interface ReapResult { found: number[]; remaining: RemainingProcess[]; coverage: ScanCoverage; /** true only when nothing remains AND the final scan saw everything it needed to. */ clean: boolean }

/*
| Kills every process of this run (SIGKILL) and verifies, within a bounded time, that none is left. A pid is only signalled while its start time is KNOWN and
| still equals the one first seen, so a recycled pid is never killed. Anything that cannot be resolved stays in `remaining` with its status (still alive, pid
| reused, identity unverifiable) and is never signalled: `clean` is true only when the final scan is complete and `remaining` is empty.
*/
export async function reapProcesses(o: { runId: string; procRoot?: string; excludePids?: number[]; ownUid?: number; deadlineMs?: number; intervalMs?: number; kill?: (pid: number) => void; sleep?: (ms: number) => Promise<void> }): Promise<ReapResult> {
	const kill = o.kill ?? ((pid: number) => { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
	const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
	const seen = new Map<number, string | null>();
	const stop = Date.now() + (o.deadlineMs ?? 5000);
	const scan = () => scanHarnessProcesses({ procRoot: o.procRoot, runId: o.runId, excludePids: o.excludePids, ownUid: o.ownUid });
	const killable = (p: HarnessProcess) => p.startTicks !== null && (!seen.has(p.pid) || seen.get(p.pid) === p.startTicks);
	let current = scan();
	while (current.processes.length && Date.now() < stop) {
		let signalled = 0;
		for (const p of current.processes) {
			if (!seen.has(p.pid)) seen.set(p.pid, p.startTicks);
			if (killable(p) && seen.get(p.pid) === p.startTicks) { kill(p.pid); signalled++; }
		}
		if (!signalled) break;
		await sleep(o.intervalMs ?? 50);
		current = scan();
	}
	const remaining: RemainingProcess[] = current.processes.map(p => {
		const first = seen.get(p.pid) ?? null;
		const status: RemainingStatus = p.startTicks === null ? "identity-unverified" : seen.has(p.pid) && first !== p.startTicks ? "pid-reused" : "alive";
		return { ...p, status, firstSeenStartTicks: first };
	});
	return { found: [...seen.keys()], remaining, coverage: current.coverage, clean: remaining.length === 0 && current.coverage.complete };
}

/** Everything carrying a harness run id that this run did not start, with the scan coverage: leftovers of an earlier run would break isolation, and an incomplete scan cannot show there are none. */
export const staleHarnessScan = (procRoot?: string, ownUid?: number): ScanResult => scanHarnessProcesses({ procRoot, ownUid });
export const staleHarnessProcesses = (procRoot?: string): HarnessProcess[] => staleHarnessScan(procRoot).processes;

/*
| Finding and removing everything a harness worker leaves behind. Puppeteer starts Chromium in its OWN process group, so killing the
| worker leaves Chromium alive, re-parented to pid 1. Three independent links are followed: the parent chain (only visible while the
| worker lives), an environment tag every descendant inherits, and the process groups those processes lead. Linux /proc only.
*/
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const PROC_TAG_VAR = "S3H_PROC_TAG";
export interface Proc { pid: number; ppid: number; pgrp: number; start: string; state: string }
export interface CleanupReport { supported: boolean; found: number; survivors: number[]; ms: number }

const read = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

export function parseProcStat(stat: string): Proc | null {
	const close = stat.lastIndexOf(")");
	const pid = Number(stat.slice(0, stat.indexOf(" ")));
	const f = stat.slice(close + 2).split(" ");
	if (close < 0 || !Number.isInteger(pid) || f.length < 20) return null;
	return { pid, state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), start: f[19] };
}

export function listProcesses(procRoot = "/proc"): Proc[] | null {
	let names: string[];
	try { names = readdirSync(procRoot).filter(n => /^\d+$/.test(n)); } catch { return null; }
	return names.map(n => parseProcStat(read(`${procRoot}/${n}/stat`) ?? "")).filter((p): p is Proc => p !== null);
}

/** Zombies hold no memory and cannot be killed again, so they do not count as alive. */
const alive = (p: Proc) => p.state !== "Z" && p.state !== "X";
const tagged = (pid: number, tag: string, procRoot: string) => (read(`${procRoot}/${pid}/environ`) ?? "").split("\0").includes(`${PROC_TAG_VAR}=${tag}`);

/** Live processes belonging to the worker `rootPid` (never the worker itself, never this process). */
export function ownedProcesses(o: { tag: string; rootPid?: number; known?: Proc[]; procRoot?: string }): Proc[] {
	const procRoot = o.procRoot ?? "/proc";
	const all = (listProcesses(procRoot) ?? []).filter(alive);
	const known = new Set((o.known ?? []).map(p => `${p.pid}:${p.start}`)); // start time guards against pid reuse
	const owned = new Set<number>(all.filter(p => known.has(`${p.pid}:${p.start}`) || tagged(p.pid, o.tag, procRoot)).map(p => p.pid));
	for (let grew = true; grew;) {
		grew = false;
		for (const p of all) {
			if (!owned.has(p.pid) && (p.ppid === o.rootPid || owned.has(p.ppid) || owned.has(p.pgrp))) { owned.add(p.pid); grew = true; }
		}
	}
	return all.filter(p => owned.has(p.pid) && p.pid !== o.rootPid && p.pid !== process.pid);
}

/** SIGKILLs everything owned, and checks until nothing is left or the time limit passes. */
export async function reapOwned(o: { tag: string; known?: Proc[]; timeoutMs?: number; procRoot?: string; kill?: (pid: number) => void }): Promise<CleanupReport> {
	const started = Date.now();
	if (listProcesses(o.procRoot) === null) return { supported: false, found: 0, survivors: [], ms: 0 };
	const kill = o.kill ?? ((pid: number) => { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } });
	const seen = new Map<string, Proc>((o.known ?? []).map(p => [`${p.pid}:${p.start}`, p]));
	const found = new Set<number>();
	for (;;) {
		const now = ownedProcesses({ tag: o.tag, known: [...seen.values()], procRoot: o.procRoot });
		if (!now.length || Date.now() - started > (o.timeoutMs ?? 5000)) return { supported: true, found: found.size, survivors: now.map(p => p.pid), ms: Date.now() - started };
		for (const p of now) { found.add(p.pid); seen.set(`${p.pid}:${p.start}`, p); kill(p.pid); }
		await new Promise(r => setTimeout(r, 50));
	}
}

const BROWSER = /chrom|headless[_-]shell/i;

/** Any browser process visible here, whoever started it. The measurement container must have none between workers. */
export function browserProcesses(procRoot = "/proc"): number[] {
	return (listProcesses(procRoot) ?? []).filter(alive).filter(p => {
		const exe = path.basename((read(`${procRoot}/${p.pid}/cmdline`) ?? "").split("\0")[0].split(" ")[0]);
		return p.pid !== process.pid && (BROWSER.test(exe) || BROWSER.test((read(`${procRoot}/${p.pid}/comm`) ?? "").trim()));
	}).map(p => p.pid);
}

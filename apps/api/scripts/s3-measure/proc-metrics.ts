import { readFileSync, readdirSync } from "node:fs";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import type { RunMetrics } from "./types";

/** ppid from /proc/<pid>/stat. The command name is in parentheses and may itself contain spaces or parentheses, so parse from the LAST ")". */
export function parseStatPpid(stat: string): number | null {
	const close = stat.lastIndexOf(")");
	if (close < 0) return null;
	const f = stat.slice(close + 2).split(" ");
	const ppid = Number(f[1]);
	return Number.isInteger(ppid) ? ppid : null;
}

export function parseVmRssKb(status: string): number | null {
	const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
	return m ? Number(m[1]) : null;
}

export interface CgroupCpu { usageUsec: number; nrThrottled: number; throttledUsec: number }
export function parseCgroupCpuStat(text: string): CgroupCpu | null {
	const get = (k: string) => { const m = new RegExp(`^${k} (\\d+)$`, "m").exec(text); return m ? Number(m[1]) : null; };
	const usage = get("usage_usec"), nr = get("nr_throttled"), thr = get("throttled_usec");
	return usage === null || nr === null || thr === null ? null : { usageUsec: usage, nrThrottled: nr, throttledUsec: thr };
}

const readText = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

/** Sum of VmRSS (kB) of every descendant of `rootPid` (Chromium runs as a child of the worker). */
export function descendantsRssKb(rootPid: number, procRoot = "/proc"): number {
	let pids: string[];
	try { pids = readdirSync(procRoot).filter(n => /^\d+$/.test(n)); } catch { return 0; }
	const parent = new Map<number, number>();
	for (const p of pids) { const stat = readText(`${procRoot}/${p}/stat`); const pp = stat ? parseStatPpid(stat) : null; if (pp !== null) parent.set(Number(p), pp); }
	const inTree = new Set<number>([rootPid]);
	let grew = true;
	while (grew) { grew = false; for (const [pid, pp] of parent) if (!inTree.has(pid) && inTree.has(pp)) { inTree.add(pid); grew = true; } }
	inTree.delete(rootPid);
	let total = 0;
	for (const pid of inTree) { const kb = parseVmRssKb(readText(`${procRoot}/${pid}/status`) ?? ""); if (kb) total += kb; }
	return total;
}

export interface Probes { redisUsedMb: () => number | null; redisPingMs: () => number | null; dbConnections: () => number | null; dbActive: () => number | null }

/** Samples this process and its children every `everyMs`, and the event loop continuously, between begin() and end(). */
export class ProcessSampler {
	private timer: NodeJS.Timeout | null = null;
	private histogram: IntervalHistogram | null = null;
	private peakWorker = 0; private peakChromium = 0; private peakTotal = 0; private peakRedis: number | null = null; private peakDb: number | null = null; private peakDbActive: number | null = null;
	private pings: number[] = [];
	private cpu0 = process.cpuUsage(); private cg0: CgroupCpu | null = null;
	constructor(private readonly probes: Probes, private readonly onSample: (rssMb: number, eventLoopP99Ms: number) => void, private readonly everyMs = 250, private readonly cgroupPath = "/sys/fs/cgroup/cpu.stat") {}

	private tick = () => {
		const worker = process.memoryUsage().rss / 1048576;
		const chromium = descendantsRssKb(process.pid) / 1024;
		this.peakWorker = Math.max(this.peakWorker, worker); this.peakChromium = Math.max(this.peakChromium, chromium); this.peakTotal = Math.max(this.peakTotal, worker + chromium);
		const r = this.probes.redisUsedMb(); if (r !== null) this.peakRedis = Math.max(this.peakRedis ?? 0, r);
		const d = this.probes.dbConnections(); if (d !== null) this.peakDb = Math.max(this.peakDb ?? 0, d);
		const a = this.probes.dbActive(); if (a !== null) this.peakDbActive = Math.max(this.peakDbActive ?? 0, a);
		const p = this.probes.redisPingMs(); if (p !== null) this.pings.push(p);
		this.onSample(worker + chromium, (this.histogram?.percentile(99) ?? 0) / 1e6);
	};

	begin(): void {
		this.peakWorker = 0; this.peakChromium = 0; this.peakTotal = 0; this.peakRedis = null; this.peakDb = null; this.peakDbActive = null; this.pings = [];
		this.cpu0 = process.cpuUsage(); this.cg0 = parseCgroupCpuStat(readText(this.cgroupPath) ?? "");
		this.histogram = monitorEventLoopDelay({ resolution: 10 }); this.histogram.enable();
		this.tick(); this.timer = setInterval(this.tick, this.everyMs); this.timer.unref();
	}

	end(): RunMetrics {
		if (this.timer) clearInterval(this.timer);
		this.timer = null; this.tick();
		const h = this.histogram!; h.disable();
		const cpu = process.cpuUsage(this.cpu0);
		const cg1 = parseCgroupCpuStat(readText(this.cgroupPath) ?? "");
		const pingSorted = [...this.pings].sort((a, b) => a - b);
		return {
			workerRssPeakMb: this.peakWorker, chromiumRssPeakMb: this.peakChromium, rssPeakMb: this.peakTotal,
			cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
			cgroupThrottledMs: this.cg0 && cg1 ? (cg1.throttledUsec - this.cg0.throttledUsec) / 1000 : null,
			cgroupThrottledPeriods: this.cg0 && cg1 ? cg1.nrThrottled - this.cg0.nrThrottled : null,
			eventLoopP50Ms: h.percentile(50) / 1e6, eventLoopP99Ms: h.percentile(99) / 1e6, eventLoopMaxMs: h.max / 1e6,
			redisUsedPeakMb: this.peakRedis, redisPingP99Ms: pingSorted.length ? pingSorted[Math.max(0, Math.ceil(0.99 * pingSorted.length) - 1)] : null,
			dbConnectionsPeak: this.peakDb, dbActivePeak: this.peakDbActive,
		};
	}
}

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import type { ProcessMetrics } from "./types";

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

const CHROMIUM = /chrom|headless[_-]shell/i;

/**
 * VmRSS (kB) of every descendant of `rootPid`, split into Chromium (a Chromium process and everything under it) and other helpers.
 * Shared pages are counted once per process, so these sums overstate real memory use.
 */
export function descendantsRssKb(rootPid: number, procRoot = "/proc"): { chromiumKb: number; otherKb: number } {
	const out = { chromiumKb: 0, otherKb: 0 };
	let pids: string[];
	try { pids = readdirSync(procRoot).filter(n => /^\d+$/.test(n)); } catch { return out; }
	const children = new Map<number, number[]>();
	for (const p of pids) { const stat = readText(`${procRoot}/${p}/stat`); const pp = stat ? parseStatPpid(stat) : null; if (pp !== null) children.set(pp, [...(children.get(pp) ?? []), Number(p)]); }
	const isChromium = (pid: number) => {
		const exe = path.basename((readText(`${procRoot}/${pid}/cmdline`) ?? "").split("\0")[0].split(" ")[0]);
		return CHROMIUM.test(exe) || CHROMIUM.test((readText(`${procRoot}/${pid}/comm`) ?? "").trim());
	};
	const stack: Array<[number, boolean]> = (children.get(rootPid) ?? []).map(pid => [pid, false]);
	while (stack.length) {
		const [pid, inside] = stack.pop()!;
		const chromium = inside || isChromium(pid);
		const kb = parseVmRssKb(readText(`${procRoot}/${pid}/status`) ?? "") ?? 0;
		if (chromium) out.chromiumKb += kb; else out.otherKb += kb;
		for (const child of children.get(pid) ?? []) stack.push([child, chromium]);
	}
	return out;
}

/** Measures THIS process (run it inside the render worker) and its descendants, between begin() and end(). */
export class ProcessSampler {
	private timer: NodeJS.Timeout | null = null;
	private histogram: IntervalHistogram | null = null;
	private peak = { worker: 0, chromium: 0, other: 0, total: 0 };
	private cpu0 = process.cpuUsage(); private cg0: CgroupCpu | null = null;
	constructor(private readonly onSample: (rssMb: number, eventLoopP99Ms: number) => void = () => undefined, private readonly everyMs = 250, private readonly cgroupPath = "/sys/fs/cgroup/cpu.stat") {}

	private tick = () => {
		const worker = process.memoryUsage().rss / 1048576;
		const { chromiumKb, otherKb } = descendantsRssKb(process.pid);
		const chromium = chromiumKb / 1024, other = otherKb / 1024;
		const p = this.peak;
		p.worker = Math.max(p.worker, worker); p.chromium = Math.max(p.chromium, chromium); p.other = Math.max(p.other, other); p.total = Math.max(p.total, worker + chromium + other);
		this.onSample(worker + chromium + other, (this.histogram?.percentile(99) ?? 0) / 1e6);
	};

	begin(): void {
		if (this.timer) clearInterval(this.timer);
		this.peak = { worker: 0, chromium: 0, other: 0, total: 0 };
		this.cpu0 = process.cpuUsage(); this.cg0 = parseCgroupCpuStat(readText(this.cgroupPath) ?? "");
		this.histogram?.disable();
		this.histogram = monitorEventLoopDelay({ resolution: 10 }); this.histogram.enable();
		this.tick(); this.timer = setInterval(this.tick, this.everyMs); this.timer.unref();
	}

	end(): ProcessMetrics {
		if (this.timer) clearInterval(this.timer);
		this.timer = null; this.tick();
		const h = this.histogram!; h.disable();
		const cpu = process.cpuUsage(this.cpu0);
		const cg1 = parseCgroupCpuStat(readText(this.cgroupPath) ?? "");
		return {
			workerPid: process.pid,
			workerRssPeakMb: this.peak.worker, chromiumRssPeakMb: this.peak.chromium, otherChildRssPeakMb: this.peak.other, rssPeakMb: this.peak.total,
			workerCpuUserMs: cpu.user / 1000, workerCpuSystemMs: cpu.system / 1000,
			cgroupThrottledMs: this.cg0 && cg1 ? (cg1.throttledUsec - this.cg0.throttledUsec) / 1000 : null,
			cgroupThrottledPeriods: this.cg0 && cg1 ? cg1.nrThrottled - this.cg0.nrThrottled : null,
			workerEventLoopP50Ms: h.percentile(50) / 1e6, workerEventLoopP99Ms: h.percentile(99) / 1e6, workerEventLoopMaxMs: h.max / 1e6,
		};
	}
}

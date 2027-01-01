import { summarize, type Summary } from "./stats";
import type { RunRecord } from "./types";

export type CellSummary = Record<string, Summary | null>;

export const cellKey = (r: Pick<RunRecord, "cards" | "imageMode" | "browser" | "kind">): string => r.kind === "soak" ? `${r.cards}c-${r.imageMode}|soak` : `${r.cards}c-${r.imageMode}|${r.browser}`;

/** Per-cell statistics. Warm-up runs are discarded; failed runs are counted separately and never contribute to timings. */
export function summarizeRuns(records: RunRecord[]): { cells: Record<string, CellSummary>; failures: Record<string, number> } {
	const groups = new Map<string, RunRecord[]>();
	const failures: Record<string, number> = {};
	for (const r of records) {
		if (r.kind === "warmup") continue;
		const key = cellKey(r);
		if (!r.ok) { failures[key] = (failures[key] ?? 0) + 1; continue; }
		groups.set(key, [...(groups.get(key) ?? []), r]);
	}
	const cells: Record<string, CellSummary> = {};
	for (const [key, rs] of groups) {
		cells[key] = {
			e2eMs: summarize(rs.map(r => r.e2eMs)), queueWaitMs: summarize(rs.map(r => r.queueWaitMs)), jobMs: summarize(rs.map(r => r.jobMs)),
			gatherPlanMs: summarize(rs.map(r => r.phases?.gatherPlanMs)), cacheReadMs: summarize(rs.map(r => r.phases?.cacheReadMs)),
			renderMs: summarize(rs.map(r => r.phases?.renderMs)), cacheWriteMs: summarize(rs.map(r => r.phases?.cacheWriteMs)), cacheEvictMs: summarize(rs.map(r => r.phases?.cacheEvictMs)),
			pdfBytes: summarize(rs.map(r => r.phases?.pdfBytes)),
			workerRssPeakMb: summarize(rs.map(r => r.metrics?.workerRssPeakMb)), chromiumRssPeakMb: summarize(rs.map(r => r.metrics?.chromiumRssPeakMb)), rssPeakMb: summarize(rs.map(r => r.metrics?.rssPeakMb)),
			otherChildRssPeakMb: summarize(rs.map(r => r.metrics?.otherChildRssPeakMb)),
			workerCpuUserMs: summarize(rs.map(r => r.metrics?.workerCpuUserMs)), workerCpuSystemMs: summarize(rs.map(r => r.metrics?.workerCpuSystemMs)),
			cgroupThrottledMs: summarize(rs.map(r => r.metrics?.cgroupThrottledMs)), workerEventLoopP99Ms: summarize(rs.map(r => r.metrics?.workerEventLoopP99Ms)),
			redisUsedPeakMb: summarize(rs.map(r => r.metrics?.redisUsedPeakMb)), redisPingP99Ms: summarize(rs.map(r => r.metrics?.redisPingP99Ms)),
			dbConnectionsPeak: summarize(rs.map(r => r.metrics?.dbConnectionsPeak)),
		};
	}
	return { cells, failures };
}

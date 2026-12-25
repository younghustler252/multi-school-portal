export interface Summary { n: number; min: number; p50: number; p95: number; p99: number; max: number }

/** Nearest-rank percentile over a copy of the values; p in (0, 100]. */
export function percentile(values: number[], p: number): number {
	if (!values.length) throw new Error("percentile of no values");
	if (!(p > 0 && p <= 100)) throw new Error(`percentile must be in (0, 100], got ${p}`);
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function summarize(values: Array<number | null | undefined>): Summary | null {
	const v = values.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
	if (!v.length) return null;
	return { n: v.length, min: Math.min(...v), p50: percentile(v, 50), p95: percentile(v, 95), p99: percentile(v, 99), max: Math.max(...v) };
}

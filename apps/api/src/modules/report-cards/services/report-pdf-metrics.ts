/*
| PRIVACY-SAFE TELEMETRY (W4). Counters and gauges carry only a metric name and a few fixed labels (kind, outcome, reason). Never a school, user, student, class,
| card, file name or report content. A label value outside the allowed set is replaced by "other", so a code path cannot leak an identifier by accident.
*/
const ALLOWED: Record<string, ReadonlySet<string>> = {
	kind: new Set(["document", "class", "export", "export_item"]),
	outcome: new Set(["requested", "created", "existing", "ready", "failed", "retried", "rejected", "deferred", "dispatched", "expired", "partial", "served"]),
	reason: new Set(["queued_cap", "rate", "class_size", "export_size", "active_cap", "not_allowed", "plan", "render_error", "storage_error", "disabled", "none"]),
};
type Labels = Partial<Record<keyof typeof ALLOWED, string>>;

const counters = new Map<string, number>();
const sanitize = (labels: Labels): string => Object.entries(labels).sort(([a], [b]) => a.localeCompare(b))
	.map(([k, v]) => `${k}=${ALLOWED[k]?.has(String(v)) ? v : "other"}`).filter(x => x.split("=")[0] in ALLOWED).join(",");

export const reportPdfMetrics = {
	inc(name: string, labels: Labels = {}, by = 1): void {
		const key = `${name}{${sanitize(labels)}}`;
		counters.set(key, (counters.get(key) ?? 0) + by);
	},
	snapshot(): Record<string, number> { return Object.fromEntries([...counters.entries()].sort()); },
	reset(): void { counters.clear(); },
};

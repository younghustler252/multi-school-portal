/*
|--------------------------------------------------------------------------
| PURE MEASUREMENT HELPERS for the S2 tenant-aggregation harness (extended for R5.2 / D15, Issue #178).
|
| Not a second harness: no database, no pool, no I/O. Everything here is arithmetic over numbers the harness measured, so it is
| unit-tested without a database (tests/analytics/tenant-aggregation.harness.stats.unit.test.ts) and cannot touch any data.
|
| The D15 evaluation never invents a number: a threshold with no measurement is `not_evaluated`, a measurement too small to
| support the claim is `inconclusive`, and the overall verdict is `all_thresholds_met` ONLY when every threshold is `met`.
|--------------------------------------------------------------------------
*/

/** The owner-approved D15 thresholds (Issue #178). Do not relax. */
export const D15_THRESHOLDS = Object.freeze({
    targetSchools: 120,
    aggregationP95Ms: 3_000,
    aggregationP99Ms: 5_000,
    errorRateIncreasePp: 0.1,
});

/** Below these sample counts a percentile says nothing about the tail, so the check is `inconclusive` rather than `met`. */
export const MIN_SAMPLES = Object.freeze({ p95: 20, p99: 100, poolSamples: 20 });

export const percentile = (sorted: readonly number[], p: number): number | null =>
    sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : null;

export interface LatencyStats { n: number; min: number | null; p50: number | null; p95: number | null; p99: number | null; max: number | null }

export function latencyStats(values: readonly number[]): LatencyStats {
    const s = [...values].sort((a, b) => a - b);
    return { n: s.length, min: s[0] ?? null, p50: percentile(s, 0.5), p95: percentile(s, 0.95), p99: percentile(s, 0.99), max: s[s.length - 1] ?? null };
}

/** Deterministic PRNG (mulberry32) so a run id reproduces the same school sequence. Not for anything security related. */
export function seededRandom(seedHex: string, salt = 0): () => number {
    let a = (parseInt(seedHex, 16) ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ── Error-rate difference (control vs treatment) ─────────────────────────────────────────────────────────────────────

export interface ErrorTally { requests: number; errors: number }
export interface ErrorRateDelta {
    controlRequests: number; controlErrors: number; treatmentRequests: number; treatmentErrors: number;
    controlRatePct: number | null; treatmentRatePct: number | null;
    /** treatment minus control, in percentage points. Null when either arm has no requests. */
    deltaPp: number | null;
    /** One-sided upper 95% bound of the difference (normal approximation), in percentage points. */
    upperBound95Pp: number | null;
}

export function errorRateDelta(control: ErrorTally, treatment: ErrorTally): ErrorRateDelta {
    const out: ErrorRateDelta = { controlRequests: control.requests, controlErrors: control.errors, treatmentRequests: treatment.requests, treatmentErrors: treatment.errors,
                                  controlRatePct: null, treatmentRatePct: null, deltaPp: null, upperBound95Pp: null };
    if (control.requests < 1 || treatment.requests < 1) return out;
    const pc = control.errors / control.requests, pt = treatment.errors / treatment.requests;
    // The variance uses add-half pseudo-counts so that zero observed errors still carries uncertainty (plain normal theory would give 0).
    const qc = (control.errors + 0.5) / (control.requests + 1), qt = (treatment.errors + 0.5) / (treatment.requests + 1);
    const se = Math.sqrt((qc * (1 - qc)) / control.requests + (qt * (1 - qt)) / treatment.requests);
    out.controlRatePct = round(pc * 100, 4); out.treatmentRatePct = round(pt * 100, 4);
    out.deltaPp = round((pt - pc) * 100, 4);
    out.upperBound95Pp = round(((pt - pc) + 1.645 * se) * 100, 4);
    return out;
}

// ── Pool pressure over time ─────────────────────────────────────────────────────────────────────────────────────────

export interface PoolSample { tMs: number; capacityWaiters: number; connectionsWaiting: number; connectionsActive: number; pools: number }
export interface PoolPressureAnalysis {
    samples: number; peakCapacityWaiters: number; peakConnectionsWaiting: number; peakConnectionsActive: number; peakPools: number;
    /** Maximum over the second half of the window (the steady state). */
    steadyStateMaxCapacityWaiters: number | null; steadyStateMaxConnectionsWaiting: number | null; steadyStateMaxConnectionsActive: number | null;
    /** True when the last quarter of the window peaked higher than the first quarter, for capacityWaiters. */
    capacityWaitersGrows: boolean | null; connectionsWaitingGrows: boolean | null;
    /** Least-squares slope of capacityWaiters per minute (information only). */
    capacityWaitersSlopePerMin: number | null;
}

/** `windowMs` is the measured window (warm-up excluded); sample `tMs` is relative to the start of that window. */
export function analysePoolPressure(samples: readonly PoolSample[], windowMs: number): PoolPressureAnalysis {
    const max = (xs: readonly PoolSample[], f: (s: PoolSample) => number) => xs.reduce((m, s) => Math.max(m, f(s)), 0);
    const base: PoolPressureAnalysis = {
        samples: samples.length, peakCapacityWaiters: max(samples, s => s.capacityWaiters), peakConnectionsWaiting: max(samples, s => s.connectionsWaiting),
        peakConnectionsActive: max(samples, s => s.connectionsActive), peakPools: max(samples, s => s.pools),
        steadyStateMaxCapacityWaiters: null, steadyStateMaxConnectionsWaiting: null, steadyStateMaxConnectionsActive: null,
        capacityWaitersGrows: null, connectionsWaitingGrows: null, capacityWaitersSlopePerMin: null,
    };
    if (samples.length < MIN_SAMPLES.poolSamples || windowMs <= 0) return base;
    const steady = samples.filter(s => s.tMs >= windowMs / 2);
    const q1 = samples.filter(s => s.tMs < windowMs / 4), q4 = samples.filter(s => s.tMs >= (windowMs * 3) / 4);
    if (!steady.length || !q1.length || !q4.length) return base;
    base.steadyStateMaxCapacityWaiters = max(steady, s => s.capacityWaiters);
    base.steadyStateMaxConnectionsWaiting = max(steady, s => s.connectionsWaiting);
    base.steadyStateMaxConnectionsActive = max(steady, s => s.connectionsActive);
    base.capacityWaitersGrows = max(q4, s => s.capacityWaiters) > max(q1, s => s.capacityWaiters);
    base.connectionsWaitingGrows = max(q4, s => s.connectionsWaiting) > max(q1, s => s.connectionsWaiting);
    const n = samples.length, mx = samples.reduce((a, s) => a + s.tMs, 0) / n, my = samples.reduce((a, s) => a + s.capacityWaiters, 0) / n;
    const sxx = samples.reduce((a, s) => a + (s.tMs - mx) ** 2, 0), sxy = samples.reduce((a, s) => a + (s.tMs - mx) * (s.capacityWaiters - my), 0);
    base.capacityWaitersSlopePerMin = sxx > 0 ? round((sxy / sxx) * 60_000, 4) : 0;
    return base;
}

// ── Coverage / null-total / 503 semantics ────────────────────────────────────────────────────────────────────────────

/** The structural part of a TenantAggregationResult that the invariants look at (kept structural: no import of app code). */
export interface AggregationShape {
    coverage: { candidateSchools: number; readSchools: number; unreadableSchools: number; notProvisionedSchools: number; complete: boolean; unreadableByReason: Record<string, number> };
    total: Record<string, number> | null;
    observed: Record<string, number>;
    diagnostics: { elapsedMs: number; deadlineReached: boolean };
}

/** Returns the list of broken rules (empty = correct). Every response of a load run is checked, not a sample. */
export function checkAggregationSemantics(res: AggregationShape, expectedCandidates: number, perSchool?: Record<string, number>): string[] {
    const v: string[] = [];
    const c = res.coverage;
    if (c.candidateSchools !== expectedCandidates) v.push("candidateSchools differs from the fixed population");
    if (c.readSchools + c.unreadableSchools + c.notProvisionedSchools !== c.candidateSchools) v.push("read + unreadable + notProvisioned != candidates");
    if (c.complete !== (c.readSchools === c.candidateSchools)) v.push("complete flag disagrees with readSchools");
    if (Object.values(c.unreadableByReason).reduce((a, b) => a + b, 0) !== c.unreadableSchools) v.push("unreadableByReason does not add up to unreadableSchools");
    if (c.readSchools < 1) v.push("a result was returned although no school was read (must be a 503)");
    if (c.complete) {
        if (res.total === null) v.push("complete coverage but total is null");
        else for (const k of Object.keys(res.observed)) if (res.total[k] !== res.observed[k]) v.push(`complete coverage but total != observed for ${k}`);
    } else if (res.total !== null) v.push("incomplete coverage but total is not null");
    for (const [k, x] of Object.entries(res.observed)) if (!Number.isFinite(x) || x < 0) v.push(`observed ${k} is not a finite non-negative number`);
    if (c.unreadableSchools > 0 && c.complete) v.push("unreadable schools but complete");
    // Every synthetic school is identical, so what was observed must be exactly (schools read) x (per-school value): nothing double counted or lost.
    if (perSchool) for (const [k, x] of Object.entries(perSchool)) if (res.observed[k] !== c.readSchools * x) v.push(`observed ${k} != readSchools x per-school value`);
    return v;
}

/** An error thrown by `aggregate()` is only correct as the 503 of the "all eligible schools unreadable" case. */
export function checkUnavailableError(error: unknown): string[] {
    const e = error as { code?: unknown; statusCode?: unknown; status?: unknown; retryAfterSeconds?: unknown } | null;
    const v: string[] = [];
    if (!e || e.code !== "TENANT_AGGREGATION_UNAVAILABLE") v.push("error is not TENANT_AGGREGATION_UNAVAILABLE");
    const status = e && (e.statusCode ?? e.status);
    if (e && status !== 503) v.push("error status is not an explicit 503");           // a missing status is NOT accepted: the 503 is part of the contract
    if (e && typeof e.retryAfterSeconds !== "number") v.push("error carries no Retry-After");
    return v;
}

// ── D15 evaluation ───────────────────────────────────────────────────────────────────────────────────────────────────

export type CheckStatus = "met" | "failed" | "inconclusive" | "not_evaluated";
export interface D15Check { id: string; requirement: string; threshold: string; measured: string; status: CheckStatus; note?: string }

export interface D15Measurements {
    schools: number;
    deadlineMs: number;
    /** Treatment arm of the representative scenario. Null when no load run was made. */
    aggregation: (LatencyStats & { deadlineViolations: number; maxOvershootMs: number | null }) | null;
    pool: PoolPressureAnalysis | null;
    errorRate: ErrorRateDelta | null;
    semantics: {
        responsesChecked: number; invariantViolations: number;
        /** Null = that scenario was not run. */
        saturation: { ran: boolean; deadlineViolations: number } | null;
        stuckTenant: boolean | null; partialUnreadable: boolean | null; allUnreadable503: boolean | null; deadline: boolean | null;
    } | null;
}

const fmt = (x: number | string | null | undefined, unit = "") => (x === null || x === undefined ? "n/a" : `${x}${unit}`);

export function evaluateD15(m: D15Measurements): { verdict: "all_thresholds_met" | "threshold_failed" | "not_proven"; checks: D15Check[]; conditions: string[] } {
    const T = D15_THRESHOLDS, checks: D15Check[] = [];
    const conditions: string[] = [];
    if (m.schools < T.targetSchools) conditions.push(`only ${m.schools} schools were provisioned; the target is ${T.targetSchools}`);

    const a = m.aggregation;
    const latency = (id: string, label: string, limit: number, value: number | null | undefined, minN: number) => {
        let status: CheckStatus = "not_evaluated";
        if (a && value !== null && value !== undefined) status = a.n < minN ? "inconclusive" : value > limit ? "failed" : "met";   // too few samples: never a conclusive pass OR fail; the value stays visible in `measured`
        checks.push({ id, requirement: label, threshold: `<= ${limit} ms`, measured: fmt(value, " ms") + (a ? ` over ${a.n} requests` : ""), status,
                      note: status === "inconclusive" ? `needs at least ${minN} requests` : undefined });
    };
    latency("p95", "Aggregation p95", T.aggregationP95Ms, a?.p95, MIN_SAMPLES.p95);
    latency("p99", "Aggregation p99", T.aggregationP99Ms, a?.p99, MIN_SAMPLES.p99);

    checks.push({ id: "deadline", requirement: "No request exceeds the configured hard deadline", threshold: `0 requests above ${m.deadlineMs} ms`,
        measured: a ? `${a.deadlineViolations} violations, max ${fmt(a.max, " ms")}` : "n/a", status: !a ? "not_evaluated" : a.deadlineViolations > 0 ? "failed" : a.n > 0 ? "met" : "not_evaluated" });

    const p = m.pool;
    let poolStatus: CheckStatus = "not_evaluated";
    if (p && p.steadyStateMaxCapacityWaiters !== null && p.capacityWaitersGrows !== null) poolStatus = p.steadyStateMaxCapacityWaiters > 0 || p.capacityWaitersGrows ? "failed" : "met";
    else if (p) poolStatus = "inconclusive";
    checks.push({ id: "capacityWaiters", requirement: "capacityWaiters is zero at steady state and does not grow", threshold: "steady-state max = 0 and last-quarter peak <= first-quarter peak",
        measured: p ? `steady-state max ${fmt(p.steadyStateMaxCapacityWaiters)}, grows ${fmt(p.capacityWaitersGrows === null ? null : String(p.capacityWaitersGrows))}, peak ${p.peakCapacityWaiters}, ${p.samples} samples` : "n/a", status: poolStatus });

    const e = m.errorRate;
    let errStatus: CheckStatus = "not_evaluated";
    if (e && e.deltaPp !== null && e.upperBound95Pp !== null) errStatus = e.deltaPp > T.errorRateIncreasePp ? "failed" : e.upperBound95Pp > T.errorRateIncreasePp ? "inconclusive" : "met";
    checks.push({ id: "errorRate", requirement: "Aggregator-attributable school-request error-rate increase vs control", threshold: `<= ${T.errorRateIncreasePp} percentage points (and its 95% upper bound)`,
        measured: e && e.deltaPp !== null ? `control ${e.controlRatePct}% (${e.controlRequests} req), treatment ${e.treatmentRatePct}% (${e.treatmentRequests} req), delta ${e.deltaPp} pp, 95% upper bound ${e.upperBound95Pp} pp` : "n/a", status: errStatus,
        note: errStatus === "inconclusive" ? "point estimate is within the threshold but the sample is too small to exclude a larger increase" : undefined });

    const s = m.semantics;
    let semStatus: CheckStatus = "not_evaluated"; let semMeasured = "n/a";
    if (s) {
        const scenarios = [s.stuckTenant, s.partialUnreadable, s.allUnreadable503, s.deadline];
        semMeasured = `${s.responsesChecked} responses checked, ${s.invariantViolations} invariant violations; saturation ${s.saturation ? (s.saturation.ran ? `ran, ${s.saturation.deadlineViolations} deadline violations` : "not run") : "not run"}; ` +
            `stuck tenant ${fmt(s.stuckTenant === null ? null : String(s.stuckTenant))}, partial unreadable ${fmt(s.partialUnreadable === null ? null : String(s.partialUnreadable))}, all unreadable 503 ${fmt(s.allUnreadable503 === null ? null : String(s.allUnreadable503))}, deadline ${fmt(s.deadline === null ? null : String(s.deadline))}`;
        if (s.invariantViolations > 0 || scenarios.some(x => x === false) || (s.saturation?.ran && s.saturation.deadlineViolations > 0)) semStatus = "failed";
        else if (!s.saturation?.ran || scenarios.some(x => x === null) || s.responsesChecked === 0) semStatus = "not_evaluated";
        else semStatus = "met";
    }
    checks.push({ id: "semantics", requirement: "Coverage, null-total, 503 and timeout semantics stay correct under saturation", threshold: "0 violations; every scenario passes; no deadline violation under saturation", measured: semMeasured, status: semStatus });

    const verdict = checks.some(c => c.status === "failed") ? "threshold_failed"
        : checks.every(c => c.status === "met") && conditions.length === 0 ? "all_thresholds_met" : "not_proven";
    return { verdict, checks, conditions };
}

// ── Human-readable summary ──────────────────────────────────────────────────────────────────────────────────────────

export function renderSummary(r: {
    runId: string; label: string; environment: Record<string, unknown>; inputs: Record<string, unknown>; data: Record<string, unknown>;
    evaluation: ReturnType<typeof evaluateD15>; limitations: readonly string[]; cleanup: { schoolsCreated: number; schemasRemaining: number | null };
}): string {
    const lines: string[] = [];
    lines.push(`# D15 harness summary, run ${r.runId}`, "", `> ${r.label}`, "");
    lines.push("## Verdict", "", `**${r.evaluation.verdict}**`, "");
    for (const c of r.evaluation.conditions) lines.push(`- Condition: ${c}`);
    lines.push("", "| Check | Threshold | Measured | Status |", "|---|---|---|---|");
    for (const c of r.evaluation.checks) lines.push(`| ${c.requirement} | ${c.threshold} | ${c.measured} | ${c.status}${c.note ? ` (${c.note})` : ""} |`);
    lines.push("", "## Environment", "", "```json", JSON.stringify(r.environment, null, 2), "```", "", "## Inputs", "", "```json", JSON.stringify(r.inputs, null, 2), "```", "");
    lines.push("## Data", "", "```json", JSON.stringify(r.data, null, 2), "```", "");
    lines.push("## Cleanup", "", `Schemas created: ${r.cleanup.schoolsCreated}. Harness schemas remaining after cleanup: ${r.cleanup.schemasRemaining === null ? "not verified" : r.cleanup.schemasRemaining}.`, "");
    lines.push("## Limitations and confidence", "", ...r.limitations.map(l => `- ${l}`), "");
    return lines.join("\n");
}

function round(x: number, digits: number): number { const f = 10 ** digits; return Math.round(x * f) / f; }

/* Pure arithmetic of the D15 harness extension: percentiles, error-rate delta, pool analysis, semantics checks and the threshold verdict. No database. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    D15_THRESHOLDS, analysePoolPressure, checkAggregationSemantics, checkUnavailableError, errorRateDelta, evaluateD15, latencyStats, seededRandom,
    type D15Measurements, type PoolSample,
} from "../../scripts/lib/harness-stats";

const reasons = (o: Record<string, number> = {}) => ({ timeout: 0, pool_capacity: 0, schema_error: 0, connection_error: 0, changed_during_request: 0, unknown: 0, ...o });
const agg = (read: number, unreadable: number, over: Partial<{ total: Record<string, number> | null; by: Record<string, number> }> = {}) => ({
    coverage: { candidateSchools: read + unreadable, readSchools: read, unreadableSchools: unreadable, notProvisionedSchools: 0, complete: unreadable === 0, unreadableByReason: reasons(over.by ?? (unreadable ? { timeout: unreadable } : {})) },
    total: "total" in over ? over.total! : unreadable === 0 ? { students: read * 9 } : null, observed: { students: read * 9 }, diagnostics: { elapsedMs: 1, deadlineReached: false },
});

describe("harness stats: latency and error rate", () => {
    it("computes nearest-rank percentiles and keeps the maximum", () => {
        const s = latencyStats(Array.from({ length: 100 }, (_, i) => i + 1));
        assert.deepEqual([s.n, s.p50, s.p95, s.p99, s.max], [100, 50, 95, 99, 100]);
        assert.equal(latencyStats([]).p95, null);
    });
    it("is deterministic for a run id and differs between salts", () => {
        const a = seededRandom("deadbeef", 1), b = seededRandom("deadbeef", 1), c = seededRandom("deadbeef", 2);
        const xs = [a(), a(), a()], ys = [b(), b(), b()];
        assert.deepEqual(xs, ys); assert.notDeepEqual(xs, [c(), c(), c()]);
    });
    it("reports the treatment-minus-control difference in percentage points with an upper bound", () => {
        const d = errorRateDelta({ requests: 10_000, errors: 10 }, { requests: 10_000, errors: 15 });
        assert.equal(d.controlRatePct, 0.1); assert.equal(d.treatmentRatePct, 0.15); assert.equal(d.deltaPp, 0.05);
        assert.ok(d.upperBound95Pp! > d.deltaPp!);
    });
    it("gives no figure when an arm has no requests", () => {
        assert.equal(errorRateDelta({ requests: 0, errors: 0 }, { requests: 5, errors: 0 }).deltaPp, null);
    });
});

describe("harness stats: pool pressure", () => {
    const series = (f: (t: number) => number, windowMs = 10_000): PoolSample[] => Array.from({ length: 100 }, (_, i) => { const t = (i / 100) * windowMs; return { tMs: t, capacityWaiters: f(t), connectionsWaiting: 0, connectionsActive: 3, pools: 8 }; });
    it("zero all along: steady state zero, no growth", () => {
        const a = analysePoolPressure(series(() => 0), 10_000);
        assert.equal(a.steadyStateMaxCapacityWaiters, 0); assert.equal(a.capacityWaitersGrows, false);
    });
    it("a burst early that is gone at steady state is a peak, not a steady state", () => {
        const a = analysePoolPressure(series(t => (t < 1_000 ? 4 : 0)), 10_000);
        assert.equal(a.peakCapacityWaiters, 4); assert.equal(a.steadyStateMaxCapacityWaiters, 0); assert.equal(a.capacityWaitersGrows, false);
    });
    it("waiters rising over the window are reported as growth", () => {
        const a = analysePoolPressure(series(t => Math.floor(t / 2_000)), 10_000);
        assert.equal(a.capacityWaitersGrows, true); assert.ok(a.steadyStateMaxCapacityWaiters! > 0); assert.ok(a.capacityWaitersSlopePerMin! > 0);
    });
    it("too few samples: nothing is claimed", () => {
        const a = analysePoolPressure(series(() => 0).slice(0, 5), 10_000);
        assert.equal(a.steadyStateMaxCapacityWaiters, null); assert.equal(a.capacityWaitersGrows, null);
    });
});

describe("harness stats: coverage and 503 semantics", () => {
    it("accepts a complete result and a partial result with a null total", () => {
        assert.deepEqual(checkAggregationSemantics(agg(10, 0), 10, { students: 9 }), []);
        assert.deepEqual(checkAggregationSemantics(agg(8, 2), 10, { students: 9 }), []);
    });
    it("flags a non-null total on partial coverage, a null total on complete coverage and a result with nothing read", () => {
        assert.ok(checkAggregationSemantics(agg(8, 2, { total: { students: 72 } }), 10).some(m => /total is not null/.test(m)));
        assert.ok(checkAggregationSemantics(agg(10, 0, { total: null }), 10).some(m => /total is null/.test(m)));
        assert.ok(checkAggregationSemantics(agg(0, 5), 5).some(m => /503/.test(m)));
    });
    it("flags reasons that do not add up and double counting", () => {
        assert.ok(checkAggregationSemantics(agg(8, 2, { by: { timeout: 1 } }), 10).some(m => /unreadableByReason/.test(m)));
        const dbl = agg(4, 0); dbl.observed.students = 99;
        assert.ok(checkAggregationSemantics(dbl, 4, { students: 9 }).length > 0);
    });
    it("only TENANT_AGGREGATION_UNAVAILABLE with status 503 and Retry-After is a correct failure", () => {
        assert.deepEqual(checkUnavailableError({ code: "TENANT_AGGREGATION_UNAVAILABLE", statusCode: 503, retryAfterSeconds: 5 }), []);
        assert.ok(checkUnavailableError(new Error("boom")).length > 0);
        assert.ok(checkUnavailableError({ code: "TENANT_AGGREGATION_UNAVAILABLE", statusCode: 500, retryAfterSeconds: 5 }).length > 0);
        assert.deepEqual(checkUnavailableError({ code: "TENANT_AGGREGATION_UNAVAILABLE", status: 503, retryAfterSeconds: 5 }), [], "`status` is accepted as well as `statusCode`");
    });
    it("a missing HTTP status is rejected, even when the code and Retry-After are right", () => {
        const v = checkUnavailableError({ code: "TENANT_AGGREGATION_UNAVAILABLE", retryAfterSeconds: 5 });
        assert.ok(v.some(m => /503/.test(m)), JSON.stringify(v));
        assert.ok(checkUnavailableError({ code: "TENANT_AGGREGATION_UNAVAILABLE", statusCode: undefined, status: null, retryAfterSeconds: 5 }).length > 0);
        assert.ok(checkUnavailableError({ code: "TENANT_AGGREGATION_UNAVAILABLE", statusCode: "503", retryAfterSeconds: 5 }).length > 0, "a string is not an HTTP status");
    });
});

describe("harness stats: D15 verdict never claims more than was measured", () => {
    const good = (): D15Measurements => ({
        schools: 120, deadlineMs: 5_000,
        aggregation: { n: 400, min: 100, p50: 800, p95: 2_000, p99: 3_000, max: 4_000, deadlineViolations: 0, maxOvershootMs: null },
        pool: { samples: 600, peakCapacityWaiters: 1, peakConnectionsWaiting: 0, peakConnectionsActive: 8, peakPools: 10, steadyStateMaxCapacityWaiters: 0, steadyStateMaxConnectionsWaiting: 0, steadyStateMaxConnectionsActive: 8, capacityWaitersGrows: false, connectionsWaitingGrows: false, capacityWaitersSlopePerMin: 0 },
        errorRate: errorRateDelta({ requests: 200_000, errors: 100 }, { requests: 200_000, errors: 100 }),
        semantics: { responsesChecked: 500, invariantViolations: 0, saturation: { ran: true, deadlineViolations: 0 }, stuckTenant: true, partialUnreadable: true, allUnreadable503: true, deadline: true },
    });
    const status = (m: D15Measurements, id: string) => evaluateD15(m).checks.find(c => c.id === id)!.status;

    it("all thresholds measured and met at 120 schools", () => assert.equal(evaluateD15(good()).verdict, "all_thresholds_met"));
    it("fewer than 120 schools can never be a pass", () => { const m = good(); m.schools = 4; assert.equal(evaluateD15(m).verdict, "not_proven"); });
    it("no load measurement: every check is not_evaluated", () => {
        const e = evaluateD15({ schools: 120, deadlineMs: 5_000, aggregation: null, pool: null, errorRate: null, semantics: null });
        assert.equal(e.verdict, "not_proven"); assert.ok(e.checks.every(c => c.status === "not_evaluated"));
    });
    it("p95 above 3 s fails; exactly 3 s is met; p99 above 5 s fails", () => {
        let m = good(); m.aggregation!.p95 = 3_001; assert.equal(status(m, "p95"), "failed"); assert.equal(evaluateD15(m).verdict, "threshold_failed");
        m = good(); m.aggregation!.p95 = D15_THRESHOLDS.aggregationP95Ms; assert.equal(status(m, "p95"), "met");
        m = good(); m.aggregation!.p99 = 5_001; assert.equal(status(m, "p99"), "failed");
    });
    it("too few requests make p99 inconclusive, not met", () => { const m = good(); m.aggregation!.n = 50; assert.equal(status(m, "p99"), "inconclusive"); assert.equal(evaluateD15(m).verdict, "not_proven"); });
    it("an observed value over the limit with too few samples is inconclusive, not failed (p95 below 20 and p99 below 100 requests)", () => {
        let m = good(); m.aggregation!.n = 44; m.aggregation!.p99 = 5_124; assert.equal(status(m, "p99"), "inconclusive"); assert.match(evaluateD15(m).checks.find(c => c.id === "p99")!.measured, /5124 ms over 44 requests/);
        m = good(); m.aggregation!.n = 10; m.aggregation!.p95 = 4_000; assert.equal(status(m, "p95"), "inconclusive");
        m = good(); m.aggregation!.n = 44; m.aggregation!.p95 = 5_063; assert.equal(status(m, "p95"), "failed", "44 requests meet the p95 minimum of 20");
    });
    it("one request over the deadline fails", () => { const m = good(); m.aggregation!.deadlineViolations = 1; assert.equal(status(m, "deadline"), "failed"); });
    it("steady-state waiters or growth fail", () => {
        let m = good(); m.pool!.steadyStateMaxCapacityWaiters = 1; assert.equal(status(m, "capacityWaiters"), "failed");
        m = good(); m.pool!.capacityWaitersGrows = true; assert.equal(status(m, "capacityWaiters"), "failed");
    });
    it("error-rate increase: above 0.1 pp fails, within it but too uncertain is inconclusive", () => {
        let m = good(); m.errorRate = errorRateDelta({ requests: 10_000, errors: 0 }, { requests: 10_000, errors: 20 }); assert.equal(status(m, "errorRate"), "failed");
        m = good(); m.errorRate = errorRateDelta({ requests: 500, errors: 0 }, { requests: 500, errors: 0 }); assert.equal(status(m, "errorRate"), "inconclusive");
    });
    it("a semantic violation, a failed scenario or a deadline violation under saturation fails; a skipped scenario is not_evaluated", () => {
        let m = good(); m.semantics!.invariantViolations = 1; assert.equal(status(m, "semantics"), "failed");
        m = good(); m.semantics!.stuckTenant = false; assert.equal(status(m, "semantics"), "failed");
        m = good(); m.semantics!.saturation = { ran: true, deadlineViolations: 2 }; assert.equal(status(m, "semantics"), "failed");
        m = good(); m.semantics!.saturation = null; assert.equal(status(m, "semantics"), "not_evaluated");
        m = good(); m.semantics!.deadline = null; assert.equal(status(m, "semantics"), "not_evaluated");
    });
});

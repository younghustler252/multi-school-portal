// Derives summary.json from the per-arm evidence files in this directory. Pure arithmetic on the committed JSON: node build-summary.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const CFG = {
  "T0": ["10x5", 5, 2], "T1": ["24x2", 5, 2], "T2": ["24x2", 12, 2], "T2-c1": ["24x2", 12, 1], "T2-c4": ["24x2", 12, 4],
  "T3a": ["48x1", 12, 2], "T3a-c1": ["48x1", 12, 1], "T3a-c4": ["48x1", 12, 4],
  "T3b": ["48x1", 24, 2], "T3b-c1": ["48x1", 24, 1], "T3b-c4": ["48x1", 24, 4],
  "C30-T0": ["10x5", 5, 2], "C30-T2": ["24x2", 12, 2], "W120-T0": ["10x5", 5, 2], "W120-T2": ["24x2", 12, 2],
};
const med = (x) => { const s = [...x].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const arms = [];
for (const f of readdirSync(dir).filter((f) => /^r\d-.*\.json$/.test(f)).sort()) {
  const d = JSON.parse(readFileSync(join(dir, f), "utf8"));
  const arm = f.replace(/^r\d-/, "").replace(/\.json$/, "");
  const [pools, k, clients] = CFG[arm];
  const reps = d.load.repetitions;
  const ph = d.load.phases;
  const tr = ph.filter((p) => p.kind === "treatment"), ct = ph.filter((p) => p.kind === "control");
  const col = (key) => reps.map((r) => r.treatment[key]);
  const sch = (arr, key) => arr.map((p) => p.schoolRequests.latencyMs[key]);
  const dg = tr.map((p) => p.diagnostics);
  const pooled = d.load.treatmentAggregation;
  arms.push({
    arm, round: f.slice(0, 2), poolsXConnections: pools, requestedK: k, effectiveK: d.load.effectiveConcurrency, aggregationClients: clients,
    schools: d.inputs.schools, profile: d.inputs.profile,
    aggregation: {
      requestsPerRep: col("n"), p50PerRep: col("p50"), p95PerRep: col("p95"), p99PerRep: col("p99"), maxPerRep: col("max"),
      pooled: { n: pooled.n, p50: pooled.p50, p95: pooled.p95, p99: pooled.p99, max: pooled.max },
      deadlineViolationsPerRep: col("deadlineViolations"), incompletePerRep: col("incomplete"), unavailable503PerRep: col("unavailable503"),
    },
    poolPressure: {
      steadyStateCapacityWaitersPerRep: reps.map((r) => r.pool.steadyStateMaxCapacityWaiters), peakCapacityWaitersPerRep: reps.map((r) => r.pool.peakCapacityWaiters),
      waitersGrowPerRep: reps.map((r) => r.pool.capacityWaitersGrows), peakConnectionsWaitingPerRep: reps.map((r) => r.pool.peakConnectionsWaiting),
      poolsOpenedPerWindow: dg.map((g) => g.poolCounterDelta.poolsOpened), capacityWaitsPerWindow: dg.map((g) => g.poolCounterDelta.capacityWaits),
      capacityWaitMsTotalPerWindow: dg.map((g) => g.poolCounterDelta.capacityWaitMsTotal),
    },
    schoolRequests: {
      controlP50PerRep: sch(ct, "p50"), treatmentP50PerRep: sch(tr, "p50"), controlP95PerRep: sch(ct, "p95"), treatmentP95PerRep: sch(tr, "p95"),
      controlP99PerRep: sch(ct, "p99"), treatmentP99PerRep: sch(tr, "p99"), controlMaxPerRep: sch(ct, "max"), treatmentMaxPerRep: sch(tr, "max"),
      controlRequests: d.load.errorRate.controlRequests, treatmentRequests: d.load.errorRate.treatmentRequests,
      errorDeltaPp: d.load.errorRate.deltaPp, errorUpperBound95Pp: d.load.errorRate.upperBound95Pp,
    },
    perSchoolMs: { startP50Median: med(dg.map((g) => g.aggregationPerSchoolMs.startAcquireAndBegin.p50)), bodyP50Median: med(dg.map((g) => g.aggregationPerSchoolMs.body.p50)), totalP50Median: med(dg.map((g) => g.aggregationPerSchoolMs.total.p50)) },
    host: { eventLoopP99MsMax: Math.max(...dg.map((g) => g.eventLoopDelayMs.p99)), hostCpuBusyPctMedian: med(dg.map((g) => g.hostCpuBusyPct)), processCoresMedian: med(dg.map((g) => g.processCpu.coresUsed)) },
    coldFirstRunMs: d.latencyMs.coldFirstRunMs, warmRunsP50Ms: d.latencyMs.p50,
    saturation: { aggregationRequests: d.semantics.saturation.aggregation.requests, deadlineViolations: d.semantics.saturation.aggregation.deadlineViolations, incomplete: d.semantics.saturation.aggregation.incomplete, unavailable503: d.semantics.saturation.aggregation.unavailable503 },
    semantics: { responsesChecked: d.semantics.responsesChecked, invariantViolations: d.semantics.invariantViolations, stuckTenant: d.semantics.scenarios.stuckTenant, partialUnreadable: d.semantics.scenarios.partialUnreadable, allUnreadable503: d.semantics.scenarios.allUnreadable503, deadline: d.semantics.scenarios.deadline },
    verdict: d.evaluation.verdict, failedChecks: d.evaluation.checks.filter((c) => c.status !== "met").map((c) => c.id), inconclusiveChecks: d.evaluation.checks.filter((c) => c.status === "inconclusive").map((c) => c.id),
    budgetPreflight: { accepted: d.environment.budgetPreflight.accepted, processWorstCase: d.environment.budgetPreflight.processWorstCase },
    cleanup: d.cleanup,
  });
}
const by = Object.fromEntries(arms.map((a) => [a.arm, a]));
const pick = (a) => a && ({ arm: a.arm, pooled: a.aggregation.pooled, p95PerRep: a.aggregation.p95PerRep, p99PerRep: a.aggregation.p99PerRep, deadlineViolationsPerRep: a.aggregation.deadlineViolationsPerRep,
  steadyStateCapacityWaitersPerRep: a.poolPressure.steadyStateCapacityWaitersPerRep, poolsOpenedPerWindow: a.poolPressure.poolsOpenedPerWindow,
  schoolP95ControlPerRep: a.schoolRequests.controlP95PerRep, schoolP95TreatmentPerRep: a.schoolRequests.treatmentP95PerRep, schoolP99TreatmentPerRep: a.schoolRequests.treatmentP99PerRep, errorUpperBound95Pp: a.schoolRequests.errorUpperBound95Pp,
  saturationDeadlineViolations: a.saturation.deadlineViolations, failedChecks: a.failedChecks });
const t2VsT3 = [1, 2, 4].map((c) => {
  const sfx = c === 2 ? "" : `-c${c}`;
  return { aggregationClients: c, T2: pick(by[`T2${sfx}`]), T3a: pick(by[`T3a${sfx}`]), T3b: pick(by[`T3b${sfx}`]) };
});
writeFileSync(join(dir, "summary.json"), JSON.stringify({ label: "SYNTHETIC. Derived by build-summary.mjs from the per-arm files in this directory; not production data.", arms, t2VsT3 }, null, 1) + "\n");
console.log(arms.length, "arms");

import { METRIC_KEYS, PERSONAS, SCHOOL_METRIC_DEFINITIONS, type MetricPersona } from "../school-metrics/school-metric.definitions";
import { FRESHNESS_POLICY } from "../refresh/refresh.config";
import { SMALL_COHORT_THRESHOLD } from "../domain/cohort-privacy";

/*
|--------------------------------------------------------------------------
| PLATFORM READ MODEL -> RESPONSE (R5.2 S6.4). Pure: rows in, aggregate answer out. No I/O, no tenant read, no school-level output.
|
| Buckets (design 7.2.1, exclusive, in this order), per PROVISIONED candidate school, over the rows of the SERVED definition version:
|   read        every stored slot has a value and the school's OLDEST asOf is within the hard-stale limit (2h). A retained last-good value
|               whose latest attempt failed still counts as read (it is aging, and `stale` says so).
|   unreadable  otherwise, when a row records a failed latest attempt (counted by that closed reason)
|   missing     the rest (no rows yet, value too old with no recorded failure, incomplete slot set, rows of another version only)
| plus notProvisioned (counted from the School table, never read). candidate = read + missing + unreadable + notProvisioned.
| `stale` is the diagnostic subset of read whose oldest asOf is older than 30 minutes.
|
| `total` of a metric is non-null ONLY when: coverage complete AND no stale school AND one definition version AND the metric is not
| suppressed. Suppression: a metric (every overall metric and each T-3 persona cell) needs >= 5 contributing (read) schools, the same
| SMALL_COHORT_THRESHOLD as the rest of platform analytics; below that BOTH `observed` and `total` are null (coverage numbers may remain).
| Nothing here carries a school id, a schema name or a per-school row.
|--------------------------------------------------------------------------
*/
export interface StoredMetricRow {
    schoolId: string; metricKey: string; persona: MetricPersona | null; definitionVersion: number;
    value: number | null; asOfMs: number | null; failureReason: string | null;
}
export interface LastRun { finishedAtMs: number | null; outcome: "complete" | "partial" | "aborted" | null }
export interface ComputeInput {
    nowMs: number;
    /** The one version the registry serves, or null when the registry is mixed (then nothing is served as a total). */
    servedVersion: number | null;
    candidateSchools: number;
    notProvisionedSchools: number;
    rows: readonly StoredMetricRow[];
    lastRun: LastRun;
}

export const FAILURE_REASONS = ["timeout", "pool_capacity", "schema_error", "connection_error", "unknown"] as const;
type FailureReason = typeof FAILURE_REASONS[number];

export interface MetricCell { contributingSchools: number; suppressed: boolean; observed: number | null; total: number | null }
export interface TenantAnalyticsView {
    asOf: { oldest: string | null; newest: string | null };
    freshness: "fresh" | "stale" | "incomplete";
    definitionVersion: number | null;
    coverage: {
        candidateSchools: number; readSchools: number; missingSchools: number; unreadableSchools: number; notProvisionedSchools: number;
        complete: boolean; staleSchools: number; unreadableByReason: Record<FailureReason, number>;
    };
    refresh: { lastRunFinishedAt: string | null; lastRunOutcome: "complete" | "partial" | "aborted" | null };
    suppression: { minimumContributingSchools: number };
    metrics: {
        activeStudents: MetricCell; activeStaff: MetricCell; schoolsWithData: MetricCell;
        activeMemberships: Record<MetricPersona, MetricCell>;
    };
}

const slotId = (key: string, persona: string | null) => `${key}|${persona ?? ""}`;
const REQUIRED_SLOTS: readonly string[] = SCHOOL_METRIC_DEFINITIONS.flatMap(d => d.dimension === "persona" ? PERSONAS.map(p => slotId(d.key, p)) : [slotId(d.key, null)]);

export function computeTenantView(input: ComputeInput): TenantAnalyticsView {
    const { nowMs, servedVersion } = input;
    const bySchool = new Map<string, Map<string, StoredMetricRow>>();
    for (const r of input.rows) {
        if (servedVersion === null || r.definitionVersion !== servedVersion) continue;
        let m = bySchool.get(r.schoolId); if (!m) bySchool.set(r.schoolId, m = new Map());
        m.set(slotId(r.metricKey, r.persona), r);
    }

    const unreadableByReason = Object.fromEntries(FAILURE_REASONS.map(k => [k, 0])) as Record<FailureReason, number>;
    let read = 0, unreadable = 0, stale = 0;
    let oldest: number | null = null, newest: number | null = null;
    const readSchools: Map<string, number>[] = [];                  // per read school: slot -> value (aggregate only, discarded after the sums)

    for (const slots of bySchool.values()) {
        const complete = REQUIRED_SLOTS.every(s => { const r = slots.get(s); return r && r.value !== null && r.asOfMs !== null; });
        const schoolAsOf = complete ? Math.min(...REQUIRED_SLOTS.map(s => slots.get(s)!.asOfMs!)) : null;
        const schoolNewest = complete ? Math.max(...REQUIRED_SLOTS.map(s => slots.get(s)!.asOfMs!)) : null;
        if (complete && schoolAsOf !== null && nowMs - schoolAsOf <= FRESHNESS_POLICY.hardStaleAfterMs) {
            read++;
            if (nowMs - schoolAsOf > FRESHNESS_POLICY.staleAfterMs) stale++;
            oldest = oldest === null ? schoolAsOf : Math.min(oldest, schoolAsOf);
            newest = newest === null ? schoolNewest! : Math.max(newest, schoolNewest!);
            readSchools.push(new Map(REQUIRED_SLOTS.map(s => [s, slots.get(s)!.value!] as const)));
            continue;
        }
        const failed = REQUIRED_SLOTS.map(s => slots.get(s)).find(r => r && r.failureReason);
        if (failed) {
            const reason = (FAILURE_REASONS as readonly string[]).includes(failed.failureReason!) ? failed.failureReason as FailureReason : "unknown";
            unreadable++; unreadableByReason[reason]++;
        }
    }
    const provisioned = input.candidateSchools - input.notProvisionedSchools;
    const missing = Math.max(0, provisioned - read - unreadable);
    const complete = read === input.candidateSchools;
    const versionConsistent = servedVersion !== null;
    const freshness: TenantAnalyticsView["freshness"] = !complete ? "incomplete" : stale > 0 ? "stale" : "fresh";
    const totalsAllowed = complete && stale === 0 && versionConsistent;

    const cell = (slot: string): MetricCell => {
        const contributing = readSchools.length;
        const suppressed = contributing < SMALL_COHORT_THRESHOLD;
        if (suppressed) return { contributingSchools: contributing, suppressed: true, observed: null, total: null };
        const observed = readSchools.reduce((a, m) => a + (m.get(slot) ?? 0), 0);
        return { contributingSchools: contributing, suppressed: false, observed, total: totalsAllowed ? observed : null };
    };

    return {
        asOf: { oldest: oldest === null ? null : new Date(oldest).toISOString(), newest: newest === null ? null : new Date(newest).toISOString() },
        freshness,
        definitionVersion: servedVersion,
        coverage: {
            candidateSchools: input.candidateSchools, readSchools: read, missingSchools: missing, unreadableSchools: unreadable,
            notProvisionedSchools: input.notProvisionedSchools, complete, staleSchools: stale, unreadableByReason,
        },
        refresh: { lastRunFinishedAt: input.lastRun.finishedAtMs === null ? null : new Date(input.lastRun.finishedAtMs).toISOString(), lastRunOutcome: input.lastRun.outcome },
        suppression: { minimumContributingSchools: SMALL_COHORT_THRESHOLD },
        metrics: {
            activeStudents: cell(slotId(METRIC_KEYS.activeStudents, null)),
            activeStaff: cell(slotId(METRIC_KEYS.activeStaff, null)),
            schoolsWithData: cell(slotId(METRIC_KEYS.hasData, null)),
            activeMemberships: Object.fromEntries(PERSONAS.map(p => [p, cell(slotId(METRIC_KEYS.activeMemberships, p))])) as Record<MetricPersona, MetricCell>,
        },
    };
}

/** Design 7.2.2: the only 503 case: every provisioned candidate is accounted for, none was read, and at least one is unreadable. */
export const isUnavailable = (v: TenantAnalyticsView): boolean =>
    v.coverage.readSchools === 0 && v.coverage.missingSchools === 0 && v.coverage.unreadableSchools > 0;

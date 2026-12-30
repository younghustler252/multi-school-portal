import { PERSONAS, SCHOOL_METRIC_DEFINITIONS, type MetricPersona, type SchoolMetricKey } from "../school-metrics/school-metric.definitions";

/*
| The fixed set of stored slots for one school: one per (metric key, persona) of the registry. Used to record a failed first attempt
| (a row with no value) and to remove rows that are no longer part of the registry. Derived from the S6.2 registry, never from tenant data.
*/
export interface MetricSlot { metricKey: SchoolMetricKey; persona: MetricPersona | null; definitionVersion: number }

export const METRIC_SLOTS: readonly MetricSlot[] = Object.freeze(SCHOOL_METRIC_DEFINITIONS.flatMap((d): MetricSlot[] =>
    d.dimension === "persona"
        ? PERSONAS.map(p => ({ metricKey: d.key, persona: p, definitionVersion: d.version }))
        : [{ metricKey: d.key, persona: null, definitionVersion: d.version }]));

export class MixedDefinitionVersionsError extends Error {
    readonly code = "MIXED_DEFINITION_VERSIONS";
    constructor() { super("The metric registry holds more than one definition version"); this.name = "MixedDefinitionVersionsError"; }
}

/**
 * Run-level definition-version rule (S6.2 integration note a). AnalyticsRefreshRun stores ONE integer, so one run may only write
 * metrics of ONE version. While every metric is at the same version that version is the run's. The day a single metric is bumped, the
 * registry is mixed and the engine REFUSES to start (no partial/mixed run is ever written) until the whole set is moved to one version
 * on purpose; the read path likewise returns `total: null` for any metric whose rows are not all of the served version.
 */
export function runDefinitionVersion(slots: readonly MetricSlot[] = METRIC_SLOTS): number {
    const versions = new Set(slots.map(s => s.definitionVersion));
    if (versions.size !== 1) throw new MixedDefinitionVersionsError();
    return [...versions][0];
}

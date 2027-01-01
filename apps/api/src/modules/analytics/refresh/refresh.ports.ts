import type { TenantCandidate, PopulationReadLimits, TenantPopulationSource } from "../tenant-aggregation/tenant-aggregation.ports";
import type { SchoolMetricValue } from "../school-metrics/school-metric.readings";
import type { StoredFailureReason, RefreshOutcome, RefreshTrigger } from "../read-model/read-model.constants";

export type { TenantCandidate, PopulationReadLimits, TenantPopulationSource };

export interface RunCounts {
    candidateSchools: number; readSchools: number; notProvisionedSchools: number; unreadableSchools: number;
    unreadableTimeout: number; unreadablePoolCapacity: number; unreadableSchemaError: number; unreadableConnection: number; unreadableUnknown: number;
}

export type LeaseResult = { status: "acquired"; runId: string; expiredLeasesRecovered: number } | { status: "held" };

/** Persistence the engine needs (public database). Implemented over the S6.1 read model in read-model.store.ts. */
export interface RefreshStore {
    /** Atomically: abort runs whose lease expired, refuse if a live run exists, else open a run (the open run row IS the lease). */
    acquireLease(input: { definitionVersion: number; trigger: RefreshTrigger; now: Date; leaseTtlMs: number }): Promise<LeaseResult>;
    /** Delete aggregate rows of every school NOT in `keepSchoolIds` (deactivated, deleted, unprovisioned, schema lost). Returns rows removed. */
    removeRowsOutsideProvisioned(keepSchoolIds: readonly string[]): Promise<number>;
    /** Oldest lastAttemptAt per school (epoch ms); a school with no rows is absent. Used only to order work (checkpoint / safe resume). */
    oldestAttempts(schoolIds: readonly string[]): Promise<ReadonlyMap<string, number>>;
    /** Replace the school's current values iff `asOf` is newer than what is stored. One transaction. */
    saveRead(input: { runId: string; schoolId: string; asOf: Date; values: readonly SchoolMetricValue[] }): Promise<void>;
    /** Record a failed attempt; a stored last-good value and its asOf are retained. A school with no rows gets value-less failed rows. */
    saveFailure(input: { runId: string; schoolId: string; reason: StoredFailureReason; at: Date; definitionVersion: number }): Promise<void>;
    /** Close the run. False when the run was already closed by someone else (lease lost): nothing is overwritten. */
    finishRun(input: { runId: string; finishedAt: Date; outcome: RefreshOutcome; counts: RunCounts }): Promise<boolean>;
    /** Rows of a definition version other than `version` (and keys outside the registry). Only called after a `complete` run. */
    removeSupersededRows(version: number): Promise<number>;
    purgeRunsOlderThan(cutoff: Date): Promise<number>;
}

/** Reads one school and returns its storable values. Throws a TenantReadFailure (closed reason) on failure; never returns a row or an id. */
export interface SchoolMetricsReader {
    read(candidate: TenantCandidate, limits: { perSchoolTimeoutMs: number; deadlineAt: number }): Promise<SchoolMetricValue[]>;
}

/** Live control: false stops the run between schools (env flag, queue paused). */
export interface RunControl { enabled(): Promise<boolean> }

export interface PressureProbe {
    sample(): { capacityWaiters: number; connectionsWaiting: number };
}

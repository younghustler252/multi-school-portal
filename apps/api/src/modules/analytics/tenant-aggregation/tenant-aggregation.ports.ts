import type { TenantReadSpec } from "./tenant-aggregation.types";

/*
| PORTS of the aggregator. The core (tenant-aggregator.ts) knows only these, so it runs against fakes with no
| database. The `TenantCandidate` below is INTERNAL: it never appears in a returned object.
*/
export interface TenantCandidate {
    id: string;
    /** Null when the school has no schema yet. */
    schemaName: string | null;
    /** `schemaName` and `schemaProvisionedAt` are both set. */
    provisioned: boolean;
}

/** Time a platform (public database) read may use. Derived from what is left of the request deadline; always >= 1 ms. */
export interface PopulationReadLimits {
    timeoutMs: number;
}

export interface TenantPopulationSource {
    /**
     * The candidate population, from platform-owned School records only. Called once per request. Order does not matter (the aggregator sorts by id).
     * Contract: the read is bounded by a DATABASE-SIDE timeout of `limits.timeoutMs`; on timeout or any failure it throws.
     */
    listCandidates(limits: PopulationReadLimits): Promise<TenantCandidate[]>;
    /**
     * Which of `candidates` are still in the population, provisioned, and on the same schema name right now.
     * Used once, after the reads, to tell "the school changed during the request" from "the school is broken".
     * Same contract: bounded database-side by `limits.timeoutMs`; the aggregator keeps the original reasons if it throws.
     */
    stillUnchanged(candidates: readonly TenantCandidate[], limits: PopulationReadLimits): Promise<ReadonlySet<string>>;
}

export interface TenantReadLimits {
    /** The most database time this school may use in total. */
    perSchoolTimeoutMs: number;
    /** Epoch ms of the whole-request deadline. A read must not outlive it. */
    deadlineAt: number;
}

/**
 * Reads ONE school. Contract (the core relies on it):
 *  - the read is read-only, and every statement is bounded by a DATABASE-SIDE timeout derived from `limits`;
 *  - it resolves with exactly `spec.metricKeys`, as finite numbers, nothing else;
 *  - on failure it throws a TenantReadFailure carrying one reason of the closed vocabulary;
 *  - it never returns or logs a row, a school id or a schema name.
 */
export interface TenantReadRunner {
    read<K extends string>(candidate: TenantCandidate, spec: TenantReadSpec<K>, limits: TenantReadLimits): Promise<Record<K, number>>;
}

export interface PoolPressureSample {
    /** Requests waiting for a free tenant-pool slot (getDatabasePoolMetrics().tenant.capacityWaiters). */
    capacityWaiters: number;
    /** Queries waiting for a connection inside open pools (getDatabasePoolMetrics().tenant.connections.waiting). */
    connectionsWaiting: number;
}

export interface PoolPressureProbe {
    /** The process's tenant-pool bound (maxTenantPools). */
    readonly maxTenantPools: number;
    sample(): PoolPressureSample;
}

/** Protected server-side operational log. This is the ONLY place a failed school's id may appear. */
export interface AggregationLog {
    schoolUnreadable(event: { schoolId: string; reason: string }): void;
    summary(event: Record<string, number | boolean | string>): void;
}

export const consoleAggregationLog: AggregationLog = {
    schoolUnreadable: (e) => console.warn(`[tenant-aggregation] school unreadable: ${e.schoolId} (${e.reason})`),
    summary: (e) => console.info(`[tenant-aggregation] ${JSON.stringify(e)}`),
};

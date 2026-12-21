/*
|--------------------------------------------------------------------------
| TENANT AGGREGATION: types (R5.2.2 / S2)
|
| Everything the aggregator RETURNS is declared here, and it is numbers, booleans and a closed vocabulary only:
| no row, no personal field, no school id, no school name, no schema name. The result type has no string-valued
| field other than the closed reason keys, so a reader cannot smuggle an identifier out through it (compile time),
| and the aggregator re-checks every per-school value at run time (see validateAggregate).
|
| Design authority: docs/audit/analytics-r5.2-platform-preparation.md sections 6.2, 7.3, 8.1-8.4 (decisions D9, D14, D15).
|--------------------------------------------------------------------------
*/

/** Why a school that was eligible for reading could not be read. A closed vocabulary: counts only, never ids. */
export const UNREADABLE_REASONS = ["timeout", "pool_capacity", "schema_error", "connection_error", "changed_during_request", "unknown"] as const;
export type UnreadableReason = typeof UNREADABLE_REASONS[number];

/** What one school contributes: one finite number per declared metric key. Nothing else. */
export type TenantAggregateValues<K extends string> = Readonly<Record<K, number>>;

export interface TenantAggregationCoverage {
    /** Fixed once, at the start, from platform-owned School records. candidate = read + unreadable + notProvisioned. */
    candidateSchools: number;
    readSchools: number;
    unreadableSchools: number;
    /** In the population but with no schema yet: not queried, counts as NOT read, so the result is incomplete. */
    notProvisionedSchools: number;
    /** True exactly when readSchools === candidateSchools. */
    complete: boolean;
    unreadableByReason: Readonly<Record<UnreadableReason, number>>;
}

/** Numbers only. For the evidence harness and for server-side metrics; contains nothing that identifies a school. */
export interface TenantAggregationDiagnostics {
    elapsedMs: number;
    /** Highest number of schools being read at the same moment. Never above `concurrencyLimit`. */
    peakConcurrent: number;
    /** The gate K actually in force (after the ceiling of floor(maxTenantPools / 2) was applied). */
    concurrencyLimit: number;
    /** How many times a school was started while the pool was under pressure, i.e. with the gate dropped to one. */
    pressureLimitedLaunches: number;
    /** True when the whole-request deadline passed before every eligible school had been started. */
    deadlineReached: boolean;
}

export interface TenantAggregationResult<K extends string> {
    coverage: TenantAggregationCoverage;
    /** The sum over all candidate schools. NON-NULL ONLY WHEN `coverage.complete`; otherwise null. */
    total: TenantAggregateValues<K> | null;
    /** The sum over the schools that WERE read. Equals `total` when complete; the only figure shown when incomplete. */
    observed: TenantAggregateValues<K>;
    diagnostics: TenantAggregationDiagnostics;
}

/** What to count. `metricKeys` is the closed set of numbers every school must return, no more and no fewer. */
export interface TenantReadSpec<K extends string> {
    metricKeys: readonly K[];
    /**
     * Runs INSIDE one school's read-only transaction and must reduce everything to numbers before it returns.
     * Every database statement must go through `session.run(...)`: that is what applies the time budget.
     */
    read(session: TenantReadSession): Promise<Record<K, number>>;
}

/** Handed to a reader. The `db` it gets is the transaction client of one school; it must not escape the callback. */
export interface TenantReadSession {
    run<T>(statement: (db: TenantReadDb) => Promise<T>): Promise<T>;
}

/** The generated tenant transaction client (kept opaque here so the pure core never imports Prisma). */
export type TenantReadDb = import("../../../infrastructure/database/prisma/tenant.context").TenantTransactionClient;

export interface TenantAggregationConfig {
    /** Requested gate K. The ceiling floor(maxTenantPools / 2) always wins; below 2 pools the aggregator refuses to run (fails closed). */
    maxConcurrency: number;
    /** Total database time one school may use (each statement gets what is left of it, as `statement_timeout`). */
    perSchoolTimeoutMs: number;
    /** Whole-request budget. After it, no further school is started; a running school is cut off by its statement timeout. */
    requestDeadlineMs: number;
}

/**
 * Conservative STARTING values from design section 8.2 ("start lower, 2-3"). They are not measured optima and they
 * are not the D15 targets (the D15 target population is not set yet).
 */
export const DEFAULT_AGGREGATION_CONFIG: TenantAggregationConfig = Object.freeze({
    maxConcurrency: 2,
    perSchoolTimeoutMs: 2_000,
    requestDeadlineMs: 5_000,
});

/*
| Compile-time guard (checked by `npm run typecheck`): every leaf of the result type is a number, a boolean or null.
| Adding a string-valued field to TenantAggregationResult (an id, a name, a schema) makes this line fail the build.
*/
type ResultLeaves<T> = T extends object ? { [P in keyof T]: ResultLeaves<T[P]> }[keyof T] : T;
type NonNumericLeaf = Exclude<ResultLeaves<TenantAggregationResult<"a" | "b">>, number | boolean | null>;
export const RESULT_HOLDS_ONLY_NUMBERS_AND_BOOLEANS: [NonNumericLeaf] extends [never] ? true : never = true;

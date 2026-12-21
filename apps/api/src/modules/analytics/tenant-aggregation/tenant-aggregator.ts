import {
    DEFAULT_AGGREGATION_CONFIG, UNREADABLE_REASONS,
    type TenantAggregateValues, type TenantAggregationConfig, type TenantAggregationCoverage, type TenantAggregationDiagnostics,
    type TenantAggregationResult, type TenantReadSpec, type UnreadableReason,
} from "./tenant-aggregation.types";
import {
    consoleAggregationLog,
    type AggregationLog, type PoolPressureProbe, type TenantCandidate, type TenantPopulationSource, type TenantReadRunner,
} from "./tenant-aggregation.ports";
import { InvalidTenantReadSpecError, TenantAggregationUnavailableError, TenantReadFailure } from "./tenant-aggregation.errors";

/*
|--------------------------------------------------------------------------
| TENANT AGGREGATOR (R5.2.2 / S2), purpose-built (decision D9 option a). It does NOT import the R0.6 sweep framework.
|
| One call = one bounded fan-out over the schools a platform report needs:
|  0. Validate the read spec (non-empty, unique, plain keys) before anything is read.
|  1. Fix the candidate population ONCE from platform-owned School records, stable order by school id. That platform read, and the
|     final re-check, are bounded by a database-side timeout taken from what is left of the request deadline.
|  2. Schools with no schema are counted (notProvisionedSchools) and never queried; they make the result incomplete.
|  3. Read the rest through the runner with at most K schools in flight (K <= floor(maxTenantPools / 2); refuses to run when that is below 1).
|     Under pool pressure (capacityWaiters or waiting connections) the gate drops to ONE at a time.
|  4. A whole-request deadline stops STARTING schools (the rest are `timeout`). It cannot stop a running school: that is
|     the job of the database-side statement timeout inside the runner. Nothing here uses Promise.race as cancellation.
|  5. No retry. A failed school is counted by reason (closed vocabulary) and logged server-side by id.
|  6. The returned object holds numbers and booleans only (see tenant-aggregation.types.ts).
|
| Never accepts school ids or schema names from callers: the population comes from the TenantPopulationSource only.
|--------------------------------------------------------------------------
*/
export interface TenantAggregatorDeps {
    population: TenantPopulationSource;
    runner:     TenantReadRunner;
    pressure:   PoolPressureProbe;
    log?:       AggregationLog;
    config?:    Partial<TenantAggregationConfig>;
    /** Test seam. */
    now?:       () => number;
}

/**
 * K = min(requested, floor(maxTenantPools / 2)). The ceiling is HARD: when it is below 1 (maxTenantPools < 2) there is no
 * safe K, so this throws (fails closed) instead of rounding up. The aggregator then cannot be built on such a process, and
 * no tenant fan-out can run there. A requested value below 1 is raised to 1 (it is only a preference).
 */
export function resolveConcurrencyLimit(requested: number, maxTenantPools: number): number {
    if (!Number.isInteger(maxTenantPools) || maxTenantPools < 2) {
        throw new Error(`Tenant aggregation needs maxTenantPools >= 2 (got ${maxTenantPools}): the concurrency ceiling floor(maxTenantPools / 2) would be below 1, and the fan-out must never use the whole pool bound.`);
    }
    const ceiling = Math.floor(maxTenantPools / 2);
    const wanted  = Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_AGGREGATION_CONFIG.maxConcurrency;
    return Math.max(1, Math.min(wanted, ceiling));
}

const positiveInt = (name: string, v: number): number => {
    if (!Number.isInteger(v) || v < 1) throw new Error(`Tenant aggregation setting ${name} must be a whole number of at least 1 (got ${v}).`);
    return v;
};

const zeroReasons = (): Record<UnreadableReason, number> =>
    Object.fromEntries(UNREADABLE_REASONS.map(r => [r, 0])) as Record<UnreadableReason, number>;

const byId = (a: TenantCandidate, b: TenantCandidate) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A school's answer must be exactly the declared keys, each a finite number. Anything else is a failed read, never a leak. */
export function validateAggregate<K extends string>(value: unknown, keys: readonly K[]): Record<K, number> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const present = Object.keys(record);
    if (present.length !== keys.length || !keys.every(k => Object.prototype.hasOwnProperty.call(record, k))) return null;
    const out = {} as Record<K, number>;
    for (const k of keys) {
        const n = record[k];
        if (typeof n !== "number" || !Number.isFinite(n)) return null;
        out[k] = n;
    }
    return out;
}

const METRIC_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_METRIC_KEYS = 32;

/** The spec must name a non-empty, unique set of plain identifier keys and a read function. Checked before anything is read. */
export function validateReadSpec(spec: unknown): void {
    if (!spec || typeof spec !== "object") throw new InvalidTenantReadSpecError("the spec is missing");
    const { metricKeys, read } = spec as { metricKeys?: unknown; read?: unknown };
    if (!Array.isArray(metricKeys) || metricKeys.length === 0) throw new InvalidTenantReadSpecError("metricKeys must be a non-empty array");
    if (metricKeys.length > MAX_METRIC_KEYS) throw new InvalidTenantReadSpecError(`metricKeys may hold at most ${MAX_METRIC_KEYS} keys`);
    const seen = new Set<string>();
    for (const key of metricKeys) {
        if (typeof key !== "string" || !METRIC_KEY.test(key)) throw new InvalidTenantReadSpecError("every metric key must be a plain identifier string (letters, digits, underscore; starting with a letter)");
        if (key === "__proto__" || key === "constructor" || key === "prototype") throw new InvalidTenantReadSpecError("a metric key names a reserved object property");
        if (seen.has(key)) throw new InvalidTenantReadSpecError("metric keys must be unique");
        seen.add(key);
    }
    if (typeof read !== "function") throw new InvalidTenantReadSpecError("read must be a function");
}

export class TenantAggregator {
    private readonly log: AggregationLog;
    private readonly config: TenantAggregationConfig;
    private readonly now: () => number;

    constructor(private readonly deps: TenantAggregatorDeps) {
        this.log = deps.log ?? consoleAggregationLog;
        this.now = deps.now ?? Date.now;
        const merged = { ...DEFAULT_AGGREGATION_CONFIG, ...deps.config };
        this.config = {
            maxConcurrency:     positiveInt("maxConcurrency", merged.maxConcurrency),
            perSchoolTimeoutMs: positiveInt("perSchoolTimeoutMs", merged.perSchoolTimeoutMs),
            requestDeadlineMs:  positiveInt("requestDeadlineMs", merged.requestDeadlineMs),
        };
        resolveConcurrencyLimit(this.config.maxConcurrency, deps.pressure.maxTenantPools);   // fail closed at construction, not mid-request
    }

    /** The gate in force for this process. */
    get concurrencyLimit(): number { return resolveConcurrencyLimit(this.config.maxConcurrency, this.deps.pressure.maxTenantPools); }

    async aggregate<K extends string>(spec: TenantReadSpec<K>): Promise<TenantAggregationResult<K>> {
        validateReadSpec(spec);                                              // fail fast: no population read, no school read for a bad spec

        const startedAt  = this.now();
        const deadlineAt = startedAt + this.config.requestDeadlineMs;
        const limit      = this.concurrencyLimit;
        const remaining  = () => Math.floor(deadlineAt - this.now());

        // 1. Fix the population once, within what is left of the request deadline (a database-side timeout inside the source).
        //    If it cannot be read in time we know nothing about coverage, so the request is unavailable (503), never a guess.
        let listed: TenantCandidate[];
        try {
            if (remaining() < 1) throw new Error("no time left");
            listed = await this.deps.population.listCandidates({ timeoutMs: remaining() });
        } catch {
            this.log.summary({ populationUnavailable: true, elapsedMs: this.now() - startedAt });
            throw new TenantAggregationUnavailableError(null);
        }
        // Duplicate ids collapse (keeps the invariant candidate = read + unreadable + notProvisioned).
        const unique = new Map<string, TenantCandidate>();
        for (const c of listed) if (!unique.has(c.id)) unique.set(c.id, c);
        const candidates = [...unique.values()].sort(byId);

        // 2. Unprovisioned schools are counted, never queried.
        const eligible = candidates.filter(c => c.provisioned && c.schemaName !== null);
        const notProvisionedSchools = candidates.length - eligible.length;

        const observed = Object.fromEntries(spec.metricKeys.map(k => [k, 0])) as Record<K, number>;
        const reasons  = zeroReasons();
        const failures: { candidate: TenantCandidate; reason: UnreadableReason }[] = [];
        let readSchools = 0, peak = 0, inflight = 0, next = 0, pressureLimited = 0, deadlineReached = false;

        // 3. Bounded fan-out in stable id order.
        await new Promise<void>((resolve) => {
            const finishIfDone = () => { if (next >= eligible.length && inflight === 0) resolve(); };

            const launch = (candidate: TenantCandidate) => {
                inflight++; peak = Math.max(peak, inflight);
                // Called synchronously (an async wrapper turns a synchronous throw into a rejection), so the runner's own
                // in-flight accounting matches this loop's the moment a school is started.
                (async () => this.deps.runner.read(candidate, spec, { perSchoolTimeoutMs: this.config.perSchoolTimeoutMs, deadlineAt }))()
                    .then((raw) => {
                        const values = validateAggregate(raw, spec.metricKeys);
                        if (!values) { failures.push({ candidate, reason: "unknown" }); return; }
                        for (const k of spec.metricKeys) observed[k] += values[k];
                        readSchools++;
                    })
                    .catch((error: unknown) => {
                        failures.push({ candidate, reason: error instanceof TenantReadFailure ? error.reason : "unknown" });
                    })
                    .finally(() => { inflight--; pump(); });
            };

            const pump = () => {
                while (next < eligible.length) {
                    if (this.now() >= deadlineAt) {                       // the deadline only stops STARTING schools
                        deadlineReached = true;
                        for (; next < eligible.length; next++) failures.push({ candidate: eligible[next], reason: "timeout" });
                        break;
                    }
                    const s = this.deps.pressure.sample();
                    const pressured = s.capacityWaiters > 0 || s.connectionsWaiting > 0;
                    if (inflight >= (pressured ? 1 : limit)) break;       // under pressure: one at a time
                    if (pressured) pressureLimited++;
                    launch(eligible[next++]);
                }
                finishIfDone();
            };
            pump();
        });

        // 4. A school that failed AND is no longer in the population/provisioned/same schema changed during the request.
        const recheckable = failures.filter(f => f.reason === "schema_error" || f.reason === "connection_error" || f.reason === "unknown");
        // The re-check is a platform read too: it only runs if request time is left, and then within that time (database-side).
        // If the deadline is already spent it is skipped and the original reasons stand: never an unbounded read, never an invented cause.
        if (recheckable.length > 0 && remaining() >= 1) {
            try {
                const unchanged = await this.deps.population.stillUnchanged(recheckable.map(f => f.candidate), { timeoutMs: remaining() });
                for (const f of recheckable) if (!unchanged.has(f.candidate.id)) f.reason = "changed_during_request";
            } catch {
                // Keep the original reasons: a failed re-check must not hide or invent a cause.
            }
        }

        for (const f of failures) {
            reasons[f.reason]++;
            this.log.schoolUnreadable({ schoolId: f.candidate.id, reason: f.reason });   // protected server-side log ONLY
        }

        const unreadableSchools = failures.length;
        const coverage: TenantAggregationCoverage = {
            candidateSchools: candidates.length, readSchools, unreadableSchools, notProvisionedSchools,
            complete: readSchools === candidates.length,
            unreadableByReason: reasons,
        };
        const diagnostics: TenantAggregationDiagnostics = {
            elapsedMs: this.now() - startedAt, peakConcurrent: peak, concurrencyLimit: limit,
            pressureLimitedLaunches: pressureLimited, deadlineReached,
        };
        this.log.summary({
            candidateSchools: coverage.candidateSchools, readSchools, unreadableSchools, notProvisionedSchools, complete: coverage.complete,
            ...reasons, ...diagnostics,
        });

        // 5. Eligible schools existed and every one failed: no honest partial answer.
        if (eligible.length > 0 && readSchools === 0) throw new TenantAggregationUnavailableError(coverage);

        const total: TenantAggregateValues<K> | null = coverage.complete ? { ...observed } : null;
        return { coverage, total, observed, diagnostics };
    }
}

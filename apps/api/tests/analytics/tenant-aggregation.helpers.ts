/* Fakes for the tenant aggregator: no database. A fake runner stands in for "the database-side timeout" by honouring the limits it is given. */
import type {
    AggregationLog, PoolPressureProbe, PoolPressureSample, PopulationReadLimits, TenantCandidate, TenantPopulationSource, TenantReadLimits, TenantReadRunner,
} from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.ports";
import type { TenantReadSpec } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";
import { TenantReadFailure } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";
import type { UnreadableReason } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Distinctive on purpose: a test greps every returned object for these. */
export const schoolId   = (i: number) => `sch-id-${String(i).padStart(4, "0")}-SECRET`;
export const schemaOf   = (i: number) => `school_secret_${String(i).padStart(4, "0")}`;
export const candidate  = (i: number, provisioned = true): TenantCandidate =>
    ({ id: schoolId(i), schemaName: provisioned ? schemaOf(i) : null, provisioned });

export const SPEC = (read?: TenantReadSpec<"students" | "staff">["read"]): TenantReadSpec<"students" | "staff"> =>
    ({ metricKeys: ["students", "staff"], read: read ?? (async () => ({ students: 0, staff: 0 })) });

export class FakePopulation implements TenantPopulationSource {
    listCalls = 0; recheckCalls = 0; listLimits: PopulationReadLimits[] = []; recheckLimits: PopulationReadLimits[] = [];
    /** `hangList` / `hangRecheck` behave like a slow platform query: they only end when the (simulated) database timeout fires. */
    constructor(public candidates: TenantCandidate[], public changed: Set<string> = new Set(), public recheckFails = false,
                public hangList = false, public hangRecheck = false) {}
    private async hang(limits: PopulationReadLimits): Promise<never> {
        await sleep(Math.max(1, limits.timeoutMs));
        throw new TenantReadFailure("timeout");
    }
    async listCandidates(limits: PopulationReadLimits) {
        this.listCalls++; this.listLimits.push(limits);
        if (this.hangList) await this.hang(limits);
        return [...this.candidates];
    }
    async stillUnchanged(cs: readonly TenantCandidate[], limits: PopulationReadLimits) {
        this.recheckCalls++; this.recheckLimits.push(limits);
        if (this.hangRecheck) await this.hang(limits);
        if (this.recheckFails) throw new Error("public database unavailable");
        return new Set(cs.filter(c => !this.changed.has(c.id)).map(c => c.id));
    }
}

export type Outcome = { ok: { students: number; staff: number } } | { fail: UnreadableReason } | { hangUntilTimeout: true } | { bad: unknown } | { delayMs: number; ok: { students: number; staff: number } };

/** Records starts, in-flight and peak. `stuck` schools behave like a slow query: they only end when the (simulated) database timeout fires. */
export class FakeRunner implements TenantReadRunner {
    started: string[] = []; inflight = 0; peak = 0; limitsSeen: TenantReadLimits[] = [];
    inflightAtStart: number[] = [];
    constructor(public outcomes: (c: TenantCandidate) => Outcome, private clock: () => number = Date.now) {}
    async read<K extends string>(c: TenantCandidate, _spec: TenantReadSpec<K>, limits: TenantReadLimits): Promise<Record<K, number>> {
        this.started.push(c.id); this.limitsSeen.push(limits);
        this.inflight++; this.peak = Math.max(this.peak, this.inflight); this.inflightAtStart.push(this.inflight);
        try {
            const o = this.outcomes(c);
            if ("hangUntilTimeout" in o) {                                  // the database cancels the statement at the budget
                await sleep(Math.max(1, Math.min(limits.perSchoolTimeoutMs, limits.deadlineAt - this.clock())));
                throw new TenantReadFailure("timeout");
            }
            if ("fail" in o) { await sleep(1); throw new TenantReadFailure(o.fail); }
            if ("bad" in o) { await sleep(1); return o.bad as Record<K, number>; }
            if ("delayMs" in o) await sleep(o.delayMs); else await sleep(1);
            return o.ok as unknown as Record<K, number>;
        } finally { this.inflight--; }
    }
}

export const fixedPressure = (max: number, sample: () => PoolPressureSample = () => ({ capacityWaiters: 0, connectionsWaiting: 0 })): PoolPressureProbe =>
    ({ maxTenantPools: max, sample });

export class RecordingLog implements AggregationLog {
    unreadable: { schoolId: string; reason: string }[] = []; summaries: Record<string, unknown>[] = [];
    schoolUnreadable(e: { schoolId: string; reason: string }) { this.unreadable.push(e); }
    summary(e: Record<string, number | boolean | string>) { this.summaries.push(e); }
}

/** Small deterministic PRNG so "property-style" runs are repeatable (mulberry32). */
export const prng = (seed: number) => () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

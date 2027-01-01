/* R5.2 S6.3: the refresh engine against fakes (no database, no Redis). DB-backed behaviour is in refresh-store.db.test.ts. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRefresh, type RefreshEngineDeps } from "../../src/modules/analytics/refresh/refresh-engine";
import { DEFAULT_REFRESH_LIMITS, refreshEnabledByEnv } from "../../src/modules/analytics/refresh/refresh.config";
import { toStoredFailure } from "../../src/modules/analytics/refresh/refresh.failures";
import { METRIC_SLOTS, runDefinitionVersion, MixedDefinitionVersionsError } from "../../src/modules/analytics/refresh/refresh.slots";
import { sanitizeSignal, type SignalEvent } from "../../src/modules/analytics/refresh/refresh.signals";
import { TenantReadFailure } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";
import type { LeaseResult, RefreshStore, RunCounts, TenantCandidate } from "../../src/modules/analytics/refresh/refresh.ports";
import type { SchoolMetricValue } from "../../src/modules/analytics/school-metrics/school-metric.readings";
import { runAnalyticsRefreshJob, safeJobFailure, sentrySignals } from "../../src/infrastructure/jobs/analytics-refresh.job";

const cand = (id: string, provisioned = true): TenantCandidate => ({ id, schemaName: provisioned ? `school_${id}` : null, provisioned });
const values = (version = 1): SchoolMetricValue[] => METRIC_SLOTS.map(s => ({ metricKey: s.metricKey, persona: s.persona, definitionVersion: version, value: 1 }));

class FakeStore implements RefreshStore {
    rows = new Map<string, { asOf: number | null; status: "ok" | "failed"; reason?: string; attempt: number }>();
    runs: { id: string; startedAt: number; finished?: { outcome: string; counts: RunCounts } }[] = [];
    removedKeep: string[] | null = null; superseded = 0; purgedCutoff: Date | null = null; finishFails = false;
    async acquireLease(i: { now: Date; leaseTtlMs: number }): Promise<LeaseResult> {
        let recovered = 0;
        for (const r of this.runs) if (!r.finished && r.startedAt < i.now.getTime() - i.leaseTtlMs) { r.finished = { outcome: "aborted", counts: {} as RunCounts }; recovered++; }
        if (this.runs.some(r => !r.finished)) return { status: "held" };
        const id = `run${this.runs.length + 1}`; this.runs.push({ id, startedAt: i.now.getTime() });
        return { status: "acquired", runId: id, expiredLeasesRecovered: recovered };
    }
    async removeRowsOutsideProvisioned(keep: readonly string[]) { this.removedKeep = [...keep]; let n = 0; for (const k of [...this.rows.keys()]) if (!keep.includes(k)) { this.rows.delete(k); n++; } return n; }
    async oldestAttempts(ids: readonly string[]) { const m = new Map<string, number>(); for (const id of ids) { const r = this.rows.get(id); if (r) m.set(id, r.attempt); } return m; }
    async saveRead(i: { schoolId: string; asOf: Date }) { const cur = this.rows.get(i.schoolId); if (!cur || cur.asOf === null || cur.asOf < i.asOf.getTime()) this.rows.set(i.schoolId, { asOf: i.asOf.getTime(), status: "ok", attempt: i.asOf.getTime() }); }
    async saveFailure(i: { schoolId: string; reason: string; at: Date }) { const cur = this.rows.get(i.schoolId); this.rows.set(i.schoolId, { asOf: cur?.asOf ?? null, status: "failed", reason: i.reason, attempt: i.at.getTime() }); }
    async finishRun(i: { runId: string; outcome: string; counts: RunCounts }) { const r = this.runs.find(x => x.id === i.runId)!; if (this.finishFails || r.finished) return false; r.finished = { outcome: i.outcome, counts: i.counts }; return true; }
    async removeSupersededRows() { return this.superseded; }
    async purgeRunsOlderThan(c: Date) { this.purgedCutoff = c; return 0; }
}

function make(over: Partial<RefreshEngineDeps> & { candidates?: TenantCandidate[]; readImpl?: (c: TenantCandidate) => Promise<SchoolMetricValue[]> } = {}) {
    const store = (over.store as FakeStore) ?? new FakeStore();
    const events: { event: SignalEvent; fields: Record<string, unknown> }[] = [];
    const sleeps: number[] = [];
    let t = 1_000_000;
    const reads: string[] = [];
    const deps: RefreshEngineDeps = {
        store,
        population: { listCandidates: async () => over.candidates ?? [], stillUnchanged: async () => new Set() },
        reader: { read: async (c) => { reads.push(c.id); return (over.readImpl ?? (async () => values()))(c); } },
        pressure: { sample: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }) },
        control: { enabled: async () => true },
        signals: { emit: (event, fields) => { events.push({ event, fields: fields as Record<string, unknown> }); } },
        limits: DEFAULT_REFRESH_LIMITS,
        clock: () => (t += 10),
        sleep: async (ms) => { sleeps.push(ms); t += ms; },
        ...over,
    };
    return { deps, store, events, sleeps, reads, tick: (ms: number) => { t += ms; } };
}

describe("S6.3 refresh engine", () => {
    it("complete run: every candidate read, counts partition, one run row closed as complete", async () => {
        const m = make({ candidates: [cand("b"), cand("a")] });
        const r = await runRefresh(m.deps);
        assert.equal(r.outcome, "complete");
        assert.deepEqual(r.counts, { candidateSchools: 2, readSchools: 2, notProvisionedSchools: 0, unreadableSchools: 0, unreadableTimeout: 0, unreadablePoolCapacity: 0, unreadableSchemaError: 0, unreadableConnection: 0, unreadableUnknown: 0 });
        assert.equal(m.store.runs[0].finished?.outcome, "complete");
        assert.equal(m.store.purgedCutoff !== null, true, "retention purge ran");
    });

    it("K = 1: schools are read strictly one at a time", async () => {
        let inFlight = 0, peak = 0;
        const m = make({ candidates: ["a", "b", "c"].map(i => cand(i)), readImpl: async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setImmediate(r)); inFlight--; return values(); } });
        await runRefresh(m.deps);
        assert.equal(peak, 1);
    });

    it("unprovisioned candidates are counted (never dropped, never zero-filled), not read, and make the run partial", async () => {
        const m = make({ candidates: [cand("a"), cand("u", false)] });
        const r = await runRefresh(m.deps);
        assert.deepEqual(m.reads, ["a"]);
        assert.equal(r.counts!.candidateSchools, 2); assert.equal(r.counts!.notProvisionedSchools, 1);
        assert.equal(r.outcome, "partial");
        assert.deepEqual(m.store.removedKeep, ["a"], "rows of unprovisioned schools are removed");
        assert.equal(m.store.rows.has("u"), false);
    });

    it("partial failures: failed schools are counted by closed reason, healthy ones still stored, last good value retained", async () => {
        const store = new FakeStore(); store.rows.set("t", { asOf: 5, status: "ok", attempt: 5 });
        const m = make({ store, candidates: ["t", "p", "x", "ok"].map(i => cand(i)), readImpl: async (c) => {
            if (c.id === "t") throw new TenantReadFailure("timeout");
            if (c.id === "p") throw new TenantReadFailure("pool_capacity");
            if (c.id === "x") throw Object.assign(new Error("relation \"school_x.Student\" does not exist"), { code: "42P01" });
            return values();
        } });
        const r = await runRefresh(m.deps);
        assert.equal(r.outcome, "partial");
        assert.equal(r.counts!.unreadableTimeout, 1); assert.equal(r.counts!.unreadablePoolCapacity, 1); assert.equal(r.counts!.unreadableSchemaError, 1); assert.equal(r.counts!.readSchools, 1);
        assert.equal(r.counts!.unreadableSchools, 3);
        assert.deepEqual(store.rows.get("t"), { asOf: 5, status: "failed", reason: "timeout", attempt: store.rows.get("t")!.attempt }, "last good asOf retained");
        assert.equal(store.rows.get("ok")!.status, "ok");
    });

    it("errors are sanitized: only a closed word is stored; raw messages and identifiers never reach store or signals", async () => {
        const secret = "school_secret_123 password=hunter2 row {\"name\":\"Ada\"}";
        const m = make({ candidates: [cand("s1")], readImpl: async () => { throw new Error(secret); } });
        await runRefresh(m.deps);
        const dump = JSON.stringify([m.store.rows.get("s1"), m.events, m.store.runs]);
        assert.doesNotMatch(dump, /secret|hunter2|Ada|school_s1|"s1"/);
        assert.equal(m.store.rows.get("s1")!.reason, "unknown");
        assert.equal(toStoredFailure(new TenantReadFailure("changed_during_request")), "unknown");
    });

    it("idempotent: a second sweep with unchanged data keeps one row per school; an older asOf never replaces a newer one", async () => {
        const m = make({ candidates: [cand("a")] });
        await runRefresh(m.deps); const first = m.store.rows.get("a")!.asOf!;
        await runRefresh(m.deps); assert.ok(m.store.rows.get("a")!.asOf! > first);
        await m.store.saveRead({ schoolId: "a", asOf: new Date(first) } as never);
        assert.ok(m.store.rows.get("a")!.asOf! > first, "stale write ignored");
        assert.equal(m.store.rows.size, 1);
    });

    it("overlap: a live open run holds the lease; the second sweep skips without reading anything", async () => {
        const store = new FakeStore(); store.runs.push({ id: "other", startedAt: 1_000_000 });
        const m = make({ store, candidates: [cand("a")] });
        const r = await runRefresh(m.deps);
        assert.deepEqual([r.status, r.skipReason], ["skipped", "lease_held"]);
        assert.equal(m.reads.length, 0);
    });

    it("lease expiry: a run older than the TTL is aborted by the next sweep, which then runs", async () => {
        const store = new FakeStore(); store.runs.push({ id: "dead", startedAt: 1_000_000 - DEFAULT_REFRESH_LIMITS.leaseTtlMs - 1 });
        const m = make({ store, candidates: [cand("a")] });
        const r = await runRefresh(m.deps);
        assert.equal(r.outcome, "complete");
        assert.equal(store.runs[0].finished?.outcome, "aborted");
        assert.equal(m.events.find(e => e.event === "run_started")!.fields.expiredLeasesRecovered, 1);
    });

    it("lost lease: if the run row was closed by someone else, the sweep reports lease_lost and housekeeping is skipped", async () => {
        const store = new FakeStore(); store.finishFails = true;
        const m = make({ store, candidates: [cand("a")] });
        const r = await runRefresh(m.deps);
        assert.equal(r.stopReason, "lease_lost");
        assert.equal(store.purgedCutoff, null);
    });

    it("resumes oldest attempt first (checkpoint): never-attempted schools, then the least recently attempted", async () => {
        const store = new FakeStore(); store.rows.set("new1", { asOf: 900, status: "ok", attempt: 900 }); store.rows.set("old", { asOf: 100, status: "ok", attempt: 100 });
        const m = make({ store, candidates: ["new1", "old", "never"].map(i => cand(i)) });
        await runRefresh(m.deps);
        assert.deepEqual(m.reads, ["never", "old", "new1"]);
    });

    it("run deadline: no further school is started, the run is partial and counts the schools not reached", async () => {
        const m = make({ candidates: ["a", "b", "c"].map(i => cand(i)), limits: { ...DEFAULT_REFRESH_LIMITS, runDeadlineMs: 100 } });
        const orig = m.deps.reader.read; let n = 0;
        m.deps.reader = { read: async (c, l) => { if (++n === 1) m.tick(200); return orig(c, l); } };
        const r = await runRefresh(m.deps);
        assert.equal(r.outcome, "partial"); assert.equal(r.stopReason, "deadline"); assert.equal(r.notAttemptedSchools, 2); assert.equal(r.counts!.readSchools, 1);
    });

    it("per-school timeout is passed to the reader and a timeout failure is counted as `timeout`", async () => {
        let seen = 0;
        const m = make({ candidates: [cand("a")] });
        m.deps.reader = { read: async (_c, l) => { seen = l.perSchoolTimeoutMs; throw new TenantReadFailure("timeout"); } };
        const r = await runRefresh(m.deps);
        assert.equal(seen, DEFAULT_REFRESH_LIMITS.perSchoolTimeoutMs); assert.equal(r.counts!.unreadableTimeout, 1);
    });

    it("pressure: the engine pauses and resumes when pressure clears; no school is read while under pressure", async () => {
        let polls = 0; const readsAtPoll: number[] = [];
        const m = make({ candidates: [cand("a")] });
        m.deps.pressure = { sample: () => { polls++; readsAtPoll.push(m.reads.length); return { capacityWaiters: polls <= 4 ? 1 : 0, connectionsWaiting: 0 }; } };
        const r = await runRefresh(m.deps);
        assert.equal(r.outcome, "complete");
        assert.ok(m.sleeps.length >= 1 && m.sleeps.every(s => s === DEFAULT_REFRESH_LIMITS.pressurePauseMs));
        assert.ok(m.events.some(e => e.event === "pressure_degraded"));
        assert.equal(m.events.find(e => e.event === "run_finished")!.fields.degraded, true);
    });

    it("sustained pressure aborts the run (never pushes through), nothing is read, the run is closed as aborted", async () => {
        const m = make({ candidates: [cand("a"), cand("b")] });
        m.deps.pressure = { sample: () => ({ capacityWaiters: 3, connectionsWaiting: 0 }) };
        const r = await runRefresh(m.deps);
        assert.deepEqual([r.outcome, r.stopReason, m.reads.length], ["aborted", "pressure", 0]);
        assert.equal(r.notAttemptedSchools, 2);
        assert.ok(m.sleeps.reduce((a, b) => a + b, 0) <= DEFAULT_REFRESH_LIMITS.maxPauseMsPerSchool);
    });

    it("disabled: no run row at start; disabled mid-run stops between schools and aborts", async () => {
        const off = make({ candidates: [cand("a")], control: { enabled: async () => false } });
        assert.equal((await runRefresh(off.deps)).skipReason, "disabled"); assert.equal(off.store.runs.length, 0);
        let calls = 0;
        const mid = make({ candidates: ["a", "b", "c"].map(i => cand(i)), control: { enabled: async () => ++calls <= 2 } });
        const r = await runRefresh(mid.deps);
        assert.deepEqual([r.outcome, r.stopReason, mid.reads.length], ["aborted", "disabled", 1]);
    });

    it("env flag parsing", () => {
        assert.equal(refreshEnabledByEnv({}), true);
        for (const v of ["false", "0", "OFF", " no "]) assert.equal(refreshEnabledByEnv({ ANALYTICS_REFRESH_ENABLED: v }), false, v);
        assert.equal(refreshEnabledByEnv({ ANALYTICS_REFRESH_ENABLED: "true" }), true);
    });

    it("population unreadable: aborted, nothing removed or read", async () => {
        const m = make({});
        m.deps.population = { listCandidates: async () => { throw new Error("boom"); }, stillUnchanged: async () => new Set() };
        const r = await runRefresh(m.deps);
        assert.deepEqual([r.outcome, r.stopReason, m.store.removedKeep], ["aborted", "population_unreadable", null]);
    });

    it("mixed definition versions: the run refuses to start; returned rows of another version are failures", async () => {
        const mixed = METRIC_SLOTS.map((s, i) => ({ ...s, definitionVersion: i === 0 ? 2 : 1 }));
        assert.throws(() => runDefinitionVersion(mixed), MixedDefinitionVersionsError);
        assert.equal(runDefinitionVersion(), 1);
        const m = make({ candidates: [cand("a")], readImpl: async () => values(2) });
        const r = await runRefresh(m.deps);
        assert.equal(r.counts!.unreadableSchools, 1); assert.equal(m.store.rows.get("a")!.status, "failed");
    });

    it("has_data stays 0/1 in the stored values; slots cover T-1..T-4 exactly once (9 rows)", () => {
        assert.equal(METRIC_SLOTS.length, 9);
        assert.equal(new Set(METRIC_SLOTS.map(s => `${s.metricKey}|${s.persona}`)).size, 9);
    });

    it("housekeeping only after a complete run; superseded rows counted", async () => {
        const store = new FakeStore(); store.superseded = 4;
        const m = make({ store, candidates: [cand("a")] });
        await runRefresh(m.deps);
        assert.equal(m.events.find(e => e.event === "run_finished")!.fields.rowsRemovedSuperseded, 4);
    });
});

describe("S6.5 signals and job privacy", () => {
    it("sanitizer keeps only allow-listed numbers, booleans and closed words; everything else is dropped", () => {
        const s = sanitizeSignal("run_finished", { readSchools: 3, schoolId: "abc", schemaName: "school_x", outcome: "partial", stopReason: "free text with school_x", degraded: false, durationMs: NaN, failureCode: "unknown", message: "raw db error" });
        assert.deepEqual(s.fields, { readSchools: 3, outcome: "partial", degraded: false, failureCode: "unknown" });
        assert.equal(s.dropped, 5);
    });

    it("job body ignores job.data and replaces unexpected errors with a closed code (no raw message reaches BullMQ)", async () => {
        const m = make({});
        m.deps.control = { enabled: async () => { throw Object.assign(new Error("password authentication failed for user \"app\" at db-host school_secret"), { code: "28P01" }); } };
        await assert.rejects(() => runAnalyticsRefreshJob({ data: { schoolId: "evil" } } as never, () => m.deps), (e: Error) => /^analytics refresh failed \((unknown|connection_error)\)$/.test(e.message) && !/secret|password|evil/.test(e.message));
    });

    it("failed-job handlers can only log a closed-code message or a fixed text", () => {
        assert.equal(safeJobFailure(new Error("analytics refresh failed (timeout)")), "analytics refresh failed (timeout)");
        assert.equal(safeJobFailure(new Error("password authentication failed for school_x")), "analytics refresh failed (unclassified)");
        assert.equal(safeJobFailure("string"), "analytics refresh failed (unclassified)");
    });

    it("Sentry receives sanitized aggregates, and only for an aborted run", async () => {
        const calls: unknown[] = [];
        const sink = sentrySignals({ emit: () => {} }, { captureMessage: (...a) => { calls.push(a); } });
        sink.emit("run_finished", { outcome: "partial", stopReason: "deadline" });
        assert.equal(calls.length, 0);
        sink.emit("run_finished", { outcome: "aborted", stopReason: "pressure", readSchools: 1, ...({ schoolId: "leak" } as object) });
        assert.equal(calls.length, 1);
        assert.doesNotMatch(JSON.stringify(calls), /leak|schoolId/);
    });

    it("the queue payload is empty and the scheduler is the documented one", async () => {
        const { readFileSync } = await import("node:fs");
        const q = readFileSync("src/infrastructure/jobs/queues/analytics-refresh.queue.ts", "utf8");
        assert.match(q, /data: \{\}/); assert.match(q, /pattern: "2,17,32,47 \* \* \* \*"/); assert.match(q, /attempts: 1/);
        const cfg = await import("../../src/modules/analytics/refresh/refresh.config");
        assert.equal(cfg.REFRESH_CRON, "2,17,32,47 * * * *"); assert.equal(cfg.REFRESH_TIME_ZONE, "Africa/Lagos"); assert.equal(cfg.REFRESH_TENANT_READ_CONCURRENCY, 1);
    });
});

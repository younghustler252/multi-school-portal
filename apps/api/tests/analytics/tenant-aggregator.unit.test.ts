/* TenantAggregator (R5.2.2 / S2): correctness of coverage, failure, concurrency and leak rules with fake tenant sources. No database.
   Run: tsx --import ./tests/setup/env.ts --test tests/analytics/tenant-aggregator.unit.test.ts
   Performance (D15) is NOT tested here: that is the evidence harness's job. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TenantAggregator, resolveConcurrencyLimit, validateAggregate } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregator";
import { TenantAggregationUnavailableError } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";
import { UNREADABLE_REASONS, type TenantAggregationResult, type UnreadableReason } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";
import { AppError } from "../../src/shared/errors/domain.errors";
import { FakePopulation, FakeRunner, RecordingLog, SPEC, candidate, fixedPressure, prng, schemaOf, schoolId, type Outcome } from "./tenant-aggregation.helpers";

type Res = TenantAggregationResult<"students" | "staff">;

const make = (pop: FakePopulation, runner: FakeRunner, over: { max?: number; k?: number; school?: number; deadline?: number; pressure?: ReturnType<typeof fixedPressure>; log?: RecordingLog } = {}) =>
    new TenantAggregator({
        population: pop, runner, log: over.log ?? new RecordingLog(),
        pressure: over.pressure ?? fixedPressure(over.max ?? 10),
        config: { maxConcurrency: over.k ?? 5, perSchoolTimeoutMs: over.school ?? 2_000, requestDeadlineMs: over.deadline ?? 5_000 },
    });

const invariants = (r: Res) => {
    const c = r.coverage;
    assert.equal(c.candidateSchools, c.readSchools + c.unreadableSchools + c.notProvisionedSchools, "candidate = read + unreadable + notProvisioned");
    assert.equal(c.complete, c.readSchools === c.candidateSchools, "complete <=> read = candidate");
    assert.equal(r.total === null, !c.complete, "total is non-null only when complete");
    assert.equal(Object.values(c.unreadableByReason).reduce((a, b) => a + b, 0), c.unreadableSchools, "reasons partition the unreadable schools");
    assert.deepEqual(Object.keys(c.unreadableByReason).sort(), [...UNREADABLE_REASONS].sort(), "closed vocabulary");
    if (r.total) assert.deepEqual(r.total, r.observed);
};

const ok = (n: number): Outcome => ({ ok: { students: n, staff: n * 2 } });

describe("TenantAggregator: coverage and totals", () => {
    it("all schools read: complete, total = sum, in stable id order", async () => {
        const pop = new FakePopulation([3, 1, 2].map(i => candidate(i)));
        const r = await make(pop, new FakeRunner(c => ok(Number(c.id.slice(7, 11))))).aggregate(SPEC());
        invariants(r);
        assert.equal(r.coverage.complete, true);
        assert.deepEqual(r.total, { students: 6, staff: 12 });
        assert.equal(pop.listCalls, 1, "population fixed once");
    });

    it("an empty population is a complete zero, not an error", async () => {
        const r = await make(new FakePopulation([]), new FakeRunner(() => ok(1))).aggregate(SPEC());
        invariants(r);
        assert.equal(r.coverage.complete, true);
        assert.deepEqual(r.total, { students: 0, staff: 0 });
        assert.equal(r.coverage.candidateSchools, 0);
    });

    it("mixed success and failure: incomplete, total null, observed = sum of the schools that WERE read, reasons counted", async () => {
        const fail: Record<number, UnreadableReason> = { 2: "schema_error", 4: "pool_capacity" };
        const pop = new FakePopulation([1, 2, 3, 4, 5].map(i => candidate(i)));
        const runner = new FakeRunner(c => { const i = Number(c.id.slice(7, 11)); return fail[i] ? { fail: fail[i] } : ok(i); });
        const r = await make(pop, runner).aggregate(SPEC());
        invariants(r);
        assert.equal(r.coverage.complete, false);
        assert.equal(r.total, null);
        assert.deepEqual(r.observed, { students: 1 + 3 + 5, staff: 2 * (1 + 3 + 5) });
        assert.equal(r.coverage.unreadableByReason.schema_error, 1);
        assert.equal(r.coverage.unreadableByReason.pool_capacity, 1);
        assert.equal(r.coverage.readSchools, 3);
    });

    it("unprovisioned schools are counted, never queried, and make the result incomplete", async () => {
        const pop = new FakePopulation([candidate(1), candidate(2, false), candidate(3), candidate(4, false)]);
        const runner = new FakeRunner(() => ok(1));
        const r = await make(pop, runner).aggregate(SPEC());
        invariants(r);
        assert.equal(r.coverage.notProvisionedSchools, 2);
        assert.equal(r.coverage.complete, false);
        assert.equal(r.total, null);
        assert.deepEqual(runner.started.sort(), [schoolId(1), schoolId(3)], "only provisioned schools were queried");
    });

    it("candidates exist but none is eligible (all unprovisioned): 200-style result, incomplete, null total, NOT an error", async () => {
        const r = await make(new FakePopulation([candidate(1, false), candidate(2, false)]), new FakeRunner(() => ok(1))).aggregate(SPEC());
        invariants(r);
        assert.equal(r.coverage.candidateSchools, 2);
        assert.equal(r.coverage.readSchools, 0);
        assert.equal(r.coverage.notProvisionedSchools, 2);
        assert.equal(r.coverage.complete, false);
        assert.equal(r.total, null);
        assert.deepEqual(r.observed, { students: 0, staff: 0 });
    });

    it("every eligible school unreadable: TENANT_AGGREGATION_UNAVAILABLE, 503, with Retry-After seconds, counts only", async () => {
        const pop = new FakePopulation([candidate(1), candidate(2), candidate(3, false)]);
        const runner = new FakeRunner(() => ({ fail: "connection_error" }));
        await assert.rejects(make(pop, runner).aggregate(SPEC()), (e: unknown) => {
            assert.ok(e instanceof TenantAggregationUnavailableError && e instanceof AppError);
            assert.equal(e.statusCode, 503);
            assert.equal(e.code, "TENANT_AGGREGATION_UNAVAILABLE");
            assert.ok(e.retryAfterSeconds > 0);
            assert.deepEqual((e.details as any).unreadableByReason.connection_error, 2);
            assert.equal((e.details as any).notProvisionedSchools, 1);
            assert.doesNotMatch(JSON.stringify({ m: e.message, d: e.details }), /SECRET|school_secret/);
            return true;
        });
    });

    it("some schools unprovisioned and every eligible one failing is still a 503 (eligible schools existed)", async () => {
        const pop = new FakePopulation([candidate(1), candidate(2, false)]);
        await assert.rejects(make(pop, new FakeRunner(() => ({ fail: "timeout" }))).aggregate(SPEC()), TenantAggregationUnavailableError);
    });

    it("a school outside the population never affects completeness (it simply is not a candidate)", async () => {
        const r = await make(new FakePopulation([candidate(1), candidate(2)]), new FakeRunner(() => ok(1))).aggregate(SPEC());
        assert.equal(r.coverage.complete, true);
    });
});

describe("TenantAggregator: stuck school and deadline (database-side timeout is what ends a slow read)", () => {
    it("one stuck school ends at the per-school budget as `timeout`; the others are read; the request is not held up for long", async () => {
        const pop = new FakePopulation([1, 2, 3, 4, 5].map(i => candidate(i)));
        const runner = new FakeRunner(c => c.id === schoolId(3) ? { hangUntilTimeout: true } : ok(1));
        const t0 = Date.now();
        const r = await make(pop, runner, { k: 2, max: 10, school: 40, deadline: 2_000 }).aggregate(SPEC());
        invariants(r);
        assert.ok(Date.now() - t0 < 1_000);
        assert.equal(r.coverage.unreadableByReason.timeout, 1);
        assert.equal(r.coverage.readSchools, 4);
        assert.equal(r.total, null);
        assert.deepEqual(r.observed, { students: 4, staff: 8 });
    });

    it("the whole-request deadline stops STARTING schools: the rest are `timeout`, and they were never queried", async () => {
        const pop = new FakePopulation([1, 2, 3, 4, 5, 6].map(i => candidate(i)));
        const runner = new FakeRunner(() => ({ delayMs: 40, ok: { students: 1, staff: 1 } }));
        const r = await make(pop, runner, { k: 1, max: 10, deadline: 60 }).aggregate(SPEC());
        invariants(r);
        assert.equal(r.diagnostics.deadlineReached, true);
        assert.ok(runner.started.length < 6, "later schools were never started");
        assert.equal(r.coverage.unreadableByReason.timeout, 6 - runner.started.length);
        assert.equal(r.coverage.readSchools, runner.started.length);
        assert.equal(r.total, null);
    });

    it("every read is handed a deadline and a per-school budget it must honour", async () => {
        const runner = new FakeRunner(() => ok(1));
        const before = Date.now();
        await make(new FakePopulation([candidate(1)]), runner, { school: 1234, deadline: 4321 }).aggregate(SPEC());
        assert.equal(runner.limitsSeen[0].perSchoolTimeoutMs, 1234);
        assert.ok(runner.limitsSeen[0].deadlineAt >= before + 4321 && runner.limitsSeen[0].deadlineAt <= Date.now() + 4321);
    });
});

describe("TenantAggregator: changed during the request, no retry, no mutation of the population", () => {
    it("a school released/deprovisioned after the population was fixed stays a candidate and is `changed_during_request`; a still-valid broken school stays `schema_error`", async () => {
        const pop = new FakePopulation([1, 2, 3].map(i => candidate(i)), new Set([schoolId(2)]));
        const runner = new FakeRunner(c => c.id === schoolId(1) ? ok(1) : { fail: "schema_error" });
        const r = await make(pop, runner).aggregate(SPEC());
        invariants(r);
        assert.equal(r.coverage.candidateSchools, 3);
        assert.equal(r.coverage.unreadableByReason.changed_during_request, 1);
        assert.equal(r.coverage.unreadableByReason.schema_error, 1);
        assert.equal(r.coverage.complete, false);
    });

    it("timeout and pool_capacity are never rewritten by the re-check (they describe load, not change)", async () => {
        const pop = new FakePopulation([1, 2, 3].map(i => candidate(i)), new Set([schoolId(2), schoolId(3)]));
        const runner = new FakeRunner(c => c.id === schoolId(1) ? ok(1) : { fail: c.id === schoolId(2) ? "timeout" : "pool_capacity" });
        const r = await make(pop, runner).aggregate(SPEC());
        assert.equal(r.coverage.unreadableByReason.changed_during_request, 0);
        assert.equal(r.coverage.unreadableByReason.timeout, 1);
        assert.equal(r.coverage.unreadableByReason.pool_capacity, 1);
    });

    it("if the re-check itself fails the original reasons are kept (no invented cause)", async () => {
        const pop = new FakePopulation([1, 2].map(i => candidate(i)), new Set(), true);
        const runner = new FakeRunner(c => c.id === schoolId(1) ? ok(1) : { fail: "schema_error" });
        const r = await make(pop, runner).aggregate(SPEC());
        assert.equal(r.coverage.unreadableByReason.schema_error, 1);
        assert.equal(pop.recheckCalls, 1);
    });

    it("no retry within a request: every failing school is read exactly once", async () => {
        const runner = new FakeRunner(c => c.id === schoolId(2) ? { fail: "timeout" } : ok(1));
        await make(new FakePopulation([1, 2, 3].map(i => candidate(i))), runner).aggregate(SPEC());
        assert.equal(runner.started.filter(id => id === schoolId(2)).length, 1);
        assert.equal(runner.started.length, 3);
    });

    it("the population is fixed once: a school added while the request runs is not read and not counted", async () => {
        const pop = new FakePopulation([1, 2].map(i => candidate(i)));
        const runner = new FakeRunner(() => { pop.candidates.push(candidate(99)); return ok(1); });
        const r = await make(pop, runner).aggregate(SPEC());
        assert.equal(r.coverage.candidateSchools, 2);
        assert.ok(!runner.started.includes(schoolId(99)));
    });

    it("duplicate ids from the source collapse, so the invariant cannot be broken by a bad source", async () => {
        const r = await make(new FakePopulation([candidate(1), candidate(1), candidate(2)]), new FakeRunner(() => ok(1))).aggregate(SPEC());
        invariants(r);
        assert.equal(r.coverage.candidateSchools, 2);
    });
});

describe("TenantAggregator: concurrency gate, ordering and pool pressure", () => {
    it("K = min(requested, floor(maxTenantPools / 2)); a requested value below 1 is raised to 1", () => {
        assert.equal(resolveConcurrencyLimit(99, 10), 5);
        assert.equal(resolveConcurrencyLimit(3, 10), 3);
        assert.equal(resolveConcurrencyLimit(2, 7), 2);
        assert.equal(resolveConcurrencyLimit(9, 7), 3);
        assert.equal(resolveConcurrencyLimit(3, 2), 1);
        assert.equal(resolveConcurrencyLimit(0, 10), 1);
        assert.equal(resolveConcurrencyLimit(Number.NaN, 10), 2, "NaN falls back to the default");
    });

    it("FAILS CLOSED when the hard ceiling floor(maxTenantPools / 2) is below 1: it never rounds K up past the ceiling", () => {
        for (const pools of [1, 0, -3, 1.5, Number.NaN]) assert.throws(() => resolveConcurrencyLimit(4, pools), /maxTenantPools >= 2/, String(pools));
    });

    it("an aggregator cannot even be built on a process with maxTenantPools = 1, and never reads the population", () => {
        const pop = new FakePopulation([candidate(1)]);
        assert.throws(() => make(pop, new FakeRunner(() => ok(1)), { max: 1 }), /maxTenantPools >= 2/);
        assert.equal(pop.listCalls, 0);
        assert.doesNotThrow(() => make(pop, new FakeRunner(() => ok(1)), { max: 2 }));
    });

    for (const [requested, pools, expected] of [[99, 10, 5], [3, 10, 3], [99, 6, 3], [99, 3, 1], [5, 2, 1]] as const) {
        it(`peak concurrency never exceeds K (requested ${requested}, maxTenantPools ${pools} => K ${expected})`, async () => {
            const runner = new FakeRunner(() => ({ delayMs: 8, ok: { students: 1, staff: 1 } }));
            const r = await make(new FakePopulation(Array.from({ length: 20 }, (_, i) => candidate(i + 1))), runner, { k: requested, max: pools }).aggregate(SPEC());
            assert.equal(r.diagnostics.concurrencyLimit, expected);
            assert.ok(runner.peak <= expected, `runner saw ${runner.peak} at once`);
            assert.equal(r.diagnostics.peakConcurrent, runner.peak);
            assert.equal(runner.peak, expected, "the gate is actually used (all 20 schools are queued at once)");
        });
    }

    it("schools are started in stable id order, whatever order the source returns them in", async () => {
        const shuffled = [7, 2, 9, 1, 5, 3, 8, 4, 6].map(i => candidate(i));
        const runner = new FakeRunner(() => ok(1));
        await make(new FakePopulation(shuffled), runner, { k: 3, max: 10 }).aggregate(SPEC());
        assert.deepEqual(runner.started, [1, 2, 3, 4, 5, 6, 7, 8, 9].map(schoolId));
    });

    it("pool pressure for the whole request: one school at a time", async () => {
        const runner = new FakeRunner(() => ({ delayMs: 10, ok: { students: 1, staff: 1 } }));
        const pressure = fixedPressure(10, () => ({ capacityWaiters: 1, connectionsWaiting: 0 }));
        const r = await make(new FakePopulation(Array.from({ length: 6 }, (_, i) => candidate(i + 1))), runner, { k: 5, pressure }).aggregate(SPEC());
        assert.equal(runner.peak, 1);
        assert.equal(r.diagnostics.pressureLimitedLaunches, 6);
        assert.equal(r.coverage.complete, true, "pressure slows the request down; it does not lose schools");
    });

    it("waiting connections inside open pools count as pressure too", async () => {
        const runner = new FakeRunner(() => ({ delayMs: 5, ok: { students: 1, staff: 1 } }));
        const pressure = fixedPressure(10, () => ({ capacityWaiters: 0, connectionsWaiting: 2 }));
        await make(new FakePopulation(Array.from({ length: 5 }, (_, i) => candidate(i + 1))), runner, { k: 5, pressure }).aggregate(SPEC());
        assert.equal(runner.peak, 1);
    });

    it("pressure that appears mid-request drops the gate to one; when it clears the gate recovers to K", async () => {
        const runner = new FakeRunner(() => ({ delayMs: 10, ok: { students: 1, staff: 1 } }));
        const pressure = fixedPressure(10, () => ({ capacityWaiters: runner.started.length >= 2 && runner.started.length < 5 ? 1 : 0, connectionsWaiting: 0 }));
        await make(new FakePopulation(Array.from({ length: 9 }, (_, i) => candidate(i + 1))), runner, { k: 4, pressure }).aggregate(SPEC());
        assert.deepEqual(runner.inflightAtStart.slice(0, 2), [1, 2], "before pressure: concurrent");
        assert.deepEqual(runner.inflightAtStart.slice(2, 5), [1, 1, 1], "under pressure: each school starts alone");
        assert.ok(Math.max(...runner.inflightAtStart.slice(5)) > 1, "after pressure clears the gate is K again");
        assert.ok(runner.peak <= 4);
    });
});

describe("TenantAggregator: nothing identifying ever leaves", () => {
    it("returned objects (and the 503 error) contain no school id, schema name, row or personal value; the server log does get the failed id", async () => {
        const log = new RecordingLog();
        const pop = new FakePopulation([1, 2, 3, 4].map(i => candidate(i)));
        const runner = new FakeRunner(c => c.id === schoolId(2) ? { fail: "schema_error" } : c.id === schoolId(3) ? { bad: { students: 5, staff: 1, email: "kemi@example.com" } } : ok(1));
        const r = await make(pop, runner, { log }).aggregate(SPEC());
        const wire = JSON.stringify(r);
        assert.doesNotMatch(wire, /SECRET|school_secret|sch-id|kemi@example\.com|email/);
        assert.deepEqual(Object.keys(r).sort(), ["coverage", "diagnostics", "observed", "total"]);
        assert.deepEqual(Object.keys(r.coverage).sort(), ["candidateSchools", "complete", "notProvisionedSchools", "readSchools", "unreadableByReason", "unreadableSchools"]);
        assert.deepEqual(Object.keys(r.diagnostics).sort(), ["concurrencyLimit", "deadlineReached", "elapsedMs", "peakConcurrent", "pressureLimitedLaunches"]);
        assert.deepEqual(log.unreadable.map(u => u.schoolId).sort(), [schoolId(2), schoolId(3)], "failed ids appear in the protected server log only");
        assert.doesNotMatch(JSON.stringify(log.summaries), /SECRET|school_secret|sch-id/, "the summary line holds counts only");
    });

    it("a school returning anything but exactly the declared numbers is an unreadable school (reason unknown); its values never reach a total", () => {
        const keys = ["students", "staff"] as const;
        assert.deepEqual(validateAggregate({ students: 1, staff: 2 }, keys), { students: 1, staff: 2 });
        for (const bad of [null, undefined, [], "x", { students: 1 }, { students: 1, staff: "2" }, { students: Number.NaN, staff: 1 }, { students: Infinity, staff: 1 }, { students: 1, staff: 1, name: "x" }])
            assert.equal(validateAggregate(bad, keys), null, JSON.stringify(bad));
    });

    it("an invalid answer from one school is counted as unknown and does not disturb the sums of the others", async () => {
        const runner = new FakeRunner(c => c.id === schoolId(2) ? { bad: { students: 1_000_000, staff: 1_000_000, x: 1 } } : ok(1));
        const r = await make(new FakePopulation([1, 2, 3].map(i => candidate(i))), runner).aggregate(SPEC());
        assert.deepEqual(r.observed, { students: 2, staff: 4 });
        assert.equal(r.coverage.unreadableByReason.unknown, 1);
    });

    it("a runner that throws a plain Error (not a TenantReadFailure) is `unknown`", async () => {
        const runner = { read: async () => { throw new Error("boom: school_secret_0001"); } } as any;
        await assert.rejects(make(new FakePopulation([candidate(1), candidate(2)]), runner).aggregate(SPEC()), (e: any) => {
            assert.equal(e.details.unreadableByReason.unknown, 2);
            assert.doesNotMatch(JSON.stringify({ m: e.message, d: e.details }), /school_secret|boom/);
            return true;
        });
    });

    it("rejects invalid settings instead of running with a silent default", () => {
        const base = { population: new FakePopulation([]), runner: new FakeRunner(() => ok(1)), pressure: fixedPressure(10) };
        for (const config of [{ maxConcurrency: 0 }, { perSchoolTimeoutMs: 0 }, { requestDeadlineMs: -1 }, { perSchoolTimeoutMs: 1.5 }])
            assert.throws(() => new TenantAggregator({ ...base, config }), /must be a whole number of at least 1/);
    });
});

describe("TenantAggregator: generated coverage mixes (property-style, seeded so a failure is repeatable)", () => {
    const reasons = [...UNREADABLE_REASONS];
    for (let seed = 1; seed <= 150; seed++) {
        it(`seed ${seed}`, async () => {
            const rnd = prng(seed);
            const n = Math.floor(rnd() * 22);
            const cands = Array.from({ length: n }, (_, i) => candidate(i + 1, rnd() < 0.8));
            const plan = new Map<string, Outcome>(); const changed = new Set<string>();
            for (const c of cands) {
                const x = rnd();
                plan.set(c.id, x < 0.6 ? ok(1 + Math.floor(rnd() * 9)) : x < 0.65 ? { bad: { students: "nope" } } : { fail: reasons[Math.floor(rnd() * reasons.length)] });
                if (rnd() < 0.4) changed.add(c.id);
            }
            const shuffled = [...cands].sort(() => rnd() - 0.5);
            const runner = new FakeRunner(c => plan.get(c.id)!);
            const pop = new FakePopulation(shuffled, changed);

            const eligible = cands.filter(c => c.provisioned);
            const expectedRead = eligible.filter(c => "ok" in plan.get(c.id)!);
            const expected = Object.fromEntries(reasons.map(r => [r, 0])) as Record<UnreadableReason, number>;
            for (const c of eligible) {
                const o = plan.get(c.id)!;
                if ("ok" in o) continue;
                let reason: UnreadableReason = "bad" in o ? "unknown" : o.fail as UnreadableReason;
                if ((reason === "schema_error" || reason === "connection_error" || reason === "unknown") && changed.has(c.id)) reason = "changed_during_request";
                expected[reason]++;
            }

            const run = make(pop, runner, { k: 1 + Math.floor(rnd() * 6), max: 12 }).aggregate(SPEC());
            if (eligible.length > 0 && expectedRead.length === 0) { await assert.rejects(run, TenantAggregationUnavailableError); return; }
            const r = await run;
            invariants(r);
            assert.equal(r.coverage.candidateSchools, n);
            assert.equal(r.coverage.readSchools, expectedRead.length);
            assert.equal(r.coverage.notProvisionedSchools, n - eligible.length);
            assert.deepEqual(r.coverage.unreadableByReason, expected);
            assert.equal(r.observed.students, expectedRead.reduce((s, c) => s + (plan.get(c.id) as any).ok.students, 0));
            assert.equal(runner.started.length, eligible.length, "every eligible school read exactly once; unprovisioned never");
            assert.ok(runner.peak <= r.diagnostics.concurrencyLimit);
        });
    }
});

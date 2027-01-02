/* R0.6: the all-school sweep runner, gate, backpressure and settings, with controllable fakes (no database, no Redis).
   The PostgreSQL/Redis evidence is in school-sweep.db.test.ts. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SweepGate } from "../../src/infrastructure/jobs/sweep/sweep-gate";
import { runSchoolSweep, listSweepSource, SweepInterruptedError, SweepIncompleteError, MAX_PENDING_SCHOOLS, SweepSchool, SweepJob, SweepReport } from "../../src/infrastructure/jobs/sweep/school-sweep";
import { beginWorkerSweep, describeSweepFailure, willBeRetried } from "../../src/infrastructure/jobs/sweep/worker-sweep";
import { waitForRelief } from "../../src/infrastructure/jobs/sweep/sweep-pressure";
import { resolveSweepSettings, maxSweepConcurrency, DEFAULT_SWEEP_TENANT_CONCURRENCY, DEFAULT_SWEEP_PAGE_SIZE } from "../../src/infrastructure/jobs/sweep/sweep-settings";
import { TenantContext } from "../../src/infrastructure/database/prisma/tenant.context";
import { workerArithmetic } from "../helpers/worker-inventory";

const tick = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 2000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await tick(2); } assert.fail("timed out"); };
const schools = (n: number): SweepSchool[] => Array.from({ length: n }, (_, i) => ({ id: `s${String(i + 1).padStart(3, "0")}`, name: `School ${i + 1}`, schemaName: `school_${i + 1}` }));
const quiet = () => {};
/** A job whose progress really is stored, like BullMQ's. */
const fakeJob = (id = "job-1"): SweepJob & { saved: any[] } => {
    const j: any = { id, attemptsMade: 0, saved: [], progress: undefined, async updateProgress(p: object) { j.saved.push(p); j.progress = p; } };
    return j;
};
const direct = <T>(_s: SweepSchool, fn: () => Promise<T>) => fn();

describe("SweepGate", () => {
    it("never runs more than `capacity` at once, hands the slot straight to the next waiter, and frees it when work throws", async () => {
        const gate = new SweepGate(3);
        let running = 0, peak = 0;
        await Promise.all(Array.from({ length: 20 }, (_, i) => gate.run(async () => {
            running++; peak = Math.max(peak, running);
            await tick(3);
            running--;
            if (i % 5 === 0) throw new Error("boom");
        }).catch(() => undefined)));
        assert.equal(peak, 3);
        assert.deepEqual(gate.snapshot(), { capacity: 3, active: 0, waiting: 0, peak: 3 });
    });
    it("one-at-a-time fallback: lowers the limit to 1 for everyone, lets running schools finish, never exceeds the reduced limit, and gives full capacity back (and wakes the waiters) when the last owner leaves", async () => {
        const gate = new SweepGate(4);
        const a = {}, b = {};
        const releases: Array<() => void> = []; let running = 0, peak = 0;
        const start = () => gate.run(() => new Promise<void>(res => { running++; peak = Math.max(peak, running); releases.push(() => { running--; res(); }); }));
        // three schools are already running at full capacity
        const first = [start(), start(), start()]; await tick(1);
        assert.equal(running, 3); assert.equal(gate.limit, 4);
        assert.equal(gate.enterFallback(a), true); assert.equal(gate.enterFallback(a), false, "a second request from the same owner is a no-op");
        assert.equal(gate.inFallback, true); assert.equal(gate.limit, 1);
        const later = [start(), start(), start()]; await tick(1);
        assert.equal(running, 3, "nothing new starts while 3 are still running under a limit of 1");
        releases.shift()!(); releases.shift()!(); await tick(1);
        assert.equal(running, 1 + 0, "one still running: still not below the limit, so nobody new has started"); // the third original
        releases.shift()!(); await tick(1);
        assert.equal(running, 1, "now exactly one of the waiters runs");
        assert.equal(gate.enterFallback(b), true);
        gate.leaveFallback(a); await tick(1);
        assert.equal(gate.inFallback, true, "still one at a time: another sweep still holds the fallback"); assert.equal(running, 1);
        gate.leaveFallback(b); await tick(1);
        assert.equal(gate.limit, 4); assert.equal(running, 3, "full capacity is back and both remaining waiters started at once");
        while (releases.length) { releases.shift()!(); await tick(1); }
        await Promise.all([...first, ...later]);
        assert.equal(gate.snapshot().active, 0); assert.equal(gate.snapshot().waiting, 0);
        assert.ok(peak <= 4 && peak >= 3);
        gate.leaveFallback(a);   // leaving when not holding is harmless
        assert.equal(gate.limit, 4);
    });
    it("rejects a capacity that is not a whole number of at least 1", () => {
        for (const bad of [0, -1, 1.5, NaN]) assert.throws(() => new SweepGate(bad), /capacity/);
    });
});

describe("keyset pagination", () => {
    const run = async (n: number, pageSize: number) => {
        const list = schools(n); const pages: number[] = []; const seen: string[] = [];
        const source = { async findSweepPage(p: { after?: string; limit: number }) { const r = await listSweepSource(async () => list).findSweepPage(p); pages.push(r.length); return r; } };
        const report = await runSchoolSweep({ sweep: "t", source, gate: new SweepGate(2), pageSize, inSchool: direct, log: quiet, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }), runSchool: async s => { seen.push(s.id); } });
        return { report, pages, seen };
    };
    it("walks every school exactly once, page by page, never holding more than a page", async () => {
        const { report, pages, seen } = await run(7, 3);
        assert.deepEqual(pages, [3, 3, 1]);
        assert.deepEqual([...seen].sort(), schools(7).map(s => s.id));
        assert.equal(new Set(seen).size, 7);
        assert.equal(report.pages, 3); assert.equal(report.discovered, 7); assert.equal(report.completed, 7); assert.equal(report.outcome, "completed");
    });
    it("handles an empty registry and exactly one full page (the extra empty page ends the walk)", async () => {
        assert.deepEqual((await run(0, 3)).pages, [0]);
        const exact = await run(6, 3);
        assert.deepEqual(exact.pages, [3, 3, 0]); assert.equal(exact.report.completed, 6);
    });
});

describe("failure isolation and bounded concurrency", () => {
    it("one failing school and one hanging school do not stop the others: the rest finish while the hang holds a single slot", async () => {
        const list = schools(8); let release!: () => void; const hang = new Promise<void>(r => { release = r; });
        const done: string[] = []; const failures: string[] = [];
        const p = runSchoolSweep({
            sweep: "t", source: listSweepSource(async () => list), gate: new SweepGate(2), pageSize: 4, inSchool: direct, log: quiet,
            pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }),
            runSchool: async s => { if (s.id === "s002") throw new Error("schema missing"); if (s.id === "s003") await hang; done.push(s.id); },
            onFailure: async s => { failures.push(s.id); },
        });
        await tick(60);
        assert.ok(done.includes("s001") && !done.includes("s003"), "the page with the hung school is still open, the other lane keeps pulling");
        release();
        const report = await p;
        assert.deepEqual([...done].sort(), ["s001", "s003", "s004", "s005", "s006", "s007", "s008"]);
        assert.deepEqual(failures, ["s002"]);
        assert.equal(report.failed, 1); assert.equal(report.completed, 7); assert.equal(report.outcome, "incomplete"); assert.equal(report.pending, 1); assert.deepEqual(report.pendingSchoolIds, ["s002"]);
        assert.deepEqual(report.failures, [{ schoolId: "s002", error: "schema missing" }]);
    });
    it("an error while recording a failure never breaks the sweep", async () => {
        const report = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(3)), gate: new SweepGate(2), pageSize: 5, inSchool: direct, log: quiet, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }),
            runSchool: async () => { throw new Error("x"); }, onFailure: async () => { throw new Error("audit down"); } });
        assert.equal(report.failed, 3); assert.equal(report.outcome, "incomplete"); assert.equal(report.pending, 3);
    });
    it("concurrency never exceeds the gate, and TWO overlapping sweeps together never exceed it either", async () => {
        const gate = new SweepGate(3); let running = 0, peak = 0;
        const work = async () => { running++; peak = Math.max(peak, running); await tick(4); running--; };
        const sweep = (name: string, n: number) => runSchoolSweep({ sweep: name, source: listSweepSource(async () => schools(n)), gate, pageSize: 10, inSchool: direct, log: quiet, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }), runSchool: work });
        const [a, b] = await Promise.all([sweep("automation", 30), sweep("ledger", 30)]);
        assert.equal(peak, 3, "combined peak equals the gate, not 2 x the gate");
        assert.ok(a.peakConcurrent <= 3 && b.peakConcurrent <= 3);
        assert.equal(a.completed + b.completed, 60);
    });
});

describe("tenant isolation", () => {
    it("every school's work sees ONLY its own tenant context, also across awaits while other schools run at the same time, and none is left behind", async () => {
        const wrong: string[] = [];
        const report = await runSchoolSweep({
            sweep: "t", source: listSweepSource(async () => schools(24)), gate: new SweepGate(6), pageSize: 8, log: quiet, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }),   // default inSchool = real TenantContext.run
            runSchool: async s => {
                for (let i = 0; i < 4; i++) {
                    const c = TenantContext.get();
                    if (c.schoolId !== s.id || c.tenantSchema !== s.schemaName) wrong.push(`${s.id} saw ${c.schoolId}/${c.tenantSchema}`);
                    await tick(1 + (i % 3));
                }
            },
        });
        assert.deepEqual(wrong, [], "no context leaked between concurrently running schools");
        assert.equal(report.completed, 24);
        assert.throws(() => TenantContext.get(), /No tenant context/, "no tenant context is open after the sweep");
    });
    it("work that tries to use the tenant context of a school it was not given gets nothing: outside the sweep there is no context to borrow", async () => {
        await assert.rejects(async () => { TenantContext.get(); }, /./);
    });
});

describe("checkpoint, resume and interruption", () => {
    it("saves the cursor only AFTER a page finished, and a retry of the same occurrence resumes after it", async () => {
        const job = fakeJob("occ-1"); const list = schools(9); const ran: string[] = [];
        let failOn: string | undefined = "s007";
        const attempt = () => runSchoolSweep({ sweep: "ledger", source: listSweepSource(async () => list), gate: new SweepGate(1), pageSize: 3, inSchool: direct, log: quiet, job, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }),
            runSchool: async s => { ran.push(s.id); if (s.id === failOn) throw new Error("the process died here"); } });
        // attempt 1 "dies" while page 3 (s007..s009) is running: the sweep records the failed school and finishes the page; simulate a crash with an abort instead
        let stop = false;
        await assert.rejects(runSchoolSweep({ sweep: "ledger", source: listSweepSource(async () => list), gate: new SweepGate(1), pageSize: 3, inSchool: direct, log: quiet, job, shouldStop: () => stop, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }),
            runSchool: async s => { ran.push(s.id); if (s.id === "s007") stop = true; } }), SweepInterruptedError);
        assert.deepEqual(job.saved.map((p: any) => p.after), ["s003", "s006"], "the cursor moved only after pages 1 and 2 were complete");
        failOn = undefined; ran.length = 0; stop = false;
        const report = await attempt();
        assert.deepEqual(ran, ["s007", "s008", "s009"], "the retry resumed after the last finished page and replayed only the interrupted page");
        assert.equal(report.resumedAfter, "s006"); assert.equal(report.outcome, "completed");
    });
    it("a different occurrence (a new scheduler tick) starts from the beginning; progress of another sweep is ignored", async () => {
        const job = fakeJob("occ-NEW"); (job as any).progress = { sweep: "ledger", occurrenceId: "occ-OLD", after: "s005" };
        const ran: string[] = [];
        const r = await runSchoolSweep({ sweep: "ledger", source: listSweepSource(async () => schools(4)), gate: new SweepGate(2), pageSize: 10, inSchool: direct, log: quiet, job, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }), runSchool: async s => { ran.push(s.id); } });
        assert.equal(r.resumedAfter, null); assert.equal(ran.length, 4);
        (job as any).progress = { sweep: "automation", occurrenceId: "occ-NEW", after: "s003" };
        ran.length = 0;
        await runSchoolSweep({ sweep: "ledger", source: listSweepSource(async () => schools(4)), gate: new SweepGate(2), pageSize: 10, inSchool: direct, log: quiet, job, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }), runSchool: async s => { ran.push(s.id); } });
        assert.equal(ran.length, 4);
    });
    it("shutdown: running schools finish, no new school starts, the job FAILS with SweepInterruptedError (never reported complete), and the cursor stays at the last finished page", async () => {
        const job = fakeJob("occ-stop"); const started: string[] = []; let stop = false;
        const err: any = await runSchoolSweep({ sweep: "automation", source: listSweepSource(async () => schools(10)), gate: new SweepGate(2), pageSize: 4, inSchool: direct, log: quiet, job, shouldStop: () => stop, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }),
            runSchool: async s => { started.push(s.id); if (s.id === "s005") stop = true; await tick(5); } }).then(() => undefined, e => e);
        assert.ok(err instanceof SweepInterruptedError);
        assert.equal(err.report.outcome, "interrupted"); assert.equal(err.report.cursor, "s004");
        assert.ok(!started.includes("s009"), "nothing from the third page started");
        assert.deepEqual(job.saved.map((p: any) => p.after), ["s004"]);
    });
    it("if the cursor cannot be written the sweep still completes (the page is replay-safe, the cursor only saves work)", async () => {
        const job: any = { id: "occ-x", async updateProgress() { throw new Error("redis hiccup"); } };
        const r = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(5)), gate: new SweepGate(2), pageSize: 2, inSchool: direct, log: quiet, job, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }), runSchool: async () => {} });
        assert.equal(r.completed, 5);
    });
});

describe("failed schools are never skipped by the cursor (R0.6 correction)", () => {
    const calm = () => ({ capacityWaiters: 0, connectionsWaiting: 0 });
    /** One attempt of the same occurrence over `list`; `failing` is the set of school ids whose work throws in this attempt. */
    const attempt = (job: ReturnType<typeof fakeJob>, list: SweepSchool[], failing: Set<string>, ran: string[], extra: Partial<Parameters<typeof runSchoolSweep>[0]> = {}) =>
        runSchoolSweep({ sweep: "ledger", source: listSweepSource(async () => list), gate: new SweepGate(2), pageSize: 3, inSchool: direct, log: quiet, job, pressure: calm,
            runSchool: async s => { ran.push(s.id); if (failing.has(s.id)) throw new Error(`boom ${s.id}`); }, ...extra });

    it("the cursor and the failed schools are saved in ONE write: the cursor passes a failed school only together with its place in `pending`", async () => {
        const job = fakeJob("occ-f1"); const ran: string[] = [];
        const report = await attempt(job, schools(9), new Set(["s002", "s008"]), ran);
        assert.equal(report.outcome, "incomplete"); assert.equal(report.pending, 2); assert.deepEqual(report.pendingSchoolIds, ["s002", "s008"]);
        assert.deepEqual(job.saved.map((p: any) => [p.after, p.pending.map((x: any) => x.id)]), [["s003", ["s002"]], ["s006", ["s002"]], ["s009", ["s002", "s008"]]]);
        assert.deepEqual(job.saved[0].pending[0], { id: "s002", name: "School 2", schemaName: "school_2" }, "enough is stored to retry the school without asking the registry again");
    });

    it("PROPERTY: in every saved checkpoint, each school up to the cursor is either pending or succeeded (random failures, random page sizes)", async () => {
        for (let seed = 1; seed <= 25; seed++) {
            const n = 5 + (seed * 7) % 40, pageSize = 1 + (seed * 3) % 9;
            const failing = new Set(schools(n).filter((_, i) => (i * 31 + seed * 17) % 5 === 0).map(s => s.id));
            const job = fakeJob(`occ-p${seed}`); const succeeded = new Set<string>();
            await runSchoolSweep({ sweep: "x", source: listSweepSource(async () => schools(n)), gate: new SweepGate(3), pageSize, inSchool: direct, log: quiet, job, pressure: calm,
                runSchool: async s => { if (failing.has(s.id)) throw new Error("x"); succeeded.add(s.id); } });
            for (const cp of job.saved as any[]) {
                const pending = new Set(cp.pending.map((x: any) => x.id));
                for (const sc of schools(n).filter(x => x.id <= cp.after)) assert.ok(succeeded.has(sc.id) || pending.has(sc.id), `seed ${seed}: ${sc.id} is behind the cursor ${cp.after} but neither done nor pending`);
                for (const id of pending) assert.ok(failing.has(id as string) && (id as string) <= cp.after);
            }
        }
    });

    it("a retry of the same occurrence runs ONLY the pending school first, then continues after the cursor; successful schools are not run again", async () => {
        const job = fakeJob("occ-f2"); const list = schools(9);
        const first: string[] = [];
        let stop = false;
        // attempt 1: s002 fails; shutdown arrives while page 3 runs, so the cursor stays at s006
        await assert.rejects(attempt(job, list, new Set(["s002"]), first, { shouldStop: () => stop, runSchool: async s => { first.push(s.id); if (s.id === "s002") throw new Error("boom"); if (s.id === "s007") stop = true; } }), SweepInterruptedError);
        assert.equal(job.progress.after, "s006"); assert.deepEqual(job.progress.pending.map((x: any) => x.id), ["s002"]);

        const second: string[] = [];
        const report = await attempt(job, list, new Set(), second);
        assert.deepEqual(second, ["s002", "s007", "s008", "s009"], "pending school first, then only the interrupted page: s001, s003 to s006 are not replayed");
        assert.equal(report.outcome, "completed"); assert.equal(report.pending, 0); assert.equal(report.resumedPending, 1); assert.equal(report.resumedAfter, "s006");
        assert.equal(report.completed + report.failed, report.discovered, "this attempt accounts for every school it was given");
        const last = job.saved[job.saved.length - 1] as any;
        assert.deepEqual(last.pending, [], "the recovered school left the checkpoint");
    });

    it("a school that fails again stays pending and the attempt is incomplete again; nothing else is re-run", async () => {
        const job = fakeJob("occ-f3"); const list = schools(6);
        await attempt(job, list, new Set(["s004"]), []);
        const again: string[] = [];
        const r = await attempt(job, list, new Set(["s004"]), again);
        assert.deepEqual(again, ["s004"], "only the pending school ran: the walk had already finished");
        assert.equal(r.outcome, "incomplete"); assert.deepEqual(r.pendingSchoolIds, ["s004"]); assert.equal(r.resumedPending, 1); assert.equal(r.failed, 1);
        assert.deepEqual((job.progress as any).pending.map((x: any) => x.id), ["s004"]);
    });

    it("once everything is done, a further redelivery of the same job does no school work at all", async () => {
        const job = fakeJob("occ-f4"); const list = schools(6);
        await attempt(job, list, new Set(["s004"]), []);
        await attempt(job, list, new Set(), []);
        const third: string[] = [];
        const r = await attempt(job, list, new Set(), third);
        assert.deepEqual(third, []); assert.equal(r.outcome, "completed");
    });

    it("schools recovered from `pending` are recorded even when shutdown stops the attempt straight afterwards", async () => {
        const job = fakeJob("occ-f5"); const list = schools(6);
        await attempt(job, list, new Set(["s001", "s002"]), []);
        let stop = false;
        await assert.rejects(attempt(job, list, new Set(), [], { shouldStop: () => stop, gate: new SweepGate(1), runSchool: async s => { if (s.id === "s001") stop = true; } }), SweepInterruptedError);
        assert.deepEqual((job.progress as any).pending.map((x: any) => x.id), ["s002"], "s001 succeeded and is not retried again; s002 never started and stays pending");
    });

    it("a checkpoint written before this change (cursor only, no `pending`) is still read", async () => {
        const job = fakeJob("occ-old"); (job as any).progress = { sweep: "ledger", occurrenceId: "occ-old", after: "s003" };
        const ran: string[] = [];
        const r = await attempt(job, schools(6), new Set(), ran);
        assert.deepEqual(ran, ["s004", "s005", "s006"]); assert.equal(r.resumedPending, 0);
    });

    it(`systemic failure: when more than ${MAX_PENDING_SCHOOLS} schools have failed the sweep stops, does not walk the rest into the same failure, and does not move the cursor past the page that overflowed`, async () => {
        const job = fakeJob("occ-circuit"); const ran: string[] = [];
        const r = await runSchoolSweep({ sweep: "x", source: listSweepSource(async () => schools(400)), gate: new SweepGate(4), pageSize: 50, inSchool: direct, log: quiet, job, pressure: calm,
            runSchool: async s => { ran.push(s.id); throw new Error("database down"); } });
        assert.equal(r.outcome, "incomplete"); assert.equal(r.circuitBroken, true);
        assert.equal(ran.length, 150, "three pages were started, the rest of the 400 were never touched");
        assert.equal(job.saved.length, 2); assert.equal((job.progress as any).after, "s100", "the durable cursor stops before the page that overflowed");
        assert.equal((job.progress as any).pending.length, MAX_PENDING_SCHOOLS);
    });

    it("the worker fails the job (SweepIncompleteError) when schools are not done, and not otherwise", async () => {
        const job = fakeJob("occ-w1");
        const bad = beginWorkerSweep(job as any);
        await attempt(job, schools(4), new Set(["s003"]), [], { onReport: bad.control.onReport, shouldStop: bad.control.shouldStop });
        assert.throws(() => bad.assertResolved(), (e: any) => e instanceof SweepIncompleteError && /s003/.test(e.message) && e.report.pending === 1);
        const good = beginWorkerSweep(fakeJob("occ-w2") as any);
        await attempt(fakeJob("occ-w2"), schools(4), new Set(), [], { onReport: good.control.onReport });
        assert.doesNotThrow(() => good.assertResolved());
    });
});

describe("what a worker says about a sweep that did not finish follows the queue's REAL retry policy", () => {
    const report = { sweep: "x", occurrenceId: "o", attempt: 1, pending: 1, pendingSchoolIds: ["s1"], circuitBroken: false } as unknown as SweepReport;
    it("attempts: 1 (automation, audit-outbox): no retry of the occurrence, the next scheduled run starts a new one", () => {
        const job = { id: "j", attemptsMade: 1, opts: {} };
        assert.equal(willBeRetried(job), false);
        const d = describeSweepFailure("Automation", job as any, new SweepInterruptedError({ ...report, outcome: "interrupted" } as any))!;
        assert.equal(d.level, "warn"); assert.match(d.line, /not be retried/); assert.doesNotMatch(d.line, /resume/);
    });
    it("attempts: 2 (ledger-integrity): the first failure says attempt 2 resumes from the checkpoint; the last one says there is no retry", () => {
        const first = { id: "j", attemptsMade: 1, opts: { attempts: 2 } }, last = { id: "j", attemptsMade: 2, opts: { attempts: 2 } };
        assert.equal(willBeRetried(first), true); assert.equal(willBeRetried(last), false);
        assert.match(describeSweepFailure("Ledger integrity", first as any, new SweepIncompleteError(report))!.line, /attempt 2 of 2 will resume this occurrence from its checkpoint/);
        assert.match(describeSweepFailure("Ledger integrity", last as any, new SweepIncompleteError(report))!.line, /not be retried/);
    });
    it("any other error is left to the worker's normal reporting", () => { assert.equal(describeSweepFailure("X", { id: "j" } as any, new Error("db")), undefined); });
});

describe("idempotency keys and signals", () => {
    it("the per-school key is stable for (sweep, occurrence, school), and differs across schools, occurrences and sweeps", async () => {
        const keys = async (sweep: string, occ: string) => { const k: string[] = []; await runSchoolSweep({ sweep, occurrenceId: occ, source: listSweepSource(async () => schools(3)), gate: new SweepGate(2), pageSize: 5, inSchool: direct, log: quiet, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }), runSchool: async (_s, c) => { k.push(c.idempotencyKey); } }); return k.sort(); };
        const a1 = await keys("ledger-integrity", "repeat:x:1"), a2 = await keys("ledger-integrity", "repeat:x:1");
        assert.deepEqual(a1, a2); assert.deepEqual(a1, ["ledger-integrity:repeat:x:1:s001", "ledger-integrity:repeat:x:1:s002", "ledger-integrity:repeat:x:1:s003"]);
        assert.notDeepEqual(a1, await keys("ledger-integrity", "repeat:x:2")); assert.notDeepEqual(a1, await keys("automation", "repeat:x:1"));
    });
    it("reports the operational signals: occurrence, attempt, queue lag, pages, counts, per-school timing, cursor, outcome", async () => {
        const lines: any[] = []; let t = 1_000;
        const job: any = { id: "occ-sig", attemptsMade: 1, timestamp: 100, processedOn: 350, async updateProgress() {} };
        const r = await runSchoolSweep({ sweep: "audit-outbox", source: listSweepSource(async () => schools(5)), gate: new SweepGate(2), pageSize: 2, inSchool: direct, job, now: () => (t += 10), log: (_l, d) => lines.push(d), pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }), runSchool: async () => {} });
        assert.equal(r.occurrenceId, "occ-sig"); assert.equal(r.attempt, 2); assert.equal(r.queueLagMs, 250); assert.equal(r.pages, 3); assert.equal(r.cursor, "s005");
        assert.equal(r.discovered, 5); assert.equal(r.completed, 5); assert.equal(r.gateCapacity, 2); assert.equal(r.pageSize, 2);
        assert.ok(r.schoolMs.max >= r.schoolMs.avg && r.schoolMs.p95 >= 0); assert.equal(lines.length, 1);
        assert.doesNotMatch(JSON.stringify(r), /School \d|school_\d/, "no school names or schema names in the signal");
    });
});

describe("backpressure", () => {
    it("does not start more work while the database is squeezed, resumes as soon as it is not, and ALWAYS goes ahead after the maximum wait", async () => {
        let squeezed = 3; const sleeps: number[] = []; let clock = 0;
        const probe = () => ({ capacityWaiters: squeezed > 0 ? 1 : 0, connectionsWaiting: 0 });
        const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; squeezed--; };
        const relieved = await waitForRelief(probe, 10_000, sleep, () => clock);
        assert.equal(relieved.timedOut, false); assert.ok(relieved.waitedMs > 0); assert.deepEqual(sleeps, [25, 50, 100]);

        let clock2 = 0; const stuck = await waitForRelief(() => ({ capacityWaiters: 2, connectionsWaiting: 1 }), 300, async ms => { clock2 += ms; }, () => clock2);
        assert.equal(stuck.timedOut, true); assert.ok(stuck.waitedMs >= 300);
        assert.deepEqual(await waitForRelief(() => ({ capacityWaiters: 0, connectionsWaiting: 0 }), 300), { waitedMs: 0, timedOut: false });
    });
    it("a sweep under constant pressure still completes every school; after the bounded wait it falls back to one school at a time instead of waiting again for every school", async () => {
        const r = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(4)), gate: new SweepGate(2), pageSize: 4, inSchool: direct, log: quiet,
            pressure: () => ({ capacityWaiters: 1, connectionsWaiting: 0 }), pressureMaxWaitMs: 30, runSchool: async () => {} });
        assert.equal(r.completed, 4);
        assert.equal(r.pressureFallbacks, 1, "one pressure episode, one fallback");
        assert.ok(r.pressureTimeouts >= 1 && r.pressureTimeouts <= 2, `only the lanes that were already waiting timed out (saw ${r.pressureTimeouts}), not one timeout per school`);
        assert.ok(r.pressureWaits === r.pressureTimeouts && r.pressureWaitMs >= 30 - 5);
        assert.equal(r.fallbackSchools, 4, "every school was started one at a time");
    });
});

/* R0.6 re-review point 1: after the pressure wait expires the documented fallback is REAL (one school at a time), not just a counter. */
describe("backpressure fallback: one school at a time while the pressure lasts", () => {
    const squeezed = () => ({ capacityWaiters: 1, connectionsWaiting: 0 });
    const calm = () => ({ capacityWaiters: 0, connectionsWaiting: 0 });
    /** Work that records how many schools were running at the moment each one started, and the highest number ever. */
    const tracked = (ms = 4) => {
        const st = { running: 0, peak: 0, atStart: [] as number[], order: [] as string[] };
        const work = async (s: SweepSchool) => { st.running++; st.peak = Math.max(st.peak, st.running); st.atStart.push(st.running); st.order.push(s.id); await tick(ms); st.running--; };
        return { st, work };
    };

    it("pressure kept ACTIVE beyond the timeout: peak concurrent schools is 1 although the gate allows 4, and every school still completes", async () => {
        const gate = new SweepGate(4); const { st, work } = tracked();
        const r = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(16)), gate, pageSize: 8, inSchool: direct, log: quiet, pressure: squeezed, pressureMaxWaitMs: 30, runSchool: work });
        assert.equal(st.peak, 1, "peak concurrency while the pressure lasts");
        assert.equal(r.peakConcurrent, 1); assert.equal(gate.snapshot().peak, 1);
        assert.equal(r.gateCapacity, 4, "the configured capacity is untouched: the fallback only lowers what is used");
        assert.equal(r.completed, 16); assert.equal(r.outcome, "completed");
        assert.equal(r.pressureFallbacks, 1); assert.equal(r.fallbackSchools, 16);
        assert.equal(gate.inFallback, false, "the fallback is given back when the sweep ends"); assert.equal(gate.limit, 4);
    });

    it("the waiting is BOUNDED: after the first timeout no school waits again, so a 16-school sweep under constant pressure waits about one timeout, not sixteen", async () => {
        const gate = new SweepGate(4); const { work } = tracked(1);
        const t0 = Date.now();
        const r = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(16)), gate, pageSize: 8, inSchool: direct, log: quiet, pressure: squeezed, pressureMaxWaitMs: 100, runSchool: work });
        const took = Date.now() - t0;
        assert.ok(r.pressureTimeouts <= 4, `at most one timeout per lane (saw ${r.pressureTimeouts})`);
        assert.ok(took < 16 * 100, `did not wait the full timeout for each school (took ${took} ms)`);
    });

    it("when the pressure ENDS the full capacity comes back; schools started before were one at a time, schools started after run up to the gate capacity", async () => {
        const gate = new SweepGate(4); const { st, work } = tracked(6);
        const probe = () => (st.order.length < 6 ? squeezed() : calm());          // squeezed until six schools have started
        const r = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(30)), gate, pageSize: 10, inSchool: direct, log: quiet, pressure: probe, pressureMaxWaitMs: 20, runSchool: work });
        assert.equal(r.completed, 30);
        assert.deepEqual(st.atStart.slice(0, 6), [1, 1, 1, 1, 1, 1], "during the pressure every school started alone");
        assert.ok(Math.max(...st.atStart.slice(8)) > 1, "after the pressure it went back to several at a time");
        assert.ok(st.peak <= 4, "never above the gate capacity");
        assert.equal(r.pressureFallbacks, 1); assert.ok(r.fallbackSchools >= 6 && r.fallbackSchools < 30);
        assert.equal(gate.inFallback, false);
    });

    it("the gate is shared: while ONE sweep is in the fallback, TWO sweeps together run at most one school, and both finish", async () => {
        const gate = new SweepGate(4); const shared = { running: 0, peakAfter: 0, armed: false };
        const work = async () => { shared.running++; if (shared.armed) shared.peakAfter = Math.max(shared.peakAfter, shared.running); await tick(4); shared.running--; };
        const stressed = runSchoolSweep({ sweep: "a", source: listSweepSource(async () => schools(30)), gate, pageSize: 10, inSchool: direct, log: quiet, pressure: squeezed, pressureMaxWaitMs: 20, runSchool: work });
        await tick(60); await until(() => gate.inFallback);
        await tick(15); shared.armed = true;                       // the running schools of the first moments have drained
        const healthy = runSchoolSweep({ sweep: "b", source: listSweepSource(async () => schools(10)), gate, pageSize: 10, inSchool: direct, log: quiet, pressure: calm, runSchool: work });
        const [ra, rb] = await Promise.all([stressed, healthy]);
        assert.equal(ra.completed, 30); assert.equal(rb.completed, 10);
        assert.equal(shared.peakAfter, 1, "both sweeps together never ran more than one school while the other held the fallback");
        assert.equal(gate.inFallback, false);
    });

    it("the fallback is released even if the sweep dies with an unexpected error, so the shared gate is never left reduced", async () => {
        const gate = new SweepGate(4); let calls = 0;
        const source = { async findSweepPage(p: { after?: string; limit: number }) { if (++calls === 2) throw new Error("page read failed"); return listSweepSource(async () => schools(20)).findSweepPage(p); } };
        await assert.rejects(runSchoolSweep({ sweep: "t", source, gate, pageSize: 5, inSchool: direct, log: quiet, pressure: squeezed, pressureMaxWaitMs: 10, runSchool: async () => {} }), /page read failed/);
        assert.equal(gate.inFallback, false); assert.equal(gate.limit, 4);
    });

    it("shutdown during the fallback also releases it (and the sweep still ends as interrupted)", async () => {
        const gate = new SweepGate(4); let stop = false;
        await assert.rejects(runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(20)), gate, pageSize: 5, inSchool: direct, log: quiet, pressure: squeezed, pressureMaxWaitMs: 10, shouldStop: () => stop,
            runSchool: async s => { if (s.id === "s003") stop = true; } }), SweepInterruptedError);
        assert.equal(gate.inFallback, false);
    });

    it("pressure that clears inside the wait never triggers the fallback", async () => {
        const gate = new SweepGate(3); let polls = 0;
        const r = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(6)), gate, pageSize: 6, inSchool: direct, log: quiet, pressure: () => (++polls <= 2 ? squeezed() : calm()), pressureMaxWaitMs: 1000, runSchool: async () => {} });
        assert.equal(r.pressureFallbacks, 0); assert.equal(r.pressureTimeouts, 0); assert.equal(r.fallbackSchools, 0);
    });
});

describe("limits are derived from the R0.5 connection budget", () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "config", "db-connection-budget.json"), "utf8"));
    const worker = manifest.groups.find((g: any) => g.kind === "worker");
    it("the default concurrency is at most half of the worker's tenant pools (manifest), and the default page size is small", () => {
        assert.equal(worker.maxTenantPools, 16);
        assert.equal(maxSweepConcurrency(worker.maxTenantPools), 8);
        assert.ok(DEFAULT_SWEEP_TENANT_CONCURRENCY <= maxSweepConcurrency(worker.maxTenantPools), "default is within the sweep ceiling");
        assert.equal(DEFAULT_SWEEP_TENANT_CONCURRENCY, worker.maxTenantPools / 4, "a quarter of the pools");
        assert.ok(DEFAULT_SWEEP_PAGE_SIZE <= 500);
        const ok = resolveSweepSettings({ tenantConcurrency: DEFAULT_SWEEP_TENANT_CONCURRENCY, pageSize: DEFAULT_SWEEP_PAGE_SIZE, maxTenantPools: worker.maxTenantPools });
        assert.deepEqual(ok, { tenantConcurrency: 4, pageSize: 50 });
    });
    it("start-up refuses settings that would let the sweeps take more than half the pools, or nonsense values", () => {
        assert.throws(() => resolveSweepSettings({ tenantConcurrency: 9, pageSize: 50, maxTenantPools: 16 }), /at most half of the 16 tenant pools \(8\)/);
        assert.throws(() => resolveSweepSettings({ tenantConcurrency: 6, pageSize: 50, maxTenantPools: 10 }), /at most half/);
        assert.throws(() => resolveSweepSettings({ tenantConcurrency: 0, pageSize: 50, maxTenantPools: 16 }), /at least 1/);
        assert.throws(() => resolveSweepSettings({ tenantConcurrency: 2, pageSize: 0, maxTenantPools: 16 }), /PAGE_SIZE/);
        assert.throws(() => resolveSweepSettings({ tenantConcurrency: 2, pageSize: 501, maxTenantPools: 16 }), /PAGE_SIZE/);
        assert.equal(maxSweepConcurrency(1), 1, "a one-pool process still gets one slot");
    });
    it("the arithmetic in the design document is what the worker files declare: 22 jobs can run at once, 4 are the sweeps, 18 are not, and 15 of those 18 use the managed tenant pools (provisioning's 2 use their own plain pools, auth-welcome's 1 uses only the public database)", () => {
        const a = workerArithmetic();
        assert.equal(a.totalAtOnce, 22, "5 notification + 2 provisioning + 1 public-only (auth-welcome) + 14 others at 1");
        assert.equal(a.sweepsAtOnce, 4, "automation, audit-outbox, ledger-integrity and invite-reconciliation, one job each");
        assert.equal(a.nonSweepAtOnce, 18, "22 - 4");
        assert.equal(a.provisioningAtOnce, 2);
        assert.equal(a.publicOnlyAtOnce, 1, "auth-welcome: public database only, no tenant pool, so it is NOT one of the competing jobs");
        assert.equal(a.competingAtOnce, 15, "18 - 2 - 1: the most non-sweep jobs that can want a managed tenant pool at the same moment");
        assert.deepEqual(a.competing.map(e => e.concurrency).sort(), [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 5], "notification at 5 and ten queues at 1");
        assert.ok(a.all.every(e => e.concurrency >= 1) && a.all.length === 17, "17 workers");
    });
    it("the sweeps add NO workers, queues or concurrency: the worker inventory in the manifest and the worker code are unchanged by R0.6", () => {
        const wk = (n: string) => readFileSync(join(process.cwd(), "src/infrastructure/jobs/workers", n), "utf8");
        for (const f of ["automation.worker.ts", "audit-outbox.worker.ts", "ledger-integrity.worker.ts"]) assert.match(wk(f), /concurrency: 1 /, `${f} keeps concurrency 1`);
        assert.equal(worker.tenantPoolMax, 5); assert.equal(worker.processBudget, 104);
    });
});

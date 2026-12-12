/* R0.6: the all-school sweep runner, gate, backpressure and settings, with controllable fakes (no database, no Redis).
   The PostgreSQL/Redis evidence is in school-sweep.db.test.ts. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SweepGate } from "../../src/infrastructure/jobs/sweep/sweep-gate";
import { runSchoolSweep, listSweepSource, SweepInterruptedError, SweepSchool, SweepJob } from "../../src/infrastructure/jobs/sweep/school-sweep";
import { waitForRelief } from "../../src/infrastructure/jobs/sweep/sweep-pressure";
import { resolveSweepSettings, maxSweepConcurrency, DEFAULT_SWEEP_TENANT_CONCURRENCY, DEFAULT_SWEEP_PAGE_SIZE } from "../../src/infrastructure/jobs/sweep/sweep-settings";
import { TenantContext } from "../../src/infrastructure/database/prisma/tenant.context";

const tick = (ms: number) => new Promise(r => setTimeout(r, ms));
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
        assert.equal(report.failed, 1); assert.equal(report.completed, 7); assert.equal(report.outcome, "completed_with_failures");
        assert.deepEqual(report.failures, [{ schoolId: "s002", error: "schema missing" }]);
    });
    it("an error while recording a failure never breaks the sweep", async () => {
        const report = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(3)), gate: new SweepGate(2), pageSize: 5, inSchool: direct, log: quiet, pressure: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }),
            runSchool: async () => { throw new Error("x"); }, onFailure: async () => { throw new Error("audit down"); } });
        assert.equal(report.failed, 3); assert.equal(report.outcome, "completed_with_failures");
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
    it("a sweep under constant pressure still completes every school, and counts the waits and timeouts", async () => {
        const r = await runSchoolSweep({ sweep: "t", source: listSweepSource(async () => schools(4)), gate: new SweepGate(2), pageSize: 4, inSchool: direct, log: quiet,
            pressure: () => ({ capacityWaiters: 1, connectionsWaiting: 0 }), pressureMaxWaitMs: 30, runSchool: async () => {} });
        assert.equal(r.completed, 4); assert.equal(r.pressureTimeouts, 4); assert.ok(r.pressureWaits === 4 && r.pressureWaitMs >= 4 * 30 - 5);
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
    it("the sweeps add NO workers, queues or concurrency: the worker inventory in the manifest and the worker code are unchanged by R0.6", () => {
        const wk = (n: string) => readFileSync(join(process.cwd(), "src/infrastructure/jobs/workers", n), "utf8");
        for (const f of ["automation.worker.ts", "audit-outbox.worker.ts", "ledger-integrity.worker.ts"]) assert.match(wk(f), /concurrency: 1 /, `${f} keeps concurrency 1`);
        assert.equal(worker.tenantPoolMax, 5); assert.equal(worker.processBudget, 104);
    });
});

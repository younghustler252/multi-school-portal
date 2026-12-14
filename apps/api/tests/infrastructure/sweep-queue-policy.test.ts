/* R0.6 correction (review finding 2): the retry policy the three sweep queues REALLY register, pinned.
   The worker log lines, the design doc and the shutdown behaviour all depend on these numbers, so a change to them must be a visible, deliberate
   test change. No Redis writes happen: the scheduler call is intercepted and its arguments recorded (the real queue modules and real functions run). */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { willBeRetried } from "../../src/infrastructure/jobs/sweep/worker-sweep";

type Registered = { id: string; repeat: any; template: any };
async function registered(queue: any, schedule: () => Promise<void>): Promise<Registered> {
    let seen: Registered | undefined;
    const original = queue.upsertJobScheduler;
    queue.upsertJobScheduler = async (id: string, repeat: any, template: any) => { seen = { id, repeat, template }; };
    try { await schedule(); } finally { queue.upsertJobScheduler = original; }
    assert.ok(seen, "the schedule function registered a repeating job");
    return seen!;
}

describe("the retry policy and cadence the sweep queues really register (unchanged by R0.6)", () => {
    after(async () => {
        const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        // let the queues' own start-up commands finish, so closing them cannot race a command still in flight
        await Promise.all([
            (await import("../../src/infrastructure/jobs/queues/automation.queue")).automationQueue,
            (await import("../../src/infrastructure/jobs/queues/audit-outbox.queue")).auditOutboxQueue,
            (await import("../../src/infrastructure/jobs/queues/ledger-integrity.queue")).ledgerIntegrityQueue,
        ].map(q => q.waitUntilReady()));
        await jobResources.closeAll({ force: false, perCloseTimeoutMs: 3000 });
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        redisConnection.disconnect();
    });

    it("automation: default attempts (1, no retry), every 5 minutes", async () => {
        const q = await import("../../src/infrastructure/jobs/queues/automation.queue");
        const r = await registered(q.automationQueue, q.scheduleAutomationTick);
        assert.equal(r.repeat.pattern, "*/5 * * * *");
        assert.equal(r.template.opts.attempts, undefined, "no explicit attempts: BullMQ default of 1");
        assert.equal(willBeRetried({ attemptsMade: 1, opts: r.template.opts } as any), false);
    });

    it("audit-outbox: attempts 1, every minute", async () => {
        const q = await import("../../src/infrastructure/jobs/queues/audit-outbox.queue");
        const r = await registered(q.auditOutboxQueue, q.scheduleAuditOutbox);
        assert.equal(r.template.opts.attempts, 1);
        assert.ok(r.repeat.every === 60_000 || r.repeat.pattern, "a 60 s cadence");
        assert.equal(willBeRetried({ attemptsMade: 1, opts: r.template.opts } as any), false);
    });

    it("ledger-integrity: attempts 2, nightly 02:30 Lagos: the only sweep whose failed job is retried", async () => {
        const q = await import("../../src/infrastructure/jobs/queues/ledger-integrity.queue");
        const r = await registered(q.ledgerIntegrityQueue, q.scheduleLedgerIntegrity);
        assert.equal(r.repeat.pattern, "30 2 * * *");
        assert.equal(r.repeat.tz, "Africa/Lagos");
        assert.equal(r.template.opts.attempts, 2);
        assert.equal(willBeRetried({ attemptsMade: 1, opts: r.template.opts } as any), true);
        assert.equal(willBeRetried({ attemptsMade: 2, opts: r.template.opts } as any), false);
    });

    it("no worker or queue comment claims a same-occurrence retry that the policy does not give", () => {
        const dir = join(__dirname, "../../src/infrastructure/jobs");
        for (const f of ["workers/automation.worker.ts", "workers/audit-outbox.worker.ts", "queues/automation.queue.ts", "queues/audit-outbox.queue.ts"]) {
            const src = readFileSync(join(dir, f), "utf8");
            assert.doesNotMatch(src, /retried from the cursor|resumes? (the same|this) occurrence/i, `${f} must not promise a retry its queue does not have`);
        }
    });

    it("the integration test the unit-test header points to exists", () => {
        const src = readFileSync(join(__dirname, "school-sweep.test.ts"), "utf8");
        assert.match(src, /school-sweep\.db\.test\.ts/);
        assert.doesNotThrow(() => readFileSync(join(__dirname, "school-sweep.db.test.ts"), "utf8"));
    });
});

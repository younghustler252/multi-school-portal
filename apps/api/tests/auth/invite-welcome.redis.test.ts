/* R4.1.2E (P6): the deduplicated welcome JOB against REAL BullMQ and a REAL Redis. Proves what BullMQ actually does with our job id and retention (not a mock
   of `queue.add`): dedupe across independent Queue objects/connections, while waiting, after completion and after failure, restart, the retention boundary,
   payload contents in Redis, and that an unreachable or hung Redis cannot stall or fail the caller. Needs Redis at REDIS_HOST:REDIS_PORT (CI provides one). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redis } from "ioredis";
import { JobResourceRegistry } from "../../src/infrastructure/jobs/lifecycle/resource-registry";
import { addWelcomeJob, WELCOME_JOB_OPTIONS, WELCOME_RETENTION_SECONDS, AuthWelcomeJob } from "../../src/infrastructure/jobs/queues/auth-welcome.job";
import { welcomeDedupeKey, welcomeJobId } from "../../src/modules/auth/domain/invite-welcome.keys";
import { InviteWelcomeDispatchService } from "../../src/modules/auth/services/invite-welcome-dispatch.service";
import { issueFinalizationResult } from "../../src/modules/auth/services/finalization-authority";

const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = parseInt(process.env.REDIS_PORT ?? "6379", 10);
const PREFIX = `r412e-${process.pid}-${Date.now() % 1_000_000}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 10_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(25); } assert.fail(`timed out waiting for ${what}`); };

let redisUp = false;
const probe = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null, lazyConnect: true, retryStrategy: () => null });
probe.on("error", () => {});
const redisIt = (name: string, fn: () => Promise<void>) => it(name, async (t) => { if (!redisUp) return t.skip(`Redis is not reachable at ${HOST}:${PORT}`); await fn(); });

const conn = (port = PORT, extra: object = {}) => { const c = new Redis({ host: HOST, port, maxRetriesPerRequest: null, lazyConnect: true, ...extra }); c.on("error", () => {}); return c as any; };
let seq = 0;
const newId = () => `inv-${process.pid}-${Date.now()}-${++seq}`;

/** One isolated world: its own registry, queue name and Redis connections (so "another instance" really is another connection). */
function world() {
    const registry = new JobResourceRegistry();
    const name = `welcome-${PREFIX}-${++seq}`;
    const connections: any[] = [];
    const extra: JobResourceRegistry[] = [];
    // The first call uses the world's registry; every further call is ANOTHER registry on ANOTHER connection, i.e. another process with its own Queue object.
    let first = true;
    const queue = (c = conn()) => { connections.push(c); const reg = first ? registry : new JobResourceRegistry(); if (!first) extra.push(reg); first = false; return reg.createQueue<AuthWelcomeJob>(name, { connection: c, prefix: PREFIX }); };
    const processed: string[] = [];
    const worker = (fn: (job: any) => Promise<any> = async () => "ok") => {
        const c = conn(); connections.push(c);
        return registry.createWorker<AuthWelcomeJob>(name, async job => { processed.push(job.data.inviteId); return fn(job); }, { connection: c, prefix: PREFIX, concurrency: 2 });
    };
    const close = async () => { for (const r of extra) await r.closeAll({ force: true, perCloseTimeoutMs: 3000 }); await registry.closeAll({ force: false, perCloseTimeoutMs: 5000 }); for (const c of connections) { try { c.disconnect(); } catch { /* */ } } };
    return { registry, name, queue, worker, processed, close };
}

describe("R4.1.2E welcome job: dedupe, retention and failure isolation on real Redis", () => {
    before(async () => { try { await probe.connect(); await probe.ping(); redisUp = true; } catch { redisUp = false; } });
    after(async () => { try { probe.disconnect(); } catch { /* */ } });

    redisIt("job identity: logical key welcome:<inviteId>, physical id welcome_<inviteId>; a colon id is rejected by BullMQ itself (the reason for the encoding)", async () => {
        const w = world(); const q = w.queue();
        try {
            const id = newId();
            assert.equal(welcomeDedupeKey(id), `welcome:${id}`); assert.equal(welcomeJobId(id), `welcome_${id}`);
            await assert.rejects(() => q.add("welcome", { inviteId: id, dedupeKey: `welcome:${id}` }, { jobId: `welcome:${id}` }), /cannot contain :/);
            for (const bad of ["a:b", "a b", "", "x".repeat(65), "../x", "a_b"]) { assert.throws(() => welcomeJobId(bad), /unsupported shape/); assert.throws(() => welcomeDedupeKey(bad), /unsupported shape/); }
        } finally { await w.close(); }
    });

    redisIt("exactly ONE job for the same invite, however many times and from however many independent Queue objects and connections", async () => {
        const w = world(); const a = w.queue(), b = w.queue(), c = w.queue();
        try {
            const id = newId();
            const outcomes = await Promise.all([a, b, c, a, b, c, a, b, c, a].map(q => addWelcomeJob(q, id)));
            assert.ok(outcomes.includes("queued"));
            const counts = await a.getJobCounts("waiting", "delayed", "active", "completed", "failed");
            assert.equal(counts.waiting + counts.delayed + counts.active + counts.completed + counts.failed, 1, JSON.stringify(counts));
            const job = await a.getJob(welcomeJobId(id));
            assert.deepEqual(job!.data, { inviteId: id, dedupeKey: `welcome:${id}` });
            assert.equal(job!.opts.attempts, 1);
            assert.deepEqual(job!.opts.removeOnComplete, { age: WELCOME_RETENTION_SECONDS }); assert.deepEqual(job!.opts.removeOnFail, { age: WELCOME_RETENTION_SECONDS });
            assert.equal(await addWelcomeJob(b, id), "duplicate");
        } finally { await w.close(); }
    });

    redisIt("different invites produce independent jobs, each processed once", async () => {
        const w = world(); const q = w.queue(); w.worker();
        try {
            const ids = [newId(), newId(), newId()];
            for (const id of ids) await addWelcomeJob(q, id);
            await until("three jobs processed", () => w.processed.length === 3);
            assert.deepEqual([...w.processed].sort(), [...ids].sort());
            assert.equal((await q.getJobCounts("completed")).completed, 3);
        } finally { await w.close(); }
    });

    redisIt("a duplicate added AFTER the job completed is ignored while it is retained: the worker ran once", async () => {
        const w = world(); const q = w.queue(), q2 = w.queue(); let runs = 0; w.worker(async () => { runs++; return "ok"; });
        try {
            const id = newId();
            await addWelcomeJob(q, id);
            await until("completed", async () => (await q.getJobCounts("completed")).completed === 1);
            assert.equal(await addWelcomeJob(q2, id), "duplicate");
            await sleep(500);
            assert.equal(runs, 1); assert.equal((await q.getJobCounts("waiting", "completed")).waiting, 0);
        } finally { await w.close(); }
    });

    redisIt("a FAILED job is retained and still dedupes: a failed send is not re-run by a repeated dispatch", async () => {
        const w = world(); const q = w.queue(); let runs = 0; w.worker(async () => { runs++; throw new Error("provider down"); });
        try {
            const id = newId();
            await addWelcomeJob(q, id);
            await until("failed", async () => (await q.getJobCounts("failed")).failed === 1);
            assert.equal(await addWelcomeJob(q, id), "duplicate");
            await sleep(500);
            assert.equal(runs, 1, "attempts = 1 and no re-add");
            assert.match((await q.getJob(welcomeJobId(id)))!.failedReason ?? "", /provider down/);
        } finally { await w.close(); }
    });

    redisIt("RESTART: new Queue/Worker objects on new connections (a restarted API or worker process) still see the job: duplicate ignored, no re-run", async () => {
        const id = newId(); let runs = 0;
        const first = world(); const q1 = first.queue(); first.worker(async () => { runs++; return "ok"; });
        await addWelcomeJob(q1, id);
        await until("completed", async () => (await q1.getJobCounts("completed")).completed === 1);
        const name = first.name;
        await first.close();                                                           // the whole "process" goes away
        const registry = new JobResourceRegistry(); const c1 = conn(), c2 = conn();
        const q2 = registry.createQueue<AuthWelcomeJob>(name, { connection: c1, prefix: PREFIX });
        registry.createWorker<AuthWelcomeJob>(name, async () => { runs++; return "ok"; }, { connection: c2, prefix: PREFIX });
        try {
            assert.ok(await q2.getJob(welcomeJobId(id)), "the job state lives in Redis, not in the process");
            assert.equal(await addWelcomeJob(q2, id), "duplicate");
            await sleep(500);
            assert.equal(runs, 1);
        } finally { await registry.closeAll({ force: false, perCloseTimeoutMs: 5000 }); c1.disconnect(); c2.disconnect(); }
    });

    redisIt("RETENTION is age-based: the job survives any number of later completions (control: count-based retention would have freed its id)", async () => {
        const w = world(); const q = w.queue(); w.worker();
        try {
            const id = newId();
            await addWelcomeJob(q, id);
            await until("first completed", async () => (await q.getJobCounts("completed")).completed === 1);
            for (let i = 0; i < 25; i++) await addWelcomeJob(q, newId());              // 25 later completions, same options
            await until("26 completed", async () => (await q.getJobCounts("completed")).completed === 26);
            assert.ok(await q.getJob(welcomeJobId(id)), "still retained");
            assert.equal(await addWelcomeJob(q, id), "duplicate");

            // control: what the other queues in this codebase do (count-based removeOnComplete) lets later jobs trim this one and frees the id
            const ctrl = newId();
            await q.add("welcome", { inviteId: ctrl, dedupeKey: welcomeDedupeKey(ctrl) }, { jobId: welcomeJobId(ctrl), attempts: 1, removeOnComplete: 1 });
            await q.add("welcome", { inviteId: newId(), dedupeKey: "x" }, { jobId: `welcome_${newId()}`, attempts: 1, removeOnComplete: 1 });
            await sleep(800);
            assert.equal(await q.getJob(welcomeJobId(ctrl)), undefined, "count-based retention freed the id");
        } finally { await w.close(); }
    });

    redisIt("DOCUMENTED LIMIT: dedupe is only as long as retention. After the job is removed (age passed / Redis data lost) the same id can be queued again", async () => {
        const w = world(); const q = w.queue(); let runs = 0; w.worker(async () => { runs++; return "ok"; });
        try {
            const id = newId();
            await addWelcomeJob(q, id);
            await until("completed", async () => (await q.getJobCounts("completed")).completed === 1);
            await (await q.getJob(welcomeJobId(id)))!.remove();                          // what the age-based cleanup does once WELCOME_RETENTION_SECONDS has passed
            assert.equal(await addWelcomeJob(q, id), "queued", "this is NOT permanent deduplication");
            await until("second run", () => runs === 2);
            assert.equal(WELCOME_RETENTION_SECONDS, 30 * 24 * 3600);
        } finally { await w.close(); }
    });

    redisIt("the stored payload is identifiers only: no token, claim token, credential, address or name reaches Redis", async () => {
        const w = world(); const q = w.queue();
        try {
            const id = newId();
            await addWelcomeJob(q, id);
            const raw = await probe.hgetall(`${PREFIX}:${w.name}:${welcomeJobId(id)}`);
            assert.ok(raw.data, "the job hash exists");
            assert.deepEqual(JSON.parse(raw.data), { inviteId: id, dedupeKey: `welcome:${id}` });
            const everything = JSON.stringify(raw);
            for (const forbidden of [/claimToken/i, /token/i, /password/i, /secret/i, /@/, /firstName/i, /email/i]) assert.doesNotMatch(everything.replace(id, ""), forbidden);
        } finally { await w.close(); }
    });

    redisIt("QUEUE UNAVAILABLE: an unreachable Redis (fail-fast) makes dispatch answer `failed`, never throw, and quickly; the error is logged sanitised", async () => {
        const reg = new JobResourceRegistry(); const dead = conn(1, { enableOfflineQueue: false, retryStrategy: () => null });
        const q = reg.createQueue<AuthWelcomeJob>(`dead-${PREFIX}`, { connection: dead, prefix: PREFIX });
        const logs: string[] = []; const orig = console.error; console.error = (...a: any[]) => { logs.push(a.join(" ")); };
        try {
            const svc = new InviteWelcomeDispatchService({ welcomeEnqueuer: id => addWelcomeJob(q, id), welcomeEnqueueTimeoutMs: 2000 });
            const winner = issueFinalizationResult({ completedByThisCall: true, alreadyCompleted: false, userId: "u", membershipId: "m", personaEntityId: "e" }, { inviteId: "inv-dead-1", claimToken: "SECRET-CLAIM-TOKEN-0123456789abcdef0123456789", userId: "u", schoolId: "s", membershipId: "m" });
            const t0 = Date.now();
            assert.equal(await svc.dispatch(winner), "failed");
            assert.ok(Date.now() - t0 < 3000, "bounded");
            assert.ok(logs.some(l => l.includes("inv-dead-1")), "the invite id is logged");
            assert.equal(logs.join("\n").includes("SECRET-CLAIM-TOKEN"), false, "the claim token never appears in a log");
        } finally { console.error = orig; await reg.closeAll({ force: true, perCloseTimeoutMs: 2000 }); dead.disconnect(); }
    });

    redisIt("QUEUE HANGS: a Redis that accepts the connection and never answers (a black hole) cannot stall dispatch beyond the bounded wait", async () => {
        const sockets: any[] = []; const hole: Server = createServer(s => { sockets.push(s); s.on("error", () => {}); });      // accepts, reads, never replies
        await new Promise<void>(r => hole.listen(0, "127.0.0.1", () => r()));
        const holePort = (hole.address() as any).port;
        const reg = new JobResourceRegistry(); const c = conn(holePort, { retryStrategy: () => 200, connectTimeout: 5000 });
        const q = reg.createQueue<AuthWelcomeJob>(`hole-${PREFIX}`, { connection: c, prefix: PREFIX });
        const orig = console.error; console.error = () => {};
        // Tearing down a connection that still has an unanswered command makes BullMQ's own pending promise reject ("Connection is closed") AFTER the test body:
        // that is the expected consequence of the hang we simulate, so it is absorbed for this teardown only.
        // P6's own promise needs nothing (see the unit regression guard); what is absorbed here is a BullMQ-INTERNAL promise that rejects ("Connection is closed")
        // when this test force-closes a connection with an unanswered command. That is teardown noise of the simulation, not P6 behaviour, so the runner's own
        // listener is swapped out for the duration of this teardown only.
        const absorb = () => {}; const savedListeners = process.listeners("unhandledRejection");
        process.removeAllListeners("unhandledRejection"); process.on("unhandledRejection", absorb);
        try {
            const svc = new InviteWelcomeDispatchService({ welcomeEnqueuer: id => addWelcomeJob(q, id), welcomeEnqueueTimeoutMs: 600 });
            const winner = issueFinalizationResult({ completedByThisCall: true, alreadyCompleted: false, userId: "u", membershipId: "m", personaEntityId: "e" }, { inviteId: "inv-hang-1", claimToken: "t", userId: "u", schoolId: "s", membershipId: "m" });
            const t0 = Date.now();
            assert.equal(await svc.dispatch(winner), "failed");
            const took = Date.now() - t0; assert.ok(took >= 550 && took < 2500, `bounded wait, took ${took} ms`);
        } finally {
            console.error = orig; c.disconnect(); for (const s of sockets) s.destroy();
            await reg.closeAll({ force: true, perCloseTimeoutMs: 1000 }).catch(() => {}); await new Promise<void>(r => hole.close(() => r()));
            await sleep(300); process.off("unhandledRejection", absorb); for (const l of savedListeners) process.on("unhandledRejection", l as any);
        }
    });

    describe("REAL Redis server restart (needs the redis-server binary; skipped where it is not installed)", () => {
        const hasBinary = spawnSync("redis-server", ["--version"]).status === 0;
        const RPORT = 6391;
        const start = async (dir: string, persistent: boolean) => {
            const args = ["--port", String(RPORT), "--dir", dir, "--daemonize", "no", "--save", persistent ? "1 1" : "", "--appendonly", persistent ? "yes" : "no", "--appendfsync", "always"];
            const proc = spawn("redis-server", args, { stdio: "ignore" });
            let exited: number | null = null; proc.once("exit", code => { exited = code ?? -1; });
            const c = conn(RPORT, { retryStrategy: () => 100 });
            await until("redis-server up", async () => {
                if (exited !== null) assert.fail(`the test redis-server exited early with code ${exited}`);
                try { await Promise.race([c.ping(), sleep(300).then(() => { throw new Error("no answer yet"); })]); return true; } catch { return false; }
            });
            return { proc, c };
        };
        const stop = async (s: { proc: any; c: any }, save: boolean) => {
            const gone = new Promise<void>(r => { if (s.proc.exitCode !== null) r(); else s.proc.once("exit", () => r()); });
            try { await Promise.race([s.c.shutdown(save ? "SAVE" : "NOSAVE"), sleep(1500)]); } catch { /* the connection closes on shutdown */ }
            await Promise.race([gone, sleep(5000).then(() => { s.proc.kill("SIGKILL"); })]); await gone; s.c.disconnect();
        };

        for (const persistent of [true, false]) {
            it(`server restart ${persistent ? "WITH" : "WITHOUT"} persistence: the dedupe ${persistent ? "survives" : "is LOST (the documented durability dependency)"}`, async (t) => {
                if (!hasBinary) return t.skip("redis-server binary not installed");
                const dir = mkdtempSync(join(tmpdir(), "r412e-redis-"));
                let s = await start(dir, persistent);
                const id = newId(); const reg = new JobResourceRegistry();
                const c1 = conn(RPORT); let c2: any = null;
                const q = reg.createQueue<AuthWelcomeJob>("welcome-restart", { connection: c1, prefix: PREFIX });
                try {
                    assert.equal(await addWelcomeJob(q, id), "queued");
                    await reg.closeAll({ force: true, perCloseTimeoutMs: 2000 });
                    await stop(s, persistent);
                    s = await start(dir, persistent);
                    const reg2 = new JobResourceRegistry();
                    c2 = conn(RPORT);
                    const q2 = reg2.createQueue<AuthWelcomeJob>("welcome-restart", { connection: c2, prefix: PREFIX });
                    try { assert.equal(await addWelcomeJob(q2, id), persistent ? "duplicate" : "queued"); }
                    finally { await reg2.closeAll({ force: true, perCloseTimeoutMs: 2000 }); }
                } finally { c1.disconnect(); c2?.disconnect(); await stop(s, false); rmSync(dir, { recursive: true, force: true }); }
            });
        }
    });
});

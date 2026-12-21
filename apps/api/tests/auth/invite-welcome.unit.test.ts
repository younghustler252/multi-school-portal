/*
| R4.1.2E: P6 welcome-email dispatch, unit level (no database, no Redis). A fake queue records every call, so "nothing reached the queue" is a count of zero.
| The winner objects here are stamped by `issueFinalizationResult`, the function P4 itself uses; the real-P4, real-Redis, real-PostgreSQL proofs are in
| invite-welcome.db.test.ts.
*/
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { issueFinalizationResult, winnerAuthorityOf } from "../../src/modules/auth/services/finalization-authority";
import { InviteWelcomeDispatchService } from "../../src/modules/auth/services/invite-welcome-dispatch.service";
import { InviteWelcomeDeliveryService } from "../../src/modules/auth/services/invite-welcome-delivery.service";
import { safeFailureText } from "../../src/modules/auth/services/invite-welcome-safe-text";
import { TenantContext } from "../../src/infrastructure/database/prisma/tenant.context";
import {
    INVITE_P6_ENQUEUE_TIMEOUT_MS, WELCOME_COMPLETED_RETENTION_SECONDS, WELCOME_FAILED_RETENTION_SECONDS, WELCOME_JOB_NAME, WELCOME_JOB_OPTIONS, WELCOME_QUEUE_NAME,
    isSafeWelcomeId, welcomeJobId, welcomeLogicalKey,
} from "../../src/modules/auth/domain/invite-welcome.constants";

const SRC = join(process.cwd(), "src");
const walk = (dir: string): string[] => readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

interface Added { name: string; data: any; opts: any }
function fakeQueue(behaviour: (call: Added) => Promise<unknown> = async () => ({})) {
    const calls: Added[] = [];
    return { calls, port: { add: (name: string, data: any, opts: any) => { const c = { name, data, opts }; calls.push(c); return behaviour(c); } } };
}
const ids = () => ({ inviteId: randomUUID(), claimToken: `claim-${randomUUID()}-${randomUUID()}`, userId: randomUUID(), schoolId: randomUUID(), membershipId: randomUUID() });
const base = (a: ReturnType<typeof ids>, winner: boolean) => ({ completedByThisCall: winner, alreadyCompleted: !winner, userId: a.userId, membershipId: a.membershipId, personaEntityId: randomUUID() });
/** What P4 returns to the winning call / to a follower. */
const winnerResult   = (a = ids()) => ({ a, r: issueFinalizationResult(base(a, true), { inviteId: a.inviteId, claimToken: a.claimToken, userId: a.userId, schoolId: a.schoolId, membershipId: a.membershipId }) });
const followerResult = (a = ids()) => ({ a, r: issueFinalizationResult(base(a, false), null) });

/** Captures everything the code logs, at any level. */
function captureLogs() {
    const lines: string[] = [];
    const push = (...x: unknown[]) => { lines.push(x.map(v => typeof v === "string" ? v : JSON.stringify(v)).join(" ")); };
    const spies = (["log", "info", "warn", "error"] as const).map(m => mock.method(console, m, push));
    return { lines, restore: () => spies.forEach(s => s.mock.restore()) };
}

describe("R4.1.2E P6 keys: logical key, physical job id, queue policy", () => {
    it("the logical key is exactly welcome:<inviteId>", () => {
        const id = randomUUID();
        assert.equal(welcomeLogicalKey(id), `welcome:${id}`);
    });
    it("the physical id encodes the one colon (BullMQ rejects ':' in a custom id) and nothing else", () => {
        const id = randomUUID();
        assert.equal(welcomeJobId(id), `welcome_${id}`);
        assert.ok(!welcomeJobId(id).includes(":"));
        assert.equal(welcomeJobId(id).replace("_", ":"), welcomeLogicalKey(id), "the mapping is reversible, so two invitations can never share a physical id");
    });
    it("an id that could break the encoding (colon, underscore, slash, space, empty, over-long, non-string) is refused", () => {
        for (const bad of ["a:b", "a_b", "a/b", "a b", "", "x".repeat(65), "welcome:x", 42, null, undefined, {}, ["a"]])
            assert.equal(isSafeWelcomeId(bad as any), false, String(bad));
        assert.throws(() => welcomeLogicalKey("a:b"));
        assert.throws(() => welcomeJobId("a_b"));
        assert.equal(isSafeWelcomeId(randomUUID()), true);
    });
    it("policy: one attempt, completed jobs kept 30 days, failed jobs 90 days, by AGE (a count window would shrink under load)", () => {
        assert.equal(WELCOME_JOB_OPTIONS.attempts, 1);
        assert.deepEqual(WELCOME_JOB_OPTIONS.removeOnComplete, { age: 30 * 86_400 });
        assert.deepEqual(WELCOME_JOB_OPTIONS.removeOnFail, { age: 90 * 86_400 });
        assert.equal(WELCOME_COMPLETED_RETENTION_SECONDS, 2_592_000); assert.equal(WELCOME_FAILED_RETENTION_SECONDS, 7_776_000);
        assert.equal(WELCOME_QUEUE_NAME, "auth-welcome"); assert.notEqual(WELCOME_QUEUE_NAME, "notification", "never the tenant notification queue");
    });
});

describe("R4.1.2E P6 dispatch: only the exact P4 winner result can enqueue", () => {
    it("a genuine winner result enqueues exactly one job: logical key, physical id, identifiers only", async () => {
        const q = fakeQueue(); const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        const { a, r } = winnerResult();
        assert.deepEqual(await svc.dispatch(r), { status: "queued" });
        assert.equal(q.calls.length, 1);
        const [c] = q.calls;
        assert.equal(c.name, WELCOME_JOB_NAME);
        assert.equal(c.opts.jobId, `welcome_${a.inviteId}`);
        assert.equal(c.opts.jobId.replace("_", ":"), welcomeLogicalKey(a.inviteId));
        assert.deepEqual(c.data, { inviteId: a.inviteId, userId: a.userId, schoolId: a.schoolId });
        assert.deepEqual(Object.keys(c.data).sort(), ["inviteId", "schoolId", "userId"], "three identifiers and nothing else");
        assert.equal(c.opts.attempts, 1); assert.deepEqual(c.opts.removeOnComplete, WELCOME_JOB_OPTIONS.removeOnComplete); assert.deepEqual(c.opts.removeOnFail, WELCOME_JOB_OPTIONS.removeOnFail);
    });

    it("the identifiers come from the authority P4 registered, not from anything the caller can pass", async () => {
        const q = fakeQueue(); const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        const { a, r } = winnerResult();
        assert.equal(svc.dispatch.length, 1, "one argument: the P4 result");
        await svc.dispatch(r, { inviteId: "evil", userId: "evil", schoolId: "evil" } as any);
        assert.deepEqual(q.calls[0].data, { inviteId: a.inviteId, userId: a.userId, schoolId: a.schoolId });
        assert.equal(winnerAuthorityOf(r)!.inviteId, a.inviteId);
    });

    const refusedCases: Array<[string, () => unknown]> = [
        ["a follower's alreadyCompleted result",                    () => followerResult().r],
        ["a spread copy of a genuine winner result",                () => ({ ...winnerResult().r })],
        ["Object.assign copy of a genuine winner result",           () => Object.assign({}, winnerResult().r)],
        ["structuredClone-like JSON copy of a winner result",       () => JSON.parse(JSON.stringify(winnerResult().r))],
        ["a hand-built literal with the winner flag",               () => ({ completedByThisCall: true, alreadyCompleted: false, userId: randomUUID(), membershipId: randomUUID(), personaEntityId: randomUUID() })],
        ["a follower's result copied with its flags flipped",       () => ({ ...followerResult().r, completedByThisCall: true, alreadyCompleted: false })],
        ["a prototype child of a genuine winner result",            () => Object.create(winnerResult().r)],
        ["a Proxy around a genuine winner result",                  () => new Proxy(winnerResult().r, {})],
        ["null", () => null], ["undefined", () => undefined], ["a number", () => 7], ["a string", () => "winner"], ["true", () => true], ["an array", () => [winnerResult().r]],
        ["a function", () => () => winnerResult().r], ["an Error (what P4 throws)", () => new Error("ACCEPT_STATE_INCONSISTENT")],
        ["an object carrying the winner's id fields", () => ({ inviteId: randomUUID(), userId: randomUUID(), schoolId: randomUUID(), completedByThisCall: true })],
    ];
    for (const [label, make] of refusedCases) {
        it(`refuses ${label} before any queue I/O`, async () => {
            const q = fakeQueue(); const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
            const logs = captureLogs();
            try { assert.deepEqual(await svc.dispatch(make()), { status: "refused", reason: "not_a_winner_result" }); }
            finally { logs.restore(); }
            assert.equal(q.calls.length, 0);
        });
    }

    it("the flag cannot be flipped in place: the P4 result is frozen", () => {
        const { r } = followerResult();
        assert.equal(Object.isFrozen(r), true);
        try { (r as any).completedByThisCall = true; } catch { /* strict mode throws, sloppy mode ignores: either way the value must not change */ }
        assert.equal(r.completedByThisCall, false); assert.equal(r.alreadyCompleted, true);
        assert.equal(winnerAuthorityOf(r), null);
    });

    it("P4 failure cannot reach P6: what an orchestrator holds after P4 threw is refused", async () => {
        const q = fakeQueue(); const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        const logs = captureLogs();
        try {
            let held: unknown;
            try { throw Object.assign(new Error("ACCEPT_IN_PROGRESS"), { code: "ACCEPT_IN_PROGRESS" }); } catch (e) { held = e; }
            assert.equal((await svc.dispatch(held)).status, "refused");
            assert.equal((await svc.dispatch(undefined)).status, "refused");
        } finally { logs.restore(); }
        assert.equal(q.calls.length, 0);
    });

    it("a sweep/reconciliation-style caller cannot acquire authority: building a result from persisted rows gives an object with no authority", async () => {
        const q = fakeQueue(); const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        const a = ids();
        // what a sweep can see: the persisted invite and user ids
        const fromRows = { completedByThisCall: true, alreadyCompleted: false, userId: a.userId, membershipId: a.membershipId, personaEntityId: randomUUID(), inviteId: a.inviteId, schoolId: a.schoolId };
        const logs = captureLogs();
        try { assert.equal((await svc.dispatch(fromRows)).status, "refused"); assert.equal((await svc.dispatch(Object.freeze(fromRows))).status, "refused"); }
        finally { logs.restore(); }
        assert.equal(winnerAuthorityOf(fromRows), null);
        assert.equal(q.calls.length, 0);
    });

    it("a winner result dispatched twice (same object, or two service instances) offers the SAME physical id both times, so the queue can dedupe", async () => {
        const q1 = fakeQueue(); const q2 = fakeQueue();
        const { r } = winnerResult();
        await new InviteWelcomeDispatchService({ welcomeQueue: q1.port }).dispatch(r);
        await new InviteWelcomeDispatchService({ welcomeQueue: q1.port }).dispatch(r);
        await new InviteWelcomeDispatchService({ welcomeQueue: q2.port }).dispatch(r);
        assert.equal(new Set([...q1.calls, ...q2.calls].map(c => c.opts.jobId)).size, 1);
    });

    it("different invitations produce different physical ids", async () => {
        const q = fakeQueue(); const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        await svc.dispatch(winnerResult().r); await svc.dispatch(winnerResult().r);
        assert.equal(new Set(q.calls.map(c => c.opts.jobId)).size, 2);
    });

    it("dispatch inside an open tenant transaction is refused (P6 runs only after P4 has committed)", async () => {
        const q = fakeQueue(); const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        const logs = captureLogs();
        try {
            const out = await TenantContext.run({ tenantSchema: "s", schoolId: "x", tx: {} as any }, () => svc.dispatch(winnerResult().r));
            assert.deepEqual(out, { status: "refused", reason: "open_tenant_transaction" });
        } finally { logs.restore(); }
        assert.equal(q.calls.length, 0);
    });
});

describe("R4.1.2E P6 dispatch: best effort, never throws, never retries", () => {
    it("a rejected enqueue is contained: outcome failed, one sanitised line, no retry", async () => {
        const q = fakeQueue(async () => { throw new Error("connect ECONNREFUSED 10.0.0.5:6379 for victim@example.test"); });
        const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        const { a, r } = winnerResult();
        const logs = captureLogs(); let out: any;
        try { out = await svc.dispatch(r); } finally { logs.restore(); }
        assert.deepEqual(out, { status: "failed" });
        assert.equal(q.calls.length, 1, "no retry loop in the accept path");
        const line = logs.lines.join("\n");
        assert.match(line, new RegExp(`invite ${a.inviteId}`)); assert.match(line, /Error: connect ECONNREFUSED/);
        assert.ok(!line.includes("victim@example.test"), "an address echoed by an error is masked"); assert.ok(!line.includes(a.claimToken));
        assert.ok(line.length < 400, "bounded");
    });

    it("a queue that throws synchronously, or returns a non-promise, is contained too", async () => {
        const boom = new InviteWelcomeDispatchService({ welcomeQueue: { add: () => { throw new TypeError("sync boom"); } } as any });
        const logs = captureLogs();
        try {
            assert.deepEqual(await boom.dispatch(winnerResult().r), { status: "failed" });
            assert.deepEqual(await new InviteWelcomeDispatchService({ welcomeQueue: { add: () => undefined } as any }).dispatch(winnerResult().r), { status: "queued" });
        } finally { logs.restore(); }
    });

    it("a queue that never answers is abandoned after the timeout, and the late outcome cannot become an unhandled rejection", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        let rejectLater!: (e: Error) => void;
        const q = fakeQueue(() => new Promise((_, rej) => { rejectLater = rej; }));
        const svc = new InviteWelcomeDispatchService({ welcomeQueue: q.port });
        const logs = captureLogs();
        try {
            const pending = svc.dispatch(winnerResult().r);
            t.mock.timers.tick(INVITE_P6_ENQUEUE_TIMEOUT_MS);
            assert.deepEqual(await pending, { status: "failed" });
            rejectLater(new Error("late failure"));                      // would crash the process if it were unhandled
            await new Promise(r => setImmediate(r));
            assert.match(logs.lines.join("\n"), /timed out after 3000 ms/);
        } finally { logs.restore(); }
    });

    it("the claim token is redacted even when an error message contains it", async () => {
        const a = ids(); const r = issueFinalizationResult(base(a, true), { inviteId: a.inviteId, claimToken: a.claimToken, userId: a.userId, schoolId: a.schoolId, membershipId: a.membershipId });
        const svc = new InviteWelcomeDispatchService({ welcomeQueue: fakeQueue(async () => { throw new Error(`bad payload ${a.claimToken}`); }).port });
        const logs = captureLogs();
        try { await svc.dispatch(r); } finally { logs.restore(); }
        assert.ok(!logs.lines.join("\n").includes(a.claimToken));
    });
});

describe("R4.1.2E P6 log hygiene", () => {
    it("keeps the class name, masks addresses, JWTs and long tokens, collapses whitespace and bounds the length", () => {
        const text = safeFailureText(new RangeError(`550 5.1.1 <someone@example.test> rejected\n  token=${"a".repeat(40)} jwt=eyJhbGciOi.eyJzdWIiOi.sig-nature`), ["s3cret-value"]);
        assert.match(text, /^RangeError: /);
        for (const leak of ["someone@example.test", "a".repeat(40), "eyJhbGciOi"]) assert.ok(!text.includes(leak), leak);
        assert.ok(!text.includes("\n"));
        assert.ok(safeFailureText(new Error("x".repeat(5000))).length <= 200);
        assert.ok(!safeFailureText(new Error("the s3cret-value is here"), ["s3cret-value"]).includes("s3cret-value"));
        assert.match(safeFailureText("plain string"), /^Error: plain string$/); assert.match(safeFailureText(undefined), /^Error:/);
    });
});

describe("R4.1.2E P6 worker side: payload validation happens before any database read", () => {
    it("a job whose data is not exactly three safe identifiers is skipped without touching the database or the mailer", async () => {
        const touched: string[] = [];
        const trap = new Proxy({}, { get: (_t, p) => { touched.push(String(p)); throw new Error("must not be reached"); } });
        const svc = new InviteWelcomeDeliveryService({ prismaClient: trap as any, authMessageService: trap as any, urlService: trap as any });
        const logs = captureLogs();
        try {
            for (const bad of [null, undefined, 5, "x", [], {}, { inviteId: randomUUID() }, { inviteId: "a:b", userId: randomUUID(), schoolId: randomUUID() },
                               { inviteId: randomUUID(), userId: 7, schoolId: randomUUID() }, { inviteId: randomUUID(), userId: randomUUID(), schoolId: "../etc" }])
                assert.deepEqual(await svc.deliver(bad), { status: "skipped", reason: "invalid_payload" });
        } finally { logs.restore(); }
        assert.deepEqual(touched, []);
    });
});

describe("R4.1.2E P6 boundaries (static): dormant, no schema change, authority stays private, P1 to P5 untouched", () => {
    const files = walk(SRC);
    it("finalization-authority is imported only by P4, P5 and the P6 dispatcher: no sweep, controller, use case or worker can reach winner authority", () => {
        const importers = files.filter(f => /from\s+["'][^"']*finalization-authority["']/.test(strip(readFileSync(f, "utf8")))).map(f => relative(SRC, f).replace(/\\/g, "/")).sort();
        assert.deepEqual(importers, [
            "modules/auth/services/invite-public-finalization.service.ts",
            "modules/auth/services/invite-session-issuance.service.ts",
            "modules/auth/services/invite-welcome-dispatch.service.ts",
        ]);
    });
    it("only the container, the queue file and the worker side reference the P6 services; the endpoint, controller, use cases, routes and sweep do not", () => {
        const users = files.filter(f => /invite-welcome|InviteWelcome|auth-welcome|authWelcome|inviteWelcome/.test(strip(readFileSync(f, "utf8")))).map(f => relative(SRC, f).replace(/\\/g, "/")).sort();
        assert.deepEqual(users, [
            "infrastructure/jobs/index.ts",
            "infrastructure/jobs/queues/auth-welcome.queue.ts",
            "infrastructure/jobs/workers/auth-welcome.processor.ts",
            "infrastructure/jobs/workers/auth-welcome.worker.ts",
            "modules/auth/auth.container.ts",
            "modules/auth/domain/invite-welcome.constants.ts",
            "modules/auth/services/invite-welcome-delivery.service.ts",
            "modules/auth/services/invite-welcome-dispatch.service.ts",
        ]);
        for (const dormant of ["modules/auth/usecases/accept-invite.usecase.ts", "modules/auth/controllers/auth.controller.ts", "modules/auth/routes/auth.routes.ts"])
            assert.doesNotMatch(read(dormant), /welcome-dispatch|InviteWelcome|inviteWelcome/i, `${dormant} must stay unwired`);
    });
    it("P1 to P5 sources do not import or mention the P6 modules (P6 is called by the future endpoint orchestrator, never from inside P1 to P5)", () => {
        for (const p of ["invite-claim.service.ts", "invite-user-resolution.service.ts", "invite-tenant-acceptance.service.ts", "invite-public-finalization.service.ts", "invite-session-issuance.service.ts", "finalization-authority.ts"])
            assert.doesNotMatch(strip(read(`modules/auth/services/${p}`)), /welcome/i, p);
    });
    it("P6 sources have no database transaction, no session or token minting, no tenant client and no queue/worker construction outside the registry", () => {
        for (const p of ["modules/auth/services/invite-welcome-dispatch.service.ts", "modules/auth/services/invite-welcome-delivery.service.ts"]) {
            const s = strip(read(p));
            assert.doesNotMatch(s, /\$transaction|getTenantClient|withTenantTransaction|AuthSessionService|TokenService|\.issue\(|claimToken\s*[:=]\s*[^,;]*\bjob\b/, p);
        }
        assert.doesNotMatch(strip(read("modules/auth/services/invite-welcome-delivery.service.ts")), /TenantContext/, "the worker needs and opens no tenant context");
        assert.doesNotMatch(strip(read("infrastructure/jobs/workers/auth-welcome.processor.ts")) + strip(read("infrastructure/jobs/workers/auth-welcome.worker.ts")), /TenantContext/);
    });
    it("the job carries identifiers only: the type has exactly inviteId, userId and schoolId", () => {
        const decl = /export interface AuthWelcomeJob \{([\s\S]*?)\}/.exec(read("modules/auth/domain/invite-welcome.constants.ts"))![1];
        assert.deepEqual([...decl.matchAll(/(\w+):\s*string/g)].map(m => m[1]), ["inviteId", "userId", "schoolId"]);
    });
    it("no schema change: no welcome/outbox table or migration, and the public schema has no welcome model", () => {
        const api = join(process.cwd(), "prisma");
        assert.doesNotMatch(readFileSync(join(api, "public.prisma"), "utf8"), /model\s+\w*(Welcome|EmailOutbox|MailOutbox)\w*/i);
        for (const dir of ["migrations", "tenant-migrations"]) for (const m of readdirSync(join(api, dir))) assert.doesNotMatch(m, /welcome|email_?outbox|mail_?outbox/i, `${dir}/${m}`);
    });
    it("the worker keeps a single attempt and never replays a stalled job, and goes through the registry", () => {
        const s = strip(read("infrastructure/jobs/workers/auth-welcome.worker.ts"));
        assert.match(s, /createWorker<AuthWelcomeJob>\(/); assert.match(s, /maxStalledCount:\s*0/); assert.match(s, /WELCOME_QUEUE_NAME/);
        assert.doesNotMatch(s, /new\s+Worker\b/);
        assert.match(strip(read("infrastructure/jobs/queues/auth-welcome.queue.ts")), /createQueue<AuthWelcomeJob>\(/);
    });
});

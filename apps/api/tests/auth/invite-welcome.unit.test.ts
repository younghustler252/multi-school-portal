/* R4.1.2E (P6): pure checks (no database, no Redis): job identity and options, log sanitising, dispatch authority and failure containment, and the "P6 stays
   inside its slice" static guards. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { issueFinalizationResult } from "../../src/modules/auth/services/finalization-authority";
import { InviteWelcomeDispatchService, WELCOME_ENQUEUE_TIMEOUT_MS } from "../../src/modules/auth/services/invite-welcome-dispatch.service";
import { InviteWelcomeDeliveryService } from "../../src/modules/auth/services/invite-welcome-delivery.service";
import { sanitizeForLog, LOG_MESSAGE_LIMIT } from "../../src/modules/auth/services/welcome-log";
import { welcomeDedupeKey, welcomeJobId } from "../../src/modules/auth/domain/invite-welcome.keys";
import { WELCOME_JOB_OPTIONS, WELCOME_RETENTION_SECONDS } from "../../src/infrastructure/jobs/queues/auth-welcome.job";

const SRC = join(process.cwd(), "src");
const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const code = (s: string) => s.split("\n").filter(l => !/^\s*(\/\/|\/\*|\*|\|)/.test(l)).join("\n");
const walk = (d: string, out: string[] = []): string[] => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== "generated" && n !== "node_modules") walk(p, out); } else if (p.endsWith(".ts")) out.push(p); } return out; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const SECRET_CLAIM = "CLAIM-TOKEN-0123456789abcdefABCDEF0123456789xyz";
const base = { userId: "u1", membershipId: "m1", personaEntityId: "e1" };
const winner = (inviteId = "inv-1") => issueFinalizationResult({ ...base, completedByThisCall: true, alreadyCompleted: false }, { inviteId, claimToken: SECRET_CLAIM, userId: "u1", schoolId: "s1", membershipId: "m1" });
const follower = () => issueFinalizationResult({ ...base, completedByThisCall: false, alreadyCompleted: true }, null);

/** Captures console output for the duration of fn. */
async function capture<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
    const lines: string[] = []; const o = { w: console.warn, e: console.error, l: console.log };
    console.warn = console.error = console.log = (...a: any[]) => { lines.push(a.join(" ")); };
    try { return { value: await fn(), out: lines.join("\n") }; } finally { console.warn = o.w; console.error = o.e; console.log = o.l; }
}

describe("job identity and options", () => {
    it("logical key welcome:<id>, physical id welcome_<id> (BullMQ forbids ':'); unsafe ids are refused rather than encoded", () => {
        assert.equal(welcomeDedupeKey("abc-123"), "welcome:abc-123"); assert.equal(welcomeJobId("abc-123"), "welcome_abc-123");
        assert.notEqual(welcomeJobId("a-b"), welcomeJobId("a-c"));
        for (const bad of ["a:b", "a b", "", "x".repeat(65), "a/b", "a_b", "é", null as any, undefined as any, 5 as any]) { assert.throws(() => welcomeJobId(bad)); assert.throws(() => welcomeDedupeKey(bad)); }
    });
    it("one attempt, AGE-based retention only (count-based would free ids), identical for completed and failed jobs, 30 days", () => {
        assert.equal(WELCOME_JOB_OPTIONS.attempts, 1);
        assert.deepEqual(WELCOME_JOB_OPTIONS.removeOnComplete, { age: WELCOME_RETENTION_SECONDS });
        assert.deepEqual(WELCOME_JOB_OPTIONS.removeOnFail, { age: WELCOME_RETENTION_SECONDS });
        assert.equal(WELCOME_RETENTION_SECONDS, 30 * 24 * 60 * 60);
        assert.equal("count" in (WELCOME_JOB_OPTIONS.removeOnComplete as object), false);
    });
});

describe("log sanitising", () => {
    it("redacts addresses, URLs and long tokens, keeps the error class, and bounds the length", () => {
        const s = sanitizeForLog(new Error(`550 5.1.1 <victim@example.com> rejected via smtp://user:pass@mail.example.com:587 key=${SECRET_CLAIM}`));
        assert.match(s, /^Error: /); assert.doesNotMatch(s, /victim@example\.com|user:pass|mail\.example\.com|CLAIM-TOKEN/);
        assert.match(s, /\[email\]/); assert.match(s, /\[url\]/);
        const long = sanitizeForLog(new TypeError("x".repeat(5000)));
        assert.ok(long.length <= LOG_MESSAGE_LIMIT + 30); assert.match(long, /^TypeError: /);
        assert.equal(sanitizeForLog("plain string"), "string: plain string");
    });
});

describe("dispatch: winner-only, bounded, never throws", () => {
    const make = (enqueue: (id: string) => Promise<any>, ms = 200) => new InviteWelcomeDispatchService({ welcomeEnqueuer: enqueue, welcomeEnqueueTimeoutMs: ms });

    it("the production timeout is a small bound", () => { assert.ok(WELCOME_ENQUEUE_TIMEOUT_MS > 0 && WELCOME_ENQUEUE_TIMEOUT_MS <= 3000); });

    it("only the winner's object dispatches; it enqueues exactly the invite id from the authority, and nothing else is passed on", async () => {
        const calls: unknown[][] = []; const svc = make(async (...a) => { calls.push(a); return "queued"; });
        const { value, out } = await capture(() => svc.dispatch(winner("inv-42")));
        assert.equal(value, "queued"); assert.deepEqual(calls, [["inv-42"]]);
        assert.equal(out.includes(SECRET_CLAIM), false);
    });

    it("queue outcomes are passed through: duplicate stays duplicate", async () => {
        assert.equal(await make(async () => "duplicate").dispatch(winner()), "duplicate");
    });

    it("a follower, a spread copy, a literal, a prototype child, a flipped flag and non-objects are refused BEFORE any queue I/O", async () => {
        let calls = 0; const svc = make(async () => { calls++; return "queued"; });
        const w = winner();
        const literal = { ...base, completedByThisCall: true, alreadyCompleted: false };
        const flipped = { ...follower(), completedByThisCall: true, alreadyCompleted: false };
        const { value, out } = await capture(async () => { const r: string[] = []; for (const bad of [follower(), { ...w }, literal, Object.create(w), flipped, null, undefined, "x", 7, []]) r.push(await svc.dispatch(bad)); return r; });
        assert.deepEqual(value, Array(10).fill("not_winner")); assert.equal(calls, 0);
        assert.equal(out.includes("inv-1"), false, "a refusal logs no identifier at all");
    });

    it("a frozen result cannot be turned into a winner, and a P4 that returned nothing (it failed) has nothing to dispatch", async () => {
        const f = follower(); try { (f as any).completedByThisCall = true; } catch { /* strict mode throws */ }
        assert.equal(await make(async () => "queued").dispatch(f), "not_winner");
        assert.equal(await make(async () => "queued").dispatch(undefined), "not_winner");
    });

    it("a rejected, a synchronously throwing and a non-Error failure all become `failed` without throwing; logs carry the invite id only", async () => {
        for (const enq of [async () => { throw new Error(`down for victim@example.com ${SECRET_CLAIM}`); }, () => { throw new TypeError("sync"); }, async () => { throw "string failure"; }, () => Promise.reject(undefined)]) {
            const { value, out } = await capture(() => make(enq as any).dispatch(winner("inv-9")));
            assert.equal(value, "failed"); assert.match(out, /inv-9/); assert.doesNotMatch(out, /victim@example|CLAIM-TOKEN/);
        }
    });

    it("a hung enqueue returns `failed` after the bound, not after the hang", async () => {
        const t0 = Date.now();
        const { value } = await capture(() => make(() => new Promise(() => { /* never settles */ }), 150).dispatch(winner()));
        const took = Date.now() - t0; assert.equal(value, "failed"); assert.ok(took >= 140 && took < 1000, `took ${took} ms`);
    });

    it("regression guard: a rejection that arrives AFTER the timeout already answered raises no unhandledRejection (Promise.race handles the loser)", async () => {
        const seen: unknown[] = []; const saved = process.listeners("unhandledRejection");
        process.removeAllListeners("unhandledRejection"); process.on("unhandledRejection", r => { seen.push(r); });
        try {
            const { value } = await capture(() => make(() => new Promise((_, rej) => setTimeout(() => rej(new Error("Connection is closed.")), 300)), 100).dispatch(winner()));
            assert.equal(value, "failed");
            await sleep(600);                                                    // the abandoned attempt rejects now
            assert.deepEqual(seen, [], "nothing escaped as an unhandled rejection");
        } finally { process.removeAllListeners("unhandledRejection"); for (const l of saved) process.on("unhandledRejection", l as any); }
    });

    it("dispatching twice with the same winner calls the queue twice with the same id: deduplication is the queue's job, and the outcome says duplicate", async () => {
        const seenIds: string[] = []; let n = 0;
        const svc = make(async id => { seenIds.push(id); return n++ === 0 ? "queued" : "duplicate"; });
        const w = winner("inv-dup"); assert.deepEqual([await svc.dispatch(w), await svc.dispatch(w)], ["queued", "duplicate"]); assert.deepEqual(seenIds, ["inv-dup", "inv-dup"]);
    });
});

describe("delivery: a payload read back from Redis is verified before anything is read or sent", () => {
    it("non-string ids, unsafe ids and a dedupeKey that does not match are skipped as malformed without touching the database", async () => {
        const prisma: any = new Proxy({}, { get: () => { throw new Error("database must not be touched"); } });
        const svc = new InviteWelcomeDeliveryService({ prismaClient: prisma, authMessageService: { sendEmail: async () => { throw new Error("must not send"); } } as any, urlService: {} as any });
        const bad = [undefined, null, {}, { inviteId: 5 }, { inviteId: "a:b", dedupeKey: "welcome:a:b" }, { inviteId: "abc" }, { inviteId: "abc", dedupeKey: "welcome:other" }, { inviteId: "abc", dedupeKey: "invite-accepted:abc" }];
        const { value } = await capture(async () => { const r: unknown[] = []; for (const j of bad) r.push(await svc.deliver(j as any)); return r; });
        for (const v of value) assert.deepEqual(v, { outcome: "skipped", reason: "malformed_job" });
    });
});

describe("P6 stays inside its slice (static guards)", () => {
    const files = ["src/modules/auth/services/invite-welcome-dispatch.service.ts", "src/modules/auth/services/invite-welcome-delivery.service.ts", "src/modules/auth/services/welcome-log.ts",
        "src/modules/auth/domain/invite-welcome.keys.ts", "src/infrastructure/jobs/queues/auth-welcome.job.ts", "src/infrastructure/jobs/queues/auth-welcome.queue.ts", "src/infrastructure/jobs/workers/auth-welcome.worker.ts"];
    const all = files.map(f => [f, code(read(f))] as const);
    for (const [what, re] of [
        ["the claim token or any token", /claimToken|accessToken|refreshToken|tokenHash|jwt/i], ["sessions or credentials (P5)", /authSession|RefreshToken|passwordHash|passwordService/],
        ["tenant data", /getTenantClient|withTenantTransaction|tenantPoolManager|TenantContext|\.membership\b/], ["writes to Invite, User or UserSchool (P4)", /\.(update|updateMany|upsert|create|delete|deleteMany)\s*\(/],
        ["the sweep / reconciliation", /sweep|reconcil/i], ["an in-memory dedupe", /new (Set|Map)\(|WeakSet/], ["a retry loop", /while\s*\(|for\s*\(\s*let\s+attempt|setInterval/],
    ] as const) it(`does not touch ${what}`, () => { for (const [f, c] of all) assert.doesNotMatch(c, re, f); });

    it("reads authority only through winnerAuthorityOf and uses only its invite id", () => {
        const d = code(read(files[0]));
        assert.match(d, /winnerAuthorityOf\(finalization\)/); assert.match(d, /authority\.inviteId/); assert.doesNotMatch(d, /authority\.(claimToken|userId|schoolId|membershipId)/);
    });
    it("only P4 can mint winner authority: no other source file calls issueFinalizationResult", () => {
        const offenders = walk(SRC).filter(f => /issueFinalizationResult\(/.test(code(readFileSync(f, "utf8")))).map(f => f.slice(SRC.length + 1)).filter(f => f !== "modules/auth/services/finalization-authority.ts" && f !== "modules/auth/services/invite-public-finalization.service.ts");
        assert.deepEqual(offenders, []);
    });
    it("P2, P3, P4 and P5 do not know about the welcome email (it is not part of their transactions)", () => {
        for (const f of ["invite-claim", "invite-user-resolution", "invite-tenant-acceptance", "invite-public-finalization", "invite-session-issuance"]) assert.doesNotMatch(code(read(`src/modules/auth/services/${f}.service.ts`)), /welcome/i, f);
    });
    it("dormant: the accept use case, controllers and routes do not reference P6; the container registers it; the worker is started once by initWorkers()", () => {
        assert.doesNotMatch(read("src/modules/auth/usecases/accept-invite.usecase.ts"), /inviteWelcome|welcomeDispatch|InviteWelcome/);
        const c = read("src/modules/auth/auth.container.ts");
        assert.match(c, /inviteWelcomeDispatchService:\s*asClass\(InviteWelcomeDispatchService\)/); assert.match(c, /inviteWelcomeDeliveryService:\s*asClass\(InviteWelcomeDeliveryService\)/);
        const idx = read("src/infrastructure/jobs/index.ts");
        assert.equal((idx.match(/auth-welcome\.worker/g) ?? []).length, 1);
    });
    it("the queue and worker use the shared registry (createQueue / createWorker); the job file opens no connection", () => {
        assert.match(read(files[5]), /createQueue</); assert.match(read(files[6]), /createWorker</);
        assert.doesNotMatch(code(read(files[4])), /createQueue|createWorker|redisConnection|new Queue|new Worker/);
    });
    it("the worker resolves the delivery service per job from a fresh scope and passes only the job payload", () => {
        const w = code(read(files[6]));
        assert.match(w, /container\.createScope\(\)\.resolve<InviteWelcomeDeliveryService>\("inviteWelcomeDeliveryService"\)/); assert.match(w, /service\.deliver\(job\.data\)/);
    });
    it("delivery sends only through AuthMessageService (the auth.welcome template) to the persisted user's email", () => {
        const d = code(read(files[1]));
        assert.equal([...d.matchAll(/this\.message\.sendEmail\(/g)].length, 1); assert.match(d, /sendEmail\("auth\.welcome", user\.email,/); assert.doesNotMatch(d, /invite\.email,|job\.email|\.to\b/);
    });
});

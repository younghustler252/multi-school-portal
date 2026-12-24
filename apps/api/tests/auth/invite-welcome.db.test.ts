/*
| R4.1.2E: P6 welcome-email delivery on REAL PostgreSQL, REAL Redis and REAL BullMQ (isolated key prefix per run).
| P3 and P4 run for real, so every winner/follower object is the one P4 genuinely returned; P5 runs for real where a session must stay untouched.
| The ONLY fake is the mail transport: AuthMessageService, the `auth.welcome` template, UrlService and the school/user reads are production code, and the transport records
| what it was asked to send. No real provider is exercised and none is claimed.
| Redis is required: locally the Redis cases skip when it is absent, in CI its absence is a FAILURE (same rule as worker-lifecycle.redis.test.ts).
*/
import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Redis } from "ioredis";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { buildTenantAcceptanceWorld, TenantAcceptanceWorld } from "../helpers/tenant-acceptance-world";

// A non-UTC session time zone, forced before the client exists (parity with the P4/P5 suites).
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = parseInt(process.env.REDIS_PORT ?? "6379", 10);
const PREFIX = `r412e-${process.pid}-${Date.now() % 1_000_000}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return; await sleep(40); }
    assert.fail(`timed out waiting for ${what}`);
};

let redisUp = false;
const probe = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null, lazyConnect: true, retryStrategy: () => null });
probe.on("error", () => {});
const redisIt = (name: string, fn: () => Promise<void>, timeout = 60_000) => it(name, { timeout }, async (t) => {
    if (!redisUp) return t.skip(`Redis is not reachable at ${HOST}:${PORT}`);
    await fn();
});

/** Captures everything logged at any level while `fn` runs. */
async function logged<T>(fn: () => Promise<T>): Promise<{ value: T; text: string }> {
    const lines: string[] = [];
    const push = (...x: unknown[]) => { lines.push(x.map(v => typeof v === "string" ? v : v instanceof Error ? `${v.name}: ${v.message}` : JSON.stringify(v)).join(" ")); };
    const spies = (["log", "info", "warn", "error"] as const).map(m => mock.method(console, m, push));
    try { const value = await fn(); return { value, text: lines.join("\n") }; }
    finally { spies.forEach(s => s.mock.restore()); }
}

describe("R4.1.2E P6 welcome-email delivery (real PostgreSQL, Redis and BullMQ)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: TenantAcceptanceWorld;
    let mods: any;
    let p4: any, p5: any, sessions: any, delivery: any, urls: any;
    let n = 0;
    const tag = randomBytes(4).toString("hex");
    const schools: string[] = [];
    /** Production always has the PlatformSettings row the template's {{platform.name}} comes from; a fresh test database does not. Seeded only when absent, removed afterwards. */
    let seededSettingsId: string | null = null;

    // ── the mail transport: the only fake ─────────────────────────────────────────────────────────────────────────────────────────────────
    const mailCalls: Array<{ to: string; letter: any; tenantContextWasOpen: boolean }> = [];
    let mailBehaviour: (to: string, letter: any) => Promise<void> = async () => {};
    const mailTransport: any = {
        sendLetter: async (to: string, letter: any) => {
            mailCalls.push({ to, letter, tenantContextWasOpen: mods.tenant.TenantContext.getSafe() !== null });
            await mailBehaviour(to, letter);
        },
    };
    const mailTo = (email: string) => mailCalls.filter(c => c.to === email);

    before(async () => {
        const [probeResult] = await Promise.allSettled([probe.connect().then(() => probe.ping())]);
        if (probeResult.status === "fulfilled") redisUp = true;
        else if (process.env.CI) throw new Error(`CI must provide Redis at ${HOST}:${PORT}; these tests must not silently skip there (${(probeResult.reason as Error).message})`);

        w = await buildTenantAcceptanceWorld();
        if (!(await w.prisma.platformSettings.findFirst())) seededSettingsId = (await w.prisma.platformSettings.create({ data: { platformName: "SchoolOS Test", shortName: "SchoolOS", supportEmail: "support@schoolos.test" } })).id;
        mods = {
            fin:      await import("../../src/modules/auth/services/invite-public-finalization.service"),
            iss:      await import("../../src/modules/auth/services/invite-session-issuance.service"),
            sess:     await import("../../src/modules/auth/services/auth-session.service"),
            tok:      await import("../../src/shared/services/token.service"),
            hash:     await import("../../src/modules/auth/services/token-hash.service"),
            repo:     await import("../../src/modules/auth/repositories/refresh-token.repository.impl"),
            dispatch: await import("../../src/modules/auth/services/invite-welcome-dispatch.service"),
            deliver:  await import("../../src/modules/auth/services/invite-welcome-delivery.service"),
            msg:      await import("../../src/modules/auth/services/auth-message.service"),
            url:      await import("../../src/shared/services/url.service"),
            keys:     await import("../../src/modules/auth/domain/invite-welcome.constants"),
            proc:     await import("../../src/infrastructure/jobs/workers/auth-welcome.processor"),
            reg:      await import("../../src/infrastructure/jobs/lifecycle/resource-registry"),
            tenant:   await import("../../src/infrastructure/database/prisma/tenant.context"),
        };
        const tokens = new mods.tok.TokenService(); const hasher = new mods.hash.TokenHashService();
        const refreshRepo = new mods.repo.RefreshTokenRepositoryImpl({ prismaClient: w.prisma });
        sessions = new mods.sess.AuthSessionService({ tokenService: tokens, refreshTokenRepository: refreshRepo, tokenHashService: hasher });
        p4 = new mods.fin.InvitePublicFinalizationService({ prismaClient: w.prisma, inviteRepository: w.invites });
        p5 = new mods.iss.InviteSessionIssuanceService({ prismaClient: w.prisma, authSessionService: sessions });
        urls = new mods.url.UrlService();
        delivery = new mods.deliver.InviteWelcomeDeliveryService({
            prismaClient: w.prisma, urlService: urls,
            authMessageService: new mods.msg.AuthMessageService({ prismaClient: w.prisma, mailService: mailTransport }),
        });
    });
    after(async () => {
        try {
            if (schools.length) { await w.prisma.userSchool.deleteMany({ where: { schoolId: { in: schools } } }); await w.prisma.school.deleteMany({ where: { id: { in: schools } } }); }
        } catch { /* best effort */ }
        try { if (seededSettingsId) await w.prisma.platformSettings.delete({ where: { id: seededSettingsId } }); } catch { /* best effort */ }
        await w?.cleanup();
        if (redisUp) {
            const keys = await probe.keys(`${PREFIX}:*`);
            if (keys.length) await probe.del(...keys);
            probe.disconnect();
        }
    });

    // ── fixtures ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
    async function makeSchool(o: { name?: string; customDomain?: string; verified?: boolean } = {}) {
        const label = `${tag}-${++n}`;
        const row = await w.prisma.school.create({ data: {
            name: o.name ?? `Welcome Academy ${label}`, subdomain: `p6-${label}`, email: `p6-${label}@school.test`,
            customDomain: o.customDomain ?? null, customDomainVerifiedAt: o.verified ? new Date() : null,
        } });
        schools.push(row.id);
        return row;
    }

    /** Real P3 then real P4 on a fresh invite; returns the object P4 returned to the winning call. */
    async function winner(o: { schoolId?: string; firstName?: string | null } = {}) {
        const label = `p6-${++n}`;
        const schoolId = o.schoolId ?? (await makeSchool()).id;
        const user = await w.makeUser(label);
        if (o.firstName !== undefined) await w.prisma.user.update({ where: { id: user.id }, data: { firstName: o.firstName } });
        const entity = await w.makeStaff();
        const row = await w.makeInvite(label, { email: user.email, persona: "STAFF" });
        const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { schoolId, personaEntityId: entity.id } });
        const claim = await w.readyClaim(invite.id, user.id);
        const receipt = await w.run(() => w.p3.execute(w.input(claim, invite, w.seed.staffRole)));
        const p4input = { claim, invite: { id: invite.id, schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId }, receipt };
        const fin = await p4.execute(p4input);
        assert.equal(fin.completedByThisCall, true);
        return { user, invite, schoolId, claim, receipt, fin, p4input, session: () => p5.execute({ finalization: fin, meta: { ip: "203.0.113.9", userAgent: "p6-test" } }) };
    }
    type Winner = Awaited<ReturnType<typeof winner>>;

    /** Everything the core acceptance outcome consists of, serialised: P4's rows, the P5 session rows and the tenant side. */
    const coreState = async (s: Winner) => JSON.stringify([
        await w.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } }), await w.prisma.userSchool.findMany({ where: { userId: s.user.id } }),
        await w.invite(s.invite.id), await w.prisma.refreshToken.findMany({ where: { userId: s.user.id }, orderBy: { id: "asc" } }), await w.snapshot(),
    ]);

    // ── one "API/worker instance": its own Redis connection, its own queue, its own registry ──────────────────────────────────────────────
    function instance(o: { queue?: Record<string, unknown>; queueName?: string } = {}) {
        const qn: string = o.queueName ?? mods.keys.WELCOME_QUEUE_NAME;
        const connection = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null });
        connection.on("error", () => {});
        const registry = new mods.reg.JobResourceRegistry();
        const queue = registry.createQueue(qn, { connection: connection as any, prefix: PREFIX, defaultJobOptions: { ...mods.keys.WELCOME_JOB_OPTIONS }, ...(o.queue ?? {}) });
        queue.on("error", () => {});
        const dispatcher = new mods.dispatch.InviteWelcomeDispatchService({ welcomeQueue: queue });
        const inst = {
            connection, registry, queue, dispatcher,
            dispatch: (fin: unknown) => dispatcher.dispatch(fin),
            /** The production worker's options and processor, on this instance's registry. */
            startWorker(extra: Record<string, unknown> = {}, processor?: (job: any) => Promise<unknown>) {
                const worker = registry.createWorker(qn,
                    processor ?? ((job: any) => mods.proc.processAuthWelcomeJob(job, async () => delivery)),
                    { connection: connection as any, prefix: PREFIX, concurrency: 1, maxStalledCount: 0, ...extra });
                worker.on("error", () => {});
                return worker;
            },
            job: (inviteId: string) => queue.getJob(mods.keys.welcomeJobId(inviteId)),
            async jobsFor(inviteId: string) {
                const all = await queue.getJobs(["waiting", "active", "delayed", "prioritized", "completed", "failed"], 0, -1);
                return all.filter((j: any) => j?.data?.inviteId === inviteId);
            },
            async settled(inviteId: string, ms = 20_000) {
                let last: any = null;
                try { await until(`job ${inviteId} to finish`, async () => { last = await inst.job(inviteId); const st = last ? await last.getState() : null; return st === "completed" || st === "failed"; }, ms); }
                catch (e) { const st = last ? await last.getState() : "missing"; throw new Error(`${(e as Error).message} (state ${st}, attemptsMade ${last?.attemptsMade}, stalledCounter ${last?.stalledCounter}, failedReason ${last?.failedReason})`); }
                return { job: last, state: await last.getState() as "completed" | "failed" };
            },
            async close() { await registry.closeAll({ force: false, perCloseTimeoutMs: 4_000 }); connection.disconnect(); },
        };
        return inst;
    }
    /** Runs `fn` with a fresh instance and always closes it, so no worker of one test can take another test's job. */
    async function withInstance<T>(fn: (i: ReturnType<typeof instance>) => Promise<T>): Promise<T> {
        const i = instance();
        try { return await fn(i); } finally { await i.close(); }
    }

    // ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
    describe("only the genuine P4 winner enqueues, exactly one logical job", () => {
        redisIt("1. the winner's result enqueues one job: logical key welcome:<inviteId>, physical id welcome_<inviteId>, identifiers only; no database row changes", async () => {
            await withInstance(async i => {
                const s = await winner();
                const before = await coreState(s);
                assert.deepEqual(await i.dispatch(s.fin), { status: "queued" });
                const job = await i.job(s.invite.id);
                assert.ok(job, "the job exists under the physical id");
                assert.equal(job.id, `welcome_${s.invite.id}`);
                assert.equal(job.id!.replace("_", ":"), mods.keys.welcomeLogicalKey(s.invite.id));
                assert.equal(job.name, "welcome");
                assert.deepEqual(job.data, { inviteId: s.invite.id, userId: s.user.id, schoolId: s.schoolId });
                assert.equal(job.opts.attempts, 1);
                assert.deepEqual(job.opts.removeOnComplete, { age: 2_592_000 }); assert.deepEqual(job.opts.removeOnFail, { age: 7_776_000 });
                assert.equal(await job.getState(), "waiting", "no worker is running: nothing was sent by the dispatch itself");
                assert.equal((await i.jobsFor(s.invite.id)).length, 1);
                assert.equal(await i.connection.exists(`${PREFIX}:${mods.keys.WELCOME_QUEUE_NAME}:welcome_${s.invite.id}`), 1);
                assert.equal(await coreState(s), before, "P6 dispatch writes nothing to the public or tenant database");
                assert.equal(mailTo(s.user.email).length, 0);
            });
        });

        redisIt("2. a follower's alreadyCompleted result (real P4 retry), a spread copy, a fabricated object, a flipped flag and non-objects cannot enqueue or send", async () => {
            await withInstance(async i => {
                const s = await winner();
                const follower = await p4.execute(s.p4input);                      // the invite is already COMPLETED by the same user: the idempotent follower path
                assert.equal(follower.alreadyCompleted, true); assert.equal(follower.completedByThisCall, false);
                const attempts: unknown[] = [
                    follower,
                    { ...s.fin },
                    { ...follower, completedByThisCall: true, alreadyCompleted: false },
                    { completedByThisCall: true, alreadyCompleted: false, userId: s.user.id, membershipId: s.receipt.membershipId, personaEntityId: s.receipt.personaEntityId },
                    Object.create(s.fin), new Proxy(s.fin, {}), JSON.parse(JSON.stringify(s.fin)),
                    null, undefined, 1, "x", [], () => s.fin,
                ];
                i.startWorker();
                const { value } = await logged(async () => { const out = []; for (const a of attempts) out.push(await i.dispatch(a)); return out; });
                assert.ok(value.every(v => v.status === "refused"), JSON.stringify(value));
                await sleep(400);
                assert.ok(!(await i.job(s.invite.id)), "nothing reached the queue");
                assert.equal(mailTo(s.user.email).length, 0, "nothing was sent");
            });
        });

        redisIt("3. a P4 failure cannot reach P6, and a sweep/reconciliation-style caller (persisted rows only) cannot acquire winner authority", async () => {
            await withInstance(async i => {
                const label = `p6-${++n}`;
                const school = await makeSchool(); const user = await w.makeUser(label); const entity = await w.makeStaff();
                const row = await w.makeInvite(label, { email: user.email });
                const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { schoolId: school.id, personaEntityId: entity.id } });
                const claim = await w.readyClaim(invite.id, user.id);
                const receipt = await w.run(() => w.p3.execute(w.input(claim, invite, w.seed.staffRole)));
                await w.prisma.invite.update({ where: { id: invite.id }, data: { revokedAt: new Date() } });      // P4 must now refuse
                let held: unknown = null;
                try { await p4.execute({ claim, invite: { id: invite.id, schoolId: school.id, persona: invite.persona, personaEntityId: invite.personaEntityId }, receipt }); assert.fail("P4 should have refused"); }
                catch (e) { held = e; }
                i.startWorker();
                const failedP4 = await logged(() => i.dispatch(held));
                assert.equal(failedP4.value.status, "refused");

                // what a sweep can see after the fact: the persisted, COMPLETED-looking row, and the ids on it
                const done = await winner();
                const persisted = await w.invite(done.invite.id);
                const fromRows = { completedByThisCall: true, alreadyCompleted: false, userId: persisted.acceptedUserId, membershipId: done.receipt.membershipId, personaEntityId: done.receipt.personaEntityId, inviteId: persisted.id, schoolId: persisted.schoolId };
                const sweepish = await logged(async () => [await i.dispatch(fromRows), await i.dispatch(Object.freeze({ ...fromRows })), await i.dispatch(persisted)]);
                assert.ok(sweepish.value.every(v => v.status === "refused"));
                await sleep(300);
                assert.ok(!(await i.job(invite.id))); assert.ok(!(await i.job(done.invite.id)));
                assert.equal(mailCalls.filter(c => c.to === user.email || c.to === done.user.email).length, 0);
            });
        });
    });

    // ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
    describe("deduplication follows the ACTUAL queue semantics (real Redis, retention, restart)", () => {
        redisIt("4. the same winner dispatched concurrently from independent instances yields one job and one e-mail", async () => {
            const a = instance(), b = instance(), c = instance();
            try {
                const s = await winner();
                const outs = await Promise.all([a, b, c, a, b, c].map(x => x.dispatch(s.fin)));
                assert.ok(outs.every(o => o.status === "queued"));
                assert.equal((await a.jobsFor(s.invite.id)).length, 1);
                assert.equal(await probe.exists(`${PREFIX}:${mods.keys.WELCOME_QUEUE_NAME}:welcome_${s.invite.id}`), 1);
                // two workers on two instances compete for the one job
                b.startWorker(); c.startWorker();
                const { state } = await a.settled(s.invite.id);
                assert.equal(state, "completed");
                await sleep(300);
                assert.equal(mailTo(s.user.email).length, 1, "exactly one e-mail");
            } finally { await Promise.all([a.close(), b.close(), c.close()]); }
        });

        redisIt("5. after the job COMPLETED and every instance restarted, a repeat enqueue of the same invitation is ignored: the finished job still holds the id", async () => {
            const s = await winner();
            const first = instance(); first.startWorker();
            await first.dispatch(s.fin);
            const done = await first.settled(s.invite.id);
            assert.equal(done.state, "completed");
            assert.deepEqual(done.job.returnvalue, { status: "sent" }, "the stored result is a status word, never an address");
            const finishedOn = done.job.finishedOn;
            assert.equal(mailTo(s.user.email).length, 1);
            await first.close();                                                    // API and worker "restart": every connection, queue and worker is gone

            const second = instance(); second.startWorker();                         // brand-new connection, queue object and worker
            try {
                assert.deepEqual(await second.dispatch(s.fin), { status: "queued" });
                await sleep(500);
                const jobs = await second.jobsFor(s.invite.id);
                assert.equal(jobs.length, 1);
                assert.equal(await jobs[0].getState(), "completed", "still the original finished job: it was not replaced and did not run again");
                assert.equal(jobs[0].finishedOn, finishedOn);
                assert.equal(mailTo(s.user.email).length, 1, "no second e-mail");
            } finally { await second.close(); }
        });

        redisIt("5b. a FAILED delivery keeps the id too: a repeat enqueue after a restart does not send again (no retry, no second attempt)", async () => {
            const s = await winner();
            const prior = mailBehaviour; mailBehaviour = async () => { throw new Error("provider down"); };
            try {
                const first = instance(); first.startWorker();
                await first.dispatch(s.fin);
                const failed = await first.settled(s.invite.id);
                assert.equal(failed.state, "failed"); assert.equal(failed.job.attemptsMade, 1, "one attempt, no queue-level retry");
                assert.equal(mailTo(s.user.email).length, 1);
                await first.close();
                const second = instance(); second.startWorker();
                try {
                    await second.dispatch(s.fin); await sleep(500);
                    const [job] = await second.jobsFor(s.invite.id);
                    assert.equal(await job.getState(), "failed"); assert.equal(job.attemptsMade, 1);
                    assert.equal(mailTo(s.user.email).length, 1, "the failed delivery was not retried");
                } finally { await second.close(); }
            } finally { mailBehaviour = prior; }
        });

        redisIt("5c. DOCUMENTED LIMIT: the dedupe window is the retention. Once the finished job is gone (what the 30/90 day age trim does), the id is free again; P4's one winner is what makes a replay impossible", async () => {
            await withInstance(async i => {
                i.startWorker();
                const s = await winner();
                await i.dispatch(s.fin); await i.settled(s.invite.id);
                assert.equal(mailTo(s.user.email).length, 1);
                await (await i.job(s.invite.id))!.remove();                          // retention expiry, simulated
                assert.ok(!(await i.job(s.invite.id)));
                await i.dispatch(s.fin); await i.settled(s.invite.id); await sleep(200);
                assert.equal(mailTo(s.user.email).length, 2, "the queue key alone is NOT permanent deduplication");
                // ...and the second winner of the same invitation can never exist: P4 hands authority to one call only
                const again = await p4.execute(s.p4input);
                assert.equal(again.completedByThisCall, false); assert.equal(mods.dispatch.InviteWelcomeDispatchService.length, 1);
                assert.equal((await i.dispatch(again)).status, "refused");
            });
        });

        redisIt("6. different invitations produce independent jobs, each delivered once to its own recipient", async () => {
            await withInstance(async i => {
                const a = await winner(), b = await winner();
                await i.dispatch(a.fin); await i.dispatch(b.fin);
                assert.notEqual((await i.job(a.invite.id))!.id, (await i.job(b.invite.id))!.id);
                i.startWorker();
                assert.equal((await i.settled(a.invite.id)).state, "completed"); assert.equal((await i.settled(b.invite.id)).state, "completed");
                await sleep(200);
                assert.equal(mailTo(a.user.email).length, 1); assert.equal(mailTo(b.user.email).length, 1);
                assert.equal(mailCalls.filter(c => c.to === a.user.email).every(c => !JSON.stringify(c.letter).includes(b.user.email)), true);
            });
        });
    });

    // ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
    describe("the worker re-reads the database and sends only what is persisted", () => {
        redisIt("7. recipient, greeting, school name and sign-in URL come from the CURRENT rows, with the platform template, escaped, and no tenant context", async () => {
            await withInstance(async i => {
                const school = await makeSchool({ name: `Rose & "Thorn" <Academy> ${tag}` });
                const s = await winner({ schoolId: school.id, firstName: "Ada" });
                await i.dispatch(s.fin);
                // the job holds ids only: what changes before delivery is what gets sent
                await w.prisma.user.update({ where: { id: s.user.id }, data: { firstName: `Ada <b>Lovelace</b>` } });
                i.startWorker();
                assert.equal((await i.settled(s.invite.id)).state, "completed");
                const [call] = mailTo(s.user.email);
                assert.ok(call, "sent"); assert.equal(mailTo(s.user.email).length, 1);
                assert.equal(call.to, s.user.email, "only the accepted user's persisted address");
                assert.equal(call.tenantContextWasOpen, false, "the worker needs and opens no tenant context");
                const { letter } = call;
                assert.equal(letter.subject, `Welcome to Rose & "Thorn" <Academy> ${tag}`, "subjects are plain text");
                assert.match(letter.greeting, /^Hi Ada &lt;b&gt;Lovelace&lt;\/b&gt;,$/, "the CURRENT first name, HTML-escaped");
                assert.equal(letter.button.url, urls.schoolUrl(school));
                assert.equal(letter.button.url, `${urls.schoolUrl(school)}`); assert.ok(letter.button.url.includes(school.subdomain));
                assert.match(letter.button.label, /Rose &amp; &quot;Thorn&quot; &lt;Academy&gt;/);
                assert.ok(!JSON.stringify(letter).includes("<b>"), "no raw markup from a stored name");
                for (const secret of [s.claim.claimToken, (await w.invite(s.invite.id)).token, s.user.password])
                    assert.ok(!JSON.stringify(call).includes(secret), "no token, claim token or password in the mail");
            });
        });

        redisIt("7b. the URL follows the verified-custom-domain rule; a user with no first name gets the template's own fallback greeting", async () => {
            await withInstance(async i => {
                i.startWorker();
                const verified = await makeSchool({ customDomain: `verified-${tag}.example.test`, verified: true });
                const unverified = await makeSchool({ customDomain: `unverified-${tag}.example.test`, verified: false });
                const a = await winner({ schoolId: verified.id, firstName: null }), b = await winner({ schoolId: unverified.id });
                await i.dispatch(a.fin); await i.dispatch(b.fin);
                await i.settled(a.invite.id); await i.settled(b.invite.id);
                assert.equal(mailTo(a.user.email)[0].letter.button.url, urls.schoolUrl(verified));
                assert.ok(mailTo(a.user.email)[0].letter.button.url.includes(`verified-${tag}.example.test`));
                assert.match(mailTo(a.user.email)[0].letter.greeting, /^Hi there,$/);
                assert.equal(mailTo(b.user.email)[0].letter.button.url, urls.schoolUrl(unverified));
                assert.ok(!mailTo(b.user.email)[0].letter.button.url.includes("unverified-"), "an unverified domain is never used");
                assert.ok(mailTo(b.user.email)[0].letter.button.url.includes(unverified.subdomain));
            });
        });

        const skipCases: Array<[string, string, (s: Winner, i: ReturnType<typeof instance>) => Promise<void>]> = [
            ["the accepted user no longer exists", "user_missing", async s => { await w.prisma.userSchool.deleteMany({ where: { userId: s.user.id } }); await w.prisma.user.delete({ where: { id: s.user.id } }); }],
            ["the accepted user is inactive", "user_inactive", async s => { await w.prisma.user.update({ where: { id: s.user.id }, data: { isActive: false } }); }],
            ["the Invite's acceptedUserId is a different user", "user_mismatch", async s => { const other = await w.makeUser(`p6-other-${++n}`); await w.prisma.invite.update({ where: { id: s.invite.id }, data: { acceptedUserId: other.id } }); }],
            ["the Invite is not COMPLETED any more", "invite_not_completed", async s => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { phase: "USER_READY", accepted: false } }); }],
            ["the Invite is revoked", "invite_revoked", async s => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { revokedAt: new Date() } }); }],
            ["the Invite names a different school than the job", "school_mismatch", async s => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { schoolId: (await makeSchool()).id } }); }],
            ["the school no longer exists", "school_missing", async s => { await w.prisma.userSchool.deleteMany({ where: { schoolId: s.schoolId } }); await w.prisma.school.delete({ where: { id: s.schoolId } }); }],
            ["the school is deleted", "school_unavailable", async s => { await w.prisma.school.update({ where: { id: s.schoolId }, data: { deletedAt: new Date() } }); }],
            ["the user's address no longer matches the invite's", "recipient_mismatch", async s => { await w.prisma.user.update({ where: { id: s.user.id }, data: { email: `p6-changed-${tag}-${++n}@example.test` } }); }],
            ["the UserSchool link is gone", "membership_link_missing", async s => { await w.prisma.userSchool.deleteMany({ where: { userId: s.user.id } }); }],
            ["the Invite row is gone", "invite_missing", async s => { await w.prisma.invite.delete({ where: { id: s.invite.id } }); }],
        ];
        for (const [label, reason, mutate] of skipCases) {
            redisIt(`8. safe skip, no e-mail, no guessed recipient: ${label} (${reason})`, async () => {
                await withInstance(async i => {
                    const s = await winner();
                    await i.dispatch(s.fin);
                    await mutate(s, i);
                    const recipients = [s.user.email];
                    const out = await logged(async () => { i.startWorker(); return i.settled(s.invite.id); });
                    assert.equal(out.value.state, "completed", "a skip completes the job: there is nothing to retry");
                    assert.deepEqual(out.value.job.returnvalue, { status: "skipped", reason });
                    assert.ok(mailCalls.every(c => !recipients.includes(c.to) && c.to !== undefined) || mailCalls.filter(c => recipients.includes(c.to)).length === 0, "no mail");
                    assert.match(out.text, new RegExp(`skipped \\(invite ${s.invite.id}\\): ${reason}`));
                    assert.ok(!out.text.includes(s.user.email), "the diagnostic names the invite and a reason code, never an address");
                });
            });
        }

        redisIt("8b. a job whose data is not three identifiers (a producer bypassing the dispatcher) is skipped, never sent", async () => {
            await withInstance(async i => {
                const bogus = randomUUID();
                await i.queue.add("welcome", { inviteId: bogus, userId: "someone@example.test", schoolId: "x" } as any, { jobId: `welcome_${bogus}`, ...mods.keys.WELCOME_JOB_OPTIONS });
                const before = mailCalls.length;
                const out = await logged(async () => { i.startWorker(); return i.settled(bogus); });
                assert.deepEqual(out.value.job.returnvalue, { status: "skipped", reason: "invalid_payload" });
                assert.equal(mailCalls.length, before);
            });
        });
    });

    // ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
    describe("failure isolation: the core acceptance outcome never changes", () => {
        redisIt("9. a provider failure is contained and logged sanitised; the completed Invite, User, UserSchool, tenant data and the P5 session row are unchanged and nothing is retried", async () => {
            await withInstance(async i => {
                const s = await winner();
                const tokens = await s.session();                                            // a real P5 session exists before P6 runs
                assert.ok(tokens.refreshToken);
                await i.dispatch(s.fin);
                const before = await coreState(s);
                const prior = mailBehaviour;
                mailBehaviour = async (to) => { throw Object.assign(new Error(`550 5.1.1 <${to}> rejected; api-key=${"k".repeat(40)}`), { code: "EENVELOPE" }); };
                try {
                    const out = await logged(async () => { i.startWorker(); return i.settled(s.invite.id); });
                    assert.equal(out.value.state, "failed");
                    assert.equal(out.value.job.attemptsMade, 1);
                    assert.ok(!out.value.job.failedReason.includes(s.user.email), "the stored failure reason holds no address");
                    assert.ok(!out.value.job.failedReason.includes("k".repeat(40)));
                    assert.ok(!JSON.stringify(out.value.job.stacktrace ?? []).includes(s.user.email), "nor does the stored stack");
                    assert.match(out.value.job.failedReason, /^Error: 550 5\.1\.1 <\[email\]> rejected/);
                    assert.match(out.text, new RegExp(`delivery failed \\(invite ${s.invite.id}\\)`));
                    assert.ok(!out.text.includes(s.user.email) && !out.text.includes("k".repeat(40)));
                    await sleep(400);
                    assert.equal(mailTo(s.user.email).length, 1, "one attempt only");
                } finally { mailBehaviour = prior; }
                assert.equal(await coreState(s), before);
                assert.equal(await w.prisma.refreshToken.count({ where: { userId: s.user.id } }), 1, "the P5 session row is still there");
            });
        });

        redisIt("9b. P5 failing does not suppress P6: a winner whose session issuance is refused (authority lost) still gets its welcome e-mail", async () => {
            await withInstance(async i => {
                const s = await winner();
                await w.expireLease(s.invite.id);                                           // P5's fence now fails: the defined sign-in-required outcome
                await assert.rejects(() => s.session(), (e: any) => e?.code === "SESSION_AUTHORITY_LOST");
                assert.equal(await w.prisma.refreshToken.count({ where: { userId: s.user.id } }), 0);
                const before = await coreState(s);
                assert.deepEqual(await i.dispatch(s.fin), { status: "queued" });
                i.startWorker();
                assert.equal((await i.settled(s.invite.id)).state, "completed");
                assert.equal(mailTo(s.user.email).length, 1);
                assert.equal(await coreState(s), before, "P6 changed nothing");
            });
        });

        redisIt("10. Redis unreachable: the enqueue is bounded, contained and logged; the P5 result and every acceptance row are unaffected", async () => {
            const s = await winner();
            const tokens = await s.session();
            const before = await coreState(s);
            const connection = new Redis({ host: "127.0.0.1", port: 1, maxRetriesPerRequest: null, retryStrategy: () => 500 });
            connection.on("error", () => {});
            const registry = new mods.reg.JobResourceRegistry();
            const queue = registry.createQueue(mods.keys.WELCOME_QUEUE_NAME, { connection: connection as any, prefix: PREFIX }); queue.on("error", () => {});
            const dispatcher = new mods.dispatch.InviteWelcomeDispatchService({ welcomeQueue: queue });
            try {
                const t0 = Date.now();
                const out = await logged(() => dispatcher.dispatch(s.fin));
                const took = Date.now() - t0;
                assert.deepEqual(out.value, { status: "failed" });
                assert.ok(took >= 2_500 && took < 6_000, `bounded by the enqueue timeout (took ${took} ms)`);
                assert.match(out.text, new RegExp(`enqueue failed \\(invite ${s.invite.id}\\): `));
                assert.ok(!out.text.includes(s.claim.claimToken) && !out.text.includes(tokens.refreshToken) && !out.text.includes(s.user.email));
            } finally { connection.disconnect(); await registry.closeAll({ force: true, perCloseTimeoutMs: 1_000 }).catch(() => undefined); }
            assert.ok(tokens.accessToken && tokens.refreshToken, "the session P5 returned is untouched");
            assert.equal(await coreState(s), before);
        }, 30_000);
    });

    // ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
    describe("no credentials or secrets in job payloads, Redis or logs", () => {
        redisIt("11. across winner, P5 session, dispatch and delivery: the Redis job hash and every log line hold no raw invite token, claim token, password, hash, session token or address", async () => {
            await withInstance(async i => {
                const s = await winner({ firstName: "Grace" });
                const tokens = await s.session();
                const inviteRow = await w.invite(s.invite.id);
                const userRow = await w.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } });
                const out = await logged(async () => {
                    await i.dispatch(s.fin); i.startWorker(); await i.settled(s.invite.id);
                    await i.dispatch(s.fin);                                                // a duplicate, for good measure
                    const keys = await probe.keys(`${PREFIX}:${mods.keys.WELCOME_QUEUE_NAME}:welcome_${s.invite.id}*`);
                    const dump: Record<string, unknown> = {};
                    for (const k of keys) { const t = await probe.type(k); dump[k] = t === "hash" ? await probe.hgetall(k) : t === "string" ? await probe.get(k) : t === "list" ? await probe.lrange(k, 0, -1) : t; }
                    return JSON.stringify(dump);
                });
                const redisDump = out.value;
                assert.ok(redisDump.includes(s.invite.id), "the dump really is this job");
                const secrets: Array<[string, string | null]> = [
                    ["claim token", s.claim.claimToken], ["raw invite token", inviteRow.token], ["password", s.user.password], ["password hash", userRow.passwordHash],
                    ["access token", tokens.accessToken], ["refresh token", tokens.refreshToken], ["recipient address", s.user.email], ["first name", "Grace"],
                ];
                for (const [what, value] of secrets) {
                    assert.ok(value, what);
                    assert.ok(!redisDump.includes(value!), `${what} must not be in Redis`);
                    assert.ok(!out.text.includes(value!), `${what} must not be logged`);
                }
                const hash = await probe.hgetall(`${PREFIX}:${mods.keys.WELCOME_QUEUE_NAME}:welcome_${s.invite.id}`);
                assert.deepEqual(JSON.parse(hash.data), { inviteId: s.invite.id, userId: s.user.id, schoolId: s.schoolId });
            });
        });
    });

    // ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
    describe("worker lifecycle", () => {
        redisIt("12. the real initWorkers() registers the auth-welcome worker exactly once", async () => {
            const child = spawnSync(process.execPath,
                ["--import", "tsx", "--import", "./tests/setup/env.ts", "./tests/helpers/start-workers-recorded.cjs"],
                { cwd: process.cwd(), env: { ...process.env, DB_PROCESS_CONNECTION_BUDGET: "200", DB_EXTRA_CONNECTIONS: "4", DB_PROVISION_POOL_MAX: "2" }, encoding: "utf8", timeout: 60_000 });
            const line = child.stdout.split("\n").find(l => l.startsWith("RESULT="));
            assert.ok(line, `no result from the child process: ${child.stderr}`);
            const r = JSON.parse(line.slice("RESULT=".length)) as { error: string | null; workers: Array<{ name: string; concurrency?: number }> };
            assert.equal(r.error, null);
            assert.equal(r.workers.filter(x => x.name === "auth-welcome").length, 1);
            assert.equal(r.workers.find(x => x.name === "auth-welcome")!.concurrency, 1);
            assert.equal(new Set(r.workers.map(x => x.name)).size, r.workers.length, "no worker name is registered twice");
        });

        redisIt("12b. the worker goes through the job resource registry: a second registration under the name is refused, shutdown closes it, and none can be added afterwards", async () => {
            const i = instance();
            const worker = i.startWorker();
            await i.registry.waitUntilWorkersReady();
            assert.deepEqual(i.registry.workerNames(), ["auth-welcome"]);
            assert.throws(() => i.startWorker(), /already registered/);
            assert.equal(i.registry.workerNames().length, 1);
            const result = await i.registry.closeAll({ force: false, perCloseTimeoutMs: 4_000 });
            assert.deepEqual(result.failed, []);
            assert.equal(worker.isRunning(), false, "the worker was closed by the registry");
            assert.throws(() => i.startWorker(), /Cannot create worker/);
            i.connection.disconnect();
        });

        redisIt("12c. an in-flight job is drained on graceful shutdown and then completes (not abandoned)", async () => {
            const i = instance();
            const s = await winner();
            await i.dispatch(s.fin);
            let release!: () => void; const gate = new Promise<void>(r => { release = r; });
            let entered = false;
            i.startWorker({}, async (job: any) => { entered = true; await gate; return mods.proc.processAuthWelcomeJob(job, async () => delivery); });
            await until("the job to start", () => entered);
            await i.registry.stopAcceptingWork();
            const closing = i.registry.closeAll({ force: false, perCloseTimeoutMs: 8_000 });
            await sleep(300); assert.equal(mailTo(s.user.email).length, 0, "still in flight");
            release();
            assert.deepEqual((await closing).failed, []);
            assert.equal(mailTo(s.user.email).length, 1);
            const job = (await i.job(s.invite.id))!; assert.equal(await job.getState(), "completed");
            i.connection.disconnect();
        });

        redisIt("13. a job whose worker dies mid-run is NOT replayed (maxStalledCount 0): it fails; with BullMQ's default it would be run again", async () => {
            const stall = { lockDuration: 1_000, stalledInterval: 500 };
            // — production setting —
            const stallQueue = `${mods.keys.WELCOME_QUEUE_NAME}-stall-${tag}`;   // its own queue: BullMQ skips the stalled check while the previous worker's `stalled-check` key (30 s default interval) exists, so sharing a queue with earlier tests made this test wait for that key
            const crashed = instance({ queueName: stallQueue }); const s = await winner();
            await crashed.dispatch(s.fin);
            let entered = false;
            const doomed = crashed.startWorker({ ...stall }, async () => { entered = true; await new Promise(() => {}); });
            await until("the job to become active", () => entered);
            crashed.connection.disconnect();                                              // a crash drops the connection: no lock renewal can reach Redis, with no race against close()
            await doomed.close(true).catch(() => undefined);
            const rescuer = instance({ queueName: stallQueue }); rescuer.startWorker({ ...stall });
            try {
                const out = await rescuer.settled(s.invite.id, 20_000);
                assert.equal(out.state, "failed"); assert.match(out.job.failedReason, /stalled more than allowable limit/);
                await sleep(500);
                assert.equal(mailTo(s.user.email).length, 0, "no e-mail from a replay");
            } finally { await rescuer.close(); crashed.connection.disconnect(); }

            // — control: the default would have run it again —
            const stallQueue2 = `${mods.keys.WELCOME_QUEUE_NAME}-stall2-${tag}`;
            const crashed2 = instance({ queueName: stallQueue2 }); const s2 = await winner();
            await crashed2.dispatch(s2.fin);
            let entered2 = false;
            const doomed2 = crashed2.startWorker({ ...stall }, async () => { entered2 = true; await new Promise(() => {}); });
            await until("the control job to become active", () => entered2);
            crashed2.connection.disconnect();
            await doomed2.close(true).catch(() => undefined);
            const rescuer2 = instance({ queueName: stallQueue2 }); rescuer2.startWorker({ ...stall, maxStalledCount: 1 });
            try {
                const out = await rescuer2.settled(s2.invite.id, 20_000);
                assert.equal(out.state, "completed");
                assert.equal(mailTo(s2.user.email).length, 1, "the control replays: this is the duplicate-send window maxStalledCount 0 closes");
            } finally { await rescuer2.close(); crashed2.connection.disconnect(); }
        }, 90_000);
    });
});

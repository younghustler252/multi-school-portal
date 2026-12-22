/*
| R4.1.2E (P6) end to end on REAL PostgreSQL and REAL Redis/BullMQ, with production wiring: genuine P3 -> P4 (-> P5) winners, the real
| InviteWelcomeDispatchService, a real queue and worker, the real InviteWelcomeDeliveryService, the real AuthMessageService + `auth.welcome` template +
| UrlService. The ONLY controlled part is MailService.send(): a recording/failing subclass at the provider boundary (no SMTP is contacted).
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Redis } from "ioredis";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { buildTenantAcceptanceWorld, TenantAcceptanceWorld } from "../helpers/tenant-acceptance-world";

process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

const HOST = process.env.REDIS_HOST ?? "localhost";
const PORT = parseInt(process.env.REDIS_PORT ?? "6379", 10);
const PREFIX = `r412e-db-${process.pid}-${Date.now() % 1_000_000}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 10_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(25); } assert.fail(`timed out waiting for ${what}`); };
const ALL = { dbTestsEnabled };

describe("R4.1.2E P6 welcome email: dispatch, queue, worker, delivery (real PostgreSQL + Redis)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: TenantAcceptanceWorld;
    let schoolId: string;
    let mods: any;
    let p4: any, p5: any, delivery: any, mail: any, message: any, urls: any;
    let redisUp = false;
    const sent: Array<{ to: any; subject: string; html: string }> = [];
    let failSend: Error | null = null;
    let n = 0;
    let seededSettingsId: string | null = null;

    before(async () => {
        const probe = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null, lazyConnect: true, retryStrategy: () => null }); probe.on("error", () => {});
        try { await probe.connect(); await probe.ping(); redisUp = true; } catch { redisUp = false; } finally { probe.disconnect(); }
        w = await buildTenantAcceptanceWorld();
        mods = {
            fin:  await import("../../src/modules/auth/services/invite-public-finalization.service"),
            iss:  await import("../../src/modules/auth/services/invite-session-issuance.service"),
            sess: await import("../../src/modules/auth/services/auth-session.service"),
            tok:  await import("../../src/shared/services/token.service"),
            hash: await import("../../src/modules/auth/services/token-hash.service"),
            repo: await import("../../src/modules/auth/repositories/refresh-token.repository.impl"),
            msg:  await import("../../src/modules/auth/services/auth-message.service"),
            mail: await import("../../src/infrastructure/mail/mail.service"),
            url:  await import("../../src/shared/services/url.service"),
            del:  await import("../../src/modules/auth/services/invite-welcome-delivery.service"),
            dis:  await import("../../src/modules/auth/services/invite-welcome-dispatch.service"),
            job:  await import("../../src/infrastructure/jobs/queues/auth-welcome.job"),
            reg:  await import("../../src/infrastructure/jobs/lifecycle/resource-registry"),
        };
        class RecordingMail extends mods.mail.MailService { async send(o: any) { if (failSend) throw failSend; sent.push({ to: o.to, subject: o.subject, html: o.html }); } }
        mail = new RecordingMail(); urls = new mods.url.UrlService();
        message  = new mods.msg.AuthMessageService({ prismaClient: w.prisma, mailService: mail });
        delivery = new mods.del.InviteWelcomeDeliveryService({ prismaClient: w.prisma, authMessageService: message, urlService: urls });
        p4 = new mods.fin.InvitePublicFinalizationService({ prismaClient: w.prisma, inviteRepository: w.invites });
        const sessions = new mods.sess.AuthSessionService({ tokenService: new mods.tok.TokenService(), tokenHashService: new mods.hash.TokenHashService(), refreshTokenRepository: new mods.repo.RefreshTokenRepositoryImpl({ prismaClient: w.prisma }) });
        p5 = new mods.iss.InviteSessionIssuanceService({ prismaClient: w.prisma, authSessionService: sessions });
        // The template's required `platform.name` comes from the platform-settings row (production has one; the test database does not): seed it when absent.
        if (!(await w.prisma.platformSettings.findFirst())) seededSettingsId = (await w.prisma.platformSettings.create({ data: { platformName: "Test Portal", shortName: "TestPortal", supportEmail: "support@portal.test" } as any })).id;
        const tag = randomBytes(4).toString("hex");
        schoolId = (await w.prisma.school.create({ data: { name: `Greenfield & Sons ${tag}`, subdomain: `p6-${tag}`, email: `p6-${tag}@school.test` } })).id;
    });
    after(async () => {
        if (seededSettingsId) await w.prisma.platformSettings.delete({ where: { id: seededSettingsId } }).catch(() => undefined);
        try { await w.prisma.refreshToken.deleteMany({ where: { user: { email: { contains: "p6-" } } } }); await w.prisma.userSchool.deleteMany({ where: { schoolId } }); await w.prisma.school.delete({ where: { id: schoolId } }); } catch { /* best effort */ }
        await w?.cleanup();
    });

    const redisIt = (name: string, fn: () => Promise<void>) => it(name, async (t) => { if (!redisUp) return t.skip(`Redis is not reachable at ${HOST}:${PORT}`); await fn(); });

    /** Real P3 then real P4: returns the object P4 returned to the winning call (and the pieces to call P5 or repeat P4). */
    async function winner(o: { firstName?: string | null } = {}) {
        const label = `p6-${++n}`;
        const user = await w.makeUser(label);
        await w.prisma.user.update({ where: { id: user.id }, data: { firstName: o.firstName === undefined ? "Ada" : o.firstName } });
        const entity = await w.makeStaff();
        const row = await w.makeInvite(label, { email: user.email });
        const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { schoolId, personaEntityId: entity.id } });
        const claim = await w.readyClaim(invite.id, user.id);
        const receipt = await w.run(() => w.p3.execute(w.input(claim, invite, w.seed.staffRole)));
        const p4input = { claim, invite: { id: invite.id, schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId }, receipt };
        const fin = await p4.execute(p4input);
        assert.equal(fin.completedByThisCall, true);
        return { user, invite, claim, fin, p4input, job: { inviteId: invite.id, dedupeKey: `welcome:${invite.id}` } };
    }
    const publicState = async (s: Awaited<ReturnType<typeof winner>>) => JSON.stringify([await w.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } }), await w.prisma.userSchool.findMany({ where: { userId: s.user.id } }),
        await w.invite(s.invite.id), await w.prisma.refreshToken.findMany({ where: { userId: s.user.id } })]);
    const reset = () => { sent.length = 0; failSend = null; };

    describe("delivery re-reads persisted facts and sends one correct email", () => {
        it("sends to the persisted user's email with the persisted school name and sign-in URL; no secret appears anywhere in it", async () => {
            reset(); const s = await winner();
            const { value, out } = await captureLogs(() => delivery.deliver(s.job));
            assert.deepEqual(value, { outcome: "sent" }); assert.equal(sent.length, 1);
            const m = sent[0];
            assert.equal(m.to, s.user.email);
            const school = await w.prisma.school.findUniqueOrThrow({ where: { id: schoolId } });
            assert.match(m.subject, /^Welcome to Greenfield &amp; Sons|^Welcome to Greenfield & Sons/);          // subject is plain text
            assert.ok(m.html.includes("Greenfield &amp; Sons"), "the school name is HTML-escaped in the body");
            assert.ok(m.html.includes(urls.schoolUrl(school)), "sign-in link is the school's URL");
            assert.match(m.html, /Hi Ada,/);
            for (const secret of [s.claim.claimToken, (await w.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } })).passwordHash ?? "no-hash", "Bearer", "refresh"]) assert.equal((m.html + m.subject + out).includes(secret), false, `leaked ${secret.slice(0, 8)}`);
        });

        it("a user without a first name gets the template's default greeting", async () => {
            reset(); const s = await winner({ firstName: null });
            await delivery.deliver(s.job);
            assert.match(sent[0].html, /Hi there,/);
        });

        it("the sign-in URL honours a VERIFIED custom domain and ignores an unverified one", async () => {
            const s = await winner();
            await w.prisma.school.update({ where: { id: schoolId }, data: { customDomain: "portal.example.edu", customDomainVerifiedAt: null } });
            reset(); await delivery.deliver(s.job);
            assert.equal(sent[0].html.includes("portal.example.edu"), false); assert.ok(sent[0].html.includes(`p6-`));
            await w.prisma.school.update({ where: { id: schoolId }, data: { customDomainVerifiedAt: new Date() } });
            reset(); await delivery.deliver(s.job);
            assert.ok(sent[0].html.includes("portal.example.edu"));
            await w.prisma.school.update({ where: { id: schoolId }, data: { customDomain: null, customDomainVerifiedAt: null } });
        });

        it("the recipient is the PERSISTED address, never a value from the job: a payload carrying an extra email field is ignored", async () => {
            reset(); const s = await winner();
            await delivery.deliver({ ...s.job, email: "attacker@evil.test", to: "attacker@evil.test" });
            assert.equal(sent.length, 1); assert.equal(sent[0].to, s.user.email);
        });
    });

    describe("safe skips: the persisted state no longer describes a finished acceptance, so no email is sent and nothing changes", () => {
        const cases: Array<[string, string, (s: Awaited<ReturnType<typeof winner>>) => Promise<void>]> = [
            ["invite_missing", "invite row gone", async s => { await w.prisma.invite.delete({ where: { id: s.invite.id } }); }],
            ["invite_not_completed", "phase not COMPLETED", async s => { await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'USER_READY' WHERE "id" = ${s.invite.id}`; }],
            ["invite_not_completed", "accepted flag cleared", async s => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { accepted: false } }); }],
            ["invite_revoked", "revoked", async s => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { revokedAt: new Date() } }); }],
            ["no_accepted_user", "no accepted user recorded", async s => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { acceptedUserId: null } }); }],
            ["user_missing", "user deleted", async s => { await w.prisma.user.delete({ where: { id: s.user.id } }); }],
            ["user_inactive", "user deactivated", async s => { await w.prisma.user.update({ where: { id: s.user.id }, data: { isActive: false } }); }],
            ["user_unverified", "email no longer verified", async s => { await w.prisma.user.update({ where: { id: s.user.id }, data: { isEmailVerified: false } }); }],
            ["email_mismatch", "account email changed since acceptance", async s => { await w.prisma.user.update({ where: { id: s.user.id }, data: { email: `changed-${randomUUID()}@example.test` } }); }],
            ["school_deleted", "school soft-deleted", async () => { /* done per-case below */ }],
        ];
        for (const [reason, label, mutate] of cases) {
            it(`${reason}: ${label}`, async () => {
                reset(); const s = await winner();
                if (reason === "school_deleted") await w.prisma.school.update({ where: { id: schoolId }, data: { deletedAt: new Date() } }); else await mutate(s);
                const before = reason === "invite_missing" || reason === "user_missing" ? null : await publicState(s);
                const { value, out } = await captureLogs(() => delivery.deliver(s.job));
                if (reason === "school_deleted") await w.prisma.school.update({ where: { id: schoolId }, data: { deletedAt: null } });
                assert.deepEqual(value, { outcome: "skipped", reason }); assert.equal(sent.length, 0, "no email");
                assert.match(out, new RegExp(reason)); assert.equal(out.includes(s.user.email), false, "no address in the log");
                if (before) assert.equal(await publicState(s), before, "the delivery step is read-only");
            });
        }
        it("school_missing: the school row is gone", async () => {
            reset(); const s = await winner();
            await w.prisma.$executeRawUnsafe(`ALTER TABLE "Invite" DISABLE TRIGGER ALL`);
            try { await w.prisma.$executeRaw`UPDATE "Invite" SET "schoolId" = ${"gone-" + randomUUID()} WHERE "id" = ${s.invite.id}`; } finally { await w.prisma.$executeRawUnsafe(`ALTER TABLE "Invite" ENABLE TRIGGER ALL`); }
            assert.deepEqual(await delivery.deliver(s.job), { outcome: "skipped", reason: "school_missing" }); assert.equal(sent.length, 0);
        });
    });

    describe("a provider failure is contained and sanitised; the acceptance is untouched", () => {
        it("delivery throws a sanitised WelcomeDeliveryError (no address, URL, token) and changes no public row (P4 completion, UserSchool, verification, P5 session stay)", async () => {
            reset(); const s = await winner();
            await p5.execute({ finalization: s.fin, meta: { ip: "203.0.113.5", userAgent: "ua" } });
            const before = await publicState(s);
            failSend = new Error(`550 5.1.1 <${s.user.email}> rejected by smtp://u:p@mail.example.com token=${s.claim.claimToken}`);
            const err: any = await delivery.deliver(s.job).then(() => null, (e: any) => e);
            assert.equal(err.name, "WelcomeDeliveryError"); assert.match(err.message, /^welcome email delivery failed: Error: /);
            for (const secret of [s.user.email, "smtp://", "mail.example.com", s.claim.claimToken]) assert.equal(err.message.includes(secret), false);
            assert.ok(err.message.length < 300);
            assert.equal(await publicState(s), before);
            const i = await w.invite(s.invite.id); assert.equal(i.phase, "COMPLETED");
            assert.equal(await w.prisma.refreshToken.count({ where: { userId: s.user.id } }), 1, "the P5 session is intact");
        });
        it("a missing required template value becomes the same contained failure", async () => {
            reset(); const s = await winner();
            const broken = new mods.del.InviteWelcomeDeliveryService({ prismaClient: w.prisma, authMessageService: message, urlService: { schoolUrl: () => "" } as any });
            await assert.rejects(() => broken.deliver(s.job), (e: any) => e.name === "WelcomeDeliveryError" && /school\.url/.test(e.message));
            assert.equal(sent.length, 0);
        });
    });

    describe("dispatch needs only the P4 winner: independent of P5, no effect on the acceptance", () => {
        it("a winner dispatches whether or not P5 ever ran; a follower never does; and dispatch writes nothing to the public database", async () => {
            const ids: string[] = []; const svc = new mods.dis.InviteWelcomeDispatchService({ welcomeEnqueuer: async (id: string) => { ids.push(id); return "queued"; }, welcomeEnqueueTimeoutMs: 500 });
            const noP5 = await winner(); const withP5 = await winner();
            await p5.execute({ finalization: withP5.fin, meta: { ip: "1.1.1.1", userAgent: null } });
            const before = [await publicState(noP5), await publicState(withP5)];
            assert.equal(await svc.dispatch(noP5.fin), "queued"); assert.equal(await svc.dispatch(withP5.fin), "queued");
            const follower = await p4.execute(noP5.p4input);                               // same invite again: alreadyCompleted, no authority
            assert.equal(follower.alreadyCompleted, true);
            assert.equal(await svc.dispatch(follower), "not_winner");
            assert.deepEqual(ids, [noP5.invite.id, withP5.invite.id]);
            assert.deepEqual([await publicState(noP5), await publicState(withP5)], before);
        });
        it("enqueue failure (queue down) is `failed`: the completed invite, verification, UserSchool and the P5 session are exactly as they were", async () => {
            const s = await winner(); await p5.execute({ finalization: s.fin, meta: { ip: "1.1.1.1", userAgent: null } });
            const before = await publicState(s);
            const svc = new mods.dis.InviteWelcomeDispatchService({ welcomeEnqueuer: async () => { throw new Error("redis down"); }, welcomeEnqueueTimeoutMs: 500 });
            const { value } = await captureLogs(() => svc.dispatch(s.fin));
            assert.equal(value, "failed"); assert.equal(await publicState(s), before);
        });
    });

    describe("real queue + worker + delivery: one welcome email per winner, however many times it is dispatched", () => {
        /** A real BullMQ queue and worker in an isolated registry; the worker runs the production delivery service exactly as auth-welcome.worker.ts does. */
        function pipeline() {
            const registry = new mods.reg.JobResourceRegistry(); const name = `welcome-e2e-${PREFIX}-${++n}`; const conns: any[] = [];
            const mk = () => { const c = new Redis({ host: HOST, port: PORT, maxRetriesPerRequest: null }); c.on("error", () => {}); conns.push(c); return c as any; };
            const queue = registry.createQueue(name, { connection: mk(), prefix: PREFIX });
            registry.createWorker(name, async (job: any) => delivery.deliver(job.data), { connection: mk(), prefix: PREFIX, concurrency: 3 });
            const svc = new mods.dis.InviteWelcomeDispatchService({ welcomeEnqueuer: (id: string) => mods.job.addWelcomeJob(queue, id), welcomeEnqueueTimeoutMs: 2000 });
            return { queue, svc, close: async () => { await registry.closeAll({ force: false, perCloseTimeoutMs: 5000 }); conns.forEach(c => c.disconnect()); } };
        }

        redisIt("the winner is dispatched twice and concurrently: exactly ONE email; a follower adds none; the second dispatch reports duplicate", async () => {
            reset(); const p = pipeline();
            try {
                const s = await winner();
                const results = await Promise.all([p.svc.dispatch(s.fin), p.svc.dispatch(s.fin), p.svc.dispatch(s.fin)]);
                assert.equal(results.filter(r => r === "queued").length >= 1, true); assert.ok(results.every(r => r === "queued" || r === "duplicate"));
                await until("one email", () => sent.length === 1);
                const follower = await p4.execute(s.p4input);
                assert.equal(await p.svc.dispatch(follower), "not_winner");
                assert.equal(await p.svc.dispatch(s.fin), "duplicate");
                await sleep(600);
                assert.equal(sent.length, 1); assert.equal(sent[0].to, s.user.email);
                assert.equal((await p.queue.getJobCounts("completed")).completed, 1);
            } finally { await p.close(); }
        });

        redisIt("two different winners each get their own email", async () => {
            reset(); const p = pipeline();
            try {
                const a = await winner(), b = await winner();
                await p.svc.dispatch(a.fin); await p.svc.dispatch(b.fin);
                await until("two emails", () => sent.length === 2);
                assert.deepEqual(sent.map(m => m.to).sort(), [a.user.email, b.user.email].sort());
            } finally { await p.close(); }
        });

        redisIt("a provider failure marks the job FAILED with a sanitised reason, is not retried, and a repeated dispatch does not re-send; the acceptance and P5 session are untouched", async () => {
            reset(); const p = pipeline(); failSend = new Error("smtp down for someone@example.com");
            try {
                const s = await winner(); await p5.execute({ finalization: s.fin, meta: { ip: "1.1.1.1", userAgent: null } });
                const before = await publicState(s);
                assert.equal(await p.svc.dispatch(s.fin), "queued");
                await until("failed", async () => (await p.queue.getJobCounts("failed")).failed === 1);
                const job = await p.queue.getJob(`welcome_${s.invite.id}`);
                assert.equal(job.attemptsMade, 1); assert.match(job.failedReason, /^welcome email delivery failed: Error: smtp down for \[email\]/);
                failSend = null;
                assert.equal(await p.svc.dispatch(s.fin), "duplicate");                       // no second attempt even though the provider has recovered
                await sleep(600); assert.equal(sent.length, 0);
                assert.equal(await publicState(s), before);
            } finally { failSend = null; await p.close(); }
        });

        redisIt("the worker skips (job completes, nothing sent) when the invite is revoked between dispatch and delivery", async () => {
            reset(); const p = pipeline();
            try {
                const s = await winner();
                await w.prisma.invite.update({ where: { id: s.invite.id }, data: { revokedAt: new Date() } });
                await p.svc.dispatch(s.fin);
                await until("completed", async () => (await p.queue.getJobCounts("completed")).completed === 1);
                assert.equal(sent.length, 0); assert.deepEqual((await p.queue.getJob(`welcome_${s.invite.id}`)).returnvalue, { outcome: "skipped", reason: "invite_revoked" });
            } finally { await p.close(); }
        });
    });

    describe("production wiring", () => {
        it("the real DI container resolves both services and the lazy enqueuer", async () => {
            const { container, initContainer } = await import("../../src/container");
            initContainer();
            const scope = container.createScope();
            assert.equal(scope.resolve<any>("inviteWelcomeDispatchService").constructor.name, "InviteWelcomeDispatchService");
            assert.equal(scope.resolve<any>("inviteWelcomeDeliveryService").constructor.name, "InviteWelcomeDeliveryService");
            assert.equal(typeof scope.resolve<any>("welcomeEnqueuer"), "function"); assert.equal(scope.resolve<any>("welcomeEnqueueTimeoutMs"), 2000);
        });
    });
});

async function captureLogs<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
    const lines: string[] = []; const o = { w: console.warn, e: console.error, l: console.log };
    console.warn = console.error = console.log = (...a: any[]) => { lines.push(a.join(" ")); };
    try { return { value: await fn(), out: lines.join("\n") }; } finally { console.warn = o.w; console.error = o.e; console.log = o.l; }
}
void ALL;

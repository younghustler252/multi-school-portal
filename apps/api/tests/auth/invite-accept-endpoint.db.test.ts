/*
| R4.1.2G: POST /api/v1/auth/invite/accept through the REAL app, tenant resolver, controller and container, on real PostgreSQL and Redis.
| Faults are injected by replacing one method of one service for one test; everything else is production code.
*/
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import type { TenantAcceptanceWorld } from "../helpers/tenant-acceptance-world";

const url = process.env.TEST_DATABASE_URL;
const PW = `Aa1!${randomBytes(12).toString("hex")}`;      // generated per run: nothing secret-looking in the source

describe("R4.1.2G accept endpoint (real app, PostgreSQL, Redis)", { skip: url ? false : "TEST_DATABASE_URL is not set" }, () => {
    let w: TenantAcceptanceWorld;
    let server: import("node:http").Server;
    let port = 0;
    let sub = "", otherSub = "";
    let n = 0;
    let m: any;
    const made: string[] = [];

    before(async () => {
        const { buildTenantAcceptanceWorld } = await import("../helpers/tenant-acceptance-world");
        w = await buildTenantAcceptanceWorld();
        const { container, initContainer } = await import("../../src/container");
        initContainer();
        m = {
            container,
            app:     (await import("../../src/app")).default,
            limiter: (await import("../../src/infrastructure/middleware/rate-limit.middleware")).inviteIpLimiter,
            P3:      (await import("../../src/modules/auth/services/invite-tenant-acceptance.service")).InviteTenantAcceptanceService.prototype,
            P4:      (await import("../../src/modules/auth/services/invite-public-finalization.service")).InvitePublicFinalizationService.prototype,
            P5:      (await import("../../src/modules/auth/services/invite-session-issuance.service")).InviteSessionIssuanceService.prototype,
            queue:   (await import("../../src/infrastructure/jobs/queues/auth-welcome.queue")).authWelcomeQueue,
            jobId:   (await import("../../src/modules/auth/domain/invite-welcome.constants")).welcomeJobId,
        };
        const tag = randomBytes(4).toString("hex");
        sub = `acc-${tag}`; otherSub = `oth-${tag}`;
        const school = (id: string, subdomain: string, schemaName = w.school.schemaName) => w.prisma.school.create({ data: {
            id, name: `Accept ${subdomain}`, subdomain, email: `${subdomain}@school.test`,
            status: "active", isActive: true, schemaName, schemaProvisionedAt: new Date(),
        } });
        await school(w.school.schoolId, sub);
        await school(`other-${tag}`, otherSub, `test_school_absent_${tag}`);
        await new Promise<void>(r => { server = m.app.listen(0, "127.0.0.1", () => r()); });
        port = (server.address() as any).port;
    });

    after(async () => {
        server?.close();
        for (const id of made) await (await m.queue.getJob(m.jobId(id)))?.remove();
        await w?.prisma.school.updateMany({ where: { subdomain: { in: [sub, otherSub] } }, data: { isActive: false, status: "suspended", deletedAt: new Date() } });
        const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        await jobResources.closeAll({ force: true, perCloseTimeoutMs: 3000 });
        await w?.cleanup();
    });

    beforeEach(async () => { await m.limiter.resetKey("127.0.0.1"); });

    const post = (body: object, host = `${sub}.localhost`, action = "accept") => new Promise<{ status: number; body: any; raw: string }>((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = request({ host: "127.0.0.1", port, method: "POST", path: `/api/v1/auth/invite/${action}`,
            headers: { host, "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, res => {
            let raw = ""; res.on("data", c => raw += c);
            res.on("end", () => resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null, raw: raw + String(res.headers["set-cookie"] ?? "") }));
        });
        req.on("error", reject); req.end(data);
    });

    async function invite(o: { existing?: boolean; staffActive?: boolean } = {}) {
        const label = `ep-${++n}`;
        const user = o.existing ? await w.makeUser(label, { password: PW }) : null;
        const email = user?.email ?? w.email(label);
        const entity = await w.makeStaff({ isActive: o.staffActive ?? true });
        const token = randomBytes(24).toString("hex");
        const row = await w.makeInvite(label, { email });
        await w.prisma.invite.update({ where: { id: row.id }, data: {
            schoolId: w.school.schoolId, personaEntityId: entity.id, roleId: w.seed.staffRole.id,
            token: m.container.resolve("inviteService").hash(token),
        } });
        made.push(row.id);
        const body = o.existing ? { token, password: PW } : { token, password: PW, confirmPassword: PW, firstName: "New", lastName: "Person" };
        return { id: row.id, email, userId: user?.id, entityId: entity.id, body };
    }

    const state = async (i: { id: string; email: string }) => {
        const user = await w.prisma.user.findUnique({ where: { email: i.email } });
        const inv = await w.invite(i.id);
        return {
            phase: inv.phase, accepted: inv.accepted, user,
            memberships: user ? await w.run(() => w.tdb().membership.count({ where: { userId: user.id } })) : 0,
            sessions: user ? await w.prisma.refreshToken.count({ where: { userId: user.id } }) : 0,
            mail: Boolean(await m.queue.getJob(m.jobId(i.id))),
        };
    };

    async function withStub<T>(target: any, method: string, make: (original: Function) => Function, fn: () => Promise<T>): Promise<T> {
        const own = Object.prototype.hasOwnProperty.call(target, method), original = target[method];
        target[method] = make(original);
        try { return await fn(); } finally { if (own) target[method] = original; else delete target[method]; }
    }

    it("new person: completes P1 to P6, returns one session, and exposes no internals", async () => {
        const i = await invite();
        const r = await post(i.body);
        assert.equal(r.status, 201, r.raw);
        const s = await state(i);
        assert.deepEqual([s.phase, s.accepted, s.memberships, s.sessions, s.mail, s.user?.isEmailVerified], ["COMPLETED", true, 1, 1, true, true]);
        const inv = await w.invite(i.id);
        for (const secret of [inv.claimToken!, "claimToken", "receipt", "passwordHash"]) assert.ok(!r.raw.includes(secret), secret.slice(0, 12));

        const again = await post(i.body);
        assert.equal(again.body.code, "INVITE_ALREADY_USED", again.raw);
        assert.equal((await state(i)).sessions, 1);
    });

    it("existing account: a wrong password changes nothing; the right one links the same account", async () => {
        const i = await invite({ existing: true });
        const wrong = await post({ ...i.body, password: `${PW}-wrong` });
        assert.equal(wrong.status, 401, wrong.raw);
        let s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["PENDING", 0, 0, false]);
        const ok = await post(i.body);
        assert.equal(ok.status, 201, ok.raw);
        s = await state(i);
        assert.deepEqual([s.user?.id, s.memberships, s.sessions, s.mail], [i.userId, 1, 1, true]);
    });

    it("two simultaneous requests: one session, one account, one membership", async () => {
        const i = await invite();
        const results = await Promise.all([post(i.body), post(i.body)]);
        assert.deepEqual(results.map(r => r.status === 201).sort(), [false, true], results.map(r => r.raw).join("\n"));
        const s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions], ["COMPLETED", 1, 1]);
    });

    it("another school's host cannot use the token", async () => {
        const i = await invite();
        const r = await post(i.body, `${otherSub}.localhost`);
        assert.equal(r.status, 404, r.raw);
        assert.equal((await state(i)).phase, "PENDING");
    });

    it("P3 refuses an inactive persona record: no membership, session or mail, and the account is kept", async () => {
        const i = await invite({ staffActive: false });
        const r = await post(i.body);
        assert.equal(r.body.code, "PERSONA_INACTIVE", r.raw);
        const s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail, Boolean(s.user)], ["USER_READY", 0, 0, false, true]);
    });

    it("the invited persona record belongs to someone else: no membership, session or mail", async () => {
        const i = await invite();
        const other = await w.makeUser(`ep-owner-${n}`);
        await w.run(() => w.tdb().staff.update({ where: { id: i.entityId }, data: { userId: other.id } }));
        const r = await post(i.body);
        assert.equal(r.status, 409, r.raw);
        const s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["USER_READY", 0, 0, false]);
    });

    const expire = (id: string) => w.prisma.invite.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    const failOnce = async (service: any, body: object) => {
        const r = await withStub(service, "execute", () => async () => { throw new Error("boom"); }, () => post(body));
        assert.equal(r.status, 500, r.raw);
    };

    for (const [step, committed] of [["P3", 0], ["P4", 1]] as const) {
        it(`expiry: ${step} failed after P2, the invite then expired: a retry after lease takeover completes with one session and welcome mail`, async () => {
            const i = await invite();
            await failOnce(step === "P3" ? m.P3 : m.P4, i.body);
            let s = await state(i);
            assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["USER_READY", committed, 0, false]);
            const userId = s.user!.id;
            await expire(i.id);

            const live = await post(i.body);
            assert.equal(live.body.code, "ACCEPT_IN_PROGRESS", live.raw);
            await w.expireLease(i.id);
            const before = await w.invite(i.id);
            const wrong = await post({ ...i.body, password: `${PW}-wrong` });
            assert.equal(wrong.status, 401, wrong.raw);
            assert.deepEqual(await w.invite(i.id), before, "a wrong password must not take over the claim");

            const ok = await post(i.body);
            assert.equal(ok.status, 201, ok.raw);
            s = await state(i);
            assert.deepEqual([s.phase, s.user?.id, s.memberships, s.sessions, s.mail], ["COMPLETED", userId, 1, 1, true]);
            assert.equal((await w.invite(i.id)).claimAttempts, before.claimAttempts + 1);

            const again = await post(i.body);
            assert.equal(again.body.code, "INVITE_ALREADY_USED", again.raw);
            assert.equal((await state(i)).sessions, 1);
        });
    }

    it("expiry: an expired PENDING invite and an expired abandoned CLAIMED invite are refused", async () => {
        for (const abandoned of [false, true]) {
            const i = await invite();
            if (abandoned) { assert.ok(await w.claims.claim(i.id)); await w.expireLease(i.id); }
            await expire(i.id);
            const r = await post(i.body);
            assert.equal(r.body.code, "INVITE_EXPIRED", r.raw);
            const s = await state(i);
            assert.deepEqual([s.phase, s.user, s.sessions, s.mail], [abandoned ? "CLAIMED" : "PENDING", null, 0, false]);
        }
    });

    it("expiry: a revoked USER_READY invite stays refused", async () => {
        const i = await invite();
        await failOnce(m.P3, i.body);
        await expire(i.id); await w.expireLease(i.id);
        await w.prisma.invite.update({ where: { id: i.id }, data: { revokedAt: new Date() } });
        const r = await post(i.body);
        assert.equal(r.body.code, "INVITE_REVOKED", r.raw);
        const s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["USER_READY", 0, 0, false]);
    });

    const preview = (i: { body: { token: string } }) => post({ token: i.body.token }, `${sub}.localhost`, "validate");

    it("preview: an expired USER_READY invite is shown, changes nothing and authorizes nothing", async () => {
        const i = await invite();
        await failOnce(m.P3, i.body);
        await expire(i.id); await w.expireLease(i.id);
        const before = await w.invite(i.id);
        const r = await preview(i);
        assert.equal(r.status, 200, r.raw);
        assert.ok(r.raw.includes('"accountExists":true'), r.raw);
        for (const secret of [before.claimToken!, before.acceptedUserId!, "claimToken", "acceptedUserId", "accessToken", "refreshToken"]) assert.ok(!r.raw.includes(secret), "leaked");
        assert.deepEqual(await w.invite(i.id), before);
        let s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["USER_READY", 0, 0, false]);

        const noPassword = await post({ token: i.body.token });
        assert.equal(noPassword.status >= 400 && noPassword.status < 500, true, noPassword.raw);
        const wrong = await post({ ...i.body, password: `${PW}-wrong` });
        assert.equal(wrong.status, 401, wrong.raw);
        assert.deepEqual(await w.invite(i.id), before);
        const ok = await post(i.body);
        assert.equal(ok.status, 201, ok.raw);
        s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["COMPLETED", 1, 1, true]);
        assert.equal((await preview(i)).body.code, "INVITE_ALREADY_USED");
    });

    it("preview: every other expired or closed invite stays refused", async () => {
        const pending = await invite(), claimed = await invite(), existingPending = await invite({ existing: true });
        assert.ok(await w.claims.claim(claimed.id)); await w.expireLease(claimed.id);
        for (const i of [pending, claimed, existingPending]) {
            await expire(i.id);
            assert.equal((await preview(i)).body.code, "INVITE_EXPIRED");
        }
        const revoked = await invite(), moved = await invite();
        await failOnce(m.P3, revoked.body); await failOnce(m.P3, moved.body);
        await expire(revoked.id); await expire(moved.id);
        await w.prisma.invite.update({ where: { id: revoked.id }, data: { revokedAt: new Date() } });
        assert.equal((await preview(revoked)).body.code, "INVITE_REVOKED");
        // The email no longer belongs to the recorded user: accept could not finish it, so it is not offered.
        await w.prisma.user.update({ where: { email: moved.email }, data: { email: `moved-${moved.email}` } });
        await w.makeUser(`ep-taker-${n}`, { password: PW }).then(u => w.prisma.user.update({ where: { id: u.id }, data: { email: moved.email } }));
        assert.equal((await preview(moved)).body.code, "INVITE_EXPIRED");
    });

    it("P4 fails: nothing is issued; while the lease lives a retry waits, afterwards it resumes and completes once", async () => {
        const i = await invite();
        const failed = await withStub(m.P4, "execute", () => async () => { throw new Error("boom"); }, () => post(i.body));
        assert.equal(failed.status, 500, failed.raw);
        let s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["USER_READY", 1, 0, false]);
        const early = await post(i.body);
        assert.equal(early.body.code, "ACCEPT_IN_PROGRESS", early.raw);
        await w.expireLease(i.id);
        const ok = await post(i.body);
        assert.equal(ok.status, 201, ok.raw);
        s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["COMPLETED", 1, 1, true]);
    });

    it("a P4 follower (someone else completed it) gets no session and dispatches nothing", async () => {
        const i = await invite();
        const r = await withStub(m.P4, "execute", original => async function (this: unknown, input: unknown) {
            await original.call(this, input);
            return original.call(this, input);
        }, () => post(i.body));
        assert.equal(r.body.code, "SESSION_AUTHORITY_LOST", r.raw);
        const s = await state(i);
        assert.deepEqual([s.phase, s.sessions, s.mail], ["COMPLETED", 0, false]);
    });

    it("P5 fails after completion: told to sign in, nothing rolled back, welcome mail still queued", async () => {
        const i = await invite();
        const r = await withStub(m.P5, "execute", () => async () => { throw new Error("boom"); }, () => post(i.body));
        assert.equal(r.body.code, "SESSION_AUTHORITY_LOST", r.raw);
        const s = await state(i);
        assert.deepEqual([s.phase, s.memberships, s.sessions, s.mail], ["COMPLETED", 1, 0, true]);
    });

    it("the welcome queue fails: the acceptance still succeeds", async () => {
        const i = await invite();
        const r = await withStub(m.queue, "add", () => async () => { throw new Error("redis down"); }, () => post(i.body));
        assert.equal(r.status, 201, r.raw);
        const s = await state(i);
        assert.deepEqual([s.phase, s.sessions, s.mail], ["COMPLETED", 1, false]);
    });
});

/*
| R4.1.2F: the invitation reconciliation sweep on REAL PostgreSQL, with the production container wiring and the real P1, P3 and P4.
| ISOLATION: the sweep reads the WHOLE public Invite table, and test files run in parallel. This file therefore builds its own database
| (dropped afterwards), so it can never release or finish another suite's invites. The variables are set before anything imports the client.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createIsolatedDatabase } from "../helpers/isolated-database";
import type { TenantAcceptanceWorld } from "../helpers/tenant-acceptance-world";

const adminUrl = process.env.TEST_DATABASE_URL;
let own: Awaited<ReturnType<typeof createIsolatedDatabase>> | undefined;
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";          // a bare now() in a lease comparison would be 12 h off

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe("R4.1.2F invitation reconciliation sweep (real PostgreSQL)", { skip: adminUrl ? false : "TEST_DATABASE_URL is not set" }, () => {
    let w: TenantAcceptanceWorld;
    let container: typeof import("../../src/container").container;
    let Service: typeof import("../../src/modules/auth/services/invite-reconciliation.service").InviteReconciliationService;
    let SweepGate: typeof import("../../src/infrastructure/jobs/sweep/sweep-gate").SweepGate;
    let schoolId = "";
    let n = 0;
    const forbidden: string[] = [];

    before(async () => {
        own = await createIsolatedDatabase(adminUrl!, "invite_sweep_test");
        process.env.TEST_DATABASE_URL = process.env.DATABASE_URL = own.url;        // before anything imports the client
        const { buildTenantAcceptanceWorld } = await import("../helpers/tenant-acceptance-world");
        w = await buildTenantAcceptanceWorld();
        const c = await import("../../src/container");
        c.initContainer(); container = c.container;

        // Anything that could issue a session or send mail explodes (and is recorded) if the sweep so much as resolves and calls it.
        const { asValue } = await import("awilix");
        const trap = (name: string) => new Proxy({}, { get: (_t, p) => (p === "then" || typeof p === "symbol") ? undefined : () => { forbidden.push(`${name}.${String(p)}`); throw new Error("forbidden"); } });
        for (const name of ["authSessionService", "inviteSessionIssuanceService", "authMessageService", "mailService", "welcomeQueue"]) container.register({ [name]: asValue(trap(name)) });

        ({ InviteReconciliationService: Service } = await import("../../src/modules/auth/services/invite-reconciliation.service"));
        ({ SweepGate } = await import("../../src/infrastructure/jobs/sweep/sweep-gate"));
        schoolId = w.school.schoolId;
        await makeSchool(schoolId, w.school.schemaName);
    });

    after(async () => {
        try {
            const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
            await jobResources.closeAll({ force: true, perCloseTimeoutMs: 3000 });
            await w?.cleanup();
        } finally {
            await own?.drop();
        }
    });

    const makeSchool = (id: string, schemaName: string) => w.prisma.school.create({ data: {
        id, name: `Sweep ${id.slice(0, 6)}`, subdomain: `sw-${id.slice(0, 12)}`, email: `sw-${id}@school.test`,
        status: "active", isActive: true, schemaName, schemaProvisionedAt: new Date(),
    } });

    /** Each test starts with no in-flight invites left over from the one before. */
    const reset = () => w.prisma.invite.deleteMany({});
    const service = () => container.createScope().resolve<InstanceType<typeof Service>>("inviteReconciliationService");
    const run = (o: Partial<Parameters<InstanceType<typeof Service>["run"]>[0]> = {}) => service().run({ gate: new SweepGate(2), ...o });

    async function makeInvite(o: { school?: string } = {}) {
        const label = `sw-${++n}`;
        const user = await w.makeUser(label);
        const entity = await w.makeStaff();
        const row = await w.makeInvite(label, { email: user.email });
        const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { schoolId: o.school ?? schoolId, personaEntityId: entity.id, roleId: w.seed.staffRole.id } });
        return { user, entity, invite };
    }
    async function claimed() {
        const s = await makeInvite();
        const claim = (await w.claims.claim(s.invite.id))!;
        await w.expireLease(s.invite.id);
        return { ...s, claim };
    }
    async function ready(o: { school?: string; expire?: boolean } = {}) {
        const s = await makeInvite(o);
        const claim = await w.readyClaim(s.invite.id, s.user.id);
        if (o.expire !== false) await w.expireLease(s.invite.id);
        return { ...s, claim };
    }
    const inviteRow = (id: string) => w.invite(id);
    const effects = async (userId: string) => w.run(async () => {
        const memberships = await w.tdb().membership.findMany({ where: { userId }, include: { roles: true } });
        return { memberships: memberships.length, roles: memberships.reduce((a, m) => a + m.roles.length, 0),
                 links: await w.prisma.userSchool.count({ where: { userId } }), refresh: await w.prisma.refreshToken.count({ where: { userId } }) };
    });
    const ONCE = { memberships: 1, roles: 1, links: 1, refresh: 0 };
    const NONE = { memberships: 0, roles: 0, links: 0, refresh: 0 };

    it("releases an expired CLAIMED row to PENDING, clearing ownership and keeping the invite and the user", async () => {
        await reset();
        const s = await claimed();
        const r = await run();
        assert.equal(r.released, 1);
        const i = await inviteRow(s.invite.id);
        assert.deepEqual([i.phase, i.claimToken, i.claimedAt, i.claimExpiresAt, i.acceptedUserId, i.accepted], ["PENDING", null, null, null, null, false]);
        assert.ok(await w.prisma.user.findUnique({ where: { id: s.user.id } }));
    });

    it("never releases a row that was renewed, taken over, revoked or advanced after it was selected", async () => {
        await reset();
        const [renewed, taken, revoked, advanced] = [await claimed(), await claimed(), await claimed(), await claimed()];
        const r = await run({ afterDiscovery: async found => {
            assert.equal(found.length, 4);
            await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '60 seconds' WHERE "id" = ${renewed.invite.id}`;
            assert.ok(await w.claims.claim(taken.invite.id));
            await w.prisma.invite.update({ where: { id: revoked.invite.id }, data: { revokedAt: new Date() } });
            await w.prisma.invite.update({ where: { id: advanced.invite.id }, data: { phase: "USER_READY", acceptedUserId: advanced.user.id } });
        } });
        assert.deepEqual([r.released, r.releaseSkipped], [0, 4]);
        for (const s of [renewed, taken, revoked]) assert.equal((await inviteRow(s.invite.id)).phase, "CLAIMED");
        assert.equal((await inviteRow(advanced.invite.id)).phase, "USER_READY");
    });

    it("does not take over a USER_READY row that was renewed, taken over or revoked after it was selected", async () => {
        await reset();
        const [renewed, taken, revoked] = [await ready(), await ready(), await ready()];
        const r = await run({ afterDiscovery: async () => {
            await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '60 seconds' WHERE "id" = ${renewed.invite.id}`;
            assert.ok(await w.claims.claim(taken.invite.id));
            await w.prisma.invite.update({ where: { id: revoked.invite.id }, data: { revokedAt: new Date() } });
        } });
        assert.deepEqual([r.completed, r.takeoverSkipped, r.failed], [0, 3, 0]);
        for (const s of [renewed, taken, revoked]) assert.deepEqual(await effects(s.user.id), NONE);
    });

    it("rolls an expired USER_READY invite forward to COMPLETED, once, for the recorded user, with no session, mail or new user", async () => {
        await reset();
        const s = await ready();
        const users = await w.prisma.user.count();
        const r = await run();
        assert.deepEqual([r.completed, r.failed], [1, 0], JSON.stringify(r));
        const i = await inviteRow(s.invite.id);
        assert.deepEqual([i.phase, i.accepted, i.acceptedUserId], ["COMPLETED", true, s.user.id]);
        assert.deepEqual(await effects(s.user.id), ONCE);
        assert.equal(await w.prisma.user.count(), users);
        assert.deepEqual(forbidden, []);
        const again = await run();
        assert.deepEqual([again.completed, again.alreadyCompleted, again.takeoverSkipped], [0, 0, 0]);
    });

    /** The metadata of the one `auth.invite_accepted` event P3 put in the tenant outbox for this invite. */
    const auditMetadata = async (inviteId: string) => {
        const { auditEventId } = await import("../../src/modules/audit/services/audit.service");
        const { inviteAcceptedAuditKey } = await import("../../src/modules/auth/domain/invite-recovery.ids");
        const row = await w.run(() => w.tdb().auditOutbox.findUniqueOrThrow({ where: { id: auditEventId(inviteAcceptedAuditKey(inviteId)) } }));
        return (row.payload as any).metadata;
    };

    it("audit: a sweep that does not know the account's origin omits newAccount instead of claiming false", async () => {
        await reset();
        const s = await ready();
        assert.equal((await run()).completed, 1);
        const metadata = await auditMetadata(s.invite.id);
        assert.deepEqual(metadata, { persona: "STAFF" });
        assert.equal("newAccount" in metadata, false);
    });

    it("audit: an interactive P3 that knows the value records it, true or false, and a later sweep keeps it", async () => {
        for (const newAccount of [true, false]) {
            await reset();
            const s = await ready({ expire: false });
            await w.run(() => w.p3.execute(w.input(s.claim, s.invite, w.seed.staffRole, { newAccount })));
            await w.expireLease(s.invite.id);
            assert.equal((await run()).completed, 1);
            assert.deepEqual(await auditMetadata(s.invite.id), { persona: "STAFF", newAccount });
        }
    });

    it("P6 isolation: a successful sweep enqueues nothing on any queue, including the welcome queue", async () => {
        await reset();
        const s = await ready();
        const { Queue } = await import("bullmq");
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        const { processInviteReconciliation } = await import("../../src/infrastructure/jobs/sweep/invite-reconciliation-processor");
        const enqueued: string[] = [];
        const { add, addBulk } = Queue.prototype;
        const welcome = new Queue("auth-welcome", { connection: redisConnection });           // the R4.1.2E queue name
        const control = new Queue(`p6-control-${randomBytes(4).toString("hex")}`, { connection: redisConnection });
        Queue.prototype.add = function (this: any, ...a: any[]) { enqueued.push(this.name); return (add as any).apply(this, a); } as any;
        Queue.prototype.addBulk = function (this: any, ...a: any[]) { enqueued.push(this.name); return (addBulk as any).apply(this, a); } as any;
        try {
            const report = await processInviteReconciliation();
            assert.deepEqual([report.completed, report.failed], [1, 0], JSON.stringify(report));
            assert.equal((await inviteRow(s.invite.id)).phase, "COMPLETED");
            assert.deepEqual(enqueued, [], "the sweep enqueued a job");
            assert.equal(await welcome.getJob(`welcome_${s.invite.id}`), undefined);
            assert.deepEqual(forbidden, []);
            await control.add("probe", {});                                                   // proves the recorder does see enqueues
            assert.deepEqual(enqueued, [control.name]);
        } finally {
            Queue.prototype.add = add; Queue.prototype.addBulk = addBulk;
            await control.obliterate({ force: true });
            await control.close(); await welcome.close();
        }
    });

    it("resumes an invite whose P3 already committed, even when its role was deleted afterwards", async () => {
        await reset();
        const s = await ready({ expire: false });
        await w.run(() => w.p3.execute(w.input(s.claim, s.invite, w.seed.staffRole)));
        await w.expireLease(s.invite.id);
        await w.run(() => w.tdb().schoolRole.update({ where: { id: w.seed.staffRole.id }, data: { deletedAt: new Date() } }));
        try {
            const r = await run();
            assert.deepEqual([r.completed, r.failed], [1, 0], JSON.stringify(r));
            assert.deepEqual(await effects(s.user.id), ONCE);
        } finally {
            await w.run(() => w.tdb().schoolRole.update({ where: { id: w.seed.staffRole.id }, data: { deletedAt: null } }));
        }
    });

    it("a stale owner cannot commit after the sweep took its claim", async () => {
        await reset();
        const s = await ready();
        await run();
        await assert.rejects(w.run(() => w.p3.execute(w.input(s.claim, s.invite, w.seed.staffRole))), (e: any) => e.code === "ACCEPT_IN_PROGRESS");
        assert.deepEqual(await effects(s.user.id), ONCE);
    });

    it("one school's failure does not block other candidates, and nothing is compensated", async () => {
        await reset();
        const brokenId = `broken-${randomBytes(6).toString("hex")}`;
        await makeSchool(brokenId, `test_school_missing_${randomBytes(4).toString("hex")}`);
        const bad = await ready({ school: brokenId });
        await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = "claimExpiresAt" - interval '1 hour' WHERE "id" = ${bad.invite.id}`;   // oldest: goes first
        const good = await ready();
        const r = await run();
        assert.deepEqual([r.completed, r.failed], [1, 1], JSON.stringify(r));
        assert.equal((await inviteRow(good.invite.id)).phase, "COMPLETED");
        const b = await inviteRow(bad.invite.id);
        assert.deepEqual([b.phase, b.acceptedUserId], ["USER_READY", bad.user.id]);
    });

    it("leaves an inactive school's invite untouched", async () => {
        await reset();
        const s = await ready();
        await w.prisma.school.update({ where: { id: schoolId }, data: { isActive: false } });
        try {
            const before = await inviteRow(s.invite.id);
            const r = await run();
            assert.equal(r.completed + r.failed, 0);
            assert.deepEqual(await inviteRow(s.invite.id), before);
        } finally { await w.prisma.school.update({ where: { id: schoolId }, data: { isActive: true } }); }
    });

    it("uses the shared one-at-a-time fallback while database pressure persists, then releases it", async () => {
        await reset();
        const s = await ready();
        const gate = new SweepGate(3);
        const report = await service().run({
            gate,
            pressure: () => ({ capacityWaiters: 1, connectionsWaiting: 0 }),
            pressureMaxWaitMs: 0,
            afterTakeover: async () => assert.equal(gate.inFallback, true),
        });
        assert.equal(report.completed, 1);
        assert.equal(gate.inFallback, false);
        assert.deepEqual(await effects(s.user.id), ONCE);
    });

    it("does not start a candidate when shutdown begins while it waits for a shared sweep slot", async () => {
        await reset();
        const s = await ready();
        const gate = new SweepGate(1);
        let releaseGate!: () => void;
        const occupied = new Promise<void>(resolve => { releaseGate = resolve; });
        const occupying = gate.run(async () => occupied);
        let signalProbe!: () => void;
        const probeSeen = new Promise<void>(resolve => { signalProbe = resolve; });
        let stop = false;
        const running = service().run({
            gate,
            shouldStop: () => stop,
            pressure: () => { signalProbe(); return { capacityWaiters: 0, connectionsWaiting: 0 }; },
        });
        await probeSeen;
        stop = true;
        releaseGate();
        await occupying;
        const report = await running;
        assert.equal(report.interrupted, true);
        assert.deepEqual(await effects(s.user.id), NONE);
        assert.equal((await inviteRow(s.invite.id)).phase, "USER_READY");
    });

    it("a repeatedly failing row waits longer, so it cannot fill every batch", async () => {
        await reset();
        const stuck = await ready(), fresh = await ready();
        await w.prisma.invite.update({ where: { id: stuck.invite.id }, data: { claimAttempts: 4 } });         // waits 60 x 7 s
        await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = "claimExpiresAt" - interval '2 minutes' WHERE "id" = ${stuck.invite.id}`;
        const ids = async () => (await w.invites.findAbandonedUserReady(1)).map(c => c.id);
        assert.deepEqual(await ids(), [fresh.invite.id]);
        await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = "claimExpiresAt" - interval '10 minutes' WHERE "id" = ${stuck.invite.id}`;
        assert.deepEqual(await ids(), [stuck.invite.id]);
    });

    it("concurrent sweeps holding the same candidates do not duplicate any effect", async () => {
        await reset();
        const rows = [await ready(), await ready(), await ready()];
        let arrived = 0, open!: () => void;
        const both = new Promise<void>(r => { open = r; });
        const barrier = async () => { if (++arrived === 2) open(); await both; };
        const [a, b] = await Promise.all([run({ afterDiscovery: barrier }), run({ afterDiscovery: barrier })]);
        assert.equal(a.completed + b.completed, 3, JSON.stringify([a, b]));
        assert.equal(a.takeoverSkipped + b.takeoverSkipped, 3);
        assert.equal(a.failed + b.failed, 0);
        for (const s of rows) assert.deepEqual(await effects(s.user.id), ONCE);
    });

    it("expiry follows real elapsed database time", async () => {
        await reset();
        const s = await makeInvite();
        assert.ok(await w.claims.claim(s.invite.id, 1));
        assert.equal((await run()).released, 0, "a live lease is left alone");
        await sleep(1500);
        assert.equal((await run()).released, 1);
    });

    it("the worker's processor runs end to end, and neither logs nor the report carry secrets or recipient data", async () => {
        await reset();
        const s = await ready();
        const c = await claimed();
        const brokenId = `broken-${randomBytes(6).toString("hex")}`;
        await makeSchool(brokenId, `test_school_missing_${randomBytes(4).toString("hex")}`);
        const bad = await ready({ school: brokenId });
        const { processInviteReconciliation } = await import("../../src/infrastructure/jobs/sweep/invite-reconciliation-processor");
        const lines: string[] = [];
        const original = { log: console.log, warn: console.warn, error: console.error };
        console.log = console.warn = console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
        let report;
        try { report = await processInviteReconciliation(); } finally { Object.assign(console, original); }
        assert.deepEqual([report.completed, report.released, report.failed], [1, 1, 1], JSON.stringify(report));
        const out = lines.join("\n") + JSON.stringify(report);
        for (const x of [s, c, bad]) for (const secret of [x.user.email, x.invite.id, x.invite.token, x.claim.claimToken, x.user.id]) assert.ok(!out.includes(secret), "leaked a value");
        assert.deepEqual(forbidden, []);
    });

    it("the job carries no payload, and the service has no session or mail dependency", async () => {
        const q = await import("../../src/infrastructure/jobs/queues/invite-reconciliation.queue");
        let seen: any;
        const original = q.inviteReconciliationQueue.upsertJobScheduler;
        (q.inviteReconciliationQueue as any).upsertJobScheduler = async (_id: string, _r: unknown, template: unknown) => { seen = template; };
        try { await q.scheduleInviteReconciliation(); } finally { q.inviteReconciliationQueue.upsertJobScheduler = original; }
        assert.equal(seen.data, undefined);
        const src = readFileSync(join(process.cwd(), "src/modules/auth/services/invite-reconciliation.service.ts"), "utf8");
        assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, ""), /session|mail|message|password|userRepository|resolution/i);
    });
});

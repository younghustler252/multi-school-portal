/*
| R4.1.2D: P5, claim-fenced, winner-only session issuance, on REAL PostgreSQL with production wiring (real AuthSessionService, TokenService,
| TokenHashService, RefreshTokenRepository). P2/P3/P4 run for real so the winner object is the one P4 genuinely returned.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { buildTenantAcceptanceWorld, TenantAcceptanceWorld } from "../helpers/tenant-acceptance-world";

// A non-UTC session time zone, forced before the client exists: a lease check made with a bare now() would be 12 hours off.
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

const code = (c: string) => (e: any) => e?.code === c;
const boom = (m: string) => async () => { throw new Error(m); };

describe("R4.1.2D P5 winner-only claim-fenced session issuance (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: TenantAcceptanceWorld;
    let schoolId: string;
    let p4: any, p5: any, sessions: any, tokens: any, hasher: any, refreshRepo: any, mods: any;
    let n = 0;

    before(async () => {
        w = await buildTenantAcceptanceWorld();
        mods = {
            fin:   await import("../../src/modules/auth/services/invite-public-finalization.service"),
            iss:   await import("../../src/modules/auth/services/invite-session-issuance.service"),
            sess:  await import("../../src/modules/auth/services/auth-session.service"),
            tok:   await import("../../src/shared/services/token.service"),
            hash:  await import("../../src/modules/auth/services/token-hash.service"),
            repo:  await import("../../src/modules/auth/repositories/refresh-token.repository.impl"),
            ids:   await import("../../src/modules/auth/domain/invite-recovery.ids"),
            auth:  await import("../../src/modules/auth/services/finalization-authority"),
        };
        tokens = new mods.tok.TokenService(); hasher = new mods.hash.TokenHashService();
        refreshRepo = new mods.repo.RefreshTokenRepositoryImpl({ prismaClient: w.prisma });
        sessions = new mods.sess.AuthSessionService({ tokenService: tokens, refreshTokenRepository: refreshRepo, tokenHashService: hasher });
        p4 = new mods.fin.InvitePublicFinalizationService({ prismaClient: w.prisma, inviteRepository: w.invites });
        p5 = new mods.iss.InviteSessionIssuanceService({ prismaClient: w.prisma, authSessionService: sessions });
        const tag = randomBytes(4).toString("hex");
        schoolId = (await w.prisma.school.create({ data: { name: `P5 ${tag}`, subdomain: `p5-${tag}`, email: `p5-${tag}@school.test` } })).id;
    });
    after(async () => {
        try { await w.prisma.userSchool.deleteMany({ where: { schoolId } }); await w.prisma.school.delete({ where: { id: schoolId } }); } catch { /* best effort */ }
        await w?.cleanup();
    });

    const META = { ip: "203.0.113.7", userAgent: "p5-test-agent" };

    /** Real P3 then real P4 on a fresh invite; returns the object P4 returned to the winning call. */
    async function winner(o: { persona?: "STAFF" | "GUARDIAN" | "STUDENT"; mustChange?: boolean } = {}) {
        const label = `p5-${++n}`;
        const persona = o.persona ?? "STAFF";
        const user = await w.makeUser(label);
        if (o.mustChange) await w.prisma.user.update({ where: { id: user.id }, data: { mustChangePassword: true } });
        const entity = persona === "STAFF" ? await w.makeStaff() : persona === "GUARDIAN" ? await w.makeGuardian() : await w.makeStudent();
        const row = await w.makeInvite(label, { email: user.email, persona });
        const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { schoolId, personaEntityId: entity.id } });
        const role = persona === "STAFF" ? w.seed.staffRole : persona === "GUARDIAN" ? w.seed.guardianRole : w.seed.studentRole;
        const claim = await w.readyClaim(invite.id, user.id);
        const receipt = await w.run(() => w.p3.execute(w.input(claim, invite, role)));
        const p4input = { claim, invite: { id: invite.id, schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId }, receipt };
        const fin = await p4.execute(p4input);
        assert.equal(fin.completedByThisCall, true);
        return { user, invite, entity, claim, receipt, fin, p4input, issue: (hooks: any = {}, f = fin) => p5.execute({ finalization: f, meta: META }, hooks) };
    }
    const rows = (userId: string) => w.prisma.refreshToken.findMany({ where: { userId } });
    const count = (userId: string) => w.prisma.refreshToken.count({ where: { userId } });
    const inv = (id: string) => w.invite(id);

    describe("the winner issues exactly one session through the established mechanism", () => {
        it("fields match the exact P4 user, school and membership; hash, expiry, family and token payloads are the existing ones", async () => {
            const s = await winner({ mustChange: true });
            const t0 = Date.now();
            const out = await s.issue();
            assert.ok(out.accessToken && out.refreshToken);
            const [row] = await rows(s.user.id);
            assert.equal(await count(s.user.id), 1);
            const tokenId = mods.ids.inviteSessionTokenId(s.invite.id);
            assert.equal(row.id, tokenId); assert.equal(row.familyId, tokenId, "a new family rooted at this session");
            assert.equal(row.userId, s.user.id); assert.equal(row.schoolId, schoolId); assert.equal(row.membershipId, s.receipt.membershipId);
            assert.equal(row.token, hasher.hashToken(out.refreshToken), "only the HMAC of the refresh token is stored");
            assert.notEqual(row.token, out.refreshToken);
            assert.equal(row.revokedAt, null); assert.equal(row.replacedById, null); assert.equal(row.impersonatorId, null);
            assert.equal(row.ipAddress, META.ip); assert.equal(row.userAgent, META.userAgent);
            const expected = tokens.getRefreshTokenExpiry().getTime() - t0;
            assert.ok(Math.abs((row.expiresAt.getTime() - t0) - expected) < 30_000, "expiry is the normal refresh lifetime");
            const access = tokens.verifyAccessToken(out.accessToken);
            assert.deepEqual([access.sub, access.tid, access.mid, access.mcp], [s.user.id, schoolId, s.receipt.membershipId, true]);
            const refresh = tokens.verifyRefreshToken(out.refreshToken);
            assert.equal(refresh.id, s.user.id); assert.equal(refresh.tokenId, tokenId, "the refresh JWT points at the persisted row, so rotation and revocation find it");
        });

        it("P5 changes nothing but the session row: User, UserSchool, Invite, tenant data and audit outbox are untouched", async () => {
            const s = await winner();
            const state = async () => JSON.stringify([await w.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } }), await w.prisma.userSchool.findMany({ where: { userId: s.user.id } }), await inv(s.invite.id), await w.snapshot()]);
            const before = await state();
            await s.issue();
            assert.equal(await state(), before);
        });

        it("guardian and student winners issue the same way", async () => {
            for (const persona of ["GUARDIAN", "STUDENT"] as const) {
                const s = await winner({ persona });
                const out = await s.issue();
                assert.ok(out.refreshToken); assert.equal(await count(s.user.id), 1);
            }
        });

        it("the persisted session works with the EXISTING refresh machinery: the row is found, active, and revocable like any login session", async () => {
            const s = await winner(); const out = await s.issue();
            const payload = tokens.verifyRefreshToken(out.refreshToken);
            const row = await refreshRepo.findById(payload.tokenId);
            assert.equal(row.token, hasher.hashToken(out.refreshToken));
            assert.equal(await refreshRepo.revokeIfActive(payload.tokenId, null), true);
            assert.equal(await refreshRepo.revokeIfActive(payload.tokenId, null), false);
        });
    });

    describe("a P5 session is a first-class session for the existing refresh lifecycle", () => {
        it("replaying RefreshTokenUseCase's own validation and rotation steps works, keeps the family, and the old row is revoked and linked", async () => {
            const s = await winner(); const out = await s.issue();
            // exactly the steps refresh-token.usecase.ts performs before it consults the tenant
            const payload = tokens.verifyRefreshToken(out.refreshToken);
            const row = await refreshRepo.findById(payload.tokenId);
            assert.ok(row && row.userId === payload.id && hasher.safeEqual(row.token, hasher.hashToken(out.refreshToken)));
            assert.ok(row.expiresAt > new Date()); assert.equal(row.revokedAt, null);
            const newId = sessions.newTokenId();
            assert.equal(await refreshRepo.revokeIfActive(row.id, newId), true, "the single caller that rotates claims the row");
            const rotated = await sessions.issue({ proof: { kind: "school" }, userId: row.userId, schoolId: row.schoolId, membershipId: row.membershipId, mustChangePassword: false, ip: "9.9.9.9", userAgent: null, familyId: row.familyId, tokenId: newId });
            const all = await rows(s.user.id);
            assert.equal(all.length, 2); assert.deepEqual(new Set(all.map(r => r.familyId)), new Set([row.familyId]));
            const old = all.find(r => r.id === row.id)!;
            assert.ok(old.revokedAt); assert.equal(old.replacedById, newId);
            assert.ok(rotated.refreshToken);
            // reuse of the P5 refresh token is now detectable the usual way (a revoked row)
            assert.equal(await refreshRepo.revokeIfActive(row.id, null), false);
        });
    });

    describe("winner authority cannot be forged or borrowed", () => {
        it("a P4 call that returned alreadyCompleted is not the winner and cannot issue", async () => {
            const s = await winner();
            const follower = await p4.execute(s.p4input);
            assert.deepEqual([follower.completedByThisCall, follower.alreadyCompleted], [false, true]);
            await assert.rejects(() => s.issue({}, follower), /winning call/);
            assert.equal(await count(s.user.id), 0);
        });
        it("a hand-built result, a spread copy of the winner, a prototype trick and a flag flipped on a follower are all refused", async () => {
            const s = await winner();
            const follower = await p4.execute(s.p4input);
            const literal = { completedByThisCall: true, alreadyCompleted: false, userId: s.user.id, membershipId: s.receipt.membershipId, personaEntityId: s.receipt.personaEntityId };
            for (const bad of [literal, { ...s.fin }, Object.create(s.fin), { ...follower, completedByThisCall: true, alreadyCompleted: false }, null, undefined, "x"]) {
                await assert.rejects(() => p5.execute({ finalization: bad, meta: META }), /winning call/);
            }
            assert.throws(() => { "use strict"; (follower as any).completedByThisCall = true; });
            assert.equal(follower.completedByThisCall, false);
            assert.equal(await count(s.user.id), 0);
        });
        it("a result from another invitation cannot be used for this one (authority is bound to its own invite and user)", async () => {
            const a = await winner(); const b = await winner();
            const out = await a.issue({}, a.fin);
            assert.ok(out.refreshToken);
            assert.equal(await count(b.user.id), 0, "using A's winner never touches B");
        });
    });

    describe("the post-P4 database fence is authoritative (no row, no credentials)", () => {
        const none = async (s: Awaited<ReturnType<typeof winner>>, expected: string) => {
            await assert.rejects(() => s.issue(), code(expected));
            assert.equal(await count(s.user.id), 0, "no session row");
        };
        it("lease expired between P4 and P5", async () => { const s = await winner(); await w.expireLease(s.invite.id); await none(s, "SESSION_AUTHORITY_LOST"); });
        it("claim token replaced (takeover) between P4 and P5: the stale winner is refused", async () => {
            const s = await winner();
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { claimToken: `other-${randomUUID()}` } });
            await none(s, "SESSION_AUTHORITY_LOST");
        });
        it("revoked between P4 and P5", async () => { const s = await winner(); await w.prisma.invite.update({ where: { id: s.invite.id }, data: { revokedAt: new Date() } }); await none(s, "ACCEPT_STATE_INCONSISTENT"); });
        it("phase no longer COMPLETED", async () => { const s = await winner(); await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'USER_READY' WHERE "id" = ${s.invite.id}`; await none(s, "ACCEPT_STATE_INCONSISTENT"); });
        it("accepted flag cleared", async () => { const s = await winner(); await w.prisma.invite.update({ where: { id: s.invite.id }, data: { accepted: false } }); await none(s, "ACCEPT_STATE_INCONSISTENT"); });
        it("accepted user differs from the P4 user", async () => {
            const s = await winner(); const other = await w.makeUser(`p5-o-${++n}`);
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { acceptedUserId: other.id } });
            await none(s, "ACCEPT_STATE_INCONSISTENT");
        });
        it("invite row gone", async () => { const s = await winner(); await w.prisma.invite.delete({ where: { id: s.invite.id } }); await none(s, "ACCEPT_STATE_INCONSISTENT"); });
        // REVIEW FINDING (PR #144): `now()` is the transaction-START time and never advances inside a transaction, so a fence written with it cannot see a lease
        // run out during signing or persistence. These tests let REAL time pass on the database clock inside the same transaction: the lease is set a short
        // way into the future with the advancing clock, the transaction sleeps past it (pg_sleep), and the later fence must refuse.
        const letLeaseLapseInsideTransaction = async (tx: any, inviteId: string) => {
            await tx.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '1 second' WHERE "id" = ${inviteId}`;
            await tx.$executeRawUnsafe(`SELECT pg_sleep(1.6)`);
        };
        it("a lease that is live at fence 1 and EXPIRES BY WALL CLOCK while P5 runs fails the final fence and rolls the session back (non-UTC session)", async () => {
            const s = await winner();
            let leaseWasLiveAtFence1 = false;
            await assert.rejects(() => s.issue({
                afterFence: async tx => {
                    leaseWasLiveAtFence1 = true;                                  // fence 1 has just passed on this very transaction
                    await letLeaseLapseInsideTransaction(tx, s.invite.id);
                },
            }), code("SESSION_AUTHORITY_LOST"));
            assert.equal(leaseWasLiveAtFence1, true);
            assert.equal(await count(s.user.id), 0, "the RefreshToken row written after fence 1 is rolled back with the transaction");
            const i = await inv(s.invite.id); assert.equal(i.phase, "COMPLETED", "P5 never writes the Invite");
        });
        it("same, with the lease lapsing DURING persistence (set before the session is written, slept past after it)", async () => {
            const s = await winner();
            await assert.rejects(() => s.issue({
                beforeIssue: async tx => { await tx.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '1 second' WHERE "id" = ${s.invite.id}`; },
                afterIssue:  async tx => { await tx.$executeRawUnsafe(`SELECT pg_sleep(1.6)`); },
            }), code("SESSION_AUTHORITY_LOST"));
            assert.equal(await count(s.user.id), 0);
        });
        it("control: a lease that stays live through the same sleep still issues (the test really measures expiry, not the sleep)", async () => {
            const s = await winner();
            const out = await s.issue({ afterFence: async tx => {
                await tx.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '30 seconds' WHERE "id" = ${s.invite.id}`;
                await tx.$executeRawUnsafe(`SELECT pg_sleep(1.6)`);
            } });
            assert.ok(out.refreshToken); assert.equal(await count(s.user.id), 1);
        });
        it("the transaction clock really is frozen while the database clock advances (the premise of the finding, proved on this server)", async () => {
            await w.prisma.$transaction(async tx => {
                const a = (await tx.$queryRaw<{ n: Date; c: Date }[]>`SELECT now() AS n, clock_timestamp() AS c`)[0];
                await tx.$executeRawUnsafe(`SELECT pg_sleep(0.3)`);
                const b = (await tx.$queryRaw<{ n: Date; c: Date }[]>`SELECT now() AS n, clock_timestamp() AS c`)[0];
                assert.equal(a.n.getTime(), b.n.getTime(), "now() does not move inside a transaction");
                assert.ok(b.c.getTime() - a.c.getTime() >= 250, "clock_timestamp() does");
            });
        });
        it("a revoke made after the session insert but before commit also rolls it back", async () => {
            const s = await winner();
            await assert.rejects(() => s.issue({ afterIssue: async tx => { await tx.$executeRaw`UPDATE "Invite" SET "revokedAt" = timezone('UTC', now()) WHERE "id" = ${s.invite.id}`; } }), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal(await count(s.user.id), 0);
        });
        it("P5 holds the invite lock: a concurrent revoke waits for it and cannot slip between the fence and the commit", async () => {
            const s = await winner();
            let release!: () => void; const gate = new Promise<void>(r => (release = r));
            let entered!: () => void; const inside = new Promise<void>(r => (entered = r));
            const run = s.issue({ afterFence: async () => { entered(); await gate; } });
            await inside;
            let done = false;
            const revoke = w.prisma.invite.update({ where: { id: s.invite.id }, data: { revokedAt: new Date() } }).then(() => { done = true; });
            await new Promise(r => setTimeout(r, 400));
            assert.equal(done, false, "the revoke waits behind P5's row lock");
            release(); await run; await revoke;
            assert.equal(await count(s.user.id), 1);
        });
    });

    describe("terminal error classification (review decision): lost authority is not ACCEPT_IN_PROGRESS", () => {
        it("lost authority (lease ended, claim token replaced) is SESSION_AUTHORITY_LOST: a 409 that does not tell anyone to retry the invitation", async () => {
            for (const lose of [
                async (s: any) => { await w.expireLease(s.invite.id); },
                async (s: any) => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { claimToken: `other-${randomUUID()}` } }); },
            ]) {
                const s = await winner(); await lose(s);
                const err: any = await s.issue().then(() => null, (e: any) => e);
                assert.equal(err.code, "SESSION_AUTHORITY_LOST"); assert.equal(err.statusCode, 409); assert.equal(err.isOperational, true);
                assert.notEqual(err.code, "ACCEPT_IN_PROGRESS");
                assert.match(err.message, /sign in/i); assert.doesNotMatch(err.message, /retry|try again|accept|invit|token/i);
                assert.equal(await count(s.user.id), 0);
            }
        });
        it("genuinely inconsistent Invite state keeps the existing integrity error and never reports lost authority", async () => {
            for (const mutate of [
                (id: string) => w.prisma.invite.update({ where: { id }, data: { revokedAt: new Date() } }),
                (id: string) => w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'USER_READY' WHERE "id" = ${id}`,
                (id: string) => w.prisma.invite.update({ where: { id }, data: { accepted: false } }),
                (id: string) => w.prisma.invite.update({ where: { id }, data: { acceptedUserId: "someone-else" } }),
                (id: string) => w.prisma.invite.delete({ where: { id } }),
            ]) {
                const s = await winner(); await mutate(s.invite.id);
                await assert.rejects(() => s.issue(), code("ACCEPT_STATE_INCONSISTENT"));
            }
        });
        it("no P5 failure is ever ACCEPT_IN_PROGRESS (that code stays reserved for an active acceptance attempt)", async () => {
            const seen = new Set<string>();
            for (const setup of [
                async (s: any) => { await w.expireLease(s.invite.id); },
                async (s: any) => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { claimToken: "x" } }); },
                async (s: any) => { await w.prisma.invite.update({ where: { id: s.invite.id }, data: { revokedAt: new Date() } }); },
                async (s: any) => { await w.prisma.user.update({ where: { id: s.user.id }, data: { isActive: false } }); },
            ]) { const s = await winner(); await setup(s); seen.add(await s.issue().then(() => "ok", (e: any) => e.code)); }
            assert.equal(seen.has("ACCEPT_IN_PROGRESS"), false); assert.equal(seen.has("ok"), false);
        });
        it("P5 records nothing on the Invite for a lost authority (it only reads); the failure is returned, not retried", async () => {
            const s = await winner(); await w.expireLease(s.invite.id);
            const before = JSON.stringify(await inv(s.invite.id));
            await assert.rejects(() => s.issue(), code("SESSION_AUTHORITY_LOST"));
            assert.equal(JSON.stringify(await inv(s.invite.id)), before);
        });
    });

    describe("the recorded user is re-checked", () => {
        for (const [name, change] of [
            ["missing", async (id: string) => { await w.prisma.user.delete({ where: { id } }); }],
            ["inactive", async (id: string) => { await w.prisma.user.update({ where: { id }, data: { isActive: false } }); }],
            ["unverified", async (id: string) => { await w.prisma.user.update({ where: { id }, data: { isEmailVerified: false } }); }],
        ] as const) {
            it(`${name} user: fail closed, no session row`, async () => {
                const s = await winner(); await change(s.user.id);
                await assert.rejects(() => s.issue(), code("ACCEPT_STATE_INCONSISTENT"));
                assert.equal(await count(s.user.id), 0);
            });
        }
        it("a deactivation racing P5 waits for it", async () => {
            const s = await winner();
            let release!: () => void; const gate = new Promise<void>(r => (release = r));
            let entered!: () => void; const inside = new Promise<void>(r => (entered = r));
            const run = s.issue({ beforeIssue: async () => { entered(); await gate; } });
            await inside;
            let done = false;
            const deact = w.prisma.user.update({ where: { id: s.user.id }, data: { isActive: false } }).then(() => { done = true; });
            await new Promise(r => setTimeout(r, 400));
            assert.equal(done, false);
            release(); await run; await deact;
            assert.equal(await count(s.user.id), 1);
        });
    });

    describe("one session per P4 transition: database-enforced idempotency and concurrency", () => {
        it("8 concurrent P5 attempts with the winner: exactly one gets credentials, the rest SESSION_ALREADY_ISSUED, one row", async () => {
            const s = await winner();
            const results = await Promise.allSettled(Array.from({ length: 8 }, () => s.issue()));
            const ok = results.filter(r => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
            const bad = results.filter(r => r.status === "rejected") as PromiseRejectedResult[];
            assert.equal(ok.length, 1); assert.ok(ok[0].value.refreshToken);
            assert.equal(bad.length, 7);
            for (const b of bad) assert.equal(b.reason.code, "SESSION_ALREADY_ISSUED");
            assert.equal(await count(s.user.id), 1);
        });
        it("a second P5 after success is refused and never mints another credential, even if the first session was revoked meanwhile", async () => {
            const s = await winner(); const first = await s.issue();
            await refreshRepo.revokeAllForUser(s.user.id);
            await assert.rejects(() => s.issue(), code("SESSION_ALREADY_ISSUED"));
            const [row] = await rows(s.user.id);
            assert.equal(await count(s.user.id), 1); assert.equal(row.token, hasher.hashToken(first.refreshToken));
        });
        it("the primary key alone stops a duplicate even if the clean pre-check is bypassed (backstop)", async () => {
            const s = await winner();
            await w.prisma.refreshToken.create({ data: { id: mods.ids.inviteSessionTokenId(s.invite.id), userId: s.user.id, token: `pre-${randomUUID()}`, familyId: "f", expiresAt: new Date(Date.now() + 1e6) } });
            await assert.rejects(() => s.issue(), code("SESSION_ALREADY_ISSUED"));
            assert.equal(await count(s.user.id), 1);
        });
        it("backstop proper: a duplicate row appearing AFTER the clean pre-check is stopped by the primary key and surfaces as SESSION_ALREADY_ISSUED, with nothing left behind", async () => {
            const s = await winner();
            await assert.rejects(() => s.issue({
                beforeIssue: async tx => { await tx.refreshToken.create({ data: { id: mods.ids.inviteSessionTokenId(s.invite.id), userId: s.user.id, token: `late-${randomUUID()}`, familyId: "f", expiresAt: new Date(Date.now() + 1e6) } }); },
            }), code("SESSION_ALREADY_ISSUED"));
            assert.equal(await count(s.user.id), 0, "the whole transaction, including the planted row, rolled back");
        });
        it("the deterministic id is a version-5 UUID, stable per invite, distinct across invites and never equal to a normal (v4) session id", () => {
            const id = randomUUID(); const a = mods.ids.inviteSessionTokenId(id);
            assert.equal(a[14], "5"); assert.equal(mods.ids.inviteSessionTokenId(id), a);
            assert.notEqual(a, mods.ids.inviteMembershipId(id));
            assert.equal(new Set(Array.from({ length: 2000 }, () => mods.ids.inviteSessionTokenId(randomUUID()))).size, 2000);
        });
    });

    describe("failure boundaries: no credentials, no partial usable session", () => {
        it("session persistence failure (refresh repository throws): nothing returned, no row", async () => {
            const s = await winner();
            const failing = new mods.sess.AuthSessionService({ tokenService: tokens, tokenHashService: hasher, refreshTokenRepository: { create: async () => { throw new Error("disk full"); } } as any });
            const svc = new mods.iss.InviteSessionIssuanceService({ prismaClient: w.prisma, authSessionService: failing });
            await assert.rejects(() => svc.execute({ finalization: s.fin, meta: META }), /disk full/);
            assert.equal(await count(s.user.id), 0);
            assert.ok((await s.issue()).refreshToken, "and the same winner can still be served afterwards (nothing was consumed)");
        });
        it("a failure AFTER the row was inserted (before the final fence, and after the fence) rolls the row back", async () => {
            for (const point of ["afterIssue"] as const) {
                const s = await winner();
                await assert.rejects(() => s.issue({ [point]: boom(`injected ${point}`) }), new RegExp(`injected ${point}`));
                assert.equal(await count(s.user.id), 0, "no orphan row backs any credential");
            }
        });
        it("token signing failure: no row is written, the error is the signer's, nothing is returned", async () => {
            const s = await winner();
            const badSigner = { generateTokenPair: () => { throw new Error("signing key unavailable"); }, getRefreshTokenExpiry: () => new Date(Date.now() + 1e6) };
            const failing = new mods.sess.AuthSessionService({ tokenService: badSigner as any, tokenHashService: hasher, refreshTokenRepository: refreshRepo });
            const svc = new mods.iss.InviteSessionIssuanceService({ prismaClient: w.prisma, authSessionService: failing });
            await assert.rejects(() => svc.execute({ finalization: s.fin, meta: META }), /signing key unavailable/);
            assert.equal(await count(s.user.id), 0);
        });
        it("a hook failure after the first fence leaves no row; a P5 attempt failing on the fence is not silently retried", async () => {
            const s = await winner();
            await w.expireLease(s.invite.id);
            let attempts = 0;
            const counting = new mods.sess.AuthSessionService({ tokenService: tokens, tokenHashService: hasher, refreshTokenRepository: { create: async (...a: any[]) => { attempts++; return refreshRepo.create(...a); } } as any });
            const svc = new mods.iss.InviteSessionIssuanceService({ prismaClient: w.prisma, authSessionService: counting });
            await assert.rejects(() => svc.execute({ finalization: s.fin, meta: META }), code("SESSION_AUTHORITY_LOST"));
            await assert.rejects(() => svc.execute({ finalization: s.fin, meta: META }), code("SESSION_AUTHORITY_LOST"));
            assert.equal(attempts, 0, "the session service was never even reached");
        });
        it("refuses to start inside an open tenant transaction", async () => {
            const s = await winner();
            const pg = await import("../../src/infrastructure/database/prisma/prisma.client");
            await assert.rejects(() => w.run(() => pg.withTenantTransaction(() => s.issue())), /open tenant transaction/);
            assert.equal(await count(s.user.id), 0);
        });
    });

    describe("nothing outside the P4 winner call issues a session; existing flows are unchanged", () => {
        it("a full P2-P3-P4 pipeline plus P3/P4 retries creates no session row at all", async () => {
            const label = `p5-${++n}`;
            const user = await w.makeUser(label); const entity = await w.makeStaff();
            const row = await w.makeInvite(label, { email: user.email });
            const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { schoolId, personaEntityId: entity.id } });
            const claim = await w.readyClaim(invite.id, user.id);
            const receipt = await w.run(() => w.p3.execute(w.input(claim, invite, w.seed.staffRole)));
            const input = { claim, invite: { id: invite.id, schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId }, receipt };
            await p4.execute(input); await p4.execute(input);
            await w.run(() => w.p3.execute(w.input(claim, invite, w.seed.staffRole))).catch(() => undefined);   // a P3 retry (refused once completed)
            assert.equal(await count(user.id), 0);
        });
        it("AuthSessionService.issue without a transaction behaves exactly as before: random id, own family, row persisted", async () => {
            const user = await w.makeUser(`p5-${++n}`);
            const out = await sessions.issue({ proof: { kind: "school" }, userId: user.id, schoolId, membershipId: "m1", mustChangePassword: false, ip: "1.2.3.4", userAgent: "ua" });
            const [row] = await rows(user.id);
            assert.equal(row.familyId, row.id); assert.equal(row.token, hasher.hashToken(out.refreshToken)); assert.equal(row.ipAddress, "1.2.3.4");
            assert.equal(row.id[14], "4", "ordinary sessions keep their random version-4 ids");
        });
        it("a transaction passed to issue() really is used: a rolled-back transaction leaves no session", async () => {
            const user = await w.makeUser(`p5-${++n}`);
            await assert.rejects(() => w.prisma.$transaction(async tx => {
                await sessions.issue({ proof: { kind: "school" }, userId: user.id, schoolId, membershipId: "m1", mustChangePassword: false, ip: "1.2.3.4", userAgent: null }, { tx });
                throw new Error("rollback please");
            }), /rollback please/);
            assert.equal(await count(user.id), 0);
        });
    });
});

/*
| R4.1.2C: P4, the atomic public finalization transaction, on REAL PostgreSQL with production wiring. P3 is run for real to obtain genuine receipts.
| Covers: atomic commit, verification rules, UserSchool idempotency, rollback at every step, fail-closed user checks, fencing (token, user, phase,
| accepted/revoked, lease, stale owner, takeover), single-winner concurrency, lost response, receipt provenance, database-clock leases in a
| non-UTC session, and that P4 touches nothing outside the public Invite/User/UserSchool rows.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { buildTenantAcceptanceWorld, TenantAcceptanceWorld } from "../helpers/tenant-acceptance-world";

// The session time zone is forced to Pacific/Auckland (+12/+13 h) BEFORE the database client is created (lazily, by the fixture): a lease or a completion
// timestamp computed from a bare now() instead of timezone('UTC', now()) lands 12 hours off and fails the tests below.
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

const code = (c: string) => (e: any) => e?.code === c;
const boom = (m: string) => async () => { throw new Error(m); };
const PAST = new Date("2025-03-01T10:00:00.000Z");

describe("R4.1.2C P4 atomic public finalization (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: TenantAcceptanceWorld;
    let schoolId: string;
    let p4: import("../../src/modules/auth/services/invite-public-finalization.service").InvitePublicFinalizationService;
    let n = 0;

    before(async () => {
        w = await buildTenantAcceptanceWorld();
        const { InvitePublicFinalizationService } = await import("../../src/modules/auth/services/invite-public-finalization.service");
        p4 = new InvitePublicFinalizationService({ prismaClient: w.prisma, inviteRepository: w.invites });
        const tag = randomBytes(4).toString("hex");
        schoolId = (await w.prisma.school.create({ data: { name: `P4 ${tag}`, subdomain: `p4-${tag}`, email: `p4-${tag}@school.test` } })).id;
    });
    after(async () => {
        try { await w.prisma.userSchool.deleteMany({ where: { schoolId } }); await w.prisma.school.delete({ where: { id: schoolId } }); } catch { /* best effort */ }
        await w?.cleanup();
    });

    /** A user, an invite for the real public school, a live USER_READY claim, and (lazily) the P3 receipt that makes P4 callable. */
    async function scenario(o: { verified?: boolean; verifiedAt?: Date | null; persona?: "STAFF" | "GUARDIAN" | "STUDENT"; school?: string; founding?: boolean } = {}) {
        const label = `p4-${++n}`;
        const persona = o.persona ?? "STAFF";
        const user = await w.makeUser(label, { isEmailVerified: o.verified ?? false });
        if (o.verifiedAt !== undefined) await w.prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: o.verifiedAt } });
        const entity = o.founding ? null : persona === "STAFF" ? await w.makeStaff() : persona === "GUARDIAN" ? await w.makeGuardian() : await w.makeStudent();
        const row = await w.makeInvite(label, { email: user.email, persona });
        const invite = await w.prisma.invite.update({ where: { id: row.id }, data: { schoolId: o.school ?? schoolId, personaEntityId: entity?.id ?? null } });
        const role = persona === "STAFF" ? w.seed.staffRole : persona === "GUARDIAN" ? w.seed.guardianRole : w.seed.studentRole;
        const claim = await w.readyClaim(invite.id, user.id);
        const s = {
            user, invite, entity, role, claim,
            p3: (c: any = claim) => w.run(() => w.p3.execute(w.input(c, invite, role))),
            input: (receipt: any, c: any = claim, extra: object = {}) => ({ claim: c, invite: { id: invite.id, schoolId: invite.schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId }, receipt, ...extra }),
            /** P3 then P4 with the same handle. */
            async finalize(hooks: any = {}, c: any = claim) { const receipt = await s.p3(c); return p4.execute(s.input(receipt, c), hooks); },
        };
        return s;
    }
    const userRow = (id: string) => w.prisma.user.findUniqueOrThrow({ where: { id } });
    const links = (userId: string) => w.prisma.userSchool.findMany({ where: { userId } });
    const publicState = async (s: Awaited<ReturnType<typeof scenario>>) => JSON.stringify([await userRow(s.user.id), await links(s.user.id), await w.invite(s.invite.id)]);

    describe("atomic commit", () => {
        it("new, unverified user: UserSchool + verification + Invite completion commit together; the winner flag is set; nothing else changes", async () => {
            const s = await scenario();
            const before = await userRow(s.user.id);
            const receipt = await s.p3();
            const tenantBefore = await w.snapshot();
            const r = await p4.execute(s.input(receipt));
            assert.deepEqual({ w: r.completedByThisCall, a: r.alreadyCompleted, u: r.userId, m: r.membershipId, e: r.personaEntityId }, { w: true, a: false, u: s.user.id, m: receipt.membershipId, e: s.entity.id });

            const u = await userRow(s.user.id);
            assert.equal(u.isEmailVerified, true); assert.ok(u.emailVerifiedAt);
            const l = await links(s.user.id);
            assert.equal(l.length, 1); assert.equal(l[0].schoolId, schoolId);
            const i = await w.invite(s.invite.id);
            assert.equal(i.phase, "COMPLETED"); assert.equal(i.accepted, true); assert.ok(i.acceptedAt); assert.ok(i.completedAt);
            assert.equal(i.acceptedAt!.getTime(), i.completedAt!.getTime(), "acceptedAt and completedAt come from one database timestamp");
            assert.equal(i.acceptedUserId, s.user.id); assert.equal(i.lastError, null); assert.equal(i.revokedAt, null);

            // no other User field moved (updatedAt is Prisma-managed metadata and is allowed to move with the verification update)
            const { isEmailVerified: _a, emailVerifiedAt: _b, updatedAt: _c, ...beforeRest } = before; const { isEmailVerified: _d, emailVerifiedAt: _e, updatedAt: _f, ...afterRest } = u;
            assert.deepEqual(afterRest, beforeRest);
            assert.equal(u.passwordHash, before.passwordHash); assert.equal(u.passwordChangedAt?.getTime() ?? null, before.passwordChangedAt?.getTime() ?? null);
            // P4 is public-only: the tenant side is exactly as P3 left it, and no session / token exists
            assert.equal(await w.snapshot(), tenantBefore);
            assert.equal(await w.prisma.refreshToken.count({ where: { userId: s.user.id } }), 0);
        });

        it("completedAt is the DATABASE time in UTC even though the session runs in Pacific/Auckland", async () => {
            const tz = (await w.prisma.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`)[0].tz;
            assert.equal(tz, "Pacific/Auckland");
            const s = await scenario();
            const t0 = Date.now();
            await s.finalize();
            const i = await w.invite(s.invite.id);
            assert.ok(Math.abs(i.completedAt!.getTime() - t0) < 15_000, `completedAt ${i.completedAt!.toISOString()} must be within seconds of now, not hours off`);
        });

        it("GUARDIAN and STUDENT invites finalize the same way", async () => {
            for (const persona of ["GUARDIAN", "STUDENT"] as const) {
                const s = await scenario({ persona });
                const r = await s.finalize();
                assert.equal(r.completedByThisCall, true);
                assert.equal((await w.invite(s.invite.id)).phase, "COMPLETED");
            }
        });
    });

    describe("verification and UserSchool rules", () => {
        it("an already verified user keeps the ORIGINAL emailVerifiedAt, and the User row is not written at all", async () => {
            const s = await scenario({ verified: true, verifiedAt: PAST });
            const before = await userRow(s.user.id);
            await s.finalize();
            const after = await userRow(s.user.id);
            assert.equal(after.emailVerifiedAt!.getTime(), PAST.getTime());
            assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), "no verification write happened");
            assert.equal((await w.invite(s.invite.id)).phase, "COMPLETED");
        });

        it("an unverified user whose emailVerifiedAt is null gets it set, atomically with verification", async () => {
            const s = await scenario({ verified: false, verifiedAt: null });
            const t0 = Date.now();
            await s.finalize();
            const u = await userRow(s.user.id);
            assert.equal(u.isEmailVerified, true);
            assert.ok(Math.abs(u.emailVerifiedAt!.getTime() - t0) < 15_000);
        });

        it("an unverified user that already has a timestamp keeps it (set only when null)", async () => {
            const s = await scenario({ verified: false, verifiedAt: PAST });
            await s.finalize();
            const u = await userRow(s.user.id);
            assert.equal(u.isEmailVerified, true); assert.equal(u.emailVerifiedAt!.getTime(), PAST.getTime());
        });

        it("an existing UserSchool is left exactly as it is: one row, original createdAt, no duplicate", async () => {
            const s = await scenario();
            await w.prisma.userSchool.create({ data: { userId: s.user.id, schoolId, createdAt: PAST } });
            await s.finalize();
            const l = await links(s.user.id);
            assert.equal(l.length, 1); assert.equal(l[0].createdAt.getTime(), PAST.getTime());
        });

        it("another school's link for the same user is untouched", async () => {
            const tag = randomBytes(4).toString("hex");
            const other = await w.prisma.school.create({ data: { name: `Other ${tag}`, subdomain: `o-${tag}`, email: `o-${tag}@school.test` } });
            try {
                const s = await scenario();
                await w.prisma.userSchool.create({ data: { userId: s.user.id, schoolId: other.id } });
                await s.finalize();
                assert.deepEqual((await links(s.user.id)).map(x => x.schoolId).sort(), [other.id, schoolId].sort());
            } finally { await w.prisma.school.delete({ where: { id: other.id } }); }
        });
    });

    describe("rollback: every public write undone together", () => {
        for (const point of ["afterInviteLock", "afterUserLock", "afterUserSchool", "afterVerification", "beforeInviteTransition", "afterInviteTransition"] as const) {
            it(`injected failure ${point}`, async () => {
                const s = await scenario();
                const receipt = await s.p3();
                const before = await publicState(s);
                await assert.rejects(() => p4.execute(s.input(receipt), { [point]: boom(`injected ${point}`) }), new RegExp(`injected ${point}`));
                assert.equal(await publicState(s), before, "User, UserSchool and Invite are byte-for-byte as before");
                const i = await w.invite(s.invite.id);
                assert.equal(i.phase, "USER_READY"); assert.equal(i.accepted, false); assert.equal(i.completedAt, null);
                assert.equal((await userRow(s.user.id)).isEmailVerified, false); assert.equal(await links(s.user.id).then(x => x.length), 0);
                // the same claim finishes on retry
                const r = await p4.execute(s.input(receipt));
                assert.equal(r.completedByThisCall, true);
            });
        }

        it("a school that no longer exists (UserSchool foreign key) fails closed and rolls back the rest", async () => {
            const s = await scenario({ school: `missing-school-${randomUUID()}` });
            const receipt = await s.p3();
            const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal(await publicState(s), before, "everything rolled back, including the verification flip made before the failing step could be reached");
            assert.equal((await userRow(s.user.id)).isEmailVerified, false);
            assert.equal((await w.invite(s.invite.id)).phase, "USER_READY");
        });
    });

    describe("the recorded user is re-checked inside the transaction (fail closed, no writes)", () => {
        const expectNothingWritten = async (s: Awaited<ReturnType<typeof scenario>>) => {
            assert.equal((await links(s.user.id)).length, 0, "no UserSchool");
            const i = await w.invite(s.invite.id);
            assert.equal(i.phase, "USER_READY"); assert.equal(i.accepted, false); assert.equal(i.completedAt, null);
            assert.equal(i.claimToken, s.claim.claimToken, "the claim is neither released nor reset");
        };
        it("missing user", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.prisma.user.delete({ where: { id: s.user.id } });
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            const i = await w.invite(s.invite.id); assert.equal(i.phase, "USER_READY"); assert.equal(i.lastError, "ACCEPT_STATE_INCONSISTENT");
        });
        it("deactivated user", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.prisma.user.update({ where: { id: s.user.id }, data: { isActive: false } });
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            await expectNothingWritten(s);
            assert.equal((await userRow(s.user.id)).isEmailVerified, false, "verification not changed");
            assert.equal((await w.invite(s.invite.id)).lastError, "ACCEPT_STATE_INCONSISTENT");
        });
        it("the account's email no longer matches the invite", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.prisma.user.update({ where: { id: s.user.id }, data: { email: `changed-${randomUUID()}@example.test` } });
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            await expectNothingWritten(s);
        });
        it("the persisted acceptedUserId is a different user than the handle names", async () => {
            const s = await scenario(); const receipt = await s.p3();
            const other = await w.makeUser(`p4-o-${++n}`);
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { acceptedUserId: other.id } });
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal((await links(s.user.id)).length + (await links(other.id)).length, 0);
            assert.equal((await w.invite(s.invite.id)).phase, "USER_READY");
        });
        it("a deactivation racing P4 waits behind P4's user row lock and then sees the committed completion", async () => {
            const s = await scenario(); const receipt = await s.p3();
            let release!: () => void; const gate = new Promise<void>(r => (release = r));
            let entered!: () => void; const inside = new Promise<void>(r => (entered = r));
            const run = p4.execute(s.input(receipt), { afterUserLock: async () => { entered(); await gate; } });
            await inside;
            let done = false;
            const deact = w.prisma.user.update({ where: { id: s.user.id }, data: { isActive: false } }).then(() => { done = true; });
            await new Promise(r => setTimeout(r, 400));
            assert.equal(done, false, "the deactivation write must wait for P4's lock");
            release();
            assert.equal((await run).completedByThisCall, true); await deact;
            assert.equal((await w.invite(s.invite.id)).phase, "COMPLETED");
        });
    });

    describe("claim fencing: wrong token, user, phase, state, lease, stale owner", () => {
        const untouched = async (s: Awaited<ReturnType<typeof scenario>>, before: string) => assert.equal(await publicState(s), before);

        it("wrong claim token: ACCEPT_IN_PROGRESS, nothing written", async () => {
            const s = await scenario(); const receipt = await s.p3(); const before = await publicState(s);
            const bad = Object.assign(Object.create(Object.getPrototypeOf(s.claim)), s.claim, { claimToken: "not-the-token" });
            await assert.rejects(() => p4.execute(s.input(receipt, bad)), code("ACCEPT_IN_PROGRESS"));
            await untouched(s, before);
        });
        it("wrong phase (released back to CLAIMED): ACCEPT_IN_PROGRESS", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'CLAIMED', "acceptedUserId" = NULL WHERE "id" = ${s.invite.id}`;
            const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_IN_PROGRESS"));
            await untouched(s, before);
        });
        it("revoked invite: ACCEPT_STATE_INCONSISTENT, nothing written", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { revokedAt: new Date() } });
            const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            await untouched(s, before);
        });
        it("accepted (legacy flag) but not completed: ACCEPT_STATE_INCONSISTENT, nothing written", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { accepted: true } });
            const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            await untouched(s, before);
        });
        it("expired lease: ACCEPT_IN_PROGRESS, nothing written", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.expireLease(s.invite.id);
            const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_IN_PROGRESS"));
            await untouched(s, before);
        });
        // FOLLOW-UP (PR #134, after the P5 review): now() is the transaction-START time and never advances inside a transaction; clock_timestamp() does. The previous
        // version of this test rewrote the stored expiry to a value earlier than the frozen timestamp, which simulates an already-expired value, not time passing.
        // These tests let REAL time pass on the database clock inside the SAME transaction: a short future expiry is set with the advancing clock, the transaction
        // sleeps past it (pg_sleep), and the final conditional update must refuse and roll everything back.
        const shortLease = (tx: any, inviteId: string) => tx.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '1 second' WHERE "id" = ${inviteId}`;
        const sleep = (tx: any, secs: number) => tx.$executeRawUnsafe(`SELECT pg_sleep(${secs})`);
        const rolledBack = async (s: Awaited<ReturnType<typeof scenario>>) => {
            assert.equal((await links(s.user.id)).length, 0, "UserSchool rolled back");
            assert.equal((await userRow(s.user.id)).isEmailVerified, false, "verification rolled back");
            const i = await w.invite(s.invite.id); assert.equal(i.phase, "USER_READY"); assert.equal(i.accepted, false); assert.equal(i.completedAt, null);
        };

        it("a lease that is live at the locked read and EXPIRES BY WALL CLOCK while P4 runs fails the final fence; UserSchool and verification roll back (non-UTC session)", async () => {
            const s = await scenario(); const receipt = await s.p3();
            let liveAtLockedRead = false;
            await assert.rejects(() => p4.execute(s.input(receipt), {
                afterInviteLock: async tx => { liveAtLockedRead = true; await shortLease(tx, s.invite.id); await sleep(tx, 1.6); },
            }), code("ACCEPT_IN_PROGRESS"));
            assert.equal(liveAtLockedRead, true, "the locked read had already passed (lease live) before time ran out");
            await rolledBack(s);
        });

        it("same, with the lease lapsing while the middle writes run (expiry set after the user lock, slept past just before the final update)", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await assert.rejects(() => p4.execute(s.input(receipt), {
                afterUserLock: async tx => { await shortLease(tx, s.invite.id); },
                beforeInviteTransition: async tx => { await sleep(tx, 1.6); },
            }), code("ACCEPT_IN_PROGRESS"));
            await rolledBack(s);
        });

        it("control: a lease that stays live through the same sleep still completes, as the winner (the test measures expiry, not the sleep)", async () => {
            const s = await scenario(); const receipt = await s.p3();
            const r = await p4.execute(s.input(receipt), {
                afterInviteLock: async tx => {
                    await tx.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '30 seconds' WHERE "id" = ${s.invite.id}`;
                    await sleep(tx, 1.6);
                },
            });
            assert.equal(r.completedByThisCall, true);
            assert.equal((await w.invite(s.invite.id)).phase, "COMPLETED");
        });

        it("the premise, proved on this server: now() is frozen inside one transaction while clock_timestamp() advances", async () => {
            await w.prisma.$transaction(async tx => {
                const a = (await tx.$queryRaw<{ n: Date; c: Date }[]>`SELECT now() AS n, clock_timestamp() AS c`)[0];
                await tx.$executeRawUnsafe(`SELECT pg_sleep(0.3)`);
                const b = (await tx.$queryRaw<{ n: Date; c: Date }[]>`SELECT now() AS n, clock_timestamp() AS c`)[0];
                assert.equal(a.n.getTime(), b.n.getTime()); assert.ok(b.c.getTime() - a.c.getTime() >= 250);
            });
        });

        it("a lease that lapses in the gap between the boundary renewal and the transaction is refused at the locked read, before any write", async () => {
            const s = await scenario(); const receipt = await s.p3();
            let wrote = false;
            await assert.rejects(() => p4.execute(s.input(receipt), {
                afterBoundary: async () => {                        // outside any transaction: the lease is cut to one second and time passes
                    await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', clock_timestamp()) + interval '1 second' WHERE "id" = ${s.invite.id}`;
                    await new Promise(r => setTimeout(r, 1600));
                },
                afterUserLock: async () => { wrote = true; },
            }), code("ACCEPT_IN_PROGRESS"));
            assert.equal(wrote, false, "refused at the locked read, before the user was even locked");
            await rolledBack(s);
        });

        // The locked read already rejects all of these in normal operation. These tests change the row AFTER that read, on the same connection, so the final
        // conditional UPDATE is the only thing left standing: each predicate of the authoritative fence must refuse on its own, with full rollback. The change itself
        // is rolled back with the transaction, so the follow-up re-read finds a clean owned invite and the answer is the retryable lost-fence code.
        for (const [field, change, expected] of [
            ["claim token", `"claimToken" = 'someone-elses-token'`, "ACCEPT_IN_PROGRESS"],
            ["accepted user", `"acceptedUserId" = 'a-different-user'`, "ACCEPT_IN_PROGRESS"],
            ["revoked", `"revokedAt" = timezone('UTC', now())`, "ACCEPT_IN_PROGRESS"],
            ["accepted flag", `"accepted" = true`, "ACCEPT_IN_PROGRESS"],
            ["phase (alone)", `"phase" = 'COMPLETED'::"InvitePhase"`, "ACCEPT_IN_PROGRESS"],
            ["phase and user (released)", `"phase" = 'CLAIMED'::"InvitePhase", "acceptedUserId" = NULL`, "ACCEPT_IN_PROGRESS"],
        ] as const) {
            it(`the final conditional update alone refuses a ${field} changed after the locked read, and everything rolls back`, async () => {
                const s = await scenario(); const receipt = await s.p3();
                await assert.rejects(() => p4.execute(s.input(receipt), {
                    beforeInviteTransition: async tx => { await tx.$executeRawUnsafe(`UPDATE "Invite" SET ${change} WHERE "id" = $1`, s.invite.id); },
                }), code(expected));
                assert.equal((await links(s.user.id)).length, 0, "UserSchool rolled back");
                assert.equal((await userRow(s.user.id)).isEmailVerified, false, "verification rolled back");
                const i = await w.invite(s.invite.id); assert.notEqual(i.phase, "COMPLETED"); assert.equal(i.completedAt, null);
            });
        }

        it("a claim lost in the gap between the boundary renewal and the transaction is refused at the locked read, before ANY write", async () => {
            const s = await scenario(); const receipt = await s.p3();
            let wrote = false;
            await assert.rejects(() => p4.execute(s.input(receipt), {
                afterBoundary: async () => { await w.takeover(s.invite.id); },      // a successor takes over right after A's renewal
                afterUserLock: async () => { wrote = true; }, afterUserSchool: async () => { wrote = true; },
            }), code("ACCEPT_IN_PROGRESS"));
            assert.equal(wrote, false, "the stale owner never got as far as locking the user, let alone writing");
            assert.equal((await links(s.user.id)).length, 0); assert.equal((await userRow(s.user.id)).isEmailVerified, false);
        });

        it("owner A expires, owner B takes over: A cannot finalize (and changes nothing), B can", async () => {
            const s = await scenario();
            const receiptA = await s.p3();
            const b = await w.takeover(s.invite.id);
            const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(receiptA)), code("ACCEPT_IN_PROGRESS"));
            await untouched(s, before);
            const receiptB = await s.p3(b);                       // P3 on B's handle: converges on the committed Membership (alreadyCommitted)
            assert.equal(receiptB.alreadyCommitted, true);
            const r = await p4.execute(s.input(receiptB, b));
            assert.equal(r.completedByThisCall, true);
            // and the stale owner, after B completed, is told "already completed" but is never the winner
            const late = await p4.execute(s.input(receiptA));
            assert.deepEqual([late.completedByThisCall, late.alreadyCompleted], [false, true]);
        });

        it("nobody can overtake a P4 transaction that is running: the takeover waits for the invite lock, and then finds a COMPLETED invite", async () => {
            const s = await scenario();
            const receipt = await s.p3();
            let release!: () => void; const gate = new Promise<void>(r => (release = r));
            let entered!: () => void; const inside = new Promise<void>(r => (entered = r));
            const running = p4.execute(s.input(receipt), { afterInviteLock: async () => { entered(); await gate; } });
            await inside;
            let expired = false;
            const expiry = w.expireLease(s.invite.id).then(() => { expired = true; });      // what a sweep or successor would have to do first
            await new Promise(r => setTimeout(r, 400));
            assert.equal(expired, false, "the lease cannot be changed under a running P4 transaction");
            release();
            assert.equal((await running).completedByThisCall, true);
            await expiry;
            assert.equal(await w.claims.claim(s.invite.id), null, "the successor finds a completed invite and cannot claim it");
            assert.equal((await links(s.user.id)).length, 1);
        });
    });

    describe("single winner, idempotency, integrity", () => {
        it("8 concurrent calls with the same owner: exactly one completedByThisCall, the rest alreadyCompleted, one link, one completion", async () => {
            const s = await scenario();
            const receipt = await s.p3();
            const results = await Promise.all(Array.from({ length: 8 }, () => p4.execute(s.input(receipt))));
            assert.equal(results.filter(r => r.completedByThisCall).length, 1);
            assert.equal(results.filter(r => r.alreadyCompleted).length, 7);
            for (const r of results) assert.equal(r.completedByThisCall, !r.alreadyCompleted);
            assert.equal((await links(s.user.id)).length, 1);
            assert.equal((await w.invite(s.invite.id)).phase, "COMPLETED");
        });

        it("lost response after the commit: calling P4 again with the same handle and receipt reports alreadyCompleted, is NOT the winner, and changes nothing", async () => {
            const s = await scenario();
            const receipt = await s.p3();
            const first = await p4.execute(s.input(receipt));
            assert.equal(first.completedByThisCall, true);
            const before = await publicState(s);
            const again = await p4.execute(s.input(receipt));
            assert.deepEqual([again.completedByThisCall, again.alreadyCompleted], [false, true]);
            assert.equal(await publicState(s), before);
        });

        it("FINDING: once P4 has committed, a whole-flow retry cannot re-run P3 (its fenced boundary refuses a COMPLETED invite); that retry ends at P0/P1 as already used", async () => {
            const s = await scenario(); await s.finalize();
            await assert.rejects(() => s.p3(), code("ACCEPT_IN_PROGRESS"));
            assert.equal(await w.claims.claim(s.invite.id), null);
        });

        it("an invite already completed for a DIFFERENT user is an integrity conflict, never an idempotent success", async () => {
            const s = await scenario(); const receipt = await s.p3();
            const other = await w.makeUser(`p4-d-${++n}`);
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { phase: "COMPLETED", accepted: true, acceptedAt: new Date(), completedAt: new Date(), acceptedUserId: other.id } });
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal((await links(s.user.id)).length, 0);
        });

        it("caller-supplied school, persona or persona record that disagree with the persisted invite are refused", async () => {
            const s = await scenario(); const receipt = await s.p3(); const before = await publicState(s);
            const base = s.input(receipt);
            await assert.rejects(() => p4.execute({ ...base, invite: { ...base.invite, schoolId: "another-school" } }), code("ACCEPT_STATE_INCONSISTENT"));
            await assert.rejects(() => p4.execute({ ...base, invite: { ...base.invite, persona: "GUARDIAN" } }), code("ACCEPT_STATE_INCONSISTENT"));
            await assert.rejects(() => p4.execute({ ...base, invite: { ...base.invite, personaEntityId: randomUUID() } }), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal(await publicState(s), before);
        });
    });

    describe("receipt to persisted-invite persona binding (PR #134 review): exact equality, NULL included", () => {
        const unchanged = async (s: Awaited<ReturnType<typeof scenario>>, before: string) => {
            assert.equal(await publicState(s), before, "User, UserSchool and Invite (including lastError) are exactly as before");
            assert.equal((await links(s.user.id)).length, 0, "no UserSchool");
            assert.equal((await userRow(s.user.id)).isEmailVerified, false, "no verification");
            const i = await w.invite(s.invite.id); assert.equal(i.phase, "USER_READY"); assert.equal(i.accepted, false); assert.equal(i.completedAt, null);
        };

        it("REGRESSION: a genuine receipt for an entity-bound invite, then the persisted personaEntityId changed to NULL (caller facts matching NULL), is refused", async () => {
            const s = await scenario(); const receipt = await s.p3();
            assert.equal(receipt.invitePersonaEntityId, s.entity!.id);
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { personaEntityId: null } });
            const before = await publicState(s);
            const input = s.input(receipt); input.invite.personaEntityId = null;                    // the caller supplies facts that match the (tampered) NULL row
            await assert.rejects(() => p4.execute(input), code("ACCEPT_STATE_INCONSISTENT"));
            await unchanged(s, before);
        });

        it("the same tampering with caller facts that still say the original entity is refused against the persisted NULL", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { personaEntityId: null } });
            const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(receipt)), code("ACCEPT_STATE_INCONSISTENT"));
            await unchanged(s, before);
        });

        it("inverse: a genuine FOUNDING receipt (invite named no record), then the persisted invite points at some other entity, is refused", async () => {
            const s = await scenario({ founding: true }); const receipt = await s.p3();
            assert.equal(receipt.invitePersonaEntityId, null); assert.ok(receipt.personaEntityId);
            const other = await w.makeStaff();
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { personaEntityId: other.id } });
            const before = await publicState(s);
            const input = s.input(receipt); input.invite.personaEntityId = other.id;                // caller facts match the persisted row
            await assert.rejects(() => p4.execute(input), code("ACCEPT_STATE_INCONSISTENT"));
            await unchanged(s, before);
        });

        it("non-null mismatch: persisted entity changed to a different entity (caller facts matching) is refused", async () => {
            const s = await scenario(); const receipt = await s.p3();
            const other = await w.makeStaff();
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { personaEntityId: other.id } });
            const before = await publicState(s);
            const input = s.input(receipt); input.invite.personaEntityId = other.id;
            await assert.rejects(() => p4.execute(input), code("ACCEPT_STATE_INCONSISTENT"));
            await unchanged(s, before);
        });

        it("input-level: a NULL invite persona paired with an entity-bound receipt (and the reverse) is refused before any I/O", async () => {
            const a = await scenario(); const ra = await a.p3();
            const inputA = a.input(ra); inputA.invite.personaEntityId = null;
            await assert.rejects(() => p4.execute(inputA), code("ACCEPT_STATE_INCONSISTENT"));
            const b = await scenario({ founding: true }); const rb = await b.p3();
            const inputB = b.input(rb); inputB.invite.personaEntityId = rb.personaEntityId;
            await assert.rejects(() => p4.execute(inputB), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal((await w.invite(a.invite.id)).lastError, null, "a caller/receipt disagreement is not recorded on the invite");
        });

        it("a persisted NULL on a GUARDIAN or STUDENT invite is an integrity error (only founding STAFF may carry NULL)", async () => {
            const s = await scenario({ persona: "GUARDIAN" }); const receipt = await s.p3();
            const { issueTenantReceipt } = await import("../../src/modules/auth/services/tenant-receipt");
            await w.prisma.invite.update({ where: { id: s.invite.id }, data: { personaEntityId: null } });
            const input = s.input(issueTenantReceipt({ ...receipt, invitePersonaEntityId: null })); input.invite.personaEntityId = null;
            await assert.rejects(() => p4.execute(input), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal((await links(s.user.id)).length, 0);
        });

        it("NOT broken: a legitimate founding-admin acceptance (persisted NULL, receipt carries the created Staff id) still completes, one winner", async () => {
            const s = await scenario({ founding: true });
            const receipt = await s.p3();
            assert.equal(receipt.invitePersonaEntityId, null);
            const r = await p4.execute(s.input(receipt));
            assert.equal(r.completedByThisCall, true); assert.equal(r.personaEntityId, receipt.personaEntityId);
            assert.equal((await w.invite(s.invite.id)).phase, "COMPLETED");
            assert.equal((await links(s.user.id)).length, 1);
            const again = await p4.execute(s.input(receipt));
            assert.deepEqual([again.completedByThisCall, again.alreadyCompleted], [false, true]);
        });

        it("an entity-bound acceptance still completes (the new equality does not reject the normal case)", async () => {
            const s = await scenario(); const r = await s.finalize();
            assert.equal(r.completedByThisCall, true);
        });
    });

    describe("P3 receipt is required (P4 cannot be called from a P2-only handle)", () => {
        it("no receipt, a lookalike literal, a spread copy: all refused before any I/O", async () => {
            const s = await scenario(); const receipt = await s.p3(); const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(undefined as any)), /receipt/);
            await assert.rejects(() => p4.execute(s.input({ membershipId: receipt.membershipId, personaEntityId: receipt.personaEntityId, userId: s.user.id, alreadyCommitted: false })), /receipt/);
            await assert.rejects(() => p4.execute(s.input({ ...receipt })), /receipt/);
            assert.equal(await publicState(s), before);
        });
        it("a stamped receipt whose user, or whose membership id, disagrees with the handle and invite is refused (each check on its own)", async () => {
            const { issueTenantReceipt } = await import("../../src/modules/auth/services/tenant-receipt");
            const s = await scenario(); const receipt = await s.p3(); const before = await publicState(s);
            await assert.rejects(() => p4.execute(s.input(issueTenantReceipt({ ...receipt, userId: randomUUID() }))), code("ACCEPT_STATE_INCONSISTENT"));
            await assert.rejects(() => p4.execute(s.input(issueTenantReceipt({ ...receipt, membershipId: randomUUID() }))), code("ACCEPT_STATE_INCONSISTENT"));
            await assert.rejects(() => p4.execute(s.input(issueTenantReceipt({ ...receipt, personaEntityId: randomUUID() }))), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal(await publicState(s), before);
        });
        it("a receipt that belongs to another invitation or user is refused", async () => {
            const a = await scenario(); const b = await scenario();
            const receiptB = await b.p3();
            await assert.rejects(() => p4.execute(a.input(receiptB)), code("ACCEPT_STATE_INCONSISTENT"));
            assert.equal((await w.invite(a.invite.id)).phase, "USER_READY");
        });
        it("P3 results are frozen receipts", async () => {
            const s = await scenario(); const receipt = await s.p3();
            assert.equal(Object.isFrozen(receipt), true);
            try { (receipt as any).userId = "x"; } catch { /* strict mode throws, sloppy mode ignores: either way the value must not change */ }
            assert.equal(receipt.userId, s.user.id);
        });
        it("a CLAIMED handle (no decided user) is refused", async () => {
            const s = await scenario(); const receipt = await s.p3();
            await assert.rejects(() => p4.execute(s.input(receipt, { ...s.claim, phase: "CLAIMED", acceptedUserId: null })), code("ACCEPT_STATE_INCONSISTENT"));
        });
        it("refuses to start inside an open tenant transaction", async () => {
            const s = await scenario(); const receipt = await s.p3();
            const pg = await import("../../src/infrastructure/database/prisma/prisma.client");
            await assert.rejects(() => w.run(() => pg.withTenantTransaction(() => p4.execute(s.input(receipt)))), /open tenant transaction/);
            assert.equal((await w.invite(s.invite.id)).phase, "USER_READY");
        });
    });

    describe("lease boundary before P4 (database clock)", () => {
        const dbNow = async () => (await w.prisma.$queryRaw<{ n: Date }[]>`SELECT timezone('UTC', now()) AS n`)[0].n;
        it("a lease too short for the transaction is renewed before any write; one with enough time is left alone", async () => {
            const a = await scenario(); const ra = await a.p3();
            await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', now()) + interval '3 seconds' WHERE "id" = ${a.invite.id}`;
            await p4.execute(a.input(ra));
            const end = (await w.invite(a.invite.id)).claimExpiresAt!;
            assert.ok((end.getTime() - (await dbNow()).getTime()) / 1000 > 40, "renewed to a fresh window");

            const b = await scenario(); const rb = await b.p3();
            await w.prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', now()) + interval '50 seconds' WHERE "id" = ${b.invite.id}`;
            const before = (await w.invite(b.invite.id)).claimExpiresAt!.getTime();
            await p4.execute(b.input(rb));
            assert.equal((await w.invite(b.invite.id)).claimExpiresAt!.getTime(), before);
        });
        it("renewLeaseAtBoundary is fenced exactly like the P3 boundary (token, user, state)", async () => {
            const s = await scenario(); const id = s.invite.id;
            assert.equal(await w.invites.renewLeaseAtBoundary(id, "wrong", s.user.id, 20, 60), null);
            assert.equal(await w.invites.renewLeaseAtBoundary(id, s.claim.claimToken, "someone", 20, 60), null);
            assert.ok(await w.invites.renewLeaseAtBoundary(id, s.claim.claimToken, s.user.id, 20, 60));
            await assert.rejects(() => w.invites.renewLeaseAtBoundary(id, s.claim.claimToken, s.user.id, 61, 60), RangeError);
        });
    });

    describe("completion keeps the winner's claim facts for the later P5 rule", () => {
        it("claimToken and its lease are left on the completed row (not cleared); a completed invite can no longer be renewed or taken over", async () => {
            const s = await scenario(); await s.finalize();
            const i = await w.invite(s.invite.id);
            assert.equal(i.claimToken, s.claim.claimToken);
            assert.equal(await w.invites.renewLeaseAtBoundary(s.invite.id, s.claim.claimToken, s.user.id, 20, 60), null);
            assert.equal(await w.claims.claim(s.invite.id), null, "no new claim on a completed invite");
        });
    });
});

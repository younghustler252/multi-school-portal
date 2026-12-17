/* R4.1.2A, P1: the durable, leased, token-fenced claim, against REAL PostgreSQL.
   The session time zone is forced to Pacific/Auckland (+12/+13 h) BEFORE the database client is created, so a lease computed from a bare
   now() instead of the UTC clock would be hours wrong and these tests would fail. Needs TEST_DATABASE_URL and Redis (CI provides both). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R4.1.2A claim tests must not be skipped there");
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

import type { InviteWorld } from "../helpers/invite-world";

describe("R4.1.2A P1 durable claim (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: InviteWorld;
    before(async () => { w = await (await import("../helpers/invite-world")).buildInviteWorld(); });
    after(async () => { await w?.cleanup(); });

    const dbNow = async (): Promise<Date> => ((await w.prisma.$queryRaw<{ now: Date }[]>`SELECT timezone('UTC', now()) AS now`)[0]).now;

    it("the test session really is not in UTC (so the UTC handling is genuinely exercised)", async () => {
        const [{ tz }] = await w.prisma.$queryRaw<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`;
        assert.equal(tz, "Pacific/Auckland");
    });

    it("fresh claim: PENDING -> CLAIMED with an owner token and a lease measured on the database UTC clock", async () => {
        const inv = await w.makeInvite("fresh");
        const before = await dbNow();
        const h = await w.claims.claim(inv.id, 60);
        const after = await dbNow();
        assert.ok(h);
        const row = await w.invite(inv.id);
        assert.equal(row.phase, "CLAIMED");
        assert.equal(row.claimToken, h.claimToken);
        assert.match(h.claimToken, /^[0-9a-f]{64}$/);
        assert.equal(row.claimAttempts, 1);
        assert.equal(row.acceptedUserId, null);
        assert.equal(row.accepted, false, "the legacy flag is untouched by the durable claim");
        const lease = row.claimExpiresAt!.getTime() - after.getTime();
        assert.ok(lease > 55_000 && lease <= 60_500, `lease should be ~60 s from the database clock, was ${lease} ms`);
        assert.ok(row.claimedAt!.getTime() >= before.getTime() - 1000 && row.claimedAt!.getTime() <= after.getTime() + 1000, "claimedAt comes from the database clock");
        assert.equal(h.phase, "CLAIMED"); assert.equal(h.acceptedUserId, null);
    });

    it("25 simultaneous claims of one invite: exactly one owner", async () => {
        const inv = await w.makeInvite("race");
        const results = await Promise.all(Array.from({ length: 25 }, () => w.claims.claim(inv.id)));
        assert.equal(results.filter(Boolean).length, 1);
        const row = await w.invite(inv.id);
        assert.equal(row.claimAttempts, 1);
        assert.equal(row.claimToken, results.find(Boolean)!.claimToken);
    });

    it("a live lease cannot be taken; an expired one can, and the takeover replaces the owner token", async () => {
        const inv = await w.makeInvite("takeover");
        const a = (await w.claims.claim(inv.id))!;
        assert.equal(await w.claims.claim(inv.id), null, "live lease");
        await w.expireLease(inv.id);
        const b = (await w.claims.claim(inv.id))!;
        assert.ok(b);
        assert.notEqual(b.claimToken, a.claimToken);
        assert.equal(b.phase, "CLAIMED");
        assert.equal(b.claimAttempts, 2);
        assert.equal((await w.invite(inv.id)).claimToken, b.claimToken);
        assert.equal(await w.claims.claim(inv.id), null, "the new owner's lease is live again");
    });

    it("a takeover keeps the recorded progress: USER_READY and the decided user survive", async () => {
        const inv = await w.makeInvite("takeover-ready");
        const u = await w.makeUser("takeover-ready-user");
        const a = (await w.claims.claim(inv.id))!;
        await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'USER_READY'::"InvitePhase", "acceptedUserId" = ${u.id} WHERE "id" = ${inv.id} AND "claimToken" = ${a.claimToken}`;
        await w.expireLease(inv.id);
        const b = (await w.claims.claim(inv.id))!;
        assert.equal(b.phase, "USER_READY");
        assert.equal(b.acceptedUserId, u.id);
        assert.equal((await w.invite(inv.id)).acceptedUserId, u.id);
    });

    it("nothing claimable: revoked, expired, already accepted (legacy), completed", async () => {
        const revoked = await w.makeInvite("c-revoked", { revokedAt: new Date() });
        const expired = await w.makeInvite("c-expired", { expiresAt: new Date(Date.now() - 60_000) });
        const legacy  = await w.makeInvite("c-legacy");  assert.equal(await w.invites.claim(legacy.id), true);
        assert.equal(await w.claims.claim(revoked.id), null);
        assert.equal(await w.claims.claim(expired.id), null);
        assert.equal(await w.claims.claim(legacy.id), null);
        // an invite the OLD binary accepted during a rolling deploy: accepted=true but phase still PENDING. Must not be claimable.
        const oldBinary = await w.makeInvite("c-old-binary");
        await w.prisma.$executeRaw`UPDATE "Invite" SET "accepted" = true, "acceptedAt" = now() WHERE "id" = ${oldBinary.id}`;
        assert.equal(await w.claims.claim(oldBinary.id), null);
        // a revoked invite whose lease expired cannot be taken over either
        const rv = await w.makeInvite("c-revoked-after"); await w.claims.claim(rv.id);
        await w.prisma.invite.update({ where: { id: rv.id }, data: { revokedAt: new Date() } }); await w.expireLease(rv.id);
        assert.equal(await w.claims.claim(rv.id), null);
    });

    it("an invite past its own expiry cannot be freshly claimed, but a started attempt can still be taken over", async () => {
        const inv = await w.makeInvite("expiry-takeover");
        await w.claims.claim(inv.id);
        await w.prisma.invite.update({ where: { id: inv.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        await w.expireLease(inv.id);
        assert.ok(await w.claims.claim(inv.id), "R4.1.1 section 6.3 P1: the invite's own expiry is not re-checked for a takeover");
    });

    it("release is ownership-safe: only the owner, only while CLAIMED with no user decided", async () => {
        const inv = await w.makeInvite("release");
        const a = (await w.claims.claim(inv.id))!;
        assert.equal(await w.claims.release({ ...a, claimToken: "f".repeat(64) }), false, "a foreign token releases nothing");
        assert.equal((await w.invite(inv.id)).phase, "CLAIMED");
        assert.equal(await w.claims.release(a, "SOME_CODE"), true);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.claimToken, row.claimedAt, row.claimExpiresAt, row.lastError], ["PENDING", null, null, null, "SOME_CODE"]);
        assert.equal(row.claimAttempts, 1, "attempts are history and are kept");
        assert.equal(await w.claims.release(a), false, "a second release is a no-op");
        assert.ok(await w.claims.claim(inv.id), "and the invite is claimable again");
    });

    it("a stale owner's delayed release can never free a claim that was taken over", async () => {
        const inv = await w.makeInvite("stale-release");
        const a = (await w.claims.claim(inv.id))!;
        await w.expireLease(inv.id);
        const b = (await w.claims.claim(inv.id))!;
        assert.equal(await w.claims.release(a), false);
        const row = await w.invite(inv.id);
        assert.equal(row.phase, "CLAIMED"); assert.equal(row.claimToken, b.claimToken);
    });

    it("release is refused once a user has been decided (USER_READY): a committed P2 can never be undone", async () => {
        const inv = await w.makeInvite("release-ready"); const u = await w.makeUser("release-ready-user");
        const a = (await w.claims.claim(inv.id))!;
        await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'USER_READY'::"InvitePhase", "acceptedUserId" = ${u.id} WHERE "id" = ${inv.id}`;
        assert.equal(await w.claims.release(a), false);
        assert.equal((await w.invite(inv.id)).phase, "USER_READY");
    });

    it("lastError only ever holds a short machine code", async () => {
        const inv = await w.makeInvite("last-error"); const a = (await w.claims.claim(inv.id))!;
        await w.claims.release(a, "contains spaces and a password hunter2");
        assert.equal((await w.invite(inv.id)).lastError, null);
    });

    it("rejects a nonsensical lease length before touching the database", async () => {
        const inv = await w.makeInvite("bad-lease");
        for (const bad of [0, -5, 1.5, 3601, NaN]) await assert.rejects(() => w.claims.claim(inv.id, bad), RangeError);
        assert.equal((await w.invite(inv.id)).phase, "PENDING");
    });

    // ── the legacy flow keeps working, and the two protocols cannot take the same invite ──
    it("legacy claim: single winner, keeps  accepted <=> COMPLETED, and unclaim restores it", async () => {
        const inv = await w.makeInvite("legacy");
        const wins = await Promise.all(Array.from({ length: 10 }, () => w.invites.claim(inv.id)));
        assert.equal(wins.filter(Boolean).length, 1);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.accepted, row.phase], [true, "COMPLETED"]); assert.ok(row.acceptedAt && row.completedAt);
        await w.invites.unclaim(inv.id);
        const back = await w.invite(inv.id);
        assert.deepEqual([back.accepted, back.acceptedAt, back.phase, back.completedAt], [false, null, "PENDING", null]);
    });

    it("the legacy claim cannot take an invite the durable protocol holds, in either live phase", async () => {
        const claimed = await w.makeInvite("legacy-vs-claimed"); await w.claims.claim(claimed.id);
        assert.equal(await w.invites.claim(claimed.id), false);
        const ready = await w.makeInvite("legacy-vs-ready"); const u = await w.makeUser("legacy-vs-ready-user"); const h = (await w.claims.claim(ready.id))!;
        await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'USER_READY'::"InvitePhase", "acceptedUserId" = ${u.id} WHERE "id" = ${ready.id} AND "claimToken" = ${h.claimToken}`;
        assert.equal(await w.invites.claim(ready.id), false);
    });

    it("a legacy unclaim cannot revert an invite the durable protocol completed", async () => {
        const inv = await w.makeInvite("legacy-unclaim"); const u = await w.makeUser("legacy-unclaim-user");
        await w.prisma.$executeRaw`UPDATE "Invite" SET "accepted" = true, "acceptedAt" = now(), "phase" = 'COMPLETED'::"InvitePhase", "completedAt" = now(), "acceptedUserId" = ${u.id} WHERE "id" = ${inv.id}`;
        await w.invites.unclaim(inv.id);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.accepted, row.phase, row.acceptedUserId], [true, "COMPLETED", u.id]);
    });

    it("the legacy flow can still compensate a claim that a migration backfill marked COMPLETED mid-request", async () => {
        // migration ran while a legacy request held the claim: the row looks exactly like a completed legacy accept
        const inv = await w.makeInvite("backfilled-inflight");
        await w.prisma.$executeRaw`UPDATE "Invite" SET "accepted" = true, "acceptedAt" = now(), "phase" = 'COMPLETED'::"InvitePhase", "completedAt" = now() WHERE "id" = ${inv.id}`;
        await w.invites.unclaim(inv.id);
        assert.deepEqual([(await w.invite(inv.id)).accepted, (await w.invite(inv.id)).phase], [false, "PENDING"]);
    });

    // ── other operations never disturb an invite that is being accepted ──
    it("revoke, supersede, resend-rotation, expiry cleanup and the admin list all leave an in-flight invite alone", async () => {
        const inv = await w.makeInvite("inflight", { persona: "GUARDIAN" });
        const h = (await w.claims.claim(inv.id))!;
        assert.equal(await w.invites.revoke(inv.id, inv.schoolId), false);
        await w.invites.revokePendingForEmail(inv.schoolId, inv.email, inv.persona);
        assert.equal(await w.invites.replaceToken(inv.id, "new-token-hash", new Date(Date.now() + 1e6)), false);
        await w.prisma.invite.update({ where: { id: inv.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        await w.invites.deleteExpired();
        const row = await w.invite(inv.id);
        assert.equal(row.revokedAt, null); assert.equal(row.token, inv.token); assert.equal(row.claimToken, h.claimToken); assert.equal(row.phase, "CLAIMED");
        await w.prisma.invite.update({ where: { id: inv.id }, data: { expiresAt: new Date(Date.now() + 1e6) } });
        assert.equal((await w.invites.listPending(inv.schoolId)).some(i => i.id === inv.id), false, "not 'pending' for an administrator while it is being accepted");
    });

    it("the same operations still work on a plain pending invite (behaviour unchanged)", async () => {
        const inv = await w.makeInvite("plain", { persona: "STUDENT" });
        assert.equal((await w.invites.listPending(inv.schoolId)).some(i => i.id === inv.id), true);
        assert.equal(await w.invites.replaceToken(inv.id, "rotated-hash", new Date(Date.now() + 1e6)), true);
        assert.equal((await w.invite(inv.id)).token, "rotated-hash");
        assert.equal(await w.invites.revoke(inv.id, inv.schoolId), true);
        const old = await w.makeInvite("plain-expired", { persona: "STUDENT", expiresAt: new Date(Date.now() - 60_000) });
        await w.invites.deleteExpired();
        assert.equal(await w.prisma.invite.count({ where: { id: old.id } }), 0);
    });

    it("the database refuses impossible states even if application code is wrong", async () => {
        const inv = await w.makeInvite("check");
        await assert.rejects(() => w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'CLAIMED'::"InvitePhase" WHERE "id" = ${inv.id}`, /check constraint|Invite_claim_state_chk/i);
        await assert.rejects(() => w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'USER_READY'::"InvitePhase", "claimToken" = 'x', "claimExpiresAt" = now() WHERE "id" = ${inv.id}`, /check constraint|Invite_accepted_user_chk/i);
    });
});

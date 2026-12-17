/* R4.1.2A, P2: atomic user resolution, against REAL PostgreSQL and REAL Redis (the real login throttle).
   Fault injection uses the service's own `hooks` seam to fail the transaction at an exact statement, or to pause inside it.
   Needs TEST_DATABASE_URL and Redis (CI provides both). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R4.1.2A P2 tests must not be skipped there");
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

import type { InviteWorld } from "../helpers/invite-world";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const codeOf = (e: unknown) => (e as { code?: string }).code;
const rejectsWith = async (p: Promise<unknown>, code: string) => { try { await p; } catch (e) { assert.equal(codeOf(e), code, `expected ${code}, got ${codeOf(e)}: ${(e as Error).message}`); return; } assert.fail(`expected rejection with ${code}`); };

describe("R4.1.2A P2 atomic user resolution (real PostgreSQL + Redis)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: InviteWorld;
    let svc: typeof import("../../src/modules/auth/services/invite-user-resolution.service");
    before(async () => {
        w = await (await import("../helpers/invite-world")).buildInviteWorld();
        svc = await import("../../src/modules/auth/services/invite-user-resolution.service");
    });
    after(async () => { await w?.cleanup(); });

    const newAccount = async (pw = w?.PW) => ({ passwordHash: await w.hash(pw), firstName: "Ada", lastName: "Obi" });
    const claimed = async (label: string, o: Parameters<InviteWorld["makeInvite"]>[1] = {}) => { const inv = await w.makeInvite(label, o); const claim = (await w.claims.claim(inv.id))!; assert.ok(claim); return { inv, claim }; };
    /** The existing-account snapshot exactly as P0 would take it (proof included). */
    const proven = async (u: { email: string; password: string }, ip: string) => { w.track(u.email, ip); const s = await w.resolution.proveExistingAccount(u.email, u.password, ip); assert.ok(s); return s; };
    /** A service whose release is a no-op, to look at the raw state a failed P2 leaves behind. */
    const noRelease = async () => new svc.InviteUserResolutionService({
        prismaClient: w.prisma, userRepository: w.users, passwordService: new (await import("../../src/shared/services/password.service")).PasswordService(),
        loginAttemptService: w.loginAttemptService, inviteClaimService: { releaseQuietly: async () => {} } as any,
    });

    // ───────────────────────────── new account ─────────────────────────────
    it("new account: User + acceptedUserId + USER_READY commit together; the account is created UNVERIFIED", async () => {
        const { inv, claim } = await claimed("new-ok");
        const ip = w.ip(); w.track(inv.email, ip);
        const r = await w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        assert.equal(r.created, true); assert.equal(r.resumed, false);
        const users = await w.userRows(inv.email);
        assert.equal(users.length, 1);
        assert.equal(users[0].id, r.userId, "the pre-generated id is the id that was stored");
        assert.deepEqual([users[0].isEmailVerified, users[0].emailVerifiedAt, users[0].isActive], [false, null, true]);
        assert.equal(users[0].firstName, "Ada");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId, row.claimToken, row.accepted], ["USER_READY", r.userId, claim.claimToken, false]);
    });

    it("rollback after the Invite fence update: no User, no progress committed", async () => {
        const { inv, claim } = await claimed("rb-fence");
        const s = await noRelease();
        await assert.rejects(async () => s.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip: w.ip(), newAccount: undefined as any, existing: undefined }, {}), /needs either/); // guard: input is validated
        await assert.rejects(async () => s.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip: w.ip(), newAccount: { passwordHash: "x", firstName: "A", lastName: "B" } },
            { hooks: { afterFence: async () => { throw new Error("injected: after fence"); } } }), /injected: after fence/);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId], ["CLAIMED", null], "the fence update was rolled back with the transaction");
        assert.equal((await w.userRows(inv.email)).length, 0);
    });

    it("rollback after the User insert, before commit: neither the User nor the progress update survives", async () => {
        const { inv, claim } = await claimed("rb-user");
        const s = await noRelease();
        await assert.rejects(async () => s.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip: w.ip(), newAccount: await newAccount() },
            { hooks: { afterUserCreate: async () => { throw new Error("injected: after user create"); } } }), /injected: after user create/);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId, row.claimToken], ["CLAIMED", null, claim.claimToken]);
        assert.equal((await w.userRows(inv.email)).length, 0, "the inserted User row rolled back");
    });

    it("a failed P2 releases the claim (real service), and the retry creates exactly one User", async () => {
        const { inv, claim } = await claimed("rb-then-retry");
        await assert.rejects(async () => w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip: w.ip(), newAccount: await newAccount() },
            { hooks: { afterUserCreate: async () => { throw new Error("boom"); } } }), /boom/);
        const mid = await w.invite(inv.id);
        assert.deepEqual([mid.phase, mid.claimToken, mid.acceptedUserId, mid.lastError], ["PENDING", null, null, "P2_FAILED"], "PENDING proves the P2 did not commit (release only works while CLAIMED)");
        const again = (await w.claims.claim(inv.id))!; assert.ok(again);
        const ip = w.ip(); w.track(inv.email, ip);
        const r = await w.resolution.resolveUser({ claim: again, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        assert.equal(r.created, true);
        assert.equal((await w.userRows(inv.email)).length, 1);
        assert.equal((await w.invite(inv.id)).acceptedUserId, r.userId);
    });

    // ───────────────────────────── stale claim token ─────────────────────────────
    it("a stale owner is rejected at the fence: no User is created and the new owner's claim is untouched", async () => {
        const inv = await w.makeInvite("stale");
        const a = (await w.claims.claim(inv.id))!;
        await w.expireLease(inv.id);
        const b = (await w.claims.claim(inv.id))!;
        await rejectsWith(w.resolution.resolveUser({ claim: a, inviteEmail: inv.email, password: w.PW, ip: w.ip(), newAccount: await newAccount() }), "ACCEPT_IN_PROGRESS");
        assert.equal((await w.userRows(inv.email)).length, 0, "the stale worker created nothing");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.claimToken, row.acceptedUserId], ["CLAIMED", b.claimToken, null], "the stale worker neither advanced nor released the new owner's claim");
        const ip = w.ip(); w.track(inv.email, ip);
        const ok = await w.resolution.resolveUser({ claim: b, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        assert.equal(ok.created, true);
    });

    it("an owner whose lease already ran out cannot commit P2 even if nobody took over", async () => {
        const { inv, claim } = await claimed("lease-out");
        await w.expireLease(inv.id);
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip: w.ip(), newAccount: await newAccount() }), "ACCEPT_IN_PROGRESS");
        assert.equal((await w.userRows(inv.email)).length, 0);
    });

    it("a revoked invite cannot reach USER_READY", async () => {
        const { inv, claim } = await claimed("revoked-mid");
        await w.prisma.invite.update({ where: { id: inv.id }, data: { revokedAt: new Date() } });
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip: w.ip(), newAccount: await newAccount() }), "ACCEPT_IN_PROGRESS");
        assert.equal((await w.userRows(inv.email)).length, 0);
    });

    // ───────────────────────────── existing account ─────────────────────────────
    it("existing account: binds acceptedUserId + USER_READY and does NOT touch the account (verification state included)", async () => {
        const u = await w.makeUser("ex-ok", { isEmailVerified: false });
        const before = await w.prisma.user.findUniqueOrThrow({ where: { id: u.id } });
        const { inv, claim } = await claimed("ex-ok-inv", { email: u.email });
        const ip = w.ip(); const snap = await proven(u, ip);
        const r = await w.resolution.resolveUser({ claim, inviteEmail: u.email, password: u.password, ip, existing: snap });
        assert.deepEqual([r.userId, r.created, r.resumed], [u.id, false, false]);
        const after = await w.prisma.user.findUniqueOrThrow({ where: { id: u.id } });
        assert.deepEqual([after.isEmailVerified, after.emailVerifiedAt, after.updatedAt.getTime()], [false, null, before.updatedAt.getTime()], "no write to the User row at all");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId], ["USER_READY", u.id]);
    });

    it("existing account: the eligibility hook can refuse; nothing is bound and the claim is released", async () => {
        const u = await w.makeUser("ex-hook");
        const { inv, claim } = await claimed("ex-hook-inv", { email: u.email });
        const ip = w.ip(); const snap = await proven(u, ip);
        await assert.rejects(async () => w.resolution.resolveUser({ claim, inviteEmail: u.email, password: u.password, ip, existing: snap, beforeBind: async () => { throw new Error("already a member"); } }), /already a member/);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId, row.claimToken], ["PENDING", null, null]);
    });

    it("the password changes between the proof and P2: refused, nothing bound", async () => {
        const u = await w.makeUser("pw-change");
        const { inv, claim } = await claimed("pw-change-inv", { email: u.email });
        const ip = w.ip(); const snap = await proven(u, ip);
        await w.prisma.user.update({ where: { id: u.id }, data: { passwordChangedAt: new Date(), passwordHash: await w.hash("A-brand-new-Passw0rd!") } });
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: u.email, password: u.password, ip, existing: snap }), "ACCEPT_ACCOUNT_CHANGED");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId], ["PENDING", null], "rolled back, then released so the person can retry at once");
    });

    it("the account is deactivated between the proof and P2: refused, nothing bound", async () => {
        const u = await w.makeUser("deactivate");
        const { inv, claim } = await claimed("deactivate-inv", { email: u.email });
        const ip = w.ip(); const snap = await proven(u, ip);
        await w.prisma.user.update({ where: { id: u.id }, data: { isActive: false } });
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: u.email, password: u.password, ip, existing: snap }), "ACCEPT_ACCOUNT_CHANGED");
        assert.equal((await w.invite(inv.id)).acceptedUserId, null);
    });

    it("the account is deleted between the proof and P2: refused, nothing bound", async () => {
        const u = await w.makeUser("deleted");
        const { inv, claim } = await claimed("deleted-inv", { email: u.email });
        const ip = w.ip(); const snap = await proven(u, ip);
        await w.prisma.user.delete({ where: { id: u.id } });
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: u.email, password: u.password, ip, existing: snap }), "ACCEPT_ACCOUNT_CHANGED");
        assert.equal((await w.invite(inv.id)).acceptedUserId, null);
    });

    it("rollback after the fence on the existing-account path leaves no progress either", async () => {
        const u = await w.makeUser("ex-rb");
        const { inv, claim } = await claimed("ex-rb-inv", { email: u.email });
        const ip = w.ip(); const snap = await proven(u, ip);
        const s = await noRelease();
        await assert.rejects(async () => s.resolveUser({ claim, inviteEmail: u.email, password: u.password, ip, existing: snap }, { hooks: { afterLock: async () => { throw new Error("injected: after lock"); } } }), /injected: after lock/);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId], ["CLAIMED", null]);
    });

    it("row lock: a password reset that starts inside P2 waits for it instead of slipping in before the commit", async () => {
        const u = await w.makeUser("lock");
        const { inv, claim } = await claimed("lock-inv", { email: u.email });
        const ip = w.ip(); const snap = await proven(u, ip);
        let release!: () => void; const gate = new Promise<void>(r => { release = r; });
        let locked!: () => void;  const lockedP = new Promise<void>(r => { locked = r; });
        const bind = w.resolution.resolveUser({ claim, inviteEmail: u.email, password: u.password, ip, existing: snap }, { hooks: { afterLock: async () => { locked(); await gate; } } });
        await lockedP;
        let updated = false;
        const reset = w.prisma.user.update({ where: { id: u.id }, data: { passwordChangedAt: new Date() } }).then(() => { updated = true; });
        await sleep(500);
        assert.equal(updated, false, "the concurrent change is blocked by the row lock while P2 holds it");
        release();
        const r = await bind; await reset;
        assert.equal(r.userId, u.id); assert.equal(updated, true);
        assert.equal((await w.invite(inv.id)).phase, "USER_READY", "P2 committed with the state it checked");
    });

    // ───────────────────────────── unique-email race ─────────────────────────────
    it("detects a unique violation on email specifically, not on any other unique constraint (real database errors)", async () => {
        const u = await w.makeUser("unique-probe");
        let emailErr: unknown; let idErr: unknown;
        try { await w.prisma.user.create({ data: { email: u.email, passwordHash: "x" } }); } catch (e) { emailErr = e; }
        try { await w.prisma.user.create({ data: { id: u.id, email: w.email("unique-probe-2"), passwordHash: "x" } }); } catch (e) { idErr = e; }
        assert.equal(codeOf(emailErr), "P2002"); assert.equal(codeOf(idErr), "P2002");
        assert.equal(svc.isUniqueViolationOn(emailErr, "email", "User_email_key"), true);
        assert.equal(svc.isUniqueViolationOn(idErr, "email", "User_email_key"), false, "a duplicate primary key is not an email conflict");
    });

    it("competing account, wrong password: never adopted, failure counted, claim released, safe conflict returned", async () => {
        const competitor = await w.makeUser("race-wrong", { password: "Someone-Elses-Passw0rd!" });
        const { inv, claim } = await claimed("race-wrong-inv", { email: competitor.email });
        const ip = w.ip(); w.track(competitor.email, ip);
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: competitor.email, password: w.PW, ip, newAccount: await newAccount() }), "ACCOUNT_EXISTS_SIGN_IN_REQUIRED");
        assert.equal((await w.userRows(competitor.email)).length, 1, "only the competitor exists: this attempt created nothing");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId, row.claimToken, row.lastError], ["PENDING", null, null, "ACCOUNT_EXISTS_SIGN_IN_REQUIRED"]);
        // the failed proof counted toward the SAME throttle login uses: 1 recorded + 4 more = blocked
        for (let i = 0; i < 4; i++) assert.equal(await w.resolution.proveExistingAccount(competitor.email, "nope", ip), null);
        await rejectsWith(w.resolution.proveExistingAccount(competitor.email, "nope", ip), "LOGIN_RATE_LIMITED");
    });

    it("competing account, already throttled: the throttle stops the proof, the claim is released", async () => {
        const competitor = await w.makeUser("race-blocked", { password: "Someone-Elses-Passw0rd!" });
        const ip = w.ip(); w.track(competitor.email, ip);
        for (let i = 0; i < 5; i++) await w.loginAttemptService.recordFailure(competitor.email, ip);
        const { inv, claim } = await claimed("race-blocked-inv", { email: competitor.email });
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: competitor.email, password: "Someone-Elses-Passw0rd!", ip, newAccount: await newAccount() }), "LOGIN_RATE_LIMITED");
        assert.deepEqual([(await w.invite(inv.id)).phase, (await w.invite(inv.id)).acceptedUserId], ["PENDING", null], "even the right password is refused while blocked");
    });

    it("competing account, correct password: proven under the normal policy, then bound as an EXISTING account", async () => {
        const competitor = await w.makeUser("race-right");
        const { inv, claim } = await claimed("race-right-inv", { email: competitor.email });
        const ip = w.ip(); w.track(competitor.email, ip);
        let hookSaw: string | undefined;
        const r = await w.resolution.resolveUser({ claim, inviteEmail: competitor.email, password: w.PW, ip, newAccount: await newAccount(), beforeBind: async a => { hookSaw = a.id; } });
        assert.deepEqual([r.userId, r.created], [competitor.id, false]);
        assert.equal(hookSaw, competitor.id, "the eligibility hook ran on the proven account");
        assert.equal((await w.userRows(competitor.email)).length, 1);
        assert.equal((await w.invite(inv.id)).acceptedUserId, competitor.id);
        assert.equal((await w.prisma.user.findUniqueOrThrow({ where: { id: competitor.id } })).isEmailVerified, false, "verification state untouched");
    });

    it("competing deactivated account: refused even with the right password", async () => {
        const competitor = await w.makeUser("race-inactive", { isActive: false });
        const { inv, claim } = await claimed("race-inactive-inv", { email: competitor.email });
        const ip = w.ip(); w.track(competitor.email, ip);
        await rejectsWith(w.resolution.resolveUser({ claim, inviteEmail: competitor.email, password: w.PW, ip, newAccount: await newAccount() }), "ACCOUNT_INACTIVE");
        assert.equal((await w.invite(inv.id)).acceptedUserId, null);
    });

    it("two invites for the same new e-mail accepted at the same moment: one creates the account, the other proves and joins it; exactly one User", async () => {
        const email = w.email("two-invites");
        const [i1, i2] = [await w.makeInvite("ti1", { email, persona: "STAFF" }), await w.makeInvite("ti2", { email, persona: "GUARDIAN" })];
        const [c1, c2] = [(await w.claims.claim(i1.id))!, (await w.claims.claim(i2.id))!];
        const ip = w.ip(); w.track(email, ip);
        const [a, b] = await Promise.all([
            w.resolution.resolveUser({ claim: c1, inviteEmail: email, password: w.PW, ip, newAccount: await newAccount() }),
            w.resolution.resolveUser({ claim: c2, inviteEmail: email, password: w.PW, ip, newAccount: await newAccount() }),
        ]);
        assert.deepEqual([a.created, b.created].sort(), [false, true], "exactly one created the account");
        const users = await w.userRows(email); assert.equal(users.length, 1);
        assert.equal(a.userId, users[0].id); assert.equal(b.userId, users[0].id);
        for (const id of [i1.id, i2.id]) assert.deepEqual([(await w.invite(id)).phase, (await w.invite(id)).acceptedUserId], ["USER_READY", users[0].id]);
    });

    it("new-account P2 racing a self-registration, 10 times: always exactly one User and a consistent invite", async () => {
        const regHash = await w.hash("Registered-Passw0rd!");
        for (let i = 0; i < 10; i++) {
            const email = w.email(`selfreg-${i}`);
            const inv = await w.makeInvite(`selfreg-inv-${i}`, { email }); const claim = (await w.claims.claim(inv.id))!;
            const ip = w.ip(); w.track(email, ip);
            const [res, reg] = await Promise.allSettled([
                w.resolution.resolveUser({ claim, inviteEmail: email, password: w.PW, ip, newAccount: await newAccount() }),
                w.users.create({ email, passwordHash: regHash, isActive: true, isEmailVerified: false }),
            ]);
            const users = await w.userRows(email); assert.equal(users.length, 1, `iteration ${i}: exactly one User`);
            const row = await w.invite(inv.id);
            if (res.status === "fulfilled") {
                assert.equal(reg.status, "rejected", "the registration lost");
                assert.deepEqual([row.phase, row.acceptedUserId, res.value.created], ["USER_READY", users[0].id, true]);
            } else {
                assert.equal(reg.status, "fulfilled", "the registration won");
                assert.equal(codeOf(res.reason), "ACCOUNT_EXISTS_SIGN_IN_REQUIRED", "the invite did not adopt the registrant's account (different password)");
                assert.deepEqual([row.phase, row.acceptedUserId], ["PENDING", null]);
            }
        }
    });

    // ───────────────────────────── lost response / retry ─────────────────────────────
    it("lost response after a committed P2: a takeover RESUMES with the same user and never creates another", async () => {
        const { inv, claim } = await claimed("lost");
        const ip = w.ip(); w.track(inv.email, ip);
        const first = await w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        // ... the response never reaches the client; the process is gone. Only the database remembers.
        assert.equal(await w.claims.claim(inv.id), null, "while the lease is live a retry is turned away");
        await w.expireLease(inv.id);
        const retry = (await w.claims.claim(inv.id))!;
        assert.deepEqual([retry.phase, retry.acceptedUserId], ["USER_READY", first.userId]);
        // the client resubmits the form (new-account fields and all); the recorded user wins, nothing is created
        const again = await w.resolution.resolveUser({ claim: retry, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount("Different-Passw0rd!") });
        assert.deepEqual([again.userId, again.created, again.resumed], [first.userId, false, true]);
        assert.equal((await w.userRows(inv.email)).length, 1, "no duplicate User");
        assert.equal((await w.invite(inv.id)).acceptedUserId, first.userId, "acceptedUserId is write-once");
    });

    it("resume still needs the password: a wrong one is refused, counted, and writes nothing", async () => {
        const { inv, claim } = await claimed("lost-wrong");
        const ip = w.ip(); w.track(inv.email, ip);
        const first = await w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        await w.expireLease(inv.id); const retry = (await w.claims.claim(inv.id))!;
        await rejectsWith(w.resolution.resolveUser({ claim: retry, inviteEmail: inv.email, password: "Not-The-Passw0rd!", ip }), "INVALID_CREDENTIALS");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.acceptedUserId, row.claimToken], ["USER_READY", first.userId, retry.claimToken], "progress is kept for the next attempt or the sweep");
    });

    it("resume fails closed when the recorded user is gone: no replacement is ever created", async () => {
        const { inv, claim } = await claimed("lost-gone");
        const ip = w.ip(); w.track(inv.email, ip);
        const first = await w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        await w.prisma.user.delete({ where: { id: first.userId } });
        await w.expireLease(inv.id); const retry = (await w.claims.claim(inv.id))!;
        await rejectsWith(w.resolution.resolveUser({ claim: retry, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() }), "ACCEPT_STATE_INCONSISTENT");
        assert.equal((await w.userRows(inv.email)).length, 0, "nothing was created in its place");
        assert.deepEqual([(await w.invite(inv.id)).phase, (await w.invite(inv.id)).acceptedUserId], ["USER_READY", first.userId]);
    });

    it("resume fails closed when the e-mail now belongs to a different account than the recorded user", async () => {
        const { inv, claim } = await claimed("lost-swapped");
        const ip = w.ip(); w.track(inv.email, ip);
        const first = await w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        await w.prisma.user.delete({ where: { id: first.userId } });
        await w.prisma.user.create({ data: { email: inv.email, passwordHash: await w.hash(w.PW) } });   // someone else registered the address
        await w.expireLease(inv.id); const retry = (await w.claims.claim(inv.id))!;
        await rejectsWith(w.resolution.resolveUser({ claim: retry, inviteEmail: inv.email, password: w.PW, ip }), "ACCEPT_STATE_INCONSISTENT");
        assert.equal((await w.invite(inv.id)).acceptedUserId, first.userId, "never re-pointed at the other account");
    });

    // ───────────────── resume is FENCED: only the CURRENT owner of a live USER_READY claim may resume (PR #123 review) ─────────────────
    /** P2 commits under a first owner; a takeover then yields a handle that carries `acceptedUserId` (the resume case). */
    const userReadyHandle = async (label: string) => {
        const { inv, claim } = await claimed(label);
        const ip = w.ip(); w.track(inv.email, ip);
        const first = await w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() });
        await w.expireLease(inv.id);
        const handle = (await w.claims.claim(inv.id))!;
        assert.deepEqual([handle.phase, handle.acceptedUserId], ["USER_READY", first.userId]);
        return { inv, ip, userId: first.userId, original: claim, A: handle };
    };
    const rowState = async (id: string) => { const r = await w.invite(id); return { claimToken: r.claimToken, phase: r.phase, acceptedUserId: r.acceptedUserId, claimExpiresAt: r.claimExpiresAt?.getTime(), claimAttempts: r.claimAttempts, lastError: r.lastError, accepted: r.accepted, revokedAt: r.revokedAt }; };
    const resume = (h: any, inv: { email: string }, ip: string, password = w.PW) => w.resolution.resolveUser({ claim: h, inviteEmail: inv.email, password, ip });

    it("STALE after takeover: A commits P2, A's lease expires, B takes over: A's old handle cannot resume", async () => {
        const { inv, ip, A } = await userReadyHandle("fence-stale");
        await w.expireLease(inv.id);
        const B = (await w.claims.claim(inv.id))!; assert.notEqual(B.claimToken, A.claimToken);
        await rejectsWith(resume(A, inv, ip), "ACCEPT_IN_PROGRESS");
    });

    it("EXPIRED without a takeover: the lease ran out and nobody took over: the old handle cannot resume", async () => {
        const { inv, ip, A } = await userReadyHandle("fence-expired");
        await w.expireLease(inv.id);
        await rejectsWith(resume(A, inv, ip), "ACCEPT_IN_PROGRESS");
        assert.equal((await w.invite(inv.id)).claimToken, A.claimToken, "nothing was released or changed");
    });

    it("the CURRENT owner B can still resume the same recorded user after the takeover", async () => {
        const { inv, ip, userId, A } = await userReadyHandle("fence-b-resumes");
        await w.expireLease(inv.id);
        const B = (await w.claims.claim(inv.id))!;
        await rejectsWith(resume(A, inv, ip), "ACCEPT_IN_PROGRESS");
        const ok = await resume(B, inv, ip);
        assert.deepEqual([ok.userId, ok.created, ok.resumed], [userId, false, true]);
        assert.equal((await w.userRows(inv.email)).length, 1);
    });

    it("a rejected stale resume leaves B's token, phase, acceptedUserId, lease and attempts exactly as they were", async () => {
        const { inv, ip, A } = await userReadyHandle("fence-untouched");
        await w.expireLease(inv.id);
        const B = (await w.claims.claim(inv.id))!;
        const before = await rowState(inv.id);
        assert.equal(before.claimToken, B.claimToken);
        await rejectsWith(resume(A, inv, ip), "ACCEPT_IN_PROGRESS");
        await rejectsWith(resume(A, inv, ip, "Wrong-Passw0rd!"), "ACCEPT_IN_PROGRESS");   // even with a wrong password: refused on ownership, not credentials
        assert.deepEqual(await rowState(inv.id), before);
    });

    it("a stale handle is refused BEFORE the password proof: it cannot burn the real owner's login throttle", async () => {
        const { inv, ip, userId, A } = await userReadyHandle("fence-throttle");
        await w.expireLease(inv.id);
        const B = (await w.claims.claim(inv.id))!;
        for (let i = 0; i < 8; i++) await rejectsWith(resume(A, inv, ip, "Wrong-Passw0rd!"), "ACCEPT_IN_PROGRESS");
        const ok = await resume(B, inv, ip);       // would be LOGIN_RATE_LIMITED if the stale calls had been counted as failures
        assert.equal(ok.userId, userId);
    });

    it("the ORIGINAL pre-commit handle (no acceptedUserId) cannot create a user after the invite reached USER_READY either", async () => {
        const { inv, ip, original } = await userReadyHandle("fence-original");
        await rejectsWith(w.resolution.resolveUser({ claim: original, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() }), "ACCEPT_IN_PROGRESS");
        assert.equal((await w.userRows(inv.email)).length, 1, "still exactly the one user");
    });

    it("a handle whose acceptedUserId does not match the recorded user cannot resume", async () => {
        const { inv, ip, A } = await userReadyHandle("fence-forged");
        const other = await w.makeUser("fence-forged-other");
        await rejectsWith(resume({ ...A, acceptedUserId: other.id }, inv, ip), "ACCEPT_IN_PROGRESS");
        assert.equal((await w.invite(inv.id)).acceptedUserId, A.acceptedUserId, "write-once value untouched");
    });

    it("an invite revoked or marked accepted after USER_READY cannot be resumed, even by the live owner", async () => {
        const a = await userReadyHandle("fence-revoked");
        await w.prisma.invite.update({ where: { id: a.inv.id }, data: { revokedAt: new Date() } });
        await rejectsWith(resume(a.A, a.inv, a.ip), "ACCEPT_IN_PROGRESS");
        const b = await userReadyHandle("fence-accepted");
        await w.prisma.invite.update({ where: { id: b.inv.id }, data: { accepted: true, acceptedAt: new Date() } });
        await rejectsWith(resume(b.A, b.inv, b.ip), "ACCEPT_IN_PROGRESS");
    });

    it("an invite already COMPLETED cannot be resumed, even with the live token and a legacy flag that is somehow still false", async () => {
        const { inv, ip, A } = await userReadyHandle("fence-completed");
        await w.prisma.$executeRaw`UPDATE "Invite" SET "phase" = 'COMPLETED'::"InvitePhase", "completedAt" = now() WHERE "id" = ${inv.id}`;
        await rejectsWith(resume(A, inv, ip), "ACCEPT_IN_PROGRESS");
    });

    it("the lease running out DURING the slow password proof is caught by the final ownership check", async () => {
        const { inv, ip, A } = await userReadyHandle("fence-during-proof");
        const slowUsers = Object.create(w.users);
        slowUsers.findByEmailWithPassword = async (email: string) => { await w.expireLease(inv.id); return w.users.findByEmailWithPassword(email); };
        const svc2 = new svc.InviteUserResolutionService({
            prismaClient: w.prisma, userRepository: slowUsers, passwordService: new (await import("../../src/shared/services/password.service")).PasswordService(),
            loginAttemptService: w.loginAttemptService, inviteClaimService: w.claims,
        });
        await rejectsWith(svc2.resolveUser({ claim: A, inviteEmail: inv.email, password: w.PW, ip }), "ACCEPT_IN_PROGRESS");
    });

    it("a double submit while P2 is in flight cannot start a second P2", async () => {
        const { inv, claim } = await claimed("double");
        let release!: () => void; const gate = new Promise<void>(r => { release = r; });
        let inside!: () => void;  const insideP = new Promise<void>(r => { inside = r; });
        const ip = w.ip(); w.track(inv.email, ip);
        const first = w.resolution.resolveUser({ claim, inviteEmail: inv.email, password: w.PW, ip, newAccount: await newAccount() }, { hooks: { afterUserCreate: async () => { inside(); await gate; } } });
        await insideP;
        assert.equal(await w.claims.claim(inv.id), null, "the second submit cannot get a claim");
        release(); const r = await first;
        assert.equal(r.created, true);
        assert.equal((await w.userRows(inv.email)).length, 1);
    });
});

/*
| Platform-admin MFA on the REAL app (HTTP), PostgreSQL and Redis. This file changes the single bootstrap row, and other files run in
| parallel, so it builds its own database and drops it afterwards. Cases run in order: each continues from the state the last one left.
*/
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const dbName = `platform_mfa_test_${randomBytes(4).toString("hex")}`;
let ownUrl = "";
if (adminUrl) {
    const u = new URL(adminUrl); u.pathname = `/${dbName}`; ownUrl = u.toString();
    process.env.TEST_DATABASE_URL = ownUrl;
    process.env.DATABASE_URL = ownUrl;
}
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland"; // a bare now() in a window comparison would be many hours off

const sql = async (url: string, text: string) => {
    const c = new Client({ connectionString: url }); await c.connect();
    try { await c.query(text); } finally { await c.end(); }
};
const meetsFormRules = () => ["Aa", 1, "!", randomBytes(12).toString("hex")].join(""); // generated per run
const PASSWORD = meetsFormRules();
const operator = { name: "tester", serverAccount: "ci", host: "test" };

describe("platform-admin MFA", { skip: adminUrl ? false : "TEST_DATABASE_URL is not set" }, () => {
    let prisma: any, container: any, server: import("node:http").Server, base = "";
    let ops: typeof import("../../src/modules/auth/mfa/mfa-operations");
    let totp: typeof import("../../src/modules/auth/mfa/totp");
    let store: typeof import("../../src/modules/auth/mfa/mfa-challenge.store").MfaChallengeStore;
    let limiter: any, tokens: any, roleId = "";
    const secrets: Record<string, string> = {};
    let recovery: string[] = [];

    before(async () => {
        // MFA_TEST_TEMPLATE_DB: copy an already migrated database instead (scripts/verify-mfa-upgrade.sh runs these cases on an UPGRADED one).
        const template = process.env.MFA_TEST_TEMPLATE_DB;
        await sql(adminUrl!, `CREATE DATABASE "${dbName}"${template ? ` TEMPLATE "${template}"` : ""}`);
        const dir = join(process.cwd(), "prisma", "migrations");
        for (const m of template ? [] : readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
            await sql(ownUrl, readFileSync(join(dir, m, "migration.sql"), "utf8"));
        }
        const c = await import("../../src/container"); c.initContainer(); container = c.container;
        prisma = (await import("../../src/infrastructure/database/prisma/prisma.client")).prisma;
        ops = await import("../../src/modules/auth/mfa/mfa-operations");
        totp = await import("../../src/modules/auth/mfa/totp");
        store = (await import("../../src/modules/auth/mfa/mfa-challenge.store")).MfaChallengeStore;
        limiter = (await import("../../src/infrastructure/middleware/rate-limit.middleware")).mfaLimiter;
        tokens = new (await import("../../src/shared/services/token.service")).TokenService();
        const app = (await import("../../src/app")).default;
        await new Promise<void>(r => { server = app.listen(0, () => r()); });
        base = `http://localhost:${(server.address() as { port: number }).port}/api/v1`;
        roleId = (await prisma.platformRole.create({ data: { name: "All", kind: "CUSTOM", grantsAll: true } })).id;
    });
    after(async () => {
        server?.close();
        store?.disconnect();
        const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        await jobResources.closeAll({ force: true, perCloseTimeoutMs: 3000 });
        (await import("../../src/infrastructure/jobs/connection")).redisConnection.disconnect();
        await prisma?.$disconnect();
        await sql(adminUrl!, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    });
    /** "localhost" is 127.0.0.1 on some machines and ::1 on others (CI), and the limiter keys them differently. */
    const resetLimiter = async () => {
        const { ipKeyGenerator } = await import("express-rate-limit");
        for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) await limiter.resetKey(ipKeyGenerator(ip));
    };
    beforeEach(resetLimiter);

    async function makeAdmin(label: string) {
        const passwordHash = await container.resolve("passwordService").hash(PASSWORD);
        const user = await prisma.user.create({ data: { email: `${label}-${randomUUID().slice(0, 8)}@example.test`, passwordHash, firstName: label, lastName: "Admin", isEmailVerified: true, mustChangePassword: false } });
        const member = await prisma.platformMember.create({ data: { userId: user.id } });
        await prisma.platformMemberRole.create({ data: { memberId: member.id, roleId } });
        return { id: user.id as string, email: user.email as string, memberId: member.id as string };
    }
    async function call(path: string, body?: object, bearer?: string, method = "POST") {
        await resetLimiter();
        const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
        const text = await res.text();
        const json = text ? JSON.parse(text) : {};
        return { status: res.status, code: json.code as string | undefined, data: json.data as any, cookies: res.headers.get("set-cookie") ?? "", text };
    }
    const login = async (a: { email: string }) => {
        const r = await call("/auth/login", { email: a.email, password: PASSWORD });
        assert.equal(r.status, 200, r.text);
        return r;
    };
    const codeFor = (id: string, ahead = 0) => totp.totpCode(secrets[id], totp.totpStep() + ahead);
    /** Lets a test use the current code again: the replay guard has its own cases. */
    const forgetUsedStep = (userId: string) => prisma.userMfa.update({ where: { userId }, data: { lastUsedStep: null, attemptCount: 0, attemptWindowStart: null } });
    const me = (accessToken: string) => call("/users/me", undefined, accessToken, "GET");
    const signIn = async (a: { id: string; email: string }) => {
        await forgetUsedStep(a.id);
        const l = await login(a);
        const r = await call("/auth/mfa/verify", { challenge: l.data.challenge, code: codeFor(a.id) });
        assert.equal(r.status, 200, r.text);
        return r.data.tokens as { accessToken: string; refreshToken: string };
    };
    const enrol = async (a: { id: string; email: string }, grant: string) => {
        const l = await login(a);
        const start = await call("/auth/mfa/enrol/start", { challenge: l.data.challenge, grant });
        assert.equal(start.status, 200, start.text);
        secrets[a.id] = start.data.secret;
        return { challenge: l.data.challenge as string, start };
    };

    let first: Awaited<ReturnType<typeof makeAdmin>>, second: typeof first, other: typeof first;

    it("TOTP matches the RFC 6238 test vectors", () => {
        const secret = totp.base32Encode(Buffer.from("12345678901234567890"));
        for (const [time, code] of [[59, "94287082"], [1111111109, "07081804"], [2000000000, "69279037"]] as const) {
            assert.equal(totp.totpCode(secret, Math.floor(time / 30), 8), code);
        }
        assert.equal(totp.matchTotp(secret, totp.totpCode(secret, totp.totpStep() + 2)), null);
    });

    it("before bootstrap: reset is refused and a password alone gives nothing", async () => {
        first = await makeAdmin("first"); second = await makeAdmin("second"); other = await makeAdmin("other");
        await assert.rejects(ops.resetMfa(prisma, { email: first.email, reason: "testing reset", operator }), /not been completed/);
        const r = await login(first);
        assert.equal(r.data.status, "MFA_ENROLMENT_REQUIRED");
        assert.equal(r.cookies, "");
        assert.ok(!r.text.includes("accessToken"));
        assert.equal(await prisma.refreshToken.count(), 0);
        const guess = await call("/auth/mfa/enrol/start", { challenge: r.data.challenge, grant: "00000-00000-00000-00000" });
        assert.equal(guess.code, "MFA_GRANT_INVALID", guess.text);
    });

    let bootstrapGrant = "";
    it("bootstrap: one target, one outstanding grant, reissue only to the same member after expiry", async () => {
        const results = await Promise.allSettled([ops.bootstrapMfa(prisma, first.email, operator), ops.bootstrapMfa(prisma, first.email, operator)]);
        assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
        const oldGrant = (results.find(r => r.status === "fulfilled") as PromiseFulfilledResult<string>).value;
        await assert.rejects(ops.bootstrapMfa(prisma, first.email, operator), /still in progress/);
        await assert.rejects(ops.bootstrapMfa(prisma, second.email, operator), /bound to a different/);
        const expire = () => prisma.platformSecurityState.update({ where: { id: 1 }, data: { grantExpiresAt: new Date(Date.now() - 1000) } });
        await expire();
        await assert.rejects(ops.bootstrapMfa(prisma, second.email, operator), /bound to a different/);
        bootstrapGrant = await ops.bootstrapMfa(prisma, first.email, operator);
        assert.notEqual(bootstrapGrant, oldGrant);
        const state = await prisma.platformSecurityState.findUnique({ where: { id: 1 } });
        assert.equal(state.bootstrapTargetUserId, first.id);
        assert.ok(!JSON.stringify(state).includes(bootstrapGrant));
        assert.ok(await prisma.auditLog.count({ where: { action: "auth.mfa_bootstrap_refused" } }) >= 3);

        const l = await login(first);
        assert.equal((await call("/auth/mfa/enrol/start", { challenge: l.data.challenge, grant: oldGrant })).code, "MFA_GRANT_INVALID");
        const notTheTarget = await login(second);
        assert.equal((await call("/auth/mfa/enrol/start", { challenge: notTheTarget.data.challenge, grant: bootstrapGrant })).code, "MFA_GRANT_INVALID");
    });

    it("enrolment: grant used once, secret shown once and stored encrypted, concurrent confirmation yields one session", async () => {
        const a = await enrol(first, bootstrapGrant);
        const row = await prisma.userMfa.findUnique({ where: { userId: first.id } });
        assert.ok(!row.pendingSecret.includes(secrets[first.id]));
        assert.equal(row.confirmedAt, null);
        const b = await login(first);
        assert.equal((await call("/auth/mfa/enrol/start", { challenge: b.data.challenge, grant: bootstrapGrant })).code, "MFA_GRANT_INVALID");
        await assert.rejects(ops.bootstrapMfa(prisma, first.email, operator), /still in progress/);

        const code = codeFor(first.id);
        const results = await Promise.all([a.challenge, b.data.challenge].map(challenge => call("/auth/mfa/enrol/confirm", { challenge, code })));
        assert.equal(results.filter(r => r.status === 200).length, 1, results.map(r => r.text).join("\n"));
        const ok = results.find(r => r.status === 200)!;
        recovery = ok.data.recoveryCodes;
        assert.equal(recovery.length, 10);
        assert.match(ok.cookies, /accessToken/);
        assert.equal(await prisma.refreshToken.count({ where: { userId: first.id } }), 1);
        const stored = await prisma.mfaRecoveryCode.findMany({ where: { userId: first.id } });
        assert.ok(stored.every((c: any) => !recovery.includes(c.codeHash)));
        assert.equal((await me(ok.data.tokens.accessToken)).status, 200);
        assert.ok((await prisma.platformSecurityState.findUnique({ where: { id: 1 } })).bootstrapCompletedAt);
    });

    it("after bootstrap the command is permanently refused, even with every MFA record removed", async () => {
        await assert.rejects(ops.bootstrapMfa(prisma, first.email, operator), /permanently disabled/);
        const saved = await prisma.userMfa.findUnique({ where: { userId: first.id } });
        const codes = await prisma.mfaRecoveryCode.findMany({ where: { userId: first.id } });
        await prisma.userMfa.delete({ where: { userId: first.id } });
        await assert.rejects(ops.bootstrapMfa(prisma, second.email, operator), /permanently disabled/);
        await prisma.userMfa.create({ data: saved });
        assert.equal(await prisma.mfaRecoveryCode.count({ where: { userId: first.id } }), codes.length);
    });

    it("verification: a code and a challenge work once; a used code cannot be replayed", async () => {
        await forgetUsedStep(first.id);
        const [a, b] = [await login(first), await login(first)];
        assert.equal(a.data.status, "MFA_REQUIRED");
        const code = codeFor(first.id);
        const results = await Promise.all([a, b].map(l => call("/auth/mfa/verify", { challenge: l.data.challenge, code })));
        assert.equal(results.filter(r => r.status === 200).length, 1, results.map(r => r.text).join("\n"));
        const winner = results[0].status === 200 ? a : b;
        assert.equal((await call("/auth/mfa/verify", { challenge: winner.data.challenge, code: codeFor(first.id, 1) })).code, "MFA_CHALLENGE_INVALID");
        const c = await login(first);
        assert.equal((await call("/auth/mfa/verify", { challenge: c.data.challenge, code })).code, "MFA_CODE_INVALID");
    });

    it("attempts are bounded per challenge and per user, and a new challenge does not reset the user's count", async () => {
        await forgetUsedStep(first.id);
        const wrong = codeFor(first.id) === "000000" ? "111111" : "000000";
        const attempt = async (challenge: string) => (await call("/auth/mfa/verify", { challenge, code: wrong })).code;
        const a = await login(first);
        for (let i = 0; i < 5; i++) assert.equal(await attempt(a.data.challenge), "MFA_CODE_INVALID");
        assert.equal(await attempt(a.data.challenge), "MFA_CHALLENGE_INVALID");
        const b = await login(first);
        for (let i = 0; i < 5; i++) assert.equal(await attempt(b.data.challenge), "MFA_CODE_INVALID");
        const c = await login(first);
        assert.equal((await call("/auth/mfa/verify", { challenge: c.data.challenge, code: codeFor(first.id) })).code, "MFA_LOCKED");
        await prisma.userMfa.update({ where: { userId: first.id }, data: { attemptWindowStart: new Date(Date.now() - 16 * 60_000) } });
        const d = await login(first);
        assert.equal((await call("/auth/mfa/verify", { challenge: d.data.challenge, code: codeFor(first.id) })).status, 200);
    });

    it("a recovery code works exactly once, even when used twice at the same moment", async () => {
        await forgetUsedStep(first.id);
        const [a, b] = [await login(first), await login(first)];
        const results = await Promise.all([a, b].map(l => call("/auth/mfa/verify", { challenge: l.data.challenge, recoveryCode: recovery[0] })));
        assert.equal(results.filter(r => r.status === 200).length, 1, results.map(r => r.text).join("\n"));
        const c = await login(first);
        assert.equal((await call("/auth/mfa/verify", { challenge: c.data.challenge, recoveryCode: recovery[0].toLowerCase() })).code, "MFA_CODE_INVALID");
    });

    it("fails closed when Redis cannot answer or the secret cannot be decrypted", async () => {
        await forgetUsedStep(first.id);
        const before = await prisma.refreshToken.count();
        const l = await login(first);
        const proto = store.prototype as any, original = proto.redis;
        proto.redis = () => { throw new Error("down"); };
        try {
            assert.equal((await call("/auth/login", { email: first.email, password: PASSWORD })).status, 503);
            assert.equal((await call("/auth/mfa/verify", { challenge: l.data.challenge, code: codeFor(first.id) })).status, 503);
        } finally { proto.redis = original; }
        const { secret } = await prisma.userMfa.findUnique({ where: { userId: first.id } });
        await prisma.userMfa.update({ where: { userId: first.id }, data: { secret: Buffer.alloc(64, 1).toString("base64") } });
        assert.equal((await call("/auth/mfa/verify", { challenge: l.data.challenge, code: codeFor(first.id) })).code, "MFA_UNAVAILABLE");
        await prisma.userMfa.update({ where: { userId: first.id }, data: { secret } });
        assert.equal(await prisma.refreshToken.count(), before);
    });

    it("enforcement: tokens and refresh rows without a current second factor are rejected", async () => {
        const claims = { sub: first.id, tid: null, mid: first.memberId, mcp: false };
        const now = Math.floor(Date.now() / 1000);
        for (const extra of [{}, { mfa: now, mfv: 2 }, { mfv: 1 }]) {
            assert.equal((await me(tokens.generateAccessToken({ ...claims, ...extra }))).status, 401, JSON.stringify(extra));
        }
        const school = { sub: first.id, tid: "school-x", mid: "m", mcp: false };
        for (const extra of [{ mfa: now, mfv: 1 }, { imp: first.id }, { imp: first.id, imv: 9 }]) {
            assert.equal((await me(tokens.generateAccessToken({ ...school, ...extra }))).status, 401, JSON.stringify(extra));
        }

        const session = await signIn(first);
        const rotated = await call("/auth/refresh", undefined, undefined, "POST").then(() =>
            fetch(`${base}/auth/refresh`, { method: "POST", headers: { cookie: `refreshToken=${session.refreshToken}` } }));
        assert.equal(rotated.status, 200);
        const next = ((await rotated.json()) as any).data.tokens;
        assert.equal(tokens.verifyAccessToken(next.accessToken).mfv, 1);

        // A password-only session from before this release: a refresh row with no proof.
        const legacy = await signIn(first);
        const tokenId = tokens.verifyRefreshToken(legacy.refreshToken).tokenId;
        await prisma.refreshToken.update({ where: { id: tokenId }, data: { mfaVerifiedAt: null, mfaVersion: null } });
        const refused = await fetch(`${base}/auth/refresh`, { method: "POST", headers: { cookie: `refreshToken=${legacy.refreshToken}` } });
        assert.equal(refused.status, 401);
        assert.ok((await prisma.refreshToken.findUnique({ where: { id: tokenId } })).revokedAt);

        const issue = (proof: any, schoolId: string | null = null) => container.createScope().resolve("authSessionService")
            .issue({ proof, userId: first.id, schoolId, membershipId: first.memberId, mustChangePassword: false, ip: "x", userAgent: null });
        await assert.rejects(issue(undefined), /Refusing/);
        await assert.rejects(issue({ kind: "school" }), /Refusing/);
        await assert.rejects(issue({ kind: "platform", verifiedAt: new Date(), version: 1 }, "school-x"), /Refusing/);
    });

    it("changing the password keeps the second-factor proof", async () => {
        const session = await signIn(first);
        const r = await call("/users/me/password", { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2`, confirmPassword: `${PASSWORD}-2` }, session.accessToken, "PUT");
        assert.equal(r.status, 200, r.text);
        assert.equal(tokens.verifyAccessToken(r.data.tokens.accessToken).mfv, 1);
        await prisma.user.update({ where: { id: first.id }, data: { passwordHash: await container.resolve("passwordService").hash(PASSWORD) } });
    });

    it("later administrators: a grant from an enrolled admin with a fresh code; never for oneself or an enrolled admin", async () => {
        const session = await signIn(first);
        const grantFor = async (target: string) => {
            await forgetUsedStep(first.id);
            return call(`/auth/mfa/admins/${target}/grant`, { code: codeFor(first.id) }, session.accessToken);
        };
        assert.equal((await grantFor(first.id)).code, "MFA_NOT_ELIGIBLE");
        assert.equal((await call(`/auth/mfa/admins/${second.id}/grant`, { code: "000000" }, session.accessToken)).status, 401);
        const issued = await grantFor(second.id);
        assert.equal(issued.status, 200, issued.text);
        const s = await enrol(second, issued.data.grant);
        assert.equal((await call("/auth/mfa/enrol/confirm", { challenge: s.challenge, code: codeFor(second.id) })).status, 200);
        assert.equal((await grantFor(second.id)).code, "MFA_NOT_ELIGIBLE");
    });

    it("administrator selector: GET /users and the grant keep their permissions; only platform operators are listed or eligible (#205)", async () => {
        const path = "/users?platformMember=true&isActive=true&sort=email&limit=100";
        const schoolAccount = await prisma.user.create({ data: { email: `school-${randomUUID().slice(0, 8)}@example.test`, passwordHash: "x", firstName: "School", lastName: "Account" } });
        const roleWith = async (keys: string[]) => {
            for (const key of keys) {
                await prisma.permissionDefinition.upsert({ where: { key }, update: {}, create: { key, realm: "PLATFORM", module: "users", introducedInVersion: 1, label: key } });
            }
            return (await prisma.platformRole.create({ data: { name: `limited-${randomUUID().slice(0, 8)}`, kind: "CUSTOM", permissions: { create: keys.map(permissionKey => ({ permissionKey })) } } })).id as string;
        };
        const setRole = async (id: string) => {
            await prisma.platformMemberRole.updateMany({ where: { memberId: second.memberId }, data: { roleId: id } });
            container.resolve("accessService").invalidate(second.memberId); // access is cached for a short time
        };
        const list = (token?: string) => call(path, undefined, token, "GET");
        const grant = async (token: string, target: string) => {
            await forgetUsedStep(second.id);
            return call(`/auth/mfa/admins/${target}/grant`, { code: codeFor(second.id) }, token);
        };

        assert.equal((await list()).status, 401);

        await setRole(await roleWith([]));
        let session = await signIn(second);
        assert.equal((await list(session.accessToken)).status, 403);
        assert.equal((await grant(session.accessToken, other.id)).status, 403);

        await setRole(await roleWith(["platform.users.view"]));
        session = await signIn(second);
        const listed = await list(session.accessToken);
        assert.equal(listed.status, 200, listed.text);
        const ids = (listed.data as { id: string }[]).map(u => u.id);
        assert.ok(ids.includes(other.id) && ids.includes(first.id));
        assert.ok(!ids.includes(schoolAccount.id), "a school account is not offered");
        assert.equal((await grant(session.accessToken, other.id)).status, 403, "viewing is not enough to issue a setup code");

        await setRole(roleId);
        session = await signIn(second);
        assert.equal((await grant(session.accessToken, schoolAccount.id)).code, "MFA_NOT_ELIGIBLE");
        assert.equal(await prisma.mfaEnrolmentGrant.count({ where: { userId: { in: [schoolAccount.id, other.id] } } }), 0);
        await prisma.user.delete({ where: { id: schoolAccount.id } });
    });

    it("reset: only for someone who enrolled; ends access at once, revokes sessions, audits, and allows re-enrolment", async () => {
        await assert.rejects(ops.resetMfa(prisma, { email: other.email, reason: "testing reset", operator }), /never set up MFA/);
        const session = await signIn(second);
        const impersonation = await prisma.refreshToken.create({ data: { userId: first.id, token: randomUUID(), familyId: randomUUID(), schoolId: "s", impersonatorId: second.id, impersonatorMfaVersion: 1, expiresAt: new Date(Date.now() + 60_000) } });
        assert.equal((await me(session.accessToken)).status, 200);

        const r = await ops.resetMfa(prisma, { email: second.email, reason: "lost phone", operator });
        assert.equal((await me(session.accessToken)).status, 401, "the unexpired access token must stop working");
        assert.equal((await fetch(`${base}/auth/refresh`, { method: "POST", headers: { cookie: `refreshToken=${session.refreshToken}` } })).status, 401);
        assert.ok((await prisma.refreshToken.findUnique({ where: { id: impersonation.id } })).revokedAt);
        assert.equal(await prisma.mfaRecoveryCode.count({ where: { userId: second.id } }), 0);
        const entry = await prisma.auditLog.findFirst({ where: { action: "auth.mfa_reset", entityId: second.id } });
        assert.equal(entry.metadata.reason, "lost phone");
        assert.ok(!JSON.stringify(entry).includes(r.grant));
        assert.equal((await login(second)).data.status, "MFA_ENROLMENT_REQUIRED");

        const s = await enrol(second, r.grant);
        const done = await call("/auth/mfa/enrol/confirm", { challenge: s.challenge, code: codeFor(second.id) });
        assert.equal(done.status, 200, done.text);
        assert.equal(tokens.verifyAccessToken(done.data.tokens.accessToken).mfv, 2);
        await assert.rejects(ops.resetMfa(prisma, { email: second.email, reason: "again soon", operator }), /less than 24 hours/);
        await ops.resetMfa(prisma, { email: second.email, reason: "again soon", operator, override24h: true });
    });

    it("cutover ends platform and impersonation sessions once, and leaves school sessions", async () => {
        const row = (o: object) => prisma.refreshToken.create({ data: { userId: first.id, token: randomUUID(), familyId: randomUUID(), expiresAt: new Date(Date.now() + 60_000), ...o } });
        const platform = await row({ schoolId: null }), acting = await row({ schoolId: "s", impersonatorId: first.id }), school = await row({ schoolId: "s" });
        assert.ok(await ops.cutoverSessions(prisma, operator) >= 2);
        const revoked = async (id: string) => Boolean((await prisma.refreshToken.findUnique({ where: { id } })).revokedAt);
        assert.deepEqual([await revoked(platform.id), await revoked(acting.id), await revoked(school.id)], [true, true, false]);
        await assert.rejects(ops.cutoverSessions(prisma, operator), /already been run/);
    });

    it("the server command needs a terminal and a retyped email, and prints the setup code only", async () => {
        const { runMfaCommand } = await import("../../src/cli/mfa");
        const lines: string[] = [];
        const io = (isTTY: boolean, answer: string) => ({ isTTY, ask: async () => answer, print: (l: string) => { lines.push(l); } });
        const args = ["reset", "--email", first.email, "--operator", "tester", "--reason", "lost the phone"];
        const sent: string[] = [];
        const notify = async (to: string) => { sent.push(to); throw new Error("mail down"); };
        assert.equal(await runMfaCommand(args, prisma, io(false, first.email), notify), 2);
        assert.equal(await runMfaCommand(args, prisma, io(true, "someone@else.test"), notify), 2);
        assert.equal(await runMfaCommand(["reset", "--email", "*", "--operator", "t", "--reason", "everyone"], prisma, io(true, "*"), notify), 2);
        assert.equal((await prisma.userMfa.findUnique({ where: { userId: first.id } })).mfaVersion, 1);
        assert.equal(await runMfaCommand(args, prisma, io(true, first.email), notify), 0, lines.join("\n"));
        assert.ok(sent.length >= 2, "every platform administrator is told");
        assert.equal((await prisma.userMfa.findUnique({ where: { userId: first.id } })).mfaVersion, 2, "a failed email does not undo the reset");
        const state = JSON.stringify(await prisma.mfaEnrolmentGrant.findMany());
        const printed = lines.join("\n").match(/[0-9A-F]{5}(-[0-9A-F]{5}){3}/)![0];
        assert.ok(!state.includes(printed) && !lines.join("\n").includes(secrets[first.id]));
    });
});

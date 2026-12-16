/* R4.1.2A regression: the CURRENT accept endpoint's behaviour is unchanged by the new invite state.
   The real AcceptInviteUseCase runs against the real invite and user repositories on real PostgreSQL; only the tenant, session,
   mail and audit collaborators are fakes (R4.1.2A does not rewire the endpoint, so this is exactly what production runs). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R4.1.2A legacy-accept regression test must not be skipped there");
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

import type { InviteWorld } from "../helpers/invite-world";

const codeOf = (e: unknown) => (e as { code?: string }).code;

describe("R4.1.2A: the existing accept flow is unchanged (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: InviteWorld;
    let AcceptInviteUseCase: typeof import("../../src/modules/auth/usecases/accept-invite.usecase").AcceptInviteUseCase;
    let ManageInvitesUseCase: typeof import("../../src/modules/auth/usecases/manage-invites.usecase").ManageInvitesUseCase;
    let InviteService: typeof import("../../src/modules/auth/services/invite.service").InviteService;
    let TokenHashService: typeof import("../../src/modules/auth/services/token-hash.service").TokenHashService;
    let UserMapper: typeof import("../../src/modules/auth/mappers/user.mapper").UserMapper;
    let PasswordService: typeof import("../../src/shared/services/password.service").PasswordService;

    before(async () => {
        w = await (await import("../helpers/invite-world")).buildInviteWorld();
        ({ AcceptInviteUseCase } = await import("../../src/modules/auth/usecases/accept-invite.usecase"));
        ({ ManageInvitesUseCase } = await import("../../src/modules/auth/usecases/manage-invites.usecase"));
        ({ InviteService } = await import("../../src/modules/auth/services/invite.service"));
        ({ TokenHashService } = await import("../../src/modules/auth/services/token-hash.service"));
        ({ UserMapper } = await import("../../src/modules/auth/mappers/user.mapper"));
        ({ PasswordService } = await import("../../src/shared/services/password.service"));
    });
    after(async () => { await w?.cleanup(); });

    /** The accept use case with real invite/user persistence and fake tenant/session/mail/audit collaborators. */
    function build(opts: { failMembership?: boolean } = {}) {
        const calls: string[] = [];
        const hasher = new TokenHashService();
        const membershipService: any = {
            getRole: async () => ({ id: "role-1", sourceTemplateKey: null }), getDefaultRoleForPersona: async () => ({ id: "role-1", sourceTemplateKey: null }),
            findByUserPersona: async () => null, getStaffContact: async () => null,
            linkPersonaEntity: async () => { calls.push("link"); return "entity-1"; },
            createMembership: async () => { calls.push("membership"); if (opts.failMembership) throw new Error("injected: tenant write failed"); return { id: "m-1" }; },
            ensureUserSchool: async () => { calls.push("userSchool"); },
        };
        const realInviteService = new InviteService({ prismaClient: w.prisma, inviteRepository: w.invites, tokenHashService: hasher, authMessageService: {} as any, membershipService, urlService: {} as any });
        const inviteService: any = { loadUsable: (t: string, s: string) => realInviteService.loadUsable(t, s), getSchool: async () => ({ id: "s", name: "School", subdomain: "s", customDomain: null, customDomainVerifiedAt: null }) };
        const uc = new AcceptInviteUseCase({
            inviteRepository: w.invites, userRepository: w.users, passwordService: new PasswordService(), userMapper: new UserMapper(),
            inviteService, membershipService, authPolicyService: { assertPasswordAllowed: async () => {} } as any,
            authSessionService: { issue: async () => { calls.push("session"); return { accessToken: "a", refreshToken: "r" }; } } as any,
            loginAttemptService: w.loginAttemptService, authMessageService: { sendEmailSafely: () => { calls.push("welcome"); } } as any,
            authAuditService: { record: async () => { calls.push("audit"); } } as any, urlService: { schoolUrl: () => "https://s.example.test" } as any,
        });
        return { uc, calls, hasher };
    }
    const rawInvite = async (label: string, hasher: any, email?: string) => {
        const raw = `raw-${w.tag}-${label}`; const inv = await w.makeInvite(label, email ? { email } : {});
        await w.prisma.invite.update({ where: { id: inv.id }, data: { token: hasher.hashToken(raw) } });
        return { raw, inv };
    };
    const dto = (token: string, over: object = {}) => ({ token, password: w.PW, confirmPassword: w.PW, firstName: "Ada", lastName: "Obi", ...over }) as any;
    const meta = () => ({ ip: w.ip(), userAgent: "test" });

    it("new person: account created verified, invite ends accepted AND COMPLETED, every step runs in the same order", async () => {
        const { uc, calls, hasher } = build(); const { raw, inv } = await rawInvite("l-new", hasher);
        const m = meta(); w.track(inv.email, m.ip);
        const res = await uc.execute(dto(raw), inv.schoolId, m);
        assert.equal(res.status, "AUTHENTICATED");
        assert.deepEqual(calls, ["link", "membership", "userSchool", "session", "welcome", "audit"]);
        const user = (await w.userRows(inv.email))[0];
        assert.deepEqual([user.isEmailVerified, user.isActive], [true, true], "legacy behaviour: new accounts are created verified");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.accepted, row.phase, row.acceptedUserId, row.claimToken], [true, "COMPLETED", null, null]);
        assert.ok(row.acceptedAt && row.completedAt);
        await assert.rejects(async () => uc.execute(dto(raw), inv.schoolId, meta()), (e: unknown) => codeOf(e) === "INVITE_ALREADY_USED");
    });

    it("existing person: proves the password, is verified as before, no second account", async () => {
        const u = await w.makeUser("l-existing", { isEmailVerified: false });
        const { uc, hasher } = build(); const { raw, inv } = await rawInvite("l-existing-inv", hasher, u.email);
        const m = meta(); w.track(u.email, m.ip);
        await uc.execute(dto(raw, { password: u.password }), inv.schoolId, m);
        assert.equal((await w.userRows(u.email)).length, 1);
        assert.equal((await w.prisma.user.findUniqueOrThrow({ where: { id: u.id } })).isEmailVerified, true);
        assert.deepEqual([(await w.invite(inv.id)).accepted, (await w.invite(inv.id)).phase], [true, "COMPLETED"]);
    });

    it("a failure after the claim restores the invite (PENDING, not accepted) and removes the user it created; a retry then succeeds", async () => {
        const failing = build({ failMembership: true }); const { raw, inv } = await rawInvite("l-fail", failing.hasher);
        const m = meta(); w.track(inv.email, m.ip);
        await assert.rejects(() => failing.uc.execute(dto(raw), inv.schoolId, m), /injected: tenant write failed/);
        const row = await w.invite(inv.id);
        assert.deepEqual([row.accepted, row.acceptedAt, row.phase, row.completedAt], [false, null, "PENDING", null]);
        assert.equal((await w.userRows(inv.email)).length, 0, "legacy compensation still removes the created user");
        const ok = build(); const res = await ok.uc.execute(dto(raw), inv.schoolId, meta());
        assert.equal(res.status, "AUTHENTICATED");
        assert.equal((await w.userRows(inv.email)).length, 1);
    });

    it("two simultaneous accepts of one invite: one succeeds, one is told it is used, one account", async () => {
        const { uc, hasher } = build(); const { raw, inv } = await rawInvite("l-double", hasher);
        const m = meta(); w.track(inv.email, m.ip);
        const out = await Promise.allSettled([uc.execute(dto(raw), inv.schoolId, m), uc.execute(dto(raw), inv.schoolId, m)]);
        assert.equal(out.filter(o => o.status === "fulfilled").length, 1);
        const lost = out.find(o => o.status === "rejected") as PromiseRejectedResult;
        assert.equal(codeOf(lost.reason), "INVITE_ALREADY_USED");
        assert.equal((await w.userRows(inv.email)).length, 1);
        assert.equal((await w.invite(inv.id)).phase, "COMPLETED");
    });

    it("the legacy endpoint cannot accept an invite the durable protocol is holding, and creates nothing", async () => {
        const { uc, calls, hasher } = build(); const { raw, inv } = await rawInvite("l-held", hasher);
        const handle = (await w.claims.claim(inv.id))!; assert.ok(handle);
        await assert.rejects(() => uc.execute(dto(raw), inv.schoolId, meta()), (e: unknown) => codeOf(e) === "INVITE_ALREADY_USED");
        assert.equal((await w.userRows(inv.email)).length, 0);
        assert.deepEqual(calls, [], "no tenant write, session, mail or audit happened");
        const row = await w.invite(inv.id);
        assert.deepEqual([row.phase, row.claimToken, row.accepted], ["CLAIMED", handle.claimToken, false], "the durable claim is untouched");
    });

    it("an invite the durable protocol completed is reported as used, never claimable again", async () => {
        const { uc, hasher } = build(); const { raw, inv } = await rawInvite("l-completed", hasher); const u = await w.makeUser("l-completed-user");
        await w.prisma.$executeRaw`UPDATE "Invite" SET "accepted" = true, "acceptedAt" = now(), "phase" = 'COMPLETED'::"InvitePhase", "completedAt" = now(), "acceptedUserId" = ${u.id} WHERE "id" = ${inv.id}`;
        await assert.rejects(() => uc.execute(dto(raw), inv.schoolId, meta()), (e: unknown) => codeOf(e) === "INVITE_ALREADY_USED");
    });

    it("resend rotates the token of a pending invite, but not one that is being accepted (no mail, token unchanged)", async () => {
        const sent: string[] = [];
        const hasher = new TokenHashService();
        const manage = new ManageInvitesUseCase({
            inviteRepository: w.invites, tokenService: { generateInviteToken: () => "fresh-raw-token" } as any,
            inviteService: { expiresAt: () => new Date(Date.now() + 1e6), hash: (t: string) => hasher.hashToken(t), getSchool: async () => ({}), deliver: async (i: any) => { sent.push(i.id); } } as any,
            authAuditService: { record: async () => {} } as any,
        });
        const actor = { userId: w.sender.id, membershipId: "m" } as any;
        const plain = await w.makeInvite("l-resend-plain");
        const r = await manage.resend(plain.id, plain.schoolId, actor, meta());
        assert.ok(r.expiresAt); assert.equal((await w.invite(plain.id)).token, hasher.hashToken("fresh-raw-token")); assert.deepEqual(sent, [plain.id]);

        const held = await w.makeInvite("l-resend-held"); await w.claims.claim(held.id);
        await assert.rejects(() => manage.resend(held.id, held.schoolId, actor, meta()), (e: unknown) => codeOf(e) === "INVITE_ALREADY_USED");
        assert.equal((await w.invite(held.id)).token, held.token, "token not rotated");
        assert.deepEqual(sent, [plain.id], "no e-mail for the in-flight invite");
    });

    it("the admin 'pending' list never exposes the claim token or any recovery field", async () => {
        const manage = new ManageInvitesUseCase({ inviteRepository: w.invites, tokenService: {} as any, inviteService: { roleLabel: async () => "staff" } as any, authAuditService: {} as any });
        const inv = await w.makeInvite("l-list");
        const list = await manage.list(inv.schoolId);
        const item = list.find(i => i.id === inv.id)!; assert.ok(item);
        assert.deepEqual(Object.keys(item).sort(), ["createdAt", "email", "expiresAt", "id", "persona", "roleId", "roleName", "sentById"]);
    });
});

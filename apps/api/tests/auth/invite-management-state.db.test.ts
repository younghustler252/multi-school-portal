/* R4.1.2A regression: resend and the admin list against the invite state. Accepting is covered by invite-accept-endpoint.db.test.ts (R4.1.2G). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R4.1.2A invite-management regression test must not be skipped there");
process.env.PGOPTIONS = "-c timezone=Pacific/Auckland";

import type { InviteWorld } from "../helpers/invite-world";

const codeOf = (e: unknown) => (e as { code?: string }).code;

describe("R4.1.2A: invite management respects acceptance state (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: InviteWorld;
    let ManageInvitesUseCase: typeof import("../../src/modules/auth/usecases/manage-invites.usecase").ManageInvitesUseCase;
    let InviteService: typeof import("../../src/modules/auth/services/invite.service").InviteService;
    let TokenHashService: typeof import("../../src/modules/auth/services/token-hash.service").TokenHashService;

    before(async () => {
        w = await (await import("../helpers/invite-world")).buildInviteWorld();
        ({ ManageInvitesUseCase } = await import("../../src/modules/auth/usecases/manage-invites.usecase"));
        ({ InviteService } = await import("../../src/modules/auth/services/invite.service"));
        ({ TokenHashService } = await import("../../src/modules/auth/services/token-hash.service"));
    });
    after(async () => { await w?.cleanup(); });

    const meta = () => ({ ip: w.ip(), userAgent: "test" });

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

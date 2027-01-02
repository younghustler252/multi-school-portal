/* R4.1.2B: pure checks (no database): identifier safety, provisional constants, error codes, and the "P3 does not do P4/P5/P6" exclusions. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { inviteMembershipId, inviteAcceptedAuditKey, NAMESPACE_INVITE_MEMBERSHIP } from "../../src/modules/auth/domain/invite-recovery.ids";
import { auditEventId } from "../../src/modules/audit/services/audit.service";
import * as K from "../../src/modules/auth/domain/invite-recovery.constants";
import { authErrors } from "../../src/modules/auth/domain/auth.errors";
import { AuthCodes } from "../../src/modules/auth/domain/auth.enums";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-([89ab])[0-9a-f]{3}-[0-9a-f]{12}$/;

describe("deterministic Membership id (namespace and collision safety)", () => {
    it("is a version-5 UUID, stable, and different per invite", () => {
        const id = randomUUID();
        const a = inviteMembershipId(id);
        const m = UUID.exec(a)!;
        assert.equal(m[1], "5"); assert.match(m[2], /[89ab]/);
        assert.equal(inviteMembershipId(id), a);
        const ids = new Set(Array.from({ length: 5000 }, () => inviteMembershipId(randomUUID())));
        assert.equal(ids.size, 5000);
    });
    it("can never equal a default Membership id (Prisma @default(uuid()) is version 4) nor the audit event id of the same invite", () => {
        for (let i = 0; i < 2000; i++) assert.equal(UUID.exec(randomUUID())![1], "4");
        const inv = randomUUID();
        assert.notEqual(inviteMembershipId(inv), auditEventId(inviteAcceptedAuditKey(inv)));
    });
    it("the namespace is pinned: changing it would orphan every committed Membership", () => {
        assert.equal(NAMESPACE_INVITE_MEMBERSHIP, "6f0d8c1e-3b7a-4c52-9e41-5a2d7b9f1c63");
        assert.equal(inviteMembershipId("00000000-0000-4000-8000-000000000001"), inviteMembershipId("00000000-0000-4000-8000-000000000001"));
    });
    it("the audit key is the documented one", () => { assert.equal(inviteAcceptedAuditKey("abc"), "invite-accepted:abc"); });
});

describe("provisional P3 constants", () => {
    it("a freshly renewed lease satisfies the safe-start rule with room to spare", () => {
        assert.ok(K.INVITE_P3_MIN_REMAINING_SECONDS * 1000 >= K.INVITE_P3_TX_TIMEOUT_MS + K.INVITE_P3_SAFETY_MARGIN_SECONDS * 1000);
        assert.ok(K.INVITE_P3_MIN_REMAINING_SECONDS < K.INVITE_CLAIM_LEASE_SECONDS);
    });
});

describe("P3 error codes", () => {
    it("are distinct, coded, 409 and non-retryable wording-free of internals", () => {
        const errs = [authErrors.personaLinkedElsewhere(), authErrors.personaInactive(), authErrors.acceptMembershipConflict()];
        assert.deepEqual(errs.map(e => e.code), [AuthCodes.PERSONA_LINKED_ELSEWHERE, AuthCodes.PERSONA_INACTIVE, AuthCodes.ACCEPT_MEMBERSHIP_CONFLICT]);
        for (const e of errs) { assert.equal(e.statusCode, 409); assert.doesNotMatch(e.message, /token|membership id|uuid/i); }
    });
});

describe("P3 stays inside its slice", () => {
    const src = readFileSync(new URL("../../src/modules/auth/services/invite-tenant-acceptance.service.ts", import.meta.url), "utf8")
        .split("\n").filter(l => !/^\s*(\/\/|\/\*|\*|\|)/.test(l)).join("\n");
    for (const [what, re] of [
        ["UserSchool (P4)", /userSchool/i], ["email verification (P4)", /isEmailVerified|emailVerifiedAt/], ["invite completion (P4)", /COMPLETED|acceptedAt|completedAt/],
        ["sessions / tokens (P5)", /RefreshToken|authSessionService|sign(Access|Refresh)|jwt/i], ["welcome mail (P6)", /sendEmail|authMessageService|mailService/],
        ["deleting users", /user\.delete|deleteById/], ["a public transaction", /prisma\.\$transaction/],
    ] as const) it(`does not touch ${what}`, () => assert.doesNotMatch(src, re));
    it("is not wired to the accept endpoint (dormant): no use case imports it", () => {
        const uc = readFileSync(new URL("../../src/modules/auth/usecases/accept-invite.usecase.ts", import.meta.url), "utf8");
        assert.doesNotMatch(uc, /tenant-acceptance|inviteTenantAcceptance/i);
    });
});

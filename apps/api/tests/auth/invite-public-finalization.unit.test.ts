/* R4.1.2C: pure checks (no database): provisional constants, receipt provenance registry, and the "P4 stays inside its slice" exclusions. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as K from "../../src/modules/auth/domain/invite-recovery.constants";
import { issueTenantReceipt, isIssuedTenantReceipt } from "../../src/modules/auth/services/tenant-receipt";

const read = (p: string) => readFileSync(new URL("../../" + p, import.meta.url), "utf8");
const code = (s: string) => s.split("\n").filter(l => !/^\s*(\/\/|\/\*|\*|\|)/.test(l)).join("\n");

describe("provisional P4 constants", () => {
    it("a renewed lease satisfies the safe-start rule with room to spare, and the rule covers timeout + pool wait + margin", () => {
        assert.equal(K.INVITE_P4_MIN_REMAINING_SECONDS, Math.ceil((K.INVITE_P4_TX_TIMEOUT_MS + K.INVITE_P4_TX_MAX_WAIT_MS) / 1000) + K.INVITE_P4_SAFETY_MARGIN_SECONDS);
        assert.ok(K.INVITE_P4_MIN_REMAINING_SECONDS < K.INVITE_CLAIM_LEASE_SECONDS);
        assert.ok(K.INVITE_P4_TX_TIMEOUT_MS > 0 && K.INVITE_P4_TX_MAX_WAIT_MS > 0);
    });
});

describe("P3 receipt registry", () => {
    const sample = { membershipId: "m", personaEntityId: "e", invitePersonaEntityId: "e" as string | null, userId: "u", alreadyCommitted: false };
    it("accepts only objects it stamped, and stamps frozen copies", () => {
        const r = issueTenantReceipt(sample);
        assert.equal(isIssuedTenantReceipt(r), true);
        assert.equal(Object.isFrozen(r), true);
        assert.notEqual(r, sample as any);
        assert.equal(isIssuedTenantReceipt(sample), false);
        assert.equal(isIssuedTenantReceipt({ ...r }), false);
        for (const bad of [null, undefined, 0, "x", [], {}]) assert.equal(isIssuedTenantReceipt(bad), false);
    });
    it("a receipt cannot be forged by mutating a stamped one", () => {
        const r = issueTenantReceipt(sample);
        try { (r as any).userId = "other"; } catch { /* strict mode throws */ }
        assert.equal(r.userId, "u");
    });
});

describe("P4 lease predicates use an advancing database clock (follow-up)", () => {
    const lines = code(read("src/modules/auth/services/invite-public-finalization.service.ts")).split("\n");
    it("every comparison with claimExpiresAt uses clock_timestamp(); none uses now() or CURRENT_TIMESTAMP", () => {
        const lease = lines.filter(l => /claimExpiresAt/.test(l));
        assert.equal(lease.length, 3, "locked read, final conditional update, post-failure re-read");
        for (const l of lease) { assert.match(l, /timezone\('UTC', clock_timestamp\(\)\)/); assert.doesNotMatch(l, /\bnow\(\)|CURRENT_TIMESTAMP/i); }
    });
    it("now() survives only in the acceptedAt/completedAt pair, which must be one identical instant", () => {
        const withNow = lines.filter(l => /\bnow\(\)/.test(l));
        assert.equal(withNow.length, 1);
        assert.match(withNow[0], /"acceptedAt" = timezone\('UTC', now\(\)\), "completedAt" = timezone\('UTC', now\(\)\)/);
        assert.doesNotMatch(lines.join("\n"), /CURRENT_TIMESTAMP|transaction_timestamp/i);
    });
});

describe("P4 stays inside its slice", () => {
    const src = code(read("src/modules/auth/services/invite-public-finalization.service.ts"));
    for (const [what, re] of [
        ["sessions / tokens (P5)", /RefreshToken|authSessionService|sign(Access|Refresh)|jwt/i], ["welcome mail (P6)", /sendEmail|authMessageService|mailService/],
        ["the tenant database", /getTenantClient|withTenantTransaction|tenantPoolManager|\.membership\b|membershipService/], ["password fields", /passwordHash|passwordChangedAt/],
        ["deleting users or invites", /\.delete\(|deleteMany|deleteById/], ["sweeping", /sweep/i],
    ] as const) it(`does not touch ${what}`, () => assert.doesNotMatch(src, re));
    it("writes only the User verification fields", () => {
        const updates = [...src.matchAll(/tx\.user\.update\(\{ where: \{[^}]*\}, data: \{([^}]*)\}/g)].map(m => m[1].trim());
        assert.deepEqual(updates, ["isEmailVerified: true, emailVerifiedAt: user.emailVerifiedAt ?? new Date()"]);
    });
    it("is called only through the accept use case (R4.1.2G); the container registers it", () => {
        for (const f of ["src/modules/auth/usecases/accept-invite.usecase.ts"]) assert.match(read(f), /invitePublicFinalizationService\.execute/);
        const container = read("src/modules/auth/auth.container.ts");
        assert.match(container, /invitePublicFinalizationService:\s*asClass\(InvitePublicFinalizationService\)/);
    });
    it("P3 stamps every result it returns (the only producer of receipts)", () => {
        const p3 = read("src/modules/auth/services/invite-tenant-acceptance.service.ts");
        assert.match(p3, /issueTenantReceipt\(await withTenantTransaction/);
    });
});

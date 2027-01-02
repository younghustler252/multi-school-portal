/* R4.1.2D: pure checks (no database): winner-authority registry, provisional constants, and the "P5 stays inside its slice" exclusions. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { issueFinalizationResult, isIssuedFinalizationResult, winnerAuthorityOf } from "../../src/modules/auth/services/finalization-authority";
import * as K from "../../src/modules/auth/domain/invite-recovery.constants";

const read = (p: string) => readFileSync(new URL("../../" + p, import.meta.url), "utf8");
const code = (s: string) => s.split("\n").filter(l => !/^\s*(\/\/|\/\*|\*|\|)/.test(l)).join("\n");
const A = { inviteId: "i", claimToken: "t", userId: "u", schoolId: "s", membershipId: "m" };
const base = { userId: "u", membershipId: "m", personaEntityId: "e" };

describe("winner authority registry", () => {
    it("only the object returned for the winner carries authority, and it is frozen", () => {
        const win = issueFinalizationResult({ ...base, completedByThisCall: true, alreadyCompleted: false }, A);
        const follower = issueFinalizationResult({ ...base, completedByThisCall: false, alreadyCompleted: true }, null);
        assert.deepEqual(winnerAuthorityOf(win), A);
        assert.equal(winnerAuthorityOf(follower), null);
        assert.equal(isIssuedFinalizationResult(follower), true, "followers are genuine results too, just without authority");
        assert.equal(Object.isFrozen(win), true); assert.equal(Object.isFrozen(winnerAuthorityOf(win)), true);
    });
    it("copies, literals, prototype children and primitives have none", () => {
        const win = issueFinalizationResult({ ...base, completedByThisCall: true, alreadyCompleted: false }, A);
        for (const bad of [{ ...win }, Object.create(win), { ...base, completedByThisCall: true, alreadyCompleted: false }, null, undefined, 0, "x", []]) assert.equal(winnerAuthorityOf(bad), null);
    });
    it("a flipped flag cannot be written onto a result, and the authority cannot be changed", () => {
        const follower = issueFinalizationResult({ ...base, completedByThisCall: false, alreadyCompleted: true }, null);
        try { (follower as any).completedByThisCall = true; } catch { /* strict mode throws */ }
        assert.equal(follower.completedByThisCall, false);
        const win = issueFinalizationResult({ ...base, completedByThisCall: true, alreadyCompleted: false }, A);
        try { (winnerAuthorityOf(win) as any).userId = "attacker"; } catch { /* strict mode throws */ }
        assert.equal(winnerAuthorityOf(win)!.userId, "u");
    });
    it("a winner without authority is a programming error", () => {
        assert.throws(() => issueFinalizationResult({ ...base, completedByThisCall: true, alreadyCompleted: false }, null), /authority/);
    });
    it("the authority is not readable from the result object", () => {
        const win = issueFinalizationResult({ ...base, completedByThisCall: true, alreadyCompleted: false }, A);
        assert.equal(JSON.stringify(win).includes("claimToken"), false);
        assert.equal(Object.getOwnPropertySymbols(win).length, 0);
    });
});

describe("P5 lease checks use an advancing database clock (review finding)", () => {
    const raw = read("src/modules/auth/services/invite-session-issuance.service.ts");
    const sql = raw.split("\n").filter(l => !/^\s*(\/\/|\/\*|\*|\|)/.test(l)).join("\n");
    it("every lease predicate is clock_timestamp(); now() and CURRENT_TIMESTAMP never appear in executable code", () => {
        assert.equal([...sql.matchAll(/timezone\('UTC', clock_timestamp\(\)\)/g)].length, 2, "both fences");
        assert.doesNotMatch(sql, /\bnow\(\)|CURRENT_TIMESTAMP|current_timestamp|transaction_timestamp/);
    });
});

describe("P5 terminal error contract", () => {
    it("SESSION_AUTHORITY_LOST is a distinct, operational 409 that points to sign-in and never to retrying the invitation", async () => {
        const { authErrors } = await import("../../src/modules/auth/domain/auth.errors");
        const { AuthCodes } = await import("../../src/modules/auth/domain/auth.enums");
        const e = authErrors.sessionAuthorityLost();
        assert.equal(e.code, AuthCodes.SESSION_AUTHORITY_LOST); assert.equal(e.statusCode, 409); assert.equal(e.isOperational, true);
        assert.notEqual(e.code, authErrors.acceptInProgress().code); assert.notEqual(e.code, authErrors.sessionAlreadyIssued().code);
        assert.match(e.message, /sign in/i); assert.match(e.message, /administrator/i);
        assert.doesNotMatch(e.message, /retry|try again|accept|invit|token/i);
    });
    it("P5 never throws the retry code", () => {
        assert.doesNotMatch(sqlOf(), /acceptInProgress/);
    });
});
function sqlOf() { return read("src/modules/auth/services/invite-session-issuance.service.ts").split("\n").filter(l => !/^\s*(\/\/|\/\*|\*|\|)/.test(l)).join("\n"); }

describe("P5 constants", () => { it("are positive and provisional", () => { assert.ok(K.INVITE_P5_TX_TIMEOUT_MS > 0 && K.INVITE_P5_TX_MAX_WAIT_MS > 0); }); });

describe("P5 stays inside its slice", () => {
    const src = code(read("src/modules/auth/services/invite-session-issuance.service.ts"));
    for (const [what, re] of [
        ["welcome mail / outbox (P6)", /sendEmail|authMessageService|mailService|outbox/i], ["the tenant database", /getTenantClient|withTenantTransaction|tenantPoolManager|\.membership\b/],
        ["passwords", /passwordHash|passwordChangedAt|passwordService/], ["UserSchool or roles", /userSchool|schoolRole|membershipRole/],
        ["email verification writes", /isEmailVerified:\s*true|emailVerifiedAt:/], ["Invite writes", /UPDATE "Invite"|invite\.update|invite\.delete/],
        ["its own token or JWT code", /jwt\.sign|createHmac|randomBytes/], ["sweeping / retry loops", /sweep|setTimeout|while\s*\(|for\s*\(.*attempt/i],
        ["an in-memory lock", /new Map\(|Mutex|Semaphore|inFlight/],
    ] as const) it(`does not touch ${what}`, () => assert.doesNotMatch(src, re));
    it("issues sessions only through AuthSessionService.issue (the existing mechanism)", () => {
        assert.equal([...src.matchAll(/this\.sessions\.issue\(/g)].length, 1);
        assert.doesNotMatch(src, /refreshToken\.create|refreshTokenRepository/);
    });
    it("is dormant: no use case, controller or route references P5; the container registers it", () => {
        assert.doesNotMatch(read("src/modules/auth/usecases/accept-invite.usecase.ts"), /session-issuance|inviteSessionIssuance/i);
        assert.match(read("src/modules/auth/auth.container.ts"), /inviteSessionIssuanceService:\s*asClass\(InviteSessionIssuanceService\)/);
    });
    it("P2, P3 and P4 never import the session service (they cannot mint sessions)", () => {
        for (const f of ["invite-claim", "invite-user-resolution", "invite-tenant-acceptance", "invite-public-finalization"]) {
            assert.doesNotMatch(code(read(`src/modules/auth/services/${f}.service.ts`)), /auth-session|authSessionService|refreshToken|RefreshToken/, f);
        }
    });
    it("P4 hands out authority only through the registry, and only after its transaction resolved", () => {
        const p4 = read("src/modules/auth/services/invite-public-finalization.service.ts");
        assert.match(p4, /issueFinalizationResult\(result, result\.completedByThisCall/);
    });
});

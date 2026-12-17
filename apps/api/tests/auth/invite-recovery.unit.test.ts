/* R4.1.2A: pure unit tests (no database). The unique-violation classifier, the claim service's token handling and error path,
   argument validation in the repository, and the stable error codes the client will switch on. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { isUniqueViolationOn } from "../../src/modules/auth/services/invite-user-resolution.service";
import { InviteClaimService } from "../../src/modules/auth/services/invite-claim.service";
import { InviteRepositoryImpl } from "../../src/modules/auth/repositories/invite.repository.impl";
import { authErrors } from "../../src/modules/auth/domain/auth.errors";
import { AuthCodes } from "../../src/modules/auth/domain/auth.enums";

const p2002 = (meta: unknown) => Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta });

describe("isUniqueViolationOn", () => {
    it("matches the column in every shape Prisma reports", () => {
        assert.equal(isUniqueViolationOn(p2002({ target: ["email"] }), "email"), true);
        assert.equal(isUniqueViolationOn(p2002({ target: "User_email_key" }), "email", "User_email_key"), true);
        assert.equal(isUniqueViolationOn(p2002({ driverAdapterError: { cause: { kind: "UniqueConstraintViolation", constraint: { fields: ["email"] } } } }), "email"), true);
        assert.equal(isUniqueViolationOn(p2002({ driverAdapterError: { cause: { constraint: { index: "User_email_key" } } } }), "email", "User_email_key"), true);
    });
    it("does not match another column, another error code, or a non-Prisma error", () => {
        assert.equal(isUniqueViolationOn(p2002({ target: ["id"] }), "email", "User_email_key"), false);
        assert.equal(isUniqueViolationOn(p2002({ target: ["emailVerifiedAt"] }), "email"), false, "a longer name containing 'email' is not 'email'");
        assert.equal(isUniqueViolationOn(p2002({}), "email", "User_email_key"), false, "no information: do not guess");
        assert.equal(isUniqueViolationOn(Object.assign(new Error("x"), { code: "P2003", meta: { target: ["email"] } }), "email"), false);
        for (const v of [null, undefined, "P2002", 42, new Error("plain")]) assert.equal(isUniqueViolationOn(v, "email", "User_email_key"), false);
    });
});

describe("InviteClaimService", () => {
    const row = (token: string) => ({ id: "i1", phase: "CLAIMED" as const, claimToken: token, claimedAt: new Date(), claimExpiresAt: new Date(), claimAttempts: 1, acceptedUserId: null });

    it("generates a fresh 256-bit token per claim and hands the handle back", async () => {
        const seen: string[] = [];
        const repo: any = { claimForAcceptance: async (_id: string, token: string, lease: number) => { seen.push(token); assert.equal(lease, 60); return row(token); } };
        const s = new InviteClaimService({ inviteRepository: repo });
        const a = (await s.claim("i1"))!; const b = (await s.claim("i1"))!;
        assert.match(a.claimToken, /^[0-9a-f]{64}$/);
        assert.notEqual(a.claimToken, b.claimToken);
        assert.deepEqual(seen, [a.claimToken, b.claimToken]);
    });
    it("returns null when the repository says the invite is not claimable", async () => {
        assert.equal(await new InviteClaimService({ inviteRepository: { claimForAcceptance: async () => null } as any }).claim("i1"), null);
    });
    it("release only forwards a clean machine code as the reason", async () => {
        const reasons: unknown[] = [];
        const s = new InviteClaimService({ inviteRepository: { releaseClaim: async (_i: string, _t: string, r: unknown) => { reasons.push(r); return true; } } as any });
        const h = { inviteId: "i1", claimToken: "t", phase: "CLAIMED" as const, claimExpiresAt: new Date(), claimAttempts: 1, acceptedUserId: null };
        await s.release(h, "ACCOUNT_EXISTS_SIGN_IN_REQUIRED"); await s.release(h, "has spaces"); await s.release(h);
        assert.deepEqual(reasons, ["ACCOUNT_EXISTS_SIGN_IN_REQUIRED", null, null]);
    });
    it("releaseQuietly never throws, and scrubs the claim token even when a database error message echoes it", async () => {
        const logged: string[] = []; const orig = console.error; console.error = (...a: unknown[]) => { logged.push(a.join(" ")); };
        try {
            const s = new InviteClaimService({ inviteRepository: { releaseClaim: async () => { throw new Error('db down: UPDATE "Invite" ... "claimToken" = SECRET-TOKEN-VALUE'); } } as any });
            await s.releaseQuietly({ inviteId: "i1", claimToken: "SECRET-TOKEN-VALUE", phase: "CLAIMED", claimExpiresAt: new Date(), claimAttempts: 1, acceptedUserId: null }, "X");
        } finally { console.error = orig; }
        assert.equal(logged.length, 1); assert.match(logged[0], /db down/); assert.match(logged[0], /\[redacted\]/); assert.doesNotMatch(logged[0], /SECRET-TOKEN-VALUE/);
    });
    it("a claim handle never shows its token through JSON, util.inspect, console.log or string templates", async () => {
        const token = "t0k3n".repeat(8);
        const s = new InviteClaimService({ inviteRepository: { claimForAcceptance: async (_i: string, _t: string) => ({ ...row("x"), claimToken: token }) } as any });
        const h = (await s.claim("i1"))!;
        assert.equal(h.claimToken, token, "the owner can still read it for the fenced writes");
        for (const shown of [JSON.stringify(h), inspect(h), inspect({ nested: { h } }, { depth: 5 }), `${JSON.stringify({ claim: h })}`])
            assert.doesNotMatch(shown, new RegExp(token), shown);
        assert.match(JSON.stringify(h), /\[redacted\]/);
        assert.equal(JSON.parse(JSON.stringify(h)).inviteId, "i1", "the non-secret fields are still serialised");
    });
});

describe("InviteClaimService.ownsUserReady", () => {
    const handle = (over: object = {}) => ({ inviteId: "i1", claimToken: "tok", phase: "USER_READY" as const, claimExpiresAt: new Date(), claimAttempts: 1, acceptedUserId: "u1", ...over });
    it("asks the database with the handle's exact invite, token and user, and returns its answer", async () => {
        const seen: unknown[][] = [];
        const s = new InviteClaimService({ inviteRepository: { verifyUserReadyOwnership: async (...a: unknown[]) => { seen.push(a); return a[1] === "tok"; } } as any });
        assert.equal(await s.ownsUserReady(handle()), true);
        assert.equal(await s.ownsUserReady(handle({ claimToken: "stale" })), false);
        assert.deepEqual(seen[0], ["i1", "tok", "u1"]);
    });
    it("a handle with no recorded user can never own a USER_READY claim, and the database is not even asked", async () => {
        const s = new InviteClaimService({ inviteRepository: { verifyUserReadyOwnership: () => { throw new Error("must not query"); } } as any });
        assert.equal(await s.ownsUserReady(handle({ acceptedUserId: null })), false);
    });
});

describe("InviteRepositoryImpl.claimForAcceptance argument validation", () => {
    it("rejects a lease outside 1..3600 whole seconds before any query is made", async () => {
        const repo = new InviteRepositoryImpl({ prismaClient: { $queryRaw: () => { throw new Error("must not query"); } } as any });
        for (const bad of [0, -1, 1.5, 3601, Number.NaN, Infinity]) await assert.rejects(() => repo.claimForAcceptance("i", "t", bad), RangeError);
    });
});

describe("acceptance error codes (the contract the client switches on)", () => {
    it("are stable, 409, and distinct", () => {
        const table: Array<[() => any, string]> = [
            [authErrors.acceptInProgress, AuthCodes.ACCEPT_IN_PROGRESS], [authErrors.acceptConflict, AuthCodes.ACCEPT_CONFLICT],
            [authErrors.acceptAccountChanged, AuthCodes.ACCEPT_ACCOUNT_CHANGED], [authErrors.accountExistsSignInRequired, AuthCodes.ACCOUNT_EXISTS_SIGN_IN_REQUIRED],
            [authErrors.acceptStateInconsistent, AuthCodes.ACCEPT_STATE_INCONSISTENT],
        ];
        for (const [make, code] of table) { const e = make(); assert.equal(e.statusCode, 409); assert.equal(e.code, code); assert.equal(e.isOperational, true); }
        assert.equal(new Set(table.map(t => t[1])).size, table.length);
        assert.equal(authErrors.accountExistsSignInRequired().code, "ACCOUNT_EXISTS_SIGN_IN_REQUIRED");
    });
    it("do not echo secrets or reveal account details", () => {
        for (const e of [authErrors.acceptInProgress(), authErrors.acceptConflict(), authErrors.acceptAccountChanged(), authErrors.accountExistsSignInRequired(), authErrors.acceptStateInconsistent()])
            assert.doesNotMatch(e.message, /token|hash|password hash|@|[0-9a-f]{16,}/i);
    });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AccessService, AccessDb, PlatformMemberRow } from "../../src/foundation/access.service";

/* How a PLATFORM session's access is resolved (loadPlatform), with a fake narrow DB (no database needed), for the S1 route's guard:
   requirePermission("platform.analytics.view") calls Access.can(). Source of truth for D3 (Issue #140 OD-2): a grantsAll platform role
   holds the key with NO registry lookup and NO grant, so merely deploying the route exposes it to such roles. */
const KEY = "platform.analytics.view";
type Role = PlatformMemberRow["roles"][number]["role"];
const role = (o: Partial<Role> = {}): Role => ({ systemKey: null, grantsAll: false, isActive: true, permissions: [], ...o });
const serviceFor = (member: PlatformMemberRow | null) => new AccessService({
    tenant: () => { throw new Error("a platform session must never open a school database"); },
    platform: { platformMember: { findUnique: async () => member } },
} as unknown as AccessDb);
const load = (m: PlatformMemberRow | null) => serviceFor(m).load({ realm: "platform", membershipId: "pm1", userId: "u1" });
const member = (status: PlatformMemberRow["status"], roles: Role[]): PlatformMemberRow => ({ id: "pm1", userId: "u1", status, roles: roles.map(r => ({ role: r })) });

describe("platform access resolution for platform.analytics.view", () => {
    it("an active member holding the key through an active role can use it", async () => {
        const a = await load(member("active", [role({ permissions: [{ permissionKey: KEY }] })]));
        assert.equal(a.realm, "platform");
        assert.equal(a.can(KEY), true);
        assert.equal(a.scopeOf(KEY), "ALL");
    });
    it("an active member without the key (or without roles) cannot", async () => {
        assert.equal((await load(member("active", [role({ permissions: [{ permissionKey: "platform.subscriptions.view" }] })]))).can(KEY), false);
        assert.equal((await load(member("active", []))).can(KEY), false);
    });
    it("an inactive ROLE is skipped: its permission and its grantsAll count for nothing", async () => {
        assert.equal((await load(member("active", [role({ isActive: false, permissions: [{ permissionKey: KEY }] })]))).can(KEY), false);
        assert.equal((await load(member("active", [role({ isActive: false, grantsAll: true })]))).can(KEY), false);
    });
    it("a suspended or removed MEMBER is refused with MEMBERSHIP_INACTIVE", async () => {
        for (const status of ["suspended", "removed"] as const)
            await assert.rejects(load(member(status, [role({ grantsAll: true })])), (e: any) => e.code === "MEMBERSHIP_INACTIVE" && e.statusCode === 403, status);
    });
    it("an unknown member is SESSION_INVALID", async () => {
        await assert.rejects(load(null), (e: any) => e.code === "SESSION_INVALID");
    });
    it("D3 HAZARD, pinned: an active grantsAll platform role holds the key with no registry row and no grant (so deploying the route is the exposure)", async () => {
        const a = await load(member("active", [role({ grantsAll: true })]));
        assert.equal(a.can(KEY), true);
        assert.equal(a.can("platform.subscriptions.view"), true, "and it holds the revenue gate's second key too (D2 is satisfied by grantsAll)");
    });
    it("grantsAll is true if ANY applied role has it", async () => {
        assert.equal((await load(member("active", [role(), role({ grantsAll: true })]))).can(KEY), true);
    });
});

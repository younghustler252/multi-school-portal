import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveBranchFilter, toAnalyticsScope } from "../../src/modules/analytics/domain/analytics-scope";

const code = (fn: () => unknown) => { try { fn(); return "none"; } catch (e) { return (e as { code?: string }).code ?? "other"; } };
const A = "branch-a", B = "branch-b";

describe("analytics scope", () => {
    it("maps the permission scope; OWN and none give no analytics scope", () => {
        assert.deepEqual(toAnalyticsScope("ALL", new Set()), { level: "ALL", branchIds: [] });
        assert.deepEqual(toAnalyticsScope("BRANCH", new Set([A])), { level: "BRANCH", branchIds: [A] });
        assert.equal(toAnalyticsScope("OWN", new Set()), null);
        assert.equal(toAnalyticsScope(null, new Set()), null);
    });
    it("A4 a school-wide caller may narrow to any branch, or see everything", () => {
        const s = toAnalyticsScope("ALL", [])!;
        assert.equal(resolveBranchFilter(s), null);
        assert.deepEqual(resolveBranchFilter(s, B), [B]);
    });
    it("A3 a branch caller is limited to their branches and cannot reach another", () => {
        const s = toAnalyticsScope("BRANCH", [A])!;
        assert.deepEqual(resolveBranchFilter(s), [A]);
        assert.deepEqual(resolveBranchFilter(s, A), [A]);
        assert.equal(code(() => resolveBranchFilter(s, B)), "ANALYTICS_BRANCH_FORBIDDEN");
    });
    it("a branch caller assigned to no branch sees nothing (empty list, never 'no filter')", () => {
        assert.deepEqual(resolveBranchFilter(toAnalyticsScope("BRANCH", [])!), []);
    });
    it("A2/A5 a teacher scope refuses a client-chosen branch", () => {
        const s = toAnalyticsScope("ASSIGNED", [])!;
        assert.equal(resolveBranchFilter(s), null);
        assert.equal(code(() => resolveBranchFilter(s, A)), "ANALYTICS_BRANCH_FORBIDDEN");
    });
});

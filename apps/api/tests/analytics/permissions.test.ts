import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ROLE_TEMPLATES } from "../../src/foundation/role-templates.registry";
import { permissionByKey } from "../../src/foundation/permissions.registry";

const grants = (role: string) => new Map(ROLE_TEMPLATES.find(t => t.key === role)!.permissions.map(p => [p.key, p.scope]));
const analytics = (role: string) => [...grants(role).entries()].filter(([k]) => k.includes("analytics")).sort();

/* The role matrix is deliberate. Analytics is NOT granted broadly to make dashboards visible: every grant below matches what the
   role already does. Part 2 grants only analytics.view (owner-approved, Issue #114); finance analytics and export are not granted. Changing any line here is a decision, not a tidy-up. */
describe("analytics permission matrix (role templates)", () => {
    it("school admin holds everything through the locked all-access template, not by listing keys", () => {
        const t = ROLE_TEMPLATES.find(r => r.key === "school_admin")!;
        assert.equal(t.grantsAll, true);
        assert.deepEqual(t.permissions, []);
    });
    it("principal: school analytics for the whole school; no finance analytics, no export", () => {
        assert.deepEqual(analytics("principal"), [["analytics.view", "ALL"]]);
    });
    it("branch principal: school analytics for their own branches only", () => {
        assert.deepEqual(analytics("branch_principal"), [["analytics.view", "BRANCH"]]);
    });
    it("bursar: no analytics grant in Part 2 (the finance grant belongs to Part 3 and is still pending owner approval)", () => {
        assert.deepEqual(analytics("bursar"), []);
    });
    it("EXACTLY the two owner-approved Part 2 grants exist in all role templates, nothing else", () => {
        const all = ROLE_TEMPLATES.flatMap(t => t.permissions.filter(p => /analytics/.test(p.key)).map(p => `${t.key}:${p.key}:${p.scope}`)).sort();
        assert.deepEqual(all, ["branch_principal:analytics.view:BRANCH", "principal:analytics.view:ALL"]);
    });
    it("teacher, student and guardian receive no analytics by default (grant deliberately through the role editor)", () => {
        for (const role of ["teacher", "student", "guardian"]) assert.deepEqual(analytics(role), [], role);
    });
    it("nobody is granted export or platform analytics by template", () => {
        for (const t of ROLE_TEMPLATES) {
            assert.equal(grants(t.key).has("analytics.export"), false, `${t.key} export`);
            assert.equal(grants(t.key).has("platform.analytics.view"), false, `${t.key} platform`);
        }
    });
    it("platform.analytics.view (R5.2.1 / S1): no role template and no school role can hold it; sensitive; platform STAFF, scope ALL only", () => {
        const def = permissionByKey("platform.analytics.view")!;
        assert.ok(def);
        assert.equal(def.realm, "PLATFORM");
        assert.deepEqual([...def.scopes], ["ALL"]);
        assert.deepEqual([...def.personas], ["STAFF"]);
        assert.equal(def.isSensitive, true);
        for (const t of ROLE_TEMPLATES) assert.equal(t.permissions.some(p => p.key === "platform.analytics.view"), false, `${t.key} must not list it`);
        // the all-access school template holds everything of ITS realm only: a school session never holds a platform key
        assert.equal(ROLE_TEMPLATES.find(t => t.key === "school_admin")!.grantsAll, true);
    });
    it("every analytics grant is valid for the registry: key exists, scope allowed, persona allowed, school realm", () => {
        for (const t of ROLE_TEMPLATES) for (const g of t.permissions.filter(p => p.key.includes("analytics"))) {
            const def = permissionByKey(g.key)!;
            assert.ok(def, g.key);
            assert.ok(def.scopes.includes(g.scope), `${t.key}: ${g.key} scope ${g.scope}`);
            assert.ok(def.personas.includes(t.persona), `${t.key}: ${g.key} persona`);
            assert.equal(def.realm, "SCHOOL");
        }
    });
    it("finance analytics and export are sensitive; school-wide finance is the only finance scope", () => {
        assert.equal(permissionByKey("analytics.finance.view")!.isSensitive, true);
        assert.equal(permissionByKey("analytics.export")!.isSensitive, true);
        assert.deepEqual(permissionByKey("analytics.finance.view")!.scopes, ["ALL"]);
    });
    it("A12 the roles that can see school analytics also hold the module permissions its sections need", () => {
        for (const role of ["principal", "branch_principal"]) {
            const g = grants(role);
            for (const k of ["students.view", "enrolment.view", "staff.view", "attendance.view"]) assert.ok(g.has(k), `${role} lacks ${k}`);
        }
    });
});

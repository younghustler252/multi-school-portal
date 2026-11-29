import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ROLE_TEMPLATES } from "../../src/foundation/role-templates.registry";
import { permissionByKey } from "../../src/foundation/permissions.registry";

const grants = (role: string) => new Map(ROLE_TEMPLATES.find(t => t.key === role)!.permissions.map(p => [p.key, p.scope]));
const analytics = (role: string) => [...grants(role).entries()].filter(([k]) => k.includes("analytics")).sort();

/* The role matrix is deliberate. Analytics is NOT granted broadly to make dashboards visible: every grant below matches what the
   role already does, and finance analytics stays with finance. Changing any line here is a decision, not a tidy-up. */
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
    it("bursar: finance analytics (school-wide) only; no school analytics screens", () => {
        assert.deepEqual(analytics("bursar"), [["analytics.finance.view", "ALL"]]);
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
            for (const k of ["students.view", "enrolment.view", "staff.view", "attendance.view", "grades.view"]) assert.ok(g.has(k), `${role} lacks ${k}`);
        }
    });
    it("the bursar's finance analytics grant comes with the fee-reports permission it also requires, school-wide", () => {
        assert.equal(grants("bursar").get("fees.reports.view"), "ALL");
        assert.equal(grants("bursar").get("analytics.finance.view"), "ALL");
    });
    it("a branch principal's grades.view is branch-scoped, so academics stay within their branches", () => {
        assert.equal(grants("branch_principal").get("grades.view"), "BRANCH");
    });
});

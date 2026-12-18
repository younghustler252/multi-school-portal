import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PERMISSION_REGISTRY, permissionByKey, validatePermissionRegistry } from "../../src/foundation/permissions.registry";
import { ROLE_TEMPLATES } from "../../src/foundation/role-templates.registry";
import { Access } from "../../src/foundation/access.service";
import { REVIEW_ROLLOUT_KEYS, planRollout, refusalFor, grantDivergesFromTemplate, type RolloutRoleView } from "../../src/modules/report-cards/migration/review-permission-rollout";
import { mayReview, mayManageReviews, assertMayReview, assertMayManageReviews } from "../../src/modules/report-cards/domain/review-policy";
import type { TemplateView } from "../../src/foundation/role-grants.planner";

const REVIEW = "report_cards.review", MANAGE = "report_cards.review_manage";
const holders = (key: string) => ROLE_TEMPLATES.filter(t => t.grantsAll || t.permissions.some(p => p.key === key)).map(t => t.key).sort();

const school = (can: Array<[string, string]>, grantsAll = false, persona: any = "STAFF", branches: string[] = []) =>
	new Access("school", "u1", "m1", persona, null, new Set(), grantsAll, new Map(can as any), new Set(branches));

describe("review permissions in the registry", () => {
	it("both keys exist once, are school-realm, staff-only, ALL-only and sensitive, and the registry stays valid", () => {
		assert.deepEqual(validatePermissionRegistry(), []);
		for (const key of [REVIEW, MANAGE]) {
			assert.equal(PERMISSION_REGISTRY.filter(p => p.key === key).length, 1, key);
			const p = permissionByKey(key)!;
			assert.deepEqual([p.realm, p.module, [...p.scopes], [...p.personas], p.isSensitive], ["SCHOOL", "report_cards", ["ALL"], ["STAFF"], true], key);
		}
	});
	it("the rollout touches exactly these two keys", () => assert.deepEqual([...REVIEW_ROLLOUT_KEYS], [REVIEW, MANAGE]));
});

describe("default role templates", () => {
	it("the Principal holds review and review management at ALL scope", () => {
		const principal = ROLE_TEMPLATES.find(t => t.key === "principal")!;
		for (const key of [REVIEW, MANAGE]) assert.deepEqual(principal.permissions.filter(p => p.key === key), [{ key, scope: "ALL" }], key);
	});
	it("nothing else holds them by default: the Principal, plus the School Admin which holds everything", () => {
		for (const key of [REVIEW, MANAGE]) assert.deepEqual(holders(key), ["principal", "school_admin"], key);
	});
	it("Branch Principals, teachers, bursars, students and guardians do not hold review or review management, at any scope", () => {
		for (const k of ["branch_principal", "teacher", "bursar", "student", "guardian"]) {
			const t = ROLE_TEMPLATES.find(x => x.key === k)!;
			assert.deepEqual(t.permissions.filter(p => p.key === REVIEW || p.key === MANAGE), [], k);
		}
	});
	it("every grant in every template is a registered key with an allowed scope and persona", () => {
		for (const t of ROLE_TEMPLATES) for (const g of t.permissions) {
			const def = permissionByKey(g.key)!;
			assert.ok(def, `${t.key}: ${g.key}`);
			assert.ok(def.scopes.includes(g.scope as any), `${t.key}: ${g.key} scope ${g.scope}`);
			assert.ok(def.personas.includes(t.persona as any), `${t.key}: ${g.key} persona`);
		}
	});
});

describe("permission checks are default-deny", () => {
	it("a person without the grant cannot review or manage, and the policy guards refuse them", () => {
		const nobody = school([["report_cards.view", "ALL"], ["report_cards.publish", "ALL"]]);
		assert.equal(nobody.can(REVIEW), false); assert.equal(nobody.can(MANAGE), false);
		assert.throws(() => assertMayReview(nobody, "approve"), /not allowed/i);
		assert.throws(() => assertMayManageReviews(nobody, "reassign"), /not allowed/i);
		assert.equal(mayReview(nobody), false);
	});
	it("review does not imply review management, and management does not imply review", () => {
		const reviewer = school([[REVIEW, "ALL"]]); const manager = school([[MANAGE, "ALL"]]);
		assert.equal(reviewer.can(MANAGE), false); assert.throws(() => assertMayManageReviews(reviewer, "reassign"), /not allowed/i);
		assert.equal(manager.can(REVIEW), false); assert.equal(mayReview(manager), false);
	});
	it("review is ALL-scope: ALL reviews every branch, while a BRANCH, ASSIGNED or OWN grant (not offered by the registry, but possible in stored data) reviews nothing and manages nothing", () => {
		assert.equal(mayReview(school([[REVIEW, "ALL"]])), true);
		assert.equal(mayManageReviews(school([[MANAGE, "ALL"]])), true);
		for (const scope of ["BRANCH", "ASSIGNED", "OWN"]) {
			const a = school([[REVIEW, scope], [MANAGE, scope]], false, "STAFF", ["b1"]);
			assert.equal(a.can(REVIEW), true, "the grant exists");
			assert.equal(mayReview(a), false, scope); assert.equal(mayManageReviews(a), false, scope);
			assert.throws(() => assertMayReview(a, "approve"), /not allowed/i, scope);
			assert.throws(() => assertMayManageReviews(a, "reassign"), /not allowed/i, scope);
		}
	});
	it("only a STAFF account can review or manage reviews: a guardian or student account that somehow holds the key at ALL is refused", () => {
		for (const persona of ["GUARDIAN", "STUDENT"]) {
			const a = school([[REVIEW, "ALL"], [MANAGE, "ALL"]], false, persona);
			assert.equal(a.can(REVIEW), true, "the stored grant exists");
			assert.equal(mayReview(a), false, persona); assert.equal(mayManageReviews(a), false, persona);
			assert.throws(() => assertMayReview(a, "approve"), /not allowed/i);
			assert.throws(() => assertMayManageReviews(a, "reassign"), /not allowed/i);
		}
	});
	it("a platform session never holds a school permission, and a school Access never holds a platform one", () => {
		const platform = new Access("platform", "u", "m", null, null, new Set(), true, new Map());
		assert.equal(platform.can(REVIEW), false);
	});
	it("School Admin: blanket access satisfies neither review nor review management; each must be listed on one of their roles", () => {
		const admin = school([], true);
		assert.equal(admin.can(MANAGE), true, "blanket access still answers can() for everything else");
		assert.equal(mayReview(admin), false, "PD-1: review is an explicit grant (Principal by default), not part of blanket access");
		assert.throws(() => assertMayReview(admin, "review"), /not allowed/i);
		assert.equal(mayReview(school([[REVIEW, "ALL"]], true)), true, "an explicit ALL grant on another role of the same person counts");
		assert.equal(mayReview(school([[REVIEW, "BRANCH"]], true)), false, "and only at ALL");
		assert.equal(mayManageReviews(admin), false);
		assert.throws(() => assertMayManageReviews(admin, "reassign"), /not allowed/i);
		assert.equal(mayManageReviews(school([[MANAGE, "ALL"]], true)), true, "an explicit grant on another role of the same person counts");
		assert.equal(mayManageReviews(school([[MANAGE, "ALL"]])), true, "the Principal");
		assert.equal(mayManageReviews(school([[REVIEW, "ALL"]])), false, "review alone never");
		assert.equal(mayManageReviews(school([[MANAGE, "BRANCH"]], true)), false, "and only at ALL");
	});
	it("can() stays true for the School Admin (every other key works that way) while mayReview does not; a revoked grant means it can no more", () => {
		assert.equal(school([], true).can(REVIEW), true);
		assert.equal(mayReview(school([], true)), false);
		assert.equal(school([[REVIEW, "ALL"]]).can(REVIEW), true);
		assert.equal(school([]).can(REVIEW), false);
	});
});

const role = (over: Partial<RolloutRoleView> = {}): RolloutRoleView => ({ id: "r", name: "Principal", kind: "SYSTEM_EDITABLE", persona: "STAFF", grantsAll: false, isCustomized: false, sourceTemplateKey: "principal", grants: [], ...over });
const tpl = (keys: string[], over: Partial<TemplateView> = {}): Map<string, TemplateView> => new Map([["principal", { key: "principal", version: 7, isActive: true, grantsAll: false, grants: keys.map(key => ({ key, scope: "ALL" })), ...over }]]);
const statuses = (r: RolloutRoleView, templates = tpl([REVIEW, MANAGE])) => planRollout([r], templates).roles[0]?.items.map(i => `${i.key}=${i.status}`);

describe("rollout plan (pure)", () => {
	it("an untouched Principal copy gets both keys through the sync", () => assert.deepEqual(statuses(role()), [`${REVIEW}=via_sync`, `${MANAGE}=via_sync`]));
	it("until the platform template carries the keys the role is reported as blocked (run sync:registries first)", () => assert.deepEqual(statuses(role(), tpl([])), [`${REVIEW}=blocked_template`, `${MANAGE}=blocked_template`]));
	it("a customised Principal copy is never planned for the sync: it needs an explicit opt-in", () => assert.deepEqual(statuses(role({ isCustomized: true })), [`${REVIEW}=needs_opt_in`, `${MANAGE}=needs_opt_in`]));
	it("a role that already holds a key is reported as holding it, key by key", () => assert.deepEqual(statuses(role({ isCustomized: true, grants: [{ key: REVIEW, scope: "ALL" }] })), [`${REVIEW}=holds`, `${MANAGE}=needs_opt_in`]));
	it("a custom role that publishes report cards is listed as a candidate; one that does not is not listed", () => {
		assert.deepEqual(statuses(role({ kind: "CUSTOM", sourceTemplateKey: null, grants: [{ key: "report_cards.publish", scope: "ALL" }] })), [`${REVIEW}=candidate_custom`, `${MANAGE}=candidate_custom`]);
		assert.equal(planRollout([role({ kind: "CUSTOM", sourceTemplateKey: null })], tpl([REVIEW, MANAGE])).roles.length, 0);
	});
	it("a customised role from another template that publishes report cards is listed as a candidate; an uncustomised or non-publishing one is not", () => {
		const publish = [{ key: "report_cards.publish", scope: "ALL" }];
		assert.deepEqual(statuses(role({ sourceTemplateKey: "branch_principal", isCustomized: true, grants: publish })), [`${REVIEW}=candidate_custom`, `${MANAGE}=candidate_custom`]);
		for (const r of [role({ sourceTemplateKey: "branch_principal", grants: publish }), role({ sourceTemplateKey: "branch_principal", isCustomized: true })]) assert.equal(planRollout([r], tpl([REVIEW, MANAGE])).roles.length, 0);
	});
	it("an opt-in grant marks an editable role customised only when it takes the role away from its template", () => {
		const t = tpl([REVIEW, MANAGE]);
		assert.equal(grantDivergesFromTemplate(role({ sourceTemplateKey: "branch_principal" }), REVIEW, new Map([...t, ["branch_principal", { key: "branch_principal", version: 1, isActive: true, grantsAll: false, grants: [] }]])), true);
		assert.equal(grantDivergesFromTemplate(role(), REVIEW, t), false, "the template already holds it: the role converges, it is not customised");
		assert.equal(grantDivergesFromTemplate(role(), REVIEW, tpl([REVIEW], { isActive: false })), true, "an inactive template cannot vouch for it");
		assert.equal(grantDivergesFromTemplate(role(), REVIEW, undefined), true, "unknown template: assume it diverges (safe)");
		assert.equal(grantDivergesFromTemplate(role({ isCustomized: true }), REVIEW, t), false, "already customised");
		assert.equal(grantDivergesFromTemplate(role({ kind: "CUSTOM", sourceTemplateKey: null }), REVIEW, t), false, "custom roles are never synced");
	});
	it("Branch Principal, teacher and other template roles, non-staff roles and all-access roles are never listed for a grant", () => {
		for (const r of [role({ sourceTemplateKey: "branch_principal" }), role({ sourceTemplateKey: "branch_principal", isCustomized: true }), role({ sourceTemplateKey: "teacher" }), role({ persona: "GUARDIAN" })]) assert.equal(planRollout([r], tpl([REVIEW, MANAGE])).roles.length, 0);
		const all = planRollout([role({ grantsAll: true, sourceTemplateKey: null, kind: "SYSTEM_LOCKED" })], tpl([]));
		assert.deepEqual(all.roles.length, 0);
		assert.deepEqual(all.allAccessRoles.map(a => [a.review, a.reviewManage]), [["implicit_not_authorised", "implicit_not_authorised"]]);
		const listed = planRollout([role({ grantsAll: true, sourceTemplateKey: null, kind: "SYSTEM_EDITABLE", grants: [{ key: MANAGE, scope: "ALL" }] })], tpl([])).allAccessRoles;
		assert.deepEqual(listed.map(a => [a.review, a.reviewManage]), [["implicit_not_authorised", "explicit"]]);
	});
	it("the summary counts every status, and the same input gives the same plan", () => {
		const list = [role({ id: "a" }), role({ id: "b", isCustomized: true })];
		const a = planRollout(list, tpl([REVIEW, MANAGE])); const b = planRollout(list, tpl([REVIEW, MANAGE]));
		assert.deepEqual(a, b); assert.deepEqual([a.summary.via_sync, a.summary.needs_opt_in], [2, 2]);
	});
	it("refusals: unknown key, unknown role, non-staff role, locked role, role that already holds everything", () => {
		assert.equal(refusalFor(role(), "report_cards.publish"), "unknown_key");
		assert.equal(refusalFor(undefined, REVIEW), "unknown_role");
		assert.equal(refusalFor(role({ persona: "STUDENT" }), REVIEW), "not_staff_role");
		assert.equal(refusalFor(role({ kind: "SYSTEM_LOCKED" }), REVIEW), "locked_role");
		assert.equal(refusalFor(role({ grantsAll: true }), REVIEW), "holds_everything");
		assert.equal(refusalFor(role({ isCustomized: true }), REVIEW), null);
	});
});

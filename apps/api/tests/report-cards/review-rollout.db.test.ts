import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { ROLE_TEMPLATES } from "../../src/foundation/role-templates.registry";
import type { TemplateView } from "../../src/foundation/role-grants.planner";
import { syncSchoolRoles } from "../../src/foundation/sync-school-roles";
import { Access } from "../../src/foundation/access.service";
import { loadRolloutRoles, planRollout, applyRolloutOps } from "../../src/modules/report-cards/migration/review-permission-rollout";
import { createTestSchool, dbTestsEnabled, skipReason, TestSchool } from "../helpers/test-database";

const REVIEW = "report_cards.review", MANAGE = "report_cards.review_manage";
const grantsOf = (key: string) => ROLE_TEMPLATES.find(t => t.key === key)!.permissions.map(p => ({ key: p.key, scope: p.scope as string }));
const view = (key: string, version = 99): TemplateView => ({ key, version, isActive: true, grantsAll: false, grants: grantsOf(key) });
const templates = new Map<string, TemplateView>(["principal", "branch_principal", "teacher"].map(k => [k, view(k)]));
const ACTOR = { name: "test", reason: "school asked for it", schoolId: "sch" };

describe("review permission rollout on a real school schema", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let school: TestSchool; let pool: Pool; const ids: Record<string, string> = {};
	const db = () => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();

	const tx = async <T>(fn: (c: any) => Promise<T>, commit = true): Promise<T> => {
		const c = await pool.connect();
		try {
			await c.query("BEGIN"); await c.query(`SET LOCAL search_path TO "${school.schemaName}"`);
			const r = await fn(c); await c.query(commit ? "COMMIT" : "ROLLBACK"); return r;
		} catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
	};
	const keysOf = (id: string) => school.run(async () => (await db().schoolRolePermission.findMany({ where: { roleId: id }, select: { permissionKey: true, scope: true } })).filter((p: any) => p.permissionKey.startsWith("report_cards.review")).map((p: any) => `${p.permissionKey}:${p.scope}`).sort());
	const role = (id: string) => school.run(() => db().schoolRole.findUnique({ where: { id } }));
	const outbox = () => school.run(async () => (await db().auditOutbox.findMany({ orderBy: { createdAt: "asc" } })).map((r: any) => r.payload));
	const sync = (dryRun: boolean) => tx(c => syncSchoolRoles(c, templates, { prune: false, dryRun, revocations: [] }));
	const make = (name: string, over: Record<string, unknown>, keys: string[] = ["report_cards.view", "report_cards.publish"]) =>
		db().schoolRole.create({ data: { name, kind: "SYSTEM_EDITABLE", sourceTemplateKey: "principal", sourceTemplateVersion: 1, isCustomized: false, ...over, permissions: { create: keys.map(k => ({ permissionKey: k, scope: "ALL" })) } } });

	before(async () => {
		school = await createTestSchool();
		pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 3 });
		Object.assign(ids, await school.run(async () => ({
			untouched: (await make("Principal", {})).id,
			customised: (await make("Principal (ours)", { isCustomized: true })).id,
			branch: (await make("Branch Principal", { sourceTemplateKey: "branch_principal" }, ["report_cards.view"])).id,
			branchCustomised: (await make("Branch Principal (ours)", { sourceTemplateKey: "branch_principal", isCustomized: true }, ["report_cards.view"])).id,
			custom: (await make("Head of exams", { kind: "CUSTOM", sourceTemplateKey: null, sourceTemplateVersion: null })).id,
			customOther: (await make("Librarian", { kind: "CUSTOM", sourceTemplateKey: null, sourceTemplateVersion: null }, ["students.view"])).id,
			teacher: (await make("Teacher", { sourceTemplateKey: "teacher" }, ["report_cards.view"])).id,
			admin: (await make("School Admin", { kind: "SYSTEM_LOCKED", sourceTemplateKey: null, grantsAll: true }, [])).id,
			everything: (await make("Everything", { sourceTemplateKey: null, grantsAll: true }, [])).id,
			locked: (await make("Locked", { kind: "SYSTEM_LOCKED", sourceTemplateKey: null }, [])).id,
			guardian: (await make("Guardian", { kind: "SYSTEM_LOCKED", persona: "GUARDIAN", sourceTemplateKey: null }, [])).id,
			deleted: (await make("Old principal", { isCustomized: true, deletedAt: new Date() })).id,
		})));
	});
	after(async () => { await pool.end(); await school.drop(); });

	it("step 1, dry run: the sync reports the untouched Principal as the only role to gain the keys and writes nothing", async () => {
		const r = await sync(true);
		assert.equal(r.updated.find(u => u.role === "Principal")!.added >= 2, true);
		assert.deepEqual(await keysOf(ids.untouched), []);
	});

	it("step 1, real run: only the untouched Principal gains both keys at ALL; customised, branch, teacher and custom roles gain nothing; repeating changes nothing", async () => {
		await sync(false);
		assert.deepEqual(await keysOf(ids.untouched), [`${REVIEW}:ALL`, `${MANAGE}:ALL`]);
		for (const k of ["customised", "branch", "branchCustomised", "custom", "customOther", "teacher", "locked", "guardian"]) assert.deepEqual(await keysOf(ids[k]), [], k);
		const again = await sync(false);
		assert.deepEqual(again.updated.filter(u => u.role === "Principal"), []);
		assert.deepEqual(await keysOf(ids.untouched), [`${REVIEW}:ALL`, `${MANAGE}:ALL`]);
	});

	it("the report lists exactly the roles that need a decision: the customised Principal copy and the custom role that publishes; never Branch Principals, teachers, locked, non-staff or deleted roles", async () => {
		const report = await tx(async c => planRollout(await loadRolloutRoles(c), templates));
		const byName = Object.fromEntries(report.roles.map(r => [r.role, r.items.map(i => `${i.key}=${i.status}`)]));
		assert.deepEqual(byName, {
			"Principal": [`${REVIEW}=holds`, `${MANAGE}=holds`],
			"Principal (ours)": [`${REVIEW}=needs_opt_in`, `${MANAGE}=needs_opt_in`],
			"Head of exams": [`${REVIEW}=candidate_custom`, `${MANAGE}=candidate_custom`],
		});
		assert.deepEqual(report.allAccessRoles.map(a => [a.role, a.review, a.reviewManage]).sort(), [["Everything", "implicit_not_authorised", "implicit_not_authorised"], ["School Admin", "implicit_not_authorised", "implicit_not_authorised"]]);
	});

	it("a preview changes nothing: no permission, no audit event", async () => {
		const r = await tx(c => applyRolloutOps(c, "grant", [{ roleId: ids.customised, key: REVIEW }], { dryRun: true, actor: ACTOR }));
		assert.deepEqual(r.map(x => x.outcome), ["would_grant"]);
		assert.deepEqual(await keysOf(ids.customised), []); assert.deepEqual(await outbox(), []);
	});

	it("an explicit opt-in grants one named permission at ALL, keeps the role customised, and records who, why and what in the audit outbox", async () => {
		const r = await tx(c => applyRolloutOps(c, "grant", [{ roleId: ids.customised, key: REVIEW }], { dryRun: false, actor: ACTOR }));
		assert.deepEqual(r.map(x => x.outcome), ["granted"]);
		assert.deepEqual(await keysOf(ids.customised), [`${REVIEW}:ALL`]);
		assert.equal((await role(ids.customised)).isCustomized, true);
		const [e] = await outbox();
		assert.deepEqual([e.action, e.entity, e.entityId, e.actorType, e.schoolId, e.newValue.key, e.newValue.scope, e.metadata.reason, e.metadata.wasCustomised], ["report_cards.review_permission_granted", "SchoolRole", ids.customised, "system", "sch", REVIEW, "ALL", "school asked for it", true]);
	});

	it("repeating the grant is idempotent: nothing changes and no second audit event is written", async () => {
		const before = await outbox();
		const r = await tx(c => applyRolloutOps(c, "grant", [{ roleId: ids.customised, key: REVIEW }, { roleId: ids.customised, key: REVIEW }], { dryRun: false, actor: ACTOR }));
		assert.deepEqual(r.map(x => x.outcome), ["already_held"]);
		assert.deepEqual(await outbox(), before);
	});

	it("the opt-in works on a custom role and is allowed on a customised Branch Principal copy only when named, still at ALL", async () => {
		const r = await tx(c => applyRolloutOps(c, "grant", [{ roleId: ids.custom, key: MANAGE }, { roleId: ids.branchCustomised, key: REVIEW }], { dryRun: false, actor: ACTOR }));
		assert.deepEqual(r.map(x => x.outcome), ["granted", "granted"]);
		assert.deepEqual(await keysOf(ids.branchCustomised), [`${REVIEW}:ALL`]);
		assert.deepEqual(await keysOf(ids.branch), [], "the untouched Branch Principal is not affected");
	});

	it("an opt-in grant that diverges from the template marks the role customised, so even a --prune sync keeps it; one that matches the template does not", async () => {
		const diverging = (await school.run(() => make("Branch fresh", { sourceTemplateKey: "branch_principal" }, ["report_cards.view"]))).id;
		const aligned   = (await school.run(() => make("Principal fresh", {}))).id;
		const r = await tx(c => applyRolloutOps(c, "grant", [{ roleId: diverging, key: REVIEW }, { roleId: aligned, key: REVIEW }], { dryRun: false, actor: ACTOR, templates }));
		assert.deepEqual(r.map(x => x.outcome), ["granted", "granted"]);
		assert.equal((await role(diverging)).isCustomized, true, "diverges from the Branch Principal template");
		assert.equal((await role(aligned)).isCustomized, false, "the Principal template holds it, so the role stays on the sync path");
		await tx(c => syncSchoolRoles(c, templates, { prune: true, dryRun: false, revocations: [] }));
		assert.deepEqual(await keysOf(diverging), [`${REVIEW}:ALL`], "a prune sync does not strip the opt-in from the customised role");
		const events = (await outbox()).filter((p: any) => p.entityId === diverging);
		assert.equal(events.length, 1); assert.equal(events[0].metadata.wasCustomised, false); assert.equal(events[0].metadata.nowCustomised, true);
	});

	it("refusals write nothing: unknown key, unknown role, locked, non-staff, all-access roles", async () => {
		const before = await outbox();
		const r = await tx(c => applyRolloutOps(c, "grant", [
			{ roleId: ids.customised, key: "report_cards.publish" }, { roleId: "nope", key: REVIEW }, { roleId: ids.locked, key: REVIEW },
			{ roleId: ids.guardian, key: REVIEW }, { roleId: ids.everything, key: REVIEW }, { roleId: ids.admin, key: REVIEW }, { roleId: ids.deleted, key: REVIEW },
		], { dryRun: false, actor: ACTOR }));
		assert.deepEqual(r.map(x => "reason" in x ? x.reason : x.outcome), ["unknown_key", "unknown_role", "locked_role", "not_staff_role", "holds_everything", "locked_role", "unknown_role"]);
		assert.deepEqual(await outbox(), before);
		for (const k of ["locked", "guardian", "admin", "everything", "deleted"]) assert.deepEqual(await keysOf(ids[k]), [], k);
	});

	it("a reason is required to change a role", async () => {
		await assert.rejects(tx(c => applyRolloutOps(c, "grant", [{ roleId: ids.teacher, key: REVIEW }], { dryRun: false, actor: { ...ACTOR, reason: "  " } })), /reason is required/);
		assert.deepEqual(await keysOf(ids.teacher), []);
	});

	it("the grant and its audit event are one transaction: rolled back together", async () => {
		const before = await outbox();
		await tx(c => applyRolloutOps(c, "grant", [{ roleId: ids.teacher, key: REVIEW }], { dryRun: false, actor: ACTOR }), false);
		assert.deepEqual(await keysOf(ids.teacher), []); assert.deepEqual(await outbox(), before);
	});

	it("an audit failure aborts the grant: nothing survives", async () => {
		const c = await pool.connect();
		try {
			await c.query("BEGIN"); await c.query(`SET LOCAL search_path TO "${school.schemaName}"`);
			const failing = { query: (sql: string, p?: unknown[]) => /AuditOutbox/.test(sql) ? Promise.reject(new Error("audit down")) : c.query(sql, p) };
			await assert.rejects(applyRolloutOps(failing as any, "grant", [{ roleId: ids.teacher, key: REVIEW }], { dryRun: false, actor: ACTOR }), /audit down/);
			await c.query("ROLLBACK");
		} finally { c.release(); }
		assert.deepEqual(await keysOf(ids.teacher), []);
	});

	it("revocation: removes only the named key from the named role, is audited, and is idempotent", async () => {
		const r = await tx(c => applyRolloutOps(c, "revoke", [{ roleId: ids.customised, key: REVIEW }], { dryRun: false, actor: { ...ACTOR, reason: "granted by mistake" } }));
		assert.deepEqual(r.map(x => x.outcome), ["revoked"]);
		assert.deepEqual(await keysOf(ids.customised), []);
		assert.deepEqual(await keysOf(ids.custom), [`${MANAGE}:ALL`], "other roles untouched");
		const events = (await outbox()).filter((e: any) => e.action === "report_cards.review_permission_revoked");
		assert.deepEqual([events.length, events[0].entityId, events[0].metadata.reason], [1, ids.customised, "granted by mistake"]);
		const again = await tx(c => applyRolloutOps(c, "revoke", [{ roleId: ids.customised, key: REVIEW }], { dryRun: false, actor: ACTOR }));
		assert.deepEqual(again.map(x => x.outcome), ["not_held"]);
		assert.equal((await outbox()).filter((e: any) => e.action === "report_cards.review_permission_revoked").length, 1);
	});

	it("revoking from an untouched Principal copy marks it customised so the sync does not quietly put the permission back", async () => {
		await tx(c => applyRolloutOps(c, "revoke", [{ roleId: ids.untouched, key: MANAGE }], { dryRun: false, actor: ACTOR }));
		assert.deepEqual(await keysOf(ids.untouched), [`${REVIEW}:ALL`]);
		assert.equal((await role(ids.untouched)).isCustomized, true);
		await sync(false);
		assert.deepEqual(await keysOf(ids.untouched), [`${REVIEW}:ALL`], "still without review management");
	});

	it("the database grants are what the server enforces: a person on the role can act only with the key, and loses it on revocation", async () => {
		const load = async (id: string) => {
			const rows = await school.run(() => db().schoolRolePermission.findMany({ where: { roleId: id } }));
			return new Access("school", "u", "m", "STAFF", null, new Set(), false, new Map(rows.map((r: any) => [r.permissionKey, r.scope])), new Set());
		};
		assert.equal((await load(ids.untouched)).can(REVIEW), true);
		assert.equal((await load(ids.untouched)).can(MANAGE), false);
		assert.equal((await load(ids.customised)).can(REVIEW), false, "after revocation");
		assert.equal((await load(ids.teacher)).can(REVIEW), false, "never granted");
	});
});

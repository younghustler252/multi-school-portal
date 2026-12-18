import { randomUUID } from "crypto";
import type { SqlClient } from "../../../foundation/sync-school-roles";
import type { TemplateView } from "../../../foundation/role-grants.planner";
import { REVIEW_PERMISSION, REVIEW_MANAGE_PERMISSION } from "../domain/review-policy";

/*
| REPORT CARD REVIEW PERMISSIONS: ROLLOUT TO EXISTING SCHOOLS (R2.3 piece 2, decision G8)
| Two steps, dry run first, nothing granted by surprise:
|   1. `npm run sync:school-roles` (dry run first) adds the keys to roles still made from the Principal template and not customised.
|   2. This module REPORTS every other role that does not hold them (customised Principal copies, and custom or other customised roles that publish report cards)
|      and, only when a person names a role and a key, grants or revokes that one permission, in one transaction, with an audit event.
| Never inferred: a role is changed only when named. Scope is always ALL (review is school-wide, PD-12). Idempotent: repeating a grant or a
| revoke changes nothing and writes no audit event.
*/

export const REVIEW_ROLLOUT_KEYS: readonly string[] = [REVIEW_PERMISSION, REVIEW_MANAGE_PERMISSION];
export const ROLLOUT_TEMPLATE_KEY = "principal";
const PUBLISH_PERMISSION = "report_cards.publish";

export type RolloutStatus = "holds" | "via_sync" | "blocked_template" | "needs_opt_in" | "candidate_custom";

export interface RolloutRoleView {
	id: string; name: string; kind: "SYSTEM_LOCKED" | "SYSTEM_EDITABLE" | "CUSTOM"; persona: string; grantsAll: boolean;
	isCustomized: boolean; sourceTemplateKey: string | null; grants: Array<{ key: string; scope: string }>;
}

export interface RolloutRoleReport {
	roleId: string; role: string; customised: boolean; sourceTemplateKey: string | null;
	items: Array<{ key: string; status: RolloutStatus }>;
}

/** How a role that holds every permission stands on the two keys. Neither key comes with the blanket access: each must be listed on a role at ALL scope. */
export interface AllAccessRoleReport {
	roleId: string; role: string; kind: RolloutRoleView["kind"]; sourceTemplateKey: string | null;
	review: "implicit_not_authorised" | "explicit";
	reviewManage: "implicit_not_authorised" | "explicit";
}

export interface RolloutReport {
	roles: RolloutRoleReport[];
	allAccessRoles: AllAccessRoleReport[];
	summary: Record<RolloutStatus, number>;
}

export function planRollout(roles: readonly RolloutRoleView[], templates: ReadonlyMap<string, TemplateView>): RolloutReport {
	const summary: Record<RolloutStatus, number> = { holds: 0, via_sync: 0, blocked_template: 0, needs_opt_in: 0, candidate_custom: 0 };
	const out: RolloutRoleReport[] = [];
	const allAccessRoles: AllAccessRoleReport[] = [];
	for (const role of roles) {
		if (role.persona !== "STAFF") continue;
		if (role.grantsAll) {
			const explicit = (key: string) => role.grants.some(g => g.key === key && g.scope === "ALL");
			allAccessRoles.push({ roleId: role.id, role: role.name, kind: role.kind, sourceTemplateKey: role.sourceTemplateKey, review: explicit(REVIEW_PERMISSION) ? "explicit" : "implicit_not_authorised", reviewManage: explicit(REVIEW_MANAGE_PERMISSION) ? "explicit" : "implicit_not_authorised" });
			continue;
		}
		const held = new Set(role.grants.map(g => g.key));
		const fromPrincipal = role.sourceTemplateKey === ROLLOUT_TEMPLATE_KEY && role.kind !== "CUSTOM";
		const publishesCards = !fromPrincipal && (role.kind === "CUSTOM" || role.isCustomized) && held.has(PUBLISH_PERMISSION);
		if (!fromPrincipal && !publishesCards) continue;
		const template = templates.get(ROLLOUT_TEMPLATE_KEY);
		const items: RolloutRoleReport["items"] = [];
		for (const key of REVIEW_ROLLOUT_KEYS) {
			let status: RolloutStatus;
			if (held.has(key)) status = "holds";
			else if (publishesCards) status = "candidate_custom";
			else if (role.isCustomized) status = "needs_opt_in";
			else if (role.kind === "SYSTEM_EDITABLE" && template?.isActive && template.grants.some(g => g.key === key)) status = "via_sync";
			else if (role.kind === "SYSTEM_EDITABLE") status = "blocked_template";
			else continue;
			summary[status]++;
			items.push({ key, status });
		}
		out.push({ roleId: role.id, role: role.name, customised: role.isCustomized, sourceTemplateKey: role.sourceTemplateKey, items });
	}
	return { roles: out, allAccessRoles, summary };
}

export async function loadRolloutRoles(client: SqlClient): Promise<RolloutRoleView[]> {
	const roles = await client.query(
		`SELECT id, name, kind::text AS kind, persona::text AS persona, "grantsAll", "isCustomized", "sourceTemplateKey" FROM "SchoolRole" WHERE "deletedAt" IS NULL ORDER BY name, id`);
	const perms = await client.query(`SELECT "roleId", "permissionKey", scope::text AS scope FROM "SchoolRolePermission" WHERE "permissionKey" = ANY($1::text[])`, [[...REVIEW_ROLLOUT_KEYS, PUBLISH_PERMISSION]]);
	const byRole = new Map<string, Array<{ key: string; scope: string }>>();
	for (const p of perms.rows) {
		if (!byRole.has(p.roleId)) byRole.set(p.roleId, []);
		byRole.get(p.roleId)!.push({ key: p.permissionKey, scope: p.scope });
	}
	return roles.rows.map((r: any) => ({ ...r, grants: byRole.get(r.id) ?? [] }));
}

export type RolloutOpKind = "grant" | "revoke";
export interface RolloutOp { roleId: string; key: string }
export type RolloutOpResult =
	| { roleId: string; key: string; outcome: "granted" | "revoked" | "would_grant" | "would_revoke" | "already_held" | "not_held" }
	| { roleId: string; key: string; outcome: "refused"; reason: "unknown_key" | "unknown_role" | "not_staff_role" | "locked_role" | "holds_everything" };

export function refusalFor(role: RolloutRoleView | undefined, key: string): Extract<RolloutOpResult, { outcome: "refused" }>["reason"] | null {
	if (!REVIEW_ROLLOUT_KEYS.includes(key)) return "unknown_key";
	if (!role) return "unknown_role";
	if (role.persona !== "STAFF") return "not_staff_role";
	if (role.kind === "SYSTEM_LOCKED") return "locked_role";
	if (role.grantsAll) return "holds_everything";
	return null;
}

export interface RolloutActor { name: string; reason: string; schoolId: string | null }

/** An opt-in grant that takes an editable role away from its template (the template does not hold the key) must mark the role customised, exactly as an
 *  administrator's permission edit does, or `sync:school-roles --prune` would quietly strip the grant. Unknown template: assume it diverges (safe). */
export function grantDivergesFromTemplate(role: RolloutRoleView, key: string, templates?: ReadonlyMap<string, TemplateView>): boolean {
	if (role.kind !== "SYSTEM_EDITABLE" || role.isCustomized) return false;
	const template = role.sourceTemplateKey ? templates?.get(role.sourceTemplateKey) : undefined;
	return !(template?.isActive && template.grants.some(g => g.key === key && g.scope === "ALL"));
}

export async function applyRolloutOps(client: SqlClient, kind: RolloutOpKind, ops: readonly RolloutOp[], opts: { dryRun: boolean; actor: RolloutActor; templates?: ReadonlyMap<string, TemplateView> }): Promise<RolloutOpResult[]> {
	if (!opts.dryRun && !opts.actor.reason.trim()) throw new Error("A reason is required to change a role");
	const roles = new Map((await loadRolloutRoles(client)).map(r => [r.id, r]));
	const results: RolloutOpResult[] = [];
	const seen = new Set<string>();
	for (const op of ops) {
		const id = `${op.roleId}|${op.key}`;
		if (seen.has(id)) continue;
		seen.add(id);
		const role = roles.get(op.roleId);
		const refused = refusalFor(role, op.key);
		if (refused) { results.push({ ...op, outcome: "refused", reason: refused }); continue; }
		let markedCustomised = false;
		const holds = role!.grants.some(g => g.key === op.key);
		if (kind === "grant" ? holds : !holds) { results.push({ ...op, outcome: kind === "grant" ? "already_held" : "not_held" }); continue; }
		if (opts.dryRun) { results.push({ ...op, outcome: kind === "grant" ? "would_grant" : "would_revoke" }); continue; }
		if (kind === "grant") {
			const r = await client.query(
				`INSERT INTO "SchoolRolePermission" ("roleId","permissionKey",scope) VALUES ($1,$2,'ALL'::"PermissionScope") ON CONFLICT ("roleId","permissionKey") DO NOTHING RETURNING "roleId"`, [op.roleId, op.key]);
			if (!r.rows.length) { results.push({ ...op, outcome: "already_held" }); continue; }
			const diverges = grantDivergesFromTemplate(role!, op.key, opts.templates);
			await client.query(`UPDATE "SchoolRole" SET "updatedAt" = now(), "isCustomized" = CASE WHEN $2::boolean THEN true ELSE "isCustomized" END WHERE id = $1`, [op.roleId, diverges]);
			markedCustomised = diverges;
		} else {
			const r = await client.query(`DELETE FROM "SchoolRolePermission" WHERE "roleId" = $1 AND "permissionKey" = $2 RETURNING "roleId"`, [op.roleId, op.key]);
			if (!r.rows.length) { results.push({ ...op, outcome: "not_held" }); continue; }
			await client.query(`UPDATE "SchoolRole" SET "updatedAt" = now(), "isCustomized" = CASE WHEN kind = 'SYSTEM_EDITABLE' THEN true ELSE "isCustomized" END WHERE id = $1`, [op.roleId]);
		}
		await audit(client, kind, role!, op.key, opts.actor, markedCustomised || (kind === "revoke" && role!.kind === "SYSTEM_EDITABLE" && !role!.isCustomized));
		results.push({ ...op, outcome: kind === "grant" ? "granted" : "revoked" });
	}
	return results;
}

async function audit(client: SqlClient, kind: RolloutOpKind, role: RolloutRoleView, key: string, actor: RolloutActor, nowCustomised: boolean): Promise<void> {
	const id = randomUUID();
	const payload = {
		id, createdAt: new Date().toISOString(), userId: null, actorMembershipId: null, actorName: actor.name, schoolId: actor.schoolId, actorType: "system",
		action: kind === "grant" ? "report_cards.review_permission_granted" : "report_cards.review_permission_revoked",
		entity: "SchoolRole", entityId: role.id, module: "report_cards", requestId: null,
		oldValue: { key, held: kind === "revoke" }, newValue: { key, held: kind === "grant", scope: kind === "grant" ? "ALL" : null }, ipAddress: null, userAgent: null,
		metadata: { source: "report-cards-review-rollout", role: role.name, roleKind: role.kind, sourceTemplateKey: role.sourceTemplateKey, wasCustomised: role.isCustomized, nowCustomised: role.isCustomized || nowCustomised, reason: actor.reason.trim() },
	};
	await client.query(`INSERT INTO "AuditOutbox" (id, payload) VALUES ($1, $2::jsonb)`, [id, JSON.stringify(payload)]);
}

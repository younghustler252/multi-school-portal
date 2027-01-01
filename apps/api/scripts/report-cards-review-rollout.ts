// Usage:
//   npm run report-cards:review-rollout                       report only (default, writes nothing)
//   npm run report-cards:review-rollout -- --grant <schema>:<roleId>:<key> [--grant ...] --reason "why" [--apply]
//   npm run report-cards:review-rollout -- --revoke <schema>:<roleId>:<key> ... --reason "why" [--apply]
// Without --apply every grant/revoke is only previewed. Roles are changed only when named. Exit code 1 if any was refused or a school failed.
import { env } from "../src/config/env";
import { createBoundedPool } from "../src/infrastructure/database/prisma/pool/unmanaged-pool";
import { prisma } from "../src/infrastructure/database/prisma/prisma.client";
import { loadTemplateViews } from "../src/foundation/sync-school-roles";
import { loadRolloutRoles, planRollout, applyRolloutOps, type RolloutOp, type RolloutOpKind } from "../src/modules/report-cards/migration/review-permission-rollout";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const flagValues = (flag: string) => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]] : []));
const reason = flagValues("--reason")[0] ?? "";
const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
const parse = (v: string) => { const [schema, roleId, key] = v.split(":"); return { schema, roleId, key }; };

async function main() {
	const grants = flagValues("--grant").map(parse), revokes = flagValues("--revoke").map(parse);
	const changing = grants.length + revokes.length > 0;
	if (changing && APPLY && !reason.trim()) { console.error("--reason is required with --apply"); process.exit(2); }
	console.log(`Report card review permissions rollout${changing ? (APPLY ? " (APPLY)" : " (preview: nothing is written)") : " (report only)"}`);
	const templates = await loadTemplateViews(prisma);
	const schools = await prisma.school.findMany({ where: { schemaProvisionedAt: { not: null } }, select: { id: true, name: true, schemaName: true } });
	const pool = createBoundedPool({ connectionString: env.DATABASE_URL as string, purpose: "script", max: env.unmanagedPools.scriptPoolMax });
	let failed = 0;
	for (const school of schools) {
		if (!school.schemaName) continue;
		const mine = (list: typeof grants) => list.filter(x => x.schema === school.schemaName);
		const client = await pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(`SET LOCAL search_path TO ${quote(school.schemaName)}`);
			const report = planRollout(await loadRolloutRoles(client), templates);
			const lines = report.roles.filter(r => r.items.some(i => i.status !== "holds"));
			console.log(`\n${school.name} (${school.schemaName}): ${report.roles.length} relevant role(s), ${report.allAccessRoles.length} with full access`);
			for (const a of report.allAccessRoles) console.log(`   ${a.roleId}  ${a.role} [full access]: review=${a.review}${a.review === "implicit_not_authorised" ? " (cannot review: list the permission on a role)" : ""}, review_manage=${a.reviewManage}${a.reviewManage === "implicit_not_authorised" ? " (cannot reassign: list the permission on a role)" : ""}`);
			for (const r of lines) console.log(`   ${r.roleId}  ${r.role}${r.customised ? " [customised]" : ""}: ${r.items.map(i => `${i.key}=${i.status}`).join(", ")}`);
			for (const [kind, list] of [["grant", mine(grants)], ["revoke", mine(revokes)]] as Array<[RolloutOpKind, typeof grants]>) {
				if (!list.length) continue;
				const ops: RolloutOp[] = list.map(x => ({ roleId: x.roleId, key: x.key }));
				for (const x of await applyRolloutOps(client, kind, ops, { dryRun: !APPLY, actor: { name: "report-cards review rollout script", reason, schoolId: school.id }, templates })) {
					if (x.outcome === "refused") failed++; // the other named roles are still processed; the exit code says one was not
					console.log(`   ${kind} ${x.roleId} ${x.key}: ${x.outcome}${"reason" in x ? ` (${x.reason})` : ""}`);
				}
			}
			await client.query(APPLY ? "COMMIT" : "ROLLBACK");
		} catch (err) {
			failed++;
			await client.query("ROLLBACK").catch(() => undefined);
			console.error(`❌ ${school.name} failed:`, (err as Error).message);
		} finally { client.release(); }
	}
	const known = new Set(schools.map(s => s.schemaName));
	for (const x of [...grants, ...revokes]) if (!known.has(x.schema)) { console.error(`unknown school schema "${x.schema}"`); failed++; }
	await pool.end();
	process.exit(failed ? 1 : 0);
}

main();

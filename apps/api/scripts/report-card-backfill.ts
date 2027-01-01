// scripts/report-card-backfill.ts
// R2.2 piece 2. ONE school per run, never a loop over schools (see docs/backend/modules/report-cards.md "Rollout").
//   --schema <name> --inventory | --apply | --reconcile
import { env } from "../src/config/env";
import { createBoundedPool } from "../src/infrastructure/database/prisma/pool/unmanaged-pool";
import { backfill, clientRunner, inventory, reconcile } from "../src/modules/report-cards/migration/report-card-backfill";

const EXPAND = "20261211090000_report_card_revisions";

async function main() {
	const args = process.argv.slice(2);
	const schema = args[args.indexOf("--schema") + 1];
	const mode = ["--inventory", "--apply", "--reconcile"].find(m => args.includes(m));
	if (args.indexOf("--schema") < 0 || !schema || !/^[A-Za-z0-9_]+$/.test(schema) || !mode) {
		console.error("usage: report-card-backfill --schema <tenant_schema> (--inventory | --apply | --reconcile)");
		process.exit(2);
	}
	const pool = createBoundedPool({ connectionString: env.DATABASE_URL as string, purpose: "script", max: env.unmanagedPools.scriptPoolMax });
	const client = await pool.connect();
	let failed = false;
	try {
		await client.query(`SET search_path TO "${schema}"`);
		const applied = await client.query(`SELECT 1 FROM "_tenant_migrations_applied" WHERE name = $1`, [EXPAND]).catch(() => ({ rows: [] }));
		if (!applied.rows.length) throw new Error(`${schema}: migration ${EXPAND} is not recorded as applied; refusing to run`);
		if (mode === "--inventory") console.log(JSON.stringify(await inventory(client), null, 2));
		if (mode === "--apply") console.log(JSON.stringify(await backfill(clientRunner(client)), null, 2));
		if (mode === "--reconcile") { const r = await reconcile(client); console.log(JSON.stringify(r, null, 2)); failed = !r.ok; }
	} catch (error) {
		console.error(`${schema}: ${error instanceof Error ? error.message : error}`);
		failed = true;
	} finally {
		await client.query("SET search_path TO public").catch(() => undefined);
		client.release();
		await pool.end();
	}
	process.exit(failed ? 1 : 0);
}
main();
